package app.clipbridge

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews

/** Home screen widget: sync state and one button. It never shows what is on your clipboard. */
class SendWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        manager.updateAppWidget(ids, views(context))
    }

    companion object {
        fun refresh(context: Context) {
            val manager = context.getSystemService(AppWidgetManager::class.java) ?: return
            val ids = manager.getAppWidgetIds(ComponentName(context, SendWidget::class.java))
            if (ids.isNotEmpty()) manager.updateAppWidget(ids, views(context))
        }

        fun views(context: Context): RemoteViews {
            val app = context.app
            val status = when {
                app.prefs.email == null || !app.repo.vault.hasKey -> "Open to finish setting up"
                app.prefs.syncEnabled -> "Receiving from your devices"
                else -> "Receiving is paused"
            }
            return RemoteViews(context.packageName, R.layout.widget_send).apply {
                setTextViewText(R.id.widgetStatus, status)
                setOnClickPendingIntent(R.id.widgetOpen, open(context, MainActivity::class.java, 40))
                setOnClickPendingIntent(R.id.widgetSend, open(context, CaptureActivity::class.java, 41))
            }
        }

        private fun open(context: Context, cls: Class<*>, request: Int): PendingIntent =
            PendingIntent.getActivity(
                context, request, Intent(context, cls).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
    }
}
