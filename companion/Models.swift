import Cocoa
import Foundation

enum CompanionMode: String {
    case topIsland = "top_island"
    case dockResting = "dock_resting"
    case edgePeeking = "edge_peeking"

    var size: NSSize {
        switch self {
        case .topIsland:
            return IslandPanelController.defaultSize
        case .dockResting:
            // Source PNG: 946x533 -> width 215px, height 121px (pixel-aligned)
            return NSSize(width: 215, height: 121)
        case .edgePeeking:
            // Source PNG: 385x816 -> width 122px, height 259px (pixel-aligned)
            return NSSize(width: 122, height: 259)
        }
    }

    var restingAssetName: String {
        switch self {
        case .topIsland: return "raya_dock_resting"
        case .dockResting: return "raya_dock_resting"
        case .edgePeeking: return "raya_edge_peeking"
        }
    }

    var blinkAssetName: String {
        switch self {
        case .topIsland: return "raya_dock_blink"
        case .dockResting: return "raya_dock_blink"
        case .edgePeeking: return "raya_edge_blink"
        }
    }
}

struct PendingApproval: Equatable {
    let id: String
    let kind: String
    let title: String
    let agent: String
    let workspaceName: String
}

enum NudgeContent: Equatable {
    case none
    case offline
    case approval(PendingApproval, totalCount: Int)
    case completed(title: String, source: String)
}

final class CompanionPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        isMovable = false
        hidesOnDeactivate = false
        ignoresMouseEvents = false
    }
}

final class SpriteView: NSView {
    private let imageView = NSImageView()
    private var currentBitmap: NSBitmapImageRep?
    private var dragStartScreen: NSPoint?
    private var dragStartOrigin: NSPoint?
    private var didDrag = false

    var onDragged: ((NSPoint) -> Void)?
    var onDragEnded: ((NSPoint) -> Void)?
    var onLeftClick: ((NSEvent) -> Void)?
    var onRightClick: ((NSEvent) -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.backgroundColor = NSColor.clear.cgColor

        imageView.frame = bounds
        imageView.autoresizingMask = [.width, .height]
        imageView.imageScaling = .scaleAxesIndependently
        imageView.imageAlignment = .alignCenter
        imageView.animates = false
        addSubview(imageView)
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) not implemented")
    }

    func setImage(_ image: NSImage?, bitmap: NSBitmapImageRep?) {
        imageView.image = image
        if let bitmap = bitmap {
            currentBitmap = bitmap
        }
    }

    override func hitTest(_ point: NSPoint) -> NSView? {
        guard bounds.contains(point) else { return nil }
        guard let bmp = currentBitmap, bounds.width > 0, bounds.height > 0 else {
            return self
        }
        let px = Int((point.x / bounds.width) * CGFloat(bmp.pixelsWide))
        let py = Int(((bounds.height - point.y) / bounds.height) * CGFloat(bmp.pixelsHigh))
        let clampedX = max(0, min(bmp.pixelsWide - 1, px))
        let clampedY = max(0, min(bmp.pixelsHigh - 1, py))
        if let color = bmp.colorAt(x: clampedX, y: clampedY), color.alphaComponent < 0.08 {
            return nil
        }
        return self
    }

    override func mouseDown(with event: NSEvent) {
        guard let win = window else { return }
        dragStartScreen = NSEvent.mouseLocation
        dragStartOrigin = win.frame.origin
        didDrag = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let startScreen = dragStartScreen, let startOrigin = dragStartOrigin else { return }
        let cur = NSEvent.mouseLocation
        let dx = cur.x - startScreen.x
        let dy = cur.y - startScreen.y
        if !didDrag && hypot(dx, dy) >= 4.0 {
            didDrag = true
        }
        if didDrag {
            onDragged?(NSPoint(x: startOrigin.x + dx, y: startOrigin.y + dy))
        }
    }

    override func mouseUp(with event: NSEvent) {
        defer {
            dragStartScreen = nil
            dragStartOrigin = nil
        }
        if didDrag {
            if let origin = window?.frame.origin {
                onDragEnded?(origin)
            }
        } else {
            onLeftClick?(event)
        }
    }

    override func rightMouseDown(with event: NSEvent) {
        onRightClick?(event)
    }
}
