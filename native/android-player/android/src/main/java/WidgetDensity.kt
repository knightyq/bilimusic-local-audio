package app.bilimusic.player

import android.content.Context
import android.content.SharedPreferences

/**
 * How much of the host cell the widget content should fill.
 *
 * Hosts differ in how they draw a widget: One UI renders our dp at ~0.83 of nominal (92dp cover
 * drawn as 75.7dp), so a card that fills the cell on a Pixel leaves about a third of the cell empty
 * there. The size a widget can read back (OPTION_APPWIDGET_MIN_HEIGHT) is the launcher's cell, not
 * the view, so no factor can be derived at bind time without guessing. The user therefore picks a
 * density: the 1:1 layout (compact), the same design at 1.2× (standard) or at 1.46× (roomy).
 */
internal object WidgetDensity {
    const val ACTION = "app.bilimusic.player.WIDGET_DENSITY"
    const val EXTRA_DENSITY = "density"
    const val COMPACT = "compact"
    const val STANDARD = "standard"
    const val ROOMY = "roomy"

    private const val PREFS = "bilimusic-widget"
    private const val KEY = "density"

    fun density(context: Context): String {
        val value = prefs(context).getString(KEY, COMPACT)
        return if (value == ROOMY || value == STANDARD) value else COMPACT
    }

    fun set(
        context: Context,
        value: String,
    ) {
        val next =
            when (value) {
                ROOMY -> ROOMY
                STANDARD -> STANDARD
                else -> COMPACT
            }
        prefs(context).edit().putString(KEY, next).apply()
    }

    private fun prefs(context: Context): SharedPreferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
