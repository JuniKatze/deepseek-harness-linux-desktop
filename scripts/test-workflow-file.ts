import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as yaml from 'js-yaml'

/**
 * Typed reader for one GitHub Actions workflow file of the repository.
 */
export interface WorkflowFile {
  /** Repository-relative path, used in diagnostics. */
  readonly path: string

  /** @returns The workflow file text. */
  text(): string

  /**
   * Parses the workflow document.
   * @returns The workflow mapping.
   */
  load(): Record<string, unknown>

  /**
   * Looks up one job definition.
   * @param name - Job id in the workflow.
   * @returns The job mapping.
   */
  job(name: string): Record<string, unknown>
}

/**
 * Narrows a parsed YAML value to a mapping.
 * @param value - Parsed value.
 * @returns Whether `value` is a non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Opens one workflow file below `root`.
 * @param root - Repository root.
 * @param path - Repository-relative workflow path.
 * @returns The workflow reader.
 */
export function workflowFile(root: string, path: string): WorkflowFile {
  const read = (): string => readFileSync(resolve(root, path), 'utf8')
  const load = (): Record<string, unknown> => {
    const workflow: unknown = yaml.load(read())
    if (!isRecord(workflow)) throw new TypeError(`${path} must define a workflow`)
    return workflow
  }
  const job = (name: string): Record<string, unknown> => {
    const workflow = load()
    if (!isRecord(workflow.jobs) || !isRecord(workflow.jobs[name])) {
      throw new TypeError(`${path} must define the ${name} job`)
    }
    return workflow.jobs[name]
  }
  return { path, text: read, load, job }
}

/**
 * Lists the object entries of one job's `steps` list.
 * @param jobDefinition - Job mapping.
 * @returns The step mappings.
 */
export function stepsOf(jobDefinition: Record<string, unknown>): Record<string, unknown>[] {
  if (!Array.isArray(jobDefinition.steps)) throw new TypeError('workflow jobs must define steps')
  return jobDefinition.steps.filter(isRecord)
}

/**
 * Collects the `run` scripts of one job in declaration order.
 * @param jobDefinition - Job mapping.
 * @returns Every string `run` script.
 */
export function runCommands(jobDefinition: Record<string, unknown>): string[] {
  return stepsOf(jobDefinition).flatMap(step => typeof step.run === 'string' ? [step.run] : [])
}
