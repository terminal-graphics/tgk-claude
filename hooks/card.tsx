// Renders an inline view card (image + caption) inside the conversation transcript.

import { atom, read } from 'claude-code'
import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'

import type { RendererRecord, ViewRecord } from '../types'
import { type Cells, KIND_NAMES, type Wanted, inlineCells, keepsOwnSize } from './specs'
import {
  CLEAR,
  INLINE_KEY,
  cellSize,
  isBorn,
  letGo,
  mount,
  noteViewport,
  revive,
  seen,
  sourceOf,
  want,
} from './views'
import { openFull } from './full'
import { ensureServer } from './server'
import { RENDERER_SHAPE, STOPPED, UNKNOWN_VIEW, VIEW_SHAPE } from './state'

const VIEWS = { plugin: 'tgk', key: 'views' } as const
const RENDERER = atom({ plugin: 'tgk', key: 'renderer' } as const, STOPPED, RENDERER_SHAPE)

const INDENT = 2
const MARGIN = 1
const REPLY_INDENT = 2
const NARROW = 60

type CardSite = RenderInput<'ToolUse' | 'CommandOutput' | 'CodeBlock'>

export async function drawCard(
  $: EngineInterface,
  e: CardSite,
  id: string,
  wanted: Wanted,
  onScreen: boolean | undefined,
): Promise<RenderElement> {
  const { Box, Button, Image } = $.ui.resolve(e)
  const screenRows = e.viewport?.rows ?? 40
  // Code blocks are already indented by the reply container; tool and command rows aren't.
  const inReply = e.component === 'CodeBlock'
  const indent = inReply ? 0 : INDENT
  const columns = (e.viewport?.columns ?? 100) - (inReply ? REPLY_INDENT : 0)
  noteViewport(e.viewport?.columns ?? 100, screenRows)
  const [record, rendererRecord] = await Promise.all([
    read($, atom({ ...VIEWS, id }, UNKNOWN_VIEW, VIEW_SHAPE)),
    read($, RENDERER),
  ])
  const asked = inlineCells(
    wanted.kind,
    Math.max(8, columns - indent - MARGIN - 1),
    screenRows,
    cellSize(),
    wanted.height,
  )
  await want($, id, wanted.spec, wanted.kind, 'inline', asked, onScreen)
  if (onScreen !== undefined) {
    await seen($, id, onScreen)
  }
  // Images and SVGs wait for the renderer to report their intrinsic size so we don't reserve
  // a huge blank placeholder before knowing how big they actually are.
  const ownSize = keepsOwnSize(wanted.kind)
  const cells: Cells | undefined = record.inline ?? (ownSize ? undefined : asked)
  if (cells !== undefined) {
    await mount($, id, 'inline', e.requestId, INLINE_KEY, cells)
  } else {
    letGo(id, 'inline')
  }
  const born = isBorn(id)
  const source = cells === undefined ? CLEAR : await sourceOf($, id, record, cells)
  const failure = failureOf(record, rendererRecord, born)
  const status = failure !== undefined ? 'failed' : statusOf(record, born, source !== CLEAR)
  const installing =
    rendererRecord.state === 'installing' && status !== 'failed'
      ? (rendererRecord.message ?? 'installing tgk…')
      : undefined
  // An unscaled image/SVG has nothing extra to show full screen, so clicking it just wakes it in place.
  const wakesInPlace = ownSize && (status === 'asleep' || (status === 'still' && record.shrunk !== true))
  const clickable =
    status !== 'failed' && installing === undefined && (!ownSize || record.shrunk === true || wakesInPlace)
  const hint = !clickable
    ? ''
    : status === 'asleep' || wakesInPlace
      ? 'click to load'
      : ownSize
        ? 'click to enlarge'
        : 'click to expand'
  const picture =
    status === 'failed' || cells === undefined ? null : (
      <Image
        key={INLINE_KEY}
        source={source}
        columns={cells.cols}
        rows={cells.rows}
        alt={`${KIND_NAMES[wanted.kind]}: ${wanted.title ?? record.title ?? 'tgk view'}`}
      />
    )
  const open = () => openFull($, id, wanted)
  const wake = async () => {
    if (await ensureServer($)) {
      await revive($, id)
    }
  }
  const kindName = KIND_NAMES[wanted.kind].toLowerCase()
  const press = (content: RenderElement) => (
    <Button
      key={`tgk-card-${id}`}
      plain
      label={wakesInPlace ? `Load ${kindName}` : `Open ${kindName} full screen`}
      onPress={wakesInPlace ? wake : open}
    >
      <Box flexDirection="column">{content}</Box>
    </Button>
  )
  const card = picture === null ? null : clickable ? press(picture) : <Box marginLeft={1}>{picture}</Box>
  const width = captionWidth(cells?.cols ?? 0, columns - indent)
  const line = caption($, e, wanted, record, status, failure, installing, hint, width)
  return (
    <Box flexDirection="column" marginLeft={indent}>
      {card}
      {/* If there's no image mounted yet (e.g. a paused view with unknown size), make the caption clickable. */}
      {picture === null && clickable ? press(line) : line}
    </Box>
  )
}

function captionWidth(cols: number, room: number): number {
  return Math.max(cols + 1, Math.min(room - MARGIN, 72))
}

type Status = 'loading' | 'live' | 'still' | 'asleep' | 'failed'

function failureOf(record: ViewRecord, rendererRecord: RendererRecord, born: boolean): string | undefined {
  if (record.status === 'failed') {
    return record.error ?? 'Failed to render'
  }
  if (born && record.status === 'opening' && rendererRecord.state === 'failed') {
    return rendererRecord.message ?? 'The tgk renderer is not running'
  }
  return undefined
}

function statusOf(record: ViewRecord, born: boolean, hasPicture: boolean): Status {
  // Views from earlier conversations (or before a hot reload) stay paused until clicked.
  if (!born) return hasPicture ? 'still' : 'asleep'
  if (record.status === 'frozen') return 'still'
  if (record.status === 'live') return 'live'
  return 'loading'
}

function caption(
  $: EngineInterface,
  e: CardSite,
  wanted: Wanted,
  record: ViewRecord,
  status: Status,
  failure: string | undefined,
  installing: string | undefined,
  hint: string,
  width: number,
): RenderElement {
  const { Box, Text } = $.ui.resolve(e)
  const title =
    wanted.kind === 'page'
      ? (record.title ?? wanted.title)
      : wanted.kind === 'html'
        ? (wanted.title ?? record.title)
        : wanted.title
  const name = title === undefined || title === '' ? KIND_NAMES[wanted.kind] : title
  const state =
    status === 'loading'
      ? wanted.kind === 'page'
        ? 'loading…'
        : wanted.kind === 'image'
          ? 'decoding…'
          : 'rendering…'
      : status === 'live'
        ? record.loading === true
          ? 'loading…'
          : keepsOwnSize(wanted.kind)
            ? record.natural !== undefined
              ? `${record.natural.width}×${record.natural.height}`
              : ''
            : 'live'
        : status === 'still'
          ? 'still'
          : status === 'asleep'
            ? 'not loaded'
            : 'failed'
  const errors = (record.errors ?? 0) > 0 && status !== 'failed' ? `${record.errors} error${record.errors === 1 ? '' : 's'}` : ''
  const detail = [errors, installing ?? state, hint].filter(part => part !== '').join(' · ')
  const narrow = width < NARROW
  return (
    <Box flexDirection="column" width={width}>
      <Box
        flexDirection="row"
        justifyContent={narrow ? 'flex-start' : 'space-between'}
        gap={2}
        width={width}
      >
        <Text wrap="truncate-end">
          <Text color={status === 'failed' ? 'error' : 'claude'}>{status === 'failed' ? '✗ ' : '◆ '}</Text>
          <Text bold>{KIND_NAMES[wanted.kind]}</Text>
          {name !== KIND_NAMES[wanted.kind] ? <Text dimColor> · {name}</Text> : null}
        </Text>
        {/* Keep status and click hint intact; let the title truncate first. */}
        <Box flexShrink={narrow ? 1 : 0}>
          <Text dimColor wrap="truncate-end">
            {detail}
          </Text>
        </Box>
      </Box>
      {failure !== undefined ? (
        <Text color="error" wrap="wrap">
          {failure}
        </Text>
      ) : null}
    </Box>
  )
}
