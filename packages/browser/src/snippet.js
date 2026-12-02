/* IonBlink inline snippet (readable form; `bun run build` writes the minified copy to dist/snippet.html).
 *
 * Paste it high in <head>. It defines window.ionblink as a queue, so calls made before the SDK arrives are kept in
 * order with the time they were made, then adds one async script. It never blocks parsing, never reads storage and
 * never sends anything. CSP: allow it with the page's nonce (the SDK copies the nonce to the replay chunk).
 *
 * Options are the same as ionblink.init() (JSON only): apiHost ('/ib' with a first-party proxy), mode, mask,
 * requireConsent, storage, keepQuery, app, debug. */
;(function (w, d, key, opts) {
  if (w.ionblink) return // a second copy, or the npm build already set it up
  var q = []
  var ib = (w.ionblink = { _q: q, _k: key, _o: opts || {} })
  'init event set identify page reset consent mask flush ready'.split(' ').forEach(function (m) {
    ib[m] = function () {
      q.push([m, Array.prototype.slice.call(arguments), Date.now()])
    }
  })
  var s = d.createElement('script')
  var cur = d.currentScript
  s.async = true
  s.src = (ib._o.apiHost || 'https://cdn.ionblink.com') + '/sdk/v1.js'
  if (cur && cur.nonce) s.nonce = cur.nonce
  ;(d.head || d.documentElement).appendChild(s)
})(window, document, 'IB_KEY', {})
