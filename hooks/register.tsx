// Entry point for the tgk Claude Code plugin: registers tools, the /tgk command,
// inline render hooks, and the full-screen interactive pane.

import { atom, read } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import { drawCard } from './card'
import { closedFull, drawFull, fullMessage, fullScroll } from './full'
import { installFailure, isInstalling } from './install'
import { configure, ensureServer, failureOf, installOnLoad, sendTheme, serveLine } from './server'
import {
  type ChartFile,
  type Wanted,
  summarize,
  viewId,
  wantedFromArgs,
  wantedFromFence,
  wantedFromInput,
} from './specs'
import {
  SHOW,
  SHOW_DESCRIPTION,
  SHOW_SCHEMA,
  UPDATE,
  UPDATE_DESCRIPTION,
  UPDATE_SCHEMA,
  runShow,
  runUpdate,
} from './tools'
import { PANE, bear, dismiss, isBorn, noteViewport, seen, setPolicy, sweep, useBytes } from './views'
import { RENDERER_SHAPE, STOPPED, UNKNOWN_VIEW, VIEW_SHAPE } from './state'

const VIEWS = { plugin: 'tgk', key: 'views' } as const
const RENDERER = atom({ plugin: 'tgk', key: 'renderer' } as const, STOPPED, RENDERER_SHAPE)

const SWEEP_MS = 15_000

// Tracks /tgk requests by a per-session marker embedded in command output so the
// matching CommandOutput render hook knows which view to mount live.
const commanded = new Map<string, Wanted>()
let commands = 0
const RUN = Date.now().toString(36)
const COMMAND_MARK = / \[view ([\w-]+)\]$/
const commandRows = new Map<string, Wanted>()

// Tracks streaming fenced code blocks so newly completed blocks render live while
// blocks re-rendered from conversation history stay paused until clicked.
const fencesOpening = new Map<string, number>()
const fencesDrawn = new Set<string>()
const FENCE_STREAM_MS = 5 * 60_000
const fences = new Map<string, string>()

export const register: Register = (on, options) => {
  configure({
    tgPath: typeof options.tg_path === 'string' ? options.tg_path : '',
    background: typeof options.background === 'string' ? options.background : '',
  })
  setPolicy(
    typeof options.live_views === 'number' ? options.live_views : 6,
    typeof options.live_minutes === 'number' ? options.live_minutes : 10,
  )

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await setUp($)
    return started
  })

  on('tool.run', { tool: SHOW }, ($, e) => runShow($, e.tool_use_id, e)).catch(($, e, next) =>
    next.called ? next(e) : { deny: `Couldn't show this view: ${next.error?.message ?? 'unknown error'}` },
  )
  on('tool.run', { tool: UPDATE }, ($, e) => runUpdate($, e)).catch(($, e, next) =>
    next.called ? next(e) : { deny: `Couldn't update the view: ${next.error?.message ?? 'unknown error'}` },
  )
  if (options.allow_without_asking === true) {
    for (const tool of [SHOW, UPDATE] as const) {
      on('tool.check', { tool }, () => ({ decision: 'allow' as const })).catch(($, e, next) => next(e))
    }
  }

  on('ui.render', { component: 'ToolUse', props: { tool: SHOW } }, async ($, e, next) => {
    if (e.props.isExpanded === true) {
      return next(e)
    }
    const raw = (e.props.input ?? {}) as Record<string, unknown>
    const wanted = wantedFromInput(raw)
    const drawRow = next({ ...e, props: { ...e.props, input: summarize(raw) } })
    if ('error' in wanted) {
      return drawRow
    }
    const id = viewId('', e.props.tool_use_id)
    if (e.props.isErrored || e.props.isInterrupted) {
      await dismiss($, id)
      return drawRow
    }
    if (!isBorn(id) && e.props.output === undefined) {
      // Tool hasn't executed yet (for instance, waiting on user approval); subscribe to its
      // state atom so the row automatically re-renders once the view starts loading.
      noteViewport(e.viewport?.columns ?? 100, e.viewport?.rows ?? 40)
      await read($, atom({ ...VIEWS, id }, UNKNOWN_VIEW, VIEW_SHAPE))
      return drawRow
    }
    const { Box } = $.ui.resolve(e)
    const [row, card] = await Promise.all([drawRow, drawCard($, e, id, wanted, e.props.onScreen !== null)])
    return (
      <Box flexDirection="column">
        {row}
        {card}
      </Box>
    )
  })

  // Hide the raw text output of successful show/update calls since the inline view replaces it.
  for (const tool of [SHOW, UPDATE] as const) {
    on('ui.render', { component: 'ToolResult', props: { tool } }, async ($, e, next) => {
      if (e.props.isErrored || e.props.isExpanded === true) {
        return next(e)
      }
      const { Box } = $.ui.resolve(e)
      return <Box />
    })
  }

  on('command.run', { command: 'tgk' }, ($, e) => runCommand($, e.args))
  on('ui.render', { component: 'CommandOutput', props: { command: 'tgk' } }, async ($, e, next) => {
    if (e.props.isErrored) {
      return next(e)
    }
    const id = viewId('cmd-', e.requestId)
    let wanted = commandRows.get(e.requestId)
    if (wanted === undefined) {
      const mark = COMMAND_MARK.exec(e.props.text)?.[1]
      if (mark === undefined) {
        return next(e)
      }
      const asked = commanded.get(mark)
      if (asked !== undefined) {
        commanded.delete(mark)
        bear(id, asked.spec, asked.kind)
        wanted = asked
      } else {
        // Resumed conversation: rebuild the view spec from the original command args (stays paused until clicked).
        const asked = wantedFromArgs(e.props.args, await $.env.get('HOME'))
        const again =
          asked === undefined || 'error' in asked ? undefined : 'chartFile' in asked ? await chartView($, asked) : asked
        wanted = again === undefined || 'error' in again ? undefined : again
      }
      if (wanted === undefined) {
        return next(e)
      }
      commandRows.set(e.requestId, wanted)
    }
    return drawCard($, e, id, wanted, e.props.onScreen !== null)
  })

  for (const language of ['echarts', 'tgk'] as const) {
    on('ui.render', { component: 'CodeBlock', props: { language } }, async ($, e, next) => {
      const { Box, Text } = $.ui.resolve(e)
      if (!e.props.isClosed) {
        fencesOpening.set(e.requestId, Date.now())
        return (
          <Box marginLeft={2}>
            <Text dimColor>◆ Rendering {language === 'echarts' ? 'chart' : 'view'}…</Text>
          </Box>
        )
      }
      const wanted = wantedFromFence(language, e.props.source)
      if ('error' in wanted) {
        return next(e)
      }
      const id = viewId('fence-', e.requestId)
      if (!fencesDrawn.has(e.requestId)) {
        fencesDrawn.add(e.requestId)
        const now = Date.now()
        for (const [opening, since] of fencesOpening) {
          if (now - since > FENCE_STREAM_MS) {
            fencesOpening.delete(opening)
          }
        }
        // Blocks in a streaming reply close in FIFO order, so the oldest open block matches this one.
        const [opening] = fencesOpening.keys()
        if (opening !== undefined) {
          fencesOpening.delete(opening)
          bear(id, wanted.spec, wanted.kind)
          void ensureServer($)
        }
      }
      fences.set(id, e.props.source)
      // CodeBlock doesn't report onScreen directly; AssistantMessage tracks visibility below.
      return drawCard($, e, id, wanted, undefined)
    })
  }

  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => {
    for (const [id, source] of fences) {
      if (e.props.text.includes(source)) {
        await seen($, id, e.props.onScreen !== null)
      }
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) => drawFull($, e))
  on('ui.message', { component: 'Pane', requestId: PANE }, ($, e) => fullMessage($, e.data))
  on('ui.scroll', { component: 'Pane', requestId: PANE }, async ($, e) => {
    await fullScroll($, e.by, e.pointer?.column, e.pointer?.row)
    return {}
  }).catch(() => ({}))
  on('ui.close', async ($, e, next) => {
    const closed = await next(e)
    if (e.id === PANE) {
      await closedFull($)
    }
    return closed
  }).catch(($, e, next) => next(e))

  on('config.set', async ($, e, next) => {
    const set = await next(e)
    if (e.key === 'theme') {
      await learnLook($)
      await sendTheme($)
    }
    return set
  }).catch(($, e, next) => next(e))
}

async function setUp($: EngineInterface): Promise<void> {
  void serveLine($)
  installOnLoad($)
  const steps: Array<[string, () => Promise<unknown>]> = [
    [
      'show tool',
      () =>
        $.tool.register({
          name: 'show',
          title: 'Show',
          description: SHOW_DESCRIPTION,
          inputSchema: SHOW_SCHEMA as unknown as Record<string, unknown>,
          isDeferred: false,
          isConcurrencySafe: true,
          searchHint: 'show chart graph plot visualize web page html svg image inline terminal graphics',
        }),
    ],
    [
      'update tool',
      () =>
        $.tool.register({
          name: 'update',
          title: 'Update view',
          description: UPDATE_DESCRIPTION,
          inputSchema: UPDATE_SCHEMA as unknown as Record<string, unknown>,
          isConcurrencySafe: true,
          searchHint: 'update live chart append data navigate page tgk view',
          whenToUse: 'Update a chart or web page that tgk already rendered in the conversation.',
        }),
    ],
    [
      '/tgk command',
      () =>
        $.command.register({
          name: 'tgk',
          description: 'Show an image, web page, HTML, SVG, or ECharts file inline (/tgk <file or url>)',
          argumentHint: '<file or url> [--height rows]',
        }),
    ],
    ['theme settings', () => learnLook($)],
    ['terminal detection', () => learnTerminal($)],
  ]
  // Run each step independently so one failing doesn't block the rest.
  for (const [what, step] of steps) {
    try {
      await step()
    } catch (error) {
      $.ui.log(`tgk: failed to set up ${what}: ${String(error)}`, { to: 'debug' })
    }
  }
  $.clock.every(SWEEP_MS, () => void sweep($))
}

async function learnLook($: EngineInterface): Promise<void> {
  const [rows, reduced] = await Promise.all([
    $.config.list().catch(() => []),
    $.settings.read({ key: 'prefersReducedMotion' }).catch(() => undefined),
  ])
  const theme = String(rows.find(row => row.key === 'theme')?.value ?? 'auto')
  configure({
    scheme: theme.startsWith('light') ? 'light' : theme.startsWith('dark') ? 'dark' : undefined,
    motion: reduced !== true,
  })
}

// Detect terminals that can't read local files or shared memory so we start in PNG-bytes mode
// right away instead of waiting for the first shm blit to fail.
async function learnTerminal($: EngineInterface): Promise<void> {
  const [herdr, tmux, program, ...ssh] = await Promise.all([
    $.env.get('HC_TERMINAL_ID'),
    $.env.get('TMUX'),
    $.env.get('TERM_PROGRAM'),
    $.env.get('SSH_CONNECTION'),
    $.env.get('SSH_CLIENT'),
    $.env.get('SSH_TTY'),
  ])
  const set = (value: string | undefined) => value !== undefined && value !== ''
  const terminals: Array<[string, boolean]> = [
    ['Herdr', set(herdr)],
    ['tmux', set(tmux)],
    ['iTerm2', program === 'iTerm.app'],
    ['ssh', ssh.some(set)],
  ]
  const terminal = terminals.find(([, here]) => here)?.[0]
  if (terminal !== undefined) {
    await useBytes($, `in ${terminal}`)
  }
}

async function chartView($: EngineInterface, asked: ChartFile): Promise<Wanted | { error: string }> {
  const text = await $.fs.read(asked.chartFile).catch(() => undefined)
  if (typeof text !== 'string') {
    return { error: `Couldn't read ${asked.chartFile}.` }
  }
  let chart: unknown = text
  if (/\.json$/i.test(asked.chartFile)) {
    try {
      chart = JSON.parse(text)
    } catch (error) {
      return { error: `${asked.chartFile} isn't valid JSON: ${error instanceof Error ? error.message : String(error)}` }
    }
  }
  const wanted = wantedFromInput({ chart, height: asked.height })
  return 'error' in wanted ? wanted : { ...wanted, title: wanted.title ?? asked.title }
}

async function runCommand($: EngineInterface, args: string): Promise<{ text: string }> {
  const trimmed = args.trim()
  const asked =
    trimmed === '' || trimmed === 'status' ? undefined : wantedFromArgs(trimmed, await $.env.get('HOME'))
  if (asked === undefined) {
    return { text: await statusText($) }
  }
  const wanted = 'error' in asked ? asked : 'chartFile' in asked ? await chartView($, asked) : asked
  if ('error' in wanted) {
    return { text: wanted.error }
  }
  commands += 1
  const mark = `${RUN}-${commands}`
  commanded.set(mark, wanted)
  if (isInstalling()) {
    // Don't block the command while downloading; the card shows progress and opens once ready.
    void ensureServer($)
  } else if (!(await ensureServer($))) {
    commanded.delete(mark)
    return { text: failureOf() ?? "Couldn't start the tgk renderer." }
  }
  return { text: `Showing ${trimmed} inline. [view ${mark}]` }
}

async function statusText($: EngineInterface): Promise<string> {
  const renderer = await read($, RENDERER)
  const state =
    renderer.state === 'ready'
      ? `ready${renderer.ladybird === false ? ' (images only: Ladybird runtime missing)' : ''}${
          renderer.background !== undefined ? `, background ${renderer.background}` : ''
        }`
      : renderer.state === 'failed'
        ? `not running (${renderer.message ?? 'failed to start'})`
        : renderer.state === 'installing'
          ? (renderer.message ?? 'installing tgk')
          : renderer.state
  const install = renderer.state === 'stopped' ? installFailure() : undefined
  return [
    'Usage: /tgk <file or url> [--height rows]',
    '  Supports images (PNG, JPEG, GIF, WebP, SVG, etc.), web pages (https://..., localhost:3000),',
    '  HTML files, and ECharts configs (.json or .js). Click any view to go full screen; press Esc to return.',
    `Renderer: ${state}.`,
    ...(install === undefined ? [] : [install]),
  ].join('\n')
}
