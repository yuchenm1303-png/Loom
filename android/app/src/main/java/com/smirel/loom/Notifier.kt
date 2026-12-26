package com.smirel.loom

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject

/**
 * Notifications are written here from what arrived over Loom's own connection, so a
 * command never passes through a push vendor. An "allow once" needs the phone unlocked.
 */
object Notifier {
    const val CHANNEL_WORK = "loom_work"
    const val CHANNEL_NEEDS_YOU = "loom_needs_you"
    const val CHANNEL_DONE = "loom_done"
    private const val ONGOING_ID = 1
    private const val UPDATED_ID = 2
    private const val AVAILABLE_ID = 3
    /** The accents of the page: the mark is Loom's, and an approval waits in amber. */
    private const val ACCENT = 0xFFB5A7F5.toInt()
    private const val WAITING = 0xFFE8B45A.toInt()

    fun ensureChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannels(
            listOf(
                NotificationChannel(CHANNEL_WORK, "运行中的任务", NotificationManager.IMPORTANCE_LOW),
                NotificationChannel(CHANNEL_NEEDS_YOU, "需要你批准", NotificationManager.IMPORTANCE_HIGH),
                NotificationChannel(CHANNEL_DONE, "任务结束", NotificationManager.IMPORTANCE_DEFAULT),
            ),
        )
    }

    /** Opens the app, on the conversation the notification is about when it is about one. */
    private fun openApp(context: Context, threadId: String = ""): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (threadId.isNotBlank()) intent.putExtra(Incoming.THREAD, threadId)
        return PendingIntent.getActivity(
            context,
            // One request code per conversation, or the notifications would share one set of extras.
            threadId.hashCode(),
            intent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    fun ongoing(context: Context): Notification = Notification.Builder(context, CHANNEL_WORK)
        .setSmallIcon(R.drawable.ic_notification)
        .setColor(ACCENT)
        .setContentTitle("Loom 已连接电脑")
        .setContentText(if (Choices.stayConnected(context)) "常驻连接中，需要你时会提醒" else "任务运行时保持连接")
        .setContentIntent(openApp(context))
        .setOngoing(true)
        .build()

    private fun commandOf(approval: JSONObject): String {
        val arguments = approval.optJSONObject("arguments")
        return arguments?.optString("command")?.takeIf { it.isNotBlank() }
            ?: approval.optString("reason").takeIf { it.isNotBlank() }
            ?: approval.optString("toolName")
    }

    fun onRuntimeEvent(context: Context, deviceName: String, payload: JSONObject) {
        val params = payload.optJSONObject("params") ?: JSONObject()
        val threadId = params.optString("threadId")
        when (payload.optString("method")) {
            "turn/started" -> {
                Relay.busyThreads.add(threadId)
                RelayService.keepAlive(context)
            }
            "approval/requested" -> {
                Relay.busyThreads.add(threadId)
                RelayService.keepAlive(context)
                if (!Relay.visible) needsYou(context, deviceName, params)
            }
            "turn/completed" -> {
                Relay.busyThreads.remove(threadId)
                if (!Relay.visible) {
                    val status = params.optJSONObject("turn")?.optString("status").orEmpty()
                    finished(context, deviceName, threadId, status)
                }
                RelayService.settle(context)
            }
        }
    }

    private fun needsYou(context: Context, deviceName: String, params: JSONObject) {
        val approval = params.optJSONObject("approval") ?: return
        val threadId = params.optString("threadId")
        val id = threadId.hashCode()
        // The two answers differ by their action, which is what keeps their pending intents apart.
        fun answer(decision: String): PendingIntent = PendingIntent.getBroadcast(
            context,
            id,
            Intent(context, ApprovalReceiver::class.java)
                .setAction(decision)
                .putExtra("notificationId", id)
                .putExtra("threadId", threadId)
                .putExtra("turnId", params.optString("turnId"))
                .putExtra("requestId", approval.optString("requestId"))
                .putExtra("callId", approval.optString("callId")),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val allow = Notification.Action.Builder(null, "允许一次", answer("accept")).apply {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) setAuthenticationRequired(true)
        }.build()
        // Refusing lets nothing happen on the computer, so it needs no unlock.
        val deny = Notification.Action.Builder(null, "拒绝", answer("decline")).build()
        val command = commandOf(approval)
        val notification = Notification.Builder(context, CHANNEL_NEEDS_YOU)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(WAITING)
            .setContentTitle("${deviceName.ifBlank { "电脑" }}需要你批准")
            .setContentText(command)
            .setStyle(Notification.BigTextStyle().bigText(command))
            .setContentIntent(openApp(context, threadId))
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .addAction(allow)
            .addAction(deny)
            .build()
        runCatching { context.getSystemService(NotificationManager::class.java).notify(id, notification) }
    }

    private fun finished(context: Context, deviceName: String, threadId: String, status: String) {
        val failed = status == "failed"
        val notification = Notification.Builder(context, CHANNEL_DONE)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ACCENT)
            .setContentTitle(if (failed) "任务没有完成" else "任务已完成")
            .setContentText(deviceName.ifBlank { "电脑" })
            .setContentIntent(openApp(context, threadId))
            .setAutoCancel(true)
            .build()
        runCatching { context.getSystemService(NotificationManager::class.java).notify(threadId.hashCode(), notification) }
    }

    /** An answer tapped on a notification that could not be sent: it must not look answered. */
    fun unsent(context: Context, id: Int, threadId: String) {
        val notification = Notification.Builder(context, CHANNEL_NEEDS_YOU)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(WAITING)
            .setContentTitle("没有发出去")
            .setContentText("连接已经断开，打开 Loom 再回应")
            .setContentIntent(openApp(context, threadId))
            .setAutoCancel(true)
            .build()
        runCatching { context.getSystemService(NotificationManager::class.java).notify(id, notification) }
    }

    fun updated(context: Context) {
        ensureChannels(context)
        val notification = Notification.Builder(context, CHANNEL_DONE)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ACCENT)
            .setContentTitle("Loom 已更新到 v${BuildConfig.VERSION_NAME}")
            .setContentText("点按打开")
            .setContentIntent(openApp(context))
            .setAutoCancel(true)
            .build()
        runCatching { context.getSystemService(NotificationManager::class.java).notify(UPDATED_ID, notification) }
    }

    fun available(context: Context, versionName: String) {
        ensureChannels(context)
        val notification = Notification.Builder(context, CHANNEL_DONE)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(ACCENT)
            .setContentTitle("Loom v$versionName 已下载")
            .setContentText("点按查看并安装")
            .setContentIntent(openApp(context))
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .build()
        runCatching { context.getSystemService(NotificationManager::class.java).notify(AVAILABLE_ID, notification) }
    }

    fun cancel(context: Context, id: Int) {
        context.getSystemService(NotificationManager::class.java).cancel(id)
    }

    fun refresh(service: Service) {
        runCatching { service.getSystemService(NotificationManager::class.java).notify(ONGOING_ID, ongoing(service)) }
    }

    fun start(service: Service) {
        val notification = ongoing(service)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            service.startForeground(ONGOING_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            service.startForeground(ONGOING_ID, notification)
        }
    }
}

/** Keeps the process, and so the connection, alive while the computer is working. */
class RelayService : Service() {
    private val look = object : Runnable {
        override fun run() {
            Updater.check(this@RelayService, false)
            main.postDelayed(this, UPDATE_EVERY_MS)
        }
    }

    override fun onDestroy() {
        main.removeCallbacks(look)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Notifier.ensureChannels(this)
        Notifier.start(this)
        // With the connection kept, an update is found with the app closed too.
        main.postDelayed(look, UPDATE_EVERY_MS)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Relay.init(this)
        Relay.connect()
        // Already running: what the ongoing notification says may have changed (the stay-connected switch).
        Notifier.refresh(this)
        return if (Choices.stayConnected(this)) START_STICKY else START_NOT_STICKY
    }

    /** Android 15 lets this kind of service run six hours a day; staying past that ends the app with an error. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        stopSelf()
        Relay.rest()
    }

    companion object {
        private const val BACKGROUND_GRACE_MS = 5 * 60 * 1000L
        private const val UPDATE_EVERY_MS = 15 * 60 * 1000L
        private val main = Handler(Looper.getMainLooper())
        private var resting: Runnable? = null

        fun keepAlive(context: Context) {
            resting?.let(main::removeCallbacks)
            resting = null
            runCatching { context.startForegroundService(Intent(context, RelayService::class.java)) }
        }

        /**
         * Nothing to watch and nobody looking. Stepping out for a moment must not cost a
         * reconnect on return, so the connection is only given up after a while.
         */
        fun settle(context: Context) {
            if (Relay.visible || Relay.busyThreads.isNotEmpty() || Choices.stayConnected(context)) return
            resting?.let(main::removeCallbacks)
            val app = context.applicationContext
            resting = Runnable {
                resting = null
                if (Relay.visible || Relay.busyThreads.isNotEmpty() || Choices.stayConnected(app)) return@Runnable
                app.stopService(Intent(app, RelayService::class.java))
                Relay.rest()
            }.also { main.postDelayed(it, BACKGROUND_GRACE_MS) }
        }
    }
}

/** After an update, and after the phone starts: say so, and take the connection up again if it is to be kept. */
class StartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED && intent.action != Intent.ACTION_BOOT_COMPLETED) return
        if (intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) Notifier.updated(context)
        Relay.init(context)
        // Android 15 does not let this kind of service start with the phone; the next opening of the app does.
        val booting = intent.action == Intent.ACTION_BOOT_COMPLETED && Build.VERSION.SDK_INT >= Build.VERSION_CODES.VANILLA_ICE_CREAM
        if (!booting && Relay.paired() && Choices.stayConnected(context)) RelayService.keepAlive(context)
    }
}

class ApprovalReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val threadId = intent.getStringExtra("threadId").orEmpty()
        val notificationId = intent.getIntExtra("notificationId", 0)
        val params = JSONObject()
            .put("threadId", threadId)
            .put("turnId", intent.getStringExtra("turnId"))
            .put("requestId", intent.getStringExtra("requestId"))
            .put("callId", intent.getStringExtra("callId"))
            // Anything but an explicit yes refuses.
            .put("decision", if (intent.action == "accept") "accept" else "decline")
        // Out of the page's id range; the Host's answer has nobody to go to.
        val sent = Relay.send(
            JSONObject().put("type", "invoke").put("id", NOTIFICATION_CALL_ID).put("operation", "call")
                .put("args", JSONArray().put("approval/respond").put(params)),
        )
        if (sent) Notifier.cancel(context, notificationId) else Notifier.unsent(context, notificationId, threadId)
    }

    private companion object {
        const val NOTIFICATION_CALL_ID = 2_000_000_000
    }
}
