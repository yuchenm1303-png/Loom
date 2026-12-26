package com.smirel.loom

import android.graphics.Color
import android.os.SystemClock
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat

/**
 * The app lock: with it on, someone holding the unlocked phone sees nothing and can send nothing until the phone's
 * own fingerprint, face or passcode says who they are. A cover over the page, not a different screen, so what was
 * open is still there afterwards.
 */
class AppLock(private val activity: AppCompatActivity, private val page: View) {
    private val allowed = BiometricManager.Authenticators.BIOMETRIC_WEAK or BiometricManager.Authenticators.DEVICE_CREDENTIAL
    private var cover: View? = null
    private var leftAt = 0L
    private var asking = false

    val locked: Boolean get() = cover != null

    fun available(): Boolean = BiometricManager.from(activity).canAuthenticate(allowed) == BiometricManager.BIOMETRIC_SUCCESS

    /** A fresh start is locked; coming back is, once the app has been out of sight for a while. */
    fun started(fresh: Boolean) {
        val away = leftAt > 0 && SystemClock.elapsedRealtime() - leftAt > AWAY_MS
        leftAt = 0
        // A phone whose own lock was since removed has nothing to ask with: it must not be shut out for good.
        if (!Choices.appLock(activity) || !available()) return reveal()
        if (fresh || away) hide()
        if (locked) ask("解锁 Loom") { reveal() }
    }

    fun stopped() {
        if (!activity.isChangingConfigurations) leftAt = SystemClock.elapsedRealtime()
    }

    /** The picture kept for the list of recent apps must not show a conversation. */
    fun shield(on: Boolean) {
        if (on && Choices.appLock(activity)) activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        else activity.window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
    }

    /** Turning it on or off takes the same proof as getting in. */
    fun set(on: Boolean, done: () -> Unit) {
        if (!available()) return done()
        ask(if (on) "开启应用锁" else "关闭应用锁") {
            Choices.setAppLock(activity, on)
            done()
        }
    }

    private fun ask(reason: String, passed: () -> Unit) {
        if (asking) return
        asking = true
        val prompt = BiometricPrompt(
            activity,
            ContextCompat.getMainExecutor(activity),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    asking = false
                    passed()
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    asking = false
                }
            },
        )
        prompt.authenticate(
            BiometricPrompt.PromptInfo.Builder().setTitle("确认身份").setSubtitle(reason).setAllowedAuthenticators(allowed).build(),
        )
    }

    private fun hide() {
        if (cover != null) return
        val button = Button(activity).apply {
            text = "解锁"
            setOnClickListener { ask("解锁 Loom") { reveal() } }
        }
        val title = TextView(activity).apply {
            text = "Loom 已锁定"
            textSize = 18f
            setTextColor(Color.WHITE)
            gravity = Gravity.CENTER
            setPadding(0, 0, 0, (24 * resources.displayMetrics.density).toInt())
        }
        val panel = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(ContextCompat.getColor(activity, R.color.canvas))
            isClickable = true
            addView(title)
            addView(button, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        page.visibility = View.INVISIBLE
        activity.addContentView(panel, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        cover = panel
    }

    private fun reveal() {
        cover?.let { (it.parent as? ViewGroup)?.removeView(it) }
        cover = null
        page.visibility = View.VISIBLE
    }

    private companion object {
        /** Picking a file or photo, or a moment in another app, does not ask again. */
        const val AWAY_MS = 60_000L
    }
}
