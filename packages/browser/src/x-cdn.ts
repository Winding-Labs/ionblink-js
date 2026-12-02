// CDN build of the extras chunk: registers itself with the core that loaded it.
import { start } from './x'

const w = window as unknown as { __ionblink_chunk?: (name: string, fn: typeof start) => void }
if (w.__ionblink_chunk) w.__ionblink_chunk('x', start)
