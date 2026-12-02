// CDN build of the inspector chunk: registers itself with the core that loaded it.
import { start } from './inspect'

const w = window as unknown as { __ionblink_chunk?: (name: string, fn: typeof start) => void }
if (w.__ionblink_chunk) w.__ionblink_chunk('i', start)
