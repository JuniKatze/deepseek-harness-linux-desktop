import { spawnSync } from 'node:child_process'
import { expect } from 'vitest'

/** Captured result of one fixture subprocess. */
export interface CommandResult {
  /** Exit status, or `null` when a signal ended the process. */
  readonly status: number | null
  /** Captured standard output. */
  readonly stdout: string
  /** Captured standard error. */
  readonly stderr: string
}

/** Invocation inputs shared by fixture subprocesses. */
export interface CommandOptions {
  /** Working directory. */
  readonly cwd: string
  /** Environment; fixtures isolate Git configuration through it. */
  readonly env: NodeJS.ProcessEnv
  /** Standard input bytes. */
  readonly input?: Buffer | string | undefined
}

/**
 * Runs one synchronous fixture subprocess, failing the test when it cannot start
 * or is ended by a signal.
 * @param executable - Program name or path.
 * @param args - Program arguments.
 * @param options - Working directory, environment, and optional standard input.
 * @returns The exit status and captured output.
 */
export function runCommand(executable: string, args: readonly string[], options: CommandOptions): CommandResult {
  const result = spawnSync(executable, args, {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    encoding: 'utf8',
    timeout: 60_000,
  })
  expect(result.error, `${executable} ${args.join(' ')}`).toBeUndefined()
  expect(result.signal).toBeNull()
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}
