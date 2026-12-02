// The shared client every entry point uses (one per app).

import { createClient } from './client'
import { rnEnv } from './rn'

export const ionblink = createClient(rnEnv())
