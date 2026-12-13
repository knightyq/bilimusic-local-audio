package app.bilimusic.player

import android.os.Bundle
import androidx.annotation.OptIn
import androidx.media3.common.util.UnstableApi
import androidx.media3.session.CommandButton
import androidx.media3.session.SessionCommand
import app.bilimusic.player.R.drawable

internal const val NOTIFICATION_FAVORITE = "app.bilimusic.fix.FAVORITE"
internal const val NOTIFICATION_MODE = "app.bilimusic.fix.PLAYBACK_MODE"

@OptIn(UnstableApi::class)
internal fun notificationCommand(action: String) = SessionCommand(action, Bundle.EMPTY)

@OptIn(UnstableApi::class)
internal data class NotificationControls(val liked: Boolean, val repeatMode: String, val shuffled: Boolean, val canFavorite: Boolean) {
    val favoriteIcon get() = if (liked) drawable.ic_media_favorite_on else drawable.ic_media_favorite_off
    val favoriteLabel get() = if (liked) "取消喜欢" else "喜欢这首歌"
    val modeIcon get() = when {
        shuffled -> drawable.ic_media_mode_shuffle
        repeatMode == "one" -> drawable.ic_media_mode_single
        repeatMode == "all" -> drawable.ic_media_mode_loop
        else -> drawable.ic_media_mode_order
    }
    val modeLabel get() = "播放模式：" + when {
        shuffled -> "随机播放"
        repeatMode == "one" -> "单曲循环"
        repeatMode == "all" -> "列表循环"
        else -> "顺序播放"
    }

    fun buttons(): List<CommandButton> = buildList {
        if (canFavorite) add(button(NOTIFICATION_FAVORITE, favoriteIcon, favoriteLabel, CommandButton.SLOT_BACK_SECONDARY))
        add(button(NOTIFICATION_MODE, modeIcon, modeLabel, CommandButton.SLOT_FORWARD_SECONDARY))
    }

    private fun button(action: String, icon: Int, label: String, slot: Int): CommandButton =
        CommandButton.Builder(CommandButton.ICON_UNDEFINED)
            .setCustomIconResId(icon)
            .setDisplayName(label)
            .setSessionCommand(notificationCommand(action))
            .setSlots(slot, CommandButton.SLOT_OVERFLOW)
            .build()
}
