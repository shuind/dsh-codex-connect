import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  checkForOpenAICodexUpdate,
  compareOpenAICodexVersions,
  formatOpenAICodexDshRange,
  OPENAI_CODEX_GITHUB_LATEST_RELEASE_URL,
  OPENAI_CODEX_NPM_METADATA_URL,
  OPENAI_CODEX_PACKAGE_NAME,
  OPENAI_CODEX_RELEASE_PAGE_BASE,
  openAICodexGitHubRawPackageUrl,
  openAICodexNpmVersionUrl,
  parseOpenAICodexUpdateResult,
  parseOpenAICodexVersion,
  readInstalledDshVersion,
  resolveOpenAICodexPluginRoot,
  satisfiesOpenAICodexDshRange,
} from '../../src/platform/update/checker.ts'

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('Codex Connect update checker', () => {
  it('targets @shuind/dsh-codex-connect on npm with GitHub Releases fallback', () => {
    expect(OPENAI_CODEX_PACKAGE_NAME).toBe('@shuind/dsh-codex-connect')
    expect(OPENAI_CODEX_NPM_METADATA_URL).toBe('https://registry.npmjs.org/-/package/@shuind/dsh-codex-connect/dist-tags')
    expect(OPENAI_CODEX_GITHUB_LATEST_RELEASE_URL).toBe('https://api.github.com/repos/shuind/dsh-codex-connect/releases/latest')
    expect(OPENAI_CODEX_RELEASE_PAGE_BASE).toBe('https://github.com/shuind/dsh-codex-connect/releases/tag/v')
  })

  it('compares SemVer versions including prereleases and evaluates engines.dsh ranges', () => {
    expect(parseOpenAICodexVersion('0.2.0')).toEqual({ major: 0, minor: 2, patch: 0, prerelease: [] })
    expect(parseOpenAICodexVersion('v0.2.1')).toEqual({ major: 0, minor: 2, patch: 1, prerelease: [] })
    expect(parseOpenAICodexVersion('0.2.0-alpha.16')).toEqual({ major: 0, minor: 2, patch: 0, prerelease: ['alpha', 16] })
    expect(parseOpenAICodexVersion('not-a-version')).toBeUndefined()
    expect(compareOpenAICodexVersions('0.2.0', '0.2.0-alpha.16')).toBeGreaterThan(0)
    expect(compareOpenAICodexVersions('0.2.1', '0.2.0')).toBeGreaterThan(0)
    expect(compareOpenAICodexVersions('0.2.0', '0.2.0')).toBe(0)

    expect(satisfiesOpenAICodexDshRange('0.2.2-rc.5', '>=0.2.2-rc.1 <=0.2.2-rc.5')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.2.2-rc.5', '>=0.2.2-rc.1 <0.2.3')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.2.2-rc.5', '>=0.2.3')).toBe(false)
    expect(satisfiesOpenAICodexDshRange('0.2.3-rc.1', '>=0.2.2-rc.1 <0.2.3')).toBe(false)
    expect(satisfiesOpenAICodexDshRange('0.2.3', '>=0.2.2-rc.1 <=0.2.2-rc.5 || >=0.2.3 <0.3.0')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.2.2-rc.5', '^0.2.2-rc.1')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.1', '^0.2.2-rc.1')).toBe(false)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.1', '>=0.3.0-rc.1 <=0.3.0-rc.2')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.2', '>=0.3.0-rc.1 <=0.3.0-rc.2')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.3', '>=0.3.0-rc.1 <=0.3.0-rc.2')).toBe(false)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.1', '>=0.3.0-rc.1 <=0.3.0-rc.3')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.3', '>=0.3.0-rc.1 <=0.3.0-rc.3')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.4', '>=0.3.0-rc.1 <=0.3.0-rc.3')).toBe(false)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.1', '>=0.3.0-rc.1 <=0.3.0-rc.4')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.4', '>=0.3.0-rc.1 <=0.3.0-rc.4')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.5', '>=0.3.0-rc.1 <=0.3.0-rc.4')).toBe(false)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.1', '>=0.3.0-rc.1 <=0.3.0-rc.5')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.5', '>=0.3.0-rc.1 <=0.3.0-rc.5')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.6', '>=0.3.0-rc.1 <=0.3.0-rc.5')).toBe(false)
    expect(satisfiesOpenAICodexDshRange('0.4.0-rc.1', '0.4.0-rc.1')).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.3.0-rc.5', '0.4.0-rc.1')).toBe(false)
    expect(satisfiesOpenAICodexDshRange('0.4.0-rc.2', '0.4.0-rc.1')).toBe(false)
    expect(formatOpenAICodexDshRange('>=0.3.0-rc.1 <=0.3.0-rc.5')).toBe('0.3.0-rc.1–0.3.0-rc.5')
    expect(formatOpenAICodexDshRange('>=0.3.0-rc.1 <=0.3.0-rc.4')).toBe('0.3.0-rc.1–0.3.0-rc.4')
    expect(formatOpenAICodexDshRange('>=0.3.0-rc.1 <=0.3.0-rc.1')).toBe('0.3.0-rc.1')
    expect(formatOpenAICodexDshRange('>=0.2.3 <0.3.0')).toBe('>=0.2.3 <0.3.0')
    expect(satisfiesOpenAICodexDshRange('0.2.2-rc.5', 'invalid range')).toBeUndefined()
    expect(satisfiesOpenAICodexDshRange('invalid', '>=0.2.2')).toBeUndefined()
  })

  it('prefers npm dist-tags and verifies DSH compatibility from npm version metadata', async () => {
    const fetchMock = vi.fn(async (url: string): Promise<Response> => {
      if (url === OPENAI_CODEX_NPM_METADATA_URL) return json({ latest: '0.2.1' })
      expect(url).toBe(openAICodexNpmVersionUrl('0.2.1'))
      return json({ engines: { dsh: '>=0.2.2-rc.1 <=0.2.2-rc.5' } })
    })
    const result = await checkForOpenAICodexUpdate({
      currentVersion: '0.2.0',
      dshVersion: '0.2.2-rc.5',
      fetchImpl: fetchMock,
    })
    expect(result).toEqual({
      status: 'update-available',
      currentVersion: '0.2.0',
      latestVersion: '0.2.1',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.1',
      dshVersion: '0.2.2-rc.5',
      requiredDsh: '>=0.2.2-rc.1 <=0.2.2-rc.5',
      dshCompatible: true,
    })
    expect(parseOpenAICodexUpdateResult(result)).toEqual(result)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('flags an incompatible update when the remote engines.dsh range excludes the current DSH version', async () => {
    const fetchMock = vi.fn(async (url: string): Promise<Response> => {
      if (url === OPENAI_CODEX_NPM_METADATA_URL) return json({ error: 'Not found' }, 404)
      if (url === OPENAI_CODEX_GITHUB_LATEST_RELEASE_URL) return json({ tag_name: 'v0.3.0' })
      expect(url).toBe(openAICodexGitHubRawPackageUrl('0.3.0'))
      return json({ engines: { dsh: '>=0.2.3 <0.3.0' } })
    })
    const result = await checkForOpenAICodexUpdate({
      currentVersion: '0.2.0',
      dshVersion: '0.2.2-rc.5',
      fetchImpl: fetchMock,
    })
    expect(result).toEqual({
      status: 'update-available',
      currentVersion: '0.2.0',
      latestVersion: '0.3.0',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.3.0',
      dshVersion: '0.2.2-rc.5',
      requiredDsh: '>=0.2.3 <0.3.0',
      dshCompatible: false,
    })
    expect(parseOpenAICodexUpdateResult(result)).toEqual(result)
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('falls back to GitHub Releases and degrades gracefully when remote engines.dsh is unavailable', async () => {
    const fetchMock = vi.fn(async (url: string): Promise<Response> => {
      if (url === OPENAI_CODEX_NPM_METADATA_URL) return json({ error: 'Not found' }, 404)
      if (url === OPENAI_CODEX_GITHUB_LATEST_RELEASE_URL) {
        return json({ tag_name: 'v0.2.2', html_url: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.2' })
      }
      expect(url).toBe(openAICodexGitHubRawPackageUrl('0.2.2'))
      return json({ error: 'Not found' }, 404)
    })
    const result = await checkForOpenAICodexUpdate({
      currentVersion: '0.2.0',
      dshVersion: '0.2.2-rc.5',
      fetchImpl: fetchMock,
    })
    expect(result).toEqual({
      status: 'update-available',
      currentVersion: '0.2.0',
      latestVersion: '0.2.2',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.2',
    })
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('reports up-to-date when npm or GitHub reports the current or older version', async () => {
    const fromNpm = await checkForOpenAICodexUpdate({
      currentVersion: '0.2.0',
      fetchImpl: vi.fn(async () => json({ latest: '0.2.0' })),
    })
    expect(fromNpm).toEqual({ status: 'up-to-date', currentVersion: '0.2.0', latestVersion: '0.2.0' })

    const fromGitHub = await checkForOpenAICodexUpdate({
      currentVersion: '0.2.0',
      fetchImpl: vi.fn(async (url: string) => url === OPENAI_CODEX_NPM_METADATA_URL
        ? Promise.reject(new Error('network down'))
        : json({ tag_name: 'v0.2.0' })),
    })
    expect(fromGitHub).toEqual({ status: 'up-to-date', currentVersion: '0.2.0', latestVersion: '0.2.0' })
  })

  it('reports unavailable when both npm and GitHub fail or return invalid payloads', async () => {
    const bothDown = await checkForOpenAICodexUpdate({
      currentVersion: '0.2.0',
      fetchImpl: vi.fn(async () => json({ error: 'unavailable' }, 503)),
    })
    expect(bothDown).toEqual({ status: 'unavailable', currentVersion: '0.2.0', reason: 'registry-unavailable' })

    const invalid = await checkForOpenAICodexUpdate({
      currentVersion: '0.2.0',
      fetchImpl: vi.fn(async () => json({ unexpected: true })),
    })
    expect(invalid).toEqual({ status: 'unavailable', currentVersion: '0.2.0', reason: 'invalid-registry-response' })

    const badCurrent = await checkForOpenAICodexUpdate({
      currentVersion: 'invalid',
      fetchImpl: vi.fn(),
    })
    expect(badCurrent).toEqual({ status: 'unavailable', currentVersion: 'invalid', reason: 'invalid-current-version' })
  })

  it('rejects untrusted release URLs and malformed compatibility metadata in parseOpenAICodexUpdateResult', () => {
    expect(parseOpenAICodexUpdateResult({
      status: 'update-available',
      currentVersion: '0.2.0',
      latestVersion: '0.2.1',
      releaseUrl: 'https://evil.example/v0.2.1',
    })).toBeUndefined()
    expect(parseOpenAICodexUpdateResult({
      status: 'update-available',
      currentVersion: '0.2.1',
      latestVersion: '0.2.0',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.0',
    })).toBeUndefined()
    expect(parseOpenAICodexUpdateResult({
      status: 'update-available',
      currentVersion: '0.2.0',
      latestVersion: '0.2.1',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.1',
      dshCompatible: false,
    })).toBeUndefined()
    expect(parseOpenAICodexUpdateResult({
      status: 'update-available',
      currentVersion: '0.2.0',
      latestVersion: '0.2.1',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.1',
      requiredDsh: '>=0.3.0-rc.1 <=0.3.0-rc.4',
    })).toEqual({
      status: 'update-available',
      currentVersion: '0.2.0',
      latestVersion: '0.2.1',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.1',
      requiredDsh: '>=0.3.0-rc.1 <=0.3.0-rc.4',
    })
  })

  it('keeps requiredDsh when the installed DSH version cannot be detected and skips lookup on null', async () => {
    const fetchMock = vi.fn(async (url: string): Promise<Response> => {
      if (url === OPENAI_CODEX_NPM_METADATA_URL) return json({ latest: '0.2.12' })
      expect(url).toBe(openAICodexNpmVersionUrl('0.2.12'))
      return json({ engines: { dsh: '>=0.3.0-rc.1 <=0.3.0-rc.4' } })
    })
    await expect(checkForOpenAICodexUpdate({
      currentVersion: '0.2.11',
      dshVersion: 'invalid',
      fetchImpl: fetchMock,
    })).resolves.toEqual({
      status: 'update-available',
      currentVersion: '0.2.11',
      latestVersion: '0.2.12',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.12',
      requiredDsh: '>=0.3.0-rc.1 <=0.3.0-rc.4',
    })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const skippedFetch = vi.fn(async (url: string): Promise<Response> => {
      expect(url).toBe(OPENAI_CODEX_NPM_METADATA_URL)
      return json({ latest: '0.2.12' })
    })
    await expect(checkForOpenAICodexUpdate({
      currentVersion: '0.2.11',
      dshVersion: null,
      fetchImpl: skippedFetch,
    })).resolves.toEqual({
      status: 'update-available',
      currentVersion: '0.2.11',
      latestVersion: '0.2.12',
      releaseUrl: 'https://github.com/shuind/dsh-codex-connect/releases/tag/v0.2.12',
    })
    expect(skippedFetch).toHaveBeenCalledTimes(1)
  })

  it('advertises only verified DSH releases in the package and update banner', async () => {
    const { engines, peerDependencies } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'))
    expect(formatOpenAICodexDshRange(engines.dsh)).toBe('0.4.0-rc.1–0.4.0-rc.2')
    expect(satisfiesOpenAICodexDshRange('0.4.0-rc.1', engines.dsh)).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.4.0-rc.2', engines.dsh)).toBe(true)
    expect(satisfiesOpenAICodexDshRange('0.4.0-rc.3', engines.dsh)).toBe(false)
    for (const [name, range] of Object.entries(peerDependencies)) {
      if (name.startsWith('@deepseek-ai/dsh-')) expect(range, name).toBe(engines.dsh)
    }
  })

  it('resolves the plugin root and installed DSH version from both source and bundled lib layouts', async () => {
    expect(await readInstalledDshVersion()).toBe('0.4.0-rc.2')

    const root = await mkdtemp(join(tmpdir(), 'codex-connect-update-root-'))
    try {
      const pluginDir = join(root, 'node_modules', '@shuind', 'dsh-codex-connect')
      const bundledLibDir = join(pluginDir, 'lib')
      const sourceUpdateDir = join(pluginDir, 'src', 'platform', 'update')
      const dshLlmDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-llm')
      await mkdir(bundledLibDir, { recursive: true })
      await mkdir(sourceUpdateDir, { recursive: true })
      await mkdir(dshLlmDir, { recursive: true })
      await writeFile(join(pluginDir, 'package.json'), JSON.stringify({ name: OPENAI_CODEX_PACKAGE_NAME, version: '0.2.0' }))
      await writeFile(join(dshLlmDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-llm', version: '0.2.2-rc.5' }))

      const fromBundled = await resolveOpenAICodexPluginRoot(bundledLibDir)
      const fromSource = await resolveOpenAICodexPluginRoot(sourceUpdateDir)
      expect(fromBundled).toBe(pluginDir)
      expect(fromSource).toBe(pluginDir)
      expect(await readInstalledDshVersion(fromBundled)).toBe('0.2.2-rc.5')

      const desktopProfilePlugin = join(root, 'profile', 'node_modules', '@shuind', 'dsh-codex-connect')
      const desktopResources = join(root, 'electron-resources')
      const desktopDshDir = join(desktopResources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
      await mkdir(desktopProfilePlugin, { recursive: true })
      await mkdir(desktopDshDir, { recursive: true })
      await writeFile(join(desktopDshDir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.2.2-rc.5' }))
      expect(await readInstalledDshVersion(desktopProfilePlugin)).toBeUndefined()
      expect(await readInstalledDshVersion(desktopProfilePlugin, { resourcesPath: desktopResources })).toBe('0.2.2-rc.5')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
