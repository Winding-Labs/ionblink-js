// DOM helpers shared by the core (for clicks buffered before the extras chunk loads) and the extras chunk.

/** What a click "means": the nearest interactive ancestor of the clicked node. */
export const INTERACTIVE =
  'a,button,input,select,textarea,label,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=option],[role=switch],[onclick],[data-ib-name]'

export function closest(el: Element | null, sel: string): Element | null {
  if (!el || !el.closest) return null
  try {
    return el.closest(sel)
  } catch (e) {
    return null // an invalid site selector never breaks capture
  }
}

/** The element a click lands on for autocapture and the click-offset signal. */
export function actionable(target: EventTarget | null): Element | null {
  const raw = target as Element | null
  if (!raw || raw.nodeType !== 1) return null
  return closest(raw, INTERACTIVE) || raw
}

/** Its box, read once per click; null for a detached node. */
export function boxOf(el: Element | null): DOMRect | null {
  try {
    return el ? el.getBoundingClientRect() : null
  } catch (e) {
    return null // detached node: no box
  }
}
