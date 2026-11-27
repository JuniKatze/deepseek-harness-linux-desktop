import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import * as yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'

const root = resolve(import.meta.dirname, '..')
const workflowPath = '.github/workflows/community-ci.yml'
const requiredJobs = ['build', 'desktop', 'lint', 'static', 'upstream-boundary']
const pnpmDestination = '${{ runner.temp }}/setup-pnpm-${{ github.run_id }}-${{ github.run_attempt }}'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function loadWorkflow(): Record<string, unknown> {
  const workflow: unknown = yaml.load(readFileSync(resolve(root, workflowPath), 'utf8'))
  if (!isRecord(workflow)) throw new TypeError(`${workflowPath} must define a workflow`)
  return workflow
}

function job(workflow: Record<string, unknown>, name: string): Record<string, unknown> {
  if (!isRecord(workflow.jobs) || !isRecord(workflow.jobs[name])) {
    throw new TypeError(`${workflowPath} must define the ${name} job`)
  }
  return workflow.jobs[name]
}

function stepsOf(jobDefinition: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(jobDefinition.steps)) throw new TypeError('Community CI jobs must define steps')
  return jobDefinition.steps.filter(isRecord)
}

function runCommands(jobDefinition: Record<string, unknown>): string[] {
  return stepsOf(jobDefinition).flatMap(step => typeof step.run === 'string' ? [step.run] : [])
}

describe('Community CI workflow', () => {
  it('runs on the default branch, its pull requests, and manual dispatch', () => {
    const workflow = loadWorkflow()
    const triggers = workflow.on
    if (!isRecord(triggers) || !isRecord(triggers.push) || !isRecord(triggers.pull_request)) {
      throw new TypeError('Community CI must define push and pull_request triggers')
    }
    expect(Object.keys(triggers).sort()).toEqual(['pull_request', 'push', 'workflow_dispatch'])
    expect(triggers.push.branches).toEqual(['community/linux-desktop'])
    expect(triggers.pull_request.branches).toEqual(['community/linux-desktop'])
    expect(triggers.workflow_dispatch).toBeNull()
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(workflow.env).toMatchObject({ COMMUNITY_NODE_VERSION: '26.13.1', DSH_TELEMETRY_DISABLED: '1' })
    expect(JSON.stringify(workflow)).not.toContain('secrets.')
  })

  it('keeps every job on a hosted runner with the pinned Node release', () => {
    const workflow = loadWorkflow()
    if (!isRecord(workflow.jobs)) throw new TypeError('Community CI must define jobs')
    expect(Object.keys(workflow.jobs).sort()).toEqual([...requiredJobs, 'community-checks'].sort())
    for (const [name, definition] of Object.entries(workflow.jobs)) {
      if (!isRecord(definition)) throw new TypeError(`${name} must be a job object`)
      expect(definition['runs-on']).toBe('ubuntu-24.04')
      expect(definition.permissions).toBeUndefined()
    }
    for (const name of requiredJobs) {
      const setup = stepsOf(job(workflow, name)).find(step => step.uses === 'actions/setup-node@v7.0.0')
      if (setup === undefined || !isRecord(setup.with)) throw new TypeError(`${name} must set up Node`)
      expect(setup.with['node-version']).toBe('${{ env.COMMUNITY_NODE_VERSION }}')
    }
  })

  it('uses a complete checkout and a real archive baseline for push and pull requests', () => {
    const workflow = loadWorkflow()
    const checkouts = Object.entries(workflow.jobs as Record<string, unknown>).flatMap(([name, definition]) => {
      if (!isRecord(definition)) throw new TypeError(`${name} must be a job object`)
      return stepsOf(definition).filter(step => step.uses === 'actions/checkout@v7.0.1')
    })
    expect(checkouts).toHaveLength(5)
    for (const checkout of checkouts) {
      expect(checkout.with).toMatchObject({ 'persist-credentials': false })
      expect(checkout.with).not.toHaveProperty('sparse-checkout')
      expect(checkout.with).not.toHaveProperty('filter')
    }
    const staticJob = job(workflow, 'static')
    expect(stepsOf(staticJob).find(step => step.uses === 'actions/checkout@v7.0.1')?.with).toMatchObject({ 'fetch-depth': 0 })
    const run = stepsOf(staticJob).find(step => step.run === 'pnpm run check:ci:static')
    if (run === undefined || !isRecord(run.env) || typeof run.env.DSH_ARCHIVE_BASE_REF !== 'string') {
      throw new TypeError('Static gates must define DSH_ARCHIVE_BASE_REF')
    }
    const expression = run.env.DSH_ARCHIVE_BASE_REF.slice('${{ '.length, -' }}'.length)
    const evaluate = (github: Record<string, unknown>): unknown => runInNewContext(expression, { github }, { timeout: 1000 })
    expect(evaluate({ event_name: 'pull_request', event: { pull_request: { base: { sha: 'base-sha' } } } })).toBe('base-sha')
    expect(evaluate({ event_name: 'push', event: { before: 'before-sha' } })).toBe('before-sha')
    expect(evaluate({ event_name: 'push', event: { before: '0000000000000000000000000000000000000000' } })).toBe('HEAD')
    expect(evaluate({ event_name: 'workflow_dispatch', event: {} })).toBe('HEAD')
  })

  it('composes the existing gates with the repository pnpm setup', () => {
    const workflow = loadWorkflow()
    const commands = Object.fromEntries(requiredJobs.map(name => [name, runCommands(job(workflow, name))]))
    expect(commands['upstream-boundary']).toContain('node scripts/verify-community-upstream.ts')
    expect(commands.static).toContain('pnpm run check:ci:static')
    expect(commands.build).toContain('pnpm run check:ci:build')
    expect(commands.lint).toEqual(['pnpm install --frozen-lockfile', 'pnpm run typecheck', 'pnpm run check:ci:lint:contracts-ready'])
    expect(commands.desktop).toEqual(['pnpm install --frozen-lockfile', 'pnpm run test apps/desktop/tests'])
    for (const name of ['static', 'build', 'lint', 'desktop']) {
      expect(commands[name]).toContain('pnpm install --frozen-lockfile')
      const setup = stepsOf(job(workflow, name)).find(step => step.uses === 'pnpm/action-setup@v5.0.0')
      if (setup === undefined || !isRecord(setup.with)) throw new TypeError(`${name} must set up pnpm`)
      expect(setup.with.dest).toBe(pnpmDestination)
      const nodeSetup = stepsOf(job(workflow, name)).find(step => step.uses === 'actions/setup-node@v7.0.0')
      expect(nodeSetup?.with).toMatchObject({ cache: 'pnpm' })
    }
  })

  it('bounds the memory-heavy aggregates to four gate workers', () => {
    const workflow = loadWorkflow()
    for (const name of ['static', 'build']) {
      expect(job(workflow, name).env).toMatchObject({ DSH_GATE_CONCURRENCY: '4' })
    }
  })

  it('publishes one aggregate check that fails with any required job', () => {
    const workflow = loadWorkflow()
    const aggregate = job(workflow, 'community-checks')
    expect(aggregate.name).toBe('community checks passed')
    const needs: unknown = aggregate.needs
    if (!Array.isArray(needs) || !needs.every((value): value is string => typeof value === 'string')) {
      throw new TypeError('the aggregate job must list its required jobs')
    }
    expect([...needs].sort()).toEqual(requiredJobs)
    expect(aggregate.if).toBe('${{ always() }}')
    const step = stepsOf(aggregate).find(candidate => typeof candidate.run === 'string')
    if (step === undefined || typeof step.run !== 'string' || !isRecord(step.env)) {
      throw new TypeError('the aggregate job must run a Node result check')
    }
    expect(step.env.NEEDS).toBe('${{ toJSON(needs) }}')
    expect(step.run).toContain('job.result !== "success"')
    expect(step.run).toContain('process.exit(1)')
  })
})
