import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isRecord, runCommands, stepsOf, workflowFile } from './test-workflow-file.ts'

const root = resolve(import.meta.dirname, '..')
const workflowPath = '.github/workflows/upstream-sync.yml'
const pnpmDestination = '${{ runner.temp }}/setup-pnpm-${{ github.run_id }}-${{ github.run_attempt }}'
const syncWorkflow = workflowFile(root, workflowPath)

describe('Upstream release sync workflow', () => {
  it('runs on a daily schedule and manual dispatch only', () => {
    const workflow = syncWorkflow.load()
    if (!isRecord(workflow.on)) throw new TypeError(`${workflowPath} must define on`)
    expect(Object.keys(workflow.on).sort()).toEqual(['schedule', 'workflow_dispatch'])
    const schedule: unknown = workflow.on.schedule
    if (!Array.isArray(schedule) || !isRecord(schedule[0])) throw new TypeError('the sync workflow must define a cron schedule')
    expect(schedule[0].cron).toBe('17 3 * * *')
    const dispatch: unknown = workflow.on.workflow_dispatch
    if (!isRecord(dispatch) || !isRecord(dispatch.inputs)) throw new TypeError('the sync workflow must define dispatch inputs')
    expect(Object.keys(dispatch.inputs).sort()).toEqual(['dry_run', 'tag'])
    expect(dispatch.inputs.tag).toMatchObject({ type: 'string', default: '' })
    expect(dispatch.inputs.dry_run).toMatchObject({ type: 'boolean', default: false })
  })

  it('keeps the workflow read-only and serializes runs without cancelling', () => {
    const workflow = syncWorkflow.load()
    expect(workflow.permissions).toEqual({ contents: 'read' })
    expect(workflow.concurrency).toEqual({ group: 'upstream-release-sync', 'cancel-in-progress': false })
  })

  it('grants write permissions only to the prepare job', () => {
    const detect = syncWorkflow.job('detect')
    expect(detect.permissions).toBeUndefined()
    const prepare = syncWorkflow.job('prepare')
    expect(prepare.permissions).toEqual({ contents: 'write', 'pull-requests': 'write', actions: 'write' })
    expect(detect['runs-on']).toBe('ubuntu-24.04')
    expect(prepare['runs-on']).toBe('ubuntu-24.04')
    expect(prepare['timeout-minutes']).toBe(60)
  })

  it('prepares only after detection reports a newer release on the default branch', () => {
    const prepare = syncWorkflow.job('prepare')
    const needs: unknown = prepare.needs
    expect(Array.isArray(needs) ? needs : [needs]).toEqual(['detect'])
    expect(prepare.if).toBe("needs.detect.outputs.status == 'sync' && !inputs.dry_run")
    const detect = syncWorkflow.job('detect')
    expect(detect.outputs).toEqual({
      status: '${{ steps.plan.outputs.status }}',
      tag: '${{ steps.plan.outputs.tag }}',
    })
    const commands = runCommands(prepare)
    expect(commands[0]).toContain('refs/heads/community/linux-desktop')
    expect(commands.join('\n')).toContain('scripts/sync-community-upstream.ts apply')
    expect(commands.join('\n')).toContain('--tag "${{ needs.detect.outputs.tag }}"')
  })

  it('detects with the read-only plan command and tolerates the up-to-date exit code', () => {
    const commands = runCommands(syncWorkflow.job('detect')).join('\n')
    expect(commands).toContain('scripts/sync-community-upstream.ts plan')
    expect(commands).toContain('--report "$RUNNER_TEMP/plan.md"')
    expect(commands).toContain('[ "$code" -ne 0 ] && [ "$code" -ne 10 ]')
    expect(commands).toContain('GITHUB_STEP_SUMMARY')
    expect(commands).toContain('GITHUB_OUTPUT')
  })

  it('pushes only the sync branch and creates or updates one pull request', () => {
    const commands = runCommands(syncWorkflow.job('prepare'))
    const push = commands.find(command => command.includes('git push'))
    if (push === undefined) throw new TypeError('the prepare job must push the sync branch')
    expect(push).toContain('refs/heads/$branch')
    expect(push).not.toContain('--force')
    expect(push).not.toContain('community/linux-desktop')
    const pr = commands.find(command => command.includes('gh pr create'))
    if (pr === undefined) throw new TypeError('the prepare job must create the pull request')
    expect(pr).toContain('--base community/linux-desktop')
    expect(pr).toContain('--head "$branch"')
    expect(commands.join('\n')).toContain('gh pr edit')
    expect(commands.join('\n')).toContain('--state open')
    expect(commands.join('\n')).not.toContain('gh pr merge')
  })

  it('dispatches Community CI on the sync branch without blocking the pull request', () => {
    const steps = stepsOf(syncWorkflow.job('prepare'))
    const dispatch = steps.find(step => typeof step.run === 'string' && step.run.includes('gh workflow run'))
    if (dispatch === undefined) throw new TypeError('the prepare job must dispatch Community CI')
    expect(dispatch.run).toBe('gh workflow run community-ci.yml --ref "sync/upstream-${{ needs.detect.outputs.tag }}"')
    expect(dispatch['continue-on-error']).toBe(true)
    const index = (needle: string): number => steps.findIndex(step => typeof step.run === 'string' && step.run.includes(needle))
    expect(index('gh pr create')).toBeGreaterThan(index('git push'))
    expect(index('gh workflow run')).toBeGreaterThan(index('gh pr create'))
  })

  it('fails visibly with the report when apply cannot prepare', () => {
    const commands = runCommands(syncWorkflow.job('prepare')).join('\n')
    expect(commands).toContain('GITHUB_STEP_SUMMARY')
    expect(commands).toContain('::error::')
    expect(commands).toContain('exit 1')
    expect(commands).toContain('report.md')
  })

  it('checks out without persisted credentials and sets up the pinned toolchain', () => {
    for (const name of ['detect', 'prepare']) {
      const steps = stepsOf(syncWorkflow.job(name))
      const checkout = steps.find(step => step.uses === 'actions/checkout@v7.0.1')
      if (checkout === undefined) throw new TypeError(`${name} must check out the repository`)
      expect(checkout.with).toMatchObject({ 'persist-credentials': false })
      const pnpm = steps.find(step => step.uses === 'pnpm/action-setup@v5.0.0')
      if (pnpm === undefined) throw new TypeError(`${name} must set up pnpm`)
      expect(pnpm.with).toMatchObject({ dest: pnpmDestination })
      const node = steps.find(step => step.uses === 'actions/setup-node@v7.0.0')
      if (node === undefined) throw new TypeError(`${name} must set up Node`)
      expect(node.with).toMatchObject({ 'node-version': '26.13.1', cache: 'pnpm' })
    }
    const prepareCheckout = stepsOf(syncWorkflow.job('prepare')).find(step => step.uses === 'actions/checkout@v7.0.1')
    expect(prepareCheckout?.with).toMatchObject({ 'fetch-depth': 0, filter: 'blob:none' })
  })

  it('runs the same Node release as Community CI', () => {
    const version = (file: string): unknown => {
      const document = workflowFile(root, `.github/workflows/${file}`).load()
      if (!isRecord(document.env)) throw new TypeError(`${file} must define env`)
      return document.env.COMMUNITY_NODE_VERSION
    }
    const community = version('community-ci.yml')
    expect(typeof community).toBe('string')
    for (const name of ['detect', 'prepare']) {
      const node = stepsOf(syncWorkflow.job(name)).find(step => step.uses === 'actions/setup-node@v7.0.0')
      expect(node?.with).toMatchObject({ 'node-version': community })
    }
  })

  it('never merges, force-pushes, or writes the default branch', () => {
    const text = syncWorkflow.text()
    expect(text).not.toContain('pull_request_target')
    expect(text).not.toContain('gh pr merge')
    expect(text).not.toContain('--force')
    expect(text).not.toMatch(/git push[^\n]*community\/linux-desktop/)
    expect(text).not.toMatch(/git push[^\n]*--delete/)
    expect(text).not.toContain('git tag ')
    for (const match of text.matchAll(/secrets\.([A-Za-z_]+)/g)) expect(match[1]).toBe('GITHUB_TOKEN')
  })
})
