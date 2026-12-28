// Serializes communication with the `tg serve` child process.
//
// Why a dedicated job loop: Claude Code cancels any `$` calls made inside a `ui.render`
// hook if that row re-renders mid-flight. Routing process starts, writes, and timers
// through the long-lived `session.start` loop (see server.ts) ensures requests aren't
// silently dropped mid-render.

import type { EngineInterface } from 'claude-code'

export type ChildToken = Awaited<ReturnType<EngineInterface['process']['open']>>['token']

type SendJob = { kind: 'send'; token: ChildToken; text: string; done: (sent: boolean) => void }
type AfterJob = { kind: 'after'; ms: number; fire: () => boolean | void }
export type LineJob = SendJob | AfterJob | { kind: 'start'; done: (up: boolean) => void }

const jobs: LineJob[] = []
let wake: (() => void) | undefined
let serving = false
let loops = 0
let child: ChildToken | undefined

export function takeJobs(): number {
  serving = true
  loops += 1
  return loops
}

export async function nextJob(loop: number): Promise<LineJob | undefined> {
  for (;;) {
    if (loop !== loops) {
      return undefined
    }
    const job = jobs.shift()
    if (job !== undefined) {
      return job
    }
    await new Promise<void>(resolve => {
      wake = resolve
    })
  }
}

function queue(job: LineJob): void {
  jobs.push(job)
  const waking = wake
  wake = undefined
  waking?.()
}

export function perform($: EngineInterface, job: SendJob | AfterJob): void {
  try {
    if (job.kind === 'send') {
      $.process.send({ token: job.token, text: job.text }).then(
        () => job.done(true),
        () => job.done(false),
      )
    } else {
      $.clock.after(job.ms, () => {
        if (job.fire() === true) {
          $.ui.invalidate('ui.render')
        }
      })
    }
  } catch (error) {
    $.ui.log(`tgk: renderer pipe rejected ${job.kind}: ${String(error)}`, { to: 'debug' })
    if (job.kind === 'send') {
      job.done(false)
    }
  }
}

function hand($: EngineInterface, job: SendJob | AfterJob): void {
  if (serving) {
    queue(job)
  } else {
    perform($, job)
  }
}

export function startOnLine(): Promise<boolean> | undefined {
  return serving ? new Promise(done => queue({ kind: 'start', done })) : undefined
}

/** Schedules `fire` on the session clock; return true from `fire` to trigger a UI re-render. */
export function later($: EngineInterface, ms: number, fire: () => boolean | void): void {
  hand($, { kind: 'after', ms, fire })
}

export function attachChild(token: ChildToken): void {
  child = token
}

export function detachChild(token: ChildToken): void {
  if (child === token) {
    child = undefined
  }
}

export function isAttached(): boolean {
  return child !== undefined
}

export function isChild(token: ChildToken): boolean {
  return child === token
}

export function send($: EngineInterface, request: Record<string, unknown>): Promise<boolean> {
  const token = child
  if (token === undefined) {
    return Promise.resolve(false)
  }
  return new Promise(done => hand($, { kind: 'send', token, text: `${JSON.stringify(request)}\n`, done }))
}
