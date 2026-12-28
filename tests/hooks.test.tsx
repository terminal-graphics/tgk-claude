// Tests plugin registration, /tgk command output, and inline card states without a live renderer.

import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { engine, slash } from './engine'
import { showRow } from './renderer'

function withoutTgk(on: On, registered?: string[]): void {
  engine(on, registered)
  on('fs.exists', () => ({ value: false }))
}

test('registers the show and update tools and the /tgk command on session start', async ($, on) => {
  const registered: string[] = []
  withoutTgk(on, registered)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(registered).toEqual(['tool show', 'tool update', 'command tgk'])
})

test('/tgk with no arguments prints usage and renderer status', async ($, on) => {
  withoutTgk(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const { text } = await $.command.run(slash(''))
  expect(text).toContain('Usage: /tgk <file or url> [--height rows]')
  expect(text).toContain('Renderer: stopped.')
})

test('/tgk reports a clear error when tgk cannot be installed', async ($, on) => {
  withoutTgk(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const { text } = await $.command.run(slash('shot.png'))
  expect(text).toBe(
    "Couldn't install tgk: no plugin data folder is available. Restart Claude Code to try again.",
  )
})

test('reports when a configured tg command path does not exist', { options: { tg_path: '~/bin/tg' } }, async ($, on) => {
  withoutTgk(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const { text } = await $.command.run(slash('example.com'))
  expect(text).toBe(
    'The "tg command" setting points to /home/nobody/bin/tg, which doesn\'t exist. Update it to a valid path, or clear it to use the auto-installed copy.',
  )
})

test('/tgk reports unreadable or invalid JSON chart files', async ($, on) => {
  withoutTgk(on)
  on('fs.read', (_, e) => {
    if (e.path.endsWith('gone.json')) {
      throw new Error('ENOENT')
    }
    return { value: '{"series": [' as never }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await $.command.run(slash('gone.json'))).text).toBe("Couldn't read gone.json.")
  expect((await $.command.run(slash('cut.json'))).text).toMatch(/^cut\.json isn't valid JSON: /)
})

for (const [name, props] of [
  ['pending approval', {}],
  ['declined by user', { isErrored: true, output: 'The user declined.' }],
  ['interrupted', { isInterrupted: true, isErrored: true }],
] as const) {
  test(`does not render an inline card when a show call is ${name}`, async ($, on) => {
    withoutTgk(on)
    await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
    const ui = await $.ui.mount(showRow(props))
    expect(await ui.find({ type: 'Image' })).toBeUndefined()
    expect(await ui.find({ type: 'Button' })).toBeUndefined()
    await ui.unmount()
  })
}

test('pauses views from resumed conversations until clicked', async ($, on) => {
  withoutTgk(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount(showRow({ output: 'Shown inline (view toolu_test).' }))
  const card = await ui.find({ type: 'Button' })
  expect(card).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /not loaded · click to load/ }))?.text).toBeDefined()
  expect((await ui.find({ type: 'Text', text: /Latency/ }))?.text).toContain('Latency')
  await ui.unmount()
})

test('shows a rendering placeholder while an inline echarts fence is streaming', async ($, on) => {
  withoutTgk(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const ui = await $.ui.mount({
    plugin: 'tgk',
    surface: 'terminal',
    component: 'CodeBlock',
    viewport: { columns: 120, rows: 40 },
    props: { language: 'echarts', source: '{"series": [', isClosed: false },
  } as never)
  expect((await ui.find({ type: 'Text', text: /Rendering chart/ }))?.text).toBe('◆ Rendering chart…')
  await ui.unmount()
})

test('renders newly closed code blocks live while keeping historical ones paused', async ($, on) => {
  withoutTgk(on)
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const block = (requestId: string, isClosed: boolean) =>
    $.ui.mount({
      plugin: 'tgk',
      surface: 'terminal',
      component: 'CodeBlock',
      requestId,
      viewport: { columns: 120, rows: 40 },
      props: { language: 'echarts', source: isClosed ? `{"series": [{"type": "pie", "data": [1]}], "id": "${requestId}"}` : '', isClosed },
    } as never)
  const opening = await block('opening', false)
  await opening.unmount()
  const fresh = await block('closed-new', true)
  expect(await fresh.find({ type: 'Text', text: /not loaded/ })).toBeUndefined()
  await fresh.unmount()
  // Historical block that never went through an open streaming state stays paused.
  const old = await block('closed-old', true)
  expect((await old.find({ type: 'Text', text: /not loaded · click to load/ }))?.text).toBeDefined()
  await old.unmount()
})
