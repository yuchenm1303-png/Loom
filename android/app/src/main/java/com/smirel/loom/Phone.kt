package com.smirel.loom

import android.annotation.SuppressLint
import android.app.Application
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.hardware.display.DisplayManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.view.Display
import android.webkit.WebView
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

/** The app as a whole: all it does before anything else is remember how it went down, if it does. */
class LoomApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Diagnostics.install(this)
    }
}

/** What went wrong on this phone, kept on this phone. It leaves only when the person copies it. */
object Diagnostics {
    private const val PREFS = "loom_diagnostics"
    private const val PAGE_ERRORS = 5
    private const val TRACE_LIMIT = 4000

    private fun preferences(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    fun install(context: Context) {
        val app = context.applicationContext
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            runCatching {
                val crash = JSONObject()
                    .put("at", System.currentTimeMillis())
                    .put("version", "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
                    .put("trace", error.stackTraceToString().take(TRACE_LIMIT))
                // Synchronously: the process is about to die.
                preferences(app).edit().putString("crash", crash.toString()).commit()
            }
            previous?.uncaughtException(thread, error)
        }
    }

    /** The last crash, for the computer to see: when, and where in the code. */
    fun lastCrash(context: Context): Pair<Long, String>? = runCatching {
        val crash = JSONObject(preferences(context).getString("crash", null) ?: return null)
        crash.getLong("at") / 1000 to "${crash.optString("version")}\n${crash.getString("trace")}".take(2000)
    }.getOrNull()

    @Synchronized
    fun pageError(context: Context, message: String) {
        val kept = runCatching { JSONArray(preferences(context).getString("page", "[]")) }.getOrDefault(JSONArray())
        kept.put(JSONObject().put("at", System.currentTimeMillis()).put("message", message.take(500)))
        while (kept.length() > PAGE_ERRORS) kept.remove(0)
        preferences(context).edit().putString("page", kept.toString()).apply()
    }

    fun json(context: Context): JSONObject {
        val preferences = preferences(context)
        return JSONObject()
            .put("crash", preferences.getString("crash", null)?.let { runCatching { JSONObject(it) }.getOrNull() } ?: JSONObject.NULL)
            .put("page", runCatching { JSONArray(preferences.getString("page", "[]")) }.getOrDefault(JSONArray()))
    }
}

/** The person's choices about this phone. */
object Choices {
    private const val PREFS = "loom_settings"

    private fun preferences(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Keep the connection when nothing is running, so that work started at the computer still reaches the phone. */
    fun stayConnected(context: Context): Boolean = preferences(context).getBoolean("stayConnected", false)

    fun setStayConnected(context: Context, on: Boolean) {
        preferences(context).edit().putBoolean("stayConnected", on).apply()
    }

    fun light(context: Context): Boolean = preferences(context).getBoolean("light", false)

    fun setLight(context: Context, on: Boolean) {
        preferences(context).edit().putBoolean("light", on).apply()
    }

    /** Ask who is holding the phone before showing anything (Lock.kt). */
    fun appLock(context: Context): Boolean = preferences(context).getBoolean("appLock", false)

    fun setAppLock(context: Context, on: Boolean) {
        preferences(context).edit().putBoolean("appLock", on).apply()
    }
}

/**
 * What this phone is and what it lets Loom do, so that "it does not notify" or "it keeps dropping" can be answered
 * from the computer. Nothing here tells one handset from another of the same model: no serial, IMEI or ad id.
 */
object DeviceInfo {
    private const val PREFS = "loom_device"
    private const val REPEAT_MS = 24 * 60 * 60 * 1000L

    fun collect(context: Context): JSONObject {
        val metrics = context.resources.displayMetrics
        val refresh = context.getSystemService(DisplayManager::class.java)?.getDisplay(Display.DEFAULT_DISPLAY)?.refreshRate
        return JSONObject()
            .put("manufacturer", Build.MANUFACTURER)
            .put("brand", Build.BRAND)
            .put("model", Build.MODEL)
            .put("android", Build.VERSION.RELEASE)
            .put("sdk", Build.VERSION.SDK_INT)
            .put("harmony", harmony())
            .put("rom", Build.DISPLAY)
            .put("abi", Build.SUPPORTED_ABIS.firstOrNull().orEmpty())
            .put("app_version", BuildConfig.VERSION_NAME)
            .put("app_build", BuildConfig.VERSION_CODE)
            .put("build_source", BuildConfig.SOURCE_SHA)
            .put("webview", WebView.getCurrentWebViewPackage()?.versionName.orEmpty())
            .put("screen", "${metrics.widthPixels}x${metrics.heightPixels}")
            .put("refresh_hz", Math.round(refresh ?: 0f))
            .put("locale", Locale.getDefault().toLanguageTag())
            .put("notifications", context.getSystemService(NotificationManager::class.java).areNotificationsEnabled())
            .put("battery_unrestricted", unrestricted(context))
            .put("stay_connected", Choices.stayConnected(context))
            .put("app_lock", Choices.appLock(context))
            .apply { Diagnostics.lastCrash(context)?.let { (at, trace) -> put("crash_at", at).put("crash", trace) } }
    }

    /** HarmonyOS calls itself Android 12; its own version is only in a system property. */
    @SuppressLint("PrivateApi")
    private fun harmony(): String = runCatching {
        Class.forName("android.os.SystemProperties").getMethod("get", String::class.java)
            .invoke(null, "hw_sc.build.platform.version") as String
    }.getOrDefault("")

    fun unrestricted(context: Context): Boolean =
        context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)

    /** Tells the account, when something changed or a day has passed. Blocking; a failure is for the next time. */
    fun report(context: Context, accessToken: String) {
        runCatching {
            val info = collect(context)
            val preferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            // The token stands for the pairing: a new one has not heard this yet.
            val said = "$info|${preferences.getString("pairing", "")}"
            if (said == preferences.getString("said", "") && System.currentTimeMillis() - preferences.getLong("at", 0) < REPEAT_MS) return
            AccountApi.reportDevice(accessToken, info)
            preferences.edit().putString("said", said).putLong("at", System.currentTimeMillis()).apply()
        }
    }

    fun forgetReport(context: Context, pairing: String) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString("pairing", pairing).remove("said").apply()
    }

    // The pages of the system a person is sent to. Each falls back to the app's own page, which every system has.

    private fun open(context: Context, intent: Intent): Boolean =
        runCatching { context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }.isSuccess

    private fun appPage(context: Context) =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))

    fun openNotificationSettings(context: Context) {
        if (!open(context, Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName))) {
            open(context, appPage(context))
        }
    }

    @SuppressLint("BatteryLife")
    fun requestBatteryExemption(context: Context) {
        val ask = if (unrestricted(context)) Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
        else Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
        if (!open(context, ask)) open(context, appPage(context))
    }

    /** Huawei and Honor end apps in the background unless "application launch" is set to manual for them. */
    fun openAutostartSettings(context: Context) {
        val pages = listOf(
            "com.huawei.systemmanager" to "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
            "com.hihonor.systemmanager" to "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity",
        )
        if (pages.none { (owner, page) -> open(context, Intent().setComponent(ComponentName(owner, page))) }) open(context, appPage(context))
    }
}
