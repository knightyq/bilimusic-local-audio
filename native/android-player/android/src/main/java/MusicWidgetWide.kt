package app.bilimusic.player

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context

/** 2x4 widget: cover, title, current lyric and progress. */
class MusicWidgetWide : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        PlaybackService.instance?.refreshWidget() ?: PlaybackWidget.refresh(context, null)
    }
}
