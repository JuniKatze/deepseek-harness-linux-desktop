import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isRecord, stepsOf, workflowFile } from './test-workflow-file.ts'

const root = resolve(import.meta.dirname, '..')
const workflowPath = '.github/workflows/accept-debian.yml'
const acceptanceWorkflow = workflowFile(root, workflowPath)

const aptPackages = (run: string): string[] => run
  .split('\n')
  .filter(line => !line.trim().startsWith('#'))
  .join(' ')
  .replaceAll('\\', ' ')
  .split(/\s+/)
  .filter(token => /^[a-z][a-z0-9.+-]*$/.test(token))
  .filter(token => !['sudo', 'apt-get', 'install', 'update'].includes(token))

const acceptanceStepRun = (workflow: ReturnType<typeof workflowFile>, job: string, name: string): string => {
  const jobs = workflow.load().jobs
  if (!isRecord(jobs) || !isRecord(jobs[job])) throw new TypeError(`accept-debian must define the ${job} job`)
  const step = stepsOf(jobs[job]).find(candidate =>
    typeof candidate.name === 'string' && candidate.name.includes(name))
  if (typeof step?.run !== 'string') throw new TypeError(`${job} must define a ${name} step with a run script`)
  return step.run
}

describe('Debian acceptance workflow', () => {
  it('is manual and reusable, and never runs automatically', () => {
    const workflow = acceptanceWorkflow.load()
    const triggers = workflow.on
    if (!isRecord(triggers)) throw new TypeError('accept-debian must define its triggers')
    expect(Object.keys(triggers).sort()).toEqual(['workflow_call', 'workflow_dispatch'])
    expect(triggers.push).toBeUndefined()
    expect(triggers.pull_request).toBeUndefined()
  })

  it('accepts the release artifact through the reusable entry', () => {
    const triggers = acceptanceWorkflow.load().on
    if (!isRecord(triggers) || !isRecord(triggers.workflow_call) || !isRecord(triggers.workflow_call.inputs)) {
      throw new TypeError('accept-debian must define workflow_call inputs')
    }
    const inputs = triggers.workflow_call.inputs
    expect(inputs.version).toMatchObject({ required: true })
    expect(inputs['deb-artifact-name']).toMatchObject({ required: true })
    expect(inputs['old-deb-artifact-name']).toMatchObject({ default: '' })
    expect(inputs['old-deb-url']).toMatchObject({ default: '' })
    expect(inputs['old-deb-sha256']).toMatchObject({ default: '' })
  })

  it('fetches a previous release package from https with its SHA-256 enforced', () => {
    const jobs = acceptanceWorkflow.load().jobs
    if (!isRecord(jobs) || !isRecord(jobs.prepare)) throw new TypeError('accept-debian must define the prepare job')
    const fetch = stepsOf(jobs.prepare).find(step => step.name === 'Fetch the previous .deb over https')
    expect(fetch).toBeDefined()
    expect(String(fetch?.if)).toContain("inputs['old-deb-url'] != ''")
    const run = String(fetch?.run)
    expect(run).toContain('old-deb-sha256 is required with old-deb-url')
    expect(run).toContain('sha256sum --check --strict')
    expect(run).toContain('"$RUNNER_TEMP/incoming-old/package.deb"')
    expect(fetch?.env).toMatchObject({
      OLD_DEB_URL: "${{ inputs['old-deb-url'] }}",
      OLD_DEB_SHA256: "${{ inputs['old-deb-sha256'] }}",
    })
  })

  it('downloads the caller run artifact by the requested name', () => {
    const jobs = acceptanceWorkflow.load().jobs
    if (!isRecord(jobs) || !isRecord(jobs.prepare)) throw new TypeError('accept-debian must define the prepare job')
    const download = stepsOf(jobs.prepare).find(step =>
      step.uses === 'actions/download-artifact@v8.0.1' && String(step.if).includes("inputs['deb-artifact-name']"))
    expect(download?.with).toEqual({
      name: "${{ inputs['deb-artifact-name'] }}",
      path: '${{ runner.temp }}/incoming',
    })
  })

  it('hands each job a package name instead of a path from the prepare runner', () => {
    const jobs = acceptanceWorkflow.load().jobs
    if (!isRecord(jobs) || !isRecord(jobs.prepare) || !isRecord(jobs.verify) || !isRecord(jobs.install)) {
      throw new TypeError('accept-debian must define prepare, verify, and install')
    }
    expect(jobs.prepare.outputs).toMatchObject({
      'deb-name': '${{ steps.stage.outputs.deb-name }}',
      'old-deb-name': '${{ steps.stage.outputs.old-deb-name }}',
    })
    const staged = stepsOf(jobs.prepare).find(step => step.name === 'Stage the single .deb of each input for the later jobs')
    expect(String(staged?.run)).toContain('"$staging/new/"')
    expect(String(staged?.run)).toContain('"$staging/old/"')
    const upload = stepsOf(jobs.prepare).find(step => step.uses === 'actions/upload-artifact@v7.0.1')
    expect(upload?.with).toMatchObject({ path: '${{ runner.temp }}/accept-inputs' })
    for (const prefix of ['Verify metadata, payload, copyright, ordering, and lintian', 'Extract the payload and boot Host']) {
      const step = stepsOf(jobs.verify).find(candidate =>
        typeof candidate.name === 'string' && candidate.name.startsWith(prefix))
      expect(isRecord(step?.env) ? step.env.DEB : undefined)
        .toBe('${{ runner.temp }}/inputs/new/${{ needs.prepare.outputs.deb-name }}')
    }
    const suite = stepsOf(jobs.install).find(step =>
      typeof step.name === 'string' && step.name.startsWith('Run the acceptance suite'))
    expect(suite?.env).toMatchObject({
      DEB_NAME: '${{ needs.prepare.outputs.deb-name }}',
      OLD_DEB_NAME: "${{ needs.prepare.outputs['old-deb-name'] }}",
    })
    const run = String(suite?.run)
    expect(run).toContain('--env DEB_PATH="/in/new/$DEB_NAME"')
    expect(run).toContain('--env OLD_DEB_PATH="$old_path"')
    expect(run).toContain('deb="$DEB_PATH"')
    expect(run).not.toContain('find /in')
    expect(JSON.stringify(jobs)).not.toContain('needs.prepare.outputs.deb }}')
    expect(JSON.stringify(jobs)).not.toContain('needs.prepare.outputs.old-deb }}')
  })

  it('selects the package source by input presence, not by the caller event name', () => {
    const jobs = acceptanceWorkflow.load().jobs
    if (!isRecord(jobs) || !isRecord(jobs.prepare)) throw new TypeError('accept-debian must define the prepare job')
    const steps = stepsOf(jobs.prepare)
    expect(JSON.stringify(jobs.prepare)).not.toContain('github.event_name')
    const accepted = steps.find(step => step.name === 'Download the accepted artifact')
    expect(String(accepted?.if)).toContain("inputs['deb-artifact-name'] != ''")
    const previous = steps.find(step => step.name === 'Download the previous artifact')
    expect(String(previous?.if)).toContain("inputs['old-deb-artifact-name'] != ''")
    const fetch = steps.find(step => step.name === 'Fetch the .deb over https')
    expect(String(fetch?.if)).toContain("inputs['deb-artifact-name'] == ''")
    expect(String(fetch?.run)).toContain('sha256sum --check --strict')
  })

  it('installs bubblewrap and libatomic1 for the packaged smoke and primary Node', () => {
    const jobs = acceptanceWorkflow.load().jobs
    if (!isRecord(jobs) || !isRecord(jobs.verify)) throw new TypeError('accept-debian must define the verify job')
    const install = stepsOf(jobs.verify).find(step =>
      typeof step.name === 'string' && step.name.includes('packaged runtime'))
    expect(install).toBeDefined()
    expect(String(install?.run)).toContain('bubblewrap')
    expect(String(install?.run)).toContain('libatomic1')
  })

  it('installs the packaged smoke libraries the release build installs, plus lintian and libatomic1', () => {
    const acceptance = aptPackages(acceptanceStepRun(acceptanceWorkflow, 'verify', 'packaged runtime'))
    const release = workflowFile(root, '.github/workflows/release-linux-desktop.yml').load().jobs
    if (!isRecord(release) || !isRecord(release.build)) throw new TypeError('release must define the build job')
    const smoke = stepsOf(release.build).find(step => step.name === 'Install packaged-smoke libraries')
    expect(smoke).toBeDefined()
    const smokePackages = aptPackages(String(smoke?.run))
    expect(smokePackages.length).toBeGreaterThan(10)
    expect(smokePackages).toContain('bubblewrap')
    expect(smokePackages).toContain('libgtk-3-0t64')
    expect(acceptance.sort()).toEqual([...smokePackages, 'lintian', 'libatomic1'].sort())
  })

  it('downloads Node inside the container from a writable directory', () => {
    const run = acceptanceStepRun(acceptanceWorkflow, 'install', 'acceptance suite')
    expect(run).toContain('$WORKSPACE:/w:ro')
    expect(run).toContain('node_dist="$(mktemp -d)"')
    expect(run).toContain('tar -xJf "$node_dist/node-v${version}-linux-x64.tar.xz"')
  })

  it('keeps read-only repository permissions and a pinned manual concurrency group', () => {
    const workflow = acceptanceWorkflow.load()
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(workflow.concurrency).toEqual({ group: 'accept-debian-${{ github.ref }}', 'cancel-in-progress': true })
    expect(JSON.stringify(workflow)).not.toContain('contents: write')
  })

  it('installs only inside disposable Debian containers', () => {
    const workflow = acceptanceWorkflow.text()
    expect(workflow).not.toContain('--privileged')
    expect(workflow).not.toContain('--pid host')
    expect(workflow).not.toContain('--network host')
    const install = acceptanceWorkflow.load().jobs
    if (!isRecord(install) || !isRecord(install.install)) throw new TypeError('accept-debian must define the install job')
    const matrix = install.install.strategy
    if (!isRecord(matrix) || !isRecord(matrix.matrix)) throw new TypeError('install must define a matrix')
    expect(matrix.matrix.debian).toEqual(['12', '13'])
    expect(matrix['fail-fast']).toBe(false)
  })

  it('never ends a user process and never restarts the application for the user', () => {
    const workflow = acceptanceWorkflow.text()
    for (const forbidden of ['pkill', 'killall', 'kill -9', 'systemctl restart', 'nohup']) {
      expect(workflow).not.toContain(forbidden)
    }
    expect(workflow).toContain('accept-debian.ts suite')
  })

  it('runs the runtime smoke from the extracted payload, not from a host install', () => {
    const workflow = acceptanceWorkflow.load()
    const jobs = workflow.jobs
    if (!isRecord(jobs) || !isRecord(jobs.verify)) throw new TypeError('accept-debian must define the verify job')
    const runs = stepsOf(jobs.verify).flatMap(step => typeof step.run === 'string' ? [step.run] : []).join('\n')
    expect(runs).toContain('scripts/accept-debian.ts verify-package')
    expect(runs).toContain('--lintian')
    expect(runs).toContain('scripts/accept-debian.ts extract')
    expect(runs).toContain('scripts/accept-debian.ts smoke-installed')
    expect(runs).not.toContain('sudo dpkg -i')
    expect(runs).not.toContain('sudo apt install ./')
  })

  it('requires every acceptance job to succeed before the summary passes', () => {
    const workflow = acceptanceWorkflow.load()
    const jobs = workflow.jobs
    if (!isRecord(jobs) || !isRecord(jobs.summary)) throw new TypeError('accept-debian must define the summary job')
    expect(jobs.summary.needs).toEqual(['verify', 'install'])
    expect(jobs.summary.if).toContain('always()')
    const runs = stepsOf(jobs.summary).flatMap(step => typeof step.run === 'string' ? [step.run] : []).join('\n')
    expect(runs).toContain('job.result !== "success"')
  })

  it('announces the skipped upgrade coverage instead of reporting it as passed', () => {
    const workflow = acceptanceWorkflow.load()
    const jobs = workflow.jobs
    if (!isRecord(jobs) || !isRecord(jobs.install)) throw new TypeError('accept-debian must define the install job')
    const skipped = stepsOf(jobs.install).find(step => typeof step.name === 'string' && step.name.includes('skipped upgrade'))
    expect(skipped).toBeDefined()
    expect(String(skipped?.if)).toContain("needs.prepare.outputs['old-deb-name'] == ''")
    expect(String(skipped?.run)).toContain('does not claim those checks passed')
  })
})
