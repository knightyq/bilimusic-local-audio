package app.bilimusic.player

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.view.View
import android.widget.RemoteViews

internal data class WidgetPlayback(
    val title: String,
    val artist: String,
    /** Current timed lyric line, empty when the track has none. Only the wide layout shows it. */
    val lyric: String,
    val cover: Bitmap?,
    val playing: Boolean,
    val canSkip: Boolean,
    val liked: Boolean,
    val mode: Mode,
    /** Playback position and duration in seconds; zero when nothing is loaded. */
    val position: Double = 0.0,
    val duration: Double = 0.0,
) {
    enum class Mode(
        val icon: Int,
        val description: Int,
    ) {
        SEQUENTIAL(R.drawable.ic_widget_sequential, R.string.widget_mode_sequential),
        REPEAT_ALL(R.drawable.ic_widget_repeat, R.string.widget_mode_repeat_all),
        REPEAT_ONE(R.drawable.ic_widget_repeat_one, R.string.widget_mode_repeat_one),
        SHUFFLE(R.drawable.ic_widget_shuffle, R.string.widget_mode_shuffle),
        ;

        companion object {
            fun fromQueue(queue: NativeQueue): Mode =
                when {
                    queue.isShuffled -> SHUFFLE
                    queue.repeat == "one" -> REPEAT_ONE
                    queue.repeat == "all" -> REPEAT_ALL
                    else -> SEQUENTIAL
                }
        }
    }
}

/** Mirrors the media card on the home screen. RemoteViews cannot blur, so the shell is a flat scrim. */
internal object PlaybackWidget {
    private enum class Layout {
        COMPACT,
        WIDE,
        STRIP,
    }

    private const val REQUEST_PREVIOUS = 11
    private const val REQUEST_TOGGLE = 12
    private const val REQUEST_NEXT = 13
    private const val REQUEST_MODE = 14
    private const val REQUEST_FAVORITE = 15
    private const val REQUEST_OPEN = 16

    private var stripArtwork: Pair<Bitmap, Bitmap>? = null

    fun refresh(
        context: Context,
        state: WidgetPlayback?,
    ) {
        val manager = AppWidgetManager.getInstance(context) ?: return
        val scaled = WidgetHostScale.rendersWidgetsScaled()
        update(
            context,
            manager,
            ComponentName(context, MusicWidgetCompact::class.java),
            compactLayout(context),
            state,
            kind = Layout.COMPACT,
        )
        update(
            context,
            manager,
            ComponentName(context, MusicWidgetWide::class.java),
            wideLayout(context),
            state,
            kind = Layout.WIDE,
            showWideProgress = !scaled,
        )
        update(
            context,
            manager,
            ComponentName(context, MusicWidgetStrip::class.java),
            R.layout.widget_music_5x1,
            state,
            kind = Layout.STRIP,
        )
    }

    private fun update(
        context: Context,
        manager: AppWidgetManager,
        provider: ComponentName,
        layout: Int,
        state: WidgetPlayback?,
        kind: Layout,
        showWideProgress: Boolean = false,
    ) {
        val ids = manager.getAppWidgetIds(provider)
        if (ids.isEmpty()) return
        val views = RemoteViews(context.packageName, layout)
        bind(context, views, state, kind, showWideProgress)
        runCatching { manager.updateAppWidget(ids, views) }
            .onFailure { android.util.Log.w("BiliWidget", "update failed", it) }
    }

    /*
     * The card keeps its design width (@dimen/widget_card_width_2x2 / _2x4) and is centred in the
     * cell; nothing is scaled at runtime.
     *
     * Scaling #widget_card by hostWidth / designWidth looked like the way to hold one design across
     * hosts, but OPTION_APPWIDGET_MIN_WIDTH reports the launcher's cell, never the widget view. On a
     * 440dpi AOSP Launcher3 it returns 166dp for a 130.2dp view (1.28x, which draws the card past its
     * bounds and clips the cover and the button row) and 349dp for a 276.4dp view; on One UI it returns
     * 108dp for a 183dp cell and 230dp for a 375dp one (0.83x, which shrinks the card to 61% of the
     * cell and leaves wide margins). With no reliable width there is nothing to scale by, so surplus
     * cell width becomes symmetric margin and every dp and sp stays at its design size.
     */

    private fun bind(
        context: Context,
        views: RemoteViews,
        state: WidgetPlayback?,
        kind: Layout,
        showWideProgress: Boolean,
    ) {
        val playing = state?.playing == true
        val canSkip = state?.canSkip == true
        views.setTextViewText(R.id.widget_title, state?.title ?: context.getString(R.string.widget_idle_title))
        val cover = if (kind == Layout.STRIP) squareStripCover(state?.cover) else state?.cover
        if (cover != null) {
            views.setImageViewBitmap(R.id.widget_cover, cover)
        } else {
            views.setImageViewResource(R.id.widget_cover, R.drawable.ic_widget_cover_placeholder)
        }
        views.setImageViewResource(
            R.id.widget_toggle,
            if (playing) R.drawable.ic_widget_pause else R.drawable.ic_widget_play,
        )
        views.setContentDescription(
            R.id.widget_toggle,
            context.getString(if (playing) R.string.widget_pause else R.string.widget_play),
        )
        // Nothing is loaded in the native player: bringing the app up is the only useful action.
        val toggle =
            if (state == null) {
                open(context, REQUEST_TOGGLE)
            } else {
                control(context, "toggle", REQUEST_TOGGLE)
            }
        toggle?.let { views.setOnClickPendingIntent(R.id.widget_toggle, it) }
        if (kind == Layout.STRIP) {
            // Keep the five controls visible even when the queue cannot be skipped.
            val alpha = if (canSkip) 255 else 89
            views.setInt(R.id.widget_previous, "setImageAlpha", alpha)
            views.setInt(R.id.widget_next, "setImageAlpha", alpha)
            views.setOnClickPendingIntent(
                R.id.widget_previous,
                if (canSkip) control(context, "previous", REQUEST_PREVIOUS) else null,
            )
            views.setOnClickPendingIntent(
                R.id.widget_next,
                if (canSkip) control(context, "next", REQUEST_NEXT) else null,
            )
        } else {
            val skip = if (canSkip) View.VISIBLE else View.INVISIBLE
            views.setViewVisibility(R.id.widget_previous, skip)
            views.setViewVisibility(R.id.widget_next, skip)
            views.setOnClickPendingIntent(R.id.widget_previous, control(context, "previous", REQUEST_PREVIOUS))
            views.setOnClickPendingIntent(R.id.widget_next, control(context, "next", REQUEST_NEXT))
        }
        val liked = state?.liked == true
        views.setImageViewResource(
            R.id.widget_heart,
            if (liked) R.drawable.ic_widget_heart_filled else R.drawable.ic_widget_heart,
        )
        views.setContentDescription(
            R.id.widget_heart,
            context.getString(if (liked) R.string.widget_unfavorite else R.string.widget_favorite),
        )
        views.setOnClickPendingIntent(R.id.widget_heart, control(context, "favorite", REQUEST_FAVORITE))
        if (kind == Layout.WIDE) {
            views.setTextViewText(
                R.id.widget_artist,
                state?.artist.orEmpty().ifBlank {
                    context.getString(if (state == null) R.string.widget_idle_subtitle else R.string.widget_unknown_artist)
                },
            )
            // The lyric line only exists in the wide layout; an empty line collapses to GONE so the
            // title/artist column keeps its old two-line centring for tracks without lyrics.
            val lyric = state?.lyric.orEmpty()
            views.setTextViewText(R.id.widget_lyric, lyric)
            views.setViewVisibility(R.id.widget_lyric, if (lyric.isBlank()) View.GONE else View.VISIBLE)
        }
        if (kind != Layout.COMPACT) {
            val mode = state?.mode
            views.setImageViewResource(R.id.widget_mode, mode?.icon ?: R.drawable.ic_widget_repeat)
            views.setContentDescription(R.id.widget_mode, context.getString(mode?.description ?: R.string.widget_mode))
            views.setOnClickPendingIntent(R.id.widget_mode, control(context, "cyclemode", REQUEST_MODE))
        }
        if (showWideProgress) {
            bindWideProgress(views, state)
        }
        if (kind == Layout.STRIP) {
            fillProgress(views, state?.position ?: 0.0, state?.duration ?: 0.0, showTimes = false)
        }
        open(context, REQUEST_OPEN)?.let { views.setOnClickPendingIntent(R.id.widget_root, it) }
    }

    private fun squareStripCover(cover: Bitmap?): Bitmap? {
        if (cover == null || cover.width == cover.height) {
            stripArtwork = null
            return cover
        }
        stripArtwork?.let { (source, square) ->
            if (source === cover) return square
        }

        // The ImageView uses the drawable's aspect ratio to derive its width from the widget height.
        val side = minOf(cover.width, cover.height)
        val square = Bitmap.createBitmap(cover, (cover.width - side) / 2, (cover.height - side) / 2, side, side)
        stripArtwork = cover to square
        return square
    }

    /**
     * Updates only the progress line, about once a second while the player runs. The widget is
     * rebound every few seconds anyway; a partial update keeps the cover bitmap out of the parcel.
     * The vivo wide layout omits the progress row. The 5x1 layout includes it on every host.
     */
    fun refreshProgress(
        context: Context,
        position: Double,
        duration: Double,
    ) {
        if (!duration.isFinite() || duration <= 0.5) return
        val manager = AppWidgetManager.getInstance(context) ?: return
        if (!WidgetHostScale.rendersWidgetsScaled()) {
            updateProgress(
                context,
                manager,
                ComponentName(context, MusicWidgetWide::class.java),
                wideLayout(context),
                position,
                duration,
                showTimes = true,
            )
        }
        updateProgress(
            context,
            manager,
            ComponentName(context, MusicWidgetStrip::class.java),
            R.layout.widget_music_5x1,
            position,
            duration,
            showTimes = false,
        )
    }

    private fun updateProgress(
        context: Context,
        manager: AppWidgetManager,
        provider: ComponentName,
        layout: Int,
        position: Double,
        duration: Double,
        showTimes: Boolean,
    ) {
        val ids = manager.getAppWidgetIds(provider)
        if (ids.isEmpty()) return
        val views = RemoteViews(context.packageName, layout)
        fillProgress(views, position, duration, showTimes)
        runCatching { manager.partiallyUpdateAppWidget(ids, views) }
            .onFailure { android.util.Log.w("BiliWidget", "progress update failed", it) }
    }

    // Hosts that draw widgets below nominal size (vivo) bind the *_vivo layouts, whose dimensions
    // are the 1:1 design multiplied by 1.22. Elsewhere the user picks a density: compact is the
    // 1:1 design, standard is 1.2x and roomy is 1.46x.
    private fun compactLayout(context: Context): Int {
        if (WidgetHostScale.rendersWidgetsScaled()) return R.layout.widget_music_2x2_vivo
        return when (WidgetDensity.density(context)) {
            WidgetDensity.ROOMY -> R.layout.widget_music_2x2_roomy
            WidgetDensity.STANDARD -> R.layout.widget_music_2x2_standard
            else -> R.layout.widget_music_2x2
        }
    }

    private fun wideLayout(context: Context): Int {
        if (WidgetHostScale.rendersWidgetsScaled()) return R.layout.widget_music_2x4_vivo
        return when (WidgetDensity.density(context)) {
            WidgetDensity.ROOMY -> R.layout.widget_music_2x4_roomy
            WidgetDensity.STANDARD -> R.layout.widget_music_2x4_standard
            else -> R.layout.widget_music_2x4
        }
    }

    private fun bindWideProgress(
        views: RemoteViews,
        state: WidgetPlayback?,
    ) {
        val duration = state?.duration ?: 0.0
        if (!duration.isFinite() || duration <= 0.5) {
            views.setViewVisibility(R.id.widget_progress_row, View.GONE)
            return
        }
        views.setViewVisibility(R.id.widget_progress_row, View.VISIBLE)
        fillProgress(views, (state?.position ?: 0.0).coerceIn(0.0, duration), duration, showTimes = true)
    }

    private fun fillProgress(
        views: RemoteViews,
        position: Double,
        duration: Double,
        showTimes: Boolean,
    ) {
        if (showTimes) {
            views.setTextViewText(R.id.widget_elapsed, formatTime(position))
            views.setTextViewText(R.id.widget_duration, formatTime(duration))
        }
        val progress =
            if (duration.isFinite() && duration > 0.5) {
                ((position / duration) * 1000).toInt().coerceIn(0, 1000)
            } else {
                0
            }
        views.setProgressBar(R.id.widget_progress, 1000, progress, false)
    }

    private fun formatTime(seconds: Double): String {
        val total = seconds.toLong().coerceAtLeast(0L)
        val hours = total / 3600
        val minutes = (total % 3600) / 60
        val secs = total % 60
        return if (hours > 0) {
            "%d:%02d:%02d".format(hours, minutes, secs)
        } else {
            "%d:%02d".format(minutes, secs)
        }
    }

    private fun control(
        context: Context,
        action: String,
        request: Int,
    ): PendingIntent =
        // Broadcast instead of a service start: a widget tap is a background start,
        // which Android 12+ rejects once the player is gone.
        PendingIntent.getBroadcast(
            context,
            request,
            Intent(context, WidgetActionReceiver::class.java).setAction(action),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    private fun open(
        context: Context,
        request: Int,
    ): PendingIntent? =
        context.packageManager
            .getLaunchIntentForPackage(context.packageName)
            ?.apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
            ?.let {
                PendingIntent.getActivity(
                    context,
                    request,
                    it,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
            }
}
