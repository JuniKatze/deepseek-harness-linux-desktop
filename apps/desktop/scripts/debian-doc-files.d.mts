/** Debian documentation payload added after electron-builder's fpm target writes the `.deb`. */

/** Documentation directory Debian Policy requires inside the package payload. */
export const DEBIAN_DOC_DIRECTORY: string

/** Payload path of the machine-readable copyright file. */
export const DEBIAN_COPYRIGHT_PATH: string

/** Payload path of the bundled third-party license inventory. */
export const DEBIAN_NOTICES_PATH: string

/** Captured result of one packaging command. */
export interface DebianDocCommandResult {
  readonly status: number | null
  readonly stderr: string
}

/** Runs one packaging command; injectable so fixtures never need a real `.deb`. */
export type DebianDocCommandRunner = (command: string, args: readonly string[]) => DebianDocCommandResult

/** One `.deb` waiting for its documentation files. */
export interface DebianDocFilesOptions {
  /** Absolute path of the `.deb` electron-builder produced; rewritten in place. */
  readonly deb: string
  /** MIT license text installed as the `Files: *` license body. */
  readonly license: string
  /** Third-party inventory installed beside `copyright`. */
  readonly notices: string
  /** Working directory parent; defaults to the system temporary directory. */
  readonly temporaryRoot?: string
  /** Command runner; defaults to a locale-stable `spawnSync`. */
  readonly command?: DebianDocCommandRunner
}

/**
 * Render the Debian copyright file: DEP-5 header, the MIT license body, and the third-party pointer.
 * @param input - License and notices text copied into the package.
 * @returns `copyright` contents ending in one newline.
 */
export function renderDebianCopyright(input: { readonly license: string, readonly notices: string }): string

/**
 * Rewrite one `.deb` with `/usr/share/doc/<package>/copyright` and the third-party inventory.
 * @param options - Package path plus the license and notices bytes to install.
 * @returns Nothing; the rebuilt archive replaces the original path.
 * @throws Error naming the failing `dpkg-deb` command when extraction or rebuilding fails.
 */
export function installDebianDocFiles(options: DebianDocFilesOptions): void

/**
 * Read the repository license and third-party inventory used for a Linux package.
 * @param repositoryRoot - Repository root holding `LICENSE` and `THIRD_PARTY_NOTICES.md`.
 * @returns The two texts `installDebianDocFiles` installs.
 */
export function readDebianDocSources(repositoryRoot: string): { readonly license: string, readonly notices: string }
