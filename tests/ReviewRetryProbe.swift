import AppKit
import WebKit
import Darwin

final class DesktopArchiveProbe: NSObject, NSApplicationDelegate, WKNavigationDelegate {
    let url: URL, checkOnly: Bool
    var web: WKWebView!, window: NSWindow!, phase = 0, ticks = 0
    var running = false
    init(url: URL, checkOnly: Bool) { self.url = url; self.checkOnly = checkOnly }
    func applicationDidFinishLaunching(_ note: Notification) {
        let config = WKWebViewConfiguration()
        // A fresh, ephemeral Mac WebKit data store: does not share login or touch the real App.
        config.websiteDataStore = .nonPersistent()
        let frame = NSRect(x: 0, y: 0, width: 1480, height: 920)
        window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
        web = WKWebView(frame: frame, configuration: config)
        web.navigationDelegate = self
        window.contentView = web
        web.load(URLRequest(url: url))
        Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in self?.poll() }
    }
    func fail(_ message: String) -> Never { fputs("WKWebView FAIL: \(message)\n", stderr); exit(1) }
    func poll() {
        ticks += 1
        if ticks > 100 { fail("timeout, phase=\(phase), last URL=\(web.url?.path ?? "none")") }
        if running || (web.url?.path != "/") { return }
        running = true
        let project = ".nav-project[data-project=\"02\"]"
        let original = "[data-receipt-id=\"run-3\"]"
        let script: String
        switch phase {
        case 0: script = "(()=>{const b=document.querySelector('\(project)');if(!b)return false;b.click();return true})();"
        case 1: script = "(()=>{const a=document.querySelector('\(original)');const b=a?.querySelector('button[data-action=followup]');if(!b)return false;b.click();return true})();"
        case 2: script = "(()=>{const d=document.querySelector('#followupBackdrop');const p=document.querySelector('#followupPrompt');const b=document.querySelector('#followupSubmitBtn');if(!d?.classList.contains('open')||p?.contentEditable!=='false'||!p?.textContent.includes('不重派开发')||b?.disabled)return false;b.click();return true})();"
        default: script = "(()=>{const a=document.querySelector('\(original)');if(!a)return false;return a.textContent.includes('此前验收 · 状态仍未核实')&&a.textContent.includes('本轮交付测试通过');})();"
        }
        web.evaluateJavaScript(script) { [weak self] value,_ in
            guard let self else { return }
            self.running = false
            if value as? Bool != true { return }
            if self.phase == 3 {
                print("real WKWebView: explicit new DSH assignment through original ticket 续发; previous remains unknown; genuine new synthetic verdict displayed")
                exit(0)
            }
            self.phase += 1
        }
    }
}
guard CommandLine.arguments.count == 3, let url = URL(string: CommandLine.arguments[1]),
      url.scheme == "http", url.host == "127.0.0.1", url.path == "/", let port = url.port, port >= 10000,
      port != 8790, ["click","read"].contains(CommandLine.arguments[2]) else { exit(2) }
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
let delegate = DesktopArchiveProbe(url: url, checkOnly:CommandLine.arguments[2]=="read")
app.delegate = delegate
app.run()
