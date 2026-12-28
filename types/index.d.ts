// State persisted in $.state so rendered views survive hot reloads.

export type ViewKind = 'chart' | 'page' | 'html' | 'svg' | 'image'

export type ViewStatus =
  | 'opening'
  | 'live'
  /** Renderer stopped; shows the last saved poster and wakes up when clicked. */
  | 'frozen'
  | 'failed'

/** Cached snapshot file displayed until live frames arrive. */
export type Poster = {
  file: string
  generation: number
  cols: number
  rows: number
}

export type ViewRecord = {
  status: ViewStatus
  /** Actual cell dimensions assigned by the renderer for inline and full-screen views. */
  inline?: { cols: number; rows: number }
  full?: { cols: number; rows: number }
  poster?: Poster
  /** Natural size of an image or SVG (in pixels or CSS pixels), plus full-screen scaling info. */
  natural?: { width: number; height: number }
  shrunk?: boolean
  fullShown?: { width: number; height: number }
  title?: string
  url?: string
  loading?: boolean
  back?: boolean
  forward?: boolean
  zoom?: number
  error?: string
  errors?: number
}

export type FullRecord = {
  view: string
  /** Link URL or tooltip text currently under the cursor. */
  hover?: string
  /** Active JS alert/confirm/prompt dialog and the user's current prompt input. */
  dialog?: { kind: 'alert' | 'confirm' | 'prompt'; message: string; default?: string }
  answer?: string
  /** Active HTML <select> popup menu items. */
  menu?: { id: number; label: string; selected: boolean; enabled: boolean; group?: string }[]
}

export type RendererRecord = {
  state: 'stopped' | 'installing' | 'starting' | 'ready' | 'failed'
  message?: string
  ladybird?: boolean
  background?: string
}

declare module 'claude-code' {
  interface PluginState {
    tgk: {
      views: StateFamily<Shaped<ViewRecord>>
      full: Shaped<FullRecord | null>
      renderer: Shaped<RendererRecord>
    }
  }
}
