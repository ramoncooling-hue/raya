import Cocoa
import Foundation

final class CompanionController: NSObject, NSApplicationDelegate {
    private let defaults = UserDefaults.standard
    private enum PrefKey {
        static let mode = "raya.companion.mode"
        static let dockX = "raya.companion.dockX"
        static let edgeY = "raya.companion.edgeY"
    }

    private var mode: CompanionMode = .topIsland
    private var islandController: IslandPanelController!

    private var spritePanel: CompanionPanel!
    private var spriteView: SpriteView!
    private var nudgePanel: CompanionPanel!
    private var nudgeView: NudgeCardView!

    private var images: [String: NSImage] = [:]
    private var bitmaps: [String: NSBitmapImageRep] = [:]

    private var blinkTimer: Timer?
    private var pollTimer: Timer?
    private let sseClient = RayaSSEClient()
    private var isMonitoringSprite = false

    private var isOnline = false
    private var pendingApprovals: [PendingApproval] = []
    private var snoozedUntil: [String: Date] = [:]
    private var latestCompletion: (title: String, source: String)?
    private var completionDismissed = false
    private var offlineSnoozedUntil: Date?
    private var currentNudge: NudgeContent = .none

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        loadPreferences()
        loadAssets()
        setupIslandController()
        setupPanels()
        applyMode(mode, restoreSavedPosition: true)

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleScreenChange),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopSpriteMonitoring()
        islandController?.hide()
    }

    // MARK: - Preferences & Assets

    private func loadPreferences() {
        if let raw = defaults.string(forKey: PrefKey.mode),
           let saved = CompanionMode(rawValue: raw) {
            mode = saved
        } else {
            mode = .topIsland
        }
    }

    private func savePosition() {
        defaults.set(mode.rawValue, forKey: PrefKey.mode)
        switch mode {
        case .topIsland:
            break
        case .dockResting:
            defaults.set(Double(spritePanel.frame.origin.x), forKey: PrefKey.dockX)
        case .edgePeeking:
            defaults.set(Double(spritePanel.frame.origin.y), forKey: PrefKey.edgeY)
        }
    }

    private func resolveAssetsDir() -> URL {
        if let resURL = Bundle.main.resourceURL?.appendingPathComponent("assets"),
           FileManager.default.fileExists(atPath: resURL.path) {
            return resURL
        }
        let execDir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
        return execDir.appendingPathComponent("assets")
    }

    private func loadAssets() {
        let dir = resolveAssetsDir()
        let names = [
            "raya_dock_resting",
            "raya_dock_blink",
            "raya_edge_peeking",
            "raya_edge_blink"
        ]
        for name in names {
            let url = dir.appendingPathComponent("\(name).png")
            guard let img = NSImage(contentsOf: url) else { continue }
            images[name] = img
            if let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) {
                bitmaps[name] = NSBitmapImageRep(cgImage: cg)
            }
        }
    }

    // MARK: - Panels & Positioning

    private func setupIslandController() {
        islandController = IslandPanelController()
        islandController.onWakeCore = { [weak self] in
            self?.wakeRayaCore()
        }
        islandController.onOpenRayaMain = { [weak self] in
            self?.openRayaMainWindow()
        }
        islandController.onSwitchMode = { [weak self] rawMode in
            guard let self = self, let next = CompanionMode(rawValue: rawMode) else { return }
            self.applyMode(next, restoreSavedPosition: true)
        }
        islandController.onQuit = { [weak self] in
            self?.quitCompanion()
        }
    }

    private func setupPanels() {
        let initialSize = CompanionMode.dockResting.size
        spritePanel = CompanionPanel(contentRect: NSRect(origin: .zero, size: initialSize))
        spriteView = SpriteView(frame: NSRect(origin: .zero, size: initialSize))
        spriteView.autoresizingMask = [.width, .height]
        spriteView.onDragged = { [weak self] proposedOrigin in
            self?.handleDrag(to: proposedOrigin)
        }
        spriteView.onDragEnded = { [weak self] _ in
            self?.savePosition()
            self?.positionNudgePanel(animated: true)
        }
        spriteView.onLeftClick = { [weak self] event in
            self?.handleLeftClick(event: event)
        }
        spriteView.onRightClick = { [weak self] event in
            self?.showContextMenu(with: event)
        }
        spritePanel.contentView = spriteView

        nudgePanel = CompanionPanel(contentRect: NSRect(x: 0, y: 0, width: 288, height: 108))
        nudgePanel.alphaValue = 0.0
        nudgeView = NudgeCardView(frame: NSRect(x: 0, y: 0, width: 288, height: 108))
        nudgeView.autoresizingMask = [.width, .height]
        nudgeView.onApprove = { [weak self] in
            self?.approveCurrent()
        }
        nudgeView.onLater = { [weak self] in
            self?.snoozeCurrent()
        }
        nudgeView.onOpenRaya = { [weak self] in
            self?.openRayaMainWindow()
        }
        nudgeView.onWakeOffline = { [weak self] in
            self?.wakeRayaCore()
        }
        nudgePanel.contentView = nudgeView
    }

    private func currentVisibleFrame() -> NSRect {
        return (spritePanel.screen ?? NSScreen.main ?? NSScreen.screens.first)?.visibleFrame
            ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    }

    private func applyMode(_ newMode: CompanionMode, restoreSavedPosition: Bool) {
        mode = newMode
        defaults.set(mode.rawValue, forKey: PrefKey.mode)

        if mode == .topIsland {
            // Single-entry anti-duplicate: hide sprite + nudge and stop sprite SSE/poll/blink
            stopSpriteMonitoring()
            currentNudge = .none
            nudgePanel.alphaValue = 0.0
            nudgePanel.orderOut(nil)
            spritePanel.orderOut(nil)
            islandController.show()
            return
        }

        // Switching to sprite mode: hide top island first
        islandController.hide()

        let size = mode.size
        let vf = currentVisibleFrame()
        let origin: NSPoint

        switch mode {
        case .topIsland:
            return
        case .dockResting:
            let defaultX = vf.maxX - size.width - 72
            let savedX = defaults.object(forKey: PrefKey.dockX) != nil
                ? CGFloat(defaults.double(forKey: PrefKey.dockX))
                : defaultX
            let x = max(vf.minX, min(vf.maxX - size.width, restoreSavedPosition ? savedX : defaultX))
            origin = NSPoint(x: x, y: vf.minY)

        case .edgePeeking:
            let defaultY = vf.minY + 42
            let savedY = defaults.object(forKey: PrefKey.edgeY) != nil
                ? CGFloat(defaults.double(forKey: PrefKey.edgeY))
                : defaultY
            let y = max(vf.minY, min(vf.maxY - size.height, restoreSavedPosition ? savedY : defaultY))
            origin = NSPoint(x: vf.maxX - size.width, y: y)
        }

        spritePanel.setFrame(NSRect(origin: origin, size: size), display: true)
        spriteView.frame = NSRect(origin: .zero, size: size)
        spriteView.setImage(
            images[mode.restingAssetName],
            bitmap: bitmaps[mode.restingAssetName]
        )
        spritePanel.orderFrontRegardless()

        savePosition()
        positionNudgePanel(animated: false)
        startSpriteMonitoringIfNeeded()
    }

    private func handleDrag(to proposedOrigin: NSPoint) {
        let vf = currentVisibleFrame()
        let size = spritePanel.frame.size
        let snapped: NSPoint

        switch mode {
        case .topIsland:
            return
        case .dockResting:
            let x = max(vf.minX, min(vf.maxX - size.width, proposedOrigin.x))
            snapped = NSPoint(x: x, y: vf.minY)
        case .edgePeeking:
            let y = max(vf.minY, min(vf.maxY - size.height, proposedOrigin.y))
            snapped = NSPoint(x: vf.maxX - size.width, y: y)
        }

        spritePanel.setFrameOrigin(snapped)
        positionNudgePanel(animated: false)
    }

    @objc private func handleScreenChange() {
        guard mode != .topIsland else { return }
        applyMode(mode, restoreSavedPosition: true)
    }

    // MARK: - Interactions & Context Menu

    private func handleLeftClick(event: NSEvent) {
        if !isOnline {
            offlineSnoozedUntil = nil
            wakeRayaCore()
            refreshNudge()
            return
        }
        if !pendingApprovals.isEmpty && currentNudge == .none {
            snoozedUntil.removeAll()
            refreshNudge()
            return
        }
        showContextMenu(with: event)
    }

    private func showContextMenu(with event: NSEvent) {
        let menu = NSMenu()

        let topItem = NSMenuItem(title: "顶部灵动岛（推荐）", action: #selector(switchToTopIsland), keyEquivalent: "")
        topItem.target = self
        topItem.state = (mode == .topIsland) ? .on : .off
        menu.addItem(topItem)

        let dockItem = NSMenuItem(title: "趴底栏（215px）", action: #selector(switchToDock), keyEquivalent: "")
        dockItem.target = self
        dockItem.state = (mode == .dockResting) ? .on : .off
        menu.addItem(dockItem)

        let edgeItem = NSMenuItem(title: "右下角探身（122px）", action: #selector(switchToEdge), keyEquivalent: "")
        edgeItem.target = self
        edgeItem.state = (mode == .edgePeeking) ? .on : .off
        menu.addItem(edgeItem)

        menu.addItem(.separator())

        let openItem = NSMenuItem(title: "打开 Raya 主窗口", action: #selector(openRayaMainWindow), keyEquivalent: "")
        openItem.target = self
        menu.addItem(openItem)

        let syncItem = NSMenuItem(title: "刷新状态", action: #selector(manualRefresh), keyEquivalent: "")
        syncItem.target = self
        menu.addItem(syncItem)

        menu.addItem(.separator())

        let quitItem = NSMenuItem(title: "退出", action: #selector(quitCompanion), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        NSMenu.popUpContextMenu(menu, with: event, for: spriteView)
    }

    @objc private func switchToTopIsland() {
        applyMode(.topIsland, restoreSavedPosition: true)
    }

    @objc private func switchToDock() {
        applyMode(.dockResting, restoreSavedPosition: true)
    }

    @objc private func switchToEdge() {
        applyMode(.edgePeeking, restoreSavedPosition: true)
    }

    @objc private func manualRefresh() {
        if mode == .topIsland {
            islandController.reload()
            return
        }
        snoozedUntil.removeAll()
        offlineSnoozedUntil = nil
        fetchOverviewNow()
    }

    @objc private func quitCompanion() {
        NSApp.terminate(nil)
    }

    @objc private func openRayaMainWindow() {
        let distDir = Bundle.main.bundleURL.deletingLastPathComponent()
        let mainApp = distDir.appendingPathComponent("Raya.app")
        if FileManager.default.fileExists(atPath: mainApp.path) {
            NSWorkspace.shared.openApplication(at: mainApp, configuration: NSWorkspace.OpenConfiguration()) { _, err in
                if err != nil, let url = URL(string: "http://127.0.0.1:8790/") {
                    NSWorkspace.shared.open(url)
                }
            }
            return
        }
        if let url = URL(string: "http://127.0.0.1:8790/") {
            NSWorkspace.shared.open(url)
        }
    }

    // MARK: - Natural Blink (3.5s ~ 6.0s random interval, 45ms blink)

    private func scheduleNextBlink() {
        blinkTimer?.invalidate()
        guard mode != .topIsland else { return }
        let delay = Double.random(in: 3.5...6.0)
        blinkTimer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
            self?.triggerBlink()
        }
    }

    private func triggerBlink() {
        guard mode != .topIsland else { return }
        let blinkName = mode.blinkAssetName
        let restName = mode.restingAssetName
        spriteView.setImage(images[blinkName] ?? images[restName], bitmap: nil)

        DispatchQueue.main.asyncAfter(deadline: .now() + 0.045) { [weak self] in
            guard let self = self, self.mode != .topIsland else { return }
            self.spriteView.setImage(self.images[self.mode.restingAssetName], bitmap: nil)
            self.scheduleNextBlink()
        }
    }

    // MARK: - Raya 127.0.0.1:8790 Live Sync (Sprite Modes Only)

    private func startSpriteMonitoringIfNeeded() {
        scheduleNextBlink()
        guard !isMonitoringSprite else {
            fetchOverviewNow()
            return
        }
        isMonitoringSprite = true
        fetchOverviewNow()
        pollTimer?.invalidate()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 12.0, repeats: true) { [weak self] _ in
            self?.fetchOverviewNow()
        }

        sseClient.onConnectionState = { [weak self] connected in
            guard let self = self, self.mode != .topIsland else { return }
            if connected {
                self.isOnline = true
                self.offlineSnoozedUntil = nil
                self.fetchOverviewNow()
            } else {
                self.fetchOverviewNow()
            }
        }
        sseClient.onEvent = { [weak self] eventName, payload in
            guard let self = self, self.mode != .topIsland else { return }
            self.handleSSE(eventName: eventName, payload: payload)
        }
        sseClient.start()
    }

    private func stopSpriteMonitoring() {
        blinkTimer?.invalidate()
        blinkTimer = nil
        pollTimer?.invalidate()
        pollTimer = nil
        sseClient.stop()
        isMonitoringSprite = false
    }

    private func fetchOverviewNow() {
        guard mode != .topIsland else { return }
        RayaAPI.fetchOverview { [weak self] online, approvals in
            guard let self = self, self.mode != .topIsland else { return }
            self.isOnline = online
            self.pendingApprovals = approvals
            if online {
                self.offlineSnoozedUntil = nil
            }
            self.refreshNudge()
        }
    }

    private func handleSSE(eventName: String, payload: String) {
        switch eventName {
        case "approval.created", "session.approvalRequested", "home.yellowAlert", "session.stateChanged", "orch.wake":
            fetchOverviewNow()
        case "session.turnCompleted", "conversation.turnCompleted":
            var title = "有新任务刚刚完工"
            var source = "Raya"
            if let data = payload.data(using: .utf8),
               let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                if let files = obj["touchedFiles"] as? [String], !files.isEmpty {
                    title = "已完工 · 变更 \(files.count) 个文件（\(files.prefix(2).joined(separator: "、"))）"
                } else if let sid = obj["sessionId"] as? String {
                    source = sid
                }
            }
            latestCompletion = (title: title, source: source)
            completionDismissed = false
            fetchOverviewNow()
        default:
            break
        }
    }

    private func approveCurrent() {
        guard case .approval(let ap, _) = currentNudge else { return }
        RayaAPI.approve(ap) { [weak self] in
            self?.pendingApprovals.removeAll { $0.id == ap.id }
            self?.refreshNudge()
            self?.fetchOverviewNow()
        }
    }

    private func snoozeCurrent() {
        switch currentNudge {
        case .approval(let ap, _):
            snoozedUntil[ap.id] = Date().addingTimeInterval(600)
        case .completed:
            completionDismissed = true
            latestCompletion = nil
        case .offline:
            offlineSnoozedUntil = Date().addingTimeInterval(300)
        case .none:
            break
        }
        refreshNudge()
    }

    private func wakeRayaCore() {
        let distDir = Bundle.main.bundleURL.deletingLastPathComponent()
        let rayaRoot = distDir.deletingLastPathComponent()
        let daemonScript = rayaRoot.appendingPathComponent("scripts/raya-daemon.sh")

        if FileManager.default.fileExists(atPath: daemonScript.path) {
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/bin/bash")
            proc.arguments = [daemonScript.path, "start"]
            proc.standardOutput = Pipe()
            proc.standardError = Pipe()
            try? proc.run()
        } else {
            openRayaMainWindow()
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
            guard let self = self else { return }
            if self.mode == .topIsland {
                self.islandController.reload()
            } else {
                self.fetchOverviewNow()
            }
        }
    }

    // MARK: - Nudge Card Display

    private func resolveNudgeContent() -> NudgeContent {
        guard mode != .topIsland else { return .none }
        let now = Date()
        if !isOnline {
            if let until = offlineSnoozedUntil, until > now {
                return .none
            }
            return .offline
        }
        let activeApprovals = pendingApprovals.filter { ap in
            if let until = snoozedUntil[ap.id], until > now {
                return false
            }
            return true
        }
        if let first = activeApprovals.first {
            return .approval(first, totalCount: activeApprovals.count)
        }
        if let comp = latestCompletion, !completionDismissed {
            return .completed(title: comp.title, source: comp.source)
        }
        return .none
    }

    private func refreshNudge() {
        let next = resolveNudgeContent()
        guard next != currentNudge else {
            if next != .none {
                positionNudgePanel(animated: false)
            }
            return
        }
        currentNudge = next

        if next == .none {
            NSAnimationContext.runAnimationGroup({ ctx in
                ctx.duration = 0.18
                nudgePanel.animator().alphaValue = 0.0
            }, completionHandler: { [weak self] in
                if self?.currentNudge == NudgeContent.none {
                    self?.nudgePanel.orderOut(nil)
                }
            })
            return
        }

        nudgeView.configure(with: next)
        let cardSize = NSSize(width: 288, height: 108)
        nudgePanel.setContentSize(cardSize)
        nudgeView.frame = NSRect(origin: .zero, size: cardSize)
        positionNudgePanel(animated: false)
        nudgePanel.orderFrontRegardless()

        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.22
            nudgePanel.animator().alphaValue = 1.0
        }
    }

    private func positionNudgePanel(animated: Bool) {
        guard currentNudge != .none else { return }
        let vf = currentVisibleFrame()
        let sf = spritePanel.frame
        let nf = nudgePanel.frame
        let origin: NSPoint

        switch mode {
        case .topIsland:
            return
        case .dockResting:
            let x = max(vf.minX + 12, min(vf.maxX - nf.width - 12, sf.midX - nf.width / 2.0))
            let y = min(vf.maxY - nf.height - 12, sf.maxY + 8)
            origin = NSPoint(x: x, y: y)

        case .edgePeeking:
            let x = max(vf.minX + 12, sf.minX - nf.width - 10)
            let y = max(vf.minY + 12, min(vf.maxY - nf.height - 12, sf.midY - nf.height / 2.0))
            origin = NSPoint(x: x, y: y)
        }

        if animated {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                nudgePanel.animator().setFrameOrigin(origin)
            }
        } else {
            nudgePanel.setFrameOrigin(origin)
        }
    }
}

@main
struct RayaCompanionApp {
    static func main() {
        let app = NSApplication.shared
        let delegate = CompanionController()
        app.delegate = delegate
        app.run()
    }
}
