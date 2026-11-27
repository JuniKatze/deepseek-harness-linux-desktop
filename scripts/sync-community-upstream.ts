/**
 * 上游发布同步：只跟随语义化版本最高的 `dsh-v*` 发布标签，在长期同步分支上生成合并候选提交。
 * 检测、合并、五棵受保护树的指纹改写、边界自检和报告都在这里；推送分支、建立或更新 PR 由
 * `.github/workflows/upstream-sync.yml` 负责，本脚本没有 push、合并到默认分支、打标签或删除远端引用的代码路径。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { load } from 'js-yaml'
import { gt as greaterVersion, rcompare as reverseCompare, valid as validVersion } from 'semver'
import { COMMUNITY_UPSTREAM, verifyCommunityUpstream } from './verify-community-upstream.ts'

/** 上游公开仓库；匿名 `git ls-remote` 就能读取标签，不需要 API token 或额外 secret。 */
export const UPSTREAM_REPOSITORY = 'https://github.com/deepseek-ai/deepseek-harness.git'

const RELEASE_PREFIX = 'dsh-v'
const SYNC_BRANCH_PREFIX = 'sync/upstream-'
const BASELINE_FILE = 'scripts/verify-community-upstream.ts'
const BASELINE_SPEC_FILE = 'scripts/verify-community-upstream.spec.ts'
const COMMUNITY_DOC_FILE = 'COMMUNITY-LINUX.md'
/** COMMUNITY-LINUX.md 引用当前基线标签的次数；新增章节不得复制标签字面量。 */
const DOC_VERSION_MENTIONS = 4
const MAX_GIT_OUTPUT = 64 * 1024 * 1024
const UPSTREAM_WORKFLOWS = [
  'ci.yml',
  'ci-windows.yml',
  'ci-python.yml',
  'ci-master.yml',
  'release.yml',
  'release-vendor.yml',
  'sandbox.yml',
  'e2e.yml',
  'build-preview-cloudflare.yml',
] as const

type TreeScope = keyof typeof COMMUNITY_UPSTREAM.trees

const TREE_SCOPES = Object.keys(COMMUNITY_UPSTREAM.trees) as TreeScope[]

/** 固定发布版的源码基线：发布标签与五棵受保护树的完整哈希。 */
export interface CommunityBaseline {
  readonly release: string
  readonly trees: Readonly<Record<TreeScope, string>>
}

/** 一个可比较的上游发布标签；`version` 是去掉 `dsh-v` 前缀后的严格 semver。 */
export interface ReleaseTag {
  readonly tag: string
  readonly version: string
}

/** 目标版本选择结果；`refuse` 表示不产生任何写操作。 */
export type ReleaseSelection =
  | { readonly kind: 'sync'; readonly tag: string; readonly version: string }
  | { readonly kind: 'up-to-date'; readonly tag: string }
  | { readonly kind: 'refuse'; readonly reason: ReleaseRefusal; readonly tag?: string | undefined; readonly current: string }

/** 拒绝同步的原因：降级、指定标签不存在、上游没有任何合规标签。 */
export type ReleaseRefusal = 'downgrade' | 'unknown-tag' | 'no-tags'

/** 同步结果；每个状态对应一个稳定的 CLI 退出码。 */
export type SyncStatus =
  | 'prepared'
  | 'prepared-existing'
  | 'dry-run'
  | 'up-to-date'
  | 'refuse'
  | 'dirty-worktree'
  | 'conflict'
  | 'gate-failed'
  | 'manual-steps'
  | 'failed'

/** 结果状态到进程退出码的映射；workflow 依赖这些值区分“无更新”和真正的失败。 */
export const SYNC_EXIT_CODES: Readonly<Record<SyncStatus, number>> = {
  prepared: 0,
  'prepared-existing': 0,
  'dry-run': 0,
  'up-to-date': 10,
  refuse: 11,
  'dirty-worktree': 13,
  conflict: 20,
  'gate-failed': 21,
  'manual-steps': 22,
  failed: 1,
}

/** 受保护树的哈希变化，供报告逐项展示。 */
export interface TreeChange {
  readonly scope: TreeScope
  readonly previous: string
  readonly next: string
}

/** `apply` 的结果；`rolledBack` 报告仓库是否已恢复到执行前状态。 */
export interface SyncOutcome {
  readonly status: SyncStatus
  readonly current: string
  readonly target: string
  readonly branch?: string
  readonly paths: readonly string[]
  readonly reasons: readonly string[]
  readonly detail?: string
  readonly trees: readonly TreeChange[]
  readonly commits?: { readonly from: string; readonly count: number; readonly files: number }
  readonly otherBranches: readonly string[]
  readonly rolledBack?: boolean
}

/** `plan` 的结果；只读检测，不抓取标签对象。 */
export interface PlanOutcome {
  readonly status: 'sync' | 'up-to-date' | 'refuse' | 'failed'
  readonly current: string
  readonly tag?: string | undefined
  readonly reason?: ReleaseRefusal | undefined
  readonly detail?: string | undefined
}

/** 子进程结果；`status` 为负表示进程被信号终止。 */
export interface CommandResult {
  readonly status: number
  readonly stdout: string
  readonly stderr: string
}

/** 依赖重生成入口；真实调用 pnpm，测试注入离线实现。 */
export type PnpmRunner = (root: string, args: readonly string[]) => CommandResult

/** `apply` 的输入；`root` 与 `upstream` 由调用方给出，CLI 使用仓库根与固定上游仓库。 */
export interface ApplyOptions {
  readonly root: string
  readonly upstream?: string | undefined
  readonly tag?: string | undefined
  readonly dryRun?: boolean | undefined
  readonly reportPath?: string | undefined
  readonly pnpm?: PnpmRunner | undefined
}

/** `plan` 的输入。 */
export interface PlanOptions {
  readonly root: string
  readonly upstream?: string | undefined
  readonly tag?: string | undefined
  readonly reportPath?: string | undefined
}

/** 解析后的命令行参数。 */
export interface SyncArguments {
  readonly command: 'plan' | 'apply'
  readonly tag?: string | undefined
  readonly json: boolean
  readonly dryRun: boolean
  readonly reportPath?: string | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function git(root: string, args: readonly string[]): CommandResult {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    maxBuffer: MAX_GIT_OUTPUT,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' },
  })
  if (result.error !== undefined) throw result.error
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

function requireGit(root: string, args: readonly string[], label: string): string {
  const result = git(root, args)
  if (result.status !== 0) {
    throw new Error(`${label}失败（git ${args.join(' ')}，退出码 ${result.status}）：${result.stderr.trim()}`)
  }
  return result.stdout
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function replaceExactly(source: string, pattern: RegExp, replacement: string, label: string): string {
  const matches = [...source.matchAll(new RegExp(pattern.source, 'gm'))]
  if (matches.length !== 1) throw new Error(`${label}：期望恰好 1 处，实际 ${matches.length} 处`)
  return source.replace(new RegExp(pattern.source, 'gm'), replacement)
}

/**
 * 解析 `git ls-remote` 的引用名，只保留严格 `dsh-v<semver>` 标签。
 * @param refs - 引用名，可带或不带 `refs/tags/` 前缀。
 * @returns 按输入顺序排列的合规发布标签；`linux-desktop-v*`、`dsh-vendor-*` 和非法 semver 一律排除。
 */
export function parseReleaseTags(refs: readonly string[]): ReleaseTag[] {
  const releases: ReleaseTag[] = []
  for (const ref of refs) {
    const name = ref.startsWith('refs/tags/') ? ref.slice('refs/tags/'.length) : ref
    if (!name.startsWith(RELEASE_PREFIX)) continue
    const version = name.slice(RELEASE_PREFIX.length)
    const normalized = validVersion(version)
    if (normalized === null || normalized !== version) continue
    releases.push({ tag: name, version })
  }
  return releases
}

function currentVersionOf(current: string): string {
  const version = validVersion(current.slice(RELEASE_PREFIX.length))
  if (version === null || version !== current.slice(RELEASE_PREFIX.length)) {
    throw new Error(`固定基线标签不是严格的 dsh-v<semver>：${JSON.stringify(current)}`)
  }
  return version
}

/**
 * 选出唯一目标发布：默认取 semver 最大者，`forcedTag` 可显式指定更大的标签。
 * @param input - 上游标签、当前固定基线标签与可选的手动标签。
 * @returns `sync` 表示需要同步；`up-to-date` 表示目标等于基线；`refuse` 表示不写任何内容。
 */
export function selectTargetRelease(input: {
  readonly tags: readonly ReleaseTag[]
  readonly current: string
  readonly forcedTag?: string | undefined
}): ReleaseSelection {
  const currentVersion = currentVersionOf(input.current)
  const forced = input.forcedTag === undefined || input.forcedTag === '' ? undefined : input.forcedTag
  if (forced !== undefined) {
    const chosen = input.tags.find(tag => tag.tag === forced)
    if (chosen === undefined) return { kind: 'refuse', reason: 'unknown-tag', tag: forced, current: input.current }
    if (chosen.version === currentVersion) return { kind: 'up-to-date', tag: chosen.tag }
    if (!greaterVersion(chosen.version, currentVersion)) {
      return { kind: 'refuse', reason: 'downgrade', tag: chosen.tag, current: input.current }
    }
    return { kind: 'sync', tag: chosen.tag, version: chosen.version }
  }
  const latest = [...input.tags].sort((left, right) => reverseCompare(left.version, right.version))[0]
  if (latest === undefined) return { kind: 'refuse', reason: 'no-tags', current: input.current }
  if (latest.version === currentVersion) return { kind: 'up-to-date', tag: latest.tag }
  if (!greaterVersion(latest.version, currentVersion)) {
    return { kind: 'refuse', reason: 'downgrade', tag: latest.tag, current: input.current }
  }
  return { kind: 'sync', tag: latest.tag, version: latest.version }
}

/**
 * 改写 `scripts/verify-community-upstream.ts` 的发布标签与五棵树哈希。
 * @param source - 原始源码。
 * @param baseline - 目标基线。
 * @returns 改写后的源码；值未变时逐字节相同。
 * @throws 当任一常量行缺失或重复时，避免在格式漂移后静默改错文件。
 */
export function renderBaselineConstants(source: string, baseline: CommunityBaseline): string {
  let text = replaceExactly(source, /^ {2}release: '[^'\n]*',$/m, `  release: '${baseline.release}',`, `${BASELINE_FILE} release`)
  for (const scope of TREE_SCOPES) {
    text = replaceExactly(
      text,
      new RegExp(`^ {4}'?${escapeRegExp(scope)}'?: '[0-9a-f]{40}',$`, 'm'),
      `    ${treeKey(scope)}: '${baseline.trees[scope]}',`,
      `${BASELINE_FILE} ${scope}`,
    )
  }
  return text
}

/**
 * 改写 `scripts/verify-community-upstream.spec.ts` 中固定基线的断言字面量。
 * 该断言故意保留显式字面量，使基线推进必须出现在可审阅的 diff 里。
 * @param source - 原始源码。
 * @param baseline - 目标基线。
 * @returns 改写后的源码；值未变时逐字节相同。
 */
export function renderSpecBaseline(source: string, baseline: CommunityBaseline): string {
  const trees = TREE_SCOPES.map(scope => `${treeKey(scope)}: '${baseline.trees[scope]}'`).join(', ')
  let text = replaceExactly(source, /^ {6}release: '[^'\n]*',$/m, `      release: '${baseline.release}',`, `${BASELINE_SPEC_FILE} release`)
  text = replaceExactly(
    text,
    /^ {6}trees: \{ packages: '[0-9a-f]{40}', vendor: '[0-9a-f]{40}', .* \},$/m,
    `      trees: { ${trees} },`,
    `${BASELINE_SPEC_FILE} trees`,
  )
  return text
}

function treeKey(scope: TreeScope): string {
  return scope.includes('/') ? `'${scope}'` : scope
}

function constantProblems(source: string, baseline: CommunityBaseline, release: RegExp, tree: (scope: TreeScope) => RegExp): string[] {
  const problems: string[] = []
  if (!release.test(source)) problems.push(`release：期望 ${baseline.release}`)
  for (const scope of TREE_SCOPES) {
    if (!tree(scope).test(source)) problems.push(`${scope}：期望 ${baseline.trees[scope]}`)
  }
  return problems
}

/**
 * 写后自检：确认目标常量逐个出现在文本中。
 * @param source - 改写后的基线源码。
 * @param baseline - 期望基线。
 * @returns 不一致项；空数组表示全部命中。
 */
export function verifyConstantsText(source: string, baseline: CommunityBaseline): string[] {
  return constantProblems(
    source,
    baseline,
    new RegExp(`^ {2}release: '${escapeRegExp(baseline.release)}',$`, 'm'),
    scope => new RegExp(`^ {4}'?${escapeRegExp(scope)}'?: '${baseline.trees[scope]}',$`, 'm'),
  )
}

/**
 * 写后自检：确认固定基线断言的发布标签与五棵树哈希都已更新。
 * @param source - 改写后的 spec 源码。
 * @param baseline - 期望基线。
 * @returns 不一致项；空数组表示全部命中。
 */
export function verifySpecText(source: string, baseline: CommunityBaseline): string[] {
  return constantProblems(
    source,
    baseline,
    new RegExp(`^ {6}release: '${escapeRegExp(baseline.release)}',$`, 'm'),
    scope => new RegExp(`^ {6}trees: \\{ .*${escapeRegExp(treeKey(scope))}: '${baseline.trees[scope]}'`, 'm'),
  )
}

/**
 * 在 COMMUNITY-LINUX.md 中把旧标签全部替换为新标签。
 * @param source - 文档原文。
 * @param oldTag - 当前基线标签。
 * @param newTag - 目标标签。
 * @returns 新文本与替换处数；处数与 {@link DOC_VERSION_MENTIONS} 不符时抛错，避免只改了一半。
 */
export function renderCommunityDoc(
  source: string,
  oldTag: string,
  newTag: string,
): { readonly text: string; readonly replacements: number } {
  const occurrences = source.split(oldTag).length - 1
  const present = source.split(newTag).length - 1
  if (occurrences === 0 && present === DOC_VERSION_MENTIONS) return { text: source, replacements: 0 }
  if (occurrences !== DOC_VERSION_MENTIONS) {
    throw new Error(`${COMMUNITY_DOC_FILE}：期望 ${DOC_VERSION_MENTIONS} 处 ${oldTag}，实际 ${occurrences} 处`)
  }
  if (present !== 0) {
    throw new Error(`${COMMUNITY_DOC_FILE}：已经包含目标标签 ${newTag}，请人工确认文档状态`)
  }
  return { text: source.split(oldTag).join(newTag), replacements: occurrences }
}

/**
 * 读取当前仓库固定的发布基线。
 * @param root - 仓库根目录。
 * @returns `release` 与五棵树哈希。
 * @throws 当基线文件缺失、格式漂移或缺少任一受保护树时。
 */
export function readBaseline(root: string): CommunityBaseline {
  const source = readFileSync(join(root, BASELINE_FILE), 'utf8')
  const release = /^ {2}release: '([^'\n]+)',$/m.exec(source)?.[1]
  if (release === undefined) throw new Error(`${BASELINE_FILE}：找不到 release 常量`)
  const entries = new Map<string, string>()
  for (const match of source.matchAll(/^ {4}'?([A-Za-z0-9/_-]+)'?: '([0-9a-f]{40})',$/gm)) {
    const scope = match[1]
    const hash = match[2]
    if (scope === undefined || hash === undefined) throw new Error(`${BASELINE_FILE}：无法解析树哈希行`)
    entries.set(scope, hash)
  }
  const read = (scope: TreeScope): string => {
    const hash = entries.get(scope)
    if (hash === undefined) throw new Error(`${BASELINE_FILE}：缺少 ${scope} 树哈希`)
    return hash
  }
  return {
    release,
    trees: {
      packages: read('packages'),
      vendor: read('vendor'),
      'apps/cli': read('apps/cli'),
      'apps/desktop-host': read('apps/desktop-host'),
      'apps/web': read('apps/web'),
    },
  }
}

function parseLooseArguments(argv: readonly string[]): SyncArguments {
  const [command, ...rest] = argv
  if (command !== 'plan' && command !== 'apply') throw new Error('缺少子命令 plan|apply')
  let tag: string | undefined
  let json = false
  let dryRun = false
  let reportPath: string | undefined
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index]
    if (flag === '--json') { json = true; continue }
    if (flag === '--dry-run') { dryRun = true; continue }
    if (flag === '--tag' || flag === '--report') {
      const value = rest[index + 1]
      if (value === undefined) throw new Error(`${flag} 缺少取值`)
      if (flag === '--tag') tag = value === '' ? undefined : value
      else {
        if (value === '') throw new Error('--report 缺少取值')
        reportPath = value
      }
      index += 1
      continue
    }
    throw new Error(`无法识别的参数：${String(flag)}`)
  }
  return { command, tag, json, dryRun, reportPath }
}

/**
 * 解析 CLI 参数。
 * @param argv - 不含 node 与脚本路径的完整参数。
 * @returns 子命令、标签、JSON 与报告开关。
 * @throws 当子命令或参数不合法时。
 */
export function parseSyncArguments(argv: readonly string[]): SyncArguments {
  return parseLooseArguments(argv)
}

function pnpmCommand(root: string, args: readonly string[]): CommandResult {
  const result = spawnSync('pnpm', args, { cwd: root, encoding: 'utf8', maxBuffer: MAX_GIT_OUTPUT })
  if (result.error !== undefined) throw result.error
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

function releasedTags(listing: string): ReleaseTag[] {
  const refs = listing.split('\n').filter(line => line.trim() !== '').map((line) => {
    const tab = line.indexOf('\t')
    return tab < 0 ? '' : line.slice(tab + 1).trim()
  })
  return parseReleaseTags(refs)
}

function listOtherSyncBranches(root: string): string[] {
  const result = git(root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/sync/', 'refs/remotes/origin/sync/'])
  if (result.status !== 0) return []
  return [...new Set(result.stdout.split('\n').map(line => line.trim()).filter(Boolean))]
}

function treeChanges(previous: CommunityBaseline, next: CommunityBaseline): TreeChange[] {
  return TREE_SCOPES.map(scope => ({ scope, previous: previous.trees[scope], next: next.trees[scope] }))
}

function safeTreeChanges(root: string, baseline: CommunityBaseline, revision: string): TreeChange[] {
  try {
    return treeChanges(baseline, { release: revision, trees: readTreeHashes(root, revision) })
  } catch {
    // 报告主体必须保留；缺失的目标树只影响报告里的对照表。
    return []
  }
}

function branchHead(root: string, branch: string): string | undefined {
  const result = git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])
  return result.status === 0 ? result.stdout.trim() : undefined
}

function remoteBranchExists(root: string, branch: string): boolean {
  const result = git(root, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])
  if (result.status !== 0) {
    throw new Error(`无法读取 origin 上的同步分支（git ls-remote，退出码 ${result.status}）：${result.stderr.trim()}`)
  }
  return result.stdout.trim() !== ''
}

function hasCommit(root: string, reference: string): boolean {
  return git(root, ['rev-parse', '--verify', '--quiet', reference]).status === 0
}

function readTreeHashes(root: string, revision: string): Record<TreeScope, string> {
  const read = (scope: TreeScope): string => {
    const value = requireGit(root, ['rev-parse', `${revision}:${scope}`], `读取 ${revision} 的 ${scope} 树`).trim()
    if (!/^[0-9a-f]{40}$/.test(value)) throw new Error(`${revision}:${scope} 不是 Git 树对象：${value}`)
    return value
  }
  return {
    packages: read('packages'),
    vendor: read('vendor'),
    'apps/cli': read('apps/cli'),
    'apps/desktop-host': read('apps/desktop-host'),
    'apps/web': read('apps/web'),
  }
}

function conflictPaths(root: string, target: string): string[] {
  const named = git(root, ['merge-tree', '--write-tree', '--name-only', '--no-messages', 'HEAD', target])
  const paths = named.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
  return [...new Set(paths.slice(1))]
}

interface RollbackState {
  readonly root: string
  readonly base: string
  readonly originalBranch: string
  readonly branch?: string
  readonly branchHead?: string | undefined
  readonly deleteBranch: boolean
}

function rollback(state: RollbackState): string[] {
  const problems: string[] = []
  const resetTarget = state.branchHead ?? state.base
  const reset = git(state.root, ['reset', '--hard', resetTarget])
  if (reset.status !== 0) problems.push(`git reset --hard ${resetTarget} 失败：${reset.stderr.trim()}`)
  if (git(state.root, ['symbolic-ref', '--short', 'HEAD']).stdout.trim() !== state.originalBranch) {
    const switched = git(state.root, ['switch', state.originalBranch])
    if (switched.status !== 0) problems.push(`无法切回 ${state.originalBranch}：${switched.stderr.trim()}`)
  }
  if (state.deleteBranch && state.branch !== undefined) {
    const deleted = git(state.root, ['branch', '-D', state.branch])
    if (deleted.status !== 0) problems.push(`无法删除本地分支 ${state.branch}：${deleted.stderr.trim()}`)
  }
  return problems
}

function communityInvariantProblems(root: string): string[] {
  const problems: string[] = []
  const attempt = (label: string, check: () => void): void => {
    try {
      check()
    } catch (error) {
      problems.push(`${label}：${messageOf(error)}`)
    }
  }
  let nodeVersion: string | undefined
  attempt('Community CI 触发器', () => {
    const document: unknown = load(readFileSync(join(root, '.github/workflows/community-ci.yml'), 'utf8'))
    if (!isRecord(document) || !isRecord(document.on)) throw new Error('缺少 on 触发器')
    const triggers = Object.keys(document.on).sort()
    if (triggers.join(',') !== 'pull_request,push,workflow_dispatch') {
      throw new Error(`触发器为 ${triggers.join(',')}，应包含 push 与 pull_request`)
    }
    for (const [name, branch] of [['push', 'community/linux-desktop'], ['pull_request', 'community/linux-desktop']] as const) {
      const trigger: unknown = document.on[name]
      if (!isRecord(trigger) || !Array.isArray(trigger.branches) || !trigger.branches.includes(branch)) {
        throw new Error(`${name} 未覆盖 ${branch}`)
      }
    }
    if (!isRecord(document.env) || typeof document.env.COMMUNITY_NODE_VERSION !== 'string') throw new Error('缺少 COMMUNITY_NODE_VERSION')
    nodeVersion = document.env.COMMUNITY_NODE_VERSION
  })
  for (const file of UPSTREAM_WORKFLOWS) {
    attempt(`上游触发器覆盖 .github/workflows/${file}`, () => {
      const document: unknown = load(readFileSync(join(root, '.github/workflows', file), 'utf8'))
      if (!isRecord(document) || !isRecord(document.on)) throw new Error('缺少 on 触发器')
      const triggers = Object.keys(document.on)
      if (triggers.length !== 1 || triggers[0] !== 'workflow_dispatch') {
        throw new Error(`触发器为 ${triggers.join(',')}，应为 workflow_dispatch`)
      }
    })
  }
  attempt('触发器 spec 断言', () => {
    const spec = readFileSync(join(root, 'scripts/ci-workflow.spec.ts'), 'utf8')
    const required = [
      "expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])",
      "expect(Object.keys(prWorkflow.on)).toEqual(['workflow_dispatch'])",
      "expect(Object.keys(windowsWorkflow.on)).toEqual(['workflow_dispatch'])",
      "expect(Object.keys(pythonWorkflow.on)).toEqual(['workflow_dispatch'])",
      "expect(pushReachable).toEqual(['python-runtime', 'serial-linux-selfhosted', 'serial-windows', 'windows'])",
    ]
    const missing = required.filter(assertion => !spec.includes(assertion))
    if (missing.length !== 0) throw new Error(`缺少 ${missing.length} 条固定断言`)
  })
  attempt('Linux Desktop 入口', () => {
    for (const path of ['apps/desktop/src/desktop-distribution.mjs', 'apps/desktop/cli/dsh-linux']) {
      if (!existsSync(join(root, path))) throw new Error(`缺少 ${path}`)
    }
  })
  attempt('包脚本', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
    if (typeof manifest.scripts?.['package:desktop:linux:x64'] !== 'string') throw new Error('缺少 package:desktop:linux:x64')
    const desktop = JSON.parse(readFileSync(join(root, 'apps/desktop/package.json'), 'utf8')) as { scripts?: Record<string, string> }
    if (typeof desktop.scripts?.['package:linux:x64'] !== 'string') throw new Error('apps/desktop 缺少 package:linux:x64')
  })
  attempt('Node 26 主运行时', () => {
    if (nodeVersion === undefined) throw new Error('无法读取 COMMUNITY_NODE_VERSION')
    const lock = JSON.parse(readFileSync(join(root, 'scripts/primary-runtime/lock.json'), 'utf8')) as {
      targets?: Record<string, { nodeVersion?: string }>
    }
    const pinned = lock.targets?.['linux-x64']?.nodeVersion
    if (pinned !== nodeVersion) throw new Error(`linux-x64 nodeVersion 为 ${String(pinned)}，Community CI 为 ${nodeVersion}`)
  })
  return problems
}

function patchProblems(root: string): string[] {
  const workspace: unknown = load(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'))
  if (!isRecord(workspace) || !isRecord(workspace.patchedDependencies)) return ['pnpm-workspace.yaml 缺少 patchedDependencies']
  const problems: string[] = []
  for (const [specifier, patchFile] of Object.entries(workspace.patchedDependencies)) {
    if (typeof patchFile !== 'string') {
      problems.push(`patchedDependencies.${specifier} 不是路径字符串`)
      continue
    }
    if (!existsSync(join(root, patchFile))) {
      problems.push(`patchedDependencies.${specifier} 引用的 ${patchFile} 不存在`)
      continue
    }
    const expected = `${specifier.replace('/', '__')}.patch`
    if (patchFile.split('/').pop() !== expected) {
      problems.push(`patchedDependencies.${specifier} 指向 ${patchFile}，文件名应为 ${expected}；上游升级该依赖后必须人工迁移补丁`)
    }
  }
  return problems
}

/** 报告中的状态措辞；PR 正文与 Actions 摘要共用同一份文案。 */
const STATUS_LABELS: Readonly<Record<SyncStatus, string>> = {
  prepared: 'Ready for review',
  'prepared-existing': 'Already prepared',
  'dry-run': 'Dry run only',
  'up-to-date': 'Up to date',
  refuse: 'Refused',
  'dirty-worktree': 'Worktree not clean',
  conflict: 'Merge conflict — manual resolution required',
  'gate-failed': 'Protected-tree gate failed',
  'manual-steps': 'Manual follow-up required',
  failed: 'Failed',
}

function reportTrees(outcome: SyncOutcome): string[] {
  return [
    '| Tree | Pinned | Target |',
    '| --- | --- | --- |',
    ...outcome.trees.map(change => `| \`${change.scope}\` | \`${change.previous}\` | \`${change.next}\` |`),
  ]
}

function reportManualSteps(outcome: SyncOutcome): string[] {
  if (outcome.status === 'conflict') {
    return [
      'Resolve the conflict by hand on the sync branch; the automated run never resolves it.',
      '',
      '```sh',
      `git fetch --filter=blob:none --no-tags ${UPSTREAM_REPOSITORY} +refs/tags/${outcome.target}:refs/tags/${outcome.target}`,
      `git switch -c ${SYNC_BRANCH_PREFIX}${outcome.target}`,
      `git merge --no-ff --no-edit ${outcome.target}`,
      '# resolve every listed path, then: git add <path> && git commit',
      `pnpm exec tsx scripts/sync-community-upstream.ts apply --tag ${outcome.target}`,
      'pnpm run verify-community-upstream',
      `git push origin ${SYNC_BRANCH_PREFIX}${outcome.target}`,
      '```',
      '',
      'The follow-up `apply` rewrites the pinned release and five tree hashes on the existing branch and leaves your merge commit untouched.',
    ]
  }
  if (outcome.status === 'manual-steps' || outcome.status === 'gate-failed') {
    return [
      'The run stopped without preparing a pull request; the repository reported its rollback state above.',
      'Fix the listed cause, then run the sync again:',
      '',
      '```sh',
      `pnpm exec tsx scripts/sync-community-upstream.ts apply --tag ${outcome.target}`,
      'pnpm run verify-community-upstream',
      '```',
    ]
  }
  return []
}

/**
 * 生成同步报告；同一份 Markdown 用作 PR 正文和 Actions 的 step summary。
 * @param outcome - 同步结果。
 * @returns Markdown 文本。
 */
export function renderReport(outcome: SyncOutcome): string {
  const lines = [
    `## Upstream release sync: \`${outcome.current}\` → \`${outcome.target}\``,
    '',
    `Status: **${STATUS_LABELS[outcome.status]}**`,
  ]
  if (outcome.branch !== undefined) lines.push('', `Sync branch: \`${outcome.branch}\``)
  if (outcome.rolledBack === true) lines.push('', 'The repository was restored to its state before this run.')
  if (outcome.rolledBack === false) lines.push('', 'Rollback was incomplete; inspect the local repository before running again.')
  if (outcome.detail !== undefined) lines.push('', `Detail: ${outcome.detail}`)
  if (outcome.reasons.length !== 0) {
    lines.push('', '### Blocking reasons', '', ...outcome.reasons.map(reason => `- ${reason}`))
  }
  if (outcome.paths.length !== 0) {
    lines.push('', '### Conflicted paths', '', ...outcome.paths.map(path => `- \`${path}\``))
  }
  if (outcome.trees.length !== 0) lines.push('', '### Protected trees', '', ...reportTrees(outcome))
  if (outcome.commits !== undefined) {
    const { from, count, files } = outcome.commits
    lines.push('', '### Upstream range', '', `\`${from}..${outcome.target}\`: ${count} upstream commits, ${files} files changed by this sync.`)
  }
  const manual = reportManualSteps(outcome)
  if (manual.length !== 0) lines.push('', '### Manual steps', '', ...manual)
  const checklist = outcome.status === 'conflict'
    ? ['Re-run the sync after the conflict commit; the workflow then pushes the branch and opens the pull request.']
    : [
      'Review the protected-tree table: every entry must match the target tag exactly.',
      'Run `pnpm install --frozen-lockfile`, `pnpm run verify-community-upstream`, `pnpm run typecheck`, and `pnpm run test apps/desktop/tests` locally.',
      'Confirm `Community CI` ran on this branch: a pull request created with `secrets.GITHUB_TOKEN` does not trigger workflows by itself, so the job dispatches `community-ci.yml` explicitly.',
      'Merge the pull request by hand; no workflow merges it, pushes `community/linux-desktop`, or creates a tag.',
    ]
  lines.push('', '### Review checklist', '', ...checklist.map(item => `- [ ] ${item}`))
  if (outcome.otherBranches.length !== 0) {
    lines.push('', '### Other sync branches', '', 'These branches already exist and may have their own pull request:', '', ...outcome.otherBranches.map(branch => `- \`${branch}\``))
  }
  lines.push(
    '',
    '### Known limits',
    '',
    '- Issues are disabled in this repository, so a failure is visible only in the failed run and this summary.',
    '- The sync follows released `dsh-v*` tags only; upstream `master` is never merged.',
  )
  return `${lines.join('\n')}\n`
}

function writeReport(path: string | undefined, markdown: string): void {
  if (path === undefined) return
  writeFileSync(resolve(path), markdown)
}

/**
 * 只读检测：读取上游标签并与固定基线比较，不抓取标签对象、不改动仓库。
 * @param options - 仓库根目录、可选上游地址与手动标签。
 * @returns 检测结果；`sync` 表示有更新的发布版本。
 * @throws 当基线文件无法读取或上游标签无法读取时。
 */
export function planCommunitySync(options: PlanOptions): PlanOutcome {
  const root = resolve(options.root)
  const upstream = options.upstream ?? UPSTREAM_REPOSITORY
  const baseline = readBaseline(root)
  const listing = requireGit(root, ['ls-remote', '--tags', '--refs', upstream, 'refs/tags/dsh-v*'], '读取上游标签')
  const selection = selectTargetRelease({ tags: releasedTags(listing), current: baseline.release, forcedTag: options.tag })
  if (selection.kind === 'sync') return { status: 'sync', current: baseline.release, tag: selection.tag }
  if (selection.kind === 'up-to-date') return { status: 'up-to-date', current: baseline.release, tag: selection.tag }
  return { status: 'refuse', current: baseline.release, tag: selection.tag, reason: selection.reason }
}

function planReport(plan: PlanOutcome): string {
  const lines = ['## Upstream release sync check', '', `- Pinned release: \`${plan.current}\``]
  if (plan.tag !== undefined) lines.push(`- Target release: \`${plan.tag}\``)
  if (plan.status === 'sync') lines.push('- Result: **update available**; the `prepare` job will run.')
  else if (plan.status === 'up-to-date') lines.push('- Result: **up to date**; no branch, pull request, or issue is created.')
  else if (plan.status === 'refuse') lines.push(`- Result: **refused** (${String(plan.reason)}); nothing is written.`)
  else lines.push(`- Result: **failed** — ${plan.detail ?? 'unknown error'}`)
  return `${lines.join('\n')}\n`
}

interface FinalizeInput {
  readonly root: string
  readonly baseline: CommunityBaseline
  readonly target: string
  readonly base: string
  readonly originalBranch: string
  readonly branch: string
  readonly branchHead?: string | undefined
  readonly deleteBranch: boolean
  readonly dryRun: boolean
  readonly pnpm: PnpmRunner
  readonly otherBranches: readonly string[]
  readonly mode: 'fresh' | 'continue'
}

interface Prepared {
  readonly outcome: SyncOutcome
  readonly rolledBack: boolean
}

function finalizeSync(input: FinalizeInput): Prepared {
  const { root, target, branch } = input
  const newTrees = readTreeHashes(root, target)
  const next: CommunityBaseline = { release: target, trees: newTrees }

  const rollbackState: RollbackState = {
    root,
    base: input.base,
    originalBranch: input.originalBranch,
    branch,
    branchHead: input.branchHead,
    deleteBranch: input.deleteBranch,
  }
  const fail = (status: 'conflict' | 'gate-failed' | 'manual-steps', reasons: string[], paths: string[] = []): Prepared => {
    const problems = rollback(rollbackState)
    const outcome: SyncOutcome = {
      status: problems.length === 0 ? status : 'manual-steps',
      current: input.baseline.release,
      target,
      paths,
      reasons: problems.length === 0 ? reasons : [...reasons, ...problems],
      trees: treeChanges(input.baseline, next),
      otherBranches: input.otherBranches,
      rolledBack: problems.length === 0,
    }
    return { outcome, rolledBack: problems.length === 0 }
  }

  try {
    const baselineSource = readFileSync(join(root, BASELINE_FILE), 'utf8')
    const specSource = readFileSync(join(root, BASELINE_SPEC_FILE), 'utf8')
    const baselineText = renderBaselineConstants(baselineSource, next)
    const specText = renderSpecBaseline(specSource, next)
    const problems = [...verifyConstantsText(baselineText, next), ...verifySpecText(specText, next)]
    if (problems.length !== 0) return fail('manual-steps', problems)
    writeFileSync(join(root, BASELINE_FILE), baselineText)
    writeFileSync(join(root, BASELINE_SPEC_FILE), specText)
    requireGit(root, ['add', '--', BASELINE_FILE, BASELINE_SPEC_FILE], '暂存基线改写')

    const gate = verifyCommunityUpstream(root, newTrees)
    if (gate !== 0) {
      return fail('gate-failed', [`五棵树或 whitespace 与 ${target} 不一致（verify-community-upstream 退出码 ${gate}）`])
    }

    const docSource = readFileSync(join(root, COMMUNITY_DOC_FILE), 'utf8')
    const rendered = renderCommunityDoc(docSource, input.baseline.release, target)
    writeFileSync(join(root, COMMUNITY_DOC_FILE), rendered.text)
    requireGit(root, ['add', '--', COMMUNITY_DOC_FILE], '暂存文档版本号')

    const staged = requireGit(root, ['status', '--porcelain'], '读取暂存状态').trim()
    let commits = 0
    if (staged !== '') {
      const subject = `chore(community): follow upstream ${target}`
      const range = hasCommit(root, input.baseline.release)
        ? requireGit(root, ['rev-list', '--count', `${input.baseline.release}..${target}`], '统计上游提交').trim()
        : 'unknown'
      const body = [
        `Sync the community Linux Desktop fork to upstream ${target}.`,
        '',
        `Upstream range: ${input.baseline.release}..${target} (${range} commits).`,
        `Protected trees: ${TREE_SCOPES.map(scope => `${scope}=${newTrees[scope]}`).join(', ')}`,
        input.mode === 'continue' ? 'Baseline rewritten on an existing sync branch after manual conflict resolution.' : 'Baseline rewritten by scripts/sync-community-upstream.ts.',
      ].join('\n')
      requireGit(root, ['commit', '--no-verify', '--message', subject, '--message', body], '提交同步候选')
      commits += 1
    }

    const frozen = input.pnpm(root, ['install', '--frozen-lockfile', '--ignore-scripts'])
    if (frozen.status !== 0) {
      const regenerated = input.pnpm(root, ['install', '--lockfile-only', '--ignore-scripts'])
      if (regenerated.status !== 0) {
        return fail('manual-steps', [
          `lockfile 无法重生成（--frozen-lockfile 退出码 ${frozen.status}，--lockfile-only 退出码 ${regenerated.status}）：${regenerated.stderr.trim()}`,
        ])
      }
      const changed = requireGit(root, ['status', '--porcelain'], '读取 lockfile 变更').trim().split('\n').filter(Boolean).map(line => line.trim())
      const lockOnly = changed.length === 1 && changed[0] === 'M pnpm-lock.yaml'
      if (changed.length !== 0 && !lockOnly) {
        return fail('manual-steps', [`lockfile 重生成改动了 pnpm-lock.yaml 之外的路径：${changed.join(', ')}`])
      }
      if (changed.length === 1) {
        requireGit(root, ['add', '--', 'pnpm-lock.yaml'], '暂存 lockfile')
        requireGit(
          root,
          ['commit', '--no-verify', '--message', `chore(community): refresh lockfile for ${target}`],
          '提交 lockfile',
        )
        commits += 1
      }
    }

    const patches = patchProblems(root)
    if (patches.length !== 0) return fail('manual-steps', patches)
    const invariants = communityInvariantProblems(root)
    if (invariants.length !== 0) return fail('manual-steps', invariants)

    if (input.dryRun) {
      const problems = rollback(rollbackState)
      const outcome: SyncOutcome = {
        status: 'dry-run',
        current: input.baseline.release,
        target,
        branch,
        paths: [],
        reasons: problems,
        trees: treeChanges(input.baseline, next),
        otherBranches: input.otherBranches,
        rolledBack: problems.length === 0,
      }
      return { outcome, rolledBack: problems.length === 0 }
    }

    const files = requireGit(root, ['diff', '--name-only', `${input.base}..HEAD`], '统计变更文件').split('\n').filter(Boolean).length
    const outcome: SyncOutcome = {
      status: commits === 0 ? 'prepared-existing' : 'prepared',
      current: input.baseline.release,
      target,
      branch,
      paths: [],
      reasons: [],
      trees: treeChanges(input.baseline, next),
      commits: { from: input.baseline.release, count: upstreamCommitCount(root, input.baseline.release, target), files },
      otherBranches: input.otherBranches,
    }
    return { outcome, rolledBack: false }
  } catch (error) {
    const problems = rollback(rollbackState)
    const outcome: SyncOutcome = {
      status: 'manual-steps',
      current: input.baseline.release,
      target,
      branch,
      paths: [],
      reasons: problems.length === 0 ? [messageOf(error)] : [messageOf(error), ...problems],
      trees: treeChanges(input.baseline, next),
      otherBranches: input.otherBranches,
      rolledBack: problems.length === 0,
    }
    return { outcome, rolledBack: problems.length === 0 }
  }
}

function upstreamCommitCount(root: string, from: string, to: string): number {
  if (!hasCommit(root, from)) return 0
  return Number(requireGit(root, ['rev-list', '--count', `${from}..${to}`], '统计上游提交').trim())
}

/**
 * 准备同步：探测冲突、在同步分支上合并目标标签、改写固定基线、重生成 lockfile，并自检 fork 不变量。
 * 脚本从不 push、从不合并到默认分支；失败时回到执行前状态并在报告中给出人工步骤。
 * @param options - 仓库根目录、可选上游地址、手动标签、dry-run、报告路径与 pnpm 入口。
 * @returns 同步结果；`status` 决定 CLI 退出码。
 */
export function applyCommunitySync(options: ApplyOptions): SyncOutcome {
  const root = resolve(options.root)
  const upstream = options.upstream ?? UPSTREAM_REPOSITORY
  const pnpm = options.pnpm ?? pnpmCommand
  const otherBranches = listOtherSyncBranches(root)

  let baseline: CommunityBaseline
  try {
    baseline = readBaseline(root)
  } catch (error) {
    return { status: 'failed', current: 'unknown', target: 'unknown', paths: [], reasons: [messageOf(error)], trees: [], otherBranches, rolledBack: true }
  }

  const dirty = git(root, ['status', '--porcelain'])
  const originalBranch = git(root, ['symbolic-ref', '--short', 'HEAD'])
  if (dirty.status !== 0 || dirty.stdout.trim() !== '' || originalBranch.status !== 0) {
    const detail = dirty.stdout.trim() !== '' ? dirty.stdout.trim() : '工作树不干净或处于分离 HEAD'
    const outcome: SyncOutcome = { status: 'dirty-worktree', current: baseline.release, target: baseline.release, paths: [], reasons: [detail], trees: [], otherBranches, rolledBack: true }
    writeReport(options.reportPath, renderReport(outcome))
    return outcome
  }
  const base = requireGit(root, ['rev-parse', 'HEAD'], '读取 HEAD').trim()
  const branchNameOf = (tag: string): string => `${SYNC_BRANCH_PREFIX}${tag}`

  let tags: ReleaseTag[]
  try {
    tags = releasedTags(requireGit(root, ['ls-remote', '--tags', '--refs', upstream, 'refs/tags/dsh-v*'], '读取上游标签'))
  } catch (error) {
    const outcome: SyncOutcome = { status: 'failed', current: baseline.release, target: baseline.release, paths: [], reasons: [messageOf(error)], trees: [], otherBranches, rolledBack: true }
    writeReport(options.reportPath, renderReport(outcome))
    return outcome
  }

  const selection = selectTargetRelease({ tags, current: baseline.release, forcedTag: options.tag })
  if (selection.kind === 'up-to-date') {
    const outcome: SyncOutcome = { status: 'up-to-date', current: baseline.release, target: selection.tag, paths: [], reasons: [], trees: [], otherBranches }
    writeReport(options.reportPath, renderReport(outcome))
    return outcome
  }
  if (selection.kind === 'refuse') {
    const reason = selection.reason === 'no-tags'
      ? '上游没有任何合规的 dsh-v* 标签'
      : selection.reason === 'unknown-tag'
        ? `上游不存在标签 ${String(selection.tag)}`
        : `目标标签 ${String(selection.tag)} 不大于当前基线 ${baseline.release}`
    const outcome: SyncOutcome = { status: 'refuse', current: baseline.release, target: selection.tag ?? baseline.release, paths: [], reasons: [reason], trees: [], otherBranches }
    writeReport(options.reportPath, renderReport(outcome))
    return outcome
  }

  const target = selection.tag
  const branch = branchNameOf(target)
  let rollbackContext: RollbackState = { root, base, originalBranch: originalBranch.stdout.trim(), branch, deleteBranch: true }

  try {
    const localHead = branchHead(root, branch)
    const exists = localHead !== undefined || remoteBranchExists(root, branch)
    if (exists) {
      const continues = localHead !== undefined
        && git(root, ['merge-base', '--is-ancestor', target, localHead]).status === 0
      if (!continues) {
        const outcome: SyncOutcome = {
          status: 'prepared-existing',
          current: baseline.release,
          target,
          branch,
          paths: [],
          reasons: [],
          trees: safeTreeChanges(root, baseline, `refs/remotes/origin/${branch}`),
          otherBranches: otherBranches.filter(name => name !== branch && name !== `origin/${branch}`),
        }
        writeReport(options.reportPath, renderReport(outcome))
        return outcome
      }
      requireGit(root, ['switch', branch], '切换到已有同步分支')
      rollbackContext = { root, base, originalBranch: originalBranch.stdout.trim(), branch, branchHead: localHead, deleteBranch: false }
      const finalized = finalizeSync({
        root, baseline, target, base, originalBranch: originalBranch.stdout.trim(), branch, branchHead: localHead,
        deleteBranch: false, dryRun: options.dryRun === true, pnpm, otherBranches, mode: 'continue',
      })
      writeReport(options.reportPath, renderReport(finalized.outcome))
      return finalized.outcome
    }

    requireGit(root, ['fetch', '--filter=blob:none', '--no-tags', upstream, `+refs/tags/${target}:refs/tags/${target}`], '抓取目标标签')
    // 前驱标签可能已被上游删除；缺失只影响报告中的提交区间。
    git(root, ['fetch', '--filter=blob:none', '--no-tags', upstream, `+refs/tags/${baseline.release}:refs/tags/${baseline.release}`])

    if (git(root, ['merge-base', 'HEAD', target]).status !== 0) {
      const outcome: SyncOutcome = { status: 'failed', current: baseline.release, target, paths: [], reasons: [`${target} 与当前分支没有共同祖先`], trees: [], otherBranches, rolledBack: true }
      writeReport(options.reportPath, renderReport(outcome))
      return outcome
    }

    const probe = git(root, ['merge-tree', '--write-tree', '--no-messages', 'HEAD', target])
    if (probe.status !== 0) {
      if (probe.status === 1) {
        const paths = conflictPaths(root, target)
        const outcome: SyncOutcome = {
          status: 'conflict',
          current: baseline.release,
          target,
          paths,
          reasons: [`${target} 与 community/linux-desktop 在 ${paths.length} 个路径上冲突`],
          trees: safeTreeChanges(root, baseline, target),
          otherBranches,
          rolledBack: true,
        }
        writeReport(options.reportPath, renderReport(outcome))
        return outcome
      }
      const outcome: SyncOutcome = { status: 'failed', current: baseline.release, target, paths: [], reasons: [`合并预检失败（退出码 ${probe.status}）：${probe.stderr.trim()}`], trees: [], otherBranches, rolledBack: true }
      writeReport(options.reportPath, renderReport(outcome))
      return outcome
    }

    requireGit(root, ['switch', '--create', branch], '创建同步分支')
    rollbackContext = { root, base, originalBranch: originalBranch.stdout.trim(), branch, deleteBranch: true }
    const merged = git(root, ['merge', '--no-ff', '--no-edit', target])
    if (merged.status !== 0) {
      const paths = requireGit(root, ['diff', '--name-only', '--diff-filter=U'], '列出未合并路径').split('\n').filter(Boolean)
      const problems = rollback(rollbackContext)
      const outcome: SyncOutcome = {
        status: problems.length === 0 ? 'conflict' : 'manual-steps',
        current: baseline.release,
        target,
        paths,
        reasons: problems.length === 0 ? [`git merge 失败（退出码 ${merged.status}）`] : [`git merge 失败（退出码 ${merged.status}）`, ...problems],
        trees: [],
        otherBranches,
        rolledBack: problems.length === 0,
      }
      writeReport(options.reportPath, renderReport(outcome))
      return outcome
    }

    const finalized = finalizeSync({
      root, baseline, target, base, originalBranch: originalBranch.stdout.trim(), branch, branchHead: undefined,
      deleteBranch: true, dryRun: options.dryRun === true, pnpm, otherBranches, mode: 'fresh',
    })
    writeReport(options.reportPath, renderReport(finalized.outcome))
    return finalized.outcome
  } catch (error) {
    const problems = rollback(rollbackContext)
    const outcome: SyncOutcome = {
      status: 'failed',
      current: baseline.release,
      target,
      branch,
      paths: [],
      reasons: problems.length === 0 ? [messageOf(error)] : [messageOf(error), ...problems],
      trees: [],
      otherBranches,
      rolledBack: problems.length === 0,
    }
    writeReport(options.reportPath, renderReport(outcome))
    return outcome
  }
}

function exitCodeFor(status: SyncStatus): number {
  return SYNC_EXIT_CODES[status]
}

function planExitCode(status: PlanOutcome['status']): number {
  if (status === 'sync') return 0
  if (status === 'up-to-date') return SYNC_EXIT_CODES['up-to-date']
  if (status === 'refuse') return SYNC_EXIT_CODES.refuse
  return 1
}

function usage(): string {
  return [
    '用法：tsx scripts/sync-community-upstream.ts plan [--tag dsh-vX] [--json] [--report <path>]',
    '      tsx scripts/sync-community-upstream.ts apply [--tag dsh-vX] [--dry-run] [--json] [--report <path>]',
    '',
    'plan 只读检测最新 dsh-v* 发布标签；apply 在 sync/upstream-<tag> 分支上准备合并候选。',
    '脚本不 push、不合并到默认分支、不打标签。',
  ].join('\n')
}

function main(argv: readonly string[]): number {
  let args: SyncArguments
  try {
    args = parseSyncArguments(argv)
  } catch (error) {
    console.error(`${messageOf(error)}\n${usage()}`)
    return 2
  }
  const root = resolve(import.meta.dirname, '..')
  if (args.command === 'plan') {
    try {
      const plan = planCommunitySync({ root, tag: args.tag, reportPath: args.reportPath })
      writeReport(args.reportPath, planReport(plan))
      if (args.json) console.log(JSON.stringify(plan))
      else console.log(plan.status === 'sync'
        ? `上游有更新的发布：${String(plan.tag)}（当前 ${plan.current}）`
        : plan.status === 'up-to-date'
          ? `已是最新发布：${String(plan.tag)}`
          : `拒绝同步：${String(plan.reason ?? plan.detail)}`)
      return planExitCode(plan.status)
    } catch (error) {
      const plan: PlanOutcome = { status: 'failed', current: 'unknown', detail: messageOf(error) }
      writeReport(args.reportPath, planReport(plan))
      if (args.json) console.log(JSON.stringify(plan))
      else console.error(`检测失败：${messageOf(error)}`)
      return 1
    }
  }
  const outcome = applyCommunitySync({ root, tag: args.tag, dryRun: args.dryRun, reportPath: args.reportPath })
  if (args.json) console.log(JSON.stringify(outcome))
  else if (outcome.status === 'prepared' || outcome.status === 'prepared-existing') {
    console.log(`同步分支已准备：${String(outcome.branch)}（${outcome.status}）`)
  } else {
    console.error(`${STATUS_LABELS[outcome.status]}：${outcome.reasons.join('；') || outcome.detail || ''}`)
  }
  return exitCodeFor(outcome.status)
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2))
