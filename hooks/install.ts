// Downloads and verifies the pinned tgk release package into the plugin's data folder.
// Shared across Claude Code sessions; stale versions are cleaned up after two weeks of
// inactivity once no process is still using them.

import { atom, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { RendererRecord } from '../types'
import { RENDERER_SHAPE, STOPPED } from './state'

const RENDERER = atom({ plugin: 'tgk', key: 'renderer' } as const, STOPPED, RENDERER_SHAPE)

// Keyed by `uname -sm`. Update both the version and SHA-256 digests from the release's
// SHA256SUMS when bumping tgk.
export const TGK_VERSION = '0.2.0'
type Package = { platform: string; extension: 'zip' | 'tar.gz'; sha256: string }
export const PACKAGES: Readonly<Record<string, Package>> = {
  'Darwin arm64': {
    platform: 'macos-arm64',
    extension: 'zip',
    sha256: '6f3d2fa253b29529174c060bc193767d280039ae42d11a9e31abdc7dedd35d44',
  },
  'Linux x86_64': {
    platform: 'linux-x86_64',
    extension: 'tar.gz',
    sha256: 'b2ec90f67a7fba18fb4f71813334d36d8ea070726868f2d1a15c0413aac9a02a',
  },
}

const RELEASES = 'https://github.com/terminal-graphics/tgk/releases/download'

const UNPACK_MS = 5 * 60_000
const LEFT_BEHIND_MS = 24 * 60 * 60_000
const KEEP_MS = 14 * 24 * 60 * 60_000

let installation: Promise<string | undefined> | undefined
let ended = false
let failure: string | undefined

export function installFailure(): string | undefined {
  return failure
}

export function isInstalling(): boolean {
  return installation !== undefined && !ended
}

/** Returns the installed `tg` path, kicking off a one-time download for this session if needed. */
export function installTgk($: EngineInterface): Promise<string | undefined> {
  installation ??= install($)
    .catch(error => {
      failure = `Couldn't install tgk: ${plainError(error).replace(/\.$/, '')}. Restart Claude Code to try again.`
      return undefined
    })
    .finally(() => {
      ended = true
    })
  return installation
}

async function install($: EngineInterface): Promise<string | undefined> {
  const data = await pluginData($)
  if (data === undefined) {
    throw new Error('no plugin data folder is available')
  }
  const home = `${data}/tgk`
  const tg = `${home}/${TGK_VERSION}/bin/tg`
  if (!(await exists($, tg))) {
    const system = await $.process.run(['uname', '-sm']).then(
      ran => ran.stdout.trim(),
      () => '',
    )
    const found = PACKAGES[system]
    if (found === undefined) {
      failure =
        `No prebuilt tgk package is available for ${system === '' ? 'this platform' : system}. ` +
        'Build tg from source (https://github.com/terminal-graphics/tgk#building-from-source) ' +
        'and set the plugin\'s "tg command" setting to its path.'
      return undefined
    }
    await fetchTgk($, home, found)
  }
  // Touch the version directory so newer plugin versions know it was recently used.
  await run($, ['touch', `${home}/${TGK_VERSION}`]).catch(() => undefined)
  void removeOld($, home)
  return tg
}

async function fetchTgk($: EngineInterface, home: string, { platform, extension, sha256 }: Package): Promise<void> {
  const name = `tgk-${TGK_VERSION}-${platform}`
  const installed = `${home}/${TGK_VERSION}`
  const work = `${home}/.download-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const archive = `${work}/${name}.${extension}`
  try {
    await setProgress($, 0)
    await download($, `${RELEASES}/v${TGK_VERSION}/${name}.${extension}`, archive)
    await setProgress($, undefined)
    const digest = platform.startsWith('macos') ? ['shasum', '-a', '256', archive] : ['sha256sum', archive]
    if ((await run($, digest)).split(/\s/)[0] !== sha256) {
      throw new Error(`${name}.${extension} failed SHA-256 verification (checksum doesn't match what this plugin expects)`)
    }
    const unpack = extension === 'zip' ? ['unzip', '-q', archive, '-d', work] : ['tar', '-xzf', archive, '-C', work]
    await run($, unpack, UNPACK_MS)
    // Leave an existing folder alone in case another session finished installing first.
    if (!(await exists($, installed))) {
      await run($, ['mv', `${work}/${name}`, installed])
    }
    if (!(await exists($, `${installed}/bin/tg`))) {
      throw new Error(`${installed} is missing bin/tg; remove that folder to reinstall cleanly`)
    }
  } finally {
    await run($, ['rm', '-rf', work], UNPACK_MS).catch(() => undefined)
    await update($, RENDERER, (record): RendererRecord =>
      record.state === 'installing' ? { ...record, state: 'stopped', message: undefined } : record,
    )
  }
}

async function download($: EngineInterface, url: string, file: string): Promise<void> {
  const curl = $.process.spawn({
    argv: [
      'curl',
      '--fail',
      '--location',
      '--retry',
      '2',
      '--connect-timeout',
      '30',
      // Abort if transfer stalls below 1 KB/s for a full minute.
      '--speed-limit',
      '1024',
      '--speed-time',
      '60',
      '--create-dirs',
      '--progress-bar',
      '--output',
      file,
      url,
    ],
  })
  let said = ''
  let shown = 0
  for await (const piece of curl) {
    said = (said + piece.text).slice(-2000)
    // curl's --progress-bar ends each update with a percentage like "####  45.2%".
    const percent = /(\d+(?:\.\d+)?)%\s*$/.exec(piece.text)?.[1]
    const progress = percent === undefined ? 0 : Math.floor(Number(percent))
    if (progress > shown) {
      shown = progress
      await setProgress($, progress)
    }
  }
  const { code, signal } = await curl.result
  if (code !== 0) {
    const why = said
      .split(/[\r\n]/)
      .map(line => line.trim())
      .filter(line => line.startsWith('curl:'))
      .pop()
      ?.replace(/^curl: (\(\d+\) )?/, '')
    const how = why ?? (signal !== null ? `curl was terminated (${signal})` : `curl exited with code ${code}`)
    throw new Error(`download failed for ${url}: ${how}`)
  }
}

async function setProgress($: EngineInterface, percent: number | undefined): Promise<void> {
  const message = percent === undefined ? 'installing tgk…' : `installing tgk · ${percent}%`
  await update($, RENDERER, (record): RendererRecord => ({ ...record, state: 'installing', message }))
}

async function removeOld($: EngineInterface, home: string): Promise<void> {
  const entries = await $.fs.list(home).catch(() => [])
  for (const entry of entries.filter(entry => entry.name !== TGK_VERSION)) {
    const path = `${home}/${entry.name}`
    // Directory listings don't include mtime; if stat fails, err on the side of keeping it.
    const age = await $.fs.stat(path).then(
      stat => Date.now() - stat.mtimeMs,
      () => 0,
    )
    const old = entry.name.startsWith('.download-')
      ? age > LEFT_BEHIND_MS
      : age > KEEP_MS && (await unused($, path))
    if (old) {
      await run($, ['rm', '-rf', path], UNPACK_MS).catch(() => undefined)
    }
  }
}

async function unused($: EngineInterface, path: string): Promise<boolean> {
  const pattern = `${path}/`.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
  const ran = await $.process.run(['pgrep', '-f', pattern]).catch(() => undefined)
  // pgrep returns 1 when no processes match, and >= 2 on error.
  return ran?.exitCode === 1
}

async function run($: EngineInterface, argv: string[], timeoutMs?: number): Promise<string> {
  const ran = await $.process.run(argv, timeoutMs === undefined ? undefined : { timeoutMs })
  if (ran.exitCode !== 0) {
    const said = (ran.stderr.trim() || ran.stdout.trim()).split('\n').pop()
    throw new Error(`${argv[0]} failed${said === undefined || said === '' ? '' : `: ${said}`}`)
  }
  return ran.stdout
}

export async function pluginData($: EngineInterface): Promise<string | undefined> {
  const env = await $.process.hookEnv().catch(() => ({}) as Record<string, string>)
  const data = env.CLAUDE_PLUGIN_DATA
  return data === undefined || data === '' ? undefined : data
}

export async function exists($: EngineInterface, path: string): Promise<boolean> {
  return $.fs.exists(path).catch(() => false)
}

/** Strips noisy wrapper prefixes (e.g. `Error: `, `$.process.run(...)`) from error messages. */
export function plainError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/^(?:\w*Error: )?(?:tgk: )?/, '').replace(/^\$\.process\.\w+\([^)]*\) /, '')
}
