package app.bilimusic.player

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Widget taps arrive as broadcasts: starting PlaybackService from a widget PendingIntent is a
 * background service start, which Android 12+ rejects when the player is not running yet.
 * With the player alive the tap is handled in-process; otherwise only the play button falls
 * back to opening the app.
 */
class WidgetActionReceiver : BroadcastReceiver() {
    override fun onReceive(
        context: Context,
        intent: Intent,
    ) {
        val action = intent.action ?: return
        val service = PlaybackService.instance
        if (service != null && service.handleWidgetAction(action)) return
        if (action == "toggle") {
            context.packageManager
                .getLaunchIntentForPackage(context.packageName)
                ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                ?.let(context::startActivity)
        }
    }
}
