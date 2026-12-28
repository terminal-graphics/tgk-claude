// Parses view inputs (from tools, /tgk, and fenced code blocks) and computes inline layout sizes.

import type { ViewKind } from '../types'

export type Spec = {
  chart?: unknown
  feed?: string
  url?: string
  html?: string
  svg?: string
  image?: string
  zoom?: number
}

export type Wanted = {
  spec: Spec
  kind: ViewKind
  title?: string
  height?: number
}

export type Cells = { cols: number; rows: number }

export type ShowInput = {
  chart?: unknown
  url?: unknown
  html?: unknown
  svg?: unknown
  image?: unknown
  title?: unknown
  height?: unknown
  feed?: unknown
  zoom?: unknown
  look?: unknown
}

const SOURCES = ['chart', 'url', 'html', 'svg', 'image'] as const

type OwnSizeKind = 'image' | 'svg'

/** Returns true for images and SVGs, which render at their natural size without upscaling or input. */
export function keepsOwnSize(kind: ViewKind): kind is OwnSizeKind {
  return kind === 'image' || kind === 'svg'
}

export function isPage(kind: ViewKind): kind is 'page' | 'html' {
  return kind === 'page' || kind === 'html'
}

function pictureKind(path: string): OwnSizeKind {
  return /\.svg$/i.test(path.trim()) ? 'svg' : 'image'
}

export function wantedFromInput(input: ShowInput): Wanted | { error: string } {
  const given = SOURCES.filter(key => input[key] !== undefined && input[key] !== null)
  if (given.length !== 1) {
    return {
      error:
        given.length === 0
          ? 'Provide one source to display: chart, url, html, svg, or image.'
          : `Provide only one source at a time, not ${given.join(' and ')}.`,
    }
  }
  const source = given[0]
  const title = typeof input.title === 'string' && input.title.trim() !== '' ? input.title.trim() : undefined
  const height = typeof input.height === 'number' && Number.isFinite(input.height) ? Math.round(input.height) : undefined
  const zoom = typeof input.zoom === 'number' && input.zoom >= 0.3 && input.zoom <= 5 ? input.zoom : undefined
  switch (source) {
    case 'chart': {
      const chart = typeof input.chart === 'string' ? parseChart(input.chart) : input.chart
      if (chart === null || (typeof chart !== 'object' && typeof chart !== 'string') || Array.isArray(chart)) {
        return { error: 'chart must be an ECharts option object or JavaScript code that assigns `option`.' }
      }
      const written = typeof chart === 'object' ? functionAsText(chart, 'chart') : undefined
      if (written !== undefined) {
        return { error: functionAsTextError(written, 'Pass the whole chart as a JavaScript string that assigns `option`') }
      }
      const feed = typeof input.feed === 'string' && input.feed.trim() !== '' ? input.feed.trim() : undefined
      return { spec: { chart, feed }, kind: 'chart', title: title ?? chartTitle(chart), height }
    }
    case 'url':
    case 'html':
    case 'svg':
    case 'image': {
      const value = input[source]
      if (typeof value !== 'string' || value.trim() === '') {
        return { error: `${source} must be a non-empty string.` }
      }
      const kind: ViewKind = source === 'url' ? 'page' : source === 'image' ? pictureKind(value) : source
      const spec: Spec = { [source]: source === 'html' || source === 'svg' ? value : value.trim() }
      if (zoom !== undefined && !keepsOwnSize(kind)) {
        spec.zoom = zoom
      }
      return { spec, kind, title: title ?? defaultTitle(source, value), height }
    }
    default:
      return { error: 'Provide one source to display: chart, url, html, svg, or image.' }
  }
}

function parseChart(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' ? parsed : text
  } catch {
    return text
  }
}

/**
 * Checks a JSON ECharts option for functions written as strings (like `"(v) => v.toFixed(2)"`).
 * ECharts would receive a string instead of a callback and only crash later when invoked
 * (for example, on hover). Returns the first offending path from `root`, if any.
 */
export function functionAsText(value: unknown, root: string): string | undefined {
  const at = functionTextAt(value, '')
  return at === undefined ? undefined : `${root}${at}`
}

// Walks potentially large chart datasets without allocating path arrays unless a match is found.
function functionTextAt(value: unknown, key: string): string | undefined {
  if (typeof value === 'string') {
    return isFunctionText(value, key) ? '' : undefined
  }
  if (typeof value !== 'object' || value === null) {
    return undefined
  }
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = functionTextAt(value[index], key)
      if (found !== undefined) {
        return `[${index}]${found}`
      }
    }
    return undefined
  }
  for (const name in value) {
    const found = functionTextAt((value as Record<string, unknown>)[name], name)
    if (found !== undefined) {
      return `.${name}${found}`
    }
  }
  return undefined
}

export function functionAsTextError(path: string, instead: string): string {
  return (
    `${path} looks like a JavaScript function written as a string. JSON can't hold real functions, ` +
    `so ECharts would receive a string and fail at runtime (for formatters, only when hovering). ` +
    `${instead}, or use a plain string template instead.`
  )
}

// Captures `function(...)` and `(...) =>` separately from bare `x =>`, since `x =>` also shows up
// in prose labels like "React => Vue.js".
const FUNCTION_START = /^\s*(?:async\s+)?(?:(function\s*[\w$]*\s*\(|\([^()]*\)\s*=>)|[A-Za-z_$][\w$]*\s*=>)/
const CALL_OR_MEMBER = /[\w$)\]](?:\(|\.[A-Za-z_$])/
const TEMPLATE_PLACEHOLDER = /\{(?:[a-e]\d*|@[^{}\s]+)\}/

const CALLBACK_KEYS = new Set([
  'formatter', 'valueFormatter', 'renderItem', 'color', 'symbol', 'symbolSize', 'symbolRotate',
  'symbolOffset', 'position', 'sort', 'interval', 'min', 'max', 'labelLayout', 'animationDelay',
  'animationDuration', 'animationDelayUpdate', 'animationDurationUpdate', 'animationEasing',
])

// Heuristic check without eval (hooks can't compile dynamic JS). Errs on the side of allowing
// ambiguous text so valid labels aren't falsely rejected.
function isFunctionText(text: string, key: string): boolean {
  const start = FUNCTION_START.exec(text)
  if (start === null) {
    return false
  }
  if (CALLBACK_KEYS.has(key)) {
    return !TEMPLATE_PLACEHOLDER.test(text)
  }
  const rest = text.slice(start[0].length).trim()
  const braced = rest.endsWith('}') && (rest.startsWith('{') || /\)\s*\{/.test(rest))
  return braced || (start[1] !== undefined && CALL_OR_MEMBER.test(rest))
}

function chartTitle(chart: unknown): string | undefined {
  if (typeof chart !== 'object' || chart === null) {
    return undefined
  }
  const title = (chart as { title?: unknown }).title
  const first = Array.isArray(title) ? title[0] : title
  const text = (first as { text?: unknown } | undefined)?.text
  return typeof text === 'string' && text.trim() !== '' ? text.trim() : undefined
}

// Matches only a top-level <title> immediately inside <svg> (ignoring nested shape tooltips).
// Written with non-backtracking prolog patterns so untitled SVGs fail fast on every re-render.
const SVG_TITLE =
  /^\s*(?:(?:<\?(?:[^?]|\?(?!>))*\?>|<!--(?:[^-]|-(?!->))*-->|<!DOCTYPE[^>[]*(?:\[[^\]]*\])?[^>]*>)\s*)*<svg\b[^>]*>\s*<title[^>]*>([^<]{1,200})<\/title>/i

function defaultTitle(source: 'url' | 'html' | 'svg' | 'image', value: string): string | undefined {
  if (source === 'image') {
    return baseName(value)
  }
  if (source === 'url') {
    const host = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i.exec(value.trim())?.[1]
    return host ?? baseName(value)
  }
  const title = (source === 'html' ? /<title[^>]*>([^<]{1,200})<\/title>/i : SVG_TITLE).exec(value)?.[1]?.trim()
  return title !== undefined && title !== '' ? title : undefined
}

function baseName(path: string): string {
  const trimmed = path.trim().replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed
}

export type ChartFile = { chartFile: string; title: string; height?: number }

export function wantedFromArgs(
  args: string,
  home?: string,
): Wanted | ChartFile | { error: string } | undefined {
  const words = args.trim().split(/\s+/).filter(word => word !== '')
  let height: number | undefined
  const rest: string[] = []
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] ?? ''
    const following = words[index + 1]
    if (word === '--height') {
      if (following === undefined) {
        return { error: '--height expects a row count, e.g. /tgk shot.png --height 20.' }
      }
      height = Number.parseInt(following, 10)
      index += 1
    } else {
      rest.push(word)
    }
  }
  if (rest.length === 0) {
    return undefined
  }
  const typed = rest.join(' ')
  const source = home !== undefined && typed.startsWith('~/') ? `${home}${typed.slice(1)}` : typed
  const extension = /\.([a-z0-9]+)$/i.exec(source)?.[1]?.toLowerCase() ?? ''
  const isAddress = /^[a-z][a-z0-9+.-]*:/i.test(source) && !source.startsWith('file:')
  const title = baseName(source)
  if (!isAddress && (extension === 'json' || extension === 'js')) {
    return { chartFile: source, title, height: validHeight(height) }
  }
  if (!isAddress && IMAGE_EXTENSIONS.has(extension)) {
    return { spec: { image: source }, kind: pictureKind(source), title, height: validHeight(height) }
  }
  return {
    spec: { url: source },
    kind: 'page',
    title: isAddress ? (defaultTitle('url', source) ?? title) : title,
    height: validHeight(height),
  }
}

const IMAGE_EXTENSIONS = new Set([
  'png', 'apng', 'jpg', 'jpeg', 'jfif', 'gif', 'webp', 'avif', 'heic', 'heif', 'bmp', 'ico',
  'tif', 'tiff', 'jxl', 'qoi', 'tga', 'svg',
])

function validHeight(height: number | undefined): number | undefined {
  return height !== undefined && Number.isFinite(height) && height > 0 ? height : undefined
}

export function wantedFromFence(language: string, source: string): Wanted | { error: string } {
  if (language === 'tgk') {
    let input: unknown
    try {
      input = JSON.parse(source)
    } catch (error) {
      return { error: `Invalid JSON in tgk block: ${String(error)}` }
    }
    if (typeof input !== 'object' || input === null) {
      return { error: 'A tgk block must be a JSON object matching the show tool input.' }
    }
    return wantedFromInput(input as ShowInput)
  }
  return wantedFromInput({ chart: source })
}

const MIN_ROWS = 6
// Reserve rows for the prompt and surrounding transcript context.
const ROWS_KEPT = 9
const MOST_OF_SCREEN = 0.72

// Target height-to-width pixel ratios for fluid views.
const ASPECT: Record<Exclude<ViewKind, OwnSizeKind>, number> = {
  chart: 0.38,
  page: 0.5,
  html: 0.5,
}

/**
 * Computes the inline bounding box in terminal cells. For images and SVGs, this is the
 * maximum box allowed; the renderer fits them within it at their natural aspect ratio.
 */
export function inlineCells(
  kind: ViewKind,
  cols: number,
  screenRows: number,
  cell: { width: number; height: number },
  height: number | undefined,
): Cells {
  const most = Math.max(MIN_ROWS, Math.min(screenRows - ROWS_KEPT, Math.round(screenRows * MOST_OF_SCREEN)))
  if (height !== undefined) {
    return { cols, rows: clamp(height, 2, Math.max(2, screenRows - 4)) }
  }
  if (keepsOwnSize(kind)) {
    return { cols, rows: most }
  }
  const rows = Math.round((cols * cell.width * ASPECT[kind]) / cell.height)
  return { cols, rows: clamp(rows, MIN_ROWS, most) }
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value))
}

/** Sanitizes a transcript ID into a short, filesystem-safe renderer view ID. */
export function viewId(prefix: string, raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9_-]/g, '_')
  const id = `${prefix}${clean}`
  if (id.length <= 64) {
    return id
  }
  return `${prefix}${hash(raw)}${clean.slice(-(48 - prefix.length))}`
}

function hash(text: string): string {
  let value = 5381
  for (let index = 0; index < text.length; index += 1) {
    value = ((value << 5) + value + text.charCodeAt(index)) | 0
  }
  return (value >>> 0).toString(36)
}

export const KIND_NAMES: Record<ViewKind, string> = {
  chart: 'Chart',
  page: 'Page',
  html: 'Page',
  svg: 'Image',
  image: 'Image',
}

/** Compacts tool inputs for the collapsed transcript row (Ctrl+O still shows the full payload). */
export function summarize(input: Record<string, unknown>): Record<string, unknown> {
  const summary: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(input)) {
    if (key === 'chart') {
      summary.chart = chartSummary(value)
    } else if ((key === 'html' || key === 'svg') && typeof value === 'string') {
      const title = key === 'html' ? /<title[^>]*>([^<]{1,80})<\/title>/i.exec(value)?.[1]?.trim() : undefined
      const size = value.length < 1024 ? `${value.length} B` : `${Math.round(value.length / 1024)} KB`
      summary[key] = title !== undefined && title !== '' ? `${title} (${size})` : size
    } else if (key !== 'look' || value === true) {
      summary[key] = value
    }
  }
  return summary
}

function chartSummary(chart: unknown): string {
  const parsed = typeof chart === 'string' ? parseChart(chart) : chart
  if (typeof parsed === 'string') {
    return 'ECharts script'
  }
  const title = chartTitle(parsed)
  if (title !== undefined) {
    return title
  }
  const series = (parsed as { series?: unknown } | null)?.series
  const kinds = [series ?? []]
    .flat()
    .map(one => (one as { type?: unknown } | null)?.type)
    .filter((type): type is string => typeof type === 'string')
  const unique = [...new Set(kinds)]
  return unique.length > 0 ? `${unique.join(', ')} chart` : 'ECharts option'
}

export function failureText(cause: string, message: string): string {
  return cause === 'renderer' ? `Renderer error: ${message}` : message
}
