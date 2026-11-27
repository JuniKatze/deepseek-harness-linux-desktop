import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SYNC_EXIT_CODES,
  applyCommunitySync,
  parseReleaseTags,
  parseSyncArguments,
  planCommunitySync,
  readBaseline,
  renderBaselineConstants,
  renderCommunityDoc,
  renderSpecBaseline,
  selectTargetRelease,
  verifyConstantsText,
  verifySpecText,
} from './sync-community-upstream.ts'
import type { ApplyOptions, PnpmRunner, SyncOutcome } from './sync-community-upstream.ts'
import { COMMUNITY_UPSTREAM } from './verify-community-upstream.ts'
import { removeFixtureSafely } from './test-fixture-cleanup.ts'

const repository = resolve(import.meta.dirname, '..')
const OLD_TAG = 'dsh-v0.1.0'
const NEW_TAG = 'dsh-v0.1.1'
const SYNC_BRANCH = `sync/upstream-${NEW_TAG}`
const TREE_SCOPES = Object.keys(COMMUNITY_UPSTREAM.trees)
const REAL_RELEASE_TAGS = [
  'dsh-v0.1.0-rc.7', 'dsh-v0.1.0-rc.8', 'dsh-v0.1.1-rc.1', 'dsh-v0.1.1-rc.2',
  'dsh-v0.1.2-alpha.1', 'dsh-v0.1.2-alpha.2', 'dsh-v0.1.2-alpha.3', 'dsh-v0.1.2-alpha.4', 'dsh-v0.1.2-alpha.5',
  'dsh-v0.1.2-rc.1', 'dsh-v0.1.3-alpha.1', 'dsh-v0.1.3-alpha.2',
  'dsh-v0.1.5-alpha.1', 'dsh-v0.1.5-alpha.2', 'dsh-v0.1.5-rc.1', 'dsh-v0.1.5-rc.2', 'dsh-v0.1.5-rc.3',
  'dsh-v0.1.6-alpha.1', 'dsh-v0.1.6-alpha.2', 'dsh-v0.1.7-alpha.1', 'dsh-v0.1.7-alpha.2', 'dsh-v0.1.7-rc.1', 'dsh-v0.1.7-rc.2',
  'dsh-v0.2.0-rc.1', 'dsh-v0.2.0-rc.2',
  'dsh-v0.2.1-alpha.1', 'dsh-v0.2.1-alpha.2', 'dsh-v0.2.1-alpha.3', 'dsh-v0.2.1-alpha.4', 'dsh-v0.2.1-alpha.5',
  'dsh-v0.2.1-rc.1', 'dsh-v0.2.1-rc.2', 'dsh-v0.2.1-rc.3', 'dsh-v0.2.1-rc.4', 'dsh-v0.2.1-rc.5',
  'dsh-v0.2.2-alpha.2', 'dsh-v0.2.2-alpha.3', 'dsh-v0.2.2-rc.1', 'dsh-v0.2.2-rc.2', 'dsh-v0.2.2-rc.3', 'dsh-v0.2.2-rc.4', 'dsh-v0.2.2-rc.5',
  'dsh-v0.2.3-alpha.1', 'dsh-v0.2.3-alpha.2',
]

interface Fixture {
  readonly container: string
  readonly root: string
  readonly upstream: string
  readonly env: NodeJS.ProcessEnv
  readonly head: string
  readonly newTag: string
}

interface FixtureOptions {
  /** `null` leaves the upstream at the pinned release, so detection reports no update. */
  readonly tag?: string | null
  readonly baselineRelease?: string
  readonly upstreamChanges?: Readonly<Record<string, string>>
  readonly forkChanges?: Readonly<Record<string, string>>
  readonly docMentions?: number
  readonly patchDrift?: boolean
  readonly communityCiPush?: boolean
  readonly missingDesktopFile?: boolean
}

interface Result {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
}

const containers: string[] = []

afterEach(() => {
  for (const container of containers.splice(0)) removeFixtureSafely(container)
})

function isolatedEnv(container: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')))
  env.GIT_CONFIG_NOSYSTEM = '1'
  env.GIT_CONFIG_GLOBAL = join(container, 'absent.gitconfig')
  env.LC_ALL = 'C'
  return env
}

function command(cwd: string, executable: string, args: string[], env: NodeJS.ProcessEnv): Result {
  const result = spawnSync(executable, args, { cwd, env, encoding: 'utf8', timeout: 60_000 })
  expect(result.error, `${executable} ${args.join(' ')}`).toBeUndefined()
  expect(result.signal).toBeNull()
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
  const result = command(cwd, 'git', args, env)
  expect(result.status, result.stderr).toBe(0)
  return result.stdout.trim()
}

function write(directory: string, path: string, content: string): void {
  mkdirSync(dirname(join(directory, path)), { recursive: true })
  writeFileSync(join(directory, path), content)
}

function configure(directory: string, env: NodeJS.ProcessEnv): void {
  for (const [key, value] of [
    ['user.name', 'Fixture'],
    ['user.email', 'fixture@example.test'],
    ['commit.gpgsign', 'false'],
    ['tag.gpgsign', 'false'],
    ['core.autocrlf', 'false'],
    ['core.quotePath', 'false'],
  ] as const) git(directory, ['config', key, value], env)
}

function baseFiles(): Record<string, string> {
  return {
    'packages/core/src/index.ts': 'export const value = 1\n',
    'vendor/framework/index.ts': 'export const vendor = 1\n',
    'apps/cli/src/index.ts': 'export const cli = 1\n',
    'apps/desktop-host/src/index.ts': 'export const host = 1\n',
    'apps/web/src/index.ts': 'export const web = 1\n',
    'apps/desktop/src/main.ts': 'export const main = 1\n',
    'README.md': '# fixture\n',
  }
}

function treesAt(directory: string, revision: string, env: NodeJS.ProcessEnv): Record<string, string> {
  const trees: Record<string, string> = {}
  for (const scope of TREE_SCOPES) trees[scope] = git(directory, ['rev-parse', `${revision}:${scope}`], env)
  return trees
}

function baselineSource(release: string, trees: Readonly<Record<string, string>>): string {
  return [
    '/** Fixture copy of the pinned baseline. */',
    '',
    'export const COMMUNITY_UPSTREAM = {',
    `  release: '${release}',`,
    '  trees: {',
    ...TREE_SCOPES.map(scope => `    ${scope.includes('/') ? `'${scope}'` : scope}: '${trees[scope]}',`),
    '  },',
    '} as const',
    '',
  ].join('\n')
}

function specSource(release: string, trees: Readonly<Record<string, string>>): string {
  const inline = TREE_SCOPES.map(scope => `${scope.includes('/') ? `'${scope}'` : scope}: '${trees[scope]}'`).join(', ')
  return [
    "import { expect, it } from 'vitest'",
    '',
    "it('pins the fixture release', () => {",
    '  expect(COMMUNITY_UPSTREAM).toEqual({',
    `      release: '${release}',`,
    `      trees: { ${inline} },`,
    '  })',
    '})',
    '',
  ].join('\n')
}

function docSource(tag: string, mentions: number): string {
  return ['# Fixture Linux Desktop', '', ...Array.from({ length: mentions }, () => `The upstream base is \`${tag}\`.`), ''].join('\n')
}

function communityCiSource(withPush: boolean): string {
  return [
    'name: Community CI',
    'on:',
    ...(withPush ? ['  push:', '    branches: [community/linux-desktop]'] : []),
    '  pull_request:',
    '    branches: [community/linux-desktop]',
    '  workflow_dispatch:',
    '',
    'env:',
    "  COMMUNITY_NODE_VERSION: '26.13.1'",
    '',
  ].join('\n')
}

const CI_WORKFLOW_SPEC = [
  "expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])",
  "expect(Object.keys(prWorkflow.on)).toEqual(['workflow_dispatch'])",
  "expect(Object.keys(windowsWorkflow.on)).toEqual(['workflow_dispatch'])",
  "expect(Object.keys(pythonWorkflow.on)).toEqual(['workflow_dispatch'])",
  "expect(pushReachable).toEqual(['python-runtime', 'serial-linux-selfhosted', 'serial-windows', 'windows'])",
].join('\n')

function fixture(options: FixtureOptions = {}): Fixture {
  const container = mkdtempSync(join(tmpdir(), 'dsh-upstream-sync-'))
  containers.push(container)
  const env = isolatedEnv(container)
  const oldTag = OLD_TAG
  const newTag = options.tag === undefined ? NEW_TAG : options.tag

  const upstream = join(container, 'upstream')
  mkdirSync(upstream)
  git(upstream, ['init', '--quiet', '--initial-branch=master', '--object-format=sha1'], env)
  configure(upstream, env)
  for (const [path, content] of Object.entries(baseFiles())) write(upstream, path, content)
  git(upstream, ['add', '--all'], env)
  git(upstream, ['commit', '--quiet', '--message', 'base'], env)
  git(upstream, ['tag', oldTag], env)

  const root = join(container, 'repository')
  git(container, ['clone', '--quiet', upstream, root], env)
  configure(root, env)
  git(root, ['switch', '--quiet', '--create', 'community/linux-desktop'], env)
  const oldTrees = treesAt(root, oldTag, env)
  const baselineRelease = options.baselineRelease ?? oldTag

  write(root, 'scripts/verify-community-upstream.ts', baselineSource(baselineRelease, oldTrees))
  write(root, 'scripts/verify-community-upstream.spec.ts', specSource(baselineRelease, oldTrees))
  write(root, 'COMMUNITY-LINUX.md', docSource(baselineRelease, options.docMentions ?? 4))
  write(root, '.github/workflows/community-ci.yml', communityCiSource(options.communityCiPush ?? true))
  for (const file of ['ci.yml', 'ci-windows.yml', 'ci-python.yml', 'ci-master.yml', 'release.yml', 'release-vendor.yml', 'sandbox.yml', 'e2e.yml', 'build-preview-cloudflare.yml']) {
    write(root, `.github/workflows/${file}`, 'name: Upstream\non:\n  workflow_dispatch:\n')
  }
  write(root, 'scripts/ci-workflow.spec.ts', `import { expect, it } from 'vitest'\n\nit('fixture triggers', () => {\n${CI_WORKFLOW_SPEC}\n})\n`)
  write(root, 'package.json', `${JSON.stringify({ name: 'fixture', private: true, scripts: { 'package:desktop:linux:x64': 'fixture' } }, null, 2)}\n`)
  write(root, 'scripts/primary-runtime/lock.json', `${JSON.stringify({ nodeVersion: '26.13.1', targets: { 'linux-x64': { nodeVersion: '26.13.1' } } }, null, 2)}\n`)
  write(root, 'pnpm-workspace.yaml', [
    'patchedDependencies:',
    options.patchDrift === true
      ? "  'pkg@2.0.0': patches/pkg@1.0.0.patch"
      : "  'pkg@1.0.0': patches/pkg@1.0.0.patch",
    '',
  ].join('\n'))
  write(root, 'patches/pkg@1.0.0.patch', 'diff --git a/index.js b/index.js\n')
  write(root, 'pnpm-lock.yaml', "lockfileVersion: '9.0'\n")
  write(root, '.gitignore', 'node_modules/\n')
  write(root, 'apps/desktop/package.json', `${JSON.stringify({ name: '@fixture/desktop', scripts: { 'package:linux:x64': 'fixture' } }, null, 2)}\n`)
  write(root, 'apps/desktop/src/desktop-distribution.mjs', 'export const distribution = true\n')
  if (options.missingDesktopFile !== true) write(root, 'apps/desktop/cli/dsh-linux', '#!/bin/sh\nexit 0\n')
  for (const [path, content] of Object.entries(options.forkChanges ?? {})) write(root, path, content)
  git(root, ['add', '--all'], env)
  git(root, ['commit', '--quiet', '--message', 'community fork'], env)
  const head = git(root, ['rev-parse', 'HEAD'], env)

  if (newTag !== null) {
    for (const [path, content] of Object.entries(options.upstreamChanges ?? { 'packages/core/src/index.ts': 'export const value = 2\n' })) {
      write(upstream, path, content)
    }
    git(upstream, ['add', '--all'], env)
    git(upstream, ['commit', '--quiet', '--message', 'release'], env)
    git(upstream, ['tag', newTag], env)
  }
  return { container, root, upstream, env, head, newTag: newTag ?? oldTag }
}

function isolateProcessGit(fixtureEnvironment: NodeJS.ProcessEnv): () => void {
  const keys = ['GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']
  const saved = keys.map(key => [key, process.env[key]] as const)
  for (const key of keys) {
    const value = fixtureEnvironment[key]
    if (value === undefined) Reflect.deleteProperty(process.env, key)
    else process.env[key] = value
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, key)
      else process.env[key] = value
    }
  }
}

const frozenOk: PnpmRunner = () => ({ status: 0, stdout: '', stderr: '' })

function apply(fixtureValue: Fixture, options: Partial<ApplyOptions> = {}): SyncOutcome {
  const restore = isolateProcessGit(fixtureValue.env)
  try {
    return applyCommunitySync({
      root: fixtureValue.root,
      upstream: fixtureValue.upstream,
      pnpm: options.pnpm ?? frozenOk,
      reportPath: options.reportPath ?? join(fixtureValue.container, 'report.md'),
      ...options,
    })
  } finally {
    restore()
  }
}

function head(dir: string, env: NodeJS.ProcessEnv): string {
  return git(dir, ['rev-parse', 'HEAD'], env)
}

function status(dir: string, env: NodeJS.ProcessEnv): string {
  return git(dir, ['status', '--porcelain'], env)
}

function branchExists(dir: string, branch: string, env: NodeJS.ProcessEnv): boolean {
  return command(dir, 'git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], env).status === 0
}

describe('上游发布标签选择', () => {
  it('从真实 44 个标签中选出 semver 最新者', () => {
    const tags = parseReleaseTags(REAL_RELEASE_TAGS)
    expect(tags).toHaveLength(44)
    expect(selectTargetRelease({ tags, current: 'dsh-v0.2.3-alpha.1' })).toEqual({
      kind: 'sync', tag: 'dsh-v0.2.3-alpha.2', version: '0.2.3-alpha.2',
    })
  })

  it.each([
    ['dsh-v1.0.0-alpha.2', 'dsh-v1.0.0-alpha.10', 'dsh-v1.0.0-alpha.10'],
    ['dsh-v1.0.0-alpha.3', 'dsh-v1.0.0-rc.1', 'dsh-v1.0.0-rc.1'],
    ['dsh-v0.2.3-rc.5', 'dsh-v0.2.3', 'dsh-v0.2.3'],
    ['dsh-v0.2.3', 'dsh-v0.2.4-alpha.1', 'dsh-v0.2.4-alpha.1'],
  ] as const)('按先验版本排序 %s < %s', (current, added, expected) => {
    const tags = parseReleaseTags([current, added])
    expect(selectTargetRelease({ tags, current })).toMatchObject({ kind: 'sync', tag: expected })
  })

  it('忽略非 dsh-v 前缀和非法 semver', () => {
    const tags = parseReleaseTags([
      'refs/tags/linux-desktop-v0.2.2-rc.1',
      'refs/tags/dsh-vendor-v1',
      'refs/tags/dsh-v0.2',
      'refs/tags/dsh-vx.y.z',
      'refs/tags/dsh-vv1.2.3',
      'refs/tags/dsh-v01.2.3',
    ])
    expect(tags).toEqual([])
    expect(selectTargetRelease({ tags, current: 'dsh-v0.1.0' })).toEqual({ kind: 'refuse', reason: 'no-tags', current: 'dsh-v0.1.0' })
  })

  it('拒绝降级、未知标签和与基线相同的强制标签', () => {
    const tags = parseReleaseTags(['dsh-v0.1.0', 'dsh-v0.1.1'])
    expect(selectTargetRelease({ tags, current: 'dsh-v0.1.1' })).toEqual({ kind: 'up-to-date', tag: 'dsh-v0.1.1' })
    expect(selectTargetRelease({ tags, current: 'dsh-v0.1.1', forcedTag: 'dsh-v0.1.0' })).toMatchObject({ kind: 'refuse', reason: 'downgrade' })
    expect(selectTargetRelease({ tags, current: 'dsh-v0.1.1', forcedTag: 'dsh-v9.9.9' })).toMatchObject({ kind: 'refuse', reason: 'unknown-tag' })
    expect(selectTargetRelease({ tags, current: 'dsh-v0.1.0', forcedTag: 'dsh-v0.1.1' })).toMatchObject({ kind: 'sync', tag: 'dsh-v0.1.1' })
  })

  it('接受空的手动标签为“自动选择”', () => {
    expect(parseSyncArguments(['plan', '--tag', ''])).toEqual({ command: 'plan', tag: undefined, json: false, dryRun: false, reportPath: undefined })
    expect(parseSyncArguments(['apply', '--tag', 'dsh-v1.0.0', '--dry-run', '--json', '--report', 'x.md'])).toEqual({
      command: 'apply', tag: 'dsh-v1.0.0', json: true, dryRun: true, reportPath: 'x.md',
    })
    expect(() => parseSyncArguments(['apply', '--tag'])).toThrow('缺少取值')
    expect(() => parseSyncArguments(['sync'])).toThrow('缺少子命令')
    expect(() => parseSyncArguments(['plan', '--forced'])).toThrow('无法识别的参数')
  })

  it('固定退出码与文档一致', () => {
    expect(SYNC_EXIT_CODES).toEqual({
      prepared: 0, 'prepared-existing': 0, 'dry-run': 0, 'up-to-date': 10, refuse: 11,
      'dirty-worktree': 13, conflict: 20, 'gate-failed': 21, 'manual-steps': 22, failed: 1,
    })
  })
})

describe('固定基线文本改写', () => {
  it('对当前仓库的两个固定基线文件逐字节幂等', () => {
    const baseline = readBaseline(repository)
    expect(baseline).toEqual(COMMUNITY_UPSTREAM)
    const constants = readFileSync(join(repository, 'scripts/verify-community-upstream.ts'), 'utf8')
    const spec = readFileSync(join(repository, 'scripts/verify-community-upstream.spec.ts'), 'utf8')
    expect(renderBaselineConstants(constants, baseline)).toBe(constants)
    expect(renderSpecBaseline(spec, baseline)).toBe(spec)
    expect(verifyConstantsText(constants, baseline)).toEqual([])
    expect(verifySpecText(spec, baseline)).toEqual([])
  })

  it('把新基线写入当前仓库的两个文件并通过自检', () => {
    const hash = 'f'.repeat(40)
    const next = {
      release: 'dsh-v9.9.9',
      trees: { packages: hash, vendor: hash, 'apps/cli': hash, 'apps/desktop-host': hash, 'apps/web': hash },
    }
    const constants = renderBaselineConstants(readFileSync(join(repository, 'scripts/verify-community-upstream.ts'), 'utf8'), next)
    const spec = renderSpecBaseline(readFileSync(join(repository, 'scripts/verify-community-upstream.spec.ts'), 'utf8'), next)
    expect(verifyConstantsText(constants, next)).toEqual([])
    expect(verifySpecText(spec, next)).toEqual([])
    expect(constants).toContain("  release: 'dsh-v9.9.9',")
    expect(constants).toContain(`    packages: '${'f'.repeat(40)}',`)
    expect(spec).toContain("      release: 'dsh-v9.9.9',")
    expect(spec).toContain(`'apps/desktop-host': '${'f'.repeat(40)}'`)
  })

  it('COMMUNITY-LINUX.md 恰好引用 4 次当前基线', () => {
    const doc = readFileSync(join(repository, 'COMMUNITY-LINUX.md'), 'utf8')
    const rendered = renderCommunityDoc(doc, COMMUNITY_UPSTREAM.release, 'dsh-v9.9.9')
    expect(rendered.replacements).toBe(4)
    expect(rendered.text.split('dsh-v9.9.9').length - 1).toBe(4)
    expect(rendered.text.split(COMMUNITY_UPSTREAM.release).length - 1).toBe(0)
    expect(renderCommunityDoc(rendered.text, COMMUNITY_UPSTREAM.release, 'dsh-v9.9.9')).toEqual({ text: rendered.text, replacements: 0 })
    expect(() => renderCommunityDoc(doc, COMMUNITY_UPSTREAM.release, COMMUNITY_UPSTREAM.release)).toThrow('已经包含目标标签')
  })
})

describe('上游同步计划与应用', () => {
  it('无更新时不产生任何分支或提交', () => {
    const f = fixture({ tag: null })
    const before = head(f.root, f.env)
    const reportPath = join(f.container, 'report.md')
    const outcome = apply(f, { reportPath })
    expect(outcome.status).toBe('up-to-date')
    expect(SYNC_EXIT_CODES[outcome.status]).toBe(10)
    expect(head(f.root, f.env)).toBe(before)
    expect(status(f.root, f.env)).toBe('')
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
    expect(readFileSync(reportPath, 'utf8')).toContain('Up to date')
  })

  it('更旧的标签被拒绝且不写仓库', () => {
    const f = fixture({ tag: null, baselineRelease: NEW_TAG })
    const before = head(f.root, f.env)
    const outcome = apply(f)
    expect(outcome.status).toBe('refuse')
    expect(SYNC_EXIT_CODES[outcome.status]).toBe(11)
    expect(outcome.reasons.join(' ')).toContain(OLD_TAG)
    expect(head(f.root, f.env)).toBe(before)
    expect(status(f.root, f.env)).toBe('')
  })

  it('未知的手动标签被拒绝', () => {
    const f = fixture()
    const outcome = apply(f, { tag: 'dsh-v9.9.9' })
    expect(outcome.status).toBe('refuse')
    expect(outcome.reasons.join(' ')).toContain('dsh-v9.9.9')
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
  })

  it('干净合并后更新基线、文档并保持五棵树与目标标签一致', () => {
    const f = fixture()
    const before = head(f.root, f.env)
    const reportPath = join(f.container, 'report.md')
    const outcome = apply(f, { reportPath })
    expect(outcome.status).toBe('prepared')
    expect(SYNC_EXIT_CODES[outcome.status]).toBe(0)
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(true)
    expect(status(f.root, f.env)).toBe('')
    expect(git(f.root, ['log', '--merges', '--format=%s', '-1'], f.env)).toContain(NEW_TAG)
    expect(git(f.root, ['log', '--format=%s', '-1'], f.env)).toBe(`chore(community): follow upstream ${NEW_TAG}`)
    expect(git(f.root, ['merge-base', '--is-ancestor', before, 'HEAD'], f.env)).toBe('')
    expect(readFileSync(join(f.root, 'scripts/verify-community-upstream.ts'), 'utf8')).toContain(`  release: '${NEW_TAG}',`)
    expect(readBaseline(f.root).trees).toEqual(treesAt(f.root, NEW_TAG, f.env))
    expect(readFileSync(join(f.root, 'scripts/verify-community-upstream.spec.ts'), 'utf8')).toContain(`      release: '${NEW_TAG}',`)
    const doc = readFileSync(join(f.root, 'COMMUNITY-LINUX.md'), 'utf8')
    expect(doc.split(NEW_TAG).length - 1).toBe(4)
    expect(doc.split(OLD_TAG).length - 1).toBe(0)
    expect(outcome.trees.map(change => change.scope)).toEqual(TREE_SCOPES)
    expect(readFileSync(reportPath, 'utf8')).toContain('### Upstream range')
  })

  it('冲突在写任何分支前暴露并列出路径', () => {
    const f = fixture({
      forkChanges: { 'apps/desktop/src/main.ts': 'export const main = 2\n' },
      upstreamChanges: { 'apps/desktop/src/main.ts': 'export const main = 3\n' },
    })
    const before = head(f.root, f.env)
    const reportPath = join(f.container, 'report.md')
    const outcome = apply(f, { reportPath })
    expect(outcome.status).toBe('conflict')
    expect(SYNC_EXIT_CODES[outcome.status]).toBe(20)
    expect(outcome.paths).toContain('apps/desktop/src/main.ts')
    expect(head(f.root, f.env)).toBe(before)
    expect(status(f.root, f.env)).toBe('')
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
    expect(readFileSync(reportPath, 'utf8')).toContain('git merge --no-ff --no-edit')
  })

  it('受保护树偏移在边界 gate 失败并回滚', () => {
    const f = fixture({ forkChanges: { 'packages/local.ts': 'export const local = true\n' } })
    const before = head(f.root, f.env)
    const outcome = apply(f)
    expect(outcome.status).toBe('gate-failed')
    expect(SYNC_EXIT_CODES[outcome.status]).toBe(21)
    expect(outcome.rolledBack).toBe(true)
    expect(head(f.root, f.env)).toBe(before)
    expect(status(f.root, f.env)).toBe('')
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
  })

  it('已存在的同步分支不被触碰', () => {
    const f = fixture()
    git(f.root, ['branch', SYNC_BRANCH], f.env)
    const before = head(f.root, f.env)
    const baseline = readFileSync(join(f.root, 'scripts/verify-community-upstream.ts'), 'utf8')
    const outcome = apply(f)
    expect(outcome.status).toBe('prepared-existing')
    expect(head(f.root, f.env)).toBe(before)
    expect(git(f.root, ['rev-parse', SYNC_BRANCH], f.env)).toBe(before)
    expect(readFileSync(join(f.root, 'scripts/verify-community-upstream.ts'), 'utf8')).toBe(baseline)
    expect(status(f.root, f.env)).toBe('')
  })

  it('人工解冲突的提交保留，后续只是追加基线提交', () => {
    const f = fixture()
    git(f.root, ['fetch', '--quiet', 'origin', `+refs/tags/${NEW_TAG}:refs/tags/${NEW_TAG}`], f.env)
    git(f.root, ['switch', '--quiet', '--create', SYNC_BRANCH], f.env)
    git(f.root, ['merge', '--quiet', '--no-ff', '--no-edit', NEW_TAG], f.env)
    const manual = head(f.root, f.env)
    const outcome = apply(f)
    expect(outcome.status).toBe('prepared')
    expect(git(f.root, ['merge-base', '--is-ancestor', manual, 'HEAD'], f.env)).toBe('')
    const subjects = git(f.root, ['log', '--format=%s', '-2'], f.env).split('\n')
    expect(subjects[0]).toBe(`chore(community): follow upstream ${NEW_TAG}`)
    expect(subjects[1]).toContain(`Merge tag '${NEW_TAG}'`)
    expect(status(f.root, f.env)).toBe('')
  })

  it('不干净的工作树直接拒绝', () => {
    const f = fixture()
    write(f.root, 'dirty.txt', 'untracked\n')
    const outcome = apply(f)
    expect(outcome.status).toBe('dirty-worktree')
    expect(SYNC_EXIT_CODES[outcome.status]).toBe(13)
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
  })

  it('文档版本号数量不符时停止并回滚', () => {
    const f = fixture({ docMentions: 3 })
    const before = head(f.root, f.env)
    const outcome = apply(f)
    expect(outcome.status).toBe('manual-steps')
    expect(SYNC_EXIT_CODES[outcome.status]).toBe(22)
    expect(outcome.reasons.join(' ')).toContain('期望 4 处')
    expect(head(f.root, f.env)).toBe(before)
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
    expect(status(f.root, f.env)).toBe('')
  })

  it('补丁版本漂移要求人工迁移', () => {
    const f = fixture({ patchDrift: true })
    const outcome = apply(f)
    expect(outcome.status).toBe('manual-steps')
    expect(outcome.reasons.join(' ')).toContain('patchedDependencies')
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
  })

  it('Community CI 触发器被改动时停止并回滚', () => {
    const f = fixture({ communityCiPush: false })
    const outcome = apply(f)
    expect(outcome.status).toBe('manual-steps')
    expect(outcome.reasons.join(' ')).toContain('Community CI 触发器')
    expect(outcome.reasons.join(' ')).toContain('push')
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
  })

  it('Linux Desktop 入口缺失时停止', () => {
    const f = fixture({ missingDesktopFile: true })
    const outcome = apply(f)
    expect(outcome.status).toBe('manual-steps')
    expect(outcome.reasons.join(' ')).toContain('apps/desktop/cli/dsh-linux')
  })

  it('仅在 pnpm-lock.yaml 变化时追加 lockfile 提交', () => {
    const f = fixture()
    const refreshing: PnpmRunner = (root, args) => {
      if (args.includes('--frozen-lockfile')) return { status: 1, stdout: '', stderr: 'ERR_PNPM_OUTDATED_LOCKFILE' }
      writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n# regenerated\n")
      return { status: 0, stdout: '', stderr: '' }
    }
    const outcome = apply(f, { pnpm: refreshing })
    expect(outcome.status).toBe('prepared')
    expect(git(f.root, ['log', '--format=%s', '-1'], f.env)).toBe(`chore(community): refresh lockfile for ${NEW_TAG}`)
    expect(git(f.root, ['log', '--format=%s', '-2'], f.env).split('\n')).toEqual([
      `chore(community): refresh lockfile for ${NEW_TAG}`,
      `chore(community): follow upstream ${NEW_TAG}`,
    ])
    expect(status(f.root, f.env)).toBe('')
  })

  it('lockfile 重生成越界时停止并回滚', () => {
    const f = fixture()
    const before = head(f.root, f.env)
    const outOfScope: PnpmRunner = (root, args) => {
      if (args.includes('--frozen-lockfile')) return { status: 1, stdout: '', stderr: 'ERR_PNPM_OUTDATED_LOCKFILE' }
      writeFileSync(join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n# regenerated\n")
      writeFileSync(join(root, 'package.json'), '{"name":"fixture","private":true,"scripts":{"package:desktop:linux:x64":"fixture"}}\n')
      return { status: 0, stdout: '', stderr: '' }
    }
    const outcome = apply(f, { pnpm: outOfScope })
    expect(outcome.status).toBe('manual-steps')
    expect(outcome.reasons.join(' ')).toContain('pnpm-lock.yaml 之外')
    expect(head(f.root, f.env)).toBe(before)
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
    expect(status(f.root, f.env)).toBe('')
  })

  it('dry-run 报告计划后撤销分支和提交', () => {
    const f = fixture()
    const before = head(f.root, f.env)
    const reportPath = join(f.container, 'report.md')
    const outcome = apply(f, { dryRun: true, reportPath })
    expect(outcome.status).toBe('dry-run')
    expect(head(f.root, f.env)).toBe(before)
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
    expect(status(f.root, f.env)).toBe('')
    expect(readFileSync(reportPath, 'utf8')).toContain('Dry run only')
  })
})

describe('只读检测命令', () => {
  it('报告更新、最新与拒绝三种结论', () => {
    const updated = fixture()
    expect(planCommunitySync({ root: updated.root, upstream: updated.upstream })).toEqual({
      status: 'sync', current: OLD_TAG, tag: NEW_TAG,
    })
    const current = fixture({ tag: null })
    expect(planCommunitySync({ root: current.root, upstream: current.upstream })).toEqual({
      status: 'up-to-date', current: OLD_TAG, tag: OLD_TAG,
    })
    const downgrade = fixture({ tag: null, baselineRelease: NEW_TAG })
    expect(planCommunitySync({ root: downgrade.root, upstream: downgrade.upstream })).toMatchObject({
      status: 'refuse', reason: 'downgrade', tag: OLD_TAG,
    })
    const unknown = fixture()
    expect(planCommunitySync({ root: unknown.root, upstream: unknown.upstream, tag: 'dsh-v9.9.9' })).toMatchObject({
      status: 'refuse', reason: 'unknown-tag', tag: 'dsh-v9.9.9',
    })
  })

  it('不改动仓库', () => {
    const f = fixture()
    const before = head(f.root, f.env)
    planCommunitySync({ root: f.root, upstream: f.upstream })
    expect(head(f.root, f.env)).toBe(before)
    expect(status(f.root, f.env)).toBe('')
    expect(branchExists(f.root, SYNC_BRANCH, f.env)).toBe(false)
  })
})
