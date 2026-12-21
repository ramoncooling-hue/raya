import AppKit
import Foundation
import WebKit

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?

    init(target: WKScriptMessageHandler) {
        self.target = target
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

final class NotchIslandPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        becomesKeyOnlyIfNeeded = true
        level = .statusBar
        collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        isMovable = false
        isMovableByWindowBackground = false
        ignoresMouseEvents = false
    }
}

final class IslandPanelController: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    static let islandURLString = "http://127.0.0.1:8790/island?native=1"
    static let maxPanelWidth: CGFloat = 520
    static let maxPanelHeight: CGFloat = 640
    static let minPanelWidth: CGFloat = 160
    static let minPanelHeight: CGFloat = 24
    static var defaultSize: NSSize {
        let info = NotchGeometry.detect()
        return NSSize(width: 380, height: max(minPanelHeight, info.compactHeight))
    }

    var onWakeCore: (() -> Void)?
    var onOpenRayaMain: (() -> Void)?
    var onSwitchMode: ((String) -> Void)?
    var onQuit: (() -> Void)?

    private let panel: NotchIslandPanel
    private let webView: WKWebView
    private var currentSize: NSSize
    private var retryTimer: Timer?
    private var screenObserver: NSObjectProtocol?
    private var isShowingOfflineFallback = false
    private var isActive = false

    var isVisible: Bool {
        panel.isVisible
    }

    override init() {
        let initialSize = IslandPanelController.defaultSize
        self.currentSize = initialSize
        let initialFrame = NotchGeometry.panelFrame(for: initialSize)
        self.panel = NotchIslandPanel(contentRect: initialFrame)

        let config = WKWebViewConfiguration()
        let contentController = WKUserContentController()
        config.userContentController = contentController

        let wv = WKWebView(frame: NSRect(origin: .zero, size: initialFrame.size), configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.allowsMagnification = false
        // Triple transparent assurance on WKWebView
        wv.setValue(false, forKey: "drawsBackground")
        wv.wantsLayer = true
        wv.layer?.backgroundColor = NSColor.clear.cgColor
        wv.layer?.isOpaque = false
        self.webView = wv

        super.init()

        let proxy = WeakScriptMessageHandler(target: self)
        contentController.add(proxy, name: "rayaIsland")
        webView.navigationDelegate = self
        webView.uiDelegate = self

        let container = NSView(frame: NSRect(origin: .zero, size: initialFrame.size))
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor.clear.cgColor
        container.layer?.isOpaque = false
        container.addSubview(webView)
        panel.contentView = container
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false

        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.handleScreenChange()
        }
    }

    deinit {
        retryTimer?.invalidate()
        if let observer = screenObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "rayaIsland")
    }

    func show() {
        isActive = true
        repositionPanel()
        panel.orderFrontRegardless()
        if webView.url == nil || isShowingOfflineFallback {
            loadIslandPage()
        } else {
            injectGeometry()
        }
    }

    func hide() {
        isActive = false
        cancelRetry()
        panel.orderOut(nil)
    }

    func reload() {
        cancelRetry()
        loadIslandPage()
    }

    private func loadIslandPage() {
        guard let url = URL(string: IslandPanelController.islandURLString) else { return }
        isShowingOfflineFallback = false
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4.0)
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        webView.load(request)
    }

    private func repositionPanel() {
        let frame = NotchGeometry.panelFrame(for: currentSize)
        panel.setFrame(frame, display: true, animate: false)
    }

    private func handleScreenChange() {
        guard isActive else { return }
        repositionPanel()
        injectGeometry()
    }

    private func injectGeometry() {
        let info = NotchGeometry.detect()
        let js = String(
            format: "window.rayaIslandSetGeometry && window.rayaIslandSetGeometry({ hasNotch: %@, notchWidth: %.0f, notchHeight: %.0f, menuBarHeight: %.0f, compactHeight: %.0f });",
            info.hasNotch ? "true" : "false",
            info.notchWidth,
            info.notchHeight,
            info.menuBarHeight,
            info.compactHeight
        )
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func scheduleRetry() {
        cancelRetry()
        guard isActive else { return }
        retryTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: false) { [weak self] _ in
            guard let self = self, self.isActive else { return }
            self.loadIslandPage()
        }
    }

    private func cancelRetry() {
        retryTimer?.invalidate()
        retryTimer = nil
    }

    private func renderOfflineFallback() {
        guard !isShowingOfflineFallback else { return }
        isShowingOfflineFallback = true
        let info = NotchGeometry.detect()
        let h = max(IslandPanelController.minPanelHeight, info.compactHeight)
        currentSize = NSSize(width: 340, height: h)
        repositionPanel()

        let radius = info.hasNotch ? "0 0 12px 12px" : "13px"
        let html = """
        <!doctype html>
        <html lang="zh-CN">
        <head>
        <meta charset="utf-8" />
        <style>
          html, body {
            margin: 0; padding: 0; width: 100%; height: 100%;
            background: transparent !important; overflow: hidden;
            font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
            display: flex; align-items: flex-start; justify-content: center;
          }
          .pill {
            display: inline-flex; align-items: center; gap: 8px;
            height: \(Int(h))px; padding: 0 12px; border-radius: \(radius);
            background: #000000;
            border: none;
            color: rgba(241, 245, 249, 0.92);
            font-size: 11.5px; line-height: 1;
            box-sizing: border-box;
          }
          .dot {
            width: 6px; height: 6px; border-radius: 50%;
            background: #f5a524; flex-shrink: 0;
          }
          .wake {
            border: 0; border-radius: 10px;
            background: rgba(59, 130, 246, 0.24);
            color: #93c5fd; font-size: 11px; font-weight: 600;
            padding: 3px 8px; cursor: pointer;
          }
          .wake:hover { background: rgba(59, 130, 246, 0.38); }
        </style>
        </head>
        <body>
          <div class="pill">
            <span class="dot"></span>
            <span>Raya 8790 离线 · 重连中</span>
            <button class="wake" onclick="window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.rayaIsland && window.webkit.messageHandlers.rayaIsland.postMessage({ type: 'wakeCore' })">唤醒 Raya 8790</button>
          </div>
        </body>
        </html>
        """
        webView.loadHTMLString(html, baseURL: nil)
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if !isShowingOfflineFallback {
            cancelRetry()
            injectGeometry()
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleLoadFailure(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleLoadFailure(error)
    }

    private func handleLoadFailure(_ error: Error) {
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        renderOfflineFallback()
        scheduleRetry()
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        guard message.name == "rayaIsland",
              let payload = message.body as? [String: Any],
              let type = payload["type"] as? String else {
            return
        }

        switch type {
        case "resize":
            let rawWidth = (payload["width"] as? NSNumber)?.doubleValue ?? Double(currentSize.width)
            let rawHeight = (payload["height"] as? NSNumber)?.doubleValue ?? Double(currentSize.height)
            let clampedWidth = min(max(CGFloat(rawWidth), IslandPanelController.minPanelWidth), IslandPanelController.maxPanelWidth)
            let clampedHeight = min(max(CGFloat(rawHeight), IslandPanelController.minPanelHeight), IslandPanelController.maxPanelHeight)
            let nextSize = NSSize(width: round(clampedWidth), height: round(clampedHeight))
            if nextSize != currentSize {
                currentSize = nextSize
                repositionPanel()
            }

        case "wakeCore":
            onWakeCore?()
            scheduleRetry()

        case "openRayaMain":
            onOpenRayaMain?()

        case "switchMode":
            if let mode = payload["mode"] as? String {
                onSwitchMode?(mode)
            }

        case "quit":
            onQuit?()

        case "focusInput":
            panel.makeKey()

        default:
            break
        }
    }
}
