package app.bilimusic.plugins

import android.app.Activity
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@TauriPlugin
class PluginSurfaceBridge(private val activity: Activity) : Plugin(activity) {
    private var container: PluginSurfaceContainer? = null
    private var host: WebView? = null
    private val pressure = object : android.content.ComponentCallbacks2 {
        override fun onConfigurationChanged(config: android.content.res.Configuration) = Unit
        override fun onLowMemory() = releasePackages()
        override fun onTrimMemory(level: Int) = releasePackages()
    }

    private fun releasePackages() {
        host?.post { host?.evaluateJavascript("window.dispatchEvent(new Event('memorypressure'))", null) }
    }
    private external fun setPrivateWebViewSupported(supported: Boolean)

    override fun load(webView: WebView) {
        if (host == null) activity.application.registerComponentCallbacks(pressure)
        host = webView
        val supported = supportsPrivatePluginWebView(activity)
        setPrivateWebViewSupported(supported)
        if (!supported) return
        activity.runOnUiThread {
            container?.close()
            container = PluginSurfaceContainer(activity, webView)
        }
    }

    override fun onDestroy(activity: AppCompatActivity) {
        if (host != null) activity.application.unregisterComponentCallbacks(pressure)
        host = null
        container?.close()
        container = null
    }

    @Command
    fun pageControl(invoke: Invoke) {
        activity.runOnUiThread {
            val operation = invoke.getArgs()
            val label = operation.optString("label")
            val pages = container
            val applied = if (pages != null && label.matches(LABEL)) runCatching {
                when (operation.optString("operation")) {
                    "open" -> pages.open(label, operation.getString("entry"), operation.getString("socket"))
                    "layout" -> {
                        pages.layout(label, operation.getInt("left"), operation.getInt("top"), operation.getInt("width"),
                            operation.getInt("exposedWidth"), operation.getInt("height"))
                        true
                    }
                    "visible" -> { pages.show(label, operation.getBoolean("visible")); true }
                    "focus" -> { pages.focus(label); true }
                    "evaluate" -> pages.evaluate(label, operation.getString("script"))
                    "close" -> { pages.closePage(label); true }
                    else -> false
                }
            }.getOrDefault(false) else false
            if (applied) invoke.resolve() else invoke.reject("插件页面容器不可用")
        }
    }

    private companion object {
        val LABEL = Regex("plugin-page-[0-9a-f]{32}")
    }
}
