// Tests frame and poster delivery across shared-memory terminals and bytes-only terminals.

import { expect, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { slash } from './engine'
import { TG, begin, row } from './renderer'

// Tiny 2x1 PNGs encoded as base64.
const FRAME = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGM4oaEBRAAI7wIx2qPzwgAAAABJRU5ErkJggg=='
const POSTER = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAADUlEQVR4nGPQOKEBRAAHrwIxsFnXtAAAAABJRU5ErkJggg=='

// Real Claude Code rejection messages when probing a terminal that cannot read local files.
const ASKING = 'the terminal has not yet said whether it reads files on this machine; asked now, blit again'
const NO_FILES =
  'the Image draws its alt here: this terminal cannot read files on this machine (probe: file query answered EINVAL: unsupported medium); a { file } or { shm } source shows nothing, bytes still draw'

const FRAME_EVENT = { event: 'frame', view: 'cmd-r1', frame: 1, width: 2496, height: 952, cols: 156, rows: 28 }
const POSTER_EVENT = { event: 'poster', view: 'cmd-r1', file: '/cache/cmd-r1-156x28.png', generation: 1, cols: 156, rows: 28 }

function blits(on: On, deny: (source: Record<string, unknown>, count: number) => string | undefined = () => undefined) {
  const sources: Array<Record<string, unknown>> = []
  on('ui.blit', (_, e) => {
    const source = (e as { source: Record<string, unknown> }).source
    sources.push(source)
    const refused = deny(source, sources.length)
    return { value: refused === undefined ? {} : { deny: refused } }
  })
  return sources
}

function bytesOnly(on: On) {
  return blits(on, (source, count) => ('png' in source ? undefined : count === 1 ? ASKING : NO_FILES))
}

test('switches to PNG frames when the terminal rejects shared memory', { options: { tg_path: TG } }, async ($, on) => {
  const blitted = bytesOnly(on)
  const { clock, tg } = await begin($, on)
  const { text = '' } = await $.command.run(slash('latency.json'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  await clock.settle()
  const acks = () => tg.sent.filter(request => request.op === 'ack')
  // First blit arrives while Claude Code is still probing; retry after a short delay.
  tg.say({ ...FRAME_EVENT, shm: '/tgk-1', format: 'rgb' })
  await clock.settle()
  expect(acks()).toEqual([{ op: 'ack', view: 'cmd-r1', frame: 1, shown: false, credit: false }])
  await clock.advance(50)
  expect(tg.sent.at(-1)).toEqual(acks().at(-1))
  await clock.advance(50)
  expect(tg.sent.at(-1)).toEqual({ op: 'credit', view: 'cmd-r1' })
  tg.say({ ...FRAME_EVENT, shm: '/tgk-2', format: 'rgb' })
  await clock.settle()
  // Once the probe fails, ask the renderer for PNG frames and immediately request the next frame.
  expect(tg.sent.filter(request => request.op === 'frames')).toEqual([{ op: 'frames', as: 'png', limit: 2097152 }])
  expect(acks().at(-1)).toEqual({ op: 'ack', view: 'cmd-r1', frame: 1, shown: false, credit: true })
  tg.say({ ...FRAME_EVENT, png: FRAME })
  await clock.settle()
  expect(blitted.at(-1)).toEqual({ png: FRAME })
  expect(acks().at(-1)).toEqual({ op: 'ack', view: 'cmd-r1', frame: 1, shown: true, credit: true })
  await card.unmount()
})

test('uses PNG frames and inline poster bytes immediately in Herdr', { options: { tg_path: TG } }, async ($, on) => {
  const read: string[] = []
  const bytes = (path: string) => {
    read.push(path)
    return POSTER
  }
  const { clock, tg } = await begin($, on, { env: { HC_TERMINAL_ID: 't7' }, bytes })
  const { text = '' } = await $.command.run(slash('latency.json'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  // Must configure PNG frames before opening any view so the first frame uses PNG too.
  expect(tg.sent.map(request => request.op).slice(0, 3)).toEqual(['theme', 'frames', 'open'])
  tg.say(POSTER_EVENT)
  await clock.settle()
  await card.redraw()
  expect((await card.find({ type: 'Image' }))?.props).toMatchObject({ source: { png: POSTER } })
  // Cached posters shouldn't be re-read on redraws if the file hasn't changed.
  await card.redraw()
  expect(read).toEqual([POSTER_EVENT.file])
  await card.unmount()
})

test('reassembles PNG frame lines split across arbitrary stdout chunks', { options: { tg_path: TG } }, async ($, on) => {
  const blitted = blits(on)
  const { clock, tg } = await begin($, on, { env: { HC_TERMINAL_ID: 't7' } })
  const { text = '' } = await $.command.run(slash('latency.json'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  await clock.settle()
  const first = JSON.stringify({ ...FRAME_EVENT, png: FRAME })
  const second = JSON.stringify({ ...FRAME_EVENT, frame: 2, png: POSTER })
  tg.raw(first.slice(0, 9))
  tg.raw(first.slice(9, 60))
  tg.raw(`${first.slice(60)}\n${second.slice(0, 20)}`)
  await clock.settle()
  expect(blitted).toEqual([{ png: FRAME }])
  tg.raw(`${second.slice(20)}\n`)
  await clock.settle()
  expect(blitted).toEqual([{ png: FRAME }, { png: POSTER }])
  await card.unmount()
})

test('retries reading a poster on the next render after a transient read failure', { options: { tg_path: TG } }, async ($, on) => {
  let reads = 0
  const bytes = () => {
    reads += 1
    if (reads === 1) {
      throw new Error('EMFILE: too many open files')
    }
    return POSTER
  }
  const { clock, tg } = await begin($, on, { env: { HC_TERMINAL_ID: 't7' }, bytes })
  const { text = '' } = await $.command.run(slash('latency.json'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  tg.say(POSTER_EVENT)
  await clock.settle()
  await card.redraw()
  expect(reads).toBeGreaterThan(1)
  expect((await card.find({ type: 'Image' }))?.props).toMatchObject({ source: { png: POSTER } })
  await card.unmount()
})

test('re-reads a poster when its file changes on disk even if generation resets', { options: { tg_path: TG } }, async ($, on) => {
  let poster = POSTER
  let written = 1
  const { clock, tg } = await begin($, on, {
    env: { HC_TERMINAL_ID: 't7' },
    bytes: () => poster,
    stat: () => ({ size: 100, mtimeMs: written }),
  })
  const { text = '' } = await $.command.run(slash('latency.json'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  tg.say(POSTER_EVENT)
  await clock.settle()
  await card.redraw()
  expect((await card.find({ type: 'Image' }))?.props).toMatchObject({ source: { png: POSTER } })
  // Simulate a renderer restart that reuses the same poster filename and generation number.
  tg.say({ event: 'hello', protocol: '1.3', cell: { width: 16, height: 34 } })
  await clock.settle()
  await card.redraw()
  poster = FRAME
  written = 2
  tg.say(POSTER_EVENT)
  await clock.settle()
  await card.redraw()
  expect((await card.find({ type: 'Image' }))?.props).toMatchObject({ source: { png: FRAME } })
  await card.unmount()
})

test('skips inline poster bytes when the file exceeds the Image size limit', { options: { tg_path: TG } }, async ($, on) => {
  let reads = 0
  const bytes = () => {
    reads += 1
    return POSTER
  }
  const stat = () => ({ size: 2 * 1024 * 1024 + 1, mtimeMs: 1 })
  const { clock, tg } = await begin($, on, { env: { TMUX: '/tmp/tmux-501/default,1,0' }, bytes, stat })
  const { text = '' } = await $.command.run(slash('latency.json'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  tg.say(POSTER_EVENT)
  await clock.settle()
  await card.redraw()
  expect((await card.find({ type: 'Image' }))?.props).not.toMatchObject({ source: { png: POSTER } })
  expect(reads).toBe(0)
  await card.unmount()
})

test('uses shared memory frames and file posters when the terminal supports local files', { options: { tg_path: TG } }, async ($, on) => {
  const blitted = blits(on)
  const { clock, tg } = await begin($, on)
  const { text = '' } = await $.command.run(slash('latency.json'))
  const card = await $.ui.mount(row('r1', text, 160, true))
  tg.say({ ...FRAME_EVENT, shm: '/tgk-1', format: 'rgb' })
  tg.say(POSTER_EVENT)
  await clock.settle()
  await card.redraw()
  expect(blitted).toEqual([{ shm: '/tgk-1', format: 'rgb', width: 2496, height: 952 }])
  expect(tg.sent.filter(request => request.op === 'frames')).toEqual([])
  expect((await card.find({ type: 'Image' }))?.props).toMatchObject({
    source: { file: POSTER_EVENT.file, format: 'png', generation: 1 },
  })
  await card.unmount()
})
