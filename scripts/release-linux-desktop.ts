/**
 * Prepare and re-verify the Debian release suite for the community Linux
 * desktop package: validate packaging evidence and `.deb` metadata, then write
 * `SHA256SUMS`, `build-record.json`, `release-notes.md`, and
 * `THIRD_PARTY_NOTICES.md`. Signing and publication belong to the `publish` job
 * of `.github/workflows/release-linux-desktop.yml`; this script runs no `gpg`,
 * `gh`, or repository write.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { COMMUNITY_UPSTREAM } from './verify-community-upstream.ts'

const DEFAULT_MIN_BYTES = 100 * 1024 * 1024
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024
const PACKAGE_NAME = 'dsh-desktop-linux'
const ARCHITECTURE = 'amd64'
const REQUIRED_DEPENDS: readonly (readonly [string, string])[] = [
  ['libgtk-3-0', 'libgtk-3-0t64'],
  ['libnotify4', 'libnotify4t64'],
  ['libatspi2.0-0', 'libatspi2.0-0t64'],
  ['libasound2', 'libasound2t64'],
]
// Single-name dependencies on both supported Debian releases: Electron's GBM backend and the bundled Node's libatomic.
const REQUIRED_SINGLE_DEPENDS: readonly string[] = ['libgbm1', 'libatomic1']
const REQUIRED_STAGES = ['linux-package', 'runtime:smoke', 'smoke-packaged-runtime'] as const
const RELEASE_SUITE_FILES = ['SHA256SUMS', 'build-record.json', 'release-notes.md', 'THIRD_PARTY_NOTICES.md'] as const
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/
const COMMIT_PATTERN = /^[0-9a-f]{40}$/
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/** Stable failure classes a caller can branch on without parsing messages. */
export type ReleaseFailure = 'USAGE' | 'EVIDENCE' | 'ARTIFACT' | 'METADATA' | 'SUITE'

/** Release-suite failure carrying the parsing, evidence, artifact, metadata, or suite class that rejected it. */
export class ReleaseError extends Error {
  readonly failure: ReleaseFailure
  readonly code: string

  /**
   * @param failure - Stable failure class.
   * @param message - Actionable description naming the rejected input.
   * @param options - Standard error options, including the underlying cause.
   */
  constructor(failure: ReleaseFailure, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ReleaseError'
    this.failure = failure
    this.code = `RELEASE_${failure}`
  }
}

/** Captured result of one external command. */
export interface ReleaseCommandResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Runs an external command and captures its output; injectable so fixtures never need real `dpkg-deb`. */
export type ReleaseCommandRunner = (command: string, args: readonly string[]) => ReleaseCommandResult

/** One prepared or verifiable release suite. */
export interface ReleaseSuiteOptions {
  readonly version: string
  readonly root?: string
  readonly commit?: string
  readonly repository?: string
  readonly minBytes?: number
  readonly maxBytes?: number
  readonly environment?: NodeJS.ProcessEnv
  readonly command?: ReleaseCommandRunner
}

/** Options for `prepare`, which additionally locates evidence and writes the output directory. */
export interface PrepareOptions extends ReleaseSuiteOptions {
  readonly out: string
  readonly run?: string
  readonly artifacts?: string
  readonly createdAt?: string
  readonly highlights?: string
}

/** Options for `verify-suite`, which re-checks an already written directory. */
export interface VerifySuiteOptions extends ReleaseSuiteOptions {
  readonly dir: string
}

/** Parsed `prepare` command line. */
export interface PrepareInvocation extends PrepareOptions {
  readonly kind: 'prepare'
}

/** Parsed `verify-suite` command line. */
export interface VerifySuiteInvocation extends VerifySuiteOptions {
  readonly kind: 'verify-suite'
}

/** Parsed release helper command. */
export type ReleaseInvocation = PrepareInvocation | VerifySuiteInvocation

/** Parsed and validated packaging-run evidence. */
export interface PackagingEvidence {
  readonly id: string
  readonly startedAt: string
  readonly node: string
  readonly commit: string
  readonly stageCount: number
}

/** The single `.deb` a release suite publishes. */
export interface ReleaseArtifact {
  readonly name: string
  readonly path: string
  readonly bytes: number
  readonly sha256: string
}

/** One `SHA256SUMS` line. */
export interface SumEntry {
  readonly sha256: string
  readonly name: string
}

/** Release build record written beside the assets. */
export interface ReleaseRecord {
  readonly schemaVersion: 1
  readonly repository: string
  readonly workflowRunUrl: string | null
  readonly ref: string | null
  readonly commit: string
  readonly version: string
  readonly upstreamTag: string
  readonly node: string
  readonly pnpm: string | null
  readonly gh: string | null
  readonly dpkgDeb: string | null
  readonly deb: { readonly name: string; readonly bytes: number; readonly sha256: string }
  readonly packagingRun: { readonly id: string; readonly startedAt: string }
  readonly createdAt: string
}

/** Everything the prepared notes need; assembled from validated evidence. */
export interface ReleaseNotesInput {
  readonly version: string
  readonly commit: string
  readonly upstreamTag: string
  readonly deb: ReleaseArtifact
  readonly evidence: PackagingEvidence
  readonly highlights: string | null
}

/**
 * Translate a product version into the Debian upstream version electron-builder writes.
 * @param version - Product version such as `0.2.3-alpha.2`.
 * @returns Debian version such as `0.2.3~alpha.2`.
 */
export function debianVersion(version: string): string {
  return version.replaceAll('-', '~')
}

/**
 * Run a command with a captured, locale-stable environment.
 * @param command - Executable name or path.
 * @param args - Arguments passed verbatim.
 * @returns Exit status plus stdout and stderr; a spawn failure reports status `null`.
 */
export function runReleaseCommand(command: string, args: readonly string[]): ReleaseCommandResult {
  const result = spawnSync(command, [...args], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
    maxBuffer: 128 * 1024 * 1024,
  })
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.error === undefined ? result.stderr : `${result.stderr}${result.error.message}\n`,
  }
}

function fail(failure: ReleaseFailure, message: string, options?: ErrorOptions): never {
  throw new ReleaseError(failure, message, options)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireRecord(value: unknown, context: string, failure: ReleaseFailure = 'EVIDENCE'): Record<string, unknown> {
  if (!isRecord(value)) fail(failure, `${context} 必须是 JSON 对象`)
  return value
}

function requireString(object: Record<string, unknown>, field: string, context: string): string {
  const value = object[field]
  if (typeof value !== 'string' || value.length === 0) fail('EVIDENCE', `${context}: ${field} 缺失或不是非空字符串`)
  return value
}

function requireBoolean(object: Record<string, unknown>, field: string, expected: boolean, context: string): void {
  if (object[field] !== expected) fail('EVIDENCE', `${context}: ${field} 必须为 ${String(expected)}`)
}

function parseJsonFile(path: string, context: string): unknown {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    fail('EVIDENCE', `${context}: 无法读取 ${path}`, { cause: error })
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    fail('EVIDENCE', `${context}: ${path} 不是合法 JSON`, { cause: error })
  }
}

function parseArgumentsFailure(message: string): never {
  fail('USAGE', `${message}\n${usage()}`)
}

function usage(): string {
  return [
    'usage: release-linux-desktop.ts prepare --version <v> --out <dir> [--run <run-dir>] [--artifacts <dir>] [--commit <sha>] [--repository <owner/name>] [--created-at <iso>] [--highlights <file>] [--min-bytes <n>] [--max-bytes <n>]',
    '       release-linux-desktop.ts verify-suite --version <v> --dir <dir> [--commit <sha>] [--repository <owner/name>] [--min-bytes <n>] [--max-bytes <n>]',
  ].join('\n')
}

const PREPARE_FLAGS = new Set(['--version', '--out', '--run', '--artifacts', '--commit', '--repository', '--created-at', '--highlights', '--min-bytes', '--max-bytes'])
const VERIFY_FLAGS = new Set(['--version', '--dir', '--commit', '--repository', '--min-bytes', '--max-bytes'])

function readFlags(tokens: readonly string[], allowed: ReadonlySet<string>): Map<string, string> {
  const values = new Map<string, string>()
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]
    if (token === undefined) break
    if (!token.startsWith('--')) parseArgumentsFailure(`意外的位置参数 ${token}`)
    const separator = token.indexOf('=')
    const name = separator === -1 ? token : token.slice(0, separator)
    if (!allowed.has(name)) parseArgumentsFailure(`不支持选项 ${name}`)
    if (values.has(name)) parseArgumentsFailure(`选项 ${name} 重复`)
    let value: string | undefined
    if (separator === -1) {
      index += 1
      value = tokens[index]
    } else {
      value = token.slice(separator + 1)
    }
    if (value === undefined || value.length === 0 || value.startsWith('--')) parseArgumentsFailure(`选项 ${name} 缺少值`)
    values.set(name, value)
  }
  return values
}

function requireFlag(values: ReadonlyMap<string, string>, name: string): string {
  const value = values.get(name)
  if (value === undefined) parseArgumentsFailure(`缺少必需选项 ${name}`)
  return value
}

function parseVersion(value: string): string {
  if (!VERSION_PATTERN.test(value)) parseArgumentsFailure(`版本 ${value} 不是 x.y.z 形式的语义化版本`)
  return value
}

function parseCommit(value: string): string {
  if (!COMMIT_PATTERN.test(value)) parseArgumentsFailure(`提交 ${value} 必须是 40 位小写十六进制 SHA`)
  return value
}

function parseRepository(value: string): string {
  if (!REPOSITORY_PATTERN.test(value)) parseArgumentsFailure(`仓库 ${value} 必须是 owner/name 形式`)
  return value
}

function parseByteLimit(values: ReadonlyMap<string, string>, name: string, fallback: number): number {
  const raw = values.get(name)
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw)) parseArgumentsFailure(`选项 ${name} 必须是正整数`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1) parseArgumentsFailure(`选项 ${name} 必须是正整数`)
  return value
}

function parseByteBounds(values: ReadonlyMap<string, string>): { readonly minBytes: number; readonly maxBytes: number } {
  const minBytes = parseByteLimit(values, '--min-bytes', DEFAULT_MIN_BYTES)
  const maxBytes = parseByteLimit(values, '--max-bytes', DEFAULT_MAX_BYTES)
  if (minBytes >= maxBytes) parseArgumentsFailure('--min-bytes 必须小于 --max-bytes')
  return { minBytes, maxBytes }
}

/**
 * Parse the helper command line without touching the filesystem.
 * @param argv - Arguments after the script name.
 * @returns A fully validated invocation.
 */
export function parseReleaseArguments(argv: readonly string[]): ReleaseInvocation {
  const [command, ...rest] = argv
  if (command !== 'prepare' && command !== 'verify-suite') parseArgumentsFailure(`未知子命令 ${command ?? ''}`)
  const values = readFlags(rest, command === 'prepare' ? PREPARE_FLAGS : VERIFY_FLAGS)
  const version = parseVersion(requireFlag(values, '--version'))
  const commit = values.get('--commit')
  const repository = values.get('--repository')
  const bounds = parseByteBounds(values)
  const shared = {
    version,
    ...(commit === undefined ? {} : { commit: parseCommit(commit) }),
    ...(repository === undefined ? {} : { repository: parseRepository(repository) }),
    ...bounds,
  }
  if (command === 'verify-suite') return { kind: command, dir: requireFlag(values, '--dir'), ...shared }
  const createdAt = values.get('--created-at')
  if (createdAt !== undefined && Number.isNaN(Date.parse(createdAt))) parseArgumentsFailure(`--created-at 不是 ISO 时间：${createdAt}`)
  const run = values.get('--run')
  const artifacts = values.get('--artifacts')
  const highlights = values.get('--highlights')
  return {
    kind: command,
    out: requireFlag(values, '--out'),
    ...(run === undefined ? {} : { run }),
    ...(artifacts === undefined ? {} : { artifacts }),
    ...(highlights === undefined ? {} : { highlights }),
    ...(createdAt === undefined ? {} : { createdAt: new Date(createdAt).toISOString() }),
    ...shared,
  }
}

function resolveExpectedCommit(options: ReleaseSuiteOptions): string {
  if (options.commit !== undefined) return parseCommit(options.commit)
  const environment = options.environment ?? process.env
  const fromEnvironment = environment.GITHUB_SHA
  if (fromEnvironment !== undefined && fromEnvironment.length !== 0) return parseCommit(fromEnvironment)
  const root = resolve(options.root ?? resolve(import.meta.dirname, '..'))
  const result = (options.command ?? runReleaseCommand)('git', ['-C', root, 'rev-parse', 'HEAD'])
  if (result.status !== 0) fail('USAGE', `无法确定构建提交：git rev-parse HEAD 退出 ${String(result.status)}；请显式传入 --commit`)
  return parseCommit(result.stdout.trim())
}

function resolveRepositoryIdentity(options: ReleaseSuiteOptions): string {
  if (options.repository !== undefined) return parseRepository(options.repository)
  const environment = options.environment ?? process.env
  const fromEnvironment = environment.GITHUB_REPOSITORY
  if (fromEnvironment !== undefined && fromEnvironment.length !== 0) return parseRepository(fromEnvironment)
  const root = resolve(options.root ?? resolve(import.meta.dirname, '..'))
  const result = (options.command ?? runReleaseCommand)('git', ['-C', root, 'config', '--get', 'remote.origin.url'])
  const match = /github\.com[:/](?<slug>[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/u.exec(result.stdout.trim())
  const slug = match?.groups?.slug
  if (result.status !== 0 || slug === undefined) {
    fail('USAGE', '无法确定仓库：设置 GITHUB_REPOSITORY 或传入 --repository owner/name')
  }
  return parseRepository(slug)
}

function workflowRunUrl(environment: NodeJS.ProcessEnv): string | null {
  const server = environment.GITHUB_SERVER_URL
  const repository = environment.GITHUB_REPOSITORY
  const run = environment.GITHUB_RUN_ID
  if (server === undefined || repository === undefined || run === undefined) return null
  return `${server}/${repository}/actions/runs/${run}`
}

/**
 * Locate the newest packaging run holding both `run.json` and `result.json`.
 * @param runsRoot - `packaging-runs` directory.
 * @returns Absolute run directory.
 */
export function findLatestPackagingRun(runsRoot: string): string {
  if (!existsSync(runsRoot)) fail('EVIDENCE', `打包记录目录不存在：${runsRoot}`)
  const candidates = readdirSync(runsRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .filter(name => existsSync(join(runsRoot, name, 'run.json')) && existsSync(join(runsRoot, name, 'result.json')))
    .sort()
    .reverse()
  const latest = candidates[0]
  if (latest === undefined) fail('EVIDENCE', `${runsRoot} 下没有同时包含 run.json 与 result.json 的打包记录`)
  return join(runsRoot, latest)
}

/**
 * Validate one packaging run against the requested version and commit.
 * @param runDirectory - Directory holding `run.json` and `result.json`.
 * @param version - Version the release publishes.
 * @param expectedCommit - Commit the evidence must name.
 * @returns Normalized evidence used by the build record and notes.
 */
export function readPackagingEvidence(runDirectory: string, version: string, expectedCommit: string): PackagingEvidence {
  const run = requireRecord(parseJsonFile(join(runDirectory, 'run.json'), 'run.json'), 'run.json')
  if (run.target !== 'linux-x64') fail('EVIDENCE', `run.json: target 必须为 linux-x64，实际 ${String(run.target)}`)
  requireBoolean(run, 'unsigned', true, 'run.json')
  requireBoolean(run, 'directory', false, 'run.json')
  requireBoolean(run, 'prepareOnly', false, 'run.json')
  requireBoolean(run, 'dirty', false, 'run.json')
  if (run.version !== version) fail('EVIDENCE', `run.json: version 为 ${String(run.version)}，发布版本为 ${version}`)
  const productVersion = requireString(run, 'productVersion', 'run.json')
  if (productVersion !== version) fail('EVIDENCE', `run.json: productVersion 为 ${productVersion}，发布版本为 ${version}`)
  const commit = requireString(run, 'commit', 'run.json')
  if (commit !== expectedCommit) fail('EVIDENCE', `run.json: commit 为 ${commit}，期望 ${expectedCommit}`)
  const startedAt = requireString(run, 'startedAt', 'run.json')
  if (Number.isNaN(Date.parse(startedAt))) fail('EVIDENCE', `run.json: startedAt 不是 ISO 时间：${startedAt}`)
  const node = requireString(run, 'node', 'run.json')

  const result = requireRecord(parseJsonFile(join(runDirectory, 'result.json'), 'result.json'), 'result.json')
  requireBoolean(result, 'success', true, 'result.json')
  const stages = result.stages
  if (!Array.isArray(stages) || stages.length === 0) fail('EVIDENCE', 'result.json: stages 必须是非空数组')
  const stageList: unknown[] = stages
  const names: string[] = []
  const rejected: string[] = []
  for (const [index, stage] of stageList.entries()) {
    if (!isRecord(stage)) fail('EVIDENCE', `result.json: stages[${index}] 不是对象`)
    const name = typeof stage.stage === 'string' ? stage.stage : `stages[${index}]`
    names.push(name)
    const failures: string[] = []
    if (stage.success === undefined && stage.code === undefined) failures.push('未记录 success 或 code')
    if (stage.success === false) failures.push('success=false')
    if (stage.code !== undefined && stage.code !== 0) failures.push(`code=${describeRecordedValue(stage.code)}`)
    if (stage.signal !== undefined && stage.signal !== null) failures.push(`signal=${describeRecordedValue(stage.signal)}`)
    for (const flag of ['timedOut', 'fatalObserved', 'launchError', 'outputError', 'terminationError'] as const) {
      if (stage[flag] === true) failures.push(`${flag}=true`)
    }
    if (failures.length !== 0) rejected.push(`${name} (${failures.join(', ')})`)
  }
  if (rejected.length !== 0) fail('EVIDENCE', `result.json: 打包 stage 未全部成功：${rejected.join('；')}`)
  for (const required of REQUIRED_STAGES) {
    if (!names.some(name => name === required || name.includes(required))) {
      fail('EVIDENCE', `result.json: 缺少 ${required} stage；无法证明 PTC/Office 冒烟与 Linux 打包执行过`)
    }
  }
  return {
    id: runDirectory.split(/[\\/]/u).filter(Boolean).at(-1) ?? runDirectory,
    startedAt,
    node,
    commit,
    stageCount: stages.length,
  }
}

/**
 * Locate the single unsigned `.deb` this version publishes.
 * @param artifactsDirectory - `unsigned-artifacts` directory.
 * @param version - Version the release publishes.
 * @param minBytes - Lower size bound rejecting truncated or debug builds.
 * @param maxBytes - Upper size bound rejecting accidental bundles.
 * @returns The unique matching artifact.
 */
export function locateReleaseArtifact(
  artifactsDirectory: string,
  version: string,
  minBytes: number,
  maxBytes: number,
): { readonly name: string; readonly path: string; readonly bytes: number } {
  const expected = `${PACKAGE_NAME}-${version}-linux-${ARCHITECTURE}-unsigned.deb`
  if (!existsSync(artifactsDirectory)) fail('ARTIFACT', `产物目录不存在：${artifactsDirectory}`)
  const entries = readdirSync(artifactsDirectory, { withFileTypes: true })
  const matches = entries.filter(entry => entry.isFile() && entry.name.endsWith('.deb') && entry.name === expected)
  if (matches.length !== 1) fail('ARTIFACT', `${artifactsDirectory} 中必须恰好有一个 ${expected}，实际 ${String(matches.length)} 个`)
  const path = join(artifactsDirectory, expected)
  const bytes = statSync(path).size
  if (bytes < minBytes || bytes > maxBytes) {
    fail('ARTIFACT', `${expected} 大小为 ${String(bytes)} 字节，超出 ${String(minBytes)}–${String(maxBytes)} 字节范围`)
  }
  return { name: expected, path, bytes }
}

/**
 * Split `dpkg-deb --field` output into control fields, folding continuation lines.
 * @param stdout - Raw control stanza.
 * @returns Field values keyed by field name.
 */
export function parseControlFields(stdout: string): Map<string, string> {
  const fields = new Map<string, string>()
  let current: string | undefined
  for (const line of stdout.split('\n')) {
    if (line.length === 0) continue
    if ((line.startsWith(' ') || line.startsWith('\t')) && current !== undefined) {
      fields.set(current, `${fields.get(current) ?? ''}\n${line.trimStart()}`)
      continue
    }
    const separator = line.indexOf(':')
    if (separator === -1) fail('METADATA', `dpkg-deb --field 输出行无法解析：${line}`)
    current = line.slice(0, separator).trim()
    fields.set(current, line.slice(separator + 1).trim())
  }
  return fields
}

function dependsAlternatives(value: string): readonly string[][] {
  return value.split(',').map(group => group.split('|').map(alternative => alternative.trim().replace(/:any$/u, '').replace(/\s*\(.*\)$/u, '').trim()))
}

/**
 * Validate Debian control fields against the community package contract.
 * @param fields - Parsed control fields.
 * @param version - Version the release publishes.
 * @returns Problems found; an empty array means the metadata is publishable.
 */
export function validateDebianControl(fields: ReadonlyMap<string, string>, version: string): string[] {
  const problems: string[] = []
  const expected: Readonly<Record<string, string>> = {
    Package: PACKAGE_NAME,
    Architecture: ARCHITECTURE,
    Version: debianVersion(version),
    License: 'MIT',
  }
  for (const [field, value] of Object.entries(expected)) {
    const actual = fields.get(field)
    if (actual !== value) problems.push(`${field} 必须为 ${value}，实际 ${actual ?? '(缺失)'}`)
  }
  for (const field of ['Maintainer', 'Section', 'Priority', 'Description'] as const) {
    if ((fields.get(field) ?? '').length === 0) problems.push(`${field} 必须非空`)
  }
  const homepage = fields.get('Homepage') ?? ''
  if (!/^https:\/\/github\.com\/[^/\s]+\/[^/\s]+$/u.test(homepage)) problems.push(`Homepage 必须是 GitHub https 项目地址，实际 ${homepage === '' ? '(缺失)' : homepage}`)
  const groups = dependsAlternatives(fields.get('Depends') ?? '')
  for (const [traditional, t64] of REQUIRED_DEPENDS) {
    if (!groups.some(group => group.includes(traditional) && group.includes(t64))) {
      problems.push(`Depends 缺少 ${traditional} | ${t64} 备选组`)
    }
  }
  for (const name of REQUIRED_SINGLE_DEPENDS) {
    if (!groups.some(group => group.includes(name))) problems.push(`Depends 缺少 ${name}`)
  }
  return problems
}

function describeRecordedValue(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/**
 * Split `dpkg-deb --contents` output into the payload paths it lists.
 * @param stdout - Raw `dpkg-deb --contents` output.
 * @returns Payload paths as listed, without link targets.
 */
export function debianContentPaths(stdout: string): string[] {
  const paths: string[] = []
  for (const line of stdout.split('\n')) {
    const start = line.indexOf('./')
    if (start === -1) continue
    const path = line.slice(start).split(' -> ').at(0)
    if (path !== undefined) paths.push(path)
  }
  return paths
}

/**
 * Validate the packaged file list: desktop entry and application tree present, no package-owned `/usr/bin` link.
 * @param stdout - Raw `dpkg-deb --contents` output.
 * @returns Problems found; an empty array means the contents are publishable.
 */
export function validateDebianContents(stdout: string): string[] {
  const problems: string[] = []
  const paths = debianContentPaths(stdout)
  if (paths.length === 0) return ['dpkg-deb --contents 输出为空']
  if (!paths.includes('./usr/share/applications/dsh-linux-desktop.desktop')) {
    problems.push('缺少 ./usr/share/applications/dsh-linux-desktop.desktop')
  }
  if (!paths.some(path => path.startsWith('./opt/DSH Linux Desktop/'))) {
    problems.push('缺少 ./opt/DSH Linux Desktop/ 应用树')
  }
  const owned = paths.find(path => path.startsWith('./usr/bin/'))
  if (owned !== undefined) problems.push(`安装包不得包含 ${owned}；该命令链接由 postinst 建立`)
  return problems
}

/**
 * Validate the control archive listing required for maintainer-script and checksum behavior.
 * @param stdout - Raw `dpkg-deb --info` output under `LC_ALL=C`.
 * @returns Problems found; an empty array means the archive listing is publishable.
 */
export function validateDebianInfo(stdout: string): string[] {
  const problems: string[] = []
  if (!/new Debian package, version 2\.0/u.test(stdout)) problems.push('dpkg-deb --info 未报告 Debian 2.0 格式')
  for (const member of ['control', 'md5sums', 'postinst', 'postrm'] as const) {
    if (!new RegExp(`\\s${member}(?:\\s|$)`, 'mu').test(stdout)) problems.push(`控制归档缺少 ${member}`)
  }
  return problems
}

function runDpkg(command: ReleaseCommandRunner, args: readonly string[]): string {
  const result = command('dpkg-deb', args)
  if (result.status !== 0) fail('METADATA', `dpkg-deb ${args.join(' ')} 退出 ${String(result.status)}：${result.stderr.trim()}`)
  return result.stdout
}

/**
 * Hash a file without loading it into memory.
 * @param path - File to hash.
 * @returns Lowercase hexadecimal SHA-256 digest.
 */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) hash.update(chunk)
  return hash.digest('hex')
}

/**
 * Render `SHA256SUMS` with byte-order file names and the two-space separator `sha256sum -c` expects.
 * @param entries - One entry per published asset.
 * @returns File contents ending in one newline.
 */
export function renderSha256Sums(entries: readonly SumEntry[]): string {
  if (entries.length === 0) fail('SUITE', 'SHA256SUMS 至少需要一个条目')
  const sorted = [...entries].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  return `${sorted.map(entry => `${entry.sha256}  ${entry.name}`).join('\n')}\n`
}

/**
 * Parse `SHA256SUMS` strictly so a rewritten or malformed file cannot pass verification.
 * @param text - File contents.
 * @returns Entries in file order.
 */
export function parseSha256Sums(text: string): SumEntry[] {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  if (lines.length === 0) fail('SUITE', 'SHA256SUMS 为空')
  const entries: SumEntry[] = []
  for (const [index, line] of lines.entries()) {
    const match = /^(?<sha256>[0-9a-f]{64}) {2}(?<name>[0-9A-Za-z._+-]+)$/u.exec(line)
    const sha256 = match?.groups?.sha256
    const name = match?.groups?.name
    if (sha256 === undefined || name === undefined) fail('SUITE', `SHA256SUMS 第 ${String(index + 1)} 行格式无效：${line}`)
    entries.push({ sha256, name })
  }
  return entries
}

/**
 * Render the build record with a fixed field order.
 * @param releaseRecord - Validated release facts.
 * @returns Pretty-printed JSON ending in one newline.
 */
export function renderReleaseRecord(releaseRecord: ReleaseRecord): string {
  return `${JSON.stringify(releaseRecord, null, 2)}\n`
}

/**
 * Render the release notes published as the release body and attached as a clearsigned file.
 * @param input - Version, upstream tag, commit, artifact, evidence, and optional highlights.
 * @returns Markdown ending in one newline.
 */
export function renderReleaseNotes(input: ReleaseNotesInput): string {
  const { version, commit, upstreamTag, deb, evidence, highlights } = input
  return [
    `# DSH Linux Desktop ${version} (community build)`,
    '',
    'Unofficial Debian package for amd64, built from this repository by the Linux desktop release workflow.',
    '',
    `- Upstream release: \`${upstreamTag}\``,
    `- Community commit: \`${commit}\``,
    `- Packaging run: \`${evidence.id}\` (Node ${evidence.node}, ${String(evidence.stageCount)} successful stages)`,
    `- Package: \`${deb.name}\` (${String(deb.bytes)} bytes, SHA-256 \`${deb.sha256}\`)`,
    '',
    '## Install',
    '',
    '```sh',
    'gpg --import dsh-linux-desktop-signing-key.asc   # first time only',
    'gpg --verify SHA256SUMS.asc SHA256SUMS',
    'sha256sum -c SHA256SUMS',
    `sudo apt install ./${deb.name}`,
    '```',
    '',
    '## Verification',
    '',
    '`SHA256SUMS.asc` is a detached OpenPGP signature over `SHA256SUMS`; `release-notes.md.asc` is a cleartext signature over this file:',
    '',
    '```sh',
    'gpg --verify release-notes.md.asc',
    '```',
    '',
    'Compare the signing-key fingerprint GPG prints with the one in this release body and with `COMMUNITY-LINUX.md`. The signature binds these bytes to the workflow and commit that produced them; it is not a code audit.',
    '',
    '## Highlights',
    '',
    highlights === null ? '_No additional highlights recorded._' : highlights,
    '',
    '## Known limitations',
    '',
    '- The Debian payload is not signed at the dpkg level; the signature covers `SHA256SUMS` and these notes.',
    '- No in-app automatic updates.',
    '- Only `amd64` is packaged.',
    '- Office conversion uses the bundled WASM engine.',
    '',
  ].join('\n')
}

function toolVersion(command: ReleaseCommandRunner, executable: string, args: readonly string[]): string | null {
  const result = command(executable, args)
  if (result.status !== 0) return null
  const first = result.stdout.trim().split('\n')[0]
  return first === undefined || first.length === 0 ? null : first
}

function readHighlights(path: string | undefined): string | null {
  if (path === undefined) return null
  let text: string
  try {
    text = readFileSync(path, 'utf8').trim()
  } catch (error) {
    fail('USAGE', `无法读取 --highlights 文件 ${path}`, { cause: error })
  }
  if (text.length === 0) fail('USAGE', `--highlights 文件 ${path} 为空`)
  return text
}

function prepareOutputDirectory(out: string, debName: string): void {
  mkdirSync(out, { recursive: true })
  const allowed = new Set<string>([debName, ...RELEASE_SUITE_FILES])
  for (const entry of readdirSync(out)) {
    if (!allowed.has(entry)) fail('SUITE', `输出目录 ${out} 含未知条目 ${entry}；发布套件只覆盖自身文件`)
  }
}

function assertSuiteFileSet(directory: string, debName: string): void {
  const entries = readdirSync(directory).sort()
  const expected = [debName, ...RELEASE_SUITE_FILES].sort()
  const unexpected = entries.filter(entry => !expected.includes(entry))
  const missing = expected.filter(entry => !entries.includes(entry))
  if (unexpected.length !== 0) fail('SUITE', `发布套件含未知条目：${unexpected.join(', ')}`)
  if (missing.length !== 0) fail('SUITE', `发布套件缺少条目：${missing.join(', ')}`)
}

/**
 * Validate evidence, artifact, and Debian metadata, then write the release suite.
 * @param options - Version, evidence location, artifact directory, and output directory.
 * @returns The validated artifact and written paths.
 */
export async function prepareRelease(options: PrepareOptions): Promise<{ readonly artifact: ReleaseArtifact; readonly out: string }> {
  const command = options.command ?? runReleaseCommand
  const root = resolve(options.root ?? resolve(import.meta.dirname, '..'))
  const minBytes = options.minBytes ?? DEFAULT_MIN_BYTES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  const commit = resolveExpectedCommit({ ...options, root, command })
  const repository = resolveRepositoryIdentity({ ...options, root, command })
  const runDirectory = options.run ?? findLatestPackagingRun(join(root, 'apps/desktop/.desktop-build/packaging-runs'))
  const evidence = readPackagingEvidence(runDirectory, options.version, commit)
  const located = locateReleaseArtifact(
    options.artifacts ?? join(root, 'apps/desktop/.desktop-build/targets/linux-x64/unsigned-artifacts'),
    options.version,
    minBytes,
    maxBytes,
  )

  const fields = parseControlFields(runDpkg(command, ['--field', located.path]))
  const problems = [
    ...validateDebianControl(fields, options.version),
    ...validateDebianContents(runDpkg(command, ['--contents', located.path])),
    ...validateDebianInfo(runDpkg(command, ['--info', located.path])),
  ]
  if (problems.length !== 0) fail('METADATA', `${located.name} 元数据不可发布：\n${problems.join('\n')}`)

  const sha256 = await sha256File(located.path)
  const artifact: ReleaseArtifact = { ...located, sha256 }
  const out = resolve(options.out)
  if (out === resolve(located.path)) fail('USAGE', '--out 不能等于产物目录')
  prepareOutputDirectory(out, located.name)
  copyFileSync(located.path, join(out, located.name))
  const copiedSha = await sha256File(join(out, located.name))
  if (copiedSha !== sha256) fail('SUITE', `复制到 ${out} 的 ${located.name} 哈希不一致`)

  writeFileSync(join(out, 'SHA256SUMS'), renderSha256Sums([{ sha256, name: located.name }]), { flag: 'w' })
  const releaseRecord: ReleaseRecord = {
    schemaVersion: 1,
    repository,
    workflowRunUrl: workflowRunUrl(options.environment ?? process.env),
    ref: (options.environment ?? process.env).GITHUB_REF ?? null,
    commit,
    version: options.version,
    upstreamTag: COMMUNITY_UPSTREAM.release,
    node: evidence.node,
    pnpm: toolVersion(command, 'pnpm', ['--version']),
    gh: toolVersion(command, 'gh', ['--version']),
    dpkgDeb: toolVersion(command, 'dpkg-deb', ['--version']),
    deb: { name: artifact.name, bytes: artifact.bytes, sha256: artifact.sha256 },
    packagingRun: { id: evidence.id, startedAt: evidence.startedAt },
    createdAt: options.createdAt ?? new Date().toISOString(),
  }
  writeFileSync(join(out, 'build-record.json'), renderReleaseRecord(releaseRecord), { flag: 'w' })
  writeFileSync(join(out, 'release-notes.md'), renderReleaseNotes({
    version: options.version,
    commit,
    upstreamTag: COMMUNITY_UPSTREAM.release,
    deb: artifact,
    evidence,
    highlights: readHighlights(options.highlights),
  }), { flag: 'w' })
  copyFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), join(out, 'THIRD_PARTY_NOTICES.md'))

  const written = parseSha256Sums(readFileSync(join(out, 'SHA256SUMS'), 'utf8'))
  const writtenEntry = written[0]
  if (written.length !== 1
    || writtenEntry === undefined
    || writtenEntry.name !== artifact.name
    || writtenEntry.sha256 !== artifact.sha256) {
    fail('SUITE', '回读 SHA256SUMS 与现算哈希不一致')
  }
  return { artifact, out }
}

/**
 * Re-verify a downloaded release suite without trusting its own sums file.
 * @param options - Version, suite directory, and expected commit.
 * @returns The verified artifact facts.
 */
export async function verifySuite(options: VerifySuiteOptions): Promise<ReleaseArtifact> {
  const command = options.command ?? runReleaseCommand
  const root = resolve(options.root ?? resolve(import.meta.dirname, '..'))
  const directory = resolve(options.dir)
  const commit = resolveExpectedCommit({ ...options, root, command })
  const repository = resolveRepositoryIdentity({ ...options, root, command })
  const debName = `${PACKAGE_NAME}-${options.version}-linux-${ARCHITECTURE}-unsigned.deb`
  assertSuiteFileSet(directory, debName)

  const sums = parseSha256Sums(readFileSync(join(directory, 'SHA256SUMS'), 'utf8'))
  const entry = sums[0]
  if (sums.length !== 1 || entry === undefined) fail('SUITE', `SHA256SUMS 必须恰好列出一个发布资产，实际 ${String(sums.length)} 个`)
  if (entry.name !== debName) fail('SUITE', `SHA256SUMS 列出 ${entry.name}，期望 ${debName}`)
  const debPath = join(directory, debName)
  const bytes = statSync(debPath).size
  const minBytes = options.minBytes ?? DEFAULT_MIN_BYTES
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
  if (bytes < minBytes || bytes > maxBytes) fail('SUITE', `${debName} 大小为 ${String(bytes)} 字节，超出 ${String(minBytes)}–${String(maxBytes)} 字节范围`)
  const sha256 = await sha256File(debPath)
  if (sha256 !== entry.sha256) fail('SUITE', `${debName} 的 SHA-256 与 SHA256SUMS 不一致`)

  const releaseRecord = requireRecord(parseJsonFile(join(directory, 'build-record.json'), 'build-record.json'), 'build-record.json', 'SUITE')
  if (releaseRecord.schemaVersion !== 1) fail('SUITE', 'build-record.json: schemaVersion 必须为 1')
  const recordedVersion = requireString(releaseRecord, 'version', 'build-record.json')
  if (recordedVersion !== options.version) fail('SUITE', `build-record.json: version 为 ${recordedVersion}，期望 ${options.version}`)
  const recordedCommit = requireString(releaseRecord, 'commit', 'build-record.json')
  if (recordedCommit !== commit) fail('SUITE', `build-record.json: commit 为 ${recordedCommit}，期望 ${commit}`)
  const recordedRepository = requireString(releaseRecord, 'repository', 'build-record.json')
  if (recordedRepository !== repository) fail('SUITE', `build-record.json: repository 为 ${recordedRepository}，期望 ${repository}`)
  const upstreamTag = requireString(releaseRecord, 'upstreamTag', 'build-record.json')
  if (upstreamTag !== COMMUNITY_UPSTREAM.release) fail('SUITE', `build-record.json: upstreamTag 为 ${upstreamTag}，期望 ${COMMUNITY_UPSTREAM.release}`)
  const deb = requireRecord(releaseRecord.deb, 'build-record.json: deb', 'SUITE')
  if (deb.name !== debName) fail('SUITE', `build-record.json: deb.name 为 ${String(deb.name)}，期望 ${debName}`)
  if (deb.bytes !== bytes) fail('SUITE', `build-record.json: deb.bytes 为 ${String(deb.bytes)}，期望 ${String(bytes)}`)
  if (deb.sha256 !== sha256) fail('SUITE', 'build-record.json: deb.sha256 与现算哈希不一致')

  const problems = [
    ...validateDebianControl(parseControlFields(runDpkg(command, ['--field', debPath])), options.version),
    ...validateDebianContents(runDpkg(command, ['--contents', debPath])),
    ...validateDebianInfo(runDpkg(command, ['--info', debPath])),
  ]
  if (problems.length !== 0) fail('SUITE', `${debName} 复核失败：\n${problems.join('\n')}`)

  const notes = readFileSync(join(directory, 'release-notes.md'), 'utf8')
  for (const required of ['sha256sum -c SHA256SUMS', 'gpg --verify SHA256SUMS.asc SHA256SUMS', COMMUNITY_UPSTREAM.release] as const) {
    if (!notes.includes(required)) fail('SUITE', `release-notes.md 缺少 ${required}`)
  }
  const notices = readFileSync(join(directory, 'THIRD_PARTY_NOTICES.md'), 'utf8')
  if (notices !== readFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8')) {
    fail('SUITE', 'THIRD_PARTY_NOTICES.md 与仓库当前版本不一致')
  }
  return { name: debName, path: debPath, bytes, sha256 }
}

/**
 * Run one helper command, reporting `ReleaseError` messages and returning its exit code.
 * @param argv - Arguments after the script name.
 * @returns `0` on success, `2` for usage errors, `1` for rejected evidence or suites.
 */
export async function main(argv: readonly string[]): Promise<number> {
  try {
    const invocation = parseReleaseArguments(argv)
    if (invocation.kind === 'prepare') {
      const prepared = await prepareRelease(invocation)
      console.log(`release-linux-desktop: prepared ${prepared.out}`)
      console.log(`  deb: ${prepared.artifact.name} (${String(prepared.artifact.bytes)} bytes, sha256 ${prepared.artifact.sha256})`)
    } else {
      const verified = await verifySuite(invocation)
      console.log(`release-linux-desktop: verified ${verified.name} (${String(verified.bytes)} bytes, sha256 ${verified.sha256})`)
    }
    return 0
  } catch (error) {
    if (error instanceof ReleaseError) {
      console.error(`release-linux-desktop: ${error.message}`)
      return error.failure === 'USAGE' ? 2 : 1
    }
    throw error
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
}
