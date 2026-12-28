// Manages the `tg serve` child process lifecycle and streams its JSON-lines events to views.ts.

import { atom, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { RendererRecord } from '../types'
import { exists, installFailure, installTgk, plainError, pluginData } from './install'
import { handleEvent, rendererDown, rendererUp, setCacheDirectory } from './views'
import {
  type ChildToken,
  attachChild,
  detachChild,
  isAttached,
  isChild,
  nextJob,
  perform,
  send,
  startOnLine,
  takeJobs,
} from './wire'
import { RENDERER_SHAPE, STOPPED } from './state'

const RENDERER = atom({ plugin: 'tgk', key: 'renderer' } as const, STOPPED, RENDERER_SHAPE)

const HELLO_MS = 8000
// Requires protocol 1.3+ for echoed layout cell bounds, intrinsic SVG sizing, and PNG frame fallback.
const PROTOCOL = { major: 1, minor: 3 }
const STDERR_KEPT = 600

type Settings = {
  tgPath: string
  background: string
  scheme?: 'dark' | 'light'
  motion: boolean
}

const settings: Settings = { tgPath: '', background: '', motion: true }

let starting: Promise<boolean> | undefined
let helloWaiters: Array<(failure: string | undefined) => void> = []
let helloArrived = false
let failure: string | undefined

export function configure(next: Partial<Settings>): void {
  Object.assign(settings, next)
}

export function failureOf(): string | undefined {
  return failure
}

/** Pre-installs tgk on load so it's ready before the first view, unless a custom tg path is set. */
export function installOnLoad($: EngineInterface): void {
  if (settings.tgPath.trim() === '') {
    void installTgk($)
  }
}

/** Runs the long-lived job loop inside `session.start` so renderer I/O isn't cancelled mid-render. */
export async function serveLine($: EngineInterface): Promise<void> {
  const loop = takeJobs()
  for (let job = await nextJob(loop); job !== undefined; job = await nextJob(loop)) {
    if (job.kind === 'start') {
      start($).then(job.done, () => job.done(false))
    } else {
      perform($, job)
    }
  }
}

export function ensureServer($: EngineInterface): Promise<boolean> {
  if (isAttached() && starting === undefined) {
    return Promise.resolve(true)
  }
  starting ??= (startOnLine() ?? start($)).finally(() => {
    starting = undefined
  })
  return starting
}

export async function sendTheme($: EngineInterface): Promise<void> {
  await send($, {
    op: 'theme',
    scheme: settings.scheme ?? null,
    background: /^#?[0-9a-fA-F]{6}$/.test(settings.background.trim()) ? settings.background.trim() : null,
    motion: settings.motion,
  })
}

async function setRenderer(
  $: EngineInterface,
  state: RendererRecord['state'],
  message?: string,
): Promise<void> {
  await update($, RENDERER, (record): RendererRecord => ({ ...record, state, message }))
}

async function fail($: EngineInterface, why: string): Promise<false> {
  failure = why
  await setRenderer($, 'failed', why)
  return false
}

async function start($: EngineInterface): Promise<boolean> {
  const data = await pluginData($)
  const cache = data === undefined ? undefined : `${data}/posters`
  const tg = await findTg($)
  if (tg === undefined) {
    return fail($, installFailure() ?? "Couldn't find the tg binary.")
  }
  if (settings.tgPath.trim() !== '' && !(await exists($, tg))) {
    return fail(
      $,
      `The "tg command" setting points to ${tg}, which doesn't exist. ` +
        'Update it to a valid path, or clear it to use the auto-installed copy.',
    )
  }
  const argv = cache === undefined ? [tg, 'serve'] : [tg, 'serve', '--cache', cache]
  let opened
  try {
    opened = await $.process.open({ argv })
  } catch (error) {
    return fail($, `Couldn't start ${tg}: ${plainError(error)}`)
  }
  attachChild(opened.token)
  if (cache !== undefined) {
    setCacheDirectory(cache)
  }
  await setRenderer($, 'starting')
  helloArrived = false
  const hello = new Promise<string | undefined>(resolve => {
    helloWaiters.push(resolve)
    $.clock.after(HELLO_MS, () => {
      if (!helloArrived) {
        resolve(`${tg} serve didn't respond within ${HELLO_MS / 1000} seconds.`)
      }
    })
  })
  void readLoop($, opened.token, tg)
  const why = await hello
  if (why !== undefined) {
    // Detach before closing so any trailing output from this doomed process is ignored.
    detachChild(opened.token)
    await $.process.close({ token: opened.token }).catch(() => undefined)
    return fail($, why)
  }
  return true
}

/** Resolves which `tg` binary to run: user setting, auto-installed copy, or PATH fallback. */
async function findTg($: EngineInterface): Promise<string | undefined> {
  const named = settings.tgPath.trim()
  if (named !== '') {
    return named.startsWith('~/') ? `${(await $.env.get('HOME')) ?? ''}${named.slice(1)}` : named
  }
  const installed = await installTgk($)
  if (installed !== undefined) {
    return installed
  }
  for (const dir of ((await $.env.get('PATH')) ?? '').split(':')) {
    if (dir !== '' && (await exists($, `${dir}/tg`))) {
      return `${dir}/tg`
    }
  }
  return undefined
}

async function readLoop($: EngineInterface, token: ChildToken, tg: string): Promise<void> {
  // Buffer chunks in an array because inline PNG frames can arrive across many reads.
  const pieces: string[] = []
  let stderr = ''
  let ended = 'the renderer stopped'
  for (;;) {
    let piece
    try {
      piece = await $.process.read({ token })
    } catch (error) {
      ended = `lost connection to the renderer: ${String(error)}`
      break
    }
    if ('exit' in piece) {
      const { code, signal } = piece.exit
      ended = signal !== null ? `the renderer was terminated (${signal})` : `the renderer exited with code ${code}`
      break
    }
    const text = 'text' in piece ? piece.text : ''
    if (piece.stream !== 'stdout') {
      stderr = (stderr + text).slice(-STDERR_KEPT)
      continue
    }
    let from = 0
    for (let newline = text.indexOf('\n'); newline >= 0; newline = text.indexOf('\n', from)) {
      pieces.push(text.slice(from, newline))
      from = newline + 1
      const line = pieces.splice(0).join('').trim()
      // Keep draining a detached process until it exits, but ignore its events.
      if (line === '' || !isChild(token)) {
        continue
      }
      let event: { event: string; view?: string; [field: string]: unknown }
      try {
        event = JSON.parse(line) as typeof event
      } catch {
        continue
      }
      if (event.event === 'hello') {
        await hello($, event, tg)
      } else {
        await handleEvent($, event).catch(error =>
          $.ui.log(`tgk: failed to handle renderer event: ${String(error)}`, { to: 'debug' }),
        )
      }
    }
    if (from < text.length) {
      pieces.push(text.slice(from))
    }
  }
  const current = isChild(token)
  detachChild(token)
  if (!current) {
    return
  }
  const said = stderr.trim().split('\n').slice(-3).join(' ').trim()
  const how = ended.replace(/^the renderer /, '')
  for (const waiter of helloWaiters.splice(0)) {
    waiter(`${tg} serve exited before becoming ready (${how})${said === '' ? '.' : `: ${said}`}`)
  }
  await rendererDown($, ended)
}

async function hello($: EngineInterface, event: { [field: string]: unknown }, tg: string): Promise<void> {
  helloArrived = true
  const protocol = String(event.protocol ?? '')
  const [major, minor] = protocol.split('.').map(Number)
  if (major !== PROTOCOL.major || !(Number(minor) >= PROTOCOL.minor)) {
    for (const waiter of helloWaiters.splice(0)) {
      waiter(
        `${tg} uses protocol ${protocol === '' ? 'unknown' : protocol}, but this plugin needs ` +
          `${PROTOCOL.major}.${PROTOCOL.minor}+ (any ${PROTOCOL.major}.x). Update tgk or the plugin.`,
      )
    }
    return
  }
  const cell = event.cell as { width: number; height: number } | undefined
  failure = undefined
  await sendTheme($)
  await setRenderer($, 'ready')
  await rendererUp($, cell ?? { width: 16, height: 34 })
  for (const waiter of helloWaiters.splice(0)) {
    waiter(undefined)
  }
}
