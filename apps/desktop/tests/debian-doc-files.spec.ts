import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEBIAN_COPYRIGHT_PATH,
  DEBIAN_NOTICES_PATH,
  installDebianDocFiles,
  readDebianDocSources,
  renderDebianCopyright,
} from '../scripts/debian-doc-files.mjs'

const LICENSE = `MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software.
`
const NOTICES = '# Third-Party Notices\n\n- example-package: Apache-2.0\n'
const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-debian-doc-spec-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('Debian copyright rendering', () => {
  it('names the machine-readable format, the license body, and the third-party inventory', () => {
    const copyright = renderDebianCopyright({ license: LICENSE, notices: NOTICES })
    expect(copyright.startsWith('Format: https://www.debian.org/doc/packaging-manuals/copyright-format/1.0/\n')).toBe(true)
    expect(copyright).toContain('Upstream-Name: DSH Linux Desktop')
    expect(copyright).toContain('Source: https://github.com/JuniKatze/deepseek-harness-linux-desktop')
    expect(copyright).toContain('Files: *\nCopyright: 2026 DeepSeek\nLicense: MIT\n MIT License\n .\n Copyright (c) 2026 DeepSeek\n .\n Permission is hereby granted')
    expect(copyright).toContain(` ${DEBIAN_NOTICES_PATH}.`)
    expect(copyright.endsWith('\n')).toBe(true)
  })

  it('keeps the license body indented and never leaves a blank continuation line', () => {
    const copyright = renderDebianCopyright({ license: LICENSE, notices: NOTICES })
    for (const line of copyright.split('\n')) {
      if (line === '' || /^[A-Z][A-Za-z-]*:/u.test(line)) continue
      expect(line.startsWith(' ')).toBe(true)
      expect(line).not.toBe(' ')
    }
  })

  it('omits the third-party pointer when no inventory is available', () => {
    expect(renderDebianCopyright({ license: LICENSE, notices: '  \n' })).not.toContain('third-party inventory is installed')
  })
})

describe('Debian documentation installation', () => {
  it('extracts the archive, writes both documentation files, and rebuilds it in place', () => {
    const directory = temporaryDirectory()
    const deb = join(directory, 'package.deb')
    writeFileSync(deb, 'ORIGINAL')
    const calls: string[][] = []
    let copyright = ''
    let notices = ''
    installDebianDocFiles({
      deb,
      license: LICENSE,
      notices: NOTICES,
      temporaryRoot: directory,
      command: (command, args) => {
        expect(command).toBe('dpkg-deb')
        calls.push([...args])
        if (args[0] === '--raw-extract') return { status: 0, stderr: '' }
        const root = args[args.length - 2]!
        copyright = readFileSync(join(root, ...DEBIAN_COPYRIGHT_PATH.split('/')), 'utf8')
        notices = readFileSync(join(root, ...DEBIAN_NOTICES_PATH.split('/')), 'utf8')
        writeFileSync(args[args.length - 1]!, 'REBUILT')
        return { status: 0, stderr: '' }
      },
    })
    expect(calls).toHaveLength(2)
    expect(calls[0]![0]).toBe('--raw-extract')
    expect(calls[0]![1]).toBe(deb)
    expect(calls[1]!.slice(0, 2)).toEqual(['--root-owner-group', '--build'])
    expect(copyright).toContain('License: MIT')
    expect(notices).toBe(NOTICES)
    expect(readFileSync(deb, 'utf8')).toBe('REBUILT')
  })

  it('leaves the original archive untouched when dpkg-deb rejects the payload', () => {
    const directory = temporaryDirectory()
    const deb = join(directory, 'package.deb')
    writeFileSync(deb, 'ORIGINAL')
    expect(() => {
      installDebianDocFiles({
        deb,
        license: LICENSE,
        notices: NOTICES,
        temporaryRoot: directory,
        command: () => ({ status: 2, stderr: 'unable to read archive' }),
      })
    }).toThrow('desktop package: dpkg-deb --raw-extract exited 2: unable to read archive')
    expect(readFileSync(deb, 'utf8')).toBe('ORIGINAL')
  })

  it('reports a rebuild failure after extraction without replacing the package', () => {
    const directory = temporaryDirectory()
    const deb = join(directory, 'package.deb')
    writeFileSync(deb, 'ORIGINAL')
    expect(() => {
      installDebianDocFiles({
        deb,
        license: LICENSE,
        notices: NOTICES,
        temporaryRoot: directory,
        command: (_command, args) => args[0] === '--raw-extract' ? { status: 0, stderr: '' } : { status: 1, stderr: 'bad control' },
      })
    }).toThrow('dpkg-deb --root-owner-group exited 1: bad control')
    expect(readFileSync(deb, 'utf8')).toBe('ORIGINAL')
  })

  it('reads the repository license and third-party inventory', () => {
    const sources = readDebianDocSources(join(import.meta.dirname, '../../..'))
    expect(sources.license.startsWith('MIT License')).toBe(true)
    expect(sources.notices).toContain('# Third-Party Notices')
    expect(sources.notices).toContain('pnpm-lock.yaml')
  })
})
