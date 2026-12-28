// Tests inline vs. full-screen sizing, pane docking transitions, and intrinsic SVG/image layout.

import { expect, test } from 'claude-code/testing'

import { slash } from './engine'
import { TG, begin, layout, pane, row } from './renderer'

test('keeps inline view sizes stable while another view is open full screen', { options: { tg_path: TG } }, async ($, on) => {
  const { clock, tg } = await begin($, on)
  const latency = (await $.command.run(slash('latency.json'))).text ?? ''
  const errors = (await $.command.run(slash('errors.json'))).text ?? ''
  const first = await $.ui.mount(row('r1', latency, 160, true))
  const second = await $.ui.mount(row('r2', errors, 160, true))
  expect(tg.sent.filter(request => request.op === 'open')).toMatchObject([
    { view: 'cmd-r1', cols: 156, rows: 28 },
    { view: 'cmd-r2', cols: 156, rows: 28 },
  ])
  await $.ui.press({ plugin: 'tgk', key: 'tgk-card-cmd-r1' })
  const window = await $.ui.mount(pane('full', 160))
  await clock.settle()
  expect(tg.resizes()).toEqual(['160x46'])
  // Transcript renders narrower behind the pane while off screen; ignore that transient width.
  await second.unmount()
  const behind = await $.ui.mount(row('r2', errors, 135, false))
  await clock.advance(1000)
  expect(tg.resizes('cmd-r2')).toEqual([])
  expect((await behind.find({ type: 'Image' }))?.props).toMatchObject({ columns: 156, rows: 28 })
  await behind.unmount()
  await first.unmount()
  await window.unmount()
})

test('hides the view while docked aside and preserves its full-screen size', { options: { tg_path: TG } }, async ($, on) => {
  const { clock, tg } = await begin($, on)
  const { text = '' } = await $.command.run(slash('latency.json'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  await $.ui.press({ plugin: 'tgk', key: 'tgk-card-cmd-r1' })
  const window = await $.ui.mount(pane('full', 160))
  await clock.settle()
  expect(tg.resizes()).toEqual(['160x46'])
  // During a brief dock transition (e.g. closing), render nothing to avoid flicker.
  await window.redraw(pane('dock', 24).props)
  expect(await window.find({ type: 'Image' })).toBeUndefined()
  expect(await window.find({ type: 'Text' })).toBeUndefined()
  await clock.advance(100)
  await window.redraw(pane('full', 160).props)
  await clock.advance(1000)
  expect(tg.resizes()).toEqual(['160x46'])
  expect((await window.find({ type: 'Image' }))?.props).toMatchObject({ columns: 160, rows: 46 })
  // If it stays docked, show the placeholder text without resizing the view.
  await window.redraw(pane('dock', 24).props)
  await clock.advance(1000)
  expect((await window.find({ type: 'Text', text: /return to full screen/ }))?.text).toBeDefined()
  expect(await window.find({ type: 'Image' })).toBeUndefined()
  expect(tg.resizes()).toEqual(['160x46'])
  // Returning to full screen triggers a fresh frame without resizing.
  const refreshes = tg.sent.filter(request => request.op === 'refresh').length
  await window.redraw(pane('full', 160).props)
  await clock.advance(1000)
  expect((await window.find({ type: 'Image' }))?.props).toMatchObject({ columns: 160, rows: 46 })
  expect(tg.sent.filter(request => request.op === 'refresh')).toHaveLength(refreshes + 1)
  expect(tg.resizes()).toEqual(['160x46'])
  await window.unmount()
  await card.unmount()
})

test('retries a failed resize on the next render', { options: { tg_path: TG } }, async ($, on) => {
  let refusals = 1
  const { clock, tg } = await begin($, on, { refuse: request => request.op === 'resize' && refusals-- > 0 })
  const { text = '' } = await $.command.run(slash('latency.json'))
  await (await $.ui.mount(row('r1', text, 160, true))).unmount()
  await (await $.ui.mount(row('r1', text, 120, true))).unmount()
  await clock.advance(1000)
  expect(tg.resizes()).toEqual([])
  const again = await $.ui.mount(row('r1', text, 120, true))
  await clock.advance(1000)
  expect(tg.resizes()).toEqual(['116x21'])
  await again.unmount()
})

test('applies each layout response only to the placement that requested it', { options: { tg_path: TG } }, async ($, on) => {
  const { clock, tg } = await begin($, on, { hold: true })
  const { text = '' } = await $.command.run(slash('photo.png'))
  const transcript = row('r1', text, 160, true)
  const card = await $.ui.mount({ ...transcript, props: { ...transcript.props, args: 'photo.png' } })
  const opened = tg.sent.find(request => request.op === 'open') ?? { op: 'open' }
  expect(opened).toMatchObject({ cols: 156, rows: 35 })
  const natural = { width: 3000, height: 1500 }
  const inTranscript = { natural, shown: { width: 2380, height: 1190 }, shrunk: true }
  tg.say(layout(opened, { cols: 149, rows: 35 }, inTranscript))
  await clock.settle()
  await card.redraw()
  await $.ui.press({ plugin: 'tgk', key: 'tgk-card-cmd-r1' })
  const window = await $.ui.mount(pane('full', 160))
  const resized = tg.sent.find(request => request.op === 'resize') ?? { op: 'resize' }
  expect(resized).toMatchObject({ cols: 160, rows: 46 })
  // Late inline layout must not overwrite full-screen dimensions.
  tg.say(layout(opened, { cols: 149, rows: 35 }, inTranscript))
  await clock.settle()
  await window.redraw()
  expect((await window.find({ type: 'Image' }))?.props).toMatchObject({ columns: 160, rows: 46 })
  tg.say(layout(resized, { cols: 160, rows: 38 }, { natural, shown: { width: 2560, height: 1280 }, shrunk: true }))
  await clock.settle()
  await window.redraw()
  expect((await window.find({ type: 'Image' }))?.props).toMatchObject({ columns: 160, rows: 38 })
  await window.unmount()
  await card.unmount()
})

test('returns the previous full-screen view inline when opening another view', { options: { tg_path: TG } }, async ($, on) => {
  const { clock, tg } = await begin($, on)
  const latency = (await $.command.run(slash('latency.json'))).text ?? ''
  const errors = (await $.command.run(slash('errors.json'))).text ?? ''
  const first = await $.ui.mount(row('r1', latency, 160, true))
  const second = await $.ui.mount(row('r2', errors, 160, true))
  await $.ui.press({ plugin: 'tgk', key: 'tgk-card-cmd-r1' })
  const window = await $.ui.mount(pane('full', 160))
  await clock.settle()
  await window.redraw(pane('dock', 24).props)
  await $.ui.press({ plugin: 'tgk', key: 'tgk-card-cmd-r2' })
  await window.redraw(pane('full', 160).props)
  await clock.advance(1000)
  expect(tg.resizes('cmd-r1')).toEqual(['160x46', '156x28'])
  expect(tg.resizes('cmd-r2')).toEqual(['160x46'])
  expect((await window.find({ type: 'Client' }))?.key).toBe('tgk-input-cmd-r2')
  await window.unmount()
  await second.unmount()
  await first.unmount()
})

test('retries a failed refresh on the next redraw', { options: { tg_path: TG } }, async ($, on) => {
  let refusals = 1
  const { tg } = await begin($, on, { refuse: request => request.op === 'refresh' && refusals-- > 0 })
  const { text = '' } = await $.command.run(slash('latency.json'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  expect(tg.sent.filter(request => request.op === 'refresh')).toEqual([])
  await card.redraw()
  expect(tg.sent.filter(request => request.op === 'refresh')).toHaveLength(1)
  await card.unmount()
})

test('accepts layout for the last sent size even while a newer debounced resize is pending', { options: { tg_path: TG } }, async ($, on) => {
  const { clock, tg } = await begin($, on, { hold: true })
  const { text = '' } = await $.command.run(slash('photo.png'))
  const drawn = (columns: number) => {
    const transcript = row('r1', text, columns, true)
    return $.ui.mount({ ...transcript, props: { ...transcript.props, args: 'photo.png' } })
  }
  await (await drawn(160)).unmount()
  const opened = tg.sent.find(request => request.op === 'open') ?? { op: 'open' }
  expect(opened).toMatchObject({ cols: 156, rows: 35 })
  const narrower = await drawn(120)
  const natural = { width: 1600, height: 1190 }
  tg.say(layout(opened, { cols: 100, rows: 35 }, { natural, shown: natural, shrunk: false }))
  await clock.settle()
  await narrower.redraw()
  expect((await narrower.find({ type: 'Image' }))?.props).toMatchObject({ columns: 100, rows: 35 })
  await narrower.unmount()
})

test('masks the pointer overlay only when the pane is laid out narrower than intended', { options: { tg_path: TG } }, async ($, on) => {
  const { clock } = await begin($, on)
  const { text = '' } = await $.command.run(slash('latency.json'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  await $.ui.press({ plugin: 'tgk', key: 'tgk-card-cmd-r1' })
  const window = await $.ui.mount(pane('full', 160))
  await clock.settle()
  const client = 'tgk-input-cmd-r1'
  await window.resize({ columns: 160, rows: 46, in: client })
  expect(await window.find({ type: 'Text', in: client })).toBeUndefined()
  await window.resize({ columns: 24, rows: 46, in: client })
  expect(await window.find({ type: 'Text', in: client })).toBeDefined()
  await window.redraw(pane('full', 6).props)
  await window.resize({ columns: 6, rows: 46, in: client })
  expect(await window.find({ type: 'Text', in: client })).toBeUndefined()
  await window.unmount()
  await card.unmount()
})

test('waits to mount an SVG image until the renderer reports its natural size', { options: { tg_path: TG } }, async ($, on) => {
  const { clock, tg } = await begin($, on, { hold: true })
  const { text = '' } = await $.command.run(slash('flow.svg'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  const opened = tg.sent.find(request => request.op === 'open') ?? { op: 'open' }
  expect(opened).toMatchObject({ cols: 156, rows: 35, spec: { image: 'flow.svg' } })
  expect(await card.find({ type: 'Image' })).toBeUndefined()
  expect((await card.find({ type: 'Text', text: /rendering…/ }))?.text).toBeDefined()
  const natural = { width: 400, height: 200 }
  tg.say(layout(opened, { cols: 50, rows: 12 }, { kind: 'svg', natural, shown: natural, shrunk: false }))
  tg.say({ event: 'loaded', view: 'cmd-r1' })
  await clock.settle()
  await card.redraw()
  expect((await card.find({ type: 'Image' }))?.props).toMatchObject({ columns: 50, rows: 12 })
  expect((await card.find({ type: 'Text', text: /400×200/ }))?.text).toBeDefined()
  // Unscaled SVGs aren't wrapped in a full-screen button.
  expect(await card.find({ type: 'Button' })).toBeUndefined()
  await card.unmount()
})

test('opens a scaled-down SVG centered full screen without page controls or input', { options: { tg_path: TG } }, async ($, on) => {
  const { clock, tg } = await begin($, on, { hold: true })
  const { text = '' } = await $.command.run(slash('wide.svg'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  const opened = tg.sent.find(request => request.op === 'open') ?? { op: 'open' }
  const natural = { width: 2000, height: 250 }
  tg.say(layout(opened, { cols: 156, rows: 10 }, { kind: 'svg', natural, shown: { width: 1248, height: 156 }, shrunk: true }))
  await clock.settle()
  await card.redraw()
  expect((await card.find({ type: 'Text', text: /click to enlarge/ }))?.text).toBeDefined()
  await $.ui.press({ plugin: 'tgk', key: 'tgk-card-cmd-r1' })
  const window = await $.ui.mount(pane('full', 160))
  const resized = tg.sent.find(request => request.op === 'resize') ?? { op: 'resize' }
  expect(resized).toMatchObject({ cols: 160, rows: 46 })
  tg.say(layout(resized, { cols: 160, rows: 11 }, { kind: 'svg', natural, shown: { width: 1280, height: 160 }, shrunk: true }))
  await clock.settle()
  await window.redraw()
  expect((await window.find({ type: 'Image' }))?.props).toMatchObject({ columns: 160, rows: 11 })
  expect((await window.find({ type: 'Box', key: 'tgk-stage' }))?.props).toMatchObject({ alignItems: 'center' })
  expect((await window.find({ type: 'Client' }))?.props).toMatchObject({ props: { input: false } })
  expect((await window.find({ type: 'Text', text: /2000×250 · shown at 64%/ }))?.text).toBeDefined()
  expect(await window.find({ type: 'Button', key: 'tgk-back' })).toBeUndefined()
  await window.unmount()
  await card.unmount()
})

test('rejects page navigation and reload updates on SVG views', { options: { tg_path: TG } }, async ($, on) => {
  const { tg } = await begin($, on)
  const { text = '' } = await $.command.run(slash('flow.svg'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  for (const change of [{ url: 'https://example.com' }, { reload: true }]) {
    const answer = await $.tool.run({ tool: 'mcp__tgk__update', tool_use_id: 'toolu_u', view: 'cmd-r1', ...change } as never)
    expect(answer).toMatchObject({ deny: expect.stringContaining('url and reload only work on web pages') })
  }
  expect(tg.sent.filter(request => request.op === 'navigate' || request.op === 'reload')).toEqual([])
  await card.unmount()
})

test('wakes a frozen full-size SVG in place when clicked', { options: { tg_path: TG, live_views: 1 } }, async ($, on) => {
  const { clock, tg } = await begin($, on, { hold: true })
  const flow = (await $.command.run(slash('flow.svg'))).text ?? ''
  const card = await $.ui.mount(row('r1', flow, 160, true))
  const natural = { width: 400, height: 200 }
  tg.say(layout({ op: 'open', view: 'cmd-r1', cols: 156, rows: 35 }, { cols: 50, rows: 12 }, { kind: 'svg', natural, shown: natural, shrunk: false }))
  await clock.settle()
  // Opening a second view pushes the SVG past live_views and freezes it.
  const other = (await $.command.run(slash('latency.json'))).text ?? ''
  const second = await $.ui.mount(row('r2', other, 160, true))
  await clock.settle()
  expect(tg.sent.filter(request => request.op === 'freeze').map(request => request.view)).toEqual(['cmd-r1'])
  tg.say({ event: 'frozen', view: 'cmd-r1' })
  await clock.settle()
  await card.redraw()
  expect((await card.find({ type: 'Text', text: /still · click to load/ }))?.text).toBeDefined()
  await $.ui.press({ plugin: 'tgk', key: 'tgk-card-cmd-r1' })
  await clock.settle()
  expect(tg.sent.filter(request => request.op === 'open' && request.view === 'cmd-r1')).toHaveLength(2)
  await second.unmount()
  await card.unmount()
})

test('lets a frozen SVG without a layout wake up by clicking its caption', { options: { tg_path: TG, live_views: 1 } }, async ($, on) => {
  const { clock, tg } = await begin($, on, { hold: true })
  const flow = (await $.command.run(slash('flow.svg'))).text ?? ''
  const card = await $.ui.mount(row('r1', flow, 160, true))
  const other = (await $.command.run(slash('latency.json'))).text ?? ''
  const second = await $.ui.mount(row('r2', other, 160, true))
  await clock.settle()
  tg.say({ event: 'frozen', view: 'cmd-r1' })
  await clock.settle()
  await card.redraw()
  expect(await card.find({ type: 'Image' })).toBeUndefined()
  await $.ui.press({ plugin: 'tgk', key: 'tgk-card-cmd-r1' })
  await clock.settle()
  expect(tg.sent.filter(request => request.op === 'open' && request.view === 'cmd-r1')).toHaveLength(2)
  await second.unmount()
  await card.unmount()
})
