// Shared mock Claude Code engine helpers for plugin tests.

import { mock } from 'claude-code/testing'
import type { On } from 'claude-code'

/** Sets up a fake Claude Code session with a controlled clock and minimal environment. */
export function engine(on: On, registered: string[] = [], env: Record<string, string> = {}, data?: string) {
  on('tool.register', (_, e) => {
    registered.push(`tool ${e.name}`)
    return { value: { tool: `mcp__tgk__${e.name}` } }
  })
  on('command.register', (_, e) => {
    registered.push(`command ${e.name}`)
    return { value: { command: e.name } }
  })
  on('config.list', () => ({ value: [{ key: 'theme', value: 'dark' }] as never }))
  on('settings.read', () => ({ value: {} as never }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const variables: Record<string, string> = { HOME: '/home/nobody', PATH: '/nowhere', ...env }
  on('env.get', (_, e) => ({ value: variables[e.name] }))
  const hookEnv: Record<string, string> = data === undefined ? {} : { CLAUDE_PLUGIN_DATA: data }
  on('process.hookEnv', () => ({ value: hookEnv }))
  on('ui.log', () => ({ value: undefined }))
  return mock.clock(on)
}

export function slash(args: string) {
  return {
    command: 'tgk',
    args,
    origin: { kind: 'composer' as const },
    presentation: { isFullscreen: false, columns: 120 },
  }
}
