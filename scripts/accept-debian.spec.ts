import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { acceptanceContentsProblems, acceptanceControlProblems, existingFileIdentity, FIXTURE_PROFILE_BUNDLES, sandboxShadowedPayload, seedFixtureProfile, collectProcessObservations, describeStaleProcesses, desktopEntryProblems, DEBIAN_ACCEPTANCE, extractPackage, fileProcessObservationReader, findStaleProcesses, hasHostNodePreload, hostFixtureArguments, lintianReport, parseLintianPolicy, parseRuntimeDescriptor, parseRuntimeFacts, runAcceptanceCommand, seedUserData, userDataProblems, verifyPackage, verifyPrimaryNode, versionOrderingProblems, waitForFixtureProcess, type AcceptanceCommandRunner, type FixtureProcessProbe, type ProcessObservationReader } from '../scripts/accept-debian.ts'

const POLICY = JSON.stringify({
  suppressedTags: [{ tag: 'dir-or-file-in-opt', reason: 'Electron resources live beside the executable.' }],
  allowedErrors: [{ tag: 'custom-library-search-path', reason: 'Electron resolves its own frameworks.' }],
})

const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-accept-debian-spec-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function control(fields: Readonly<Record<string, string>>): Map<string, string> {
  return new Map(Object.entries(fields))
}

const VALID_CONTROL = {
  Package: 'dsh-desktop-linux',
  Version: '0.2.3~alpha.2',
  Architecture: 'amd64',
  License: 'MIT',
  Maintainer: 'JuniKatze <j@example.com>',
  Section: 'devel',
  Priority: 'optional',
  Description: 'Unofficial DeepSeek Harness desktop application for Debian Linux',
  Homepage: 'https://github.com/JuniKatze/deepseek-harness-linux-desktop',
  Depends: 'libgtk-3-0 | libgtk-3-0t64, libnotify4 | libnotify4t64, libatspi2.0-0 | libatspi2.0-0t64, libasound2 | libasound2t64, libnss3, libgbm1, libatomic1',
}

function listing(paths: readonly string[]): string {
  return paths.map(path => `-rw-r--r-- 0/0 1 2026-11-27 00:00 ./${path.replace(/^\.\//u, '')}`).join('\n')
}

function completePayload(): string[] {
  return [
    'usr/share/doc/dsh-desktop-linux/copyright',
    'usr/share/doc/dsh-desktop-linux/THIRD_PARTY_NOTICES.md',
    'usr/share/doc/dsh-desktop-linux/changelog.gz',
    'usr/share/applications/dsh-linux-desktop.desktop',
    'opt/DSH Linux Desktop/dsh-linux-desktop',
    'opt/DSH Linux Desktop/resources/app.asar',
    'opt/DSH Linux Desktop/resources/tray.png',
    'opt/DSH Linux Desktop/resources/runtime/',
    'opt/DSH Linux Desktop/resources/runtime/versions.json',
    ...DEBIAN_ACCEPTANCE.iconSizes.map(size => `usr/share/icons/hicolor/${String(size)}x${String(size)}/apps/dsh-linux-desktop.png`),
  ]
}

const DESKTOP_ENTRY = [
  '[Desktop Entry]',
  'Name=DSH Linux Desktop',
  'Exec="/opt/DSH Linux Desktop/dsh-linux-desktop" %U',
  'Terminal=false',
  'Type=Application',
  'Icon=dsh-linux-desktop',
  'StartupWMClass=dsh-linux-desktop',
  'MimeType=x-scheme-handler/dsh-linux;',
].join('\n')

describe('Debian control acceptance', () => {
  it('accepts the published metadata', () => {
    expect(acceptanceControlProblems(control(VALID_CONTROL), '0.2.3-alpha.2')).toEqual([])
  })

  it('rejects a prerelease spelled with a hyphen', () => {
    const problems = acceptanceControlProblems(control({ ...VALID_CONTROL, Version: '0.2.3-alpha.2' }), '0.2.3-alpha.2')
    expect(problems.join('\n')).toContain("Version 不得包含 '-'")
    expect(problems.join('\n')).toContain('Version 必须为 0.2.3~alpha.2')
  })

  it('rejects a wrong architecture and a missing Debian 12 alternative', () => {
    const problems = acceptanceControlProblems(control({ ...VALID_CONTROL, Architecture: 'arm64', Depends: 'libgtk-3-0, libnotify4, libasound2' }))
    expect(problems).toContain('Architecture 必须为 amd64')
    expect(problems.join('\n')).toContain('Depends 缺少 libgtk-3-0 | libgtk-3-0t64 备选组')
  })

  it('rejects a missing primary-Node libatomic dependency', () => {
    const problems = acceptanceControlProblems(control({ ...VALID_CONTROL, Depends: VALID_CONTROL.Depends.replace(', libatomic1', '') }))
    expect(problems.join('\n')).toContain('Depends 缺少 libatomic1')
  })
})

describe('Primary Node acceptance', () => {
  function primaryRoot(): string {
    const root = temporaryDirectory()
    const executable = join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node')
    mkdirSync(dirname(executable), { recursive: true })
    writeFileSync(executable, '')
    return root
  }

  it('executes the bundled Node and accepts its real process.version', () => {
    const root = primaryRoot()
    const calls: { command: string; args: readonly string[] }[] = []
    const run: AcceptanceCommandRunner = (command, args) => {
      calls.push({ command, args })
      return { status: 0, stdout: 'v26.13.1\n', stderr: '' }
    }
    expect(() => { verifyPrimaryNode(run, root) }).not.toThrow()
    expect(calls).toEqual([{
      command: join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', process.platform === 'win32' ? 'node.exe' : 'node'),
      args: ['-p', 'process.version'],
    }])
  })

  it('rejects another version and a startup failure', () => {
    const root = primaryRoot()
    expect(() => { verifyPrimaryNode(() => ({ status: 0, stdout: 'v24.22.3\n', stderr: '' }), root) }).toThrow(/期望 v26\.13\.1/)
    expect(() => { verifyPrimaryNode(() => ({ status: 127, stdout: '', stderr: 'error while loading shared libraries: libatomic.so.1' }), root) }).toThrow(/libatomic\.so\.1/)
  })

  it.skipIf(process.platform === 'win32')('runs the real interpreter and reads process.version', () => {
    const root = temporaryDirectory()
    const executable = join(root, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
    mkdirSync(dirname(executable), { recursive: true })
    symlinkSync(process.execPath, executable)
    expect(() => { verifyPrimaryNode(runAcceptanceCommand, root, process.version.replace(/^v/u, '')) }).not.toThrow()
  })
})

describe('Debian payload acceptance', () => {
  it('accepts a complete payload', () => {
    expect(acceptanceContentsProblems(listing(completePayload()))).toEqual([])
  })

  it('rejects a payload without the Debian copyright file', () => {
    const paths = completePayload().filter(path => !path.endsWith('/copyright'))
    expect(acceptanceContentsProblems(listing(paths)).join('\n')).toContain('载荷缺少 ./usr/share/doc/dsh-desktop-linux/copyright')
  })

  it('rejects a missing icon size and a package-owned /usr/bin link', () => {
    const paths = [...completePayload().filter(path => !path.includes('512x512')), 'usr/bin/dsh-linux-desktop']
    const problems = acceptanceContentsProblems(listing(paths)).join('\n')
    expect(problems).toContain('载荷缺少 ./usr/share/icons/hicolor/512x512/apps/dsh-linux-desktop.png')
    expect(problems).toContain('安装包不得包含 ./usr/bin/dsh-linux-desktop')
  })
})

describe('Desktop entry acceptance', () => {
  it('accepts the published launcher contract', () => {
    expect(desktopEntryProblems(DESKTOP_ENTRY)).toEqual([])
  })

  it('rejects a wrong window class and a missing protocol handler', () => {
    const problems = desktopEntryProblems(DESKTOP_ENTRY.replace('StartupWMClass=dsh-linux-desktop', 'StartupWMClass=electron').replace('MimeType=x-scheme-handler/dsh-linux;', ''))
    expect(problems.join('\n')).toContain('desktop 项 StartupWMClass 应为 dsh-linux-desktop')
    expect(problems.join('\n')).toContain('MimeType=x-scheme-handler/dsh-linux')
  })
})

describe('Debian version ordering', () => {
  it('asks dpkg to compare every published pair', () => {
    const calls: string[][] = []
    const problems = versionOrderingProblems((command, args) => {
      calls.push([command, ...args])
      return { status: 0, stdout: '', stderr: '' }
    })
    expect(problems).toEqual([])
    expect(calls).toEqual([
      ['dpkg', '--compare-versions', '0.2.3~alpha.2', 'lt', '0.2.3'],
      ['dpkg', '--compare-versions', '0.2.3~alpha.2', 'lt', '0.2.3~alpha.10'],
      ['dpkg', '--compare-versions', '0.2.3~alpha.10', 'lt', '0.2.3~rc.1'],
      ['dpkg', '--compare-versions', '0.2.2~rc.3', 'lt', '0.2.3~alpha.1'],
    ])
  })

  it('fails the pair whose ordering dpkg rejects', () => {
    const problems = versionOrderingProblems((_command, args) => {
      const accepted = args[3] !== '0.2.3~alpha.10'
      return { status: accepted ? 0 : 1, stdout: '', stderr: '' }
    })
    expect(problems).toEqual(['dpkg --compare-versions 0.2.3~alpha.2 lt 0.2.3~alpha.10 失败（数字段按数值比较，而不是按字符串）'])
  })
})

describe('Runtime descriptor reading', () => {
  const descriptor = JSON.stringify({
    schemaVersion: 1,
    release: { schemaVersion: 1, version: '0.2.3-alpha.2', hostProtocolVersion: 5, nodeVersion: '24.22.3', pnpmVersion: '11.2.2' },
    platform: 'linux',
    arch: 'x64',
    sharedPackages: [{ name: '@deepseek-ai/cordis', version: '1.0.0', path: 'node_modules/@deepseek-ai/cordis' }],
    files: [{ path: 'node_modules/@deepseek-ai/cordis/index.js', bytes: 10, sha256: 'a'.repeat(64), executable: false }],
  })

  it('reports the release facts an older package declares', () => {
    expect(parseRuntimeFacts(descriptor)).toEqual({ version: '0.2.3-alpha.2', hostProtocolVersion: 5, nodeVersion: '24.22.3' })
  })

  it('keeps an older host protocol visible instead of rejecting it', () => {
    const older = JSON.stringify(JSON.parse(descriptor))
    expect(parseRuntimeFacts(older.replace('"hostProtocolVersion":5', '"hostProtocolVersion":2')).hostProtocolVersion).toBe(2)
  })

  it('builds the descriptor the packaged-runtime smoke consumes', () => {
    const facts = parseRuntimeFacts(descriptor)
    expect(parseRuntimeDescriptor(descriptor, facts)).toMatchObject({
      platform: 'linux',
      arch: 'x64',
      release: { version: '0.2.3-alpha.2', hostProtocolVersion: 5, pnpmVersion: '11.2.2' },
      sharedPackages: [{ name: '@deepseek-ai/cordis' }],
    })
  })

  it('rejects a descriptor for another platform', () => {
    expect(() => parseRuntimeDescriptor(descriptor.replace('"platform":"linux"', '"platform":"win32"'), parseRuntimeFacts(descriptor)))
      .toThrow('运行时描述符声明 win32/x64')
  })
})

describe('Stale process detection', () => {
  const prefix = DEBIAN_ACCEPTANCE.prefix
  const installed = { prefix, executableName: 'dsh-linux-desktop', exeIdentity: '2049:42' }

  interface Observation {
    readonly pid: number
    readonly exe: string
    readonly identity: string
    readonly open?: readonly string[]
    readonly mapped?: readonly string[]
    readonly command?: string
  }

  function reader(observations: readonly Observation[]): ProcessObservationReader {
    const byPid = new Map(observations.map(observation => [observation.pid, observation]))
    return {
      listProcesses: () => [...byPid.keys()],
      readExe: pid => byPid.get(pid)?.exe ?? '',
      readIdentity: pid => byPid.get(pid)?.identity ?? '',
      readOpenPaths: pid => byPid.get(pid)?.open ?? [],
      readMappedPaths: pid => byPid.get(pid)?.mapped ?? [],
      readCommandLine: pid => byPid.get(pid)?.command ?? '',
    }
  }

  it('reports a process whose executable was replaced', () => {
    const observation = collectProcessObservations(reader([
      { pid: 1234, exe: `${prefix}/dsh-linux-desktop (deleted)`, identity: '2049:41', mapped: [`${prefix}/dsh-linux-desktop (deleted)`, '/usr/lib/libc.so.6'] },
    ]))
    const stale = findStaleProcesses(observation, installed)
    expect(stale).toEqual([{ pid: 1234, exe: `${prefix}/dsh-linux-desktop (deleted)`, deletedPaths: [`${prefix}/dsh-linux-desktop`] }])
  })

  it('reports a process that still holds the deleted app.asar', () => {
    const stale = findStaleProcesses(collectProcessObservations(reader([
      { pid: 99, exe: `${prefix}/dsh-linux-desktop`, identity: '2049:42', open: [`${prefix}/resources/app.asar (deleted)`] },
    ])), installed)
    expect(stale).toEqual([{ pid: 99, exe: `${prefix}/dsh-linux-desktop`, deletedPaths: [`${prefix}/resources/app.asar`] }])
  })

  it('reports a process whose replaced executable is already unreadable but whose command line names the install', () => {
    const stale = findStaleProcesses(collectProcessObservations(reader([
      { pid: 7, exe: '', identity: '', command: `${prefix}/dsh-linux-desktop --expose-internals ${prefix}/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js` },
    ])), installed)
    expect(stale).toEqual([{ pid: 7, exe: '', deletedPaths: [] }])
  })

  it('ignores a healthy process whose command line names the install', () => {
    const stale = findStaleProcesses(collectProcessObservations(reader([
      { pid: 8, exe: `${prefix}/dsh-linux-desktop`, identity: '2049:42', command: `${prefix}/dsh-linux-desktop` },
    ])), installed)
    expect(stale).toEqual([])
  })

  it('ignores the healthy install, unrelated processes, and a same-named binary elsewhere', () => {
    const stale = findStaleProcesses(collectProcessObservations(reader([
      { pid: 1, exe: `${prefix}/dsh-linux-desktop`, identity: '2049:42', mapped: [`${prefix}/dsh-linux-desktop`] },
      { pid: 2, exe: '/usr/bin/node', identity: '1:1' },
      { pid: 3, exe: '/tmp/other/dsh-linux-desktop', identity: '1:2' },
    ])), installed)
    expect(stale).toEqual([])
  })

  it('requires a full quit in the report and never proposes ending a process', () => {
    const report = describeStaleProcesses(
      [{ pid: 1234, exe: `${prefix}/dsh-linux-desktop (deleted)`, deletedPaths: [`${prefix}/dsh-linux-desktop`] }],
      { version: '0.2.3-alpha.2', hostProtocolVersion: 5 },
      { version: '0.2.2-rc.3', hostProtocolVersion: 2 },
    )
    expect(report).toContain('完全退出 DSH Linux Desktop')
    expect(report).toContain('PID 1234')
    expect(report).toContain('Host 协议 5')
    expect(report).toContain('Host 协议 2')
    expect(report).toContain('不会结束任何用户进程')
    expect(report).not.toMatch(/pkill|killall|kill -9/u)
  })
})

describe('Host fixture startup', () => {
  const prefix = DEBIAN_ACCEPTANCE.prefix
  const executable = join(prefix, DEBIAN_ACCEPTANCE.executableName)
  const archiveDsh = join(prefix, 'resources', 'app.asar', 'dsh')
  const preload = join(prefix, 'resources', 'app.asar', 'lib', 'host-node-preload.mjs')
  const profile = '/root/.dsh/profiles/linux-desktop'
  const entry = join(archiveDsh, 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'index.js')

  const primaryRuntime = join(prefix, 'resources', 'runtime', 'primary-runtime')

  it('imports the Host preload the payload ships', () => {
    const argv = hostFixtureArguments({ executable, archiveDsh, primaryRuntime, profile, preload })
    expect(argv).toEqual([executable, '--expose-internals', '--import', new URL(`file://${preload}`).href, entry, archiveDsh, profile, primaryRuntime])
  })

  it('starts a payload that ships no preload from the same entry point', () => {
    const argv = hostFixtureArguments({ executable, archiveDsh, primaryRuntime, profile })
    expect(argv).toEqual([executable, '--expose-internals', entry, archiveDsh, profile, primaryRuntime])
    expect(argv).not.toContain('--import')
  })

  it('asks the payload itself whether it resolves the preload path', () => {
    const calls: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }[] = []
    const answering = (status: number): AcceptanceCommandRunner => (command, args, options) => {
      calls.push({ command, args, env: options?.env })
      return { status, stdout: '', stderr: '' }
    }
    expect(hasHostNodePreload(answering(0), prefix, preload)).toBe(true)
    expect(calls[0]?.command).toBe(executable)
    expect(calls[0]?.env).toMatchObject({ ELECTRON_RUN_AS_NODE: '1' })
    expect(calls[0]?.args.join(' ')).toContain(`existsSync(${JSON.stringify(preload)})`)
    expect(hasHostNodePreload(answering(1), prefix, preload)).toBe(false)
  })
})

describe('Host fixture readiness', () => {
  const executable = join(DEBIAN_ACCEPTANCE.prefix, DEBIAN_ACCEPTANCE.executableName)
  const quiet = { exitDescription: '', stderr: '' }
  const refuse: AcceptanceCommandRunner = () => {
    throw new Error('the injected probe must answer instead of running a command')
  }
  const running: FixtureProcessProbe = { exists: () => true, executable: () => executable, state: () => 'Sl' }
  const settle = { settleMs: 0 }

  it('returns only once the payload executable is the running image', async () => {
    let reads = 0
    const probe: FixtureProcessProbe = { ...running, executable: () => (++reads >= 2 ? executable : '') }
    await expect(waitForFixtureProcess(42, refuse, () => quiet, { ...settle, probe })).resolves.toBeUndefined()
    expect(reads).toBeGreaterThanOrEqual(2)
  })

  it('fails when the fixture exits before it runs', async () => {
    await expect(waitForFixtureProcess(42, refuse, () => ({ exitDescription: '退出 1（signal null）', stderr: 'ERR_MODULE_NOT_FOUND' }), { ...settle, probe: running }))
      .rejects.toThrow(/在准备阶段退出 1（signal null）[\s\S]*ERR_MODULE_NOT_FOUND/u)
  })

  it('fails when the fixture process disappears', async () => {
    await expect(waitForFixtureProcess(42, refuse, () => quiet, { ...settle, probe: { ...running, exists: () => false } }))
      .rejects.toThrow(/fixture 进程在准备阶段退出/u)
  })

  it('fails when the fixture becomes a zombie', async () => {
    await expect(waitForFixtureProcess(42, refuse, () => quiet, { ...settle, probe: { ...running, state: () => 'Z' } }))
      .rejects.toThrow(/僵尸进程/u)
  })

  it('fails when no payload executable starts within the deadline', async () => {
    await expect(waitForFixtureProcess(42, refuse, () => quiet, { ...settle, deadlineMs: 1, probe: { ...running, executable: () => '' } }))
      .rejects.toThrow(/没有进入运行状态/u)
  })

  it('waits for the Host to report ready before returning', async () => {
    let ready = false
    const waiting = waitForFixtureProcess(42, refuse, () => quiet, { ...settle, probe: running, isReady: () => ready })
    await new Promise(done => setTimeout(done, 300))
    ready = true
    await expect(waiting).resolves.toBeUndefined()
  })

  it('fails when a running Host never reports ready', async () => {
    await expect(waitForFixtureProcess(42, refuse, () => quiet, { ...settle, deadlineMs: 1, probe: running, isReady: () => false }))
      .rejects.toThrow(/没有报告 ready/u)
  })
})

describe('Fixture profile', () => {
  it('writes the manifest, patch layer, and workspace the packaged Host requires', () => {
    const directory = temporaryDirectory()
    const profile = join(directory, 'profiles', 'linux-desktop')
    seedFixtureProfile(profile)
    expect(JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))).toMatchObject({
      private: true,
      dsh: { profile: { bundles: FIXTURE_PROFILE_BUNDLES } },
    })
    expect(readFileSync(join(profile, 'cordis.patch.yml'), 'utf8')).toBe('[]\n')
    expect(readFileSync(join(profile, 'pnpm-workspace.yaml'), 'utf8')).toContain('nodeLinker: hoisted')
  })
})

describe('User data retention', () => {
  it('seeds three user-owned files and reports their loss or rewrite', () => {
    const home = temporaryDirectory()
    const seeded = seedUserData(home)
    expect(userDataProblems(seeded)).toEqual([])
    writeFileSync(seeded[0]!.path, '{"changed":true}\n')
    rmSync(seeded[1]!.path)
    const problems = userDataProblems(seeded).join('\n')
    expect(problems).toContain(`用户数据被改写：${seeded[0]!.path}`)
    expect(problems).toContain(`用户数据被删除：${seeded[1]!.path}`)
  })
})

describe('Lintian policy', () => {
  it('parses the shipped allowlist', () => {
    const policy = parseLintianPolicy(POLICY)
    expect(policy.suppressedTags.map(entry => entry.tag)).toEqual(['dir-or-file-in-opt'])
    expect(policy.allowedErrors.map(entry => entry.tag)).toEqual(['custom-library-search-path'])
  })

  it('fails only on errors that the allowlist does not explain', () => {
    const policy = parseLintianPolicy(POLICY)
    const allowed = lintianReport('E: dsh-desktop-linux: custom-library-search-path opt/DSH Linux Desktop/x\nW: dsh-desktop-linux: some-warning', policy)
    expect(allowed.problems).toEqual([])
    expect(allowed.lines).toEqual(['allowed-error: custom-library-search-path（Electron resolves its own frameworks.）', 'warning: some-warning'])
    const rejected = lintianReport('E: dsh-desktop-linux: executable-not-elf-or-script opt/x', policy)
    expect(rejected.problems).toEqual(['lintian 错误未在允许清单内：executable-not-elf-or-script opt/x'])
  })

  it('rejects an allowlist entry without a reason', () => {
    expect(() => parseLintianPolicy('{"suppressedTags":[{"tag":"x","reason":" "}],"allowedErrors":[]}')).toThrow('每一项都需要 tag 与非空 reason')
  })
})

describe('Verification failure reporting', () => {
  function runnerFrom(results: Readonly<Record<string, { status: number; stdout?: string; stderr?: string }>>): AcceptanceCommandRunner {
    return (command, args) => {
      const key = `${command} ${args[0] ?? ''}`
      const result = results[key]
      if (result === undefined) return { status: 0, stdout: '', stderr: '' }
      return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
    }
  }

  it('rejects a hyphenated prerelease before extracting the payload', async () => {
    const directory = temporaryDirectory()
    const deb = join(directory, 'package.deb')
    writeFileSync(deb, 'fixture')
    const runner = runnerFrom({
      'dpkg-deb --field': { status: 0, stdout: Object.entries({ ...VALID_CONTROL, Version: '0.2.3-alpha.2' }).map(([key, value]) => `${key}: ${value}`).join('\n') },
    })
    expect(() => {
      verifyPackage({ deb, lintian: false, run: runner })
    }).toThrow("Version 不得包含 '-'")
  })

  it('refuses to extract a package that is not a .deb', async () => {
    expect(() => {
      extractPackage('/artifacts/package.tar', temporaryDirectory())
    }).toThrow('--deb 必须是存在的 .deb 文件')
  })

  it('reports the dpkg failure that rejected an extraction', async () => {
    const directory = temporaryDirectory()
    const deb = join(directory, 'package.deb')
    writeFileSync(deb, 'fixture')
    const runner: AcceptanceCommandRunner = () => ({ status: 2, stdout: '', stderr: 'unable to read archive' })
    expect(() => {
      extractPackage(deb, join(directory, 'out'), runner)
    }).toThrow('dpkg-deb --extract')
  })
})

describe('Sandbox visibility guard', () => {
  it('rejects payloads the Linux sandbox would mask with its tmpfs /tmp', () => {
    expect(sandboxShadowedPayload('/tmp/dsh-payload')).toBe(true)
    expect(sandboxShadowedPayload('/tmp')).toBe(true)
    expect(sandboxShadowedPayload('/var/tmp/dsh-payload')).toBe(false)
    expect(sandboxShadowedPayload('/opt/DSH Linux Desktop')).toBe(false)
  })
})

describe('Inode identity reading', () => {
  it('reports an existing path and an empty identity for a deleted or missing one', () => {
    const directory = temporaryDirectory()
    const file = join(directory, 'executable')
    writeFileSync(file, 'fixture')
    expect(existingFileIdentity(file)).toMatch(/^\d+:\d+$/u)
    expect(existingFileIdentity(join(directory, 'missing'))).toBe('')
  })
})

describe('Process table reader', () => {
  it('reads the real process table without failing on unreadable entries', () => {
    const observations = collectProcessObservations(fileProcessObservationReader())
    expect(observations.length).toBeGreaterThan(0)
    expect(observations.some(observation => observation.pid === process.pid)).toBe(true)
  })
})

describe('Shipped lintian policy file', () => {
  it('documents every suppressed tag and allowed error', () => {
    const policy = parseLintianPolicy(readFileSync(join(import.meta.dirname, 'accept-debian.lintian.json'), 'utf8'))
    expect(policy.suppressedTags.length).toBeGreaterThan(0)
    expect(policy.allowedErrors.length).toBeGreaterThan(0)
  })
})
