package com.smirel.loom

import androidx.core.graphics.ColorUtils
import android.graphics.Color
import android.animation.ValueAnimator
import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.ActivityNotFoundException
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.webkit.MimeTypeMap
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.io.File

private const val PAGE_HOST = "appassets.androidplatform.net"
private const val PAGE_URL = "https://$PAGE_HOST/assets/web/mobile.html"
private const val POLL_MS = 1_500L

/** Points of the keyboard's curve handed to the page, and how long past its clock an unfinished move is believed. */
private const val CURVE_STEPS = 16
private const val KEYBOARD_GRACE_MS = 400L

class MainActivity : AppCompatActivity(), Relay.Listener {
    private lateinit var web: WebView
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private var pickerCallback: ValueCallback<Array<Uri>>? = null
    private var claimToken: String? = null

    private val scanner = registerForActivityResult(ScanContract()) { result ->
        val contents = result.contents
        if (contents == null) pairing(JSONObject().put("state", "cancelled")) else claim(contents)
    }

    private val filePicker = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        pickerCallback?.onReceiveValue(Picker.result(this, result.resultCode == RESULT_OK, result.data))
        pickerCallback = null
    }

    /** Asked once, when a file is first added, so the camera can be offered beside the files. */
    private val cameraForPhotos = registerForActivityResult(ActivityResultContracts.RequestPermission()) { openPicker() }

    /** How far the bars are dimmed: 0 the page's own tone, 1 under a sheet's scrim. */
    private var shade = 0f
    private var shading: ValueAnimator? = null
    private var barTone = 0
    private var scrimTone = 0

    private fun paintShade() {
        window.statusBarColor = ColorUtils.compositeColors(ColorUtils.setAlphaComponent(scrimTone, (Color.alpha(scrimTone) * shade).toInt()), barTone)
    }

    /** The status bar is outside the page, so it is dimmed here, on the clock the page's own scrim takes. */
    private fun shadeBars(on: Boolean, ms: Long) {
        shading?.cancel()
        shading = ValueAnimator.ofFloat(shade, if (on) 1f else 0f).apply {
            duration = ms.coerceIn(0L, 600L)
            addUpdateListener { shade = it.animatedValue as Float; paintShade() }
            start()
        }
    }

    /** The bars and what shows behind the page, in the page's own tone. */
    private fun paintBars(light: Boolean) {
        val tone = ContextCompat.getColor(this, if (light) R.color.canvas_light else R.color.canvas)
        barTone = tone
        // The page's --m-scrim, light and dark.
        scrimTone = if (light) Color.argb(87, 20, 24, 34) else Color.argb(158, 4, 5, 8)
        paintShade()
        window.navigationBarColor = tone
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
        (web.parent as? View)?.setBackgroundColor(tone)
        web.setBackgroundColor(tone)
    }

    private val lookForUpdate = object : Runnable {
        override fun run() {
            Updater.check(this@MainActivity, false)
            main.postDelayed(this, 2 * 60 * 1000L)
        }
    }

    /** A page fetched a moment ago has twenty seconds to say it is up, or the one before it comes back. */
    private val judgePage = Runnable {
        if (Hot.onTrial()) {
            Hot.reject()
            web.clearCache(false)
            web.loadUrl(PAGE_URL)
        }
    }

    private fun loadPage() {
        shadeBars(false, 0L)
        web.clearCache(false)
        web.loadUrl(PAGE_URL)
        main.removeCallbacks(judgePage)
        if (Hot.onTrial()) main.postDelayed(judgePage, 20_000L)
    }

    private fun openPicker() {
        runCatching { filePicker.launch(Picker.intent(this)) }.onFailure {
            pickerCallback?.onReceiveValue(null)
            pickerCallback = null
        }
    }

    private lateinit var appLock: AppLock
    private var freshStart = true

    private val permissions = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Relay.init(this)
        Updater.init(this)
        Notifier.ensureChannels(this)
        // Only on a fresh start: a recreated activity is handed the intent it already dealt with.
        if (savedInstanceState == null) Incoming.accept(this, intent)
        web = WebView(this)
        // A WebView ignores its own padding, so the system bars and keyboard inset a frame around it.
        val frame = FrameLayout(this)
        frame.addView(web)
        setContentView(frame)
        // Below Android 15 the system resizes the window for the keyboard by itself, at once, unless it is told not to.
        WindowCompat.setDecorFitsSystemWindows(window, false)
        followKeyboard(frame)
        frame.setBackgroundColor(ContextCompat.getColor(this, R.color.canvas))
        web.setBackgroundColor(ContextCompat.getColor(this, R.color.canvas))
        // The page itself never scrolls, only the boxes in it do.
        web.overScrollMode = View.OVER_SCROLL_NEVER
        web.isVerticalScrollBarEnabled = false
        web.isHorizontalScrollBarEnabled = false
        preferFastestDisplay()
        giveAtEnds()
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            // File inputs read the content URIs explicitly granted by the system picker.
            allowContentAccess = true
        }
        val assets = WebViewAssetLoader.Builder()
            .setDomain(PAGE_HOST)
            .addPathHandler("/assets/", Hot.Pages(this))
            // What another app shared, copied into its own folder for the page to read (Incoming.kt).
            .addPathHandler(
                "/${Incoming.FOLDER}/",
                WebViewAssetLoader.InternalStoragePathHandler(this, File(cacheDir, Incoming.FOLDER).apply { mkdirs() }),
            )
            .build()
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                assets.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.host == PAGE_HOST) return false
                openExternal(request.url.toString())
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams,
            ): Boolean {
                pickerCallback?.onReceiveValue(null)
                pickerCallback = callback
                if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) openPicker()
                else cameraForPhotos.launch(Manifest.permission.CAMERA)
                return true
            }
        }
        web.addJavascriptInterface(Shell(), "LoomShell")
        Hot.startPage()
        // Before the page is up, so a light phone does not flash dark.
        if (Choices.light(this)) paintBars(true)
        loadPage()
        appLock = AppLock(this, web)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (appLock.locked) { moveTaskToBack(true); return }
                web.evaluateJavascript(
                    "!window.dispatchEvent(new CustomEvent('loom:mobile-back',{cancelable:true}))",
                ) { handled -> if (handled != "true") moveTaskToBack(true) }
            }
        })

        // An emulator has no camera to scan with; only the qa build reads this.
        if (BuildConfig.QA) intent.getStringExtra("qa_pair")?.let(::claim)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            permissions.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private lateinit var give: Give

    /** What the page draws of a finger past its end, in its own px; null when that finger is gone, and how fast it went. */
    private fun tellPull(pull: Float?, speed: Float = 0f) {
        val density = resources.displayMetrics.density
        web.evaluateJavascript("window.__loomPull&&__loomPull(${pull?.let { it / density }},${speed / density})", null)
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun giveAtEnds() {
        give = Give(ViewConfiguration.get(this).scaledTouchSlop.toFloat())
        web.setOnTouchListener { _, event ->
            if (event.actionMasked == MotionEvent.ACTION_DOWN) {
                give.down(event.x, event.y, event.eventTime)
                return@setOnTouchListener false
            }
            val before = give.pull
            val moves = event.actionMasked == MotionEvent.ACTION_MOVE
            val heard = give.move(event.x, event.y, event.eventTime)
            val past = heard != event.y
            val pulled = before != 0f || give.pull != 0f
            if (moves && give.pull != before) tellPull(give.pull) else if (!moves && pulled) tellPull(null, give.speed())
            if (!moves) give.leave()
            if (!past || event.pointerCount > 1) return@setOnTouchListener false
            // Lifted past the end it is no fling: out of a finger that ran and then stopped, the web view reckons a speed
            // the other way (a parabola through its last 100 ms), and threw the page off its end by up to a screen.
            val action = if (event.actionMasked == MotionEvent.ACTION_UP) MotionEvent.ACTION_CANCEL else event.action
            val which = MotionEvent.PointerProperties().also { event.getPointerProperties(0, it) }
            val where = MotionEvent.PointerCoords().also { event.getPointerCoords(0, it) }
            where.y = heard
            val stopped = MotionEvent.obtain(
                event.downTime, event.eventTime, action, 1, arrayOf(which), arrayOf(where), event.metaState, event.buttonState,
                event.xPrecision, event.yPrecision, event.deviceId, event.edgeFlags, event.source, event.flags,
            )
            web.onTouchEvent(stopped)
            stopped.recycle()
            true
        }
    }

    override fun onStart() {
        super.onStart()
        Relay.listener = this
        Relay.visible = true
        if (Relay.paired()) {
            Relay.connect()
            RelayService.keepAlive(this)
            Relay.reportDevice()
        }
        main.removeCallbacks(lookForUpdate)
        lookForUpdate.run()
        appLock.started(freshStart)
        freshStart = false
    }

    override fun onPause() {
        appLock.shield(true)
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        appLock.shield(false)
        // Back from a page of the system's settings: what is allowed may have changed, and an install may go on.
        Updater.resume(this)
        Relay.emit(JSONObject().put("type", "settings"))
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        Incoming.accept(this, intent)
    }

    override fun onStop() {
        Relay.visible = false
        RelayService.settle(this)
        appLock.stopped()
        main.removeCallbacks(lookForUpdate)
        super.onStop()
    }

    override fun onDestroy() {
        if (Relay.listener === this) Relay.listener = null
        pickerCallback?.onReceiveValue(null)
        pickerCallback = null
        web.destroy()
        super.onDestroy()
    }

    override fun onShellEvents(literals: List<String>) {
        // One that throws does not take the ones after it along.
        web.evaluateJavascript(
            literals.joinToString(",", "(function(r,l){if(r)l.forEach(function(e){try{r(e)}catch(x){console.error(x)}})})(window.__loomShellEvent,[", "])"),
            null,
        )
    }

    /** The page is drawn as often as the screen can show it; some phones hold an app they do not know at 60 Hz. */
    private fun preferFastestDisplay() {
        val screen = ContextCompat.getDisplayOrDefault(this)
        val now = screen.mode
        val fastest = screen.supportedModes
            .filter { it.physicalWidth == now.physicalWidth && it.physicalHeight == now.physicalHeight }
            .maxByOrNull { it.refreshRate } ?: return
        if (fastest.refreshRate > now.refreshRate + 1) {
            window.attributes = window.attributes.also { it.preferredDisplayModeId = fastest.modeId }
        }
    }

    /**
     * The page makes room for the keyboard when nobody can see it happen: after the keyboard has come up over it, and
     * before the keyboard goes down. In between the page moves what sits at its bottom by itself, on the keyboard's
     * clock and curve, which it is told here (keyboard.ts). A system that announces no such move gets what it always
     * got: the page resized at once.
     */
    private fun followKeyboard(frame: FrameLayout) {
        var moving: WindowInsetsAnimationCompat? = null
        var latest: Insets = Insets.NONE
        var bars = 0
        var announced = 0

        fun apply() = frame.setPadding(latest.left, latest.top, latest.right, latest.bottom)
        val settle = Runnable { moving = null; apply() }

        ViewCompat.setOnApplyWindowInsetsListener(frame) { view, insets ->
            val fixed = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            latest = Insets.max(fixed, insets.getInsets(WindowInsetsCompat.Type.ime()))
            bars = fixed.bottom
            val move = moving
            if (move == null) announced = latest.bottom
            else if (announced != latest.bottom) {
                announced = latest.bottom
                announceKeyboard(move, announced - bars)
            }
            // Rising, the page keeps its height until the keyboard is there.
            val held = if (move != null && latest.bottom > view.paddingBottom) view.paddingBottom else latest.bottom
            view.setPadding(latest.left, latest.top, latest.right, held)
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.setWindowInsetsAnimationCallback(
            frame,
            object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_STOP) {
                override fun onPrepare(animation: WindowInsetsAnimationCompat) {
                    if (animation.typeMask and WindowInsetsCompat.Type.ime() == 0) return
                    moving = animation
                    // Not every system reports the end of a move it broke off.
                    frame.removeCallbacks(settle)
                    frame.postDelayed(settle, animation.durationMillis.coerceAtLeast(0) + KEYBOARD_GRACE_MS)
                }

                override fun onProgress(insets: WindowInsetsCompat, running: MutableList<WindowInsetsAnimationCompat>) = insets

                override fun onEnd(animation: WindowInsetsAnimationCompat) {
                    if (animation !== moving) return
                    frame.removeCallbacks(settle)
                    settle.run()
                }
            },
        )
    }

    /** Straight to the page, not through the queue: it has to know before it is resized. */
    private fun announceKeyboard(move: WindowInsetsAnimationCompat, height: Int) {
        val curve = JSONArray()
        for (step in 0..CURVE_STEPS) {
            val time = step / CURVE_STEPS.toFloat()
            curve.put((move.interpolator?.getInterpolation(time) ?: time).toDouble())
        }
        val event = JSONObject().put("type", "keyboard")
            .put("height", (height.coerceAtLeast(0) / resources.displayMetrics.density).toDouble())
            .put("ms", move.durationMillis.coerceAtLeast(0)).put("curve", curve)
        onShellEvents(listOf(JSONObject.quote(event.toString())))
    }

    /** What the phone has for each feeling, best first; a phone that lacks one, or is set to be still, says so. */
    private fun haptic(kind: String) {
        val recent = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
        val feelings = when (kind) {
            "tick" -> listOf(HapticFeedbackConstants.CLOCK_TICK, HapticFeedbackConstants.KEYBOARD_TAP)
            "confirm" -> listOfNotNull(if (recent) HapticFeedbackConstants.CONFIRM else null, HapticFeedbackConstants.VIRTUAL_KEY)
            "reject" -> listOfNotNull(if (recent) HapticFeedbackConstants.REJECT else null, HapticFeedbackConstants.LONG_PRESS)
            else -> return
        }
        feelings.any(web::performHapticFeedback)
    }

    private fun pairing(progress: JSONObject) {
        Relay.emit(JSONObject().put("type", "pairing").put("progress", progress))
    }

    private fun pairingFailed(message: String) {
        pairing(JSONObject().put("state", "failed").put("message", message))
    }

    private fun claim(contents: String) {
        val code = Uri.parse(contents)
        val ticket = code.getQueryParameter("t")
        val deviceId = code.getQueryParameter("d")
        if (code.scheme != "loom" || code.host != "pair" || ticket.isNullOrBlank() || deviceId.isNullOrBlank()) {
            pairingFailed("这不是 Loom 的配对二维码")
            return
        }
        val phoneName = listOf(Build.MANUFACTURER, Build.MODEL).joinToString(" ").trim()
        worker.execute {
            try {
                val claimed = AccountApi.claim(ticket, phoneName)
                val token = claimed.getString("claim_token")
                claimToken = token
                pairing(
                    JSONObject().put("state", "claimed")
                        .put("confirmCode", claimed.getString("confirm_code"))
                        .put("deviceName", claimed.optString("device_name")),
                )
                poll(token, claimed.optString("device_id", deviceId), claimed.optString("device_name"))
            } catch (error: Exception) {
                pairingFailed(error.message ?: "配对失败，请重试")
            }
        }
    }

    private fun poll(token: String, deviceId: String, deviceName: String) {
        while (claimToken == token) {
            Thread.sleep(POLL_MS)
            val answer = AccountApi.poll(token)
            when (answer.optString("state")) {
                "approved" -> {
                    claimToken = null
                    Relay.adopt(
                        Session(
                            answer.getString("access_token"),
                            answer.getString("refresh_token"),
                            System.currentTimeMillis() + answer.getLong("expires_in") * 1000,
                            deviceId,
                            deviceName,
                        ),
                    )
                    pairing(JSONObject().put("state", "approved"))
                    main.post { RelayService.keepAlive(this) }
                    return
                }
                "denied" -> {
                    claimToken = null
                    pairingFailed("电脑上拒绝了这次配对")
                    return
                }
            }
        }
    }

    private fun openExternal(url: String) {
        val target = Uri.parse(url)
        if (target.scheme != "https" && target.scheme != "http") return
        runCatching { startActivity(Intent(Intent.ACTION_VIEW, target)) }
    }

    private fun confirmBiometric(id: Int, reason: String) {
        val answer = { ok: Boolean -> Relay.emit(JSONObject().put("type", "biometric").put("id", id).put("ok", ok)) }
        val allowed = BiometricManager.Authenticators.BIOMETRIC_WEAK or BiometricManager.Authenticators.DEVICE_CREDENTIAL
        if (BiometricManager.from(this).canAuthenticate(allowed) != BiometricManager.BIOMETRIC_SUCCESS) {
            answer(false)
            return
        }
        val prompt = BiometricPrompt(
            this,
            ContextCompat.getMainExecutor(this),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) = answer(true)
                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) = answer(false)
            },
        )
        prompt.authenticate(
            BiometricPrompt.PromptInfo.Builder()
                .setTitle("确认身份")
                .setSubtitle(reason)
                .setAllowedAuthenticators(allowed)
                .build(),
        )
    }

    /** Everything the page may ask of the app. Calls arrive on a WebView thread. */
    private inner class Shell {
        /** Only the dedicated cache directory is shared, with a temporary read grant. */
        @JavascriptInterface
        fun openAttachment(id: Int, name: String, mimeType: String, base64: String) {
            val answer = { error: String? ->
                val result = JSONObject().put("type", "invoke_result").put("id", id)
                if (error == null) result.put("result", true)
                else result.put("error", JSONObject().put("message", error))
                Relay.emit(result)
            }
            worker.execute {
                try {
                    require(base64.length <= 64 * 1024 * 1024) { "附件超过 48 MB，无法打开" }
                    val bytes = Base64.decode(base64, Base64.DEFAULT)
                    require(bytes.size <= 48 * 1024 * 1024) { "附件超过 48 MB，无法打开" }
                    val cache = File(cacheDir, "attachments").apply { mkdirs() }
                    // Keep recent grants usable; discard old copies rather than accumulating downloads.
                    cache.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 24 * 60 * 60 * 1000L }
                        ?.forEach { it.deleteRecursively() }
                    val folder = File(cache, java.util.UUID.randomUUID().toString()).apply { mkdirs() }
                    val safeName = name.substringAfterLast('/').substringAfterLast('\\')
                        .replace(Regex("[\\p{Cntrl}]"), "_").take(180).ifBlank { "attachment" }
                    val file = File(folder, if (safeName == "." || safeName == "..") "attachment" else safeName)
                    file.writeBytes(bytes)
                    val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.attachments", file)
                    val inferred = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
                    val type = if (mimeType == "application/octet-stream" || mimeType.isBlank()) inferred ?: "application/octet-stream" else mimeType
                    main.post {
                        if (isFinishing || isDestroyed) { answer("页面已关闭，请重新打开附件"); return@post }
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, type)
                                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
                            answer(null)
                        } catch (_: ActivityNotFoundException) { answer("手机上没有可打开此类文件的应用，请安装后重试") }
                        catch (_: Exception) { answer("无法打开附件，请重试") }
                    }
                } catch (error: Exception) { answer(error.message ?: "保存附件失败，请重试") }
            }
        }

        @JavascriptInterface
        fun state(): String = Relay.stateJson().toString()

        @JavascriptInterface
        fun invoke(id: Int, operation: String, argsJson: String) {
            Relay.invoke(id, operation, JSONArray(argsJson))
        }

        /** The threads the computer is on right now, including ones started before the app opened. */
        @JavascriptInterface
        fun setBusyThreads(idsJson: String) {
            val ids = JSONArray(idsJson)
            main.post {
                Relay.busyThreads.clear()
                for (index in 0 until ids.length()) Relay.busyThreads.add(ids.getString(index))
            }
        }

        @JavascriptInterface
        fun fetchDevices(id: Int) = Relay.fetchDevices(id)

        // Updates (Updater.kt); progress comes back as events.

        @JavascriptInterface
        fun updateState(): String = Updater.stateJson().toString()

        @JavascriptInterface
        fun checkUpdate() = Updater.check(this@MainActivity, true)

        @JavascriptInterface
        fun downloadUpdate() = Updater.download(this@MainActivity)

        @JavascriptInterface
        fun installUpdate() = Updater.install(this@MainActivity)

        // This phone (Phone.kt).

        @JavascriptInterface
        fun deviceInfo(): String = DeviceInfo.collect(this@MainActivity).toString()

        @JavascriptInterface
        fun diagnostics(): String = Diagnostics.json(this@MainActivity).toString()

        @JavascriptInterface
        fun recordError(message: String) = Diagnostics.pageError(this@MainActivity, message)

        @JavascriptInterface
        fun setStayConnected(on: Boolean) {
            main.post {
                Choices.setStayConnected(this@MainActivity, on)
                // Posted again so the ongoing notification says which it is.
                if (Relay.paired()) RelayService.keepAlive(this@MainActivity)
                Relay.reportDevice()
            }
        }

        @JavascriptInterface
        fun setAppLock(on: Boolean) {
            main.post {
                appLock.set(on) { Relay.emit(JSONObject().put("type", "settings")) }
            }
        }

        @JavascriptInterface
        fun setLightBars(light: Boolean) {
            main.post {
                Choices.setLight(this@MainActivity, light)
                paintBars(light)
            }
        }

        @JavascriptInterface
        fun setShade(on: Boolean, ms: Int) {
            main.post { shadeBars(on, ms.toLong()) }
        }

        @JavascriptInterface
        fun pageReady() {
            main.post {
                Hot.confirm()
                main.removeCallbacks(judgePage)
            }
        }

        @JavascriptInterface
        fun applyPage() {
            main.post { if (Hot.apply()) loadPage() }
        }

        @JavascriptInterface
        fun openNotificationSettings() {
            main.post { DeviceInfo.openNotificationSettings(this@MainActivity) }
        }

        @JavascriptInterface
        fun requestBatteryExemption() {
            main.post { DeviceInfo.requestBatteryExemption(this@MainActivity) }
        }

        @JavascriptInterface
        fun openAutostartSettings() {
            main.post { DeviceInfo.openAutostartSettings(this@MainActivity) }
        }

        @JavascriptInterface
        fun takeIncoming(): String = Incoming.take()

        @JavascriptInterface
        fun connectionLog(): String = Relay.connectionLog()

        /** How far the page under the finger is from its beginning and its end, in its own px (Give.kt). */
        @JavascriptInterface
        fun ends(toFirst: Float, toLast: Float, landed: Boolean) {
            // What the page sees now is what the finger did about this long ago.
            val at = SystemClock.uptimeMillis() - 8
            val density = resources.displayMetrics.density
            main.post { give.ends(toFirst * density, toLast * density, at, landed) }
        }

        @JavascriptInterface
        fun haptic(kind: String) {
            main.post { this@MainActivity.haptic(kind) }
        }

        @JavascriptInterface
        fun startPairing() {
            main.post {
                scanner.launch(
                    ScanOptions()
                        .setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                        .setPrompt("扫描电脑上的二维码")
                        .setBeepEnabled(false)
                        .setOrientationLocked(true),
                )
            }
        }

        @JavascriptInterface
        fun cancelPairing() {
            claimToken = null
            pairing(JSONObject().put("state", "cancelled"))
        }

        @JavascriptInterface
        fun selectDevice(deviceId: String) = Relay.selectDevice(deviceId)

        @JavascriptInterface
        fun unpair() {
            Relay.forget()
            main.post { stopService(Intent(this@MainActivity, RelayService::class.java)) }
        }

        @JavascriptInterface
        fun confirmBiometric(id: Int, reason: String) {
            main.post { this@MainActivity.confirmBiometric(id, reason) }
        }

        @JavascriptInterface
        fun openUrl(url: String) {
            main.post { openExternal(url) }
        }
    }
}
