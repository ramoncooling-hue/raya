import Cocoa

final class NudgeCardView: NSVisualEffectView {
    private let badgeLabel = NSTextField(labelWithString: "")
    private let titleLabel = NSTextField(wrappingLabelWithString: "")
    private let buttonRow = NSStackView()

    var onApprove: (() -> Void)?
    var onLater: (() -> Void)?
    var onOpenRaya: (() -> Void)?
    var onWakeOffline: (() -> Void)?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        material = .hudWindow
        blendingMode = .behindWindow
        state = .active
        wantsLayer = true
        layer?.cornerRadius = 14
        layer?.masksToBounds = true
        layer?.borderWidth = 1
        layer?.borderColor = NSColor.labelColor.withAlphaComponent(0.14).cgColor

        badgeLabel.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        badgeLabel.textColor = NSColor.secondaryLabelColor
        badgeLabel.lineBreakMode = .byTruncatingTail
        badgeLabel.maximumNumberOfLines = 1

        titleLabel.font = NSFont.systemFont(ofSize: 13, weight: .medium)
        titleLabel.textColor = NSColor.labelColor
        titleLabel.maximumNumberOfLines = 2
        titleLabel.lineBreakMode = .byTruncatingTail

        buttonRow.orientation = .horizontal
        buttonRow.alignment = .centerY
        buttonRow.spacing = 6
        buttonRow.distribution = .fillProportionally

        let stack = NSStackView(views: [badgeLabel, titleLabel, buttonRow])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 7
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)

        NSLayoutConstraint.activate([
            stack.topAnchor.constraint(equalTo: topAnchor, constant: 12),
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 14),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -14),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -12),
            buttonRow.widthAnchor.constraint(equalTo: stack.widthAnchor)
        ])
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) not implemented")
    }

    private func clearButtons() {
        for v in buttonRow.arrangedSubviews {
            buttonRow.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
    }

    private func makePillButton(title: String, primary: Bool, action: Selector) -> NSButton {
        let btn = NSButton(title: title, target: self, action: action)
        btn.isBordered = false
        btn.wantsLayer = true
        btn.font = NSFont.systemFont(ofSize: 11.5, weight: primary ? .semibold : .medium)
        btn.contentTintColor = primary ? NSColor.white : NSColor.labelColor
        btn.layer?.cornerRadius = 7
        btn.layer?.backgroundColor = primary
            ? NSColor.controlAccentColor.cgColor
            : NSColor.labelColor.withAlphaComponent(0.09).cgColor
        btn.translatesAutoresizingMaskIntoConstraints = false
        btn.heightAnchor.constraint(equalToConstant: 26).isActive = true
        return btn
    }

    func configure(with content: NudgeContent) {
        clearButtons()
        switch content {
        case .none:
            badgeLabel.stringValue = ""
            titleLabel.stringValue = ""
        case .offline:
            badgeLabel.stringValue = "✦ Raya 离线"
            titleLabel.stringValue = "本地服务 127.0.0.1:8790 未运行，点击唤醒"
            buttonRow.addArrangedSubview(makePillButton(title: "唤醒 Raya", primary: true, action: #selector(handleWake)))
            buttonRow.addArrangedSubview(makePillButton(title: "稍后", primary: false, action: #selector(handleLater)))
        case .approval(let ap, let total):
            let extra = total > 1 ? " (+\(total - 1))" : ""
            badgeLabel.stringValue = "待你拍板 · \(ap.workspaceName) · \(ap.agent)\(extra)"
            titleLabel.stringValue = ap.title
            buttonRow.addArrangedSubview(makePillButton(title: "批准", primary: true, action: #selector(handleApprove)))
            buttonRow.addArrangedSubview(makePillButton(title: "稍后", primary: false, action: #selector(handleLater)))
            buttonRow.addArrangedSubview(makePillButton(title: "打开 Raya", primary: false, action: #selector(handleOpen)))
        case .completed(let title, let source):
            badgeLabel.stringValue = "任务已完工 · \(source)"
            titleLabel.stringValue = title
            buttonRow.addArrangedSubview(makePillButton(title: "打开 Raya 主窗", primary: true, action: #selector(handleOpen)))
            buttonRow.addArrangedSubview(makePillButton(title: "稍后", primary: false, action: #selector(handleLater)))
        }
    }

    @objc private func handleApprove() { onApprove?() }
    @objc private func handleLater() { onLater?() }
    @objc private func handleOpen() { onOpenRaya?() }
    @objc private func handleWake() { onWakeOffline?() }
}
