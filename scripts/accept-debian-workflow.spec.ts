import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isRecord, stepsOf, workflowFile } from './test-workflow-file.ts'

const root = resolve(import.meta.dirname, '..')
const workflowPath = '.github/workflows/accept-debian.yml'
const acceptanceWorkflow = workflowFile(root, workflowPath)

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
    expect(String(skipped?.if)).toContain("needs.prepare.outputs['old-deb'] == ''")
    expect(String(skipped?.run)).toContain('does not claim those checks passed')
  })
})
