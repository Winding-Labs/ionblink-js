// npm build of the replay chunk: the recorder, with the inspector chunk (console and network) as a dynamic import of
// its own, so the app's bundler splits it out and loads it only for a recording the site turned it on for.
import { start as record } from './replay'
import type { ReplayStart } from './types'

export const start: ReplayStart = (api) => record(api, () => import('./inspect').then((m) => m.start))
