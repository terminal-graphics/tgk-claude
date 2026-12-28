// Tracks live views, coordinates inline vs. full-screen sizing, pumps frames into
// Claude Code's Image components, and freezes inactive views to cap resource usage.
//
// Each view has one renderer instance that resizes as it moves between inline and full
// screen, so interactions (scrolling, zooming, navigation) carry back to the transcript.
// Frames use credit-based flow control: we blit a frame, ack it, and only grant the next
// credit while the view is visible. When a terminal can't read local shared memory or files
// (iTerm2, Herdr, tmux, SSH), we switch to inline PNG bytes.

import { atom, update } from 'claude-code'
import type { EngineInterface, ImageSource } from 'claude-code'

import type { FullRecord, Poster, RendererRecord, ViewKind, ViewRecord } from '../types'
import { type Cells, type Spec, failureText } from './specs'
import { later, send } from './wire'
import { FULL_SHAPE, NO_FULL, RENDERER_SHAPE, STOPPED, UNKNOWN_VIEW, VIEW_SHAPE } from './state'

const VIEWS = { plugin: 'tgk', key: 'views' } as const
const FULL = atom({ plugin: 'tgk', key: 'full' } as const, NO_FULL, FULL_SHAPE)
const RENDERER = atom({ plugin: 'tgk', key: 'renderer' } as const, STOPPED, RENDERER_SHAPE)

export const PANE = 'tgk'
export const INLINE_KEY = 'tgk-view'
export const FULL_KEY = 'tgk-full'

// 1x1 transparent PNG used as a placeholder before a view's first frame or poster arrives.
export const CLEAR: ImageSource = {
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=',
}

const BUSY_RETRY_MS = 16
// Delay while Claude Code probes whether the terminal can read local files.
const ASKING_RETRY_MS = 100
// Debounce in-place resizes long enough to skip transient widths when closing the full-screen pane.
const SIZE_SETTLE_MS = 250
// Stay safely under Claude Code's 120 blits/second cap.
const MAX_BLITS_PER_SECOND = 100
const IMAGE_BYTES = 2 * 1024 * 1024
const POSTERS_READ = 32
const POSTER_CHARS_READ = 32 * 1024 * 1024
// Matches Claude Code's error text when a terminal only accepts inline image bytes.
const BYTES_ONLY = /cannot read files|read no file|bytes still draw|png or rgba bytes/
const MAX_ERRORS = 12
const ERRORS_WRITTEN_MS = 500

type Place = 'inline' | 'full'
type Mount = { requestId: string; key: string; cols: number; rows: number }

type Entry = {
  id: string
  spec: Spec
  kind: ViewKind
  asked: { inline?: Cells; full?: Cells }
  mounts: { inline?: Mount; full?: Mount }
  place: Place
  onScreen: boolean
  seenAt: number
  open: boolean
  /** True for views created in this session (renders live); false for resumed history (stays paused). */
  born: boolean
  frozen: boolean
  sentActivity?: string
  sentCells?: Cells
  sizedFor?: Place
  settled: boolean
  failed?: string
  errors: string[]
  reported: number
  uncounted: number
  waiters: Array<() => void>
  snapshots: Map<number, (png: string | undefined) => void>
  creditPending: boolean
  starved: boolean
  denied?: string
  poster?: Poster
}

const entries = new Map<string, Entry>()

const sizesDue = new Set<Entry>()
let sizeWaitSince: number | undefined

const renderer = {
  ready: false,
  cell: { width: 16, height: 34 },
  cacheDirectory: '',
}

let bytesOnly = false
// Base64 poster cache for bytes-only terminals, keyed by file path and validated by mtime + size.
const postersRead = new Map<string, { written: string; png: string | null }>()
const blits: number[] = []
let nextSnapshot = 1

const policy = { liveViews: 6, liveMinutes: 10 }

// Keyed by `${viewId}-${cols}x${rows}`, matching tg serve's poster filenames.
const posters = new Map<string, Poster | null>()

export function setPolicy(liveViews: number, liveMinutes: number): void {
  policy.liveViews = Math.max(1, Math.round(liveViews))
  policy.liveMinutes = Math.max(0.5, liveMinutes)
}

export function cellSize(): { width: number; height: number } {
  return renderer.cell
}

export function setCacheDirectory(directory: string): void {
  renderer.cacheDirectory = directory
}

async function patchView(
  $: EngineInterface,
  id: string,
  patch: Partial<ViewRecord> | ((record: ViewRecord) => Partial<ViewRecord>),
): Promise<void> {
  await update($, atom({ ...VIEWS, id }, UNKNOWN_VIEW, VIEW_SHAPE), record => ({
    ...record,
    ...(typeof patch === 'function' ? patch(record) : patch),
  }))
}

/** Returns the cached poster for `cells` (if one exists) to show while live frames catch up. */
export async function sourceOf(
  $: EngineInterface,
  id: string,
  record: ViewRecord,
  cells: Cells,
): Promise<ImageSource> {
  const poster =
    record.poster !== undefined && sameCells(record.poster, cells) ? record.poster : await sizedPoster($, id, cells)
  if (poster === null) {
    return CLEAR
  }
  return bytesOnly ? await posterBytes($, poster) : { file: poster.file, format: 'png', generation: poster.generation }
}

async function posterBytes($: EngineInterface, poster: Poster): Promise<ImageSource> {
  const stat = await $.fs.stat(poster.file).catch(() => undefined)
  if (stat?.kind !== 'file') {
    return CLEAR
  }
  const written = `${stat.mtimeMs} ${stat.size}`
  let read = postersRead.get(poster.file)
  if (read?.written !== written) {
    let png: string | null = null
    if (stat.size <= IMAGE_BYTES) {
      // Read one extra byte so we catch files that grew past IMAGE_BYTES after stat.
      const bytes = await $.fs.read(poster.file, { as: 'bytes', length: IMAGE_BYTES + 1 }).catch(() => undefined)
      if (bytes === undefined) {
        return CLEAR
      }
      png = decodedLength(bytes.base64) <= IMAGE_BYTES ? bytes.base64 : null
    }
    read = { written, png }
    postersRead.delete(poster.file)
    postersRead.set(poster.file, read)
    let chars = 0
    for (const kept of postersRead.values()) {
      chars += kept.png?.length ?? 0
    }
    for (const [file, kept] of postersRead) {
      if (postersRead.size <= POSTERS_READ && chars <= POSTER_CHARS_READ) {
        break
      }
      postersRead.delete(file)
      chars -= kept.png?.length ?? 0
    }
  }
  return read.png === null ? CLEAR : { png: read.png }
}

function decodedLength(text: string): number {
  return (text.length / 4) * 3 - (text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0)
}

/** Switches frame and poster delivery to inline PNG bytes and forces cards to re-render. */
export async function useBytes($: EngineInterface, why: string): Promise<void> {
  if (!bytesOnly) {
    bytesOnly = true
    $.ui.log(`tgk: terminal only accepts inline image bytes (${why}); switching to PNG frames`, { to: 'debug' })
    $.ui.invalidate('ui.render')
  }
  if (renderer.ready) {
    await sendFrames($)
  }
}

function sendFrames($: EngineInterface): Promise<boolean> {
  return send($, { op: 'frames', as: 'png', limit: IMAGE_BYTES })
}

async function sizedPoster($: EngineInterface, id: string, cells: Cells): Promise<Poster | null> {
  const name = `${id}-${cells.cols}x${cells.rows}`
  const known = posters.get(name)
  if (known !== undefined || renderer.cacheDirectory === '') {
    return known ?? null
  }
  const file = `${renderer.cacheDirectory}/${name}.png`
  const found = (await $.fs.exists(file).catch(() => false)) ? { file, generation: 0, ...cells } : null
  posters.set(name, found)
  return found
}

function entryOf(id: string, spec: Spec, kind: ViewKind): Entry {
  let entry = entries.get(id)
  if (entry === undefined) {
    entry = {
      id,
      spec,
      kind,
      asked: {},
      mounts: {},
      place: 'inline',
      onScreen: true,
      seenAt: Date.now(),
      open: false,
      born: false,
      frozen: false,
      settled: false,
      errors: [],
      reported: 0,
      uncounted: 0,
      waiters: [],
      snapshots: new Map(),
      creditPending: false,
      starved: false,
    }
    entries.set(id, entry)
  }
  return entry
}

export function bear(id: string, spec: Spec, kind: ViewKind): void {
  const entry = entryOf(id, spec, kind)
  entry.spec = spec
  entry.kind = kind
  entry.born = true
}

const lastViewport = { cols: 100, rows: 40 }

export function noteViewport(cols: number, rows: number): void {
  lastViewport.cols = cols
  lastViewport.rows = rows
}

export function viewport(): { cols: number; rows: number } {
  return { ...lastViewport }
}

export async function launch($: EngineInterface, id: string, fallback: Cells): Promise<void> {
  const entry = entries.get(id)
  if (entry === undefined || entry.open || !renderer.ready || entry.frozen) {
    return
  }
  entry.asked.inline ??= fallback
  await openNow($, entry)
}

export function isBorn(id: string): boolean {
  return entries.get(id)?.born === true
}

// Records the desired size for `place`, ignoring off-screen inline renders (like the transcript
// briefly squeezed behind an open pane) so views don't thrash sizes unnecessarily.
export async function want(
  $: EngineInterface,
  id: string,
  spec: Spec,
  kind: ViewKind,
  place: Place,
  cells: Cells,
  onScreen?: boolean,
): Promise<void> {
  const entry = entryOf(id, spec, kind)
  if (place !== entry.place) {
    if (place === 'inline') {
      entry.asked.inline ??= cells
    }
    return
  }
  if (place === 'full' || (onScreen ?? entry.onScreen) || entry.asked[place] === undefined) {
    entry.asked[place] = cells
  }
  if (!renderer.ready || entry.frozen || !entry.born || entry.failed !== undefined) {
    return
  }
  if (!entry.open) {
    await openNow($, entry)
  } else {
    await syncSize($, entry)
  }
}

async function syncSize($: EngineInterface, entry: Entry): Promise<void> {
  const cells = entry.asked[entry.place]
  if (!entry.open || cells === undefined) {
    return
  }
  if (sameCells(entry.sentCells, cells)) {
    entry.sizedFor = entry.place
    return
  }
  // Resize immediately when switching between inline and full screen; debounce resizes within the same place.
  if (entry.sizedFor !== entry.place) {
    await sendSize($, entry)
    return
  }
  sizesDue.add(entry)
  const now = Date.now()
  if (sizeWaitSince === undefined || now - sizeWaitSince > 4 * SIZE_SETTLE_MS) {
    sizeWaitSince = now
    later($, SIZE_SETTLE_MS, () => {
      sizeWaitSince = undefined
      const due = [...sizesDue]
      sizesDue.clear()
      for (const one of due) {
        void sendSize($, one)
      }
    })
  }
}

async function sendSize($: EngineInterface, entry: Entry): Promise<void> {
  const cells = entry.asked[entry.place]
  if (entries.get(entry.id) !== entry || !entry.open || cells === undefined || sameCells(entry.sentCells, cells)) {
    return
  }
  entry.sentCells = cells
  entry.sizedFor = entry.place
  if (!(await send($, { op: 'resize', view: entry.id, cols: cells.cols, rows: cells.rows }))) {
    entry.sentCells = undefined
  }
}

async function openNow($: EngineInterface, entry: Entry): Promise<void> {
  const own = entry.asked[entry.place]
  const cells = own ?? entry.asked.inline
  if (cells === undefined) {
    return
  }
  entry.open = true
  entry.frozen = false
  entry.settled = false
  entry.starved = false
  entry.sentCells = cells
  entry.sizedFor = own !== undefined ? entry.place : 'inline'
  entry.sentActivity = activityOf(entry)
  $.ui.log(`tgk: opened view ${entry.id} (${cells.cols}×${cells.rows}, ${entry.sentActivity})`, {
    to: 'debug',
  })
  const opened = await send($, {
    op: 'open',
    view: entry.id,
    spec: entry.spec,
    cols: cells.cols,
    rows: cells.rows,
    activity: entry.sentActivity,
  })
  if (!opened) {
    entry.open = false
    entry.sentCells = undefined
    entry.sentActivity = undefined
    return
  }
  enforceLiveLimit($, entry.id)
}

export async function mount(
  $: EngineInterface,
  id: string,
  place: Place,
  requestId: string,
  key: string,
  cells: Cells,
): Promise<void> {
  const entry = entries.get(id)
  if (entry === undefined) {
    return
  }
  const before = entry.mounts[place]
  const moved =
    before === undefined ||
    before.requestId !== requestId ||
    before.key !== key ||
    !sameCells(before, cells)
  entry.mounts[place] = { requestId, key, cols: cells.cols, rows: cells.rows }
  if ((moved || entry.starved) && entry.open && place === entry.place && wantsFrames(entry)) {
    entry.starved = false
    if (!(await send($, { op: 'refresh', view: id })) || !(await send($, { op: 'credit', view: id }))) {
      entry.starved = true
    }
  }
}

export function letGo(id: string, place: Place): void {
  const entry = entries.get(id)
  if (entry !== undefined) {
    entry.mounts[place] = undefined
  }
}

export async function seen($: EngineInterface, id: string, onScreen: boolean): Promise<void> {
  const entry = entries.get(id)
  if (entry === undefined) {
    return
  }
  if (onScreen) {
    entry.seenAt = Date.now()
  }
  if (entry.onScreen === onScreen) {
    return
  }
  entry.onScreen = onScreen
  if (entry.open) {
    if (onScreen && entry.place === 'inline') {
      entry.starved = false
      await send($, { op: 'refresh', view: id })
      await send($, { op: 'credit', view: id })
    }
    await syncActivity($, entry)
  }
}

function wantsFrames(entry: Entry): boolean {
  return entry.place === 'full' || entry.onScreen
}

function activityOf(entry: Entry): string {
  if (entry.place === 'full') {
    return 'focused'
  }
  return entry.onScreen ? 'visible' : 'background'
}

async function syncActivity($: EngineInterface, entry: Entry): Promise<void> {
  const activity = activityOf(entry)
  if (entry.open && activity !== entry.sentActivity) {
    entry.sentActivity = activity
    $.ui.log(`tgk: view ${entry.id} activity -> ${activity}`, { to: 'debug' })
    if (!(await send($, { op: 'activity', view: entry.id, activity }))) {
      entry.sentActivity = undefined
    }
  }
}

function sameCells(a: Cells | undefined, b: Cells | undefined): boolean {
  return a !== undefined && b !== undefined && a.cols === b.cols && a.rows === b.rows
}

export async function rendererUp(
  $: EngineInterface,
  cell: { width: number; height: number },
): Promise<void> {
  renderer.ready = true
  renderer.cell = cell
  // Configure PNG frames before opening any view, since the first frame arrives automatically.
  if (bytesOnly) {
    await sendFrames($)
  }
  for (const entry of entries.values()) {
    entry.open = false
    entry.sentCells = undefined
    entry.sizedFor = undefined
    if (entry.born && !entry.frozen && entry.failed === undefined) {
      await openNow($, entry)
    }
  }
}

export async function rendererDown($: EngineInterface, why: string): Promise<void> {
  const wasReady = renderer.ready
  renderer.ready = false
  if (!wasReady) {
    return
  }
  for (const entry of entries.values()) {
    if (entry.open) {
      entry.open = false
      entry.frozen = true
      await patchView($, entry.id, { status: 'frozen', ...posterOf(entry) })
    }
    wake(entry)
  }
  await update($, RENDERER, (record): RendererRecord => ({ ...record, state: 'failed', message: why }))
}

function posterOf(entry: Entry): Partial<ViewRecord> {
  return entry.poster === undefined ? {} : { poster: entry.poster }
}

function wake(entry: Entry): void {
  const waiters = entry.waiters
  entry.waiters = []
  for (const waiter of waiters) {
    waiter()
  }
}

export type Outcome = { settled: boolean; failed?: string; errors: string[] }

/** Waits up to `ms` for the view to finish its initial render (or fail). */
export function settle($: EngineInterface, id: string, ms: number): Promise<Outcome> {
  const entry = entries.get(id)
  const outcome = (): Outcome => ({
    settled: entry?.settled === true,
    failed: entry?.failed,
    errors: entry?.errors.slice() ?? [],
  })
  if (entry === undefined || entry.settled || entry.failed !== undefined) {
    return Promise.resolve(outcome())
  }
  return new Promise(resolve => {
    const finish = () => resolve(outcome())
    entry.waiters.push(finish)
    $.clock.after(ms, finish)
  })
}

export function unsettle(id: string): void {
  const entry = entries.get(id)
  if (entry !== undefined) {
    entry.settled = false
  }
}

export function snapshot(
  $: EngineInterface,
  id: string,
  width: number,
  ms: number,
): Promise<string | undefined> {
  const entry = entries.get(id)
  if (entry === undefined || !entry.open) {
    return Promise.resolve(undefined)
  }
  const request = nextSnapshot
  nextSnapshot += 1
  return new Promise(resolve => {
    const finish = (png: string | undefined) => {
      entry.snapshots.delete(request)
      resolve(png)
    }
    entry.snapshots.set(request, finish)
    $.clock.after(ms, () => finish(undefined))
    void send($, { op: 'snapshot', view: id, request, width })
  })
}

export function errorCount(id: string): number {
  return entries.get(id)?.reported ?? 0
}

export function isOpen(id: string): boolean {
  return entries.get(id)?.open === true
}

type RendererEvent = { event: string; view?: string; [field: string]: unknown }

export async function handleEvent($: EngineInterface, event: RendererEvent): Promise<void> {
  if (event.view === undefined || event.view === null) {
    await rendererEvent($, event)
    return
  }
  const entry = entries.get(String(event.view))
  if (entry === undefined) {
    // Unknown view (e.g. left over from before a hot reload): reject frames and close it.
    if (event.event === 'frame') {
      await send($, { op: 'ack', view: event.view, frame: event.frame, shown: false })
      await send($, { op: 'close', view: event.view })
    }
    return
  }
  switch (event.event) {
    case 'frame':
      void pump($, entry, event)
      break
    case 'layout': {
      const cells = { cols: Number(event.cols), rows: Number(event.rows) }
      // Only apply layout responses that match the size we most recently sent, so stale
      // inline layouts arriving late don't overwrite full-screen dimensions.
      const place = sameCells(entry.sentCells, event.asked as Cells | undefined) ? entry.sizedFor : undefined
      const natural = event.natural as { width: number; height: number } | undefined
      const shown = event.shown as { width: number; height: number } | undefined
      await patchView($, entry.id, record => ({
        status: record.status === 'frozen' ? 'opening' : record.status,
        natural: natural ?? record.natural,
        ...(place === 'inline'
          ? { inline: cells, shrunk: typeof event.shrunk === 'boolean' ? event.shrunk : record.shrunk }
          : {}),
        ...(place === 'full' ? { full: cells, fullShown: shown ?? record.fullShown } : {}),
      }))
      break
    }
    case 'loaded':
      await patchView($, entry.id, { status: 'live', error: undefined })
      break
    case 'settled':
      entry.settled = true
      wake(entry)
      break
    case 'poster': {
      const poster: Poster = {
        file: String(event.file),
        generation: Number(event.generation),
        cols: Number(event.cols),
        rows: Number(event.rows),
      }
      entry.poster = poster
      posters.set(`${entry.id}-${poster.cols}x${poster.rows}`, poster)
      // Avoid churning state on every poster tick while live; only write when the size is new or once frozen.
      if (!entry.open) {
        await patchView($, entry.id, { poster })
      } else {
        await patchView($, entry.id, record =>
          record.poster !== undefined && sameCells(record.poster, poster) ? {} : { poster },
        )
      }
      break
    }
    case 'page': {
      const fields: Partial<ViewRecord> = {}
      if (typeof event.title === 'string') fields.title = event.title
      if (typeof event.url === 'string') fields.url = event.url
      if (typeof event.loading === 'boolean') fields.loading = event.loading
      if (typeof event.back === 'boolean') fields.back = event.back
      if (typeof event.forward === 'boolean') fields.forward = event.forward
      if (typeof event.zoom === 'number') fields.zoom = event.zoom
      await patchView($, entry.id, fields)
      break
    }
    case 'hover':
      await updateFull($, entry.id, full => ({
        ...full,
        hover: typeof event.link === 'string' ? event.link : typeof event.tooltip === 'string' ? event.tooltip : undefined,
      }))
      break
    case 'notice':
      await updateFull($, entry.id, full => ({ ...full, hover: String(event.text) }))
      break
    case 'console':
      if (event.level === 'error') {
        entry.reported += 1
        entry.errors.push(String(event.text).slice(0, 2000))
        entry.errors.splice(0, Math.max(0, entry.errors.length - MAX_ERRORS))
        countErrors($, entry)
      }
      break
    case 'dialog':
      await updateFull($, entry.id, full => ({
        ...full,
        dialog: {
          kind: event.kind === 'confirm' || event.kind === 'prompt' ? event.kind : 'alert',
          message: String(event.message ?? ''),
          default: typeof event.default === 'string' ? event.default : undefined,
        },
        answer: typeof event.default === 'string' ? event.default : '',
      }))
      break
    case 'menu':
      await updateFull($, entry.id, full => ({
        ...full,
        menu: (Array.isArray(event.items) ? event.items : []) as FullRecord['menu'],
      }))
      break
    case 'clipboard':
    case 'selection':
      if (typeof event.text === 'string' && event.text !== '') {
        await $.ui.copy({ text: event.text }).catch(() => undefined)
      }
      break
    case 'snapshot': {
      const finish = entry.snapshots.get(Number(event.request))
      finish?.(typeof event.png === 'string' ? event.png : undefined)
      break
    }
    case 'error':
      if (event.fatal === true) {
        entry.failed = failureText(String(event.cause ?? ''), String(event.message))
        entry.open = false
        wake(entry)
        await patchView($, entry.id, { status: 'failed', error: entry.failed, ...posterOf(entry) })
      }
      break
    case 'frozen':
      await patchView($, entry.id, { status: 'frozen', ...posterOf(entry) })
      break
    case 'closed':
      entries.delete(entry.id)
      break
    default:
      break
  }
}

// Coalesce console error updates so a broken animation loop doesn't flood state writes.
function countErrors($: EngineInterface, entry: Entry): void {
  entry.uncounted += 1
  if (entry.uncounted > 1) {
    return
  }
  $.clock.after(ERRORS_WRITTEN_MS, () => {
    const count = entry.uncounted
    entry.uncounted = 0
    const error = entry.errors.at(-1)?.slice(0, 300)
    void patchView($, entry.id, record => ({ errors: (record.errors ?? 0) + count, error }))
  })
}

async function rendererEvent($: EngineInterface, event: RendererEvent): Promise<void> {
  switch (event.event) {
    case 'theme':
      await update($, RENDERER, (record): RendererRecord => ({
        ...record,
        background: typeof event.background === 'string' ? event.background : record.background,
      }))
      break
    case 'ladybird':
      await update($, RENDERER, (record): RendererRecord => ({
        ...record,
        ladybird: event.ok === true,
        message: event.ok === true ? record.message : String(event.message ?? ''),
      }))
      break
    case 'cell': {
      const cell = event.cell as { width: number; height: number } | undefined
      if (cell !== undefined) {
        renderer.cell = cell
      }
      break
    }
    case 'error':
      $.ui.log(`tgk: ${String(event.message)}`, { to: 'debug' })
      break
    default:
      break
  }
}

async function updateFull(
  $: EngineInterface,
  id: string,
  change: (full: FullRecord) => FullRecord,
): Promise<void> {
  await update($, FULL, full => (full !== null && full.view === id ? change(full) : full))
}

async function pump($: EngineInterface, entry: Entry, event: RendererEvent): Promise<void> {
  const mounted = entry.mounts[entry.place]
  const cols = Number(event.cols)
  const rows = Number(event.rows)
  const shm = typeof event.png !== 'string'
  let fix: string | undefined
  let deny: string | undefined = 'view is not currently mounted at the frame size'
  if (mounted !== undefined && mounted.cols === cols && mounted.rows === rows) {
    try {
      const result = await $.ui.blit({
        requestId: mounted.requestId,
        key: mounted.key,
        source: shm
          ? {
              shm: String(event.shm),
              format: event.format === 'rgba' ? 'rgba' : 'rgb',
              width: Number(event.width),
              height: Number(event.height),
            }
          : { png: String(event.png) },
        columns: cols,
        rows,
      })
      deny = result.deny
      fix = result.fix
    } catch (error) {
      deny = String(error)
    }
  }
  const shown = deny === undefined
  // Claude Code surfaces transient blit rejections as strings; retry busy/probing states
  // and switch to inline PNG bytes if shared memory isn't supported.
  let wait: number | undefined
  if (deny === undefined) {
    blits.push(Date.now())
    entry.denied = undefined
    wait = paceOf()
  } else if (/last frames|a second/.test(deny)) {
    wait = BUSY_RETRY_MS
  } else if (/blit again/.test(deny)) {
    wait = ASKING_RETRY_MS
  } else if (shm && BYTES_ONLY.test(deny)) {
    entry.denied = deny
    await useBytes($, deny)
    wait = paceOf()
  } else {
    if (deny !== entry.denied) {
      $.ui.log(`tgk: skipped frame for view ${entry.id}${fix === undefined ? '' : ` (${fix})`}: ${deny}`, {
        to: 'debug',
      })
    }
    entry.denied = deny
  }
  const pace = wantsFrames(entry) ? wait : undefined
  entry.starved = pace === undefined
  await send($, { op: 'ack', view: entry.id, frame: event.frame, shown, credit: pace === 0 })
  if (pace !== undefined && pace > 0 && !entry.creditPending) {
    entry.creditPending = true
    $.clock.after(pace, () => {
      entry.creditPending = false
      void send($, { op: 'credit', view: entry.id })
    })
  }
}

function paceOf(): number {
  const now = Date.now()
  while (now - (blits[0] ?? now) > 1000) {
    blits.shift()
  }
  return blits.length >= MAX_BLITS_PER_SECOND ? Math.max(1, 1000 - (now - (blits[0] ?? now))) : 0
}

async function freeze($: EngineInterface, id: string): Promise<void> {
  const entry = entries.get(id)
  if (entry === undefined || !entry.open) {
    return
  }
  entry.open = false
  entry.frozen = true
  $.ui.log(`tgk: froze view ${id}`, { to: 'debug' })
  await send($, { op: 'freeze', view: id })
}

export async function dismiss($: EngineInterface, id: string): Promise<void> {
  const entry = entries.get(id)
  if (entry === undefined) {
    return
  }
  entries.delete(id)
  wake(entry)
  if (renderer.ready) {
    await send($, { op: 'close', view: id })
  }
}

export async function revive($: EngineInterface, id: string): Promise<void> {
  const entry = entries.get(id)
  if (entry === undefined || entry.open || !renderer.ready) {
    return
  }
  entry.frozen = false
  entry.failed = undefined
  entry.born = true
  entry.errors = []
  await patchView($, id, { status: 'opening', error: undefined, errors: 0 })
  await openNow($, entry)
}

function enforceLiveLimit($: EngineInterface, keep: string): void {
  // Decoded raster images don't hold a browser instance; SVGs do (rendered via Ladybird).
  const live = [...entries.values()].filter(entry => entry.open && entry.kind !== 'image')
  const excess = live.length - policy.liveViews
  if (excess <= 0) {
    return
  }
  const oldest = live
    .filter(entry => entry.id !== keep && entry.place === 'inline')
    .sort((a, b) => (a.onScreen === b.onScreen ? a.seenAt - b.seenAt : a.onScreen ? 1 : -1))
    .slice(0, excess)
  for (const entry of oldest) {
    void freeze($, entry.id)
  }
}

export async function sweep($: EngineInterface): Promise<void> {
  const limit = policy.liveMinutes * 60_000
  const now = Date.now()
  for (const entry of entries.values()) {
    if (entry.open && entry.place === 'inline' && !entry.onScreen && now - entry.seenAt > limit) {
      await freeze($, entry.id)
    }
  }
}

export function specOf(id: string): { spec: Spec; kind: ViewKind } | undefined {
  const entry = entries.get(id)
  return entry === undefined ? undefined : { spec: entry.spec, kind: entry.kind }
}

/** Switches a view between inline and full screen and sends its target size immediately. */
export async function moveView($: EngineInterface, id: string, where: Place): Promise<void> {
  const entry = entries.get(id)
  if (entry === undefined || entry.place === where) {
    return
  }
  entry.place = where
  entry.asked.full = undefined
  entry.mounts.full = undefined
  const sized = syncSize($, entry)
  if (where === 'full') {
    await patchView($, id, { full: undefined, fullShown: undefined })
  }
  await sized
}

export async function place($: EngineInterface, id: string, where: Place): Promise<void> {
  await moveView($, id, where)
  const entry = entries.get(id)
  if (entry === undefined) {
    return
  }
  if (!entry.open) {
    if (renderer.ready && (entry.frozen || entry.failed !== undefined || !entry.born)) {
      await revive($, id)
    }
    return
  }
  await syncSize($, entry)
  if (where === 'inline') {
    await send($, { op: 'refresh', view: id })
  }
  await syncActivity($, entry)
  await send($, { op: 'credit', view: id })
}

export async function input($: EngineInterface, id: string, request: Record<string, unknown>): Promise<void> {
  const entry = entries.get(id)
  if (entry?.open === true) {
    await send($, { ...request, view: id })
  }
}
