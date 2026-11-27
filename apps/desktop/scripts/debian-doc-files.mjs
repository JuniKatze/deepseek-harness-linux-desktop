/**
 * Add the Debian documentation files the fpm payload omits: `/usr/share/doc/<package>/copyright`
 * required by Debian Policy 12.5, and the third-party license inventory it references.
 *
 * electron-builder's `deb` target passes `--license` to fpm from the packaged manifest, which only
 * fills the control archive's `License` field. It never writes a `copyright` file, and `DebOptions.license`
 * is an EULA path rather than a documentation source, so the payload gains both files here.
 */

import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { LINUX_DESKTOP_DISTRIBUTION } from '../src/desktop-distribution.mjs'

/** Documentation directory Debian Policy requires inside the package payload. */
export const DEBIAN_DOC_DIRECTORY = `usr/share/doc/${LINUX_DESKTOP_DISTRIBUTION.debPackageName}`

/** Payload path of the machine-readable copyright file. */
export const DEBIAN_COPYRIGHT_PATH = `${DEBIAN_DOC_DIRECTORY}/copyright`

/** Payload path of the bundled third-party license inventory. */
export const DEBIAN_NOTICES_PATH = `${DEBIAN_DOC_DIRECTORY}/THIRD_PARTY_NOTICES.md`

function runDebianDocCommand(command, args) {
  const result = spawnSync(command, [...args], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', LANG: 'C' } })
  return { status: result.status, stderr: result.stderr ?? (result.error === undefined ? '' : result.error.message) }
}

function indentLicense(text) {
  return text.replace(/\r\n/gu, '\n').split('\n').map(line => line.length === 0 ? ' .' : ` ${line}`).join('\n')
}

/**
 * Render the Debian copyright file: DEP-5 header, the MIT license body, and the third-party pointer.
 * @param {{ license: string, notices: string }} input - License and notices text copied into the package.
 * @returns {string} `copyright` contents ending in one newline.
 */
export function renderDebianCopyright(input) {
  const source = LINUX_DESKTOP_DISTRIBUTION.homepage
  return [
    'Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/',
    `Upstream-Name: ${LINUX_DESKTOP_DISTRIBUTION.productName}`,
    `Source: ${source}`,
    'Comment: Community packaging of DeepSeek Harness <https://github.com/deepseek-ai/deepseek-harness>.',
    ' This package is not published, endorsed, or supported by DeepSeek.',
    '',
    'Files: *',
    'Copyright: 2026 DeepSeek',
    'License: MIT',
    indentLicense(input.license.trimEnd()),
    '',
    'Files: opt/DSH Linux Desktop/**',
    'Comment: The bundle carries third-party software under its own licenses.',
    ' THIRD_PARTY_NOTICES.md in this directory lists every bundled component and its license;',
    ' nothing in this file changes those terms.',
    'License: MIT',
    indentLicense(input.license.trimEnd()),
    '',
    ...(input.notices.trim().length === 0 ? [] : [
      'Comment: The complete third-party inventory is installed as',
      ` ${DEBIAN_NOTICES_PATH}.`,
      '',
    ]),
  ].join('\n')
}

/**
 * Rewrite one `.deb` with `/usr/share/doc/<package>/copyright` and the third-party inventory.
 * @param {{ deb: string, license: string, notices: string, temporaryRoot?: string, command?: (command: string, args: readonly string[]) => { status: number | null, stderr: string } }} options - Package path plus the license and notices bytes to install.
 * @returns {void} Nothing; the rebuilt archive replaces the original path.
 * @throws Error naming the failing `dpkg-deb` command when extraction or rebuilding fails.
 */
export function installDebianDocFiles(options) {
  const command = options.command ?? runDebianDocCommand
  const deb = resolve(options.deb)
  const root = mkdtempSync(join(options.temporaryRoot ?? tmpdir(), 'dsh-debian-docs-'))
  const rebuilt = `${deb}.doc-files`
  const run = args => {
    const result = command('dpkg-deb', args)
    if (result.status !== 0) {
      throw new Error(`desktop package: dpkg-deb ${args[0] ?? ''} exited ${String(result.status)}: ${result.stderr.trim()}`)
    }
  }
  try {
    run(['--raw-extract', deb, root])
    const directory = join(root, ...DEBIAN_DOC_DIRECTORY.split('/'))
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, 'copyright'), renderDebianCopyright(options))
    writeFileSync(join(directory, 'THIRD_PARTY_NOTICES.md'), options.notices)
    run(['--root-owner-group', '--build', root, rebuilt])
    renameSync(rebuilt, deb)
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(rebuilt, { force: true })
  }
}

/**
 * Read the repository license and third-party inventory used for a Linux package.
 * @param {string} repositoryRoot - Repository root holding `LICENSE` and `THIRD_PARTY_NOTICES.md`.
 * @returns {{ license: string, notices: string }} The two texts `installDebianDocFiles` installs.
 */
export function readDebianDocSources(repositoryRoot) {
  return {
    license: readFileSync(join(repositoryRoot, 'LICENSE'), 'utf8'),
    notices: readFileSync(join(repositoryRoot, 'THIRD_PARTY_NOTICES.md'), 'utf8'),
  }
}
