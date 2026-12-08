// IonBlink session replay on Android: one masked, downscaled screenshot of the current activity's window per call,
// for the JS recorder (src/replay.ts), which decides when to call, turns frames into rrweb events and sends them.
//
// One capture:
//   1. on the main thread, walk the window's views and collect mask rects (window pixels) by the level JS asks for:
//        off        the screen as people see it, what they type included. Only secrets: password fields (input types
//                   textPassword, numberPassword, textVisiblePassword, textWebPassword, a password transformation, or
//                   a field once seen as one: a "show password" toggle), fields whose autofill hints name a password,
//                   a one-time code or a card (number, security code, expiry; gift cards too), text that reads as an
//                   API key, a JWT, a long token, a card number (Luhn), an IBAN or a US SSN (Secret.text, the web
//                   SDK's scrubSecrets) in a TextView or a text input, and views marked `ionblink-no-capture` (or
//                   `ph-no-capture`) as below. Plain text inputs, text, images, web views, maps, video, surfaces,
//                   Compose and unknown views show as drawn (a surface may come out black: PixelCopy of the window
//                   doesn't always hold it). Touches on secret fields are dropped.
//        always     every text input (EditText: TextInput; password, card and code fields drop their touches too), web
//                   views, maps, video and other surfaces, Jetpack Compose, PDFs and native charts (MPAndroidChart),
//                   and views marked `ionblink-no-capture` (or PostHog's `ph-no-capture`) with everything below them:
//                   each descendant's own rect is masked too, so children that overflow a wrapper (or sit anywhere,
//                   absolutely positioned) are covered, and touches on any of them are dropped
//        inputs     nothing more (the lowest level but `off`)
//        controls   + all text except text inside a clickable view, + all images
//        text       + all text and all images (the default: as strict as PostHog's maskAllTextInputs + maskAllImages),
//                   + every other leaf view (no children) whose class isn't on the short known-safe list (SAFE_LEAVES):
//                   what an unknown view draws can't be told, so it is masked
//      `ionblink-unmask` (or `ph-no-mask`) unmasks plain text and images below it, nothing else: text inputs,
//      sensitive fields and the always-masked views above stay masked. Marks are whole whitespace-separated tokens of
//      the testID (the view tag); `ionblink-no-capture` and `ph-no-capture` also count as a token of the
//      contentDescription (as PostHog reads them), an unmask never does. Rects come from getGlobalVisibleRect
//      (clipping and transforms included). Past 4,000 views the frame is dropped (fails closed).
//   2. PixelCopy of the window into a bitmap at most `maxWidth` pixels wide (one pixel per dp on a phone), API 26+.
//      A window with FLAG_SECURE is never copied.
//   3. when the copy lands, the views are walked again on the main thread, then, on a background thread, the rects
//      are painted (the walks agree, below), a sampled hash (an unchanged screen answers `same` and is never encoded), WebP at `quality`,
//      base64. Nothing unmasked leaves the bitmap. The `noTouch` rects (where JS drops touches) are in dp relative to
//      android.R.id.content, the coordinates of React Native's pageX and pageY; the masks stay in window pixels.
// A screen in motion gives no frame (`dropped: moving`, and JS looks again 250 ms later), because the pixels can sit
// between the two walks or belong to a view no walk reaches:
//   - a view animation is running (screen transitions: react-native-screens and fragments animate both screens with
//     one, and the screen leaving is a disappearing child that getChildAt never returns, so it has no masks);
//   - a masked rect differs between the two walks (a scroll, a sheet, a layout animation).
// A walk runs between frames, so it sees what the last frame drew; the copy shows that frame or a later one. Equal
// walks around it mean the masked views stood still in between.
// Stale pixels give no frame either (`dropped: settling`, and JS looks again 600 ms later): every look keeps its last
// walk's mask rects (dropped and `same` looks too), and when a rect of the previous walk is missing from the first walk
// of this one (a masked view went away, and the window may still show it with no mask over it), or there is no
// previous walk (the first look, the first after a resume: JS sends `fresh`, or after a walk past 4,000 views), nothing
// is copied.

package com.ionblink.reactnative

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.util.Base64
import android.view.PixelCopy
import android.view.SurfaceView
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.view.WindowManager
import android.webkit.WebView
import android.widget.EditText
import android.widget.ImageView
import android.widget.TextView
import expo.modules.kotlin.Promise
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

class IonBlinkCaptureOptions : Record {
  @Field
  val maxWidth: Double = 480.0

  @Field
  val quality: Double = 0.45

  @Field
  val mask: String = "text"

  @Field
  val lastHash: String? = null

  @Field
  val debug: Boolean = false

  /** the first look since the recorder started or resumed: forget the previous walk */
  @Field
  val fresh: Boolean = false
}

class IonBlinkReplayModule : Module() {
  private val copyThread: HandlerThread by lazy { HandlerThread("ionblink-replay-copy").apply { start() } }
  private val copyHandler: Handler by lazy { Handler(copyThread.looper) }
  private val encoder = Executors.newSingleThreadExecutor { r -> Thread(r, "ionblink-replay-encode").apply { priority = Thread.MIN_PRIORITY } }
  private val main = Handler(Looper.getMainLooper())
  private var pixels = IntArray(0)
  /** The previous walk's mask rects (every look's, dropped and `same` ones too); null when there is none: the first
   *  look, the first after a resume, or after a walk past 4,000 views. Main thread only. */
  private var previous: Set<Rect>? = null

  override fun definition() = ModuleDefinition {
    Name("IonBlinkReplay")

    Function("info") {
      // v 2: knows the `off` level (0.1.4); JS sends `inputs` for `off` to v 1
      mapOf("v" to 2, "format" to "webp", "platform" to "android", "api" to Build.VERSION.SDK_INT)
    }

    AsyncFunction("capture") { o: IonBlinkCaptureOptions, promise: Promise ->
      capture(o, promise)
    }.runOnQueue(Queues.MAIN)
  }

  private fun capture(o: IonBlinkCaptureOptions, promise: Promise) {
    val t0 = SystemClock.elapsedRealtimeNanos()
    if (o.fresh) previous = null
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return promise.resolve(mapOf("dropped" to "api"))
    val activity = appContext.currentActivity ?: return promise.resolve(null)
    val window: Window = activity.window ?: return promise.resolve(null)
    if (window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0) return promise.resolve(mapOf("dropped" to "secure"))
    val root = window.decorView
    val w = root.width
    val h = root.height
    if (w < 1 || h < 1 || !root.isShown) return promise.resolve(null)
    // an unknown level is `text`: a newer JS's level masks as much as this module can. Stripe's own activities (the
    // payment sheet, 3-D Secure) draw card fields with Jetpack Compose, whose fields the walk can't read: at `off` they
    // are captured at `inputs`, so Compose and every text input in them stay masked.
    val asked = when (o.mask) { "off" -> -1; "inputs" -> 0; "controls" -> 1; else -> 2 }
    val level = if (asked < 0 && activity.javaClass.name.startsWith("com.stripe.")) 0 else asked
    // touches reach JS relative to React Native's root view (pageX, pageY), which fills android.R.id.content; the
    // walk's rects are window pixels, so noTouch rects are moved into the content view's coordinates
    val content: View? = activity.findViewById(android.R.id.content)
    val origin = IntArray(2)
    content?.getLocationInWindow(origin)
    val ox = origin[0]
    val oy = origin[1]
    val first = Walk(level, o.debug)
    first.area = w.toLong() * h
    first.walk(root, false, false, false)
    // debug: what the walk saw, on every answer (a dropped look too)
    val dbg: Map<String, Any> = first.classes?.let { mapOf("classes" to it, "big" to (first.big ?: emptyList<String>())) } ?: emptyMap()
    if (first.over) {
      previous = null
      return promise.resolve(dbg + mapOf("dropped" to "views", "ms" to ms(t0)))
    }
    val before = previous
    val current = HashSet(first.masks)
    previous = current
    if (first.moving) return promise.resolve(dbg + mapOf("dropped" to "moving", "ms" to ms(t0)))
    // a masked view went away since the last walk (or there was none): the window may still show its pixels
    if (before == null || !current.containsAll(before)) return promise.resolve(dbg + mapOf("dropped" to "settling", "ms" to ms(t0)))
    val density = root.resources.displayMetrics.density
    val widthDp = w / density
    val target = minOf(o.maxWidth, widthDp.toDouble()).coerceAtLeast(64.0)
    val scale = (target / w).toFloat()
    val bw = Math.max(1, Math.round(w * scale))
    val bh = Math.max(1, Math.round(h * scale))
    val bitmap = Bitmap.createBitmap(bw, bh, Bitmap.Config.ARGB_8888)
    val mainMs = ms(t0)
    try {
      PixelCopy.request(window, bitmap, { result ->
        if (result != PixelCopy.SUCCESS) {
          bitmap.recycle()
          promise.resolve(mapOf("dropped" to "copy", "ms" to mainMs))
          return@request
        }
        main.post {
          val t1 = SystemClock.elapsedRealtimeNanos()
          // outside the module's own call, so nothing thrown here may reach the app: a failed walk drops the frame
          val second = try {
            Walk(level, false).also { it.walk(root, false, false, false) }
          } catch (e: Throwable) {
            null
          }
          previous = if (second == null || second.over) null else HashSet(second.masks)
          val mainMs2 = mainMs + ms(t1)
          if (second == null || second.over || second.moving || second.masks != first.masks) {
            bitmap.recycle()
            promise.resolve(mapOf("dropped" to (if (second == null) "walk" else if (second.over) "views" else "moving"), "ms" to mainMs2))
            return@post
          }
          encoder.execute { finish(o, promise, bitmap, first, dbg, scale, density, w, h, ox, oy, mainMs2) }
        }
      }, copyHandler)
    } catch (e: Exception) {
      bitmap.recycle()
      promise.resolve(mapOf("dropped" to "copy", "ms" to mainMs))
    }
  }

  private fun finish(o: IonBlinkCaptureOptions, promise: Promise, bitmap: Bitmap, a: Walk, dbg: Map<String, Any>, scale: Float, density: Float, w: Int, h: Int, ox: Int, oy: Int, mainMs: Double) {
    val t0 = SystemClock.elapsedRealtimeNanos()
    try {
      val canvas = Canvas(bitmap)
      val paint = Paint().apply { color = Color.rgb(158, 158, 158); isAntiAlias = true; style = Paint.Style.FILL }
      for (r in a.masks) {
        val f = RectF(r.left * scale, r.top * scale, r.right * scale, r.bottom * scale)
        val rad = minOf(4f, f.height() / 4f)
        canvas.drawRoundRect(f, rad, rad, paint)
      }
      val hash = hash(bitmap)
      // in dp from the content view's corner, where React Native's pageX and pageY start (the masks stay in window pixels)
      val d = density.toDouble()
      val noTouch = a.noTouch.map { listOf((it.left - ox) / d, (it.top - oy) / d, it.width() / d, it.height() / d) }
      val out = mutableMapOf<String, Any?>(
        "ms" to mainMs, "w" to bitmap.width, "h" to bitmap.height, "sw" to (w / density).toDouble(), "sh" to (h / density).toDouble(),
        "hash" to hash, "noTouch" to noTouch, "masks" to a.masks.size,
      )
      out.putAll(dbg)
      if (hash == o.lastHash) {
        out["same"] = true
        out["bgMs"] = ms(t0)
        promise.resolve(out)
        return
      }
      val q = (o.quality * 100).toInt().coerceIn(10, 95)
      val bos = ByteArrayOutputStream(32 * 1024)
      @Suppress("DEPRECATION")
      val fmt = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) Bitmap.CompressFormat.WEBP_LOSSY else Bitmap.CompressFormat.WEBP
      if (!bitmap.compress(fmt, q, bos)) {
        promise.resolve(mapOf("dropped" to "encode", "ms" to mainMs))
        return
      }
      val bytes = bos.toByteArray()
      out["data"] = Base64.encodeToString(bytes, Base64.NO_WRAP)
      out["mime"] = "image/webp"
      out["bytes"] = bytes.size
      out["bgMs"] = ms(t0)
      promise.resolve(out)
    } catch (e: Throwable) {
      promise.resolve(mapOf("dropped" to "encode", "ms" to mainMs))
    } finally {
      bitmap.recycle()
    }
  }

  /** FNV-1a over every 3rd pixel. */
  private fun hash(b: Bitmap): String {
    val n = b.width * b.height
    if (pixels.size != n) pixels = IntArray(n)
    b.getPixels(pixels, 0, b.width, 0, 0, b.width, b.height)
    var h = -0x340d631b7bdddcdbL
    var i = 0
    while (i < n) {
      h = (h xor (pixels[i].toLong() and 0xffffffffL)) * 0x100000001b3L
      i += 3
    }
    return java.lang.Long.toString(h, 36) + "." + Integer.toString(n, 36)
  }

  private fun ms(t0: Long): Double = (SystemClock.elapsedRealtimeNanos() - t0) / 1e6

  private class Walk(val level: Int, debug: Boolean) {
    val masks = ArrayList<Rect>()
    val noTouch = ArrayList<Rect>()
    var visited = 0
    var over = false
    /** a view animation is running somewhere (a screen transition): the copy can't be matched to these rects */
    var moving = false
    val classes: MutableMap<String, Int>? = if (debug) HashMap() else null
    /** debug: the class and rect of each mask over a quarter of the window ("Class WxH@x,y", window pixels), so a screen
     *  that comes out all grey says why */
    val big: MutableList<String>? = if (debug) ArrayList() else null
    /** the window's area in pixels (set by the caller, for `big`) */
    var area = 0L
    private val tmp = Rect()

    private fun visibleRect(v: View): Rect? {
      val r = Rect()
      return if (v.getGlobalVisibleRect(r) && !r.isEmpty) r else null
    }

    private fun add(v: View, touch: Boolean = false) {
      val r = visibleRect(v) ?: return
      if (big != null && r.width().toLong() * r.height() > area / 4) big.add("${v.javaClass.name} ${r.width()}x${r.height()}@${r.left},${r.top}")
      masks.add(r)
      if (touch) noTouch.add(r)
    }

    /** A view that skips onDraw (willNotDraw) and has no background or only a colour: it shows that colour and nothing
     *  else, so there is nothing in it to mask. */
    private fun drawsNothing(v: View): Boolean {
      if (!v.willNotDraw()) return false
      val bg = v.background
      return (bg == null || bg is android.graphics.drawable.ColorDrawable) && v.foreground == null
    }

    /** Whole lowercase tokens, split on whitespace: `my-ionblink-unmask-button` is no mark. */
    private fun tokens(s: CharSequence?): List<String> {
      if (s == null || s.isEmpty()) return emptyList()
      return s.toString().lowercase().split(WHITESPACE).filter { it.isNotEmpty() }
    }

    /** 1: `ionblink-no-capture` (or `ph-no-capture`), 2: `ionblink-unmask` (or `ph-no-mask`), 0: neither. Either mark
     *  comes from the testID (the view tag); no-capture also from the contentDescription, as PostHog reads it, but a
     *  content description never unmasks. */
    private fun mark(v: View): Int {
      val id = tokens(v.tag as? String)
      if (id.contains("ionblink-no-capture") || id.contains("ph-no-capture")) return 1
      val cd = tokens(v.contentDescription)
      if (cd.contains("ionblink-no-capture") || cd.contains("ph-no-capture")) return 1
      if (id.contains("ionblink-unmask") || id.contains("ph-no-mask")) return 2
      return 0
    }

    private fun isPassword(e: TextView): Boolean {
      val t = e.inputType
      val cls = t and InputType.TYPE_MASK_CLASS
      val varn = t and InputType.TYPE_MASK_VARIATION
      if (cls == InputType.TYPE_CLASS_TEXT && (varn == InputType.TYPE_TEXT_VARIATION_PASSWORD || varn == InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD || varn == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD)) return true
      if (cls == InputType.TYPE_CLASS_NUMBER && varn == InputType.TYPE_NUMBER_VARIATION_PASSWORD) return true
      return e.transformationMethod is PasswordTransformationMethod
    }

    /** A password, card or one-time-code field: its touches are dropped too (a PIN pad can be rebuilt from them). */
    private fun noTouchField(e: TextView): Boolean {
      if (isPassword(e)) return true
      val hints = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) e.autofillHints else null
      return hints?.any { h -> NO_TOUCH_HINTS.any { h.contains(it, ignoreCase = true) } } == true
    }

    /** The `off` level: a password field (now or once), or one whose autofill hints name a password, a one-time code or
     *  a card. */
    private fun secretField(e: TextView): Boolean {
      if (isPassword(e)) {
        WAS_PASSWORD[e] = e.id
        return true
      }
      val was = WAS_PASSWORD[e]
      if (was != null) {
        if (was == e.id) return true
        WAS_PASSWORD.remove(e) // recycled for another TextInput (a new React tag)
      }
      val hints = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) e.autofillHints else null
      return hints?.any { h -> SECRET_HINTS.any { h.contains(it, ignoreCase = true) } } == true
    }

    /** The last secret-text answer per view and the text it was for (a snapshot: an EditText's Editable changes in
     *  place), so the patterns run only when a text changed. */
    private fun secretText(v: View, cs: CharSequence?): Boolean {
      if (cs == null || cs.isEmpty()) return false
      val m = SECRET_MEMO[v]
      if (m != null && m.first.contentEquals(cs)) return m.second
      val secret = Secret.text(cs)
      SECRET_MEMO[v] = Pair(cs.toString(), secret)
      return secret
    }

    /** A text input named for a secret, as the web SDK reads an input's name and id: its testID (the view tag) or its
     *  hint (Secret.named), or one of Stripe's card, CVC, expiry and postal code fields (com.stripe.…), which may carry
     *  no autofill hint. */
    private fun namedSecret(e: TextView): Boolean {
      if (e.javaClass.name.startsWith("com.stripe.")) return true
      return Secret.named(e.tag as? String, e.hint)
    }

    /** The text a text view shows: a TextView's, or React Native's newer PreparedLayoutTextView's (`getText()`, read by
     *  reflection: the class is internal to React Native). */
    private fun textOf(v: View): CharSequence? {
      if (v is TextView) return v.text
      if (!v.javaClass.simpleName.contains("PreparedLayoutText")) return null
      return try {
        val c = v.javaClass
        if (!TEXT_GETTERS.containsKey(c)) TEXT_GETTERS[c] = try { c.getMethod("getText") } catch (e: Exception) { null }
        TEXT_GETTERS[c]?.invoke(v) as? CharSequence
      } catch (e: Exception) {
        null
      }
    }

    /** The `off` level's walk: only secrets are masked (secret fields, secret text); everything else shows as drawn, and
     *  every view is walked into (a marked view or a secret field can sit anywhere). */
    private fun walkOff(v: View) {
      if (v is EditText || (v is TextView && v.isTextSelectable && v.onCheckIsTextEditor())) {
        val e = v as TextView
        val secret = secretField(e) || namedSecret(e)
        if (secret || secretText(e, e.text)) add(v, secret)
        return
      }
      if (v is WebView || v.javaClass.name.contains("AndroidComposeView")) {
        // shown as drawn, but while a field in it has the keyboard, masked with its touches: neither says whether the
        // field is a password (a password's last typed character shows for a moment). Nothing of the app's sits inside.
        if (v.hasFocus() && v.onCheckIsTextEditor()) add(v, true)
        return
      }
      if (isText(v) && secretText(v, textOf(v))) {
        add(v)
        return
      }
      if (v is ViewGroup) {
        for (i in 0 until v.childCount) {
          walk(v.getChildAt(i) ?: continue, false, false, false)
          if (over) return
        }
      }
    }

    private fun isText(v: View): Boolean {
      if (v is TextView) return true
      val n = v.javaClass.simpleName
      return n.contains("TextView") || n.contains("PreparedLayoutText")
    }

    private fun isImage(v: View): Boolean {
      if (v is ImageView) return true
      val n = v.javaClass.simpleName
      return n.contains("SvgView") || n.contains("ImageView")
    }

    private fun isSandboxed(v: View): Boolean {
      if (v is WebView || v is SurfaceView || v is TextureView) return true
      val n = v.javaClass.name
      return SANDBOXED.any { n.contains(it) }
    }

    fun walk(v: View, unmasked: Boolean, interactive: Boolean, blocked: Boolean) {
      if (over) return
      visited++
      if (visited > MAX_VIEWS) {
        over = true
        return
      }
      if (v.visibility != View.VISIBLE || v.alpha < 0.01f) return
      v.animation?.let { if (!it.hasEnded()) moving = true }
      classes?.let { it[v.javaClass.name] = (it[v.javaClass.name] ?: 0) + 1 }
      if (v is ViewGroup && v.clipChildren && !v.getGlobalVisibleRect(tmp)) return
      val m = if (blocked) 1 else mark(v)
      if (m == 1) {
        // no-capture: this view's rect, then every descendant's own rect (a zero-size wrapper's children overflow it),
        // none of them unmasked by anything, and no touches on any of them
        add(v, true)
        if (v is ViewGroup) {
          for (i in 0 until v.childCount) {
            walk(v.getChildAt(i) ?: continue, false, false, true)
            if (over) return
          }
        }
        return
      }
      if (level < 0) return walkOff(v)
      val here = unmasked || m == 2
      if (v is EditText || (v is TextView && v.isTextSelectable && v.onCheckIsTextEditor())) {
        // every text input at every level, under an unmask too; password, card and code fields drop their touches
        add(v, noTouchField(v as TextView))
        return
      }
      if (isSandboxed(v)) {
        add(v) // its pixels come from somewhere the walk can't see into: masked under an unmask too
        return
      }
      if (!here && level >= 1) {
        if (isText(v) && !(level == 1 && interactive)) {
          val tv = v as? TextView
          if (tv == null || (tv.text?.isNotEmpty() == true || tv.hint?.isNotEmpty() == true)) {
            add(v)
            return
          }
        }
        if (v is ImageView && v.drawable != null) {
          add(v)
          return
        }
        val n = v.javaClass.simpleName
        if (n.contains("SvgView") || n.contains("ImageView")) {
          add(v)
          return
        }
      }
      if (level >= 2 && (v !is ViewGroup || v.childCount == 0) && !isText(v) && !isImage(v) && v.javaClass.name !in SAFE_LEAVES && !drawsNothing(v)) {
        add(v) // an unknown leaf: what it draws can't be told (masked under an unmask too)
        return
      }
      if (v is ViewGroup) {
        val inter = interactive || v.isClickable
        for (i in 0 until v.childCount) {
          walk(v.getChildAt(i) ?: continue, here, inter, false)
          if (over) return
        }
      }
    }

    companion object {
      const val MAX_VIEWS = 4000
      /** Views that draw what the walk can't see into, by class name (contains): maps, video, camera previews,
       *  Jetpack Compose (its text never reaches a TextView), PDFs and native charts. Masked at every level. */
      val SANDBOXED = listOf("MapView", "VideoView", "PlayerView", "CameraView", "PreviewView", "AndroidComposeView", "PDFView", "com.github.mikephil.charting")
      /** Leaf views (no children) that draw nothing of their own beyond a background or border: the only leaf classes
       *  the `text` level leaves unmasked (exact class names, not subclasses), with React Native's development overlay
       *  (full screen; it only outlines views for the debugger). Any other leaf that isn't text, an image or an input (a
       *  chart, a custom drawing, a native view a library adds) is masked there, since the walk can't tell what it
       *  draws, unless it provably draws nothing (drawsNothing). */
      val SAFE_LEAVES = setOf("android.view.View", "com.facebook.react.views.view.ReactViewGroup", "com.facebook.react.views.debuggingoverlay.DebuggingOverlay")
      val NO_TOUCH_HINTS = listOf("password", "creditCard", "smsOTPCode", "otp")
      /** Autofill hints of the fields `off` masks (contains, any case): passwords (newPassword too), one-time codes
       *  (smsOTPCode, emailOTPCode, 2faAppOTPCode), card fields (creditCardNumber, creditCardSecurityCode,
       *  creditCardExpiration…) and gift cards. */
      val SECRET_HINTS = listOf("password", "otp", "creditCard", "giftCard")
      /** Text views seen as password fields, with their id (React Native's tag): a "show password" toggle makes the
       *  password plain text, so at `off` such a field stays masked while it is the same React view (a view recycled for
       *  another TextInput gets a new tag). Weak keys, main thread only. */
      val WAS_PASSWORD = java.util.WeakHashMap<View, Int>()
      /** Each view's last secret-text answer and its text (weak keys, main thread only: both walks share it). */
      val SECRET_MEMO = java.util.WeakHashMap<View, Pair<String, Boolean>>()
      /** getText() of view classes that aren't TextViews (PreparedLayoutTextView), or null when there is none. */
      val TEXT_GETTERS = HashMap<Class<*>, java.lang.reflect.Method?>()
      val WHITESPACE = Regex("\\s+")
    }
  }
}

/** Text that reads as a secret, for the `off` level: the web SDK's scrubSecrets (packages/shared/src/scrub.ts), as a yes
 *  or no for the whole text. API keys by their prefix, JWTs, long tokens (32+ letters and digits, both), card numbers
 *  (13 to 19 digits that pass Luhn, not written with a leading +, or grouped like a card being typed), IBANs and US
 *  SSNs. Emails and phone numbers are not secrets: they show, as on the web at `off`. */
internal object Secret {
  private val KEYS = Regex("\\b(?:sk_(?:live|test)_|[rp]k_live_|ib_sk_|sk-(?:proj|ant)-|gh[opsu]_|github_pat_|xox[abpr]-|AKIA|AIza|ya29\\.)[\\w.-]{8,}")
  private val JWT = Regex("\\beyJ[\\w-]{6,500}\\.[\\w-]{6,}\\.[\\w-]{6,}")
  private val SSN = Regex("\\b\\d{3}-\\d{2}-\\d{4}\\b")
  private val IBAN = Regex("\\b[A-Z]{2}\\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?\\b")
  private val DIGITS = Regex("\\+?\\(?\\d[\\d\\s().-]{7,}\\d")
  private val TOKEN = Regex("[A-Za-z0-9_-]{32,}")
  private val TYPING = Regex("^[1-9]\\d{3}[ -]\\d{4}(\\d|[ -]\\d)")

  private fun luhn(d: String): Boolean {
    var sum = 0
    var alt = false
    for (i in d.length - 1 downTo 0) {
      var n = d[i] - '0'
      if (alt) {
        n *= 2
        if (n > 9) n -= 9
      }
      sum += n
      alt = !alt
    }
    return sum % 10 == 0
  }

  /** A run of digits and separators that is a card number, or the start of one being typed (scrub.ts digitRun without
   *  phones). */
  private fun cardRun(m: String): Boolean {
    val d = m.filter { it in '0'..'9' }
    if (d.length in 13..19 && luhn(d) && !m.startsWith("+")) return true
    return d.length >= 9 && TYPING.containsMatchIn(m)
  }

  /** Words in a text input's testID that name a secret (the web SDK's SECRET_TOKENS for an input's name and id, in
   *  mask.ts): any part of a whole word, and `pin` as a whole word. */
  private val ID_TOKENS = listOf("pass", "pwd", "card", "ccnum", "cc-num", "cvc", "cvv", "iban", "ssn", "otp", "secret", "token")
  /** Phrases in a hint that name a secret field, and `pin`, `otp`, `cvc`, `cvv` as whole words. */
  private val PLACEHOLDER_PHRASES = listOf("password", "passcode", "security code", "card number", "mm/yy", "mm / yy", "one-time code", "verification code")
  private val PLACEHOLDER_WORDS = setOf("pin", "otp", "cvc", "cvv", "2fa")
  private val NOT_WORD = Regex("[^\\p{L}\\p{N}]+")
  private val WS = Regex("\\s+")

  fun named(id: String?, placeholder: CharSequence?): Boolean {
    if (!id.isNullOrEmpty()) {
      for (w in id.lowercase().split(WS)) {
        if (w == "pin" || ID_TOKENS.any { w.contains(it) }) return true
      }
    }
    if (!placeholder.isNullOrEmpty()) {
      val p = placeholder.toString().lowercase()
      if (PLACEHOLDER_PHRASES.any { p.contains(it) }) return true
      if (p.split(NOT_WORD).any { it in PLACEHOLDER_WORDS }) return true
    }
    return false
  }

  fun text(cs: CharSequence?): Boolean {
    if (cs == null || cs.isEmpty()) return false
    val s = cs.toString()
    val n = s.length
    val digit = s.any { it in '0'..'9' }
    if (!digit && n < 12) return false
    if (n >= 12 && KEYS.containsMatchIn(s)) return true
    if (n >= 20 && JWT.containsMatchIn(s)) return true
    if (digit) {
      if (SSN.containsMatchIn(s) || IBAN.containsMatchIn(s)) return true
      if (DIGITS.findAll(s).any { cardRun(it.value) }) return true
    }
    if (n >= 32 && TOKEN.findAll(s).any { t -> t.value.any { it in '0'..'9' } && t.value.any { it.isLetter() } }) return true
    return false
  }
}
