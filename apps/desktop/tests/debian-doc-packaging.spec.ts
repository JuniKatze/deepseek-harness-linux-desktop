import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

const { install, sources } = vi.hoisted(() => ({
  install: vi.fn<(options: { deb: string; license: string; notices: string }) => void>(),
  sources: vi.fn((root: string) => ({ license: readFileSync(`${root}LICENSE`, 'utf8'), notices: '' })),
}))
vi.mock('../scripts/debian-doc-files.mjs', async importOriginal => ({
  ...await importOriginal<typeof import('../scripts/debian-doc-files.mjs')>(),
  installDebianDocFiles: install,
  readDebianDocSources: sources,
}))

const linuxEnvironment = {
  DSH_DESKTOP_APP_ID: 'io.github.junikatze.dsh-linux-desktop',
  DSH_DESKTOP_TARGET_PLATFORM: 'linux',
  DSH_DESKTOP_TARGET_ARCH: 'x64',
  DSH_DESKTOP_UNSIGNED: '1',
}

async function linuxConfig(): Promise<{ artifactBuildCompleted?: (artifact: { file: string }) => unknown }> {
  const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
  return createElectronBuilderConfig(linuxEnvironment, 'linux', 'x64')
}

describe('Debian documentation packaging hook', () => {
  it('rewrites every Debian artifact with the repository license and notices', async () => {
    const config = await linuxConfig()
    await config.artifactBuildCompleted?.({ file: '/artifacts/dsh-desktop-linux-1.0.0-linux-amd64-unsigned.deb' })
    expect(install).toHaveBeenCalledTimes(1)
    const call = install.mock.calls[0]![0]
    expect(call.deb).toBe('/artifacts/dsh-desktop-linux-1.0.0-linux-amd64-unsigned.deb')
    expect(call.license).toContain('MIT License')
    expect(sources).toHaveBeenCalledTimes(1)
  })

  it('ignores artifacts that are not Debian packages', async () => {
    install.mockClear()
    const config = await linuxConfig()
    await config.artifactBuildCompleted?.({ file: '/artifacts/linux-unpacked' })
    expect(install).not.toHaveBeenCalled()
  })

  it('leaves macOS and Windows artifacts on their existing hook', async () => {
    install.mockClear()
    const { createElectronBuilderConfig } = await import('../scripts/electron-builder-config.mjs')
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_APP_ID: 'com.example.installer',
      DSH_DESKTOP_TARGET_PLATFORM: 'darwin',
      DSH_DESKTOP_TARGET_ARCH: 'arm64',
      DSH_DESKTOP_UNSIGNED: '1',
    }, 'darwin', 'arm64')
    await config.artifactBuildCompleted?.({ file: '/artifacts/build.dmg' })
    expect(install).not.toHaveBeenCalled()
  })
})
