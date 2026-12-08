// IonBlink session replay on iOS: one masked, downscaled screenshot of the app's key window per call, for the JS
// recorder (src/replay.ts), which decides when to call, turns frames into rrweb events and sends them.
//
// One capture, on the main thread:
//   1. walk the key window's views and collect mask rects (window points) by the level JS asks for:
//        off          the screen as people see it, what they type included. Only secrets: secure text entry (and a
//                     field once seen secure: a "show password" toggle), password, one-time-code and card fields
//                     (textContentType), text that reads as an API key, a JWT, a long token, a card number (Luhn), an
//                     IBAN or a US SSN (`secretText`, the web SDK's scrubSecrets) in a label, React Native text or a
//                     text input, and views marked `ionblink-no-capture` (or `ph-no-capture`) as below. Plain text
//                     inputs, text, images, web views, maps, video and unknown views show as drawn (a GPU-drawn view
//                     may come out black: drawHierarchy can't read it). Touches on secret fields are dropped.
//        always       every text input (TextInput: RCTUITextField, RCTUITextView; secure and sensitive ones drop their
//                     touches too), web views, maps and video, GPU-drawn views (Metal, OpenGL: Skia), camera previews,
//                     remote (out-of-process) views, PDFs, native charts, every layer that draws inside a SwiftUI (or
//                     UIKit) hosting view (the whole view when one animates), and views marked
//                     `ionblink-no-capture` (or PostHog's `ph-no-capture`) with everything below them: each
//                     descendant's own rect is masked too, so children that overflow a wrapper (or sit anywhere,
//                     absolutely positioned) are covered, and touches on any of them are dropped
//        inputs       nothing more (the lowest level but `off`)
//        controls     + all text (RN Text, UILabel) except text inside a button, link or UIControl, + all images
//        text         + all text and all images (the default: as strict as PostHog's maskAllTextInputs +
//                     maskAllImages), + every other leaf view (no subviews) whose class isn't on the short known-safe
//                     list (`safeLeaves`): what an unknown view draws can't be told, so it is masked
//      `ionblink-unmask` (or `ph-no-mask`) on a view unmasks plain text and images below it, nothing else: text
//      inputs, sensitive fields and the always-masked views above stay masked.
//      Marks are whole whitespace-separated tokens of the testID (accessibilityIdentifier); `ionblink-no-capture` and
//      `ph-no-capture` also count as a token of the accessibilityLabel (as PostHog reads them), an unmask never does.
//      A rect is the view's model frame, clipped by clipping ancestors; under an animating ancestor, its union with the
//      presentation frame. Past 4,000 views the walk stops and the frame is dropped: masking fails closed.
//      A screen in motion gives no frame (`dropped: moving`, and JS looks again 250 ms later): a view whose layer is
//      animating or whose on-screen (presentation) position, size, transform or opacity differs from its model (a
//      push or pop, a modal, a layout or keyboard animation; UIKit drives some transitions with presentation
//      modifiers that leave no animation keys), or a scroll view being dragged or decelerating, with a mask inside.
//      drawHierarchy shows what is on screen, which then trails the model frames the masks come from. A view whose
//      model alpha is 0 is still walked while it shows on screen (UIKit zeroes a leaving screen's alpha as its fade
//      starts).
//      Stale pixels give no frame either (`dropped: settling`, and JS looks again 600 ms later): every look keeps its
//      walk's mask rects (dropped and `same` looks too), and when a rect of the previous walk is missing from this one
//      (a masked view went away, and the screen may still show it with no mask over it), or there is no previous walk
//      (the first look, the first after a resume: JS sends `fresh`, or after a walk that stopped early), nothing is
//      drawn.
//   2. drawHierarchy(afterScreenUpdates: false) into a bitmap at most `maxWidth` pixels wide (one pixel per point on
//      a phone), then the masks are painted over it in the same pass. Nothing unmasked leaves this function.
// Then, off the main thread: a sampled hash of the pixels (an unchanged screen answers `same` and is never encoded),
// and WebP at `quality` through libwebp (IonBlinkWebP; ImageIO can't encode WebP), or JPEG without it, base64.

import ExpoModulesCore
import UIKit
import WebKit

struct IonBlinkCaptureOptions: Record {
  @Field var maxWidth: Double = 480
  @Field var quality: Double = 0.45
  @Field var mask: String = "text"
  @Field var lastHash: String? = nil
  @Field var debug: Bool = false
  /// the first look since the recorder started or resumed: forget the previous walk
  @Field var fresh: Bool = false
}

public class IonBlinkReplayModule: Module {
  public func definition() -> ModuleDefinition {
    Name("IonBlinkReplay")

    // v 2: knows the `off` level (0.1.4); JS sends `inputs` for `off` to v 1
    Function("info") { () -> [String: Any] in
      ["v": 2, "format": IonBlinkWebP.available() ? "webp" : "jpeg", "platform": "ios"]
    }

    AsyncFunction("capture") { (o: IonBlinkCaptureOptions, promise: Promise) in
      IonBlinkCapture.run(o, promise)
    }.runOnQueue(.main)
  }
}

private let encodeQueue = DispatchQueue(label: "com.ionblink.replay.encode", qos: .utility)

/// A mask rect rounded to half points, to compare one walk with the next.
struct IonBlinkRectKey: Hashable {
  let x: Int, y: Int, w: Int, h: Int

  init(_ r: CGRect) {
    x = IonBlinkRectKey.q(r.minX)
    y = IonBlinkRectKey.q(r.minY)
    w = IonBlinkRectKey.q(r.width)
    h = IonBlinkRectKey.q(r.height)
  }

  static func q(_ v: CGFloat) -> Int {
    guard v.isFinite else { return Int.min }
    return Int((max(-1e7, min(1e7, v)) * 2).rounded())
  }
}

enum IonBlinkCapture {
  /// The previous walk's mask rects (every look's, dropped and `same` ones too); nil when there is none: the first
  /// look, the first after a resume, or after a walk that stopped early (too many views, or motion). Main thread only.
  static var previous: Set<IonBlinkRectKey>? = nil

  static func run(_ o: IonBlinkCaptureOptions, _ promise: Promise) {
    let t0 = CACurrentMediaTime()
    if o.fresh { previous = nil }
    guard UIApplication.shared.applicationState == .active, let window = keyWindow() else {
      promise.resolve(nil)
      return
    }
    let bounds = window.bounds
    if bounds.width < 1 || bounds.height < 1 {
      promise.resolve(nil)
      return
    }
    // an unknown level is `text`: a newer JS's level masks as much as this module can
    let level = o.mask == "off" ? -1 : o.mask == "inputs" ? 0 : o.mask == "controls" ? 1 : 2
    let walk = IonBlinkWalk(window: window, level: level, debug: o.debug)
    walk.walk(window, clip: bounds, unmasked: false, interactive: false, animated: false, blocked: false)
    // debug: what the walk saw, on every answer (a dropped look too)
    let dbg: [String: Any] = walk.classes.map { ["classes": $0, "big": walk.big ?? []] } ?? [:]
    if walk.over {
      // too many views to be sure every sensitive one was found: no frame
      previous = nil
      promise.resolve(dbg.merging(["dropped": "views", "ms": ms(t0)]) { _, b in b })
      return
    }
    if walk.moving {
      previous = nil // the walk stopped at the motion, so it doesn't know every rect
      promise.resolve(dbg.merging(["dropped": "moving", "ms": ms(t0)]) { _, b in b })
      return
    }
    let current = Set(walk.masks.map { IonBlinkRectKey($0) })
    let gone = previous.map { !$0.isSubset(of: current) } ?? true
    previous = current
    if gone {
      // a masked view went away since the last walk (or there was none): the screen may still show its pixels
      promise.resolve(dbg.merging(["dropped": "settling", "ms": ms(t0)]) { _, b in b })
      return
    }
    let scale = min(1.0, max(0.25, CGFloat(o.maxWidth) / bounds.width))
    let fmt = UIGraphicsImageRendererFormat()
    fmt.scale = scale
    fmt.opaque = true
    var drawn = false
    let image = UIGraphicsImageRenderer(bounds: bounds, format: fmt).image { ctx in
      UIColor.black.setFill()
      ctx.fill(bounds)
      drawn = window.drawHierarchy(in: bounds, afterScreenUpdates: false)
      let cg = ctx.cgContext
      for r in walk.masks {
        cg.setFillColor(UIColor(white: 0.62, alpha: 1).cgColor)
        let path = UIBezierPath(roundedRect: r, cornerRadius: min(4, r.height / 4))
        cg.addPath(path.cgPath)
        cg.fillPath()
      }
    }
    let mainMs = ms(t0)
    if !drawn {
      promise.resolve(["dropped": "draw", "ms": mainMs])
      return
    }
    let noTouch = walk.noTouch.map { [Double($0.minX), Double($0.minY), Double($0.width), Double($0.height)] }
    let quality = CGFloat(min(0.95, max(0.1, o.quality)))
    let last = o.lastHash
    encodeQueue.async {
      let t1 = CACurrentMediaTime()
      let hash = pixelHash(image)
      var out: [String: Any] = [
        "ms": mainMs, "w": Int(image.size.width * image.scale), "h": Int(image.size.height * image.scale),
        "sw": Double(bounds.width), "sh": Double(bounds.height), "hash": hash, "noTouch": noTouch, "masks": walk.masks.count,
      ]
      for (k, v) in dbg { out[k] = v }
      if hash == last {
        out["same"] = true
        out["bgMs"] = ms(t1)
        promise.resolve(out)
        return
      }
      var mime = "image/webp"
      var encoded: Data? = nil
      if let cg = image.cgImage { encoded = IonBlinkWebP.encode(cg, quality: Float(quality)) }
      if encoded == nil {
        mime = "image/jpeg"
        encoded = image.jpegData(compressionQuality: quality)
      }
      guard let data = encoded else {
        promise.resolve(["dropped": "encode", "ms": mainMs])
        return
      }
      out["data"] = data.base64EncodedString()
      out["mime"] = mime
      out["bytes"] = data.count
      out["bgMs"] = ms(t1)
      promise.resolve(out)
    }
  }

  static func ms(_ t0: CFTimeInterval) -> Double {
    (CACurrentMediaTime() - t0) * 1000
  }

  static func keyWindow() -> UIWindow? {
    let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.filter { $0.activationState == .foregroundActive }
    for s in scenes {
      if let w = s.windows.first(where: { $0.isKeyWindow }) { return w }
    }
    return scenes.first?.windows.first(where: { !$0.isHidden && $0.windowLevel == .normal })
  }

  /// FNV-1a over a sample of the bitmap (every 7th byte): enough to tell a changed screen, about a millisecond.
  static func pixelHash(_ image: UIImage) -> String {
    guard let cg = image.cgImage, let data = cg.dataProvider?.data, let p = CFDataGetBytePtr(data) else { return "" }
    let n = CFDataGetLength(data)
    var h: UInt64 = 0xcbf29ce484222325
    var i = 0
    while i < n {
      h = (h ^ UInt64(p[i])) &* 0x100000001b3
      i += 7
    }
    return String(h, radix: 36) + "." + String(n, radix: 36)
  }
}

final class IonBlinkWalk {
  let window: UIWindow
  let level: Int
  var masks: [CGRect] = []
  var noTouch: [CGRect] = []
  var visited = 0
  var over = false
  /// masked content is moving (an animation or a scroll): the pixels can't be matched to these rects
  var moving = false
  var classes: [String: Int]?
  /// how many of Stripe's views the `off` walk is inside
  var payDepth = 0
  /// debug: the class and rect of each mask over a quarter of the window ("Class WxH@x,y"), so a screen that comes out
  /// all grey says why
  var big: [String]?
  static let maxViews = 4000

  static let paragraph: AnyClass? = NSClassFromString("RCTParagraphComponentView")
  static let rnText: AnyClass? = NSClassFromString("RCTTextView")
  /// the view newer React Native draws a paragraph's text in, inside RCTParagraphComponentView
  static let paragraphText: AnyClass? = NSClassFromString("RCTParagraphTextView")
  static let svg: AnyClass? = NSClassFromString("RNSVGSvgView")
  /// React Native's multiline TextInput, whose `placeholder` is an NSString property
  static let rnTextView: AnyClass? = NSClassFromString("RCTUITextView")
  /// Views that draw what we can't see into: maps, video, payment sheets, platform web views, the snapshot and portal
  /// views UIKit shows other views' pixels through during transitions, remote views (another process draws them:
  /// system pickers and sheets), PDFs and native charts (DGCharts). (SwiftUI's hosting views: maskHosted.) Masked at every level, matched by class name. So is any view whose layer the GPU or a media pipeline
  /// fills (gpuLayers: Metal and OpenGL, so React Native Skia, games and charts drawn there; camera previews and
  /// video), since its text never reaches a UILabel.
  static let sandboxed = ["MKMapView", "AVPlayerView", "AVPlayerLayerView", "PKPaymentButton", "RNCWebView", "WKContentView", "_UIReplicantView", "_UIPortalView", "UIPortalView", "_UISnapshotView", "_UIRemoteView", "PDFView", "ChartViewBase"]
  /// The same base classes matched as kinds too, so their subclasses (LineChartView, an app's own PDFView) count:
  /// the ones this app links.
  static let sandboxedKinds: [AnyClass] = ["PDFView", "DGCharts.ChartViewBase", "Charts.ChartViewBase"].compactMap { NSClassFromString($0) }
  /// Leaf views (no subviews) that draw nothing of their own beyond a background, border or shadow: the only leaf
  /// classes the `text` level leaves unmasked (exact class names, not subclasses), with React Native's development
  /// overlay (full screen; it only outlines views for the debugger). Any other leaf that isn't text, an image or an
  /// input (a chart, a custom drawing, a native view a library adds) is masked there, since the walk can't tell what it
  /// draws, unless it provably draws nothing (drawsNothing).
  static let safeLeaves: Set<String> = ["UIView", "RCTViewComponentView", "RCTView", "RCTDebuggingOverlay", "RCTDebuggingOverlayComponentView"]
  static let sensitive: Set<UITextContentType> = [
    .newPassword, .oneTimeCode, .creditCardNumber, .telephoneNumber, .emailAddress, .password, .username, .name,
    .nickname, .middleName, .familyName, .givenName, .nameSuffix, .namePrefix, .organizationName, .location,
    .fullStreetAddress, .streetAddressLine1, .streetAddressLine2, .addressCity, .addressState, .addressCityAndState,
    .postalCode,
  ]
  /// Fields whose taps are dropped too: a PIN pad or a password can't be rebuilt from where the finger went.
  static let noTouchTypes: Set<UITextContentType> = [.newPassword, .oneTimeCode, .creditCardNumber, .password]
  /// The fields the `off` level masks by type: passwords, one-time codes and every card field (the web's `cc-*`).
  static let secretTypes: Set<UITextContentType> = {
    var s: Set<UITextContentType> = [.password, .newPassword, .oneTimeCode, .creditCardNumber]
    if #available(iOS 17.0, *) {
      s.formUnion([
        .creditCardSecurityCode, .creditCardName, .creditCardGivenName, .creditCardMiddleName, .creditCardFamilyName,
        .creditCardExpiration, .creditCardExpirationMonth, .creditCardExpirationYear, .creditCardType,
      ])
    }
    return s
  }()
  /// Text fields and views seen with secure text entry, with the React tag they had: a "show password" toggle turns it
  /// off and the password shows as plain text, so at `off` such a field stays masked (rrweb's data-rr-is-password on the
  /// web) while it shows the same React view. Fabric recycles a text input's view for another TextInput under a new tag,
  /// which ends the mark. Weak keys, main thread only.
  static let wasSecure = NSMapTable<UIView, NSNumber>.weakToStrongObjects()
  static let attributedTextSel = NSSelectorFromString("attributedText")

  init(window: UIWindow, level: Int, debug: Bool) {
    self.window = window
    self.level = level
    if debug {
      classes = [:]
      big = []
    }
  }

  private func add(_ r: CGRect, touch: Bool = false, by v: UIView) {
    if r.isNull || r.isEmpty { return }
    if big != nil && r.width * r.height > window.bounds.width * window.bounds.height / 4 {
      big!.append("\(NSStringFromClass(type(of: v))) \(Int(r.width))x\(Int(r.height))@\(Int(r.minX)),\(Int(r.minY))")
    }
    masks.append(r)
    if touch { noTouch.append(r) }
  }

  /// The layer shows somewhere other than its model says (mid-animation): position, size, transform or opacity.
  /// A view whose layer is a plain CALayer with no contents and no sublayers: it shows its background colour, border
  /// and shadow and nothing else (a view that draws itself gets contents; a text, shape, gradient, video or GPU layer
  /// is another class), so there is nothing in it to mask.
  static func drawsNothing(_ v: UIView) -> Bool {
    let l = v.layer
    return type(of: l) == CALayer.self && l.contents == nil && (l.sublayers?.isEmpty ?? true)
  }

  static func shifted(_ p: CALayer, _ m: CALayer) -> Bool {
    let a = p.position, b = m.position
    if abs(a.x - b.x) > 0.5 || abs(a.y - b.y) > 0.5 { return true }
    if abs(p.bounds.width - m.bounds.width) > 0.5 || abs(p.bounds.height - m.bounds.height) > 0.5 { return true }
    if abs(p.bounds.origin.x - m.bounds.origin.x) > 0.5 || abs(p.bounds.origin.y - m.bounds.origin.y) > 0.5 { return true }
    if abs(p.opacity - m.opacity) > 0.01 { return true }
    return !CATransform3DEqualToTransform(p.transform, m.transform)
  }

  /// The view's rect in window points: its model frame, and its presentation frame while it or an ancestor animates.
  private func rectOf(_ v: UIView, animated: Bool) -> CGRect {
    var r = v.convert(v.bounds, to: window)
    if animated, let p = v.layer.presentation(), let wp = window.layer.presentation() {
      let pr = p.convert(p.bounds, to: wp)
      if !pr.isNull && pr.width.isFinite && pr.height.isFinite { r = r.union(pr) }
    }
    return r
  }

  private func isA(_ v: UIView, _ c: AnyClass?) -> Bool {
    guard let c = c else { return false }
    return v.isKind(of: c)
  }

  private func isText(_ v: UIView) -> Bool {
    v is UILabel || isA(v, IonBlinkWalk.paragraph) || isA(v, IonBlinkWalk.rnText) || isA(v, IonBlinkWalk.paragraphText)
  }

  static let gpuLayers = ["CAMetalLayer", "CAEAGLLayer", "AVPlayerLayer", "AVCaptureVideoPreviewLayer", "AVSampleBufferDisplayLayer"]

  private func isSandboxed(_ v: UIView) -> Bool {
    if v is WKWebView { return true }
    let name = NSStringFromClass(type(of: v))
    if IonBlinkWalk.sandboxed.contains(where: { name.contains($0) }) { return true }
    if IonBlinkWalk.sandboxedKinds.contains(where: { v.isKind(of: $0) }) { return true }
    let layer = NSStringFromClass(type(of: v.layer))
    return IonBlinkWalk.gpuLayers.contains { layer.contains($0) }
  }

  /// Layer classes that draw (besides any layer with contents).
  static let drawingLayers: [AnyClass] = [CATextLayer.self, CAShapeLayer.self, CAGradientLayer.self, CAEmitterLayer.self, CATiledLayer.self]

  /// The layer draws something of its own: it has contents (a bitmap: text, an image, a view that drew itself), or is a
  /// text, shape, gradient, emitter, tiled, GPU or media layer, or one of SwiftUI's drawing layers.
  static func layerDraws(_ l: CALayer) -> Bool {
    if l.contents != nil { return true }
    if drawingLayers.contains(where: { l.isKind(of: $0) }) { return true }
    let n = NSStringFromClass(type(of: l))
    return gpuLayers.contains { n.contains($0) } || n.contains("Drawing") || n.contains("RBLayer") || n.contains("Image")
      || n.contains("Text")
  }

  /// A hosting view (SwiftUI, and UIKit's own: iOS 26's floating bar container fills the window) draws with layers, not
  /// views the walk can read. Each layer in it that draws is masked (at every level, clipped by the ancestors' clip, not
  /// the view's bounds); the whole view is masked when its own layer draws, a layer in it animates or copies others (a
  /// replicator), or there are too many layers to look at.
  private func maskHosted(_ v: UIView, clip: CGRect, animated: Bool) {
    let r = rectOf(v, animated: animated).intersection(clip)
    var drawn: [CGRect] = []
    var seen = 0
    var whole = IonBlinkWalk.layerDraws(v.layer)
    func visit(_ l: CALayer) {
      for s in l.sublayers ?? [] {
        if whole { return }
        if s.isHidden || s.opacity < 0.01 { continue }
        seen += 1
        if seen > 500 || s is CAReplicatorLayer || s.animationKeys()?.isEmpty == false {
          whole = true
          return
        }
        if IonBlinkWalk.layerDraws(s) { drawn.append(s.convert(s.bounds, to: window.layer).intersection(clip)) }
        visit(s) // a sublayer can reach past its parent's bounds
      }
    }
    if !whole { visit(v.layer) }
    if big != nil { big!.append("\(NSStringFromClass(type(of: v))) hosted: \(seen) layers, \(drawn.count) drawn\(whole ? ", whole" : "")") }
    if whole {
      add(r, by: v)
      return
    }
    for d in drawn { add(d, by: v) }
  }

  /// The text a text view shows: a UILabel's, a React Native paragraph's (`attributedText`, public for introspection),
  /// or the old architecture's RCTTextView's (its accessibility label is its text unless the app set one).
  private func textOf(_ v: UIView) -> String? {
    if let l = v as? UILabel { return l.attributedText?.string ?? l.text }
    if isA(v, IonBlinkWalk.rnText) { return v.accessibilityLabel }
    if v.responds(to: IonBlinkWalk.attributedTextSel), let a = v.perform(IonBlinkWalk.attributedTextSel)?.takeUnretainedValue() as? NSAttributedString {
      return a.string
    }
    return nil
  }

  /// The `off` level: secure text entry (now, or before on the same React view), or a password, one-time-code or card
  /// field.
  private func secretField(_ v: UIView, secure: Bool, type: UITextContentType?) -> Bool {
    // React Native's text field is a subview of the component view that holds the React tag (0 while recycled)
    let tag = v.tag != 0 ? v.tag : (v.superview?.tag ?? 0)
    if secure {
      IonBlinkWalk.wasSecure.setObject(NSNumber(value: tag), forKey: v)
      return true
    }
    if let was = IonBlinkWalk.wasSecure.object(forKey: v) {
      if was.intValue == tag { return true }
      IonBlinkWalk.wasSecure.removeObject(forKey: v) // recycled for another TextInput
    }
    guard let t = type else { return false }
    return IonBlinkWalk.secretTypes.contains(t)
  }

  /// The `off` level's walk: only secrets are masked (secret fields, secret text); everything else shows as drawn, and
  /// every view is walked into (a marked view or a secret field can sit anywhere, inside a web view's or a hosting
  /// view's subviews too).
  private func walkOff(_ v: UIView, visible: CGRect, childClip: CGRect, anim: Bool) {
    // inside one of Stripe's views (a card field, the payment sheet in the app's window) every text field is a secret
    let n = NSStringFromClass(type(of: v))
    let pay = n.hasPrefix("STP") || n.hasPrefix("Stripe")
    if pay { payDepth += 1 }
    defer { if pay { payDepth -= 1 } }
    if let f = v as? UITextField {
      let secret = secretField(f, secure: f.isSecureTextEntry, type: f.textContentType) || namedSecret(f, placeholder: f.placeholder)
      if secret || secretText(f, f.text) { add(visible, touch: secret, by: v) }
      return
    }
    if let t = v as? UITextView {
      let secret = secretField(t, secure: t.isSecureTextEntry, type: t.textContentType)
        || (t.isEditable && namedSecret(t, placeholder: isA(t, IonBlinkWalk.rnTextView) ? IonBlinkWalk.string(t, IonBlinkWalk.placeholderSel) : nil))
      if secret || secretText(t, t.text) {
        add(visible, touch: secret, by: v)
        return
      }
      if t.isEditable { return } // a text input: its own subviews are its caret and placeholder
    } else if let w = v as? WKWebView {
      // shown as drawn, but while a password, one-time-code or card field in it has the keyboard, masked: the field's
      // last typed character shows for a moment. Nothing of the app's can sit inside, so it isn't walked into.
      if IonBlinkWalk.webSecretFocus(w) { add(visible, touch: true, by: v) }
      return
    } else if isText(v) && secretText(v, textOf(v)) {
      add(visible, by: v)
      return
    }
    for s in v.subviews {
      walk(s, clip: childClip, unmasked: false, interactive: false, animated: anim, blocked: false)
      if over { return }
    }
  }

  /// The key of the last secret-text answer a view keeps (an associated object, so it goes with the view): a text is
  /// read again each look, but the patterns run only when it changed. Main thread only.
  static var memoKey: UInt8 = 0

  private func secretText(_ v: UIView, _ s: String?) -> Bool {
    guard let s = s, !s.isEmpty else { return false }
    if let m = objc_getAssociatedObject(v, &IonBlinkWalk.memoKey) as? IonBlinkSecretMemo, m.text == s { return m.secret }
    let secret = IonBlinkSecret.text(s)
    objc_setAssociatedObject(v, &IonBlinkWalk.memoKey, IonBlinkSecretMemo(s, secret), .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
    return secret
  }

  /// A text input named for a secret, as the web SDK reads an input's name and id: its testID (React Native sets it as
  /// the field's accessibilityIdentifier) or its placeholder (`IonBlinkSecret.named`), or any text field in one of
  /// Stripe's views (card, CVC and expiry fields that may carry no content type).
  private func namedSecret(_ v: UIView, placeholder: String?) -> Bool {
    if payDepth > 0 { return true }
    return IonBlinkSecret.named(id: v.accessibilityIdentifier, placeholder: placeholder)
  }

  static let placeholderSel = NSSelectorFromString("placeholder")
  static let textInputTraitsSel = NSSelectorFromString("textInputTraits")

  /// An NSString property read through a selector, when the view has one (React Native's multiline input has a
  /// placeholder; UITextView doesn't).
  static func string(_ o: NSObject, _ sel: Selector) -> String? {
    guard o.responds(to: sel) else { return nil }
    return o.perform(sel)?.takeUnretainedValue() as? String
  }

  /// The web view's focused field is a password, one-time-code or card field: WebKit's content view is the first
  /// responder and says so through its text input traits (its own, or the private `textInputTraits` object it keeps for
  /// the focused element). Unknown: false (the web view shows as drawn).
  static func webSecretFocus(_ w: WKWebView) -> Bool {
    guard let c = w.scrollView.subviews.first(where: { NSStringFromClass(type(of: $0)).contains("WKContentView") }), c.isFirstResponder else {
      return false
    }
    func secret(_ o: NSObject) -> Bool {
      guard let t = o as? UITextInputTraits else { return false }
      if t.isSecureTextEntry == true { return true }
      if let ct = t.textContentType, let type = ct { return secretTypes.contains(type) }
      return false
    }
    if secret(c) { return true }
    if c.responds(to: textInputTraitsSel), let o = c.perform(textInputTraitsSel)?.takeUnretainedValue() as? NSObject { return secret(o) }
    return false
  }

  private func isInteractive(_ v: UIView) -> Bool {
    if v is UIControl { return true }
    let t = v.accessibilityTraits
    return t.contains(.button) || t.contains(.link) || t.contains(.keyboardKey) || t.contains(.tabBar)
  }

  private func sensitiveType(_ t: UITextContentType?) -> Bool {
    guard let t = t else { return false }
    return IonBlinkWalk.sensitive.contains(t)
  }

  func walk(_ v: UIView, clip: CGRect, unmasked: Bool, interactive: Bool, animated: Bool, blocked: Bool) {
    if over || moving { return }
    visited += 1
    if visited > IonBlinkWalk.maxViews {
      over = true
      return
    }
    if v.isHidden { return }
    let layer = v.layer
    let pl = layer.presentation()
    if v.alpha < 0.01 && (pl.map { $0.opacity < 0.01 } ?? true) { return }
    if classes != nil {
      let name = NSStringFromClass(type(of: v))
      classes![name, default: 0] += 1
    }
    let animating = layer.animationKeys()?.isEmpty == false || pl.map { IonBlinkWalk.shifted($0, layer) } ?? false
    var scrolling = false
    if let s = v as? UIScrollView { scrolling = s.isDragging || s.isDecelerating }
    let before = masks.count
    defer { if (animating || scrolling) && masks.count > before { moving = true } }
    let anim = animated || animating
    let r = rectOf(v, animated: anim)
    let visible = r.intersection(clip)
    if v.clipsToBounds && (visible.isNull || visible.isEmpty) { return }
    let childClip = v.clipsToBounds ? visible : clip
    let mark = blocked ? 1 : v.ionBlinkMark()
    if mark == 1 {
      // no-capture: this view's rect, then every descendant's own rect (a zero-size wrapper's children overflow it),
      // none of them unmasked by anything, and no touches on any of them
      add(visible, touch: true, by: v)
      for s in v.subviews {
        walk(s, clip: childClip, unmasked: false, interactive: false, animated: anim, blocked: true)
        if over { return }
      }
      return
    }
    if level < 0 {
      walkOff(v, visible: visible, childClip: childClip, anim: anim)
      return
    }
    let unmaskedHere = unmasked || mark == 2

    if let f = v as? UITextField {
      // every text field at every level, under an unmask too; secure, card and code fields drop their touches
      let ct = f.textContentType ?? UITextContentType(rawValue: "")
      add(visible, touch: f.isSecureTextEntry || IonBlinkWalk.noTouchTypes.contains(ct), by: v)
      return
    } else if let t = v as? UITextView {
      if t.isSecureTextEntry || sensitiveType(t.textContentType) {
        add(visible, touch: true, by: v)
        return
      }
      // an editable one is a text input (masked under an unmask too); a read-only one is text
      if t.isEditable || (!unmaskedHere && level >= 1) {
        add(visible, by: v)
        return
      }
    }
    if NSStringFromClass(type(of: v)).contains("HostingView") {
      maskHosted(v, clip: clip, animated: anim) // SwiftUI, and UIKit's own (iOS 26's floating bar container fills the window)
      return
    }
    if isSandboxed(v) {
      add(visible, by: v) // its pixels come from somewhere the walk can't see into: masked under an unmask too
      return
    }
    if !unmaskedHere && level >= 1 {
      if isText(v) && !(level == 1 && interactive) {
        add(visible, by: v)
        return
      }
      if let iv = v as? UIImageView, iv.image != nil {
        add(visible, by: v)
        return
      }
      if isA(v, IonBlinkWalk.svg) {
        add(visible, by: v)
        return
      }
    }
    if level >= 2 && v.subviews.isEmpty && !isText(v) && !(v is UIImageView) && !isA(v, IonBlinkWalk.svg)
      && !IonBlinkWalk.safeLeaves.contains(NSStringFromClass(type(of: v))) && !IonBlinkWalk.drawsNothing(v) {
      add(visible, by: v) // an unknown leaf: what it draws can't be told (masked under an unmask too)
      return
    }
    let inter = interactive || isInteractive(v)
    for s in v.subviews {
      walk(s, clip: childClip, unmasked: unmaskedHere, interactive: inter, animated: anim, blocked: false)
      if over { return }
    }
  }
}

extension UIView {
  /// 1: `ionblink-no-capture` (or `ph-no-capture`), 2: `ionblink-unmask` (or `ph-no-mask`), 0: neither. Whole tokens
  /// only (split on whitespace), so `my-ionblink-unmask-button` is no mark. Either mark comes from the testID
  /// (accessibilityIdentifier); no-capture also from the stored accessibilityLabel (React Native's own getter builds a
  /// label from every child, which is slow), as PostHog reads it, but a label never unmasks.
  func ionBlinkMark() -> Int {
    let id = UIView.ionBlinkTokens(accessibilityIdentifier)
    if id.contains("ionblink-no-capture") || id.contains("ph-no-capture") { return 1 }
    if let l = super.accessibilityLabel {
      let label = UIView.ionBlinkTokens(l)
      if label.contains("ionblink-no-capture") || label.contains("ph-no-capture") { return 1 }
    }
    if id.contains("ionblink-unmask") || id.contains("ph-no-mask") { return 2 }
    return 0
  }

  static func ionBlinkTokens(_ s: String?) -> [String] {
    guard let s = s, !s.isEmpty else { return [] }
    return s.lowercased().split(whereSeparator: { $0.isWhitespace }).map { String($0) }
  }
}


final class IonBlinkSecretMemo {
  let text: String
  let secret: Bool
  init(_ text: String, _ secret: Bool) {
    self.text = text
    self.secret = secret
  }
}

/// Text that reads as a secret, for the `off` level: the web SDK's scrubSecrets (packages/shared/src/scrub.ts), as a
/// yes or no for the whole text. API keys by their prefix, JWTs, long tokens (32+ letters and digits, both), card
/// numbers (13 to 19 digits that pass Luhn, not written with a leading +, or grouped like a card being typed), IBANs and
/// US SSNs. Emails and phone numbers are not secrets: they show, as on the web at `off`.
enum IonBlinkSecret {
  static func re(_ p: String) -> NSRegularExpression? { try? NSRegularExpression(pattern: p) }
  static let keys = re("\\b(?:sk_(?:live|test)_|[rp]k_live_|ib_sk_|sk-(?:proj|ant)-|gh[opsu]_|github_pat_|xox[abpr]-|AKIA|AIza|ya29\\.)[\\w.-]{8,}")
  static let jwt = re("\\beyJ[\\w-]{6,500}\\.[\\w-]{6,}\\.[\\w-]{6,}")
  static let ssn = re("\\b\\d{3}-\\d{2}-\\d{4}\\b")
  static let iban = re("\\b[A-Z]{2}\\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\\b")
  static let digits = re("\\+?\\(?\\d[\\d\\s().-]{7,}\\d")
  static let token = re("[A-Za-z0-9_-]{32,}")
  static let typing = re("^[1-9]\\d{3}[ -]\\d{4}(\\d|[ -]\\d)")

  static func hit(_ r: NSRegularExpression?, _ s: String, _ ns: NSString) -> Bool {
    guard let r = r else { return false }
    return r.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) != nil
  }

  static func luhn(_ d: [Int]) -> Bool {
    var sum = 0
    var alt = false
    for n0 in d.reversed() {
      var n = n0
      if alt {
        n *= 2
        if n > 9 { n -= 9 }
      }
      sum += n
      alt = !alt
    }
    return sum % 10 == 0
  }

  /// A run of digits and separators that is a card number, or the start of one being typed (scrub.ts digitRun without
  /// phones).
  static func cardRun(_ m: String) -> Bool {
    let d = m.unicodeScalars.compactMap { $0.value >= 48 && $0.value <= 57 ? Int($0.value) - 48 : nil }
    if d.count >= 13 && d.count <= 19 && luhn(d) && !m.hasPrefix("+") { return true }
    if d.count >= 9, let t = typing { return t.firstMatch(in: m, range: NSRange(location: 0, length: (m as NSString).length)) != nil }
    return false
  }

  /// Words in a text input's testID that name a secret (the web SDK's SECRET_TOKENS for an input's name and id, in
  /// mask.ts): any part of a whole word, and `pin` as a whole word.
  static let idTokens = ["pass", "pwd", "card", "ccnum", "cc-num", "cvc", "cvv", "iban", "ssn", "otp", "secret", "token"]
  /// Phrases in a placeholder that name a secret field, and `pin`, `otp`, `cvc`, `cvv` as whole words.
  static let placeholderPhrases = ["password", "passcode", "security code", "card number", "mm/yy", "mm / yy", "one-time code", "verification code"]
  static let placeholderWords: Set<String> = ["pin", "otp", "cvc", "cvv", "2fa"]

  static func named(id: String?, placeholder: String?) -> Bool {
    if let id = id, !id.isEmpty {
      for w in id.lowercased().split(whereSeparator: { $0.isWhitespace }) {
        if w == "pin" || idTokens.contains(where: { w.contains($0) }) { return true }
      }
    }
    if let p = placeholder?.lowercased(), !p.isEmpty {
      if placeholderPhrases.contains(where: { p.contains($0) }) { return true }
      let words = p.split(whereSeparator: { !($0.isLetter || $0.isNumber) }).map(String.init)
      if words.contains(where: { placeholderWords.contains($0) }) { return true }
    }
    return false
  }

  static func text(_ s0: String?) -> Bool {
    guard let s = s0, !s.isEmpty else { return false }
    let ns = s as NSString
    let n = ns.length
    let digit = s.unicodeScalars.contains { $0.value >= 48 && $0.value <= 57 }
    if !digit && n < 12 { return false }
    if n >= 12 && hit(keys, s, ns) { return true }
    if n >= 20 && hit(jwt, s, ns) { return true }
    if digit {
      if hit(ssn, s, ns) || hit(iban, s, ns) { return true }
      if let r = digits {
        var found = false
        r.enumerateMatches(in: s, range: NSRange(location: 0, length: n)) { m, _, stop in
          if let m = m, cardRun(ns.substring(with: m.range)) {
            found = true
            stop.pointee = true
          }
        }
        if found { return true }
      }
    }
    if n >= 32, let r = token {
      var found = false
      r.enumerateMatches(in: s, range: NSRange(location: 0, length: n)) { m, _, stop in
        guard let m = m else { return }
        let t = ns.substring(with: m.range)
        if t.rangeOfCharacter(from: .decimalDigits) != nil && t.rangeOfCharacter(from: .letters) != nil {
          found = true
          stop.pointee = true
        }
      }
      if found { return true }
    }
    return false
  }
}
