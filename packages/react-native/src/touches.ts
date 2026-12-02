// The provider's root-view touch handlers, kept apart from React Native so they run in bun tests. <IonBlinkMask>'s own
// bubbling handlers run before the root's and flag the event (`nativeEvent.__ionblinkMasked`); the root then drops it
// whole, and every later phase of a touch whose start was flagged: no `$tap`, no `$rage_tap`, no replay touch.

import type { IonBlinkClient } from './client'

/** The property <IonBlinkMask> sets on a touch event's `nativeEvent`. */
export const MASKED_TOUCH = '__ionblinkMasked'

interface Touch {
  identifier: string | number
  pageX: number
  pageY: number
  timestamp: number
}

/** The part of React Native's GestureResponderEvent read here. */
export interface TouchEventLike {
  nativeEvent: { changedTouches?: readonly Touch[] }
}

// a frozen nativeEvent can't take the property: it is remembered here instead
const frozen: WeakSet<object> | null = typeof WeakSet === 'function' ? new WeakSet<object>() : null

function nativeOf(e: TouchEventLike | null | undefined): Record<string, unknown> | null {
  const n = e ? (e.nativeEvent as unknown) : null
  return n && typeof n === 'object' ? (n as Record<string, unknown>) : null
}

/** Flags a touch event as one on a masked view (<IonBlinkMask>'s handlers). Never throws. */
export function markMaskedTouch(e: TouchEventLike): void {
  const n = nativeOf(e)
  if (!n) return
  try {
    n[MASKED_TOUCH] = true
  } catch (x) {
    // frozen: strict mode throws
  }
  if (n[MASKED_TOUCH] !== true && frozen) frozen.add(n)
}

/** True when the event went through an <IonBlinkMask> on its way up to the root view. */
export function isMaskedTouch(e: TouchEventLike | null | undefined): boolean {
  const n = nativeOf(e)
  return !!n && (n[MASKED_TOUCH] === true || (!!frozen && frozen.has(n)))
}

export interface RootTouches {
  onStart(e: TouchEventLike): void
  onMove(e: TouchEventLike): void
  onEnd(e: TouchEventLike): void
  onCancel(e: TouchEventLike): void
}

/** The root view's handlers: every touch phase to `client.touch` (the replay's touch layer), and finished taps to
 *  `client.tap`, except touches on a masked view. */
export function rootTouches(client: IonBlinkClient): RootTouches {
  const downs = new Map<string | number, { x: number; y: number; t: number }>()
  /** touches whose start was on a masked view: their later phases are dropped too, wherever they go */
  const masked = new Set<string | number>()
  const changed = (e: TouchEventLike): readonly Touch[] => e.nativeEvent.changedTouches || []
  return {
    onStart(e) {
      try {
        const hidden = isMaskedTouch(e)
        for (const t of changed(e)) {
          downs.delete(t.identifier)
          if (hidden) {
            masked.add(t.identifier)
            continue
          }
          masked.delete(t.identifier) // identifiers are reused: a new touch starts clean
          downs.set(t.identifier, { x: t.pageX, y: t.pageY, t: t.timestamp })
          client.touch('start', t.pageX, t.pageY, Date.now())
        }
      } catch (x) {
        client.error(x) // never let a touch handler throw into the app
      }
    },
    onMove(e) {
      try {
        if (isMaskedTouch(e)) return
        const t = changed(e)[0]
        if (t && !masked.has(t.identifier)) client.touch('move', t.pageX, t.pageY, Date.now())
      } catch (x) {
        client.error(x)
      }
    },
    onEnd(e) {
      try {
        const hidden = isMaskedTouch(e)
        for (const t of changed(e)) {
          const d = downs.get(t.identifier)
          downs.delete(t.identifier)
          if (hidden || masked.has(t.identifier)) {
            masked.delete(t.identifier)
            continue
          }
          client.touch('end', t.pageX, t.pageY, Date.now())
          // a tap: lifted near where it went down, within a second (drags and long presses are not taps)
          if (d && Math.abs(t.pageX - d.x) + Math.abs(t.pageY - d.y) < 10 && t.timestamp - d.t < 1000) client.tap(t.pageX, t.pageY, d.t, t.timestamp)
        }
      } catch (x) {
        client.error(x)
      }
    },
    onCancel(e) {
      downs.clear()
      try {
        const t = changed(e)[0]
        const drop = isMaskedTouch(e) || (!!t && masked.has(t.identifier))
        for (const c of changed(e)) masked.delete(c.identifier)
        if (t && !drop) client.touch('cancel', t.pageX, t.pageY, Date.now())
      } catch (x) {
        client.error(x)
      }
    },
  }
}
