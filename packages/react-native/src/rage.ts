// GENERATED from packages/shared/src/rage.ts by `bun run sync`. Edit that file, not this copy.
// Rage clicks: 3 or more clicks, each within 1,000 ms and 30 px (Manhattan) of the previous one (PostHog's numbers).
// Fires once per streak, when the streak reaches `n`. The same detector serves taps.

export interface RageOptions {
  n?: number
  ms?: number
  px?: number
}

/** Returns a function that takes each click and answers the streak length when it reaches `n`, else 0. */
export function createRage(o: RageOptions = {}): (t: number, x: number, y: number) => number {
  const n = o.n || 3
  const ms = o.ms || 1000
  const px = o.px || 30
  let lt = -1e12, lx = 0, ly = 0, count = 0
  return (t, x, y) => {
    if (t - lt <= ms && Math.abs(x - lx) + Math.abs(y - ly) <= px) count++
    else count = 1
    lt = t
    lx = x
    ly = y
    return count === n ? count : 0
  }
}

/** Labels that are clicked repeatedly on purpose (carousels, steppers). */
export const RAGE_IGNORE = /^(next|prev|previous|more|less|[<>+-]|›|‹|»|«)$/i
