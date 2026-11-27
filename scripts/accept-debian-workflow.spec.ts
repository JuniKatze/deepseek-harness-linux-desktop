import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '..')
const workflowPath = '.github/workflows/accept-debian.yml'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function loadWorkflow(): Record<string, unknown> {
  const workflow: unknown = yaml.load(readFileSync(resolve(root, workflowPath), 'utf8'))
  if (!isRecord(workflow)) throw new TypeError(`${workflowPath} must define a workflow`)
  return workflow
}

function text(): string {
  return readFileSync(resolve(root, workflowPath), 'utf8')
}

function steps(job: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(job.steps)) throw new TypeError('acceptance jobs must define steps')
  return job.steps.filter(isRecord)
}

describe('Debian acceptance workflow', () => {
  it('is manual and reusable, and never runs automatically', () => {
    const workflow = loadWorkflow()
    const triggers = workflow.on
    if (!isRecord(triggers)) throw new TypeError('accept-debian must define its triggers')
    expect(Object.keys(triggers).sort()).toEqual(['workflow_call', 'workflow_dispatch'])
    expect(triggers.push).toBeUndefined()
    expect(triggers.pull_request).toBeUndefined()
  })

  it('keeps read-only repository permissions and a pinned manual concurrency group', () => {
    const workflow = loadWorkflow()
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(workflow.concurrency).toEqual({ group: 'accept-debian-${{ github.ref }}', 'cancel-in-progress': true })
    expect(JSON.stringify(workflow)).not.toContain('contents: write')
  })

  it('installs only inside disposable Debian containers', () => {
    const workflow = text()
    expect(workflow).not.toContain('--privileged')
    expect(workflow).not.toContain('--pid host')
    expect(workflow).not.toContain('--network host')
    const install = loadWorkflow().jobs
    if (!isRecord(install) || !isRecord(install.install)) throw new TypeError('accept-debian must define the install job')
    const matrix = install.install.strategy
    if (!isRecord(matrix) || !isRecord(matrix.matrix)) throw new TypeError('install must define a matrix')
    expect(matrix.matrix.debian).toEqual(['12', '13'])
    expect(matrix['fail-fast']).toBe(false)
  })

  it('never ends a user process and never restarts the application for the user', () => {
    const workflow = text()
    for (const forbidden of ['pkill', 'killall', 'kill -9', 'systemctl restart', 'nohup']) {
      expect(workflow).not.toContain(forbidden)
    }
    expect(workflow).toContain('accept-debian.ts suite')
  })

  it('runs the runtime smoke from the extracted payload, not from a host install', () => {
    const workflow = loadWorkflow()
    const jobs = workflow.jobs
    if (!isRecord(jobs) || !isRecord(jobs.verify)) throw new TypeError('accept-debian must define the verify job')
    const runs = steps(jobs.verify).flatMap(step => typeof step.run === 'string' ? [step.run] : []).join('\n')
    expect(runs).toContain('scripts/accept-debian.ts verify-package')
    expect(runs).toContain('--lintian')
    expect(runs).toContain('scripts/accept-debian.ts extract')
    expect(runs).toContain('scripts/accept-debian.ts smoke-installed')
    expect(runs).not.toContain('sudo dpkg -i')
    expect(runs).not.toContain('sudo apt install ./')
  })

  it('requires every acceptance job to succeed before the summary passes', () => {
    const workflow = loadWorkflow()
    const jobs = workflow.jobs
    if (!isRecord(jobs) || !isRecord(jobs.summary)) throw new TypeError('accept-debian must define the summary job')
    expect(jobs.summary.needs).toEqual(['verify', 'install'])
    expect(jobs.summary.if).toContain('always()')
    const runs = steps(jobs.summary).flatMap(step => typeof step.run === 'string' ? [step.run] : []).join('\n')
    expect(runs).toContain('job.result !== "success"')
  })

  it('announces the skipped upgrade coverage instead of reporting it as passed', () => {
    const workflow = loadWorkflow()
    const jobs = workflow.jobs
    if (!isRecord(jobs) || !isRecord(jobs.install)) throw new TypeError('accept-debian must define the install job')
    const skipped = steps(jobs.install).find(step => typeof step.name === 'string' && step.name.includes('skipped upgrade'))
    expect(skipped).toBeDefined()
    expect(String(skipped?.if)).toContain("needs.prepare.outputs['old-deb'] == ''")
    expect(String(skipped?.run)).toContain('does not claim those checks passed')
  })
})
