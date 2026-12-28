// Implements the `show` and `update` tools that Claude uses to render and update inline views.

import type { EngineInterface } from 'claude-code'

import type { ViewKind } from '../types'

import { failureOf, ensureServer } from './server'
import {
  type ShowInput,
  functionAsText,
  functionAsTextError,
  inlineCells,
  isPage,
  keepsOwnSize,
  viewId,
  wantedFromInput,
} from './specs'
import {
  type Outcome,
  bear,
  cellSize,
  errorCount,
  input,
  isOpen,
  launch,
  revive,
  settle,
  snapshot,
  specOf,
  unsettle,
  viewport,
} from './views'

export const SHOW = 'mcp__tgk__show'
export const UPDATE = 'mcp__tgk__update'

const SETTLE_MS = 8000
// Longer than the renderer's internal settle timeout so a snapshot still arrives even on busy pages.
const LOOK_MS = 6000
const LOOK_WIDTH = 1280

export const SHOW_DESCRIPTION = `Render a live, interactive chart, web page, HTML document, SVG, or image inline in the user's terminal with tgk. Use this whenever a visual makes data, layouts, or results clearer than text: Apache ECharts charts, running dev servers (http://localhost:...), custom HTML/SVG/canvas diagrams, or local image files. Pass exactly one of chart, url, html, svg, or image. Charts and pages appear full-width right beneath the tool call and can be clicked to open full screen with mouse and keyboard interaction; SVGs and images display at their natural size. Charts automatically blend onto the terminal's background with a matching light or dark theme, so leave backgroundColor unset. Include a concise title, tooltip, and labeled axes with units; when plotting multiple series, place the legend at the bottom ({"bottom": 0}) so it doesn't overlap the title. Set look: true to get a PNG snapshot back so you can inspect the rendered result. Any runtime errors from the chart or page are returned automatically. See the tgk:visualize skill for examples.`

export const SHOW_SCHEMA = {
  type: 'object',
  properties: {
    chart: {
      description:
        'An Apache ECharts option object (any standard series, plus custom wordCloud and liquidFill), or JavaScript code that assigns `option`. JSON cannot hold functions: if you need custom formatters or callbacks, pass the whole chart as a JavaScript string instead of putting function strings like "(v) => ..." inside JSON.',
      anyOf: [{ type: 'object' }, { type: 'string' }],
    },
    url: {
      type: 'string',
      description:
        'Web page to display: https://..., http://localhost:3000, a hostname like example.com, or a local .html file path.',
    },
    html: {
      type: 'string',
      description:
        'A standalone HTML document with inline CSS/JS (canvas, SVG, CDN libraries like D3 or Mermaid). Renders on the terminal background unless html sets its own; use --tgk-background and --tgk-foreground CSS variables to match the terminal theme.',
    },
    svg: {
      type: 'string',
      description:
        'Inline SVG markup rendered at its natural size (from root width/height or viewBox in CSS pixels, shrunk only if needed to fit). Always include a viewBox or explicit dimensions, and an optional leading <title> for the caption.',
    },
    image: {
      type: 'string',
      description:
        'Path to a local image file (PNG, JPEG, animated GIF, WebP, AVIF, BMP, ICO, TIFF, SVG, etc.). Shown at its native size, scaled down only to fit.',
    },
    title: { type: 'string', description: 'Short caption displayed underneath the view.' },
    height: {
      type: 'integer',
      minimum: 2,
      maximum: 120,
      description: 'Height in terminal rows. Omit to size automatically for the content and window.',
    },
    feed: {
      type: 'string',
      description:
        'For charts: path to a newline-delimited JSON file to tail live (like `tail -f`). Each line is merged via setOption, or appends points with {"appendData": {"seriesIndex": 0, "data": [...]}}.',
    },
    zoom: {
      type: 'number',
      minimum: 0.3,
      maximum: 5,
      description: 'Zoom level for web pages and HTML views (ignored for SVGs and images, which keep their natural size).',
    },
    look: {
      type: 'boolean',
      description: 'Also return a PNG snapshot of the rendered view so you can visually check your work.',
    },
  },
  additionalProperties: false,
} as const

export const UPDATE_DESCRIPTION = `Update a live view previously rendered by the show tool. Merge a new ECharts option (using setOption semantics), append points to a chart series, navigate a web page to a new URL, or reload it. Pass the view ID returned by show. Waits for the update to settle; set look: true to receive a snapshot of the updated view.`

export const UPDATE_SCHEMA = {
  type: 'object',
  properties: {
    view: { type: 'string', description: 'The view ID returned by the show tool.' },
    option: { type: 'object', description: 'For charts: an ECharts option object to merge in.' },
    append: {
      type: 'object',
      description: 'For charts: points to append to a series, e.g. {"seriesIndex": 0, "data": [...]}.',
    },
    url: { type: 'string', description: 'For web pages: navigate to this URL.' },
    reload: { type: 'boolean', description: 'For web pages: reload the current page.' },
    look: { type: 'boolean', description: 'Also return a PNG snapshot after the update renders.' },
  },
  required: ['view'],
  additionalProperties: false,
} as const

type Block = { type: string; [field: string]: unknown }
type Answer = { deny: string } | { result: string; content?: Block[] }

export async function runShow($: EngineInterface, toolUseId: string, raw: unknown): Promise<Answer> {
  const wanted = wantedFromInput((raw ?? {}) as ShowInput)
  if ('error' in wanted) {
    return { deny: wanted.error }
  }
  const id = viewId('', toolUseId)
  bear(id, wanted.spec, wanted.kind)
  if (!(await ensureServer($))) {
    return { deny: failureOf() ?? "Couldn't start the tgk renderer." }
  }
  // If the inline card hasn't rendered yet, open using our last known transcript dimensions.
  const screen = viewport()
  const fallback = inlineCells(wanted.kind, Math.max(8, screen.cols - 4), screen.rows, cellSize(), wanted.height)
  await launch($, id, fallback)
  const outcome = await settle($, id, SETTLE_MS)
  return answer($, id, outcome, (raw as ShowInput).look === true, wanted.kind)
}

export async function runUpdate($: EngineInterface, raw: unknown): Promise<Answer> {
  const request = (raw ?? {}) as {
    view?: unknown
    option?: unknown
    append?: unknown
    url?: unknown
    reload?: unknown
    look?: unknown
  }
  const id = typeof request.view === 'string' ? request.view.trim() : ''
  const known = specOf(id)
  if (known === undefined) {
    return { deny: `No view with id "${String(request.view)}" exists in this session. Call show again instead.` }
  }
  const changesChart = request.option !== undefined || request.append !== undefined
  if (changesChart && known.kind !== 'chart') {
    return { deny: 'option and append only work on charts.' }
  }
  const changesPage = typeof request.url === 'string' || request.reload === true
  if (changesPage && !isPage(known.kind)) {
    return { deny: 'url and reload only work on web pages and HTML views. Call show again instead.' }
  }
  if (!changesChart && !changesPage) {
    return { deny: 'Provide an update: option or append for a chart, or url or reload for a page.' }
  }
  const written = functionAsText(request.option, 'option')
  if (written !== undefined) {
    const instead = 'Updates only accept JSON, so call show again with a JavaScript string that assigns `option`'
    return { deny: functionAsTextError(written, instead) }
  }
  if (!isOpen(id)) {
    if (!(await ensureServer($))) {
      return { deny: failureOf() ?? "Couldn't start the tgk renderer." }
    }
    await revive($, id)
  }
  const before = errorCount(id)
  unsettle(id)
  if (request.option !== undefined) {
    await input($, id, { op: 'update', update: request.option })
  }
  if (request.append !== undefined) {
    await input($, id, { op: 'update', update: { appendData: request.append } })
  }
  if (typeof request.url === 'string') {
    await input($, id, { op: 'navigate', url: request.url })
  } else if (request.reload === true) {
    await input($, id, { op: 'reload' })
  }
  const outcome = await settle($, id, SETTLE_MS)
  const fresh = errorCount(id) - before
  return answer(
    $,
    id,
    { ...outcome, errors: fresh > 0 ? outcome.errors.slice(-fresh) : [] },
    request.look === true,
    known.kind,
  )
}

async function answer(
  $: EngineInterface,
  id: string,
  outcome: Outcome,
  look: boolean,
  kind: ViewKind,
): Promise<Answer> {
  const failed = outcome.failed
  if (failed !== undefined) {
    // Deduplicate if the fatal error was also logged as a console error.
    const errors = outcome.errors.filter(error => error !== failed)
    return {
      deny: [`Couldn't show the ${kind}: ${failed}`, ...errors.map(error => `Error: ${error}`)].join('\n'),
    }
  }
  const click = keepsOwnSize(kind)
    ? 'Displayed at its natural size; if scaled down to fit, the user can click it to enlarge.'
    : 'The user can click it to open full screen.'
  const lines = [
    outcome.settled
      ? `Shown inline (view ${id}). ${click}`
      : `Loading the ${kind} (view ${id}); it will appear inline once ready.`,
  ]
  if (outcome.errors.length > 0) {
    lines.push(`The ${kind} reported ${outcome.errors.length === 1 ? 'an error' : 'errors'}:`)
    lines.push(...outcome.errors.map(error => `- ${error}`))
  }
  const content: Block[] = [{ type: 'text', text: lines.join('\n') }]
  if (look) {
    const png = await snapshot($, id, LOOK_WIDTH, LOOK_MS)
    if (png !== undefined) {
      content.push({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: png } })
    } else {
      content.push({ type: 'text', text: 'Could not capture a snapshot of the view yet.' })
    }
  }
  return { result: lines.join('\n'), content }
}
