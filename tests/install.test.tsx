// Tests automatic tgk downloading, checksum verification, cleanup, and error reporting.

import { expect, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { PACKAGES, TGK_VERSION } from '../hooks/install'
import { slash } from './engine'
import { CHART, begin, showRow } from './renderer'

const DATA = '/data'
const HOME = `${DATA}/tgk`
const TG = `${HOME}/${TGK_VERSION}/bin/tg`
const PACKAGE = `tgk-${TGK_VERSION}-macos-arm64`
const URL = `https://github.com/terminal-graphics/tgk/releases/download/v${TGK_VERSION}/${PACKAGE}.zip`
const WORK = `${HOME}/.download-…`
const CURL =
  'curl --fail --location --retry 2 --connect-timeout 30 --speed-limit 1024 --speed-time 60 ' +
  `--create-dirs --progress-bar --output ${WORK}/${PACKAGE}.zip ${URL}`

const PROGRESS = ['\r######                               12.0%', '\r##################                   50.5%', '\r#####################################100.0%\n']

type Machine = {
  system?: string
  installed?: boolean
  sha256?: string
  curl?: { said: string[]; code: number }
  /** Pause curl mid-download until the test calls `finish()`. */
  hold?: boolean
  /** Simulate another session finishing the install while this one is unpacking. */
  raced?: boolean
  /** Simulate an existing version folder that is missing `bin/tg`. */
  broken?: boolean
  others?: string[]
  recent?: string[]
  running?: string[]
}

async function machine($: Engine, on: On, machine: Machine = {}) {
  const ran: string[] = []
  let installed = machine.installed ?? false
  let finish = () => {}
  const held = new Promise<void>(resolve => {
    finish = resolve
  })
  const command = (argv: readonly string[]) => argv.join(' ').replace(/\.download-[a-z0-9]+-[a-z0-9]+/g, '.download-…')
  const answer = (stdout: string, exitCode = 0) => ({
    value: { exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  })
  on('fs.list', () => ({
    value: [TGK_VERSION, ...(machine.others ?? [])].map(name => ({
      name,
      kind: 'dir' as const,
      size: 0,
      mtimeMs: 0,
      isLink: false,
    })) as never,
  }))
  const stat = (path: string) => ({
    size: 0,
    mtimeMs: (machine.recent ?? []).some(name => path === `${HOME}/${name}`) ? Date.now() : 1,
  })
  on('process.run', (_, e) => {
    ran.push(command(e.argv))
    switch (e.argv[0]) {
      case 'uname':
        return answer(`${machine.system ?? 'Darwin arm64'}\n`)
      case 'shasum':
        return answer(`${machine.sha256 ?? PACKAGES['Darwin arm64']?.sha256}  ${e.argv[3] ?? ''}\n`)
      case 'sha256sum':
        return answer(`${PACKAGES['Linux x86_64']?.sha256}  ${e.argv[1] ?? ''}\n`)
      case 'unzip':
        installed ||= machine.raced === true
        return answer('')
      case 'mv':
        installed = true
        return answer('')
      case 'pgrep': {
        const path = (e.argv[2] ?? '').replace(/\\/g, '')
        return answer('', (machine.running ?? []).some(name => path === `${HOME}/${name}/`) ? 0 : 1)
      }
      default:
        return answer('')
    }
  })
  on('process.spawn', async function* (_, e) {
    ran.push(command(e.argv))
    for (const [index, text] of (machine.curl?.said ?? PROGRESS).entries()) {
      if (machine.hold === true && index === 2) {
        await held
      }
      yield { stream: 'stderr' as const, text }
    }
    return { value: { code: machine.curl?.code ?? 0, signal: null } } as never
  })
  const exists = (path: string) =>
    path === `${HOME}/${TGK_VERSION}` ? installed || machine.broken === true : installed && path === TG
  const { clock, tg } = await begin($, on, { data: DATA, exists, stat })
  await clock.settle()
  return { ran, tg, clock, finish }
}

test('installs tgk on load, reports progress in /tgk, and cleans up stale folders', async ($, on) => {
  const { ran, tg, clock, finish } = await machine($, on, { hold: true, others: ['0.0.9', '.download-left'] })
  expect((await $.command.run(slash(''))).text).toContain('Renderer: installing tgk · 50%.')
  expect((await $.command.run(slash('shot.png'))).text).toMatch(/^Showing shot\.png inline\./)
  finish()
  await clock.settle()
  expect(ran).toEqual([
    'uname -sm',
    CURL,
    `shasum -a 256 ${WORK}/${PACKAGE}.zip`,
    `unzip -q ${WORK}/${PACKAGE}.zip -d ${WORK}`,
    `mv ${WORK}/${PACKAGE} ${HOME}/${TGK_VERSION}`,
    `rm -rf ${WORK}`,
    `touch ${HOME}/${TGK_VERSION}`,
    `pgrep -f ${HOME}/0\\.0\\.9/`,
    `rm -rf ${HOME}/0.0.9`,
    `rm -rf ${HOME}/.download-left`,
  ])
  expect(tg.started).toEqual([[TG, 'serve', '--cache', `${DATA}/posters`]])
})

test('installs the tar.gz package on Linux', async ($, on) => {
  const { ran } = await machine($, on, { system: 'Linux x86_64' })
  const name = `tgk-${TGK_VERSION}-linux-x86_64`
  expect(ran).toEqual([
    'uname -sm',
    CURL.replaceAll(`${PACKAGE}.zip`, `${name}.tar.gz`),
    `sha256sum ${WORK}/${name}.tar.gz`,
    `tar -xzf ${WORK}/${name}.tar.gz -C ${WORK}`,
    `mv ${WORK}/${name} ${HOME}/${TGK_VERSION}`,
    `rm -rf ${WORK}`,
    `touch ${HOME}/${TGK_VERSION}`,
  ])
})

test('skips download when already installed and only removes idle old versions', async ($, on) => {
  const { ran } = await machine($, on, {
    installed: true,
    others: ['0.0.7', '0.0.8', '0.0.9', '.download-busy'],
    recent: ['0.0.7', '.download-busy'],
    running: ['0.0.8'],
  })
  expect(ran).toEqual([
    `touch ${HOME}/${TGK_VERSION}`,
    `pgrep -f ${HOME}/0\\.0\\.8/`,
    `pgrep -f ${HOME}/0\\.0\\.9/`,
    `rm -rf ${HOME}/0.0.9`,
  ])
})

test('keeps existing install if another session wins the race', async ($, on) => {
  const { ran, tg } = await machine($, on, { raced: true })
  expect(ran).toEqual([
    'uname -sm',
    CURL,
    `shasum -a 256 ${WORK}/${PACKAGE}.zip`,
    `unzip -q ${WORK}/${PACKAGE}.zip -d ${WORK}`,
    `rm -rf ${WORK}`,
    `touch ${HOME}/${TGK_VERSION}`,
  ])
  await $.command.run(slash('shot.png'))
  expect(tg.started).toEqual([[TG, 'serve', '--cache', `${DATA}/posters`]])
})

test('refuses to overwrite a broken version folder missing bin/tg', async ($, on) => {
  const { ran } = await machine($, on, { broken: true })
  expect((await $.command.run(slash('shot.png'))).text).toBe(
    `Couldn't install tgk: ${HOME}/${TGK_VERSION} is missing bin/tg; remove that folder to reinstall cleanly. ` +
      'Restart Claude Code to try again.',
  )
  expect(ran.filter(command => command.startsWith('mv') || command === `rm -rf ${HOME}/${TGK_VERSION}`)).toEqual([])
})

test('skips downloading when a custom tg command is configured', { options: { tg_path: '/opt/tgk/tg' } }, async ($, on) => {
  const { ran } = await machine($, on)
  expect(ran).toEqual([])
})

test('shows install progress on pending views and opens them once installed', async ($, on) => {
  const { tg, clock, finish } = await machine($, on, { hold: true })
  const shown = $.tool.run({ tool: 'mcp__tgk__show', tool_use_id: 'toolu_test', chart: CHART } as never)
  await clock.settle()
  const ui = await $.ui.mount(showRow({ isRunning: true }))
  expect((await ui.find({ type: 'Text', text: /installing tgk · 50%/ }))?.text).toBeDefined()
  expect(await ui.find({ type: 'Button' })).toBeUndefined()
  finish()
  await clock.settle()
  expect(tg.sent.filter(request => request.op === 'open').map(request => request.view)).toEqual(['toolu_test'])
  await clock.advance(8000)
  expect(await shown).toMatchObject({ result: expect.stringContaining('toolu_test') })
  await ui.unmount()
})

test('rejects packages whose SHA-256 checksum does not match', async ($, on) => {
  const { ran } = await machine($, on, { sha256: 'f'.repeat(64) })
  const failure =
    `Couldn't install tgk: ${PACKAGE}.zip failed SHA-256 verification (checksum doesn't match what this plugin expects). ` +
    'Restart Claude Code to try again.'
  expect((await $.command.run(slash(''))).text).toContain(`Renderer: stopped.\n${failure}`)
  expect((await $.command.run(slash('shot.png'))).text).toBe(failure)
  expect(ran).toEqual(['uname -sm', CURL, `shasum -a 256 ${WORK}/${PACKAGE}.zip`, `rm -rf ${WORK}`])
})

test('surfaces curl error messages when a download fails', async ($, on) => {
  const failing = { said: ['\r###                                   3.0%', '\rcurl: (22) The requested URL returned error: 404\n'], code: 22 }
  const { ran } = await machine($, on, { curl: failing })
  expect((await $.command.run(slash('shot.png'))).text).toBe(
    `Couldn't install tgk: download failed for ${URL}: The requested URL returned error: 404. ` +
      'Restart Claude Code to try again.',
  )
  expect(ran).toEqual(['uname -sm', CURL, `rm -rf ${WORK}`])
})

test('points users on unsupported platforms to the build-from-source guide', async ($, on) => {
  const { ran } = await machine($, on, { system: 'Linux aarch64' })
  expect((await $.command.run(slash('shot.png'))).text).toBe(
    'No prebuilt tgk package is available for Linux aarch64. Build tg from source ' +
      '(https://github.com/terminal-graphics/tgk#building-from-source) ' +
      'and set the plugin\'s "tg command" setting to its path.',
  )
  expect(ran).toEqual(['uname -sm'])
})
