package app.bilimusic.player

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context

/** 5x1 widget: cover, title, progress and five playback controls. */
class MusicWidgetStrip : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        PlaybackService.instance?.refreshWidget() ?: PlaybackWidget.refresh(context, null)
    }
}
