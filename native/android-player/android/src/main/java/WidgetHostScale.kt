package app.bilimusic.player

import android.os.Build

/**
 * Widgets are laid out in dp, but some hosts do not honour those dp: vivo's "原子组件" host draws
 * third-party AppWidgets at roughly 0.82 of nominal size (measured on V2618A: 66dp cover drawn as
 * 54.3dp, 32dp button row as 26.3dp, 5dp padding as 4.1dp).
 *
 * On such a host the widget is bound from the *_vivo layout, whose dimensions are the 1:1 design
 * multiplied by 1.22, so what the user sees matches every other launcher.
 *
 * There is no resource qualifier for an OEM (aapt2 rejects values-vivo), so the choice has to happen
 * here, at bind time.
 */
internal object WidgetHostScale {
    /** Hosts known to shrink widget content; compared case-insensitively. */
    private val SCALED_HOSTS = listOf("vivo", "iqoo")

    /** True when this device's widget host draws our layouts smaller than the dp we ask for. */
    fun rendersWidgetsScaled(): Boolean {
        val identity = listOf(Build.MANUFACTURER, Build.BRAND, Build.PRODUCT)
        return identity.any { field ->
            field != null && SCALED_HOSTS.any { field.lowercase().contains(it) }
        }
    }
}
