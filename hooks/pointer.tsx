// Client overlay for the full-screen pane: captures mouse and keyboard input and posts
// batched, sequence-numbered events back to the hooks module.
//
// Because `surface.post` coalesces unconsumed messages per frame, every post resends all
// unacknowledged events; the hooks module returns `ack` in props so nothing is dropped or
// replayed. Consecutive pointer moves collapse into the latest position.

import type { ClientModule, ClientPointerEvent } from 'claude-code'

type Props = { view: string; ack?: number; columns?: number; input?: boolean }

type Posted =
  | {
      seq: number
      kind: 'pointer'
      type: ClientPointerEvent['type']
      x: number
      y: number
      button?: string
      shift?: true
      alt?: true
      ctrl?: true
    }
  | { seq: number; kind: 'key'; key: string; ctrl?: true; shift?: true; meta?: true }

type Unnumbered = Posted extends infer Event ? (Event extends Posted ? Omit<Event, 'seq'> : never) : never
type Queue = { events: Posted[]; next: number }

const MAX_QUEUED = 256

const Pointer: ClientModule<Props, Queue> = (props, surface) => {
  const { Box, Text } = surface.elements
  const columns = Math.max(1, surface.columns)
  const rows = Math.max(1, surface.rows)
  let queue = surface.state
  if (queue === undefined) {
    queue = { events: [], next: 1 }
    const held = queue
    const enqueue = (event: Unnumbered, replacesLast = false) => {
      const numbered = { ...event, seq: held.next } as Posted
      held.next += 1
      if (replacesLast) {
        held.events[held.events.length - 1] = numbered
      } else {
        held.events.push(numbered)
      }
      held.events.splice(0, Math.max(0, held.events.length - MAX_QUEUED))
      surface.post({ view: props.view, events: held.events })
    }
    if (props.input !== false) {
      surface.onPointer(event => {
        const at = {
          x: event.fine?.x ?? event.x + 0.5,
          y: event.fine?.y ?? event.y + 0.5,
        }
        const last = held.events[held.events.length - 1]
        // Replace an earlier unacked move with a fresh seq number so the latest position still delivers.
        const again =
          event.type === 'move' && last?.kind === 'pointer' && last.type === 'move' && last.button === event.button
        enqueue(
          {
            kind: 'pointer',
            type: event.type,
            ...at,
            ...(event.button === undefined ? {} : { button: event.button }),
            ...(event.shift ? { shift: true as const } : {}),
            ...(event.alt ? { alt: true as const } : {}),
            ...(event.ctrl ? { ctrl: true as const } : {}),
          },
          again,
        )
      })
      surface.onKey(event => {
        enqueue({
          kind: 'key',
          key: event.key,
          ...(event.ctrl ? { ctrl: true as const } : {}),
          ...(event.shift ? { shift: true as const } : {}),
          ...(event.meta ? { meta: true as const } : {}),
        })
      })
    }
    surface.setState(queue)
  }
  const ack = props.ack ?? 0
  if ((queue.events[0]?.seq ?? Number.POSITIVE_INFINITY) <= ack) {
    queue.events = queue.events.filter(event => event.seq > ack)
  }
  // When Claude Code briefly docks the pane narrower while closing it, cover the image with
  // spaces so a clipped strip of the full-screen view doesn't flash on screen.
  if (props.columns !== undefined && surface.columns < props.columns) {
    const blank = ' '.repeat(columns)
    return (
      <Box flexDirection="column" width={columns} height={rows}>
        {Array.from({ length: rows }, (_, row) => (
          <Text key={`tgk-cover-${row}`}>{blank}</Text>
        ))}
      </Box>
    )
  }
  return <Box width={columns} height={rows} />
}

export default Pointer
