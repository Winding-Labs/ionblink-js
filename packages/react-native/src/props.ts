// GENERATED from packages/shared/src/props.ts by `bun run sync`. Edit that file, not this copy.
// Validation of what app code passes in: JSON values only, at most 50 keys, depth 3, strings cut at 1,024 characters.
// Event props are scrubbed of PII; set() traits are explicit and are not.

import type { Json, Props } from './protocol'
import { LIMITS } from './protocol'
import { scrub } from './scrub'

export function clean(v: unknown, scrubStrings: boolean, depth = 0): Json | undefined {
  if (v === null) return null
  switch (typeof v) {
    case 'string':
      // cut before scrubbing (bounded work: 2 MB took 0.3 s), keeping room for an email across the cut (maxString +
      // 320), then cut to the limit
      return (scrubStrings ? scrub(v.slice(0, 1344)) : v).slice(0, LIMITS.maxString)
    case 'number':
      return isFinite(v) ? v : undefined
    case 'boolean':
      return v
    case 'object': {
      if (depth >= 3) return undefined
      if (v instanceof Date) return isNaN(v.getTime()) ? undefined : v.toISOString()
      if (Array.isArray(v)) {
        const out: Json[] = []
        for (const x of v.slice(0, LIMITS.maxProps)) {
          const c = clean(x, scrubStrings, depth + 1)
          if (c !== undefined) out.push(c)
        }
        return out
      }
      const o: Record<string, Json> = {}
      let n = 0
      for (const k in v as Record<string, unknown>) {
        if (n >= LIMITS.maxProps) break
        // '__proto__' (an own key from JSON.parse) would set the result's prototype instead of a key
        if (k === '__proto__' || !Object.prototype.hasOwnProperty.call(v, k)) continue
        const c = clean((v as Record<string, unknown>)[k], scrubStrings, depth + 1)
        if (c !== undefined) {
          o[k.slice(0, LIMITS.maxName)] = c
          n++
        }
      }
      return o
    }
    default:
      return undefined
  }
}

export function cleanProps(p: unknown, scrubStrings: boolean): Props | undefined {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return undefined
  const o = clean(p, scrubStrings) as Props
  if (JSON.stringify(o).length > 8192) return { _truncated: true }
  return Object.keys(o).length ? o : undefined
}

/** App event names: 1-64 characters, not starting with '$' (reserved for the SDK). */
export function validName(n: unknown): n is string {
  return typeof n === 'string' && n.trim().length > 0 && n.length <= LIMITS.maxName && n.charAt(0) !== '$'
}
