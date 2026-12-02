// GENERATED from packages/shared/src/phone-replay.ts by `bun run sync`. Edit that file, not this copy.
// A phone's replay in rrweb's shape (PROTOCOL.md, "Phone replays"): what ionblink-react-native records and what the
// server's frames step and IonBlink's rrweb player read. The phone's frames are masked screenshots; each event here is
// plain rrweb 2.x, so any rrweb player plays them unchanged:
//
//   Meta (4)                { href: the screen, width, height } in points: at the start, on rotation, every checkout
//   Custom (5) ib.mobile    { v, platform, format, mask }: tells the server the frames are pictures masked on the phone
//   FullSnapshot (2)        a tiny document whose body is one <img> the size of the screen, src = the masked frame
//   Mutation (3, source 0)  the next frame: that one <img>'s src, so the player swaps pictures without a rebuild
//   MouseInteraction (3, 2) TouchStart (7) / TouchEnd (9) at the finger, in points
//   TouchMove (3, source 6) positions while a finger moves (drags, scrolls)
//   Custom (5) $screen      { name } at each screen change

import { MOBILE_REPLAY_TAG, type MaskLevel, type MobileReplayMark, type RrwebEvent } from './protocol'

/** rrweb's numbers (rrweb 2.x `EventType`, `IncrementalSource`, `MouseInteractions`). */
export const RR = { FULL: 2, INCR: 3, META: 4, CUSTOM: 5, MUTATION: 0, MOUSE: 2, TOUCH_MOVE: 6, TOUCH_START: 7, TOUCH_END: 9 } as const

/** The node id of the one picture in a phone's document. */
export const PHONE_IMG_ID = 8

function css(w: number, h: number): string {
  return `html,body{margin:0;padding:0;background:#000;overflow:hidden;width:${w}px;height:${h}px}img{position:absolute;left:0;top:0;display:block;width:${w}px;height:${h}px}`
}

/** The one-picture document, as rrweb serializes a DOM. */
export function frameDocument(src: string, w: number, h: number): unknown {
  return {
    type: 0,
    id: 1,
    childNodes: [
      { type: 1, id: 2, name: 'html', publicId: '', systemId: '' },
      {
        type: 2,
        id: 3,
        tagName: 'html',
        attributes: {},
        childNodes: [
          { type: 2, id: 4, tagName: 'head', attributes: {}, childNodes: [{ type: 2, id: 5, tagName: 'style', attributes: {}, childNodes: [{ type: 3, id: 6, textContent: css(w, h), isStyle: true }] }] },
          { type: 2, id: 7, tagName: 'body', attributes: {}, childNodes: [{ type: 2, id: PHONE_IMG_ID, tagName: 'img', attributes: { src, width: String(w), height: String(h), alt: '' }, childNodes: [] }] },
        ],
      },
    ],
  }
}

/** A frame as an image `data:` URL. */
export const frameSrc = (mime: string, base64: string): string => 'data:' + mime + ';base64,' + base64

/** What a new screen (or a checkout) starts with: Meta, the ib.mobile mark, and a full snapshot of the frame. */
export function phoneSnapshot(t: number, o: { href: string; src: string; w: number; h: number; platform: string; mask: MaskLevel }): RrwebEvent[] {
  const format = o.src.slice(5, o.src.indexOf(';')) as MobileReplayMark['format']
  const mark: MobileReplayMark = { v: 1, platform: o.platform, format, mask: o.mask }
  return [
    { type: RR.META, data: { href: o.href, width: o.w, height: o.h }, timestamp: t },
    { type: RR.CUSTOM, data: { tag: MOBILE_REPLAY_TAG, payload: mark }, timestamp: t },
    { type: RR.FULL, data: { node: frameDocument(o.src, o.w, o.h), initialOffset: { left: 0, top: 0 } }, timestamp: t },
  ]
}

/** The next frame on the same screen: the picture's src, nothing else. */
export const phoneFrame = (t: number, src: string): RrwebEvent => ({
  type: RR.INCR,
  data: { source: RR.MUTATION, texts: [], attributes: [{ id: PHONE_IMG_ID, attributes: { src } }], removes: [], adds: [] },
  timestamp: t,
})

/** A finger down or up, in points. */
export const phoneTouch = (t: number, phase: 'start' | 'end', x: number, y: number): RrwebEvent => ({
  type: RR.INCR,
  data: { source: RR.MOUSE, type: phase === 'start' ? RR.TOUCH_START : RR.TOUCH_END, id: PHONE_IMG_ID, x, y, pointerType: 2 },
  timestamp: t,
})

/** A finger's path while it moves; the event's time is the last point's, each point's `timeOffset` is relative to it. */
export function phoneMoves(points: { x: number; y: number; t: number }[]): RrwebEvent {
  const t = points[points.length - 1]!.t
  return { type: RR.INCR, data: { source: RR.TOUCH_MOVE, positions: points.map((m) => ({ x: m.x, y: m.y, id: PHONE_IMG_ID, timeOffset: m.t - t })) }, timestamp: t }
}

/** A screen change, by route pattern. */
export const phoneScreen = (t: number, name: string): RrwebEvent => ({ type: RR.CUSTOM, data: { tag: '$screen', payload: { name } }, timestamp: t })

/** A replay a phone recorded (its ib.mobile mark), not a page's DOM. */
export const isPhoneReplay = (events: RrwebEvent[]): boolean =>
  events.some((e) => e.type === RR.CUSTOM && !!e.data && (e.data as { tag?: unknown }).tag === MOBILE_REPLAY_TAG)
