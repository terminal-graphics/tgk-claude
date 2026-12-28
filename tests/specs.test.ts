// Unit tests for view input parsing, validation, layout sizing, and summaries.

import { expect, test } from 'claude-code/testing'

import {
  failureText,
  functionAsText,
  inlineCells,
  keepsOwnSize,
  summarize,
  viewId,
  wantedFromArgs,
  wantedFromFence,
  wantedFromInput,
} from '../hooks/specs'

const CELL = { width: 16, height: 34 }

test('requires exactly one valid content source in show input', () => {
  expect(wantedFromInput({})).toEqual({ error: 'Provide one source to display: chart, url, html, svg, or image.' })
  expect(wantedFromInput({ chart: {}, url: 'example.com' })).toEqual({
    error: 'Provide only one source at a time, not chart and url.',
  })
  expect(wantedFromInput({ url: '  ' })).toEqual({ error: 'url must be a non-empty string.' })
  expect(wantedFromInput({ chart: [1, 2] })).toMatchObject({ error: expect.stringContaining('ECharts option') })
})

test('parses chart options from objects, JSON strings, and JS scripts', () => {
  const option = { title: { text: ' Latency ' }, series: [{ type: 'bar', data: [1] }] }
  expect(wantedFromInput({ chart: option })).toEqual({
    spec: { chart: option, feed: undefined },
    kind: 'chart',
    title: 'Latency',
    height: undefined,
  })
  expect(wantedFromInput({ chart: JSON.stringify(option), height: 12.4 })).toMatchObject({
    spec: { chart: option },
    height: 12,
  })
  const script = 'option = { series: [{ type: "line", data: [1, 2] }] }'
  expect(wantedFromInput({ chart: script, feed: ' metrics.ndjson ' })).toMatchObject({
    spec: { chart: script, feed: 'metrics.ndjson' },
    kind: 'chart',
    title: undefined,
  })
  expect(wantedFromInput({ chart: option, title: 'p95' })).toMatchObject({ title: 'p95' })
})

test('rejects JS functions serialized as strings inside JSON chart options', () => {
  const option = {
    tooltip: { trigger: 'axis', valueFormatter: "(v) => v.toLocaleString('en-US', { minimumFractionDigits: 2 })" },
    series: [{ type: 'line', data: [1, 2] }],
  }
  const refused = wantedFromInput({ chart: option })
  expect(refused).toMatchObject({ error: expect.stringContaining('chart.tooltip.valueFormatter looks like a JavaScript function') })
  expect(refused).toMatchObject({ error: expect.stringContaining('JavaScript string that assigns `option`') })
  expect(wantedFromInput({ chart: JSON.stringify(option) })).toHaveProperty('error')
  expect(wantedFromFence('echarts', JSON.stringify(option))).toHaveProperty('error')
  for (const text of ['v => v * 2', 'function (p) { return p.name }', 'async () => 1', '(a, b) => a - b']) {
    expect(functionAsText({ series: [{}, { label: { formatter: text } }] }, 'chart')).toBe('chart.series[1].label.formatter')
  }
  expect(functionAsText({ yAxis: { min: '(value) => value.min - 10' } }, 'option')).toBe('option.yAxis.min')
  expect(functionAsText('(v) => v.name', 'option')).toBe('option')
  for (const text of ['p => { return p.value }', '(v) => fmt(v)', '(v) => v.toFixed(2)', 'function f(x) { return x }']) {
    expect(functionAsText({ series: [{ data: [{ value: 1, extra: text }] }] }, 'chart')).toBe('chart.series[0].data[0].extra')
  }
  // ECharts string templates should be allowed even if they resemble function syntax.
  for (const text of ['{b}: {c} ms', 'function of time', 'Requests => {c}', 'function (ms): {c0}', 'x => {@score}']) {
    expect(functionAsText({ tooltip: { formatter: text } }, 'chart')).toBeUndefined()
  }
  // Regular labels and titles containing arrows should not trigger false positives.
  const words = ['CPU => GPU migration', 'x => y (approx)', '(ms) => p95 by route', 'function of time', 'React => Vue.js', 'v1 => api.example']
  for (const text of words) {
    expect(
      functionAsText({ title: { text }, xAxis: { data: [text] }, series: [{ name: text, data: [{ name: text, value: 1 }] }] }, 'chart'),
    ).toBeUndefined()
  }
  expect(wantedFromInput({ chart: 'option = { tooltip: { valueFormatter: (v) => v.toFixed(2) } }' })).toMatchObject({
    kind: 'chart',
  })
})

test('derives default captions for URLs, HTML documents, and images', () => {
  expect(wantedFromInput({ url: 'http://localhost:5173/app', zoom: 1.5 })).toEqual({
    spec: { url: 'http://localhost:5173/app', zoom: 1.5 },
    kind: 'page',
    title: 'localhost:5173',
    height: undefined,
  })
  expect(wantedFromInput({ html: '<title>Flow</title><svg></svg>' })).toMatchObject({ kind: 'html', title: 'Flow' })
  // Images ignore zoom since they render at their native size.
  expect(wantedFromInput({ image: ' shots/after.png ', zoom: 2 })).toEqual({
    spec: { image: 'shots/after.png' },
    kind: 'image',
    title: 'after.png',
    height: undefined,
  })
})

test('treats SVG markup and .svg files as intrinsic-size views', () => {
  expect(wantedFromInput({ svg: '<svg/>', zoom: 2 })).toEqual({
    spec: { svg: '<svg/>' },
    kind: 'svg',
    title: undefined,
    height: undefined,
  })
  // Only a top-level <title> sets the caption; nested shape <title> elements are tooltips.
  const titled = '<?xml version="1.0"?>\n<svg viewBox="0 0 4 2">\n  <title> Request flow </title><rect/></svg>'
  expect(wantedFromInput({ svg: titled })).toMatchObject({ kind: 'svg', title: 'Request flow' })
  expect(wantedFromInput({ svg: '<svg><rect><title>a box</title></rect></svg>' })).toMatchObject({ title: undefined })
  expect(wantedFromInput({ svg: titled, title: 'Flow' })).toMatchObject({ title: 'Flow' })
  expect(wantedFromInput({ image: ' docs/flow.SVG ' })).toEqual({
    spec: { image: 'docs/flow.SVG' },
    kind: 'svg',
    title: 'flow.SVG',
    height: undefined,
  })
  expect(wantedFromArgs('docs/flow.svg --height 12')).toEqual({
    spec: { image: 'docs/flow.svg' },
    kind: 'svg',
    title: 'flow.svg',
    height: 12,
  })
  expect(wantedFromArgs('https://example.com/flow.svg')).toMatchObject({ kind: 'page' })
  expect((['image', 'svg', 'html', 'page', 'chart'] as const).map(keepsOwnSize)).toEqual([true, true, false, false, false])
})

test('extracts SVG titles after XML prologs without regex backtracking on untitled SVGs', () => {
  const exported = '<?xml version="1.0"?>\n<!DOCTYPE svg [ <!ENTITY e "x"> ]>\n<!-- c -->\n<svg viewBox="0 0 4 2">\n <title> Flow </title><rect/></svg>'
  expect(wantedFromInput({ svg: exported })).toMatchObject({ title: 'Flow' })
  const comments = `<!-- a -->${'\n<!-- b -->'.repeat(22)}\n<svg viewBox="0 0 4 2"><rect/></svg>`
  const start = Date.now()
  expect(wantedFromInput({ svg: comments })).toMatchObject({ title: undefined })
  expect(Date.now() - start).toBeLessThan(50)
})

test('parses /tgk arguments for files, URLs, home paths, and --height', () => {
  expect(wantedFromArgs('')).toBeUndefined()
  expect(wantedFromArgs('docs/diagram.PNG --height 10')).toEqual({
    spec: { image: 'docs/diagram.PNG' },
    kind: 'image',
    title: 'diagram.PNG',
    height: 10,
  })
  expect(wantedFromArgs('bench/latency.json')).toEqual({ chartFile: 'bench/latency.json', title: 'latency.json' })
  expect(wantedFromArgs('https://example.com/docs')).toMatchObject({ kind: 'page', title: 'example.com' })
  expect(wantedFromArgs('report.html --height 30')).toMatchObject({ kind: 'page', spec: { url: 'report.html' }, height: 30 })
  for (const args of ['--height', 'shot.png --height']) {
    expect(wantedFromArgs(args)).toEqual({ error: '--height expects a row count, e.g. /tgk shot.png --height 20.' })
  }
  expect(wantedFromArgs('http://localhost:3000/main.js')).toMatchObject({ kind: 'page' })
  expect(wantedFromArgs('~/shots/a.png', '/Users/me')).toMatchObject({ spec: { image: '/Users/me/shots/a.png' } })
  expect(wantedFromArgs('~/shots/a.png')).toMatchObject({ spec: { image: '~/shots/a.png' } })
})

test('parses fenced echarts and tgk code blocks', () => {
  expect(wantedFromFence('echarts', '{"series": [{"type": "pie", "data": [1]}]}')).toMatchObject({ kind: 'chart' })
  expect(wantedFromFence('tgk', '{"url": "example.com"}')).toMatchObject({ kind: 'page' })
  expect(wantedFromFence('tgk', 'not json')).toMatchObject({ error: expect.stringContaining('Invalid JSON') })
})

test('calculates inline cell dimensions within viewport bounds', () => {
  expect(inlineCells('chart', 140, 44, CELL, undefined)).toEqual({ cols: 140, rows: 25 })
  expect(inlineCells('page', 140, 44, CELL, undefined)).toEqual({ cols: 140, rows: 32 })
  expect(inlineCells('chart', 140, 24, CELL, undefined)).toEqual({ cols: 140, rows: 15 })
  expect(inlineCells('image', 100, 44, CELL, undefined)).toEqual({ cols: 100, rows: 32 })
  expect(inlineCells('svg', 100, 44, CELL, undefined)).toEqual({ cols: 100, rows: 32 })
  expect(inlineCells('svg', 100, 44, CELL, 10)).toEqual({ cols: 100, rows: 10 })
  expect(inlineCells('chart', 80, 44, CELL, 12)).toEqual({ cols: 80, rows: 12 })
  expect(inlineCells('chart', 80, 30, CELL, 90)).toEqual({ cols: 80, rows: 26 })
})

test('summarizes show tool inputs for the collapsed transcript row', () => {
  expect(
    summarize({ chart: { series: [{ type: 'line' }, { type: 'bar' }, { type: 'line' }] }, height: 12, look: false }),
  ).toEqual({ chart: 'line, bar chart', height: 12 })
  expect(summarize({ chart: 'option = {}', look: true })).toEqual({ chart: 'ECharts script', look: true })
  expect(summarize({ html: `<title>Report</title>${'x'.repeat(3000)}` })).toEqual({ html: 'Report (3 KB)' })
})

test('sanitizes view IDs and hashes long ones without collisions', () => {
  expect(viewId('', 'toolu_01AB')).toBe('toolu_01AB')
  expect(viewId('cmd-', 'a/b c')).toBe('cmd-a_b_c')
  const long = viewId('fence-', `${'x'.repeat(100)}1`)
  expect(long.length).toBeLessThanOrEqual(64)
  expect(long).not.toBe(viewId('fence-', `${'x'.repeat(100)}2`))
})

test('prefixes renderer errors while keeping content and load errors verbatim', () => {
  expect(failureText('content', 'TypeError: x is undefined')).toBe('TypeError: x is undefined')
  expect(failureText('load', 'host not found')).toBe('host not found')
  expect(failureText('renderer', 'process exited')).toBe('Renderer error: process exited')
})
