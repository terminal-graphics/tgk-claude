// Mock `tg serve` process and UI render fixtures for view lifecycle tests.

import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { engine } from './engine'

export const TG = '/opt/tgk/tg'
export const CHART = { title: { text: 'Latency' }, series: [{ type: 'bar', data: [3, 1, 2] }] }
export const ERRORS = { title: { text: 'Errors' }, series: [{ type: 'bar', data: [5, 0, 1] }] }
export const ON_SCREEN = { first: 0, last: 30, of: 31 }

export type Request = {
  op: string
  view?: string
  cols?: number
  rows?: number
  spec?: Record<string, unknown>
  [field: string]: unknown
}

export type Event = Record<string, unknown>

type Options = Parameters<typeof renderer>[1] & {
  env?: Record<string, string>
  data?: string
  bytes?: (path: string) => string
  stat?: (path: string) => { size: number; mtimeMs: number }
}

/** Starts a mock session backed by a fake `tg serve` renderer. */
export async function begin($: Engine, on: On, options: Options = {}) {
  const clock = engine(on, [], options.env, options.data)
  on('fs.read', (_, e) => ({
    value: (e.as === 'bytes'
      ? { base64: options.bytes?.(e.path) ?? '' }
      : JSON.stringify(e.path.includes('errors') ? ERRORS : CHART)) as never,
  }))
  on('fs.stat', (_, e) => ({
    value: { kind: 'file' as const, isLink: false, ...(options.stat?.(e.path) ?? { size: 100, mtimeMs: 1 }) },
  }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  const tg = renderer(on, options)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  return { clock, tg }
}

/**
 * Mocks `tg serve` stdin/stdout. Auto-replies to `open` and `resize` with matching layouts
 * unless `options.hold` is true, in which case the test sends events manually via `say`/`raw`.
 */
export function renderer(
  on: On,
  options: { hold?: boolean; refuse?: (request: Request) => boolean; exists?: (path: string) => boolean } = {},
) {
  const sent: Request[] = []
  const started: string[][] = []
  const pieces: string[] = []
  let waiting: (() => void) | undefined
  const raw = (text: string) => {
    pieces.push(text)
    const wake = waiting
    waiting = undefined
    wake?.()
  }
  const say = (event: Event) => raw(`${JSON.stringify(event)}\n`)
  on('fs.exists', (_, e) => ({ value: options.exists?.(e.path) ?? e.path === TG }))
  on('process.open', (_, e) => {
    started.push([...e.argv])
    return { value: { pid: 4242 } }
  })
  on('process.send', (_, e) => {
    const request = JSON.parse(e.text) as Request
    if (options.refuse?.(request) === true) {
      throw new Error('the pipe is closed')
    }
    sent.push(request)
    if (options.hold !== true && (request.op === 'open' || request.op === 'resize')) {
      say(layout(request, { cols: request.cols ?? 0, rows: request.rows ?? 0 }))
    }
    return { value: undefined }
  })
  on('process.read', async () => {
    while (pieces.length === 0) {
      await new Promise<void>(resolve => {
        waiting = resolve
      })
    }
    return { value: { stream: 'stdout', text: pieces.shift() ?? '' } as never }
  })
  say({ event: 'hello', protocol: '1.3', cell: { width: 16, height: 34 } })
  return {
    sent,
    started,
    say,
    raw,
    resizes: (view?: string) =>
      sent
        .filter(request => request.op === 'resize' && (view === undefined || request.view === view))
        .map(request => `${request.cols}x${request.rows}`),
  }
}

export function layout(request: Request, cells: { cols: number; rows: number }, picture?: Event): Event {
  return {
    event: 'layout',
    view: request.view,
    kind: picture === undefined ? 'chart' : 'image',
    ...cells,
    width: cells.cols * 16,
    height: cells.rows * 34,
    asked: { cols: request.cols, rows: request.rows },
    ...picture,
  }
}

export function showRow(props: Record<string, unknown>) {
  return {
    plugin: 'tgk',
    surface: 'terminal',
    component: 'ToolUse',
    requestId: 'toolu_test',
    viewport: { columns: 120, rows: 40 },
    props: {
      tool_use_id: 'toolu_test',
      tool: 'mcp__tgk__show',
      input: { chart: CHART },
      isRunning: false,
      isErrored: false,
      isInterrupted: false,
      ...props,
    },
  } as const
}

export function row(requestId: string, text: string, columns: number, onScreen: boolean) {
  return {
    plugin: 'tgk',
    surface: 'terminal',
    component: 'CommandOutput',
    requestId,
    viewport: { columns, rows: 48, isFullscreen: true },
    props: { command: 'tgk', args: 'chart.json', text, isErrored: false, onScreen: onScreen ? ON_SCREEN : null },
  } as const
}

export function pane(placement: 'full' | 'dock', bodyColumns: number) {
  return {
    plugin: 'tgk',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'tgk',
    viewport: { columns: 160, rows: 48, isFullscreen: true },
    props: { title: 'Latency', isFocused: true, bodyColumns, placement, scroll: { offset: 0, bodyRows: 47 }, view: {} },
  } as const
}
