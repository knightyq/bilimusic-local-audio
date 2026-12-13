package app.bilimusic.player

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context

/** 2x2 widget: cover, title and transport. */
class MusicWidgetCompact : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        PlaybackService.instance?.refreshWidget() ?: PlaybackWidget.refresh(context, null)
    }
}
