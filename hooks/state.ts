// Defaults and version tags for our $.state atoms.
// Each file declares its own atom() locally because `claude plugin validate` requires
// atoms to be defined inline or as a local const. Bump a shape tag whenever the stored
// record format changes so stale persisted state is discarded cleanly.

import type { AtomOptions } from 'claude-code'

import type { FullRecord, RendererRecord, ViewRecord } from '../types'

export const UNKNOWN_VIEW: ViewRecord = { status: 'opening' }
export const VIEW_SHAPE: AtomOptions = { shape: 'view-2' }

export const NO_FULL: FullRecord | null = null
export const FULL_SHAPE: AtomOptions = { shape: 'full-2' }

export const STOPPED: RendererRecord = { state: 'stopped' }
export const RENDERER_SHAPE: AtomOptions = { shape: 'renderer-3' }
