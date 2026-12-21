import AppKit
import Foundation

struct NotchInfo {
    let hasNotch: Bool
    let notchWidth: CGFloat
    let notchHeight: CGFloat
    let menuBarHeight: CGFloat
    let compactHeight: CGFloat
}

enum NotchGeometry {
    static let fallbackNotchWidth: CGFloat = 188
    static let fallbackNotchHeight: CGFloat = 32
    static let nonNotchCompactMinHeight: CGFloat = 24
    static let nonNotchCompactMaxHeight: CGFloat = 26

    static func targetScreen() -> NSScreen? {
        if #available(macOS 12.0, *) {
            if let notched = NSScreen.screens.first(where: { $0.safeAreaInsets.top > 0 }) {
                return notched
            }
        }
        return NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.screens.first
    }

    static func detect(on screen: NSScreen? = nil) -> NotchInfo {
        guard let target = screen ?? targetScreen() else {
            return NotchInfo(
                hasNotch: false,
                notchWidth: 0,
                notchHeight: 0,
                menuBarHeight: 25,
                compactHeight: 25
            )
        }

        let menuBarHeight = round(max(0, target.frame.maxY - target.visibleFrame.maxY))

        if #available(macOS 12.0, *) {
            let safeTop = target.safeAreaInsets.top
            if safeTop > 0 {
                let leftWidth = target.auxiliaryTopLeftArea?.width ?? 0
                let rightWidth = target.auxiliaryTopRightArea?.width ?? 0
                let computedWidth = target.frame.width - leftWidth - rightWidth
                let notchWidth: CGFloat
                if leftWidth > 0, rightWidth > 0, computedWidth >= 100, computedWidth <= 360 {
                    notchWidth = round(computedWidth)
                } else {
                    notchWidth = fallbackNotchWidth
                }
                let notchHeight = safeTop >= 20 ? round(safeTop) : fallbackNotchHeight
                let compactHeight = menuBarHeight > 0 ? min(notchHeight, menuBarHeight) : notchHeight
                return NotchInfo(
                    hasNotch: true,
                    notchWidth: notchWidth,
                    notchHeight: notchHeight,
                    menuBarHeight: menuBarHeight,
                    compactHeight: compactHeight
                )
            }
        }

        let nonNotchHeight: CGFloat
        if menuBarHeight > 0 {
            nonNotchHeight = min(nonNotchCompactMaxHeight, max(nonNotchCompactMinHeight, menuBarHeight))
        } else {
            nonNotchHeight = nonNotchCompactMaxHeight
        }
        return NotchInfo(
            hasNotch: false,
            notchWidth: 0,
            notchHeight: 0,
            menuBarHeight: menuBarHeight,
            compactHeight: nonNotchHeight
        )
    }

    static func panelFrame(for size: NSSize, on screen: NSScreen? = nil) -> NSRect {
        guard let target = screen ?? targetScreen() else {
            return NSRect(x: 0, y: 0, width: size.width, height: size.height)
        }
        let info = detect(on: target)
        let frame = target.frame
        let x = round(frame.midX - size.width / 2.0)
        // Stay flush inside menu bar / notch height — never overhang below the menu bar in compact mode
        let topOffset: CGFloat
        if info.hasNotch {
            topOffset = 0
        } else if size.height <= info.compactHeight, info.menuBarHeight > size.height {
            topOffset = floor((info.menuBarHeight - size.height) / 2.0)
        } else {
            topOffset = 0
        }
        let y = round(frame.maxY - size.height - topOffset)
        return NSRect(x: x, y: y, width: size.width, height: size.height)
    }
}
