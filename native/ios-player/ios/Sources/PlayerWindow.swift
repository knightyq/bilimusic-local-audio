import UIKit
import WebKit

/// All window overrides and observer tokens belong to the attached WebView.
final class PlayerWindow {
    private weak var webview: WKWebView?
    private var notifications: [NSObjectProtocol] = []
    /// The orientation restored when the fullscreen player exits.
    private struct FullscreenState {
        let orientation: UIInterfaceOrientation
        let mask: UIInterfaceOrientationMask
    }

    private var fullscreenState: FullscreenState?
    /// Status/home-indicator values of the page before lyrics or fullscreen
    /// took them over; captured once and restored when both are done.
    private var chromeBase: (statusHidden: Bool, homeHidden: Bool)?
    private var immersive = false
    private var immersiveKeepsStatusBar = false

    init(webview: WKWebView) {
        self.webview = webview
        applyWindowTheme(preference: storedThemePreference())
        webview.scrollView.contentInsetAdjustmentBehavior = .never
        webview.scrollView.bounces = false
        webview.scrollView.minimumZoomScale = 1
        webview.scrollView.maximumZoomScale = 1
        webview.scrollView.pinchGestureRecognizer?.isEnabled = false
        let center = NotificationCenter.default
        notifications.append(center.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.webview?.evaluateJavaScript("window.dispatchEvent(new Event('memorypressure'))")
        })
        for event in [UIResponder.keyboardWillChangeFrameNotification, UIResponder.keyboardDidChangeFrameNotification] {
            notifications.append(center.addObserver(forName: event, object: nil, queue: .main) { [weak self] note in
                guard let view = self?.webview, let window = view.window,
                      let screenFrame = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
                else { return }
                let frame = view.convert(window.convert(screenFrame, from: window.screen.coordinateSpace), from: window)
                let overlap = frame.maxY >= view.bounds.maxY - 1 ? max(0, view.bounds.maxY - frame.minY) : 0
                let script = """
                document.documentElement.style.setProperty('--native-keyboard','\(overlap)px');
                document.documentElement.style.setProperty('--native-layout-height','\(view.bounds.height)px');
                window.dispatchEvent(new Event('bilimusic-keyboard'));
                """
                view.evaluateJavaScript(script)
            })
        }
    }

    deinit {
        for token in notifications {
            NotificationCenter.default.removeObserver(token)
        }
    }

    func handle(_ args: ControlArgs) -> Bool {
        switch args.action {
        case "theme":
            let preference = args.theme ?? (args.value == 1 ? "light" : "dark")
            let normalized = ["light", "dark", "system"].contains(preference) ? preference : "dark"
            UserDefaults.standard.set(normalized, forKey: Self.themePreferenceKey)
            applyWindowTheme(preference: normalized)
        case "immersive": setImmersive(args.value == 1, keepSystemInsets: args.keepSystemInsets == true)
        case "videoFullscreen": setVideoFullscreen(args.value == 1)
        default: return false
        }
        return true
    }

    private static let themePreferenceKey = "bilimusic-theme-preference"
    /// Resolved against the window's current interface style, so native chrome
    /// follows the OS while the window is not pinned to light or dark.
    private static let themeBackground = UIColor { traits in
        traits.userInterfaceStyle == .dark
            ? UIColor(red: 7 / 255, green: 16 / 255, blue: 25 / 255, alpha: 1)
            : UIColor(red: 244 / 255, green: 246 / 255, blue: 250 / 255, alpha: 1)
    }

    /// New builds store the preference so `system` survives a cold launch;
    /// older builds only stored the resolved colour as a Bool.
    private func storedThemePreference() -> String {
        if let stored = UserDefaults.standard.string(forKey: Self.themePreferenceKey),
           ["light", "dark", "system"].contains(stored) {
            return stored
        }
        return UserDefaults.standard.bool(forKey: "bilimusic-light-window") ? "light" : "dark"
    }

    private func applyWindowTheme(preference: String) {
        let color = Self.themeBackground
        switch preference {
        case "light": webview?.window?.overrideUserInterfaceStyle = .light
        // Hand the window back so WKWebView's prefers-color-scheme reports the
        // OS scheme again; the dynamic colours then track appearance changes.
        case "system": webview?.window?.overrideUserInterfaceStyle = .unspecified
        default: webview?.window?.overrideUserInterfaceStyle = .dark
        }
        webview?.window?.backgroundColor = color
        webview?.isOpaque = false
        webview?.backgroundColor = color
        webview?.scrollView.backgroundColor = color
        if #available(iOS 15.0, *) {
            webview?.underPageBackgroundColor = color
        }
    }

    /// Lyrics and the phone player hide the status bar and home indicator
    /// without rotating. Tablets pass `keepSystemInsets` and keep the status
    /// bar visible.
    private func setImmersive(_ enabled: Bool, keepSystemInsets: Bool) {
        guard let controller = webview?.window?.rootViewController else { return }
        immersive = enabled
        immersiveKeepsStatusBar = keepSystemInsets
        applySystemBars(controller)
    }

    /// Video fullscreen owns the same two flags as immersive lyrics, so both
    /// compose from one capture: whichever starts first records the page's own
    /// values, and the last one to finish puts them back.
    private func applySystemBars(_ controller: UIViewController) {
        let overridden = fullscreenState != nil || immersive
        if overridden, chromeBase == nil {
            chromeBase = (controller.prefersStatusBarHidden, controller.prefersHomeIndicatorAutoHidden)
        }
        guard let base = chromeBase else { return }
        let hidden = fullscreenState != nil || (immersive && !immersiveKeepsStatusBar)
        // Tao provides these setters on its iOS root view controller.
        for (selector, key, value) in [
            ("setPrefersStatusBarHidden:", "prefersStatusBarHidden", NSNumber(value: hidden || base.statusHidden)),
            (
                "setPrefersHomeIndicatorAutoHidden:",
                "prefersHomeIndicatorAutoHidden",
                NSNumber(value: hidden || base.homeHidden)
            )
        ] where controller.responds(to: NSSelectorFromString(selector)) {
            controller.setValue(value, forKey: key)
        }
        if !overridden {
            chromeBase = nil
        }
        controller.setNeedsStatusBarAppearanceUpdate()
        if #available(iOS 11.0, *) {
            controller.setNeedsUpdateOfHomeIndicatorAutoHidden()
        }
    }

    private func setVideoFullscreen(_ enabled: Bool) {
        guard let window = webview?.window, let scene = window.windowScene,
              let controller = window.rootViewController else { return }
        if enabled, fullscreenState != nil {
            return
        }
        if !enabled, fullscreenState == nil {
            return
        }
        if enabled {
            fullscreenState = FullscreenState(
                orientation: scene.interfaceOrientation,
                mask: controller.supportedInterfaceOrientations
            )
        }
        guard let previous = fullscreenState else { return }
        let orientation = enabled ?
            (scene.interfaceOrientation.isLandscape ? scene.interfaceOrientation : .landscapeRight) : previous
            .orientation
        let supported = enabled ? UIInterfaceOrientationMask.landscape : previous.mask
        // Check the Tao controller's selector before updating its orientation mask.
        if controller.responds(to: NSSelectorFromString("setSupportedInterfaceOrientations:")) {
            controller.setValue(NSNumber(value: supported.rawValue), forKey: "supportedInterfaceOrientations")
        }
        if !enabled {
            fullscreenState = nil
        }
        applySystemBars(controller)
        if #available(iOS 16.0, *) {
            controller.setNeedsUpdateOfSupportedInterfaceOrientations()
            let target: UIInterfaceOrientationMask
            switch orientation {
            case .landscapeLeft: target = .landscapeLeft
            case .landscapeRight: target = .landscapeRight
            case .portraitUpsideDown: target = .portraitUpsideDown
            default: target = .portrait
            }
            // CSS provides landscape presentation while rotation is pending or
            // unavailable (including iOS 15 and orientation-locked scenes).
            scene.requestGeometryUpdate(.iOS(interfaceOrientations: target), errorHandler: { _ in })
        } else {
            UIViewController.attemptRotationToDeviceOrientation()
        }
    }
}
