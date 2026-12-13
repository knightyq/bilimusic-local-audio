package app.bilimusic.player

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Switches the widget density from adb or tests; the settings screen calls WidgetDensity.set directly. */
class WidgetDensityReceiver : BroadcastReceiver() {
    override fun onReceive(
        context: Context,
        intent: Intent,
    ) {
        if (intent.action != WidgetDensity.ACTION) return
        WidgetDensity.set(context, intent.getStringExtra(WidgetDensity.EXTRA_DENSITY).orEmpty())
        val service = PlaybackService.instance
        if (service != null) service.refreshWidget() else PlaybackWidget.refresh(context, null)
    }
}
