import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ReleaseError,
  debianVersion,
  findLatestPackagingRun,
  locateReleaseArtifact,
  main,
  parseControlFields,
  parseReleaseArguments,
  parseSha256Sums,
  prepareRelease,
  renderSha256Sums,
  validateDebianContents,
  validateDebianControl,
  validateDebianInfo,
  verifySuite,
} from './release-linux-desktop.ts'
import type { ReleaseCommandRunner, ReleaseFailure } from './release-linux-desktop.ts'
import { COMMUNITY_UPSTREAM } from './verify-community-upstream.ts'
import { removeFixtureSafely } from './test-fixture-cleanup.ts'

const VERSION = '0.2.3-alpha.2'
const COMMIT = 'a'.repeat(40)
const REPOSITORY = 'fixture/repo'
const CREATED_AT = '2026-11-27T00:00:00.000Z'
const DEB_NAME = `dsh-desktop-linux-${VERSION}-linux-amd64-unsigned.deb`
const CONTROL_ORDER = ['Package', 'Version', 'License', 'Vendor', 'Architecture', 'Maintainer', 'Depends', 'Section', 'Priority', 'Homepage', 'Description']
const DEFAULT_DEPENDS = 'libgtk-3-0 | libgtk-3-0t64, libnotify4 | libnotify4t64, libnss3, libxss1, libxtst6, xdg-utils, libatspi2.0-0 | libatspi2.0-0t64, libuuid1, libsecret-1-0, libasound2 | libasound2t64, libgbm1, libatomic1'
const REQUIRED_LIMITATIONS = [
  'The Debian payload is not signed at the dpkg level',
  'No in-app automatic updates',
  'Only `amd64` is packaged',
  'Office conversion uses the bundled WASM engine',
]
const containers: string[] = []

afterEach(() => {
  for (const container of containers.splice(0)) removeFixtureSafely(container)
})

interface Fixture {
  readonly container: string
  readonly root: string
  readonly run: string
  readonly artifacts: string
  readonly out: string
  readonly debBytes: Buffer
  control: Record<string, string>
  contents: string[]
  info: string
  command: ReleaseCommandRunner
}

interface FixtureOptions {
  readonly version?: string
  readonly run?: Record<string, unknown>
  readonly result?: Record<string, unknown>
  readonly debBytes?: Buffer
  readonly debName?: string
  readonly directoryMode?: boolean
}

function ok(stdout: string): { readonly status: number; readonly stdout: string; readonly stderr: string } {
  return { status: 0, stdout, stderr: '' }
}

function renderControl(control: Readonly<Record<string, string>>): string {
  return `${CONTROL_ORDER.filter(field => control[field] !== undefined).map(field => `${field}: ${control[field]}`).join('\n')}\n`
}

function renderContents(lines: readonly string[]): string {
  return `${lines.join('\n')}\n`
}

function fixtureCommand(fixture: Fixture): ReleaseCommandRunner {
  return (command, args) => {
    if (command === 'dpkg-deb') {
      const flag = args[0]
      if (flag === '--version') return ok('Debian dpkg-deb version 1.22.0.\n')
      if (flag === '--field') return ok(renderControl(fixture.control))
      if (flag === '--contents') return ok(renderContents(fixture.contents))
      if (flag === '--info') return ok(fixture.info)
      return { status: 1, stdout: '', stderr: `unsupported dpkg-deb flag ${String(flag)}` }
    }
    if (command === 'pnpm') return ok('10.0.0\n')
    if (command === 'gh') return ok('gh version 2.0.0\n')
    if (command === 'git') return ok(`${COMMIT}\n`)
    return { status: null, stdout: '', stderr: 'ENOENT' }
  }
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}

function createFixture(options: FixtureOptions = {}): Fixture {
  const container = mkdtempSync(join(tmpdir(), 'dsh-release-linux-'))
  containers.push(container)
  const root = join(container, 'repo')
  const run = join(root, 'apps/desktop/.desktop-build/packaging-runs/2026-11-27T11-38-19.820Z-fixture')
  const artifacts = join(root, 'apps/desktop/.desktop-build/targets/linux-x64/unsigned-artifacts')
  const out = join(container, 'release')
  const version = options.version ?? VERSION
  const debBytes = options.debBytes ?? Buffer.alloc(2048, 7)
  write(join(root, 'THIRD_PARTY_NOTICES.md'), '# Third-party notices\nfixture\n')
  write(join(run, 'run.json'), `${JSON.stringify({
    startedAt: '2026-11-27T11:38:19.823Z',
    pid: 1,
    target: 'linux-x64',
    unsigned: true,
    skipNotarization: false,
    directory: options.directoryMode ?? false,
    prepareOnly: false,
    version,
    productVersion: version,
    node: 'v26.13.1',
    commit: COMMIT,
    dirty: false,
    ...options.run,
  })}\n`)
  write(join(run, 'result.json'), `${JSON.stringify({
    completedAt: '2026-11-27T11:49:19.750Z',
    elapsedMs: 1,
    success: true,
    proxy: 'not-used',
    stages: [
      { stage: 'configuration', success: true },
      { stage: 'runtime:smoke', success: true },
      { stage: 'exec tsx scripts/smoke-packaged-runtime.ts --unsigned', code: 0, signal: null, timedOut: false, fatalObserved: false },
      { stage: 'linux-package', code: 0, signal: null, timedOut: false, fatalObserved: false },
    ],
    ...options.result,
  })}\n`)
  const debName = options.debName ?? `dsh-desktop-linux-${version}-linux-amd64-unsigned.deb`
  mkdirSync(artifacts, { recursive: true })
  writeFileSync(join(artifacts, debName), debBytes)
  const fixture: Fixture = {
    container,
    root,
    run,
    artifacts,
    out,
    debBytes,
    control: {
      Package: 'dsh-desktop-linux',
      Version: debianVersion(version),
      License: 'MIT',
      Vendor: 'fixture',
      Architecture: 'amd64',
      Maintainer: 'Fixture <fixture@example.test>',
      Depends: DEFAULT_DEPENDS,
      Section: 'devel',
      Priority: 'optional',
      Homepage: 'https://github.com/fixture/repo',
      Description: 'Fixture package\n  Fixture description.',
    },
    contents: [
      'drwxr-xr-x 0/0               0 2026-11-27 11:44 ./',
      'drwxr-xr-x 0/0               0 2026-11-27 11:44 ./usr/',
      'drwxr-xr-x 0/0               0 2026-11-27 11:44 ./usr/share/',
      'drwxr-xr-x 0/0               0 2026-11-27 11:44 ./usr/share/applications/',
      '-rw-r--r-- 0/0            1097 2026-11-14 12:50 ./usr/share/applications/dsh-linux-desktop.desktop',
      'drwxr-xr-x 0/0               0 2026-11-27 11:44 ./opt/',
      'drwxr-xr-x 0/0               0 2026-11-27 11:44 ./opt/DSH Linux Desktop/',
      '-rwxr-xr-x 0/0        12345678 2026-11-27 11:44 ./opt/DSH Linux Desktop/dsh-linux-desktop',
    ],
    info: [
      ' new Debian package, version 2.0.',
      ` size ${String(debBytes.length)} bytes: control archive=512 bytes.`,
      '     400 bytes,    12 lines      control',
      '     900 bytes,    20 lines      md5sums',
      '     100 bytes,    10 lines   *  postinst             #!/bin/bash',
      '      80 bytes,     8 lines   *  postrm               #!/bin/bash',
      '',
    ].join('\n'),
    command: () => ok(''),
  }
  fixture.command = fixtureCommand(fixture)
  return fixture
}

function prepare(fixture: Fixture, overrides: Partial<Parameters<typeof prepareRelease>[0]> = {}) {
  return prepareRelease({
    version: VERSION,
    out: fixture.out,
    root: fixture.root,
    run: fixture.run,
    artifacts: fixture.artifacts,
    commit: COMMIT,
    repository: REPOSITORY,
    createdAt: CREATED_AT,
    minBytes: 1024,
    maxBytes: 4096,
    environment: {},
    command: fixture.command,
    ...overrides,
  })
}

function verify(fixture: Fixture, overrides: Partial<Parameters<typeof verifySuite>[0]> = {}) {
  return verifySuite({
    version: VERSION,
    dir: fixture.out,
    root: fixture.root,
    commit: COMMIT,
    repository: REPOSITORY,
    minBytes: 1024,
    maxBytes: 4096,
    environment: {},
    command: fixture.command,
    ...overrides,
  })
}

async function failureOf(promise: Promise<unknown>): Promise<ReleaseError> {
  try {
    await promise
  } catch (error) {
    if (error instanceof ReleaseError) return error
    throw error
  }
  throw new Error('expected the release helper to reject')
}

async function expectFailure(promise: Promise<unknown>, failure: ReleaseFailure, pattern: RegExp): Promise<void> {
  const error = await failureOf(promise)
  expect(error.failure).toBe(failure)
  expect(error.code).toBe(`RELEASE_${failure}`)
  expect(error.message).toMatch(pattern)
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new TypeError('expected an object')
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) result[key] = item
  return result
}

function readJson(path: string): Record<string, unknown> {
  return record(JSON.parse(readFileSync(path, 'utf8')))
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

describe('release arguments', () => {
  it('accepts prepare defaults and explicit options', () => {
    expect(parseReleaseArguments(['prepare', '--version', VERSION, '--out', '/tmp/release'])).toEqual({
      kind: 'prepare',
      version: VERSION,
      out: '/tmp/release',
      minBytes: 100 * 1024 * 1024,
      maxBytes: 1024 * 1024 * 1024,
    })
    const explicit = parseReleaseArguments([
      'prepare', '--version', VERSION, '--out', '/tmp/release', '--run', '/tmp/run',
      '--artifacts', '/tmp/artifacts', '--commit', COMMIT, '--repository', REPOSITORY,
      '--created-at', CREATED_AT, '--highlights', '/tmp/highlights.md', '--min-bytes', '2048', '--max-bytes=4096',
    ])
    expect(explicit).toMatchObject({
      kind: 'prepare',
      run: '/tmp/run',
      artifacts: '/tmp/artifacts',
      commit: COMMIT,
      repository: REPOSITORY,
      createdAt: CREATED_AT,
      highlights: '/tmp/highlights.md',
      minBytes: 2048,
      maxBytes: 4096,
    })
    expect(parseReleaseArguments(['verify-suite', '--version', VERSION, '--dir', '/tmp/suite'])).toMatchObject({
      kind: 'verify-suite',
      dir: '/tmp/suite',
    })
  })

  const usageCases: readonly (readonly [readonly string[], string])[] = [
    [[], '未知子命令'],
    [['publish', '--version', VERSION], '未知子命令'],
    [['prepare', '--out', '/tmp/release'], '缺少必需选项 --version'],
    [['prepare', '--version', VERSION], '缺少必需选项 --out'],
    [['prepare', '--version', '1.2', '--out', '/tmp/release'], '不是 x.y.z'],
    [['prepare', '--version', VERSION, '--out', '/tmp/release', '--commit', 'ABC'], '40 位小写十六进制'],
    [['prepare', '--version', VERSION, '--out', '/tmp/release', '--repository', 'nope'], 'owner/name'],
    [['prepare', '--version', VERSION, '--out', '/tmp/release', '--created-at', 'yesterday'], 'ISO'],
    [['prepare', '--version', VERSION, '--out', '/tmp/release', '--min-bytes', '0'], '正整数'],
    [['prepare', '--version', VERSION, '--out', '/tmp/release', '--min-bytes', '4096', '--max-bytes', '2048'], '必须小于'],
    [['prepare', '--version', VERSION, '--out', '/tmp/release', '--out', '/tmp/other'], '重复'],
    [['prepare', '--version', VERSION, '--out', '/tmp/release', '--unknown', 'x'], '不支持选项'],
    [['prepare', '--version', VERSION, '--out', '--run'], '缺少值'],
    [['verify-suite', '--version', VERSION], '缺少必需选项 --dir'],
  ]
  it.each(usageCases)('rejects %j with a usage failure', async (argv, message) => {
    let caught: unknown
    try {
      parseReleaseArguments(argv)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ReleaseError)
    if (!(caught instanceof ReleaseError)) throw new Error('expected a ReleaseError')
    expect(caught.failure).toBe('USAGE')
    expect(caught.message).toContain(message)
    expect(caught.message).toContain('usage: release-linux-desktop.ts prepare')
  })

  it('reports usage failures from the command entry point with exit code 2', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await main(['unknown'])).toBe(2)
      expect(await main(['prepare'])).toBe(2)
    } finally {
      stderr.mockRestore()
    }
  })
})

describe('release formatting', () => {
  it('converts product versions to Debian upstream versions', () => {
    expect(debianVersion(VERSION)).toBe('0.2.3~alpha.2')
    expect(debianVersion('0.2.3-alpha.2.2')).toBe('0.2.3~alpha.2.2')
    expect(debianVersion('1.0.0')).toBe('1.0.0')
  })

  it('sorts SHA256SUMS by file name with the two-space separator', () => {
    const sum = renderSha256Sums([
      { sha256: 'b'.repeat(64), name: 'a.deb' },
      { sha256: 'a'.repeat(64), name: 'B.deb' },
    ])
    expect(sum).toBe(`${'a'.repeat(64)}  B.deb\n${'b'.repeat(64)}  a.deb\n`)
  })

  it('parses only strict sums lines', () => {
    expect(parseSha256Sums(`${'a'.repeat(64)}  file.deb\n`)).toEqual([{ sha256: 'a'.repeat(64), name: 'file.deb' }])
    expect(() => parseSha256Sums(`${'a'.repeat(64)} file.deb\n`)).toThrow('格式无效')
    expect(() => parseSha256Sums(`${'A'.repeat(64)}  file.deb\n`)).toThrow('格式无效')
    expect(() => parseSha256Sums(`${'a'.repeat(64)}  nested/file.deb\n`)).toThrow('格式无效')
    expect(() => parseSha256Sums('')).toThrow('为空')
  })

  it('folds control continuations and rejects malformed lines', () => {
    const fields = parseControlFields('Package: p\nDescription: first\n  second\n\nDepends: a | b\n')
    expect(fields.get('Package')).toBe('p')
    expect(fields.get('Description')).toBe('first\nsecond')
    expect(fields.get('Depends')).toBe('a | b')
    expect(() => parseControlFields('not a field\n')).toThrow('无法解析')
  })
})

describe('Debian metadata validation', () => {
  function control(overrides: Readonly<Record<string, string | undefined>>): Map<string, string> {
    const values: Record<string, string> = {
      Package: 'dsh-desktop-linux',
      Version: debianVersion(VERSION),
      License: 'MIT',
      Architecture: 'amd64',
      Maintainer: 'Fixture <fixture@example.test>',
      Depends: DEFAULT_DEPENDS,
      Section: 'devel',
      Priority: 'optional',
      Homepage: 'https://github.com/fixture/repo',
      Description: 'Fixture package',
    }
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined) values[key] = value
    }
    const retained = Object.entries(values).filter(([key]) => overrides[key] !== undefined || !(key in overrides))
    return new Map(retained)
  }

  it('accepts the community package contract', () => {
    expect(validateDebianControl(control({}), VERSION)).toEqual([])
  })

  const metadataCases: readonly (readonly [Readonly<Record<string, string | undefined>>, string])[] = [
    [{ Homepage: undefined }, 'Homepage'],
    [{ Architecture: 'i386' }, 'Architecture'],
    [{ License: 'GPL-3.0' }, 'License'],
    [{ Version: VERSION }, 'Version'],
    [{ Depends: DEFAULT_DEPENDS.replace('libgtk-3-0 | libgtk-3-0t64', 'libgtk-3-0') }, 'libgtk-3-0t64'],
    [{ Depends: DEFAULT_DEPENDS.replace('libasound2 | libasound2t64', 'libasound2') }, 'libasound2t64'],
    // The Debian acceptance container proved the app cannot start without the GBM backend.
    [{ Depends: DEFAULT_DEPENDS.replace(', libgbm1', '') }, 'libgbm1'],
    // The official Node 26.13.1 binary links libatomic; a minimal Debian image has no other reason to install it.
    [{ Depends: DEFAULT_DEPENDS.replace(', libatomic1', '') }, 'libatomic1'],
    [{ Maintainer: '' }, 'Maintainer'],
  ]
  it.each(metadataCases)('reports %j', (overrides, message) => {
    expect(validateDebianControl(control(overrides), VERSION).join('\n')).toContain(message)
  })

  it('accepts the packaged file list and rejects missing or package-owned paths', () => {
    const lines = [
      'drwxr-xr-x 0/0 0 2026-11-27 11:44 ./',
      '-rw-r--r-- 0/0 1097 2026-11-14 12:50 ./usr/share/applications/dsh-linux-desktop.desktop',
      'drwxr-xr-x 0/0 0 2026-11-27 11:44 ./opt/DSH Linux Desktop/',
      '-rwxr-xr-x 0/0 123 2026-11-27 11:44 ./opt/DSH Linux Desktop/dsh-linux-desktop',
    ]
    expect(validateDebianContents(lines.join('\n'))).toEqual([])
    expect(validateDebianContents(lines.filter(line => !line.includes('applications')).join('\n')).join('\n')).toContain('dsh-linux-desktop.desktop')
    const withBin = [...lines, 'lrwxrwxrwx 0/0 0 2026-11-27 11:44 ./usr/bin/dsh-linux-desktop -> /opt/DSH Linux Desktop/dsh-linux-desktop']
    expect(validateDebianContents(withBin.join('\n')).join('\n')).toContain('./usr/bin/dsh-linux-desktop')
    expect(validateDebianContents('').join('\n')).toContain('输出为空')
  })

  it('requires the control archive members', () => {
    const info = [
      ' new Debian package, version 2.0.',
      '     400 bytes,    12 lines      control',
      '     900 bytes,    20 lines      md5sums',
      '     100 bytes,    10 lines   *  postinst             #!/bin/bash',
      '      80 bytes,     8 lines   *  postrm               #!/bin/bash',
    ].join('\n')
    expect(validateDebianInfo(info)).toEqual([])
    expect(validateDebianInfo(info.replace('postinst', 'conffiles')).join('\n')).toContain('postinst')
    expect(validateDebianInfo('garbage').join('\n')).toContain('Debian 2.0')
  })
})

describe('release suite preparation', () => {
  it('writes a sorted sums file, ordered build record, actionable notes, and the notices copy', async () => {
    const fixture = createFixture()
    const prepared = await prepare(fixture)
    expect(prepared.artifact).toMatchObject({ name: DEB_NAME, bytes: fixture.debBytes.length, sha256: sha256(fixture.debBytes) })
    expect(prepared.out).toBe(resolve(fixture.out))
    expect(readdirSync(fixture.out).sort()).toEqual([DEB_NAME, 'SHA256SUMS', 'THIRD_PARTY_NOTICES.md', 'build-record.json', 'release-notes.md'].sort())
    expect(readFileSync(join(fixture.out, 'SHA256SUMS'), 'utf8')).toBe(`${sha256(fixture.debBytes)}  ${DEB_NAME}\n`)
    expect(readFileSync(join(fixture.out, DEB_NAME))).toEqual(fixture.debBytes)
    expect(readFileSync(join(fixture.out, 'THIRD_PARTY_NOTICES.md'), 'utf8')).toBe('# Third-party notices\nfixture\n')

    const buildRecord = readJson(join(fixture.out, 'build-record.json'))
    expect(Object.keys(buildRecord)).toEqual([
      'schemaVersion', 'repository', 'workflowRunUrl', 'ref', 'commit', 'version', 'upstreamTag',
      'node', 'pnpm', 'gh', 'dpkgDeb', 'deb', 'packagingRun', 'createdAt',
    ])
    expect(buildRecord).toMatchObject({
      schemaVersion: 1,
      repository: REPOSITORY,
      workflowRunUrl: null,
      ref: null,
      commit: COMMIT,
      version: VERSION,
      upstreamTag: COMMUNITY_UPSTREAM.release,
      node: 'v26.13.1',
      pnpm: '10.0.0',
      gh: 'gh version 2.0.0',
      dpkgDeb: 'Debian dpkg-deb version 1.22.0.',
      deb: { name: DEB_NAME, bytes: fixture.debBytes.length, sha256: sha256(fixture.debBytes) },
      packagingRun: { id: '2026-11-27T11-38-19.820Z-fixture', startedAt: '2026-11-27T11:38:19.823Z' },
      createdAt: CREATED_AT,
    })
    expect(readFileSync(join(fixture.out, 'build-record.json'), 'utf8').endsWith('}\n')).toBe(true)

    const notes = readFileSync(join(fixture.out, 'release-notes.md'), 'utf8')
    for (const required of [
      `# DSH Linux Desktop ${VERSION} (community build)`,
      COMMUNITY_UPSTREAM.release,
      COMMIT,
      DEB_NAME,
      'sha256sum -c SHA256SUMS',
      'gpg --verify SHA256SUMS.asc SHA256SUMS',
      'gpg --verify release-notes.md.asc',
      '_No additional highlights recorded._',
      ...REQUIRED_LIMITATIONS,
    ]) expect(notes).toContain(required)
  })

  it('embeds optional highlights', async () => {
    const fixture = createFixture()
    const highlights = join(fixture.container, 'highlights.md')
    write(highlights, '- Tray menus keep running tasks alive\n')
    await prepare(fixture, { highlights })
    expect(readFileSync(join(fixture.out, 'release-notes.md'), 'utf8')).toContain('- Tray menus keep running tasks alive')
    expect(readFileSync(join(fixture.out, 'release-notes.md'), 'utf8')).not.toContain('_No additional highlights recorded._')
  })

  it('is byte-identical across repeated runs with the same clock', async () => {
    const fixture = createFixture()
    await prepare(fixture)
    const first = ['SHA256SUMS', 'build-record.json', 'release-notes.md'].map(name => readFileSync(join(fixture.out, name)))
    await prepare(fixture)
    const second = ['SHA256SUMS', 'build-record.json', 'release-notes.md'].map(name => readFileSync(join(fixture.out, name)))
    expect(second).toEqual(first)
    await prepare(fixture, { createdAt: '2026-11-28T00:00:00.000Z' })
    const recreated = readFileSync(join(fixture.out, 'build-record.json'), 'utf8')
    expect(recreated).not.toBe(first[1]?.toString('utf8'))
    expect(recreated).toContain('"createdAt": "2026-11-28T00:00:00.000Z"')
  })

  it('refuses an output directory holding unrelated files', async () => {
    const fixture = createFixture()
    mkdirSync(fixture.out, { recursive: true })
    write(join(fixture.out, 'keep.txt'), 'user data\n')
    await expectFailure(prepare(fixture), 'SUITE', /未知条目 keep\.txt/)
  })

  it('rejects a failed packaging stage by name', async () => {
    const fixture = createFixture({ result: { stages: [
      { stage: 'configuration', success: true },
      { stage: 'runtime:smoke', success: true },
      { stage: 'exec tsx scripts/smoke-packaged-runtime.ts --unsigned', success: true, code: 0, signal: null },
      { stage: 'linux-package', success: false, code: 1, signal: null },
    ] } })
    await expectFailure(prepare(fixture), 'EVIDENCE', /linux-package \(success=false, code=1\)/)
  })

  const runCases: readonly (readonly [Record<string, unknown>, RegExp])[] = [
    [{ dirty: true }, /dirty 必须为 false/],
    [{ commit: 'b'.repeat(40) }, /commit 为 b{40}/],
    [{ target: 'mac-arm64' }, /target 必须为 linux-x64/],
    [{ version: '0.2.3-alpha.1' }, /version 为 0\.2\.3-alpha\.1/],
    [{ productVersion: '0.2.3-alpha.1' }, /productVersion 为 0\.2\.3-alpha\.1/],
    [{ node: '' }, /node 缺失/],
    [{ directory: true }, /directory 必须为 false/],
  ]
  it.each(runCases)('rejects run.json %j', async (run, pattern) => {
    await expectFailure(prepare(createFixture({ run })), 'EVIDENCE', pattern)
  })

  it('rejects evidence that omits the packaged runtime smoke', async () => {
    const fixture = createFixture({ result: { stages: [
      { stage: 'configuration', success: true },
      { stage: 'runtime:smoke', success: true },
      { stage: 'linux-package', success: true, code: 0, signal: null },
    ] } })
    await expectFailure(prepare(fixture), 'EVIDENCE', /smoke-packaged-runtime/)
  })

  it('rejects a result that is not successful', async () => {
    await expectFailure(prepare(createFixture({ result: { success: false } })), 'EVIDENCE', /success 必须为 true/)
  })

  it('rejects a stage that recorded no outcome', async () => {
    const fixture = createFixture({ result: { stages: [
      { stage: 'configuration' },
      { stage: 'runtime:smoke', success: true },
      { stage: 'exec tsx scripts/smoke-packaged-runtime.ts --unsigned', code: 0, signal: null },
      { stage: 'linux-package', code: 0, signal: null },
    ] } })
    await expectFailure(prepare(fixture), 'EVIDENCE', /configuration \(未记录 success 或 code\)/)
  })

  it('requires exactly one matching artifact within the size bounds', async () => {
    const missing = createFixture()
    rmSync(join(missing.artifacts, DEB_NAME))
    await expectFailure(prepare(missing), 'ARTIFACT', /必须恰好有一个/)

    const wrongVersion = createFixture()
    rmSync(join(wrongVersion.artifacts, DEB_NAME))
    write(join(wrongVersion.artifacts, 'dsh-desktop-linux-0.2.3-alpha.1-linux-amd64-unsigned.deb'), 'older')
    await expectFailure(prepare(wrongVersion), 'ARTIFACT', /必须恰好有一个/)

    const truncated = createFixture({ debBytes: Buffer.alloc(512, 1) })
    await expectFailure(prepare(truncated), 'ARTIFACT', /超出 1024–4096 字节范围/)

    const oversized = createFixture({ debBytes: Buffer.alloc(8192, 1) })
    await expectFailure(prepare(oversized), 'ARTIFACT', /超出 1024–4096 字节范围/)

    expect(locateReleaseArtifact(createFixture().artifacts, VERSION, 1024, 4096)).toMatchObject({ name: DEB_NAME, bytes: 2048 })
  })

  it('rejects metadata and contents that violate the package contract', async () => {
    const missingHomepage = createFixture()
    missingHomepage.control = Object.fromEntries(Object.entries(missingHomepage.control).filter(([key]) => key !== 'Homepage'))
    await expectFailure(prepare(missingHomepage), 'METADATA', /Homepage 必须是 GitHub https/)

    const wrongArchitecture = createFixture()
    wrongArchitecture.control.Architecture = 'i386'
    await expectFailure(prepare(wrongArchitecture), 'METADATA', /Architecture 必须为 amd64，实际 i386/)

    const missingT64 = createFixture()
    missingT64.control.Depends = DEFAULT_DEPENDS.replace('libatspi2.0-0 | libatspi2.0-0t64', 'libatspi2.0-0')
    await expectFailure(prepare(missingT64), 'METADATA', /libatspi2\.0-0t64/)

    const noDesktopEntry = createFixture()
    noDesktopEntry.contents.splice(4, 1)
    await expectFailure(prepare(noDesktopEntry), 'METADATA', /dsh-linux-desktop\.desktop/)

    const packageOwnedBin = createFixture()
    packageOwnedBin.contents.push('lrwxrwxrwx 0/0 0 2026-11-27 11:44 ./usr/bin/dsh-linux-desktop -> /opt/DSH Linux Desktop/dsh-linux-desktop')
    await expectFailure(prepare(packageOwnedBin), 'METADATA', /由 postinst 建立/)

    const missingPostinst = createFixture()
    missingPostinst.info = missingPostinst.info.replace('postinst', 'conffiles')
    await expectFailure(prepare(missingPostinst), 'METADATA', /控制归档缺少 postinst/)
  })

  it('surfaces a failing dpkg-deb invocation', async () => {
    const fixture = createFixture()
    const command: ReleaseCommandRunner = (executable, args) => executable === 'dpkg-deb' && args[0] === '--contents'
      ? { status: 2, stdout: '', stderr: 'corrupt archive' }
      : fixture.command(executable, args)
    await expectFailure(prepare(fixture, { command }), 'METADATA', /dpkg-deb --contents .* 退出 2：corrupt archive/)
  })

  it('picks the newest run that holds complete evidence', () => {
    const fixture = createFixture()
    const runs = dirname(fixture.run)
    const incomplete = join(runs, '2026-11-27T12-00-00.000Z-incomplete')
    mkdirSync(incomplete, { recursive: true })
    write(join(incomplete, 'run.json'), '{}\n')
    expect(findLatestPackagingRun(runs)).toBe(fixture.run)
    expect(() => findLatestPackagingRun(join(fixture.container, 'absent'))).toThrow('打包记录目录不存在')
  })
})

describe('release suite verification', () => {
  it('re-verifies a prepared suite', async () => {
    const fixture = createFixture()
    await prepare(fixture)
    expect(await verify(fixture)).toMatchObject({ name: DEB_NAME, sha256: sha256(fixture.debBytes) })
  })

  it('rejects a tampered payload', async () => {
    const fixture = createFixture()
    await prepare(fixture)
    writeFileSync(join(fixture.out, DEB_NAME), Buffer.alloc(2048, 9))
    await expectFailure(verify(fixture), 'SUITE', /SHA-256 与 SHA256SUMS 不一致/)
  })

  it('rejects extra or missing suite entries', async () => {
    const withExtra = createFixture()
    await prepare(withExtra)
    write(join(withExtra.out, 'SHA256SUMS.asc'), 'placeholder\n')
    await expectFailure(verify(withExtra), 'SUITE', /未知条目：SHA256SUMS\.asc/)

    const withMissing = createFixture()
    await prepare(withMissing)
    rmSync(join(withMissing.out, 'build-record.json'))
    await expectFailure(verify(withMissing), 'SUITE', /缺少条目：build-record\.json/)
  })

  it('rejects a rewritten sums file and rewritten build record', async () => {
    const rewrittenSums = createFixture()
    await prepare(rewrittenSums)
    write(join(rewrittenSums.out, 'SHA256SUMS'), `${'c'.repeat(64)}  ${DEB_NAME}\n`)
    await expectFailure(verify(rewrittenSums), 'SUITE', /SHA-256 与 SHA256SUMS 不一致/)

    const rewrittenRecord = createFixture()
    await prepare(rewrittenRecord)
    const path = join(rewrittenRecord.out, 'build-record.json')
    const buildRecord = record(JSON.parse(readFileSync(path, 'utf8')))
    const deb = record(buildRecord.deb)
    deb.sha256 = 'd'.repeat(64)
    buildRecord.deb = deb
    writeFileSync(path, `${JSON.stringify(buildRecord, null, 2)}\n`)
    await expectFailure(verify(rewrittenRecord), 'SUITE', /deb\.sha256 与现算哈希不一致/)
  })

  it('rejects a build record naming another commit, repository, or upstream release', async () => {
    for (const [field, value, pattern] of [
      ['commit', 'b'.repeat(40), /commit 为 b{40}/],
      ['repository', 'other/repo', /repository 为 other\/repo/],
      ['upstreamTag', 'dsh-v0.0.1', /upstreamTag 为 dsh-v0\.0\.1/],
      ['version', '0.2.3-alpha.1', /version 为 0\.2\.3-alpha\.1/],
    ] as const) {
      const fixture = createFixture()
      await prepare(fixture)
      const path = join(fixture.out, 'build-record.json')
      const buildRecord = record(JSON.parse(readFileSync(path, 'utf8')))
      buildRecord[field] = value
      writeFileSync(path, `${JSON.stringify(buildRecord, null, 2)}\n`)
      await expectFailure(verify(fixture), 'SUITE', pattern)
    }
  })

  it('rejects notes that dropped the verification commands and notices that drifted', async () => {
    const notes = createFixture()
    await prepare(notes)
    writeFileSync(join(notes.out, 'release-notes.md'), '# release\n')
    await expectFailure(verify(notes), 'SUITE', /release-notes\.md 缺少 sha256sum -c SHA256SUMS/)

    const notices = createFixture()
    await prepare(notices)
    writeFileSync(join(notices.out, 'THIRD_PARTY_NOTICES.md'), '# rewritten\n')
    await expectFailure(verify(notices), 'SUITE', /THIRD_PARTY_NOTICES\.md 与仓库当前版本不一致/)
  })

  it('rejects a suite verified against another expected commit', async () => {
    const fixture = createFixture()
    await prepare(fixture)
    await expectFailure(verify(fixture, { commit: 'b'.repeat(40) }), 'SUITE', /commit 为 a{40}，期望 b{40}/)
  })

  it('re-checks the Debian metadata inside the downloaded suite', async () => {
    const fixture = createFixture()
    await prepare(fixture)
    fixture.control.Architecture = 'i386'
    await expectFailure(verify(fixture), 'SUITE', /Architecture 必须为 amd64，实际 i386/)
  })
})
