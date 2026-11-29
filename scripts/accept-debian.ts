/**
 * Debian 12/13 acceptance for the community Linux Desktop package: verify one `.deb`, install,
 * upgrade over the previous version, uninstall without losing user data, and reproduce the stale
 * process that survives an overwrite install.
 *
 * Run every command inside the environment under test — a Debian container or the target host — so
 * `dpkg` and the package payload are the ones being judged. `smoke-installed` additionally needs a
 * prepared repository (`pnpm install`), because it reuses the packaged-runtime smoke.
 *
 * The script never ends a process it did not start: stale processes are reported with the restart a
 * user must perform, and the only process this script terminates is its own `stale-process` fixture.
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { DESKTOP_HOST_PROTOCOL_VERSION } from '../apps/desktop/src/host-protocol.ts'
import type { DesktopRuntimeDescriptor, DesktopRuntimeFile, DesktopSharedPackage } from '../apps/desktop/src/runtime-tree.ts'
import {
  debianContentPaths,
  debianVersion,
  parseControlFields,
  validateDebianContents,
  validateDebianControl,
  validateDebianInfo,
} from './release-linux-desktop.ts'

/** Package identity this fork publishes; every check names these values rather than repeating them. */
export const DEBIAN_ACCEPTANCE = {
  packageName: 'dsh-desktop-linux',
  executableName: 'dsh-linux-desktop',
  prefix: '/opt/DSH Linux Desktop',
  architecture: 'amd64',
  nodeArchitecture: 'x64',
  primaryNodeVersion: '26.13.1',
  iconSizes: [16, 24, 32, 48, 64, 128, 256, 512, 1024],
  desktopFile: 'dsh-linux-desktop.desktop',
  userDataDirectory: 'DSH Linux Desktop',
  profileName: 'linux-desktop',
} as const

/** Bundles the Desktop web profile mounts; the Host exits without a web application. */
export const FIXTURE_PROFILE_BUNDLES: readonly string[] = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']

/** Version pairs whose Debian ordering the package metadata depends on. */
export const VERSION_ORDERING: readonly (readonly [string, 'lt' | 'gt', string, string])[] = [
  ['0.2.3~alpha.2', 'lt', '0.2.3', '预发布版本排序低于正式版本'],
  ['0.2.3~alpha.2', 'lt', '0.2.3~alpha.10', '数字段按数值比较，而不是按字符串'],
  ['0.2.3~alpha.10', 'lt', '0.2.3~rc.1', 'alpha 排序低于 rc'],
  ['0.2.2~rc.3', 'lt', '0.2.3~alpha.1', '上游版本号优先于预发布后缀'],
]

/** Stable failure classes a caller can branch on without parsing messages. */
export type AcceptanceFailure = 'USAGE' | 'ENVIRONMENT' | 'METADATA' | 'CONTENTS' | 'ORDERING' | 'INSTALL' | 'DATA' | 'STALE' | 'SMOKE' | 'LINTIAN'

/** Acceptance failure carrying the class that rejected the run. */
export class AcceptanceError extends Error {
  readonly failure: AcceptanceFailure
  readonly code: string

  /**
   * @param failure - Stable failure class.
   * @param message - Actionable description naming the rejected input.
   */
  constructor(failure: AcceptanceFailure, message: string) {
    super(message)
    this.name = 'AcceptanceError'
    this.failure = failure
    this.code = `ACCEPT_DEBIAN_${failure}`
  }
}

/** Captured result of one external command. */
export interface AcceptanceCommandResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

/** Runs one external command, optionally with extra environment; injectable so specs never need `dpkg`. */
export type AcceptanceCommandRunner = (
  command: string,
  args: readonly string[],
  options?: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number },
) => AcceptanceCommandResult

/** One process as the kernel reports it. */
export interface ProcessObservation {
  readonly pid: number
  /** `/proc/<pid>/exe` target, including the kernel's ` (deleted)` marker. */
  readonly exe: string
  /** `dev:ino` of the executable inode, empty when unreadable. */
  readonly exeIdentity: string
  /** Real paths of open file descriptors under the install prefix. */
  readonly openPaths: readonly string[]
  /** File-backed mappings under the install prefix. */
  readonly mappedPaths: readonly string[]
  /** Space-joined `/proc/<pid>/cmdline`, which keeps naming the payload after its files are replaced. */
  readonly commandLine: string
}

/** One process still running code that the install no longer contains. */
export interface StaleProcess {
  readonly pid: number
  readonly exe: string
  readonly deletedPaths: readonly string[]
}

/** Source of process facts, so classification is testable without a real process table. */
export interface ProcessObservationReader {
  listProcesses(): readonly number[]
  readExe(pid: number): string
  readIdentity(pid: number): string
  readOpenPaths(pid: number): readonly string[]
  readMappedPaths(pid: number): readonly string[]
  readCommandLine(pid: number): string
}

/** Version facts read from one packaged or installed runtime descriptor. */
export interface RuntimeFacts {
  readonly version: string
  readonly hostProtocolVersion: number
  readonly nodeVersion: string
}

/** Lintian policy shipped beside this script. */
export interface LintianPolicy {
  readonly suppressedTags: readonly { readonly tag: string; readonly reason: string }[]
  readonly allowedErrors: readonly { readonly tag: string; readonly reason: string }[]
}

/** User data the acceptance run seeds before changing package state. */
export interface SeededUserData {
  readonly path: string
  readonly content: string
}

interface InstalledState {
  readonly version: string
  readonly prefix: string
}

interface DebFacts extends RuntimeFacts {
  readonly debianVersion: string
}

interface Invocation {
  readonly command: string
  readonly deb: string | undefined
  readonly oldDeb: string | undefined
  readonly newDeb: string | undefined
  readonly prefix: string | undefined
  readonly to: string | undefined
  readonly home: string
  readonly expectVersion: string | undefined
  readonly lintian: boolean
  readonly purge: boolean
  readonly smoke: boolean
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(failure: AcceptanceFailure, message: string): never {
  throw new AcceptanceError(failure, message)
}

/**
 * Run a command with a locale-stable environment.
 * @param command - Executable name or path.
 * @param args - Arguments passed verbatim.
 * @param options - Extra environment and timeout.
 * @returns Exit status plus captured output; a spawn failure reports status `null`.
 */
export function runAcceptanceCommand(
  command: string, args: readonly string[], options: { readonly env?: NodeJS.ProcessEnv; readonly timeoutMs?: number } = {},
): AcceptanceCommandResult {
  const outcome = spawnSync(command, [...args], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C', LANG: 'C', ...options.env },
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMs,
  }) as { status: number | null; stdout: string | null; stderr: string | null; error?: Error }
  return { status: outcome.status, stdout: outcome.stdout ?? '', stderr: outcome.stderr ?? (outcome.error?.message ?? '') }
}

function requireSuccess(
  run: AcceptanceCommandRunner,
  command: string,
  args: readonly string[],
  failure: AcceptanceFailure,
  env?: NodeJS.ProcessEnv,
): string {
  const result = run(command, args, env === undefined ? {} : { env })
  if (result.status !== 0) {
    fail(failure, `${command} ${args.join(' ')} 退出 ${String(result.status)}：${result.stderr.trim() || result.stdout.trim()}`)
  }
  return result.stdout
}

function isRoot(): boolean {
  return typeof process.getuid === 'function' && process.getuid() === 0
}

function requireRoot(command: string): void {
  if (!isRoot()) fail('ENVIRONMENT', `${command} 需要 root：dpkg 只能改动系统安装状态。请在 Debian 容器或测试主机内以 root 运行。`)
}

function requireDebPath(path: string): string {
  const absolute = resolve(path)
  if (!absolute.endsWith('.deb') || !existsSync(absolute)) fail('USAGE', `--deb 必须是存在的 .deb 文件，实际 ${path}`)
  return absolute
}

function fileIdentity(path: string): string {
  const stat = statSync(path)
  return `${String(stat.dev)}:${String(stat.ino)}`
}

/**
 * Read a file's inode identity when the inode still exists.
 * @param path - Path to inspect, typically `/proc/<pid>/exe`.
 * @returns `dev:ino`, or the empty string when the inode was deleted or the path is unreadable.
 */
export function existingFileIdentity(path: string): string {
  try {
    return fileIdentity(path)
  } catch {
    // A replaced executable can leave /proc/<pid>/exe stat failing with ENOENT; that is deletion, not an error.
    return ''
  }
}

/**
 * Whether a payload path lives under the system temporary directory, which the Linux sandbox masks with a tmpfs.
 * @param path - Payload root.
 * @returns True when `bwrap`'s `--tmpfs /tmp` profile would hide the payload from the sandboxed process.
 */
export function sandboxShadowedPayload(path: string): boolean {
  const root = resolve(path)
  const temporary = resolve(tmpdir())
  return root === temporary || root.startsWith(`${temporary}/`) || root === '/tmp' || root.startsWith('/tmp/')
}

function requireSandboxVisiblePayload(path: string): void {
  if (sandboxShadowedPayload(path)) {
    fail('SMOKE', `载荷位于 ${path}，而 Linux 沙箱会用 tmpfs 挂载 /tmp，导致 PTC 子进程看不到该路径。`
      + '请把载荷解包到 /tmp 之外（工作流的 RUNNER_TEMP 与真实安装目录都在 /tmp 之外）。')
  }
}

/**
 * Validate control fields for acceptance, beyond the release gate.
 * @param fields - Parsed control fields.
 * @param expectedVersion - Product version the run expects, when known.
 * @returns Problems found; an empty array means the metadata is acceptable.
 */
export function acceptanceControlProblems(fields: ReadonlyMap<string, string>, expectedVersion?: string): string[] {
  const version = fields.get('Version') ?? ''
  const productVersion = expectedVersion ?? version.replaceAll('~', '-')
  const problems = [...validateDebianControl(fields, productVersion)]
  if (version.includes('-')) problems.push(`Version 不得包含 '-'（Debian 用 '~' 表达预发布），实际 ${version}`)
  if (!/^\d+\.\d+\.\d+(?:~[0-9A-Za-z.]+)?$/u.test(version)) problems.push(`Version 不符合 Debian 形式，实际 ${version}`)
  if (fields.get('Package') !== DEBIAN_ACCEPTANCE.packageName) problems.push(`Package 必须为 ${DEBIAN_ACCEPTANCE.packageName}`)
  if (fields.get('Architecture') !== DEBIAN_ACCEPTANCE.architecture) problems.push(`Architecture 必须为 ${DEBIAN_ACCEPTANCE.architecture}`)
  return problems
}

/**
 * Validate that the payload carries every runtime file an installed application needs.
 * @param listing - Raw `dpkg-deb --contents` output.
 * @returns Problems found; an empty array means the payload is complete.
 */
export function acceptanceContentsProblems(listing: string): string[] {
  const paths = debianContentPaths(listing)
  const problems = [...validateDebianContents(listing)]
  const required = [
    `./usr/share/doc/${DEBIAN_ACCEPTANCE.packageName}/copyright`,
    `./usr/share/doc/${DEBIAN_ACCEPTANCE.packageName}/THIRD_PARTY_NOTICES.md`,
    `./usr/share/applications/${DEBIAN_ACCEPTANCE.desktopFile}`,
    `./opt/DSH Linux Desktop/${DEBIAN_ACCEPTANCE.executableName}`,
    './opt/DSH Linux Desktop/resources/app.asar',
    './opt/DSH Linux Desktop/resources/tray.png',
    './opt/DSH Linux Desktop/resources/runtime',
    ...DEBIAN_ACCEPTANCE.iconSizes.map(size => `./usr/share/icons/hicolor/${String(size)}x${String(size)}/apps/${DEBIAN_ACCEPTANCE.executableName}.png`),
  ]
  for (const path of required) {
    if (!paths.some(candidate => candidate === path || candidate === `${path}/`)) problems.push(`载荷缺少 ${path}`)
  }
  if (!paths.some(path => path.startsWith('./opt/DSH Linux Desktop/resources/runtime/'))) {
    problems.push('载荷缺少 ./opt/DSH Linux Desktop/resources/runtime/ 内容')
  }
  return problems
}

/**
 * Validate the desktop entry a launcher reads.
 * @param content - `dsh-linux-desktop.desktop` contents.
 * @returns Problems found; an empty array means launchers receive the documented identity.
 */
export function desktopEntryProblems(content: string): string[] {
  const fields = new Map<string, string>()
  for (const line of content.split('\n')) {
    const separator = line.indexOf('=')
    if (separator > 0 && !line.startsWith('#')) fields.set(line.slice(0, separator).trim(), line.slice(separator + 1).trim())
  }
  const problems: string[] = []
  const expected: Readonly<Record<string, string>> = {
    Type: 'Application',
    Icon: DEBIAN_ACCEPTANCE.executableName,
    StartupWMClass: DEBIAN_ACCEPTANCE.executableName,
    Exec: `"${DEBIAN_ACCEPTANCE.prefix}/${DEBIAN_ACCEPTANCE.executableName}" %U`,
  }
  for (const [field, value] of Object.entries(expected)) {
    if (fields.get(field) !== value) problems.push(`desktop 项 ${field} 应为 ${value}，实际 ${fields.get(field) ?? '(缺失)'}`)
  }
  if (!(fields.get('MimeType') ?? '').split(';').includes('x-scheme-handler/dsh-linux')) {
    problems.push('desktop 项缺少 MimeType=x-scheme-handler/dsh-linux')
  }
  return problems
}

/**
 * Check the Debian `~` ordering this package's upgrade path relies on.
 * @param run - Command runner used for `dpkg --compare-versions`.
 * @returns Problems found; an empty array means every pair orders as published.
 */
export function versionOrderingProblems(run: AcceptanceCommandRunner): string[] {
  const problems: string[] = []
  for (const [left, relation, right, reason] of VERSION_ORDERING) {
    const result = run('dpkg', ['--compare-versions', left, relation, right])
    if (result.status !== 0) problems.push(`dpkg --compare-versions ${left} ${relation} ${right} 失败（${reason}）`)
  }
  return problems
}

/**
 * Parse release facts without applying this build's protocol constant; an older package reports its own.
 * @param raw - `desktop-runtime.json` contents.
 * @returns The version, host protocol, and bundled Node.js version that payload declares.
 */
export function parseRuntimeFacts(raw: string): RuntimeFacts {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch (error) {
    fail('METADATA', `desktop-runtime.json 不是合法 JSON：${String(error)}`)
  }
  if (!record(value) || !record(value.release)) fail('METADATA', 'desktop-runtime.json 缺少 release 字段')
  const release = value.release
  if (typeof release.version !== 'string' || typeof release.hostProtocolVersion !== 'number' || typeof release.nodeVersion !== 'string') {
    fail('METADATA', `desktop-runtime.json release 字段无效：${JSON.stringify(release)}`)
  }
  return { version: release.version, hostProtocolVersion: release.hostProtocolVersion, nodeVersion: release.nodeVersion }
}

function readRuntimeJson(run: AcceptanceCommandRunner, executable: string, archiveDsh: string, failure: AcceptanceFailure): string {
  return requireSuccess(run, executable, [
    '-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1], "utf8"))',
    join(archiveDsh, 'desktop-runtime.json'),
  ], failure, { ELECTRON_RUN_AS_NODE: '1' })
}

/**
 * Read the runtime descriptor of a payload through its own Electron binary.
 * @param run - Command runner.
 * @param executable - Payload Electron executable.
 * @param archiveDsh - `resources/app.asar/dsh` directory of that payload.
 * @returns Parsed release facts.
 */
export function readRuntimeFacts(run: AcceptanceCommandRunner, executable: string, archiveDsh: string): RuntimeFacts {
  return parseRuntimeFacts(readRuntimeJson(run, executable, archiveDsh, 'METADATA'))
}

/**
 * Collect one observation per process from an injected process table.
 * @param reader - Process table access.
 * @returns Every listed process with the facts classification needs.
 */
export function collectProcessObservations(reader: ProcessObservationReader): ProcessObservation[] {
  return reader.listProcesses().map(pid => ({
    pid,
    exe: reader.readExe(pid),
    exeIdentity: reader.readIdentity(pid),
    openPaths: reader.readOpenPaths(pid),
    mappedPaths: reader.readMappedPaths(pid),
    commandLine: reader.readCommandLine(pid),
  }))
}

/**
 * Find processes whose executable or mapped files no longer exist inside the installed prefix.
 * @param observations - Process table snapshot.
 * @param installed - Prefix, executable name, and `dev:ino` of the installed executable.
 * @returns Stale processes; a process matches only when it references this installation.
 */
export function findStaleProcesses(
  observations: readonly ProcessObservation[],
  installed: { readonly prefix: string; readonly executableName: string; readonly exeIdentity: string },
): StaleProcess[] {
  const prefix = `${installed.prefix}/`
  const stale: StaleProcess[] = []
  for (const observation of observations) {
    const referencesInstall = observation.exe.startsWith(prefix)
      || observation.openPaths.some(path => path.startsWith(prefix))
      || observation.mappedPaths.some(path => path.startsWith(prefix))
      || observation.commandLine.includes(prefix)
    if (!referencesInstall) continue
    // Overlay and deleted inodes can make /proc/<pid>/exe unreadable; a process whose command line still
    // names the install and whose executable cannot be read is running replaced code.
    const executableGone = observation.exe === '' || observation.exe.endsWith(' (deleted)')
    const deletedPaths = [...observation.openPaths, ...observation.mappedPaths, observation.exe]
      .filter(path => path.startsWith(prefix) && path.endsWith(' (deleted)'))
      .map(path => path.replace(/ \(deleted\)$/u, ''))
    const replacedExecutable = observation.exeIdentity !== '' && installed.exeIdentity !== ''
      && observation.exeIdentity !== installed.exeIdentity
    if (deletedPaths.length === 0 && !replacedExecutable && !(executableGone && observation.commandLine.includes(prefix))) continue
    stale.push({ pid: observation.pid, exe: observation.exe, deletedPaths: [...new Set(deletedPaths)] })
  }
  return stale
}

/**
 * Render the restart a stale-process finding requires.
 * @param stale - Stale processes found.
 * @param installed - Version and host protocol now on disk.
 * @param previous - Version and protocol the payload declared before the overwrite, when known.
 * @returns Operator-facing report; it never proposes ending a process.
 */
export function describeStaleProcesses(
  stale: readonly StaleProcess[],
  installed: { readonly version: string; readonly hostProtocolVersion: number },
  previous?: { readonly version: string; readonly hostProtocolVersion: number },
): string {
  const processes = stale.map(entry => `PID ${String(entry.pid)}（${entry.exe === '' ? '可执行文件不可读' : entry.exe}${entry.deletedPaths.length === 0 ? '' : `；已删除：${entry.deletedPaths.join('、')}`}）`)
  const gap = previous === undefined || previous.hostProtocolVersion === installed.hostProtocolVersion
    ? `磁盘上现在是 ${installed.version}（Host 协议 ${String(installed.hostProtocolVersion)}）。`
    : `磁盘上现在是 ${installed.version}（Host 协议 ${String(installed.hostProtocolVersion)}），而这些进程加载的是 ${previous.version}（Host 协议 ${String(previous.hostProtocolVersion)}）。`
  return [
    `检测到仍在运行旧安装文件的进程：${processes.join('；')}。`,
    `dpkg 覆盖安装不会结束正在运行的进程，被替换的文件仍由它们持有。${gap}`,
    '继续在这些进程里操作会混用旧代码与新安装：Host 与主进程协议不一致时，界面看起来正常，代码执行却会失败。',
    '处置：完全退出 DSH Linux Desktop（托盘菜单 → 退出；确认窗口和后台进程都已结束），然后重新启动并重跑本检查。',
    '本脚本不会结束任何用户进程；请由用户自己退出。',
  ].join('\n')
}

/**
 * Read one process table through `/proc`.
 * @param procRoot - Mount point of the process table; `/proc` by default.
 * @returns Reader backed by the real kernel view.
 */
export function fileProcessObservationReader(procRoot = '/proc'): ProcessObservationReader {
  const safe = <T>(read: () => T, fallback: T): T => {
    try {
      return read()
    } catch {
      // 进程可能在扫描期间退出；不可读即视为无该事实。
      return fallback
    }
  }
  const readLinks = (directory: string): string[] => safe(() =>
    readdirSync(directory).flatMap((entry) => {
      const target = safe(() => readlinkSync(join(directory, entry)), '')
      return target === '' ? [] : [target]
    }), [])
  return {
    listProcesses: () => safe(() => readdirSync(procRoot).filter(entry => /^\d+$/u.test(entry)).map(Number), []),
    readExe: pid => safe(() => readlinkSync(join(procRoot, String(pid), 'exe')), ''),
    readIdentity: pid => safe(() => fileIdentity(join(procRoot, String(pid), 'exe')), ''),
    readOpenPaths: pid => readLinks(join(procRoot, String(pid), 'fd')),
    readMappedPaths: pid => safe(() =>
      readFileSync(join(procRoot, String(pid), 'maps'), 'utf8').split('\n')
        .map(line => line.split(/\s+/u).at(-1) ?? '')
        .filter(path => path.startsWith('/')), []),
    readCommandLine: pid => safe(() => readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8').replaceAll('\0', ' ').trim(), ''),
  }
}

/**
 * Find stale processes referencing one install prefix.
 * @param prefix - Install prefix.
 * @param reader - Process table access.
 * @returns Stale processes and the identity of the executable now on disk.
 */
export function installedProcessProblems(
  prefix: string, reader: ProcessObservationReader,
): { readonly stale: readonly StaleProcess[]; readonly exeIdentity: string } {
  const exeIdentity = existsSync(join(prefix, DEBIAN_ACCEPTANCE.executableName))
    ? fileIdentity(join(prefix, DEBIAN_ACCEPTANCE.executableName)) : ''
  const stale = findStaleProcesses(collectProcessObservations(reader), {
    prefix,
    executableName: DEBIAN_ACCEPTANCE.executableName,
    exeIdentity,
  })
  return { stale, exeIdentity }
}

/**
 * Seed session, storage, and desktop settings the package must never touch.
 * @param home - Home directory the application runs under.
 * @returns Seeded files and their contents.
 */
export function seedUserData(home: string): SeededUserData[] {
  const files: SeededUserData[] = [
    { path: join(home, '.dsh', 'sessions', 'acceptance-fixture', 'session.jsonl'), content: '{"kind":"acceptance-fixture"}\n' },
    { path: join(home, '.dsh', 'storage', 'acceptance-fixture.json'), content: '{"keep":true}\n' },
    { path: join(home, '.config', DEBIAN_ACCEPTANCE.userDataDirectory, 'settings.json'), content: '{"acceptanceFixture":true}\n' },
  ]
  for (const file of files) {
    mkdirSync(join(file.path, '..'), { recursive: true })
    writeFileSync(file.path, file.content)
  }
  return files
}

/**
 * Write the minimal profile the packaged Host requires before it can boot.
 * @param profile - Profile directory the fixture Host runs under.
 * @returns Nothing; the manifest, patch layer, and workspace file exist afterwards.
 */
export function seedFixtureProfile(profile: string): void {
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'package.json'), `${JSON.stringify({
    name: `dsh-profile-${DEBIAN_ACCEPTANCE.profileName}`,
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: [...FIXTURE_PROFILE_BUNDLES] } },
  }, undefined, 2)}\n`)
  writeFileSync(join(profile, 'cordis.patch.yml'), '[]\n')
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')
}

/**
 * Check that seeded user data survived a package operation.
 * @param files - Files `seedUserData` wrote.
 * @returns Problems found; an empty array means nothing was removed or rewritten.
 */
export function userDataProblems(files: readonly SeededUserData[]): string[] {
  return files.flatMap((file) => {
    if (!existsSync(file.path)) return [`用户数据被删除：${file.path}`]
    if (readFileSync(file.path, 'utf8') !== file.content) return [`用户数据被改写：${file.path}`]
    return []
  })
}

/**
 * Parse the lintian policy this repository ships.
 * @param content - `accept-debian.lintian.json` contents.
 * @returns Suppressed tags and allowlisted errors.
 */
export function parseLintianPolicy(content: string): LintianPolicy {
  const value: unknown = JSON.parse(content)
  if (!record(value)) fail('LINTIAN', 'accept-debian.lintian.json 必须是对象')
  const entries = (field: string): { tag: string; reason: string }[] => {
    const raw = value[field]
    if (!Array.isArray(raw)) fail('LINTIAN', `accept-debian.lintian.json: ${field} 必须是数组`)
    return raw.map((entry: unknown) => {
      if (!record(entry) || typeof entry.tag !== 'string' || typeof entry.reason !== 'string' || entry.reason.trim() === '') {
        fail('LINTIAN', `accept-debian.lintian.json: ${field} 的每一项都需要 tag 与非空 reason`)
      }
      return { tag: entry.tag, reason: entry.reason }
    })
  }
  return { suppressedTags: entries('suppressedTags'), allowedErrors: entries('allowedErrors') }
}

/**
 * Summarize lintian findings against the allowlist.
 * @param output - Raw lintian stdout and stderr.
 * @param policy - Allowlist the repository ships.
 * @returns One report line per finding plus the errors that remain unexplained.
 */
export function lintianReport(
  output: string, policy: LintianPolicy,
): { readonly lines: readonly string[]; readonly problems: readonly string[] } {
  const allowed = new Map(policy.allowedErrors.map(entry => [entry.tag, entry.reason]))
  const lines: string[] = []
  const problems: string[] = []
  for (const line of output.split('\n')) {
    const match = /^([EWIX]):\s+\S+:\s+([a-z0-9-]+)(?:\s+(.*))?$/u.exec(line)
    if (match === null) continue
    const [, severity, tag = '?', target = ''] = match
    if (severity === 'E') {
      const reason = allowed.get(tag)
      if (reason === undefined) problems.push(`lintian 错误未在允许清单内：${tag} ${target}`.trim())
      lines.push(`${reason === undefined ? 'error' : 'allowed-error'}: ${tag}${reason === undefined ? '' : `（${reason}）`}`)
      continue
    }
    lines.push(`${severity === 'W' ? 'warning' : severity === 'I' ? 'info' : 'experimental'}: ${tag}`)
  }
  if (lines.length === 0) lines.push('no findings')
  return { lines, problems }
}

function installedVersion(run: AcceptanceCommandRunner): string | undefined {
  const result = run('dpkg-query', ['-W', '-f=${Status}|${Version}', DEBIAN_ACCEPTANCE.packageName])
  if (result.status !== 0) return undefined
  const fields = result.stdout.trim().split('|')
  const status = fields[0] ?? ''
  const version = fields[1] ?? ''
  return status.includes('install ok installed') && version !== '' ? version : undefined
}

function requireInstalled(run: AcceptanceCommandRunner): InstalledState {
  const version = installedVersion(run)
  if (version === undefined) fail('INSTALL', `${DEBIAN_ACCEPTANCE.packageName} 未安装`)
  return { version, prefix: DEBIAN_ACCEPTANCE.prefix }
}

function installDeb(run: AcceptanceCommandRunner, deb: string): void {
  const result = run('dpkg', ['-i', deb], { timeoutMs: 10 * 60_000 })
  if (result.status !== 0) {
    fail('INSTALL', `dpkg -i ${deb} 退出 ${String(result.status)}：${result.stderr.trim() || result.stdout.trim()}\n`
      + '若提示缺少依赖，先在目标系统安装 .deb 的 Depends 后重试；本脚本不自动安装系统包。')
  }
}

function assertInstalledPayload(prefix: string, root = ''): void {
  const systemPath = (path: string): string => join(root === '' ? '/' : root, path)
  const expected = [
    join(prefix, DEBIAN_ACCEPTANCE.executableName),
    join(prefix, 'resources', 'app.asar'),
    join(prefix, 'resources', 'runtime', 'versions.json'),
    join(prefix, 'resources', 'tray.png'),
    systemPath(`usr/share/applications/${DEBIAN_ACCEPTANCE.desktopFile}`),
    systemPath(`usr/share/doc/${DEBIAN_ACCEPTANCE.packageName}/copyright`),
    systemPath(`usr/share/doc/${DEBIAN_ACCEPTANCE.packageName}/THIRD_PARTY_NOTICES.md`),
  ]
  for (const path of expected) {
    if (!existsSync(path)) fail('INSTALL', `安装后缺少 ${path}`)
  }
  const desktop = readFileSync(systemPath(`usr/share/applications/${DEBIAN_ACCEPTANCE.desktopFile}`), 'utf8')
  const problems = desktopEntryProblems(desktop)
  if (problems.length !== 0) fail('INSTALL', `desktop 项不符合契约：${problems.join('；')}`)
  const copyright = readFileSync(systemPath(`usr/share/doc/${DEBIAN_ACCEPTANCE.packageName}/copyright`), 'utf8')
  if (!copyright.startsWith('Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/')) {
    fail('INSTALL', 'copyright 不是 Debian 机器可读格式')
  }
  if (!copyright.includes(`usr/share/doc/${DEBIAN_ACCEPTANCE.packageName}/THIRD_PARTY_NOTICES.md`)) {
    fail('INSTALL', 'copyright 没有指向随包的第三方许可清单')
  }
}

/**
 * Verify one `.deb` without installing it.
 * @param options - Package path, optional expected version, and lintian switch.
 * @returns Resolves after every metadata, payload, copyright, and ordering check passes.
 */
export function verifyPackage(options: {
  readonly deb: string
  readonly expectVersion?: string | undefined
  readonly lintian: boolean
  readonly run?: AcceptanceCommandRunner
}): void {
  const run = options.run ?? runAcceptanceCommand
  const deb = requireDebPath(options.deb)
  const fields = parseControlFields(requireSuccess(run, 'dpkg-deb', ['--field', deb], 'METADATA'))
  const control = acceptanceControlProblems(fields, options.expectVersion)
  if (control.length !== 0) fail('METADATA', `控制字段不符合契约：\n${control.join('\n')}`)
  const info = validateDebianInfo(requireSuccess(run, 'dpkg-deb', ['--info', deb], 'METADATA'))
  if (info.length !== 0) fail('METADATA', `控制归档不符合契约：\n${info.join('\n')}`)
  const listing = requireSuccess(run, 'dpkg-deb', ['--contents', deb], 'CONTENTS')
  const contents = acceptanceContentsProblems(listing)
  if (contents.length !== 0) fail('CONTENTS', `载荷不符合契约：\n${contents.join('\n')}`)
  const ordering = versionOrderingProblems(run)
  if (ordering.length !== 0) fail('ORDERING', `Debian 版本排序不符合契约：\n${ordering.join('\n')}`)
  const extraction = mkdtempSync(join(tmpdir(), 'dsh-accept-payload-'))
  try {
    requireSuccess(run, 'dpkg-deb', ['--extract', deb, extraction], 'CONTENTS')
    const prefix = join(extraction, ...DEBIAN_ACCEPTANCE.prefix.split('/').filter(Boolean))
    assertInstalledPayload(prefix, extraction)
    if ((statSync(join(prefix, DEBIAN_ACCEPTANCE.executableName)).mode & 0o111) === 0) {
      fail('CONTENTS', `${DEBIAN_ACCEPTANCE.executableName} 没有可执行位`)
    }
    for (const size of DEBIAN_ACCEPTANCE.iconSizes) {
      const icon = join(extraction, 'usr', 'share', 'icons', 'hicolor', `${String(size)}x${String(size)}`, 'apps', `${DEBIAN_ACCEPTANCE.executableName}.png`)
      if (statSync(icon).size === 0) fail('CONTENTS', `${icon} 是空文件`)
    }
  } finally {
    rmSync(extraction, { recursive: true, force: true })
  }
  if (options.lintian) runLintian(deb, run)
  console.log(`accept-debian: verified ${deb} (${fields.get('Package') ?? ''} ${fields.get('Version') ?? ''})`)
}

function runLintian(deb: string, run: AcceptanceCommandRunner): void {
  const policy = parseLintianPolicy(readFileSync(join(import.meta.dirname, 'accept-debian.lintian.json'), 'utf8'))
  const result = run('lintian', ['--suppress-tags', policy.suppressedTags.map(entry => entry.tag).join(','), deb], { timeoutMs: 10 * 60_000 })
  if (result.status === 2) fail('LINTIAN', `lintian 自身失败：${result.stderr.trim() || result.stdout.trim()}`)
  const report = lintianReport(`${result.stdout}\n${result.stderr}`, policy)
  for (const line of report.lines) console.log(`accept-debian: lintian ${line}`)
  if (report.problems.length !== 0) fail('LINTIAN', `lintian 报告了未解释的错误：\n${report.problems.join('\n')}`)
}

/**
 * Extract one `.deb` payload for a runtime smoke on a prepared repository.
 * @param deb - Package path.
 * @param to - Destination directory; created when missing.
 * @param run - Command runner.
 * @returns Resolves with the extracted install prefix.
 */
export function extractPackage(deb: string, to: string, run: AcceptanceCommandRunner = runAcceptanceCommand): string {
  const packagePath = requireDebPath(deb)
  const destination = resolve(to)
  mkdirSync(destination, { recursive: true })
  requireSuccess(run, 'dpkg-deb', ['--extract', packagePath, destination], 'CONTENTS')
  const prefix = join(destination, ...DEBIAN_ACCEPTANCE.prefix.split('/').filter(Boolean))
  if (!existsSync(join(prefix, DEBIAN_ACCEPTANCE.executableName))) fail('CONTENTS', `${destination} 中没有 ${DEBIAN_ACCEPTANCE.prefix}`)
  requireSandboxVisiblePayload(prefix)
  console.log(`accept-debian: extracted ${packagePath} to ${prefix}`)
  return prefix
}

/**
 * Execute the bundled primary Node and require the version its runtime actually reports.
 * @param run - Command runner executing inside the installed environment.
 * @param root - Installed or extracted install prefix.
 * @param expectedVersion - Version the payload must report, without a leading `v`.
 * @returns Nothing; a missing interpreter, startup failure, or different version fails as `SMOKE`.
 */
export function verifyPrimaryNode(
  run: AcceptanceCommandRunner,
  root: string,
  expectedVersion: string = DEBIAN_ACCEPTANCE.primaryNodeVersion,
): void {
  const executable = join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin',
    process.platform === 'win32' ? 'node.exe' : 'node')
  if (!existsSync(executable)) fail('SMOKE', `primary Node 不存在：${executable}`)
  const result = run(executable, ['-p', 'process.version'])
  if (result.status !== 0) {
    fail('SMOKE', `primary Node 无法启动（退出 ${String(result.status)}）：${result.stderr.trim() || result.stdout.trim()}`)
  }
  const actual = result.stdout.trim()
  if (actual !== `v${expectedVersion}`) {
    fail('SMOKE', `primary Node 报告的版本是 ${actual || '(空)'}，期望 v${expectedVersion}`)
  }
}

/**
 * Execute the bundled primary Node, then boot the installed Host and run the packaged PTC, plugin, and Office smoke.
 * @param prefix - Extracted or installed install prefix.
 * @param expectVersion - Version the caller expects, when known.
 * @param run - Command runner.
 * @returns Resolves after the primary Node version, Host readiness, plugin installation, PTC evaluation, and Office conversion pass.
 */
export async function smokeInstalled(
  prefix: string, expectVersion?: string, run: AcceptanceCommandRunner = runAcceptanceCommand,
): Promise<void> {
  const root = resolve(prefix)
  const executable = join(root, DEBIAN_ACCEPTANCE.executableName)
  const archiveDsh = join(root, 'resources', 'app.asar', 'dsh')
  requireSandboxVisiblePayload(root)
  if (!existsSync(executable)) fail('SMOKE', `${root} 不是安装或解包后的应用目录`)
  verifyPrimaryNode(run, root)
  const facts = readRuntimeFacts(run, executable, archiveDsh)
  if (expectVersion !== undefined && facts.version !== expectVersion) {
    fail('SMOKE', `安装的运行时版本是 ${facts.version}，期望 ${expectVersion}`)
  }
  if (facts.hostProtocolVersion !== DESKTOP_HOST_PROTOCOL_VERSION) {
    fail('SMOKE', `安装的 Host 协议是 ${String(facts.hostProtocolVersion)}，本仓库的 smoke 使用 ${String(DESKTOP_HOST_PROTOCOL_VERSION)}；`
      + '这正是版本混用的状态，请用产生该安装包的仓库提交验收。')
  }
  const descriptor = parseRuntimeDescriptor(readRuntimeJson(run, executable, archiveDsh, 'SMOKE'), facts)
  const { smokePreparedRuntime } = await import('../apps/desktop/scripts/smoke-prepared-runtime.ts')
  await smokePreparedRuntime(archiveDsh, executable, join(root, 'resources', 'runtime'), descriptor)
  console.log(`accept-debian: Host, PTC, plugin install/remove, and Office smoke passed for ${facts.version} (host protocol ${String(facts.hostProtocolVersion)})`)
}

/**
 * Validate the runtime descriptor of a packaged payload against the smoke's expectations.
 * @param raw - `desktop-runtime.json` contents.
 * @param facts - Release facts already parsed from the same file.
 * @returns The descriptor the packaged-runtime smoke consumes.
 */
export function parseRuntimeDescriptor(raw: string, facts: RuntimeFacts): DesktopRuntimeDescriptor {
  const value: unknown = JSON.parse(raw)
  if (!record(value) || !record(value.release) || typeof value.release.pnpmVersion !== 'string'
    || !Array.isArray(value.sharedPackages) || !Array.isArray(value.files)) {
    fail('SMOKE', 'desktop-runtime.json 不是有效运行时描述符')
  }
  if (value.platform !== 'linux' || value.arch !== DEBIAN_ACCEPTANCE.nodeArchitecture) {
    fail('SMOKE', `运行时描述符声明 ${String(value.platform)}/${String(value.arch)}，期望 linux/${DEBIAN_ACCEPTANCE.nodeArchitecture}`)
  }
  const sharedPackages = value.sharedPackages.map((entry: unknown): DesktopSharedPackage => {
    if (!record(entry) || typeof entry.name !== 'string' || typeof entry.version !== 'string' || typeof entry.path !== 'string') {
      fail('SMOKE', '运行时描述符的 sharedPackages 项无效')
    }
    return { name: entry.name, version: entry.version, path: entry.path }
  })
  const files = value.files.map((entry: unknown): DesktopRuntimeFile => {
    if (!record(entry) || typeof entry.path !== 'string' || typeof entry.bytes !== 'number'
      || typeof entry.sha256 !== 'string' || typeof entry.executable !== 'boolean') {
      fail('SMOKE', '运行时描述符的 files 项无效')
    }
    return { path: entry.path, bytes: entry.bytes, sha256: entry.sha256, executable: entry.executable }
  })
  if (facts.hostProtocolVersion !== DESKTOP_HOST_PROTOCOL_VERSION) fail('SMOKE', '运行时描述符的 Host 协议与本仓库不一致')
  return {
    schemaVersion: 1,
    release: {
      schemaVersion: 1,
      version: facts.version,
      hostProtocolVersion: DESKTOP_HOST_PROTOCOL_VERSION,
      nodeVersion: facts.nodeVersion,
      pnpmVersion: value.release.pnpmVersion,
    },
    platform: 'linux',
    arch: DEBIAN_ACCEPTANCE.nodeArchitecture,
    sharedPackages,
    files,
  }
}

/**
 * Install one package on a clean system and prove the seeded user data survived.
 * @param options - Package path, home directory to seed, and optional version expectation.
 * @returns Resolves after the install, payload, and data checks pass.
 */
export async function freshInstall(options: {
  readonly deb: string
  readonly home: string
  readonly expectVersion?: string | undefined
  readonly smoke: boolean
  readonly run?: AcceptanceCommandRunner
}): Promise<void> {
  const run = options.run ?? runAcceptanceCommand
  requireRoot('fresh-install')
  const deb = requireDebPath(options.deb)
  if (installedVersion(run) !== undefined) {
    fail('INSTALL', `${DEBIAN_ACCEPTANCE.packageName} 已经安装；fresh-install 需要干净系统，请先运行 uninstall --purge。`)
  }
  const seeded = seedUserData(options.home)
  installDeb(run, deb)
  const state = requireInstalled(run)
  assertInstalledPayload(state.prefix)
  const data = userDataProblems(seeded)
  if (data.length !== 0) fail('DATA', `安装改动了用户数据：\n${data.join('\n')}`)
  const facts = readRuntimeFacts(run, join(state.prefix, DEBIAN_ACCEPTANCE.executableName), join(state.prefix, 'resources', 'app.asar', 'dsh'))
  const { stale } = installedProcessProblems(state.prefix, fileProcessObservationReader())
  if (stale.length !== 0) fail('STALE', describeStaleProcesses(stale, facts))
  console.log(`accept-debian: fresh install of ${state.version} passed; user data preserved`)
  if (options.smoke) await smokeInstalled(DEBIAN_ACCEPTANCE.prefix, options.expectVersion, run)
}

/**
 * Install the previous package, then overwrite it with the new one and prove nothing else changed.
 * @param options - Both package paths and the home directory to seed.
 * @returns Resolves after the upgrade, payload, data, and stale-process checks pass.
 */
export async function upgrade(options: {
  readonly oldDeb: string
  readonly newDeb: string
  readonly home: string
  readonly smoke: boolean
  readonly run?: AcceptanceCommandRunner
}): Promise<void> {
  const run = options.run ?? runAcceptanceCommand
  requireRoot('upgrade')
  const oldDeb = requireDebPath(options.oldDeb)
  const newDeb = requireDebPath(options.newDeb)
  const previous = readDebFacts(run, oldDeb)
  const next = readDebFacts(run, newDeb)
  const seeded = seedUserData(options.home)
  installDeb(run, oldDeb)
  const before = requireInstalled(run)
  if (before.version !== previous.debianVersion) fail('INSTALL', `升级前安装的版本是 ${before.version}，期望 ${previous.debianVersion}`)
  installDeb(run, newDeb)
  const after = requireInstalled(run)
  if (after.version !== next.debianVersion) fail('INSTALL', `覆盖安装后版本是 ${after.version}，期望 ${next.debianVersion}`)
  assertInstalledPayload(after.prefix)
  const data = userDataProblems(seeded)
  if (data.length !== 0) fail('DATA', `覆盖升级改动了用户数据：\n${data.join('\n')}`)
  const { stale } = installedProcessProblems(after.prefix, fileProcessObservationReader())
  if (stale.length !== 0) {
    fail('STALE', describeStaleProcesses(stale, next, previous))
  }
  console.log(`accept-debian: upgraded ${before.version} → ${after.version}; user data preserved and no stale process remains`)
  console.log('accept-debian: 升级用例没有启动应用，因此 Host/PTC 需要随后完全启动应用后由 smoke-installed 覆盖。')
  if (options.smoke) await smokeInstalled(DEBIAN_ACCEPTANCE.prefix, next.version, run)
}

function readDebFacts(run: AcceptanceCommandRunner, deb: string): DebFacts {
  const fields = parseControlFields(requireSuccess(run, 'dpkg-deb', ['--field', deb], 'METADATA'))
  const debian = fields.get('Version') ?? ''
  if (debian === '') fail('METADATA', `${deb} 没有 Version 字段`)
  const extraction = mkdtempSync(join(tmpdir(), 'dsh-accept-facts-'))
  try {
    requireSuccess(run, 'dpkg-deb', ['--extract', deb, extraction], 'METADATA')
    const prefix = join(extraction, ...DEBIAN_ACCEPTANCE.prefix.split('/').filter(Boolean))
    const facts = readRuntimeFacts(run, join(prefix, DEBIAN_ACCEPTANCE.executableName), join(prefix, 'resources', 'app.asar', 'dsh'))
    if (debianVersion(facts.version) !== debian) {
      fail('METADATA', `${deb} 的 Version ${debian} 与打包运行时 ${facts.version} 不一致`)
    }
    return { ...facts, debianVersion: debian }
  } finally {
    rmSync(extraction, { recursive: true, force: true })
  }
}

/**
 * Whether the installed payload ships the Host Node preload.
 *
 * The preload lives inside `resources/app.asar`, and only the payload's own Electron resolves that
 * archive, so the payload answers the question for itself. A payload from before the preload
 * existed reports `false` and its Host starts without it.
 * @param run - Command runner executing in the environment under test.
 * @param prefix - Installed install prefix.
 * @param preload - Absolute payload path of `host-node-preload.mjs`.
 * @returns True when the payload's Electron resolves that path.
 */
export function hasHostNodePreload(run: AcceptanceCommandRunner, prefix: string, preload: string): boolean {
  const probe = run(join(prefix, DEBIAN_ACCEPTANCE.executableName), [
    '-e', `process.exit(require('node:fs').existsSync(${JSON.stringify(preload)}) ? 0 : 1)`,
  ], { env: { ELECTRON_RUN_AS_NODE: '1' }, timeoutMs: 60_000 })
  return probe.status === 0
}

/**
 * Build the argument list that starts a Host process from an installed payload.
 *
 * The payload runtime directory is passed explicitly: the Host resolves a missing argument beside its
 * own runtime directory, which does not exist in every released layout. The preload argument is
 * present only when the payload ships it.
 * @param options - Executable, payload directories, fixture profile, and the preload when the payload ships one.
 * @returns The argv to spawn, executable first.
 */
export function hostFixtureArguments(options: {
  readonly executable: string
  readonly archiveDsh: string
  readonly primaryRuntime: string
  readonly profile: string
  readonly preload?: string | undefined
}): string[] {
  return [
    options.executable,
    '--expose-internals',
    ...(options.preload === undefined ? [] : ['--import', pathToFileURL(options.preload).href]),
    join(options.archiveDsh, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js'),
    options.archiveDsh,
    options.profile,
    options.primaryRuntime,
  ]
}

/** Observations that decide whether the fixture Host is running. */
export interface FixtureProcessProbe {
  /** Whether `/proc/<pid>` still exists. */
  readonly exists: (pid: number) => boolean
  /** `readlink /proc/<pid>/exe` output, or an empty string when unreadable. */
  readonly executable: (pid: number) => string
  /** `ps -o stat= -p <pid>` output, or an empty string when unreadable. */
  readonly state: (pid: number) => string
}

function procProbe(run: AcceptanceCommandRunner): FixtureProcessProbe {
  return {
    exists: pid => existsSync(`/proc/${String(pid)}`),
    executable: (pid) => {
      const result = run('readlink', [`/proc/${String(pid)}/exe`])
      return result.status === 0 ? result.stdout : ''
    },
    state: (pid) => {
      const result = run('ps', ['-o', 'stat=', '-p', String(pid)])
      return result.status === 0 ? result.stdout : ''
    },
  }
}

/**
 * Reproduce the overwrite-install root cause: a process started from the old payload keeps running
 * while `dpkg` replaces the files under it.
 * @param options - Both package paths and the home directory to seed.
 * @returns Resolves after every observation holds and the fixture process has exited.
 */
export async function staleProcess(options: {
  readonly oldDeb: string
  readonly newDeb: string
  readonly home: string
  readonly run?: AcceptanceCommandRunner
}): Promise<void> {
  const run = options.run ?? runAcceptanceCommand
  requireRoot('stale-process')
  const oldDeb = requireDebPath(options.oldDeb)
  const newDeb = requireDebPath(options.newDeb)
  const previous = readDebFacts(run, oldDeb)
  const next = readDebFacts(run, newDeb)
  seedUserData(options.home)
  installDeb(run, oldDeb)
  const before = requireInstalled(run)
  if (before.version !== previous.debianVersion) fail('INSTALL', `旧版本安装得到 ${before.version}，期望 ${previous.debianVersion}`)
  const profile = join(options.home, '.dsh', 'profiles', DEBIAN_ACCEPTANCE.profileName)
  seedFixtureProfile(profile)
  const prefix = DEBIAN_ACCEPTANCE.prefix
  const archiveDsh = join(prefix, 'resources', 'app.asar', 'dsh')
  const preload = join(prefix, 'resources', 'app.asar', 'lib', 'host-node-preload.mjs')
  const oldAsar = fileIdentity(join(prefix, 'resources', 'app.asar'))
  const argv = hostFixtureArguments({
    executable: join(prefix, DEBIAN_ACCEPTANCE.executableName),
    archiveDsh,
    primaryRuntime: join(prefix, 'resources', 'runtime', 'primary-runtime'),
    profile,
    preload: hasHostNodePreload(run, prefix, preload) ? preload : undefined,
  })
  console.log(`accept-debian: installed ${before.version}; starting the fixture Host from the old payload`
    + (argv.includes('--import') ? ' with its own Host preload' : ' without a Host preload because the payload ships none'))
  const child = spawn(argv[0] ?? '', argv.slice(1), {
    cwd: profile,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: join(options.home, '.dsh') },
  })
  const pid = child.pid
  if (pid === undefined) fail('STALE', '无法启动旧版本 fixture 进程')
  let ready = false
  const diagnostics = { exitDescription: '', stderr: '' }
  child.on('message', (message) => {
    if (record(message) && message.type === 'ready') ready = true
  })
  child.stderr?.setEncoding('utf8')
  child.stderr?.on('data', (chunk: string) => { diagnostics.stderr = `${diagnostics.stderr}${chunk}`.slice(-4000) })
  child.on('exit', (code, signal) => { diagnostics.exitDescription = `退出 ${String(code)}（signal ${String(signal)}）` })
  try {
    await waitForFixtureProcess(pid, run, () => diagnostics, { isReady: () => ready })
    installDeb(run, newDeb)
    const after = requireInstalled(run)
    if (after.version !== next.debianVersion) fail('INSTALL', `覆盖安装后版本是 ${after.version}，期望 ${next.debianVersion}`)
    assertInstalledPayload(after.prefix)
    if (!existsSync(`/proc/${String(pid)}`) || diagnostics.exitDescription !== '') {
      fail('STALE', `覆盖安装期间旧进程退出（${diagnostics.exitDescription === '' ? '进程已不存在' : diagnostics.exitDescription}）；`
        + `本用例要求 dpkg 不重启正在运行的应用。\n${diagnostics.stderr.trim()}`)
    }
    const surviving = existingFileIdentity(`/proc/${String(pid)}/exe`)
    if (surviving !== '' && surviving === fileIdentity(join(after.prefix, DEBIAN_ACCEPTANCE.executableName))) {
      fail('STALE', 'fixture 进程的可执行文件与磁盘上的一致，说明安装没有替换文件；无法验证根因。')
    }
    if (fileIdentity(join(after.prefix, 'resources', 'app.asar')) === oldAsar) {
      fail('STALE', '覆盖安装后 app.asar 的 inode 未变化；无法验证旧 asar 被删除。')
    }
    console.log(`accept-debian: the fixture Host is still running PID ${String(pid)} after the overwrite (ready=${String(ready)}); `
      + `its executable ${surviving === '' ? 'inode is already deleted' : 'is the replaced inode'} and app.asar was replaced`)
    const { stale } = installedProcessProblems(after.prefix, fileProcessObservationReader())
    const fixture = stale.find(entry => entry.pid === pid)
    if (fixture === undefined) {
      fail('STALE', '未能检测到仍在运行旧安装文件的 fixture 进程；检测规则需要修正，不能视为通过。')
    }
    const report = describeStaleProcesses([fixture], next, previous)
    console.log(`accept-debian: ${report}`)
    if (!report.includes('完全退出') || report.includes('pkill')) {
      fail('STALE', '重启指引必须要求用户完全退出，且不得建议结束用户进程。')
    }
    const fresh = readRuntimeFacts(run, join(after.prefix, DEBIAN_ACCEPTANCE.executableName), join(after.prefix, 'resources', 'app.asar', 'dsh'))
    if (fresh.version !== next.version) fail('STALE', '新安装的运行时版本与打包描述不一致')
    console.log(`accept-debian: new install reports ${fresh.version} (host protocol ${String(fresh.hostProtocolVersion)}); the fixture keeps ${previous.version} (host protocol ${String(previous.hostProtocolVersion)})`)
  } finally {
    if (existsSync(`/proc/${String(pid)}`)) {
      console.log(`accept-debian: stopping only the fixture process this script started (PID ${String(pid)})`)
      child.kill('SIGTERM')
      await waitForExit(pid, 10_000)
      if (existsSync(`/proc/${String(pid)}`)) child.kill('SIGKILL')
    }
  }
}

/**
 * Wait until the fixture Host reports readiness from the installed payload, and fail when it exits first.
 * @param pid - Fixture process id.
 * @param run - Command runner for the default probe.
 * @param diagnostics - Current exit description and captured stderr.
 * @param options - Probe override, settle and deadline budgets, and the readiness check.
 * @returns Resolves once the process runs the payload executable, reports ready, and survives the settle window.
 */
export async function waitForFixtureProcess(
  pid: number, run: AcceptanceCommandRunner, diagnostics: () => { readonly exitDescription: string; readonly stderr: string },
  options: {
    readonly probe?: FixtureProcessProbe
    readonly settleMs?: number
    readonly deadlineMs?: number
    readonly isReady?: () => boolean
  } = {},
): Promise<void> {
  const probe = options.probe ?? procProbe(run)
  const settleMs = options.settleMs ?? 3000
  const deadline = Date.now() + (options.deadlineMs ?? 60_000)
  let running = false
  while (Date.now() <= deadline) {
    const { exitDescription, stderr } = diagnostics()
    if (exitDescription !== '') {
      fail('STALE', `旧版本 fixture Host 在准备阶段${exitDescription}；无法继续根因回归。\n${stderr.trim()}`)
    }
    if (!probe.exists(pid)) fail('STALE', '旧版本 fixture 进程在准备阶段退出；无法继续根因回归。')
    if (probe.state(pid).trim().startsWith('Z')) {
      fail('STALE', `旧版本 fixture 进程在准备阶段成为僵尸进程；Host 无法在受测系统上运行。\n${diagnostics().stderr.trim()}`)
    }
    if (probe.executable(pid).includes(DEBIAN_ACCEPTANCE.executableName)) {
      running = true
      if (options.isReady !== undefined && !options.isReady()) {
        await new Promise(done => setTimeout(done, 250))
        continue
      }
      await new Promise(done => setTimeout(done, settleMs))
      if (diagnostics().exitDescription !== '') {
        fail('STALE', `旧版本 fixture Host 启动后立即${diagnostics().exitDescription}；无法证明旧代码会在覆盖安装后继续运行。\n${diagnostics().stderr.trim()}`)
      }
      return
    }
    await new Promise(done => setTimeout(done, 500))
  }
  fail('STALE', running
    ? '旧版本 fixture Host 在 60 秒内没有报告 ready；无法确认它已完成启动。'
    : '旧版本 fixture 进程在 60 秒内没有进入运行状态')
}

async function waitForExit(pid: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    if (!existsSync(`/proc/${String(pid)}`)) return
    await new Promise(done => setTimeout(done, 100))
  }
}

/**
 * Remove one package and prove the user data it never owned survived.
 * @param options - Package path, purge switch, home directory, and runner.
 * @returns Resolves after removal, payload removal, and data-retention checks pass.
 */
export function uninstall(options: {
  readonly deb: string
  readonly purge: boolean
  readonly home: string
  readonly run?: AcceptanceCommandRunner
}): void {
  const run = options.run ?? runAcceptanceCommand
  requireRoot('uninstall')
  const deb = requireDebPath(options.deb)
  const seeded = seedUserData(options.home)
  if (installedVersion(run) === undefined) installDeb(run, deb)
  const state = requireInstalled(run)
  requireSuccess(run, 'dpkg', [options.purge ? '-P' : '-r', DEBIAN_ACCEPTANCE.packageName], 'INSTALL')
  if (installedVersion(run) !== undefined) fail('INSTALL', `${DEBIAN_ACCEPTANCE.packageName} 仍在已安装状态`)
  if (existsSync(state.prefix)) fail('INSTALL', `卸载后仍存在 ${state.prefix}`)
  const command = `/usr/bin/${DEBIAN_ACCEPTANCE.executableName}`
  if (existsSync(command) && !statSync(command).isSymbolicLink()) fail('INSTALL', `卸载后仍存在 ${command}`)
  const data = userDataProblems(seeded)
  if (data.length !== 0) fail('DATA', `${options.purge ? 'dpkg -P' : 'dpkg -r'} 删除了用户数据：\n${data.join('\n')}`)
  console.log(`accept-debian: ${options.purge ? 'purge' : 'remove'} passed; sessions, storage, and desktop settings preserved`)
}

function parseInvocation(argv: readonly string[]): Invocation {
  const [command, ...rest] = argv
  if (command === undefined) fail('USAGE', '缺少子命令：verify-package | extract | smoke-installed | fresh-install | upgrade | stale-process | uninstall | suite')
  const parsed = parseArgs({
    args: [...rest],
    options: {
      deb: { type: 'string' },
      'old-deb': { type: 'string' },
      'new-deb': { type: 'string' },
      prefix: { type: 'string' },
      to: { type: 'string' },
      home: { type: 'string', default: process.env.HOME ?? '/root' },
      'expect-version': { type: 'string' },
      lintian: { type: 'boolean', default: false },
      purge: { type: 'boolean', default: false },
      smoke: { type: 'boolean', default: false },
    },
    allowPositionals: false,
    strict: true,
  })
  const values = parsed.values
  return {
    command,
    deb: values.deb,
    oldDeb: values['old-deb'],
    newDeb: values['new-deb'],
    prefix: values.prefix,
    to: values.to,
    home: values.home,
    expectVersion: values['expect-version'],
    lintian: values.lintian,
    purge: values.purge,
    smoke: values.smoke,
  }
}

function required(value: string | undefined, option: string): string {
  if (value === undefined || value === '') fail('USAGE', `${option} 是必需的`)
  return value
}

function commandAvailable(run: AcceptanceCommandRunner, name: string): boolean {
  return run('sh', ['-c', `command -v ${name}`]).status === 0
}

/**
 * Run the Debian install suite in order: verify, fresh install with the primary Node version check, uninstall, upgrade, stale process.
 * @param options - New package, optional previous package, expected version, and the home to seed.
 * @returns Resolves after every executed stage passes; a missing previous package skips two stages loudly.
 */
export async function acceptanceSuite(options: {
  readonly deb: string
  readonly oldDeb?: string | undefined
  readonly expectVersion?: string | undefined
  readonly home: string
  readonly run?: AcceptanceCommandRunner
}): Promise<void> {
  const run = options.run ?? runAcceptanceCommand
  requireRoot('suite')
  console.log('accept-debian: [1/6] verify-package')
  verifyPackage({ deb: options.deb, expectVersion: options.expectVersion, lintian: commandAvailable(run, 'lintian'), run })
  console.log('accept-debian: [2/6] fresh-install')
  await freshInstall({ deb: options.deb, home: options.home, expectVersion: options.expectVersion, smoke: false, run })
  verifyPrimaryNode(run, DEBIAN_ACCEPTANCE.prefix)
  console.log('accept-debian: [3/6] uninstall --purge')
  uninstall({ deb: options.deb, purge: true, home: options.home, run })
  if (options.oldDeb === undefined) {
    console.log('accept-debian: [4/6] upgrade SKIPPED: 未提供 --old-deb；本次不声称覆盖升级通过。')
    console.log('accept-debian: [5/6] stale-process SKIPPED: 未提供 --old-deb；本次不声称旧进程检测通过。')
    console.log('accept-debian: [6/6] done')
    return
  }
  console.log('accept-debian: [4/6] upgrade over the previous release')
  await upgrade({ oldDeb: options.oldDeb, newDeb: options.deb, home: options.home, smoke: false, run })
  uninstall({ deb: options.deb, purge: true, home: options.home, run })
  console.log('accept-debian: [5/6] stale-process')
  await staleProcess({ oldDeb: options.oldDeb, newDeb: options.deb, home: options.home, run })
  console.log('accept-debian: [6/6] uninstall --purge after the stale-process fixture')
  uninstall({ deb: options.deb, purge: true, home: options.home, run })
  console.log('accept-debian: suite complete; Host/PTC/plugin smoke runs separately on a prepared repository')
}

/**
 * Run one acceptance command, reporting actionable failures and returning its exit code.
 * @param argv - Arguments after the script name.
 * @returns `0` on success, `2` for usage errors, `1` for a rejected acceptance check.
 */
export async function main(argv: readonly string[]): Promise<number> {
  try {
    const invocation = parseInvocation(argv)
    switch (invocation.command) {
      case 'verify-package':
        verifyPackage({ deb: required(invocation.deb, '--deb'), expectVersion: invocation.expectVersion, lintian: invocation.lintian })
        break
      case 'extract':
        extractPackage(required(invocation.deb, '--deb'), required(invocation.to, '--to'))
        break
      case 'smoke-installed':
        await smokeInstalled(required(invocation.prefix, '--prefix'), invocation.expectVersion)
        break
      case 'fresh-install':
        await freshInstall({ deb: required(invocation.deb, '--deb'), home: invocation.home, expectVersion: invocation.expectVersion, smoke: invocation.smoke })
        break
      case 'upgrade':
        await upgrade({ oldDeb: required(invocation.oldDeb, '--old-deb'), newDeb: required(invocation.newDeb, '--new-deb'), home: invocation.home, smoke: invocation.smoke })
        break
      case 'stale-process':
        await staleProcess({ oldDeb: required(invocation.oldDeb, '--old-deb'), newDeb: required(invocation.newDeb, '--new-deb'), home: invocation.home })
        break
      case 'uninstall':
        uninstall({ deb: required(invocation.deb, '--deb'), purge: invocation.purge, home: invocation.home })
        break
      case 'suite':
        await acceptanceSuite({ deb: required(invocation.deb, '--deb'), oldDeb: invocation.oldDeb, expectVersion: invocation.expectVersion, home: invocation.home })
        break
      default:
        fail('USAGE', `未知子命令 ${invocation.command}`)
    }
    return 0
  } catch (error) {
    if (error instanceof AcceptanceError) {
      console.error(`accept-debian: ${error.message}`)
      return error.failure === 'USAGE' ? 2 : 1
    }
    throw error
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2))
}
