// Full-screen interactive pane: renders an expanded view with browser controls (for pages),
// a bottom status/dialog bar, and pointer/keyboard/scroll forwarding via pointer.tsx.

import { atom, read, update } from 'claude-code'
import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'

import type { FullRecord, ViewKind, ViewRecord } from '../types'
import { type Cells, KIND_NAMES, type Wanted, isPage, keepsOwnSize } from './specs'
import { FULL_KEY, PANE, input, letGo, mount, moveView, place, sourceOf, specOf, want } from './views'
import { ensureServer } from './server'
import { FULL_SHAPE, NO_FULL, UNKNOWN_VIEW, VIEW_SHAPE } from './state'
import { later } from './wire'

const VIEWS = { plugin: 'tgk', key: 'views' } as const
const FULL = atom({ plugin: 'tgk', key: 'full' } as const, NO_FULL, FULL_SHAPE)

// Minimum dock width so the transcript keeps most of the screen if Claude Code docks the pane.
const DOCK_COLUMNS = 24
// Wait past the brief dock transition during close before showing the "click to return" message.
const ASIDE_SETTLE_MS = 400

let aside: { settled: boolean } | undefined
let clientProps: { columns: number; input: boolean } | undefined

const ZOOM_LEVELS = [0.3, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]

function zoomStep(zoom: number, step: number): number {
  if (step === 0) {
    return 1
  }
  const at = ZOOM_LEVELS.findIndex(level => level >= zoom - 0.001)
  const index = Math.min(ZOOM_LEVELS.length - 1, Math.max(0, (at < 0 ? ZOOM_LEVELS.length - 1 : at) + step))
  return ZOOM_LEVELS[index] ?? 1
}

let taken = 0
let showing: string | undefined

async function patchFull($: EngineInterface, fields: Partial<FullRecord>): Promise<void> {
  await update($, FULL, full => (full === null ? null : { ...full, ...fields }))
}

async function shown($: EngineInterface): Promise<string | undefined> {
  showing ??= (await read($, FULL))?.view
  return showing
}

async function zoomBy($: EngineInterface, id: string, zoom: number, step: number): Promise<void> {
  await input($, id, { op: 'zoom', level: zoomStep(zoom, step) })
}

export async function openFull($: EngineInterface, id: string, wanted: Wanted): Promise<void> {
  const before = await shown($)
  if (before !== undefined && before !== id) {
    await place($, before, 'inline')
  }
  taken = 0
  showing = id
  await moveView($, id, 'full')
  await update($, FULL, () => ({ view: id }))
  const title = wanted.title ?? KIND_NAMES[wanted.kind]
  // Open the pane immediately while inside the user's button press, before starting the renderer.
  const opened = await $.ui
    .open({ id: PANE, title, placement: 'full', closeOnEscape: true, columns: DOCK_COLUMNS })
    .catch(error => {
      $.ui.log(`tgk: couldn't open full-screen pane: ${String(error)}`, { to: 'debug' })
      return undefined
    })
  if (opened?.isPlaced !== true) {
    await closedFull($)
    return
  }
  if (await ensureServer($)) {
    await place($, id, 'full')
  }
}

export async function closedFull($: EngineInterface): Promise<void> {
  const view = await shown($)
  showing = undefined
  aside = undefined
  if (view !== undefined) {
    await moveView($, view, 'inline')
  }
  await update($, FULL, () => null)
  if (view !== undefined) {
    await place($, view, 'inline')
  }
}

export async function drawFull($: EngineInterface, e: RenderInput<'Pane'>): Promise<RenderElement> {
  if (e.props.placement !== 'full') {
    return drawAside($, e)
  }
  aside = undefined
  const table = $.ui.resolve(e)
  const { Box, Text, Image } = table
  const Client = 'Client' in table ? table.Client : undefined
  const full = await read($, FULL)
  const known = full === null ? undefined : specOf(full.view)
  if (full === null || known === undefined) {
    return <Text dimColor>Nothing to show. Press Esc to close.</Text>
  }
  const record = await read($, atom({ ...VIEWS, id: full.view }, UNKNOWN_VIEW, VIEW_SHAPE))
  const width = e.props.bodyColumns
  const page = isPage(known.kind)
  const header = page ? 1 : 0
  const footer = 1
  const stage: Cells = {
    cols: Math.max(8, width),
    rows: Math.max(4, e.props.scroll.bodyRows - header - footer),
  }
  await want($, full.view, known.spec, known.kind, 'full', stage)
  const cells: Cells = record.full ?? stage
  await mount($, full.view, 'full', e.requestId, FULL_KEY, cells)
  const source = await sourceOf($, full.view, record, cells)
  const picture = (
    <Image key={FULL_KEY} source={source} columns={cells.cols} rows={cells.rows} alt={record.title ?? 'tgk view'} />
  )
  // Images and SVGs are centered on the stage rather than filling it, so pointer coords wouldn't align.
  const ownSize = keepsOwnSize(known.kind)
  const interactive = !ownSize
  clientProps = { columns: width, input: interactive }
  // Use width="100%" so the pointer overlay stays flush if the pane briefly resizes during close.
  return (
    <Box flexDirection="column" width="100%">
      {page ? pageControls($, e, full.view, record) : null}
      <Box
        key="tgk-stage"
        width="100%"
        height={stage.rows}
        justifyContent={ownSize ? 'center' : 'flex-start'}
        alignItems={ownSize ? 'center' : 'flex-start'}
      >
        {picture}
        {Client !== undefined ? (
          <Box position="absolute" top={0} left={0} width="100%" height={stage.rows}>
            <Client
              key={`tgk-input-${full.view}`}
              module="./pointer.tsx"
              width="100%"
              height={stage.rows}
              props={{ view: full.view, ack: taken, ...clientProps }}
              autoFocus={interactive ? true : undefined}
            />
          </Box>
        ) : null}
      </Box>
      {statusLine($, e, full, known.kind, record, width)}
    </Box>
  )
}

// When Claude Code docks the pane aside (briefly while closing, or while showing a prompt),
// render nothing at first to avoid flicker, then show a simple click-to-return placeholder.
function drawAside($: EngineInterface, e: RenderInput<'Pane'>): RenderElement {
  const { Box, Text } = $.ui.resolve(e)
  const view = showing
  if (view !== undefined) {
    letGo(view, 'full')
  }
  if (aside === undefined) {
    const wait = { settled: false }
    aside = wait
    later($, ASIDE_SETTLE_MS, () => {
      wait.settled = true
      return aside === wait
    })
  }
  const kind = view === undefined ? undefined : specOf(view)?.kind
  if (!aside.settled || kind === undefined) {
    return <Box />
  }
  return (
    <Box flexDirection="column" width={e.props.bodyColumns}>
      <Text wrap="truncate-end">
        <Text color="claude">◆ </Text>
        <Text bold>{KIND_NAMES[kind]}</Text>
      </Text>
      <Text dimColor wrap="wrap">
        Click to return to full screen.
      </Text>
    </Box>
  )
}

function pageControls(
  $: EngineInterface,
  e: RenderInput<'Pane'>,
  view: string,
  record: ViewRecord,
): RenderElement {
  const { Box, Text, Button, Link } = $.ui.resolve(e)
  const { url, back, forward, loading } = record
  const zoom = record.zoom ?? 1
  return (
    <Box flexDirection="row" width={e.props.bodyColumns} gap={1}>
      <Button key="tgk-back" plain label="‹" onPress={() => input($, view, { op: 'history', delta: -1 })}>
        <Text dimColor={back !== true}>‹ back</Text>
      </Button>
      <Button key="tgk-forward" plain label="›" onPress={() => input($, view, { op: 'history', delta: 1 })}>
        <Text dimColor={forward !== true}>forward ›</Text>
      </Button>
      <Button
        key="tgk-reload"
        plain
        label={loading === true ? 'stop' : 'reload'}
        onPress={() => input($, view, { op: loading === true ? 'stop' : 'reload' })}
      >
        <Text>{loading === true ? '✕ stop' : '⟳ reload'}</Text>
      </Button>
      <Box flexGrow={1}>
        <Text dimColor wrap="truncate-middle">
          {url ?? ''}
        </Text>
      </Box>
      <Button key="tgk-zoom-out" plain label="zoom out" onPress={() => zoomBy($, view, zoom, -1)}>
        <Text>−</Text>
      </Button>
      <Button key="tgk-zoom-reset" plain label="actual size" onPress={() => zoomBy($, view, zoom, 0)}>
        <Text dimColor>{Math.round(zoom * 100)}%</Text>
      </Button>
      <Button key="tgk-zoom-in" plain label="zoom in" onPress={() => zoomBy($, view, zoom, 1)}>
        <Text>+</Text>
      </Button>
      {url !== undefined && /^https?:/.test(url) ? <Link href={url}>↗ browser</Link> : null}
    </Box>
  )
}

function statusLine(
  $: EngineInterface,
  e: RenderInput<'Pane'>,
  full: FullRecord,
  kind: ViewKind,
  record: ViewRecord,
  width: number,
): RenderElement {
  const { Box, Text, Button } = $.ui.resolve(e)
  const view = full.view
  if (full.dialog !== undefined) {
    const dialog = full.dialog
    return (
      <Box flexDirection="row" gap={1} width={width}>
        <Text wrap="truncate-end">
          <Text color="claude">◆ </Text>
          {dialog.message}
          {dialog.kind === 'prompt' ? <Text bold> {full.answer ?? ''}▏</Text> : null}
        </Text>
        <Button key="tgk-dialog-ok" label="OK" variant="primary" onPress={() => answerDialog($, full, true)} />
        {dialog.kind !== 'alert' ? (
          <Button key="tgk-dialog-cancel" label="Cancel" onPress={() => answerDialog($, full, false)} />
        ) : null}
      </Box>
    )
  }
  if (full.menu !== undefined) {
    const pick = (item: number | null) => async () => {
      await patchFull($, { menu: undefined })
      await input($, view, { op: 'menu', item })
    }
    return (
      <Box flexDirection="row" gap={1} width={width} overflowX="scroll">
        {full.menu
          .filter(choice => choice.enabled)
          .map(choice => (
            <Button key={`tgk-menu-${choice.id}`} label={choice.label} plain onPress={pick(choice.id)}>
              <Text bold={choice.selected}>{choice.label}</Text>
            </Button>
          ))}
        <Button key="tgk-menu-cancel" label="Cancel" onPress={pick(null)} />
      </Box>
    )
  }
  const { natural, fullShown, error } = record
  const scale =
    natural !== undefined && fullShown !== undefined && fullShown.width < natural.width
      ? ` · shown at ${Math.round((fullShown.width / natural.width) * 100)}%`
      : ''
  const hint =
    keepsOwnSize(kind)
      ? natural === undefined
        ? ''
        : `${natural.width}×${natural.height}${scale} · Esc to return`
      : kind === 'chart'
        ? 'Hover, click, or drag the chart · Esc to return'
        : 'Click, scroll, or type in the page · Esc to return'
  const text = full.hover ?? (error !== undefined ? `✗ ${error}` : hint)
  return (
    <Box width={width}>
      <Text dimColor={full.hover === undefined && error === undefined} color={full.hover === undefined && error !== undefined ? 'error' : undefined} wrap="truncate-end">
        {text}
      </Text>
    </Box>
  )
}

export async function fullMessage(
  $: EngineInterface,
  data: unknown,
): Promise<{ props?: unknown }> {
  const posted = data as {
    view?: string
    events?: Array<{
      seq: number
      kind: 'pointer' | 'key'
      type?: string
      x?: number
      y?: number
      button?: string
      shift?: boolean
      alt?: boolean
      ctrl?: boolean
      meta?: boolean
      key?: string
    }>
  }
  const view = await shown($)
  if (view === undefined || posted.view !== view) {
    return {}
  }
  for (const event of posted.events ?? []) {
    if (typeof event.seq !== 'number' || event.seq <= taken) {
      continue
    }
    taken = event.seq
    if (event.kind === 'pointer') {
      const kind =
        event.type === 'down' ? 'press' : event.type === 'up' ? 'release' : event.type === 'leave' ? 'leave' : 'move'
      await input($, view, {
        op: 'pointer',
        kind,
        x: event.x ?? 0,
        y: event.y ?? 0,
        button: event.button ?? 'left',
        shift: event.shift === true,
        alt: event.alt === true,
        ctrl: event.ctrl === true,
      })
    } else if (typeof event.key === 'string' && !(await dialogKey($, event)) && !(await shortcut($, view, event))) {
      await input($, view, {
        op: 'key',
        key: event.key,
        ctrl: event.ctrl === true,
        shift: event.shift === true,
        meta: event.meta === true,
      })
    }
  }
  return { props: { view, ack: taken, ...clientProps } }
}

const SPECIAL_KEYS = new Set([
  'up', 'down', 'left', 'right', 'home', 'end', 'pageup', 'pagedown', 'tab', 'escape', 'delete',
  'insert',
])

async function answerDialog($: EngineInterface, full: FullRecord, accept: boolean): Promise<void> {
  const text = full.dialog?.kind === 'prompt' ? (full.answer ?? '') : undefined
  await patchFull($, { dialog: undefined, answer: undefined })
  await input($, full.view, { op: 'dialog', accept, text })
}

async function dialogKey(
  $: EngineInterface,
  event: { key?: string; ctrl?: boolean; meta?: boolean },
): Promise<boolean> {
  const full = await read($, FULL)
  if (full?.dialog === undefined) {
    return false
  }
  const key = event.key ?? ''
  if (key === 'return' || key === 'enter') {
    await answerDialog($, full, true)
  } else if (full.dialog.kind === 'prompt' && event.ctrl !== true && event.meta !== true) {
    const answer = full.answer ?? ''
    if (key === 'backspace') {
      await patchFull($, { answer: [...answer].slice(0, -1).join('') })
    } else if (key === 'space') {
      await patchFull($, { answer: `${answer} ` })
    } else if (!SPECIAL_KEYS.has(key) && !/^f\d{1,2}$/.test(key)) {
      await patchFull($, { answer: answer + key })
    }
  }
  return true
}

async function shortcut(
  $: EngineInterface,
  view: string,
  event: { key?: string; ctrl?: boolean; meta?: boolean; shift?: boolean },
): Promise<boolean> {
  const key = event.key ?? ''
  if (event.meta === true && (key === 'left' || key === 'b')) {
    await input($, view, { op: 'history', delta: -1 })
    return true
  }
  if (event.meta === true && (key === 'right' || key === 'f')) {
    await input($, view, { op: 'history', delta: 1 })
    return true
  }
  if (key === 'f5' || (event.ctrl === true && key === 'r')) {
    await input($, view, { op: 'reload' })
    return true
  }
  if (event.ctrl === true && (key === '=' || key === '+' || key === '-' || key === '0')) {
    const record = await read($, atom({ ...VIEWS, id: view }, UNKNOWN_VIEW, VIEW_SHAPE))
    await zoomBy($, view, record.zoom ?? 1, key === '0' ? 0 : key === '-' ? -1 : 1)
    return true
  }
  return false
}

export async function fullScroll(
  $: EngineInterface,
  by: number,
  column: number | undefined,
  row: number | undefined,
): Promise<void> {
  const view = await shown($)
  if (view === undefined) {
    return
  }
  const known = specOf(view)
  const header = known !== undefined && isPage(known.kind) ? 1 : 0
  await input($, view, {
    op: 'wheel',
    x: (column ?? 0) + 0.5,
    y: (row ?? 0) - header + 0.5,
    dx: 0,
    dy: by,
  })
}
