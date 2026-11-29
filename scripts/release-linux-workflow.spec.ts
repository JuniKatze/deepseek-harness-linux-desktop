import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { isRecord, workflowFile } from './test-workflow-file.ts'
import { removeFixtureSafely } from './test-fixture-cleanup.ts'

const root = resolve(import.meta.dirname, '..')
const workflowPath = '.github/workflows/release-linux-desktop.yml'
const VERSION = '0.2.3-alpha.2'
const TAG = `linux-desktop-v${VERSION}`
const FINGERPRINT = 'F'.repeat(40)
const containers: string[] = []
const releaseWorkflow = workflowFile(root, workflowPath)

afterEach(() => {
  for (const container of containers.splice(0)) removeFixtureSafely(container)
})

interface Step {
  readonly index: number
  readonly name: string
  readonly uses: string | null
  readonly run: string | null
  readonly with: Record<string, unknown>
  readonly env: Record<string, unknown>
}

function stepsOf(jobDefinition: Record<string, unknown>): Step[] {
  if (typeof jobDefinition.uses === 'string') return []
  if (!Array.isArray(jobDefinition.steps)) throw new TypeError(`${workflowPath} jobs must define steps`)
  return jobDefinition.steps.map((value, index) => {
    if (!isRecord(value)) throw new TypeError(`${workflowPath} steps must be objects`)
    return {
      index,
      name: typeof value.name === 'string' ? value.name : '',
      uses: typeof value.uses === 'string' ? value.uses : null,
      run: typeof value.run === 'string' ? value.run : null,
      with: isRecord(value.with) ? value.with : {},
      env: isRecord(value.env) ? value.env : {},
    }
  })
}

function runCommands(jobDefinition: Record<string, unknown>): string[] {
  return stepsOf(jobDefinition).flatMap(step => step.run === null ? [] : [step.run])
}

function namedStep(jobDefinition: Record<string, unknown>, name: string): Step {
  const step = stepsOf(jobDefinition).find(candidate => candidate.name === name)
  if (step === undefined) throw new TypeError(`${workflowPath} must define the publish step ${name}`)
  return step
}

function expressions(script: string): string[] {
  return [...script.matchAll(/\$\{\{\s*([^}]+?)\s*\}\}/gu)].flatMap(match => match[1] === undefined ? [] : [match[1]])
}

function render(script: string, values: Readonly<Record<string, string>>): string {
  return script.replace(/\$\{\{\s*([^}]+?)\s*\}\}/gu, (_match, key: string) => {
    const value = values[key.trim()]
    if (value === undefined) throw new Error(`no fixture value for ${key}`)
    return value
  })
}

function createGuardBin(container: string, options: { readonly releaseExists: boolean; readonly gpg: string }): string {
  const bin = join(container, options.releaseExists ? 'bin-release-exists' : 'bin-release-missing')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'gh'), `#!/bin/sh\nif [ "$1" = release ] && [ "$2" = view ]; then exit ${options.releaseExists ? '0' : '1'}; fi\nexit 0\n`, { mode: 0o755 })
  writeFileSync(join(bin, 'git'), '#!/bin/sh\nif [ -n "${FIXTURE_TAG_EXISTS:-}" ]; then echo "abc refs/tags/fixture"; fi\nexit 0\n', { mode: 0o755 })
  writeFileSync(join(bin, 'gpg'), `#!/bin/sh\n${options.gpg}\n`, { mode: 0o755 })
  return bin
}

interface StepRun {
  readonly status: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

function runStep(
  script: string,
  options: { readonly cwd: string; readonly bin: string; readonly env?: Readonly<Record<string, string>> },
): StepRun {
  const result = spawnSync('bash', ['--noprofile', '--norc', '-euo', 'pipefail', '-c', script], {
    cwd: options.cwd,
    encoding: 'utf8',
    env: {
      PATH: `${options.bin}:/usr/bin:/bin`,
      HOME: options.cwd,
      LC_ALL: 'C',
      ...options.env,
    },
    timeout: 30_000,
  })
  expect(result.error).toBeUndefined()
  return { status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }
}

describe('release workflow contract', () => {
  it('is manual dispatch only with the documented inputs', () => {
    const workflow = releaseWorkflow.load()
    if (!isRecord(workflow.on)) throw new TypeError('the workflow must define on')
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
    const dispatch: unknown = workflow.on.workflow_dispatch
    if (!isRecord(dispatch) || !isRecord(dispatch.inputs)) throw new TypeError('the workflow must define dispatch inputs')
    expect(Object.keys(dispatch.inputs).sort()).toEqual([
      'confirm', 'highlights', 'old_deb_sha256', 'old_deb_url', 'publish', 'version',
    ])
    expect(dispatch.inputs.version).toMatchObject({ type: 'string', required: true })
    expect(dispatch.inputs.publish).toMatchObject({ type: 'boolean', required: true, default: false })
    expect(dispatch.inputs.confirm).toMatchObject({ type: 'string', default: '' })
    expect(dispatch.inputs.highlights).toMatchObject({ type: 'string', default: '' })
    expect(dispatch.inputs.old_deb_url).toMatchObject({ type: 'string', default: '', required: false })
    expect(dispatch.inputs.old_deb_sha256).toMatchObject({ type: 'string', default: '', required: false })
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(workflow.concurrency).toEqual({ group: 'release-linux-desktop', 'cancel-in-progress': false })
    expect(workflow.env).toMatchObject({ COMMUNITY_NODE_VERSION: '26.13.1' })
    expect(Object.keys(workflow.jobs as Record<string, unknown>).sort()).toEqual(['build', 'debian-acceptance', 'publish', 'verify'])
  })

  it('keeps the tag trigger disabled until the Environment exists', () => {
    const text = releaseWorkflow.text()
    expect(text).toContain('# A tag trigger is deliberately absent.')
    expect(text).not.toMatch(/^\s+push:/mu)
    expect(text).not.toContain('pull_request')
    expect(text).not.toContain('pull_request_target')
  })

  it('reduces write permission to the publish job and isolates the signing Environment', () => {
    expect(releaseWorkflow.job('build').permissions).toBeUndefined()
    expect(releaseWorkflow.job('verify').permissions).toBeUndefined()
    const publish = releaseWorkflow.job('publish')
    expect(publish.permissions).toEqual({ contents: 'write' })
    expect(publish.environment).toBe('desktop-release')
    expect(publish.if).toBe('inputs.publish')
    expect(publish['runs-on']).toBe('ubuntu-24.04')
    expect(publish['timeout-minutes']).toBe(60)
    expect(releaseWorkflow.job('build').outputs).toEqual({
      version: '${{ steps.meta.outputs.version }}',
      tag: '${{ steps.meta.outputs.tag }}',
      prerelease: '${{ steps.meta.outputs.prerelease }}',
    })
    expect(releaseWorkflow.job('verify').needs).toBe('build')
    expect(publish.needs).toEqual(['build', 'verify', 'debian-acceptance'])
  })

  it('runs the reusable Debian 12/13 matrix on the release artifact before publishing', () => {
    const matrix = releaseWorkflow.job('debian-acceptance')
    expect(matrix.uses).toBe('./.github/workflows/accept-debian.yml')
    expect(matrix.needs).toBe('build')
    expect(matrix.with).toEqual({
      version: '${{ needs.build.outputs.version }}',
      'deb-artifact-name': 'linux-desktop-release-${{ needs.build.outputs.version }}',
      'old-deb-url': '${{ inputs.old_deb_url }}',
      'old-deb-sha256': '${{ inputs.old_deb_sha256 }}',
    })
    expect(matrix['runs-on']).toBeUndefined()
    expect(matrix.steps).toBeUndefined()
    const uploads = stepsOf(releaseWorkflow.job('build'))
      .filter(step => step.uses === 'actions/upload-artifact@v7.0.1')
      .map(step => step.with.name)
    expect(uploads).toContain('linux-desktop-release-${{ steps.meta.outputs.version }}')
    expect(releaseWorkflow.job('publish').needs).toEqual(['build', 'verify', 'debian-acceptance'])
  })

  it('builds with the pinned toolchain and the existing community gates', () => {
    const build = releaseWorkflow.job('build')
    const steps = stepsOf(build)
    expect(steps[0]?.run).toContain('refs/heads/community/linux-desktop')
    expect(steps.find(step => step.uses === 'actions/checkout@v7.0.1')?.with).toMatchObject({ 'persist-credentials': false })
    expect(steps.find(step => step.uses === 'actions/setup-node@v7.0.0')?.with).toMatchObject({
      'node-version': '${{ env.COMMUNITY_NODE_VERSION }}',
      cache: 'pnpm',
    })
    expect(steps.find(step => step.uses === 'pnpm/action-setup@v5.0.0')?.with).toEqual({
      dest: '${{ runner.temp }}/setup-pnpm-${{ github.run_id }}-${{ github.run_attempt }}',
    })
    const commands = runCommands(build)
    expect(commands).toContain('pnpm install --frozen-lockfile')
    expect(commands).toContain('node scripts/verify-community-upstream.ts')
    expect(commands).toContain('pnpm run verify-third-party-notices')
    expect(commands.join('\n')).toContain('pnpm run package:desktop:linux:x64 --build-version "$RELEASE_VERSION"')
    expect(commands.join('\n')).toContain('pnpm exec tsx scripts/release-linux-desktop.ts prepare')
    expect(commands.join('\n')).toContain('--out "$RUNNER_TEMP/release"')
    expect(steps.find(step => step.name === 'Collect release assets')?.env).toEqual({
      RELEASE_VERSION: '${{ inputs.version }}',
      RELEASE_HIGHLIGHTS: '${{ inputs.highlights }}',
    })
    expect(releaseWorkflow.job('build')['timeout-minutes']).toBe(120)
  })

  it('installs bubblewrap for the packaged PTC smoke', () => {
    const install = namedStep(releaseWorkflow.job('build'), 'Install packaged-smoke libraries')
    expect(install.run).toMatch(/apt-get install[\s\S]*\bbubblewrap\b/u)
  })

  it('re-verifies the downloaded artifact in a separate job', () => {
    const verify = releaseWorkflow.job('verify')
    const steps = stepsOf(verify)
    expect(steps.find(step => step.uses === 'actions/download-artifact@v8.0.1')?.with).toEqual({
      name: 'linux-desktop-release-${{ needs.build.outputs.version }}',
      path: '${{ runner.temp }}/release',
    })
    expect(runCommands(verify)).toContain('pnpm install --frozen-lockfile --ignore-scripts')
    expect(runCommands(verify).join('\n')).toContain('verify-suite --version "$RELEASE_VERSION" --dir "$RUNNER_TEMP/release"')
    expect(JSON.stringify(verify)).not.toContain('secrets.')
  })

  it('runs no repository code and no third-party action in the signing job', () => {
    const publish = releaseWorkflow.job('publish')
    const steps = stepsOf(publish)
    expect(steps.map(step => step.uses).filter(uses => uses !== null)).toEqual(['actions/download-artifact@v8.0.1'])
    for (const step of steps) {
      if (step.run === null) continue
      expect(step.run).not.toMatch(/(?:^|\s)pnpm(?:\s|$)/mu)
      expect(step.run).not.toMatch(/(?:^|\s)node(?:\s|$)/mu)
      expect(step.run).not.toContain('scripts/')
      expect(step.run).not.toContain('git push')
      expect(step.run).not.toContain('git tag')
      expect(step.run).not.toContain('--force')
      expect(step.run).not.toContain('--clobber')
    }
    expect(JSON.stringify(publish)).not.toContain('actions/checkout')
    expect(JSON.stringify(publish)).not.toContain('pnpm/action-setup')
    expect(JSON.stringify(publish)).not.toContain('setup-node')
  })

  it('orders confirmation, overwrite refusal, signing, draft upload, and the irreversible publish', () => {
    const publish = releaseWorkflow.job('publish')
    const names = stepsOf(publish).map(step => step.name)
    expect(names).toEqual([
      'Require the confirmation string',
      'Download the release suite',
      'Refuse to overwrite an existing tag or release',
      'Verify checksums independently',
      'Import the signing key',
      'Add the signing fingerprint to the notes',
      'Sign checksums and notes',
      'Create the draft release',
      'Upload assets',
      'Publish the draft',
      'Verify published assets',
      'Remove the key material',
    ])
    const confirm = namedStep(publish, 'Require the confirmation string')
    expect(confirm.run).toBe('test "$CONFIRM" = "publish $RELEASE_VERSION"')
    expect(confirm.env).toEqual({ CONFIRM: '${{ inputs.confirm }}', RELEASE_VERSION: '${{ needs.build.outputs.version }}' })
    const edit = namedStep(publish, 'Publish the draft')
    expect(edit.run).toContain('gh release edit "$RELEASE_TAG" --draft=false --latest=false')
    const mutating = stepsOf(publish).filter(step => step.run !== null && /gh release (?:create|upload|edit)/u.test(step.run))
    expect(mutating.at(-1)?.index).toBe(edit.index)
  })

  it('creates a draft at the workflow commit and never overwrites published assets', () => {
    const publish = releaseWorkflow.job('publish')
    const create = namedStep(publish, 'Create the draft release').run ?? ''
    expect(create).toContain('gh release create "$RELEASE_TAG"')
    expect(create).toContain('--draft')
    expect(create).toContain('--target "$GITHUB_SHA"')
    expect(create).toContain('--verify-tag=false')
    expect(create).toContain('--notes-file release-notes.md')
    const guard = namedStep(publish, 'Refuse to overwrite an existing tag or release').run ?? ''
    expect(guard).toContain('gh release view')
    expect(guard).toContain('git ls-remote --tags')
    expect(guard.indexOf('gh release view')).toBeLessThan(guard.indexOf('git ls-remote'))
    const upload = namedStep(publish, 'Upload assets').run ?? ''
    expect(upload).toContain('gh release upload "$RELEASE_TAG"')
    expect(upload).toContain('SHA256SUMS.asc')
    expect(upload).toContain('release-notes.md.asc')
    expect(upload).toContain('dsh-linux-desktop-signing-key.asc')
    expect(upload).toContain('build-record.json')
    expect(upload).not.toContain('--clobber')
    expect(runCommands(publish).join('\n')).not.toContain('gh release delete')
  })

  it('names exactly the documentation-listed secrets and keeps them in the publish job', () => {
    const publishSecrets = new Set([...JSON.stringify(releaseWorkflow.job('publish')).matchAll(/secrets\.([A-Z_]+)/gu)].flatMap(match => match[1] === undefined ? [] : [match[1]]))
    expect(publishSecrets).toEqual(new Set(['GITHUB_TOKEN', 'DESKTOP_GPG_PRIVATE_KEY', 'DESKTOP_GPG_FINGERPRINT', 'DESKTOP_GPG_PASSPHRASE']))
    expect(JSON.stringify(releaseWorkflow.job('build'))).not.toContain('secrets.')
    expect(JSON.stringify(releaseWorkflow.job('verify'))).not.toContain('secrets.')
    const importKey = namedStep(releaseWorkflow.job('publish'), 'Import the signing key').run ?? ''
    expect(importKey).toContain('no signature was produced')
    expect(importKey).toContain('install -d -m 700 "$GNUPGHOME"')
    expect(importKey).toContain('GPG_FINGERPRINT')
    const sign = namedStep(releaseWorkflow.job('publish'), 'Sign checksums and notes').run ?? ''
    expect(sign).toContain('--detach-sign --output SHA256SUMS.asc SHA256SUMS')
    expect(sign).toContain('--clearsign --output release-notes.md.asc release-notes.md')
    expect(sign).toContain('no signature was produced')
    const cleanup = namedStep(releaseWorkflow.job('publish'), 'Remove the key material')
    expect(cleanup.env).toEqual({})
    expect(stepsOf(releaseWorkflow.job('publish')).find(step => step.name === 'Remove the key material')?.index)
      .toBeGreaterThan(namedStep(releaseWorkflow.job('publish'), 'Verify published assets').index)
    expect(releaseWorkflow.text()).toContain('if: always()')
  })

  it('uses only GitHub-owned actions and the repository action pins', () => {
    const workflow = releaseWorkflow.load()
    const uses = Object.values(workflow.jobs as Record<string, unknown>).flatMap((definition) => {
      if (!isRecord(definition)) throw new TypeError('jobs must be objects')
      return stepsOf(definition).flatMap(step => step.uses === null ? [] : [step.uses])
    })
    for (const action of uses) expect(action === 'pnpm/action-setup@v5.0.0' || action.startsWith('actions/')).toBe(true)
    expect(uses.filter(action => action.startsWith('pnpm/'))).toEqual(['pnpm/action-setup@v5.0.0', 'pnpm/action-setup@v5.0.0'])
    expect(uses.filter(action => action.startsWith('actions/checkout'))).toEqual(['actions/checkout@v7.0.1', 'actions/checkout@v7.0.1'])
    expect(uses.filter(action => action.startsWith('actions/setup-node'))).toEqual(['actions/setup-node@v7.0.0', 'actions/setup-node@v7.0.0'])
    expect(uses.filter(action => action.startsWith('actions/upload-artifact'))).toEqual(['actions/upload-artifact@v7.0.1', 'actions/upload-artifact@v7.0.1'])
    expect(uses.filter(action => action.startsWith('actions/download-artifact'))).toEqual(['actions/download-artifact@v8.0.1', 'actions/download-artifact@v8.0.1'])
  })
})

describe.skipIf(process.platform === 'win32')('publish job guards (POSIX shell)', () => {
  function publishStep(name: string): string {
    const step = namedStep(releaseWorkflow.job('publish'), name)
    if (step.run === null) throw new TypeError(`${name} must be a run step`)
    return step.run
  }

  function container(): string {
    const directory = mkdtempSync(join(tmpdir(), 'dsh-release-guard-'))
    containers.push(directory)
    return directory
  }

  it('accepts the exact confirmation and rejects every other string', () => {
    const guard = publishStep('Require the confirmation string')
    const base = container()
    const bin = createGuardBin(base, { releaseExists: false, gpg: 'exit 0' })
    const run = (confirm: string) => runStep(guard, { cwd: base, bin, env: { CONFIRM: confirm, RELEASE_VERSION: VERSION } })
    expect(run(`publish ${VERSION}`).status).toBe(0)
    expect(run('').status).not.toBe(0)
    expect(run(`publish ${VERSION} `).status).not.toBe(0)
    expect(run(`Publish ${VERSION}`).status).not.toBe(0)
    expect(run('publish 0.2.3-alpha.1').status).not.toBe(0)
  })

  it('refuses an existing release before touching the tag or key material', () => {
    const base = container()
    const script = publishStep('Refuse to overwrite an existing tag or release')
    const guardEnv = { RELEASE_TAG: TAG, REPOSITORY: 'fixture/repo' }
    const existing = createGuardBin(base, { releaseExists: true, gpg: 'exit 0' })
    const releaseRun = runStep(script, { cwd: base, bin: existing, env: guardEnv })
    expect(releaseRun.signal).toBeNull()
    expect(releaseRun.status).toBe(1)
    expect(releaseRun.stdout).toContain(`${TAG} already exists`)
    expect(releaseRun.stdout).toContain('refusing to overwrite it')

    const missing = createGuardBin(base, { releaseExists: false, gpg: 'exit 0' })
    const missingRun = runStep(script, { cwd: base, bin: missing, env: guardEnv })
    expect(missingRun.signal).toBeNull()
    expect(missingRun.status).toBe(0)

    const tagRun = runStep(script, { cwd: base, bin: missing, env: { ...guardEnv, FIXTURE_TAG_EXISTS: '1' } })
    expect(tagRun.signal).toBeNull()
    expect(tagRun.status).toBe(1)
    expect(tagRun.stdout).toContain(`${TAG} already exists; refusing to reuse or move it`)
  })

  it('fails without producing any signature when the key secrets are missing', () => {
    const base = container()
    const release = join(base, 'release')
    mkdirSync(release, { recursive: true })
    const bin = createGuardBin(base, { releaseExists: false, gpg: 'exit 0' })
    const script = render(publishStep('Import the signing key'), {})
    const result = runStep(script, {
      cwd: release,
      bin,
      env: { RUNNER_TEMP: base, GITHUB_OUTPUT: join(base, 'output'), GPG_PRIVATE_KEY: '', GPG_FINGERPRINT: '' },
    })
    expect(result.signal).toBeNull()
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('DESKTOP_GPG_PRIVATE_KEY and DESKTOP_GPG_FINGERPRINT')
    expect(result.stdout).toContain('no signature was produced')
    expect(readdirSync(release)).toEqual([])
    expect(readdirSync(base).filter(entry => entry.endsWith('.asc'))).toEqual([])

    const onlyKey = runStep(script, {
      cwd: release,
      bin,
      env: { RUNNER_TEMP: base, GITHUB_OUTPUT: join(base, 'output'), GPG_PRIVATE_KEY: 'armored', GPG_FINGERPRINT: '' },
    })
    expect(onlyKey.status).toBe(1)

    const onlyFingerprint = runStep(script, {
      cwd: release,
      bin,
      env: { RUNNER_TEMP: base, GITHUB_OUTPUT: join(base, 'output'), GPG_PRIVATE_KEY: '', GPG_FINGERPRINT: FINGERPRINT },
    })
    expect(onlyFingerprint.status).toBe(1)
  })

  it('fails without a signature when signing itself fails', () => {
    const base = container()
    const release = join(base, 'release')
    mkdirSync(release, { recursive: true })
    const bin = createGuardBin(base, { releaseExists: false, gpg: 'echo "signing failed" >&2; exit 2' })
    const script = publishStep('Sign checksums and notes')
    const result = runStep(script, {
      cwd: release,
      bin,
      env: { RUNNER_TEMP: base, GPG_PASSPHRASE: 'fixture-passphrase', KEY_FINGERPRINT: FINGERPRINT },
    })
    expect(result.signal).toBeNull()
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('signing failed')
    expect(readdirSync(release)).toEqual([])
  })

  it('fails before invoking gpg when the passphrase secret is empty', () => {
    const base = container()
    const release = join(base, 'release')
    mkdirSync(release, { recursive: true })
    const bin = createGuardBin(base, { releaseExists: false, gpg: 'echo "gpg must not run" >&2; exit 9' })
    const script = publishStep('Sign checksums and notes')
    const result = runStep(script, {
      cwd: release,
      bin,
      env: { RUNNER_TEMP: base, GPG_PASSPHRASE: '', KEY_FINGERPRINT: FINGERPRINT },
    })
    expect(result.signal).toBeNull()
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('DESKTOP_GPG_PASSPHRASE')
    expect(result.stderr).not.toContain('gpg must not run')
    expect(readdirSync(release)).toEqual([])
  })
})

describe('publish job expressions', () => {
  it('only references dispatch inputs, upstream job outputs, and the listed secrets', () => {
    const publish = releaseWorkflow.job('publish')
    const referenced = new Set(stepsOf(publish).flatMap(step => [
      ...(step.run === null ? [] : expressions(step.run)),
      ...expressions(JSON.stringify(step.env)),
    ]))
    const allowed = [
      /^inputs\.(?:version|confirm|highlights)$/u,
      /^needs\.build\.outputs\.(?:version|tag|prerelease)$/u,
      /^steps\.key\.outputs\.fingerprint$/u,
      /^secrets\.(?:GITHUB_TOKEN|DESKTOP_GPG_PRIVATE_KEY|DESKTOP_GPG_FINGERPRINT|DESKTOP_GPG_PASSPHRASE)$/u,
      /^github\.repository$/u,
    ]
    for (const expression of referenced) {
      expect(allowed.some(pattern => pattern.test(expression))).toBe(true)
    }
    expect([...referenced].sort()).toEqual([
      'github.repository',
      'inputs.confirm',
      'needs.build.outputs.prerelease',
      'needs.build.outputs.tag',
      'needs.build.outputs.version',
      'secrets.DESKTOP_GPG_FINGERPRINT',
      'secrets.DESKTOP_GPG_PASSPHRASE',
      'secrets.DESKTOP_GPG_PRIVATE_KEY',
      'secrets.GITHUB_TOKEN',
      'steps.key.outputs.fingerprint',
    ])
  })
})
