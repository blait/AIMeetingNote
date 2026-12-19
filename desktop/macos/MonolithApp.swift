// MONOLITH for macOS: the web app in its own window, with what a browser would
// otherwise provide — microphone permission, the file picker, confirm dialogs,
// downloads, the Edit menu — and with care for a recording in progress.
//
// The site address is not in the source: build.sh writes it into Info.plist
// (MonolithSiteURL). Built with swiftc, no Xcode project; see build.sh.

import AppKit
import WebKit

/// Progress lines for the self test, on stderr (stdout is block-buffered in a pipe).
func trace(_ s: String) {
    guard ProcessInfo.processInfo.environment["MONOLITH_SELFTEST"] == "1" else { return }
    FileHandle.standardError.write(Data("[selftest] \(s)\n".utf8))
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private let site: URL
    private var recording = false
    private var recordingActivity: NSObjectProtocol?
    private var recordingTimer: Timer?
    private var downloadTargets: [ObjectIdentifier: URL] = [:]
    private let selfTest = ProcessInfo.processInfo.environment["MONOLITH_SELFTEST"] == "1"

    override init() {
        let raw = Bundle.main.object(forInfoDictionaryKey: "MonolithSiteURL") as? String ?? ""
        guard let url = URL(string: raw), url.scheme == "https" else {
            fatalError("MonolithSiteURL is missing from Info.plist; build with build.sh")
        }
        site = url
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        trace("launched; site \(site.host ?? "?")")
        buildMenu()

        let config = WKWebViewConfiguration()
        // The real store keeps the sign-in and local recordings between launches. The
        // self test gets a throwaway one: it signs in a test account, and doing that
        // in the real store left that account's session behind for the person using
        // the app on the same Mac.
        config.websiteDataStore = selfTest ? .nonPersistent() : .default()
        config.mediaTypesRequiringUserActionForPlayback = []
        config.applicationNameForUserAgent = "MONOLITH-Mac/\(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") ?? "1")"

        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.setValue(false, forKey: "drawsBackground") // no white flash before the dark page paints

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1360, height: 860),
            styleMask: [.titled, .closable, .miniaturizable, .resizable],
            backing: .buffered, defer: false)
        window.title = "MONOLITH"
        window.minSize = NSSize(width: 380, height: 520)
        window.backgroundColor = NSColor(red: 0.051, green: 0.059, blue: 0.075, alpha: 1)
        window.contentView = webView
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.center()
        window.setFrameAutosaveName("MonolithMain")
        window.makeKeyAndOrderFront(nil)

        webView.load(URLRequest(url: site))

        // The page says it is recording by showing `.rec-live`; while it is, App Nap
        // must not throttle the page and closing the window must not stop it.
        recordingTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.pollRecording() }
        }
        if selfTest { runSelfTest() }
    }

    // MARK: - recording in progress

    private func pollRecording() {
        webView.evaluateJavaScript("document.querySelector('.rec-live') !== null") { [weak self] result, _ in
            Task { @MainActor in self?.setRecording((result as? Bool) ?? false) }
        }
    }

    private func setRecording(_ on: Bool) {
        guard on != recording else { return }
        recording = on
        if on {
            recordingActivity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiatedAllowingIdleSystemSleep], reason: "MONOLITH is recording a meeting")
        } else if let a = recordingActivity {
            ProcessInfo.processInfo.endActivity(a)
            recordingActivity = nil
        }
    }

    /// Closing the window hides it, so a recording keeps going; the Dock icon brings it back.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard recording, !selfTest else { return .terminateNow }
        let alert = NSAlert()
        alert.messageText = "녹음 중입니다"
        alert.informativeText = "지금 종료하면 업로드하지 않은 녹음은 이 Mac에 남고, 녹음은 멈춥니다. 다음에 열면 업로드 전 녹음 목록에서 이어서 올릴 수 있습니다."
        alert.addButton(withTitle: "계속 녹음")
        alert.addButton(withTitle: "종료")
        return alert.runModal() == .alertSecondButtonReturn ? .terminateNow : .terminateCancel
    }

    // MARK: - where links go

    private func belongsInApp(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased() else { return url.scheme == "about" || url.scheme == "blob" || url.scheme == "data" }
        // The site, and the Cognito sign-in pages it sends people to and back from.
        return host == site.host?.lowercased() || host.hasSuffix(".amazoncognito.com")
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload { decisionHandler(.download); return }
        guard let url = action.request.url else { decisionHandler(.allow); return }
        if action.targetFrame?.isMainFrame != false, !belongsInApp(url), url.scheme == "https" || url.scheme == "http" || url.scheme == "mailto" {
            NSWorkspace.shared.open(url) // anything else opens in the default browser
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping @MainActor (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    /// target=_blank and window.open: the site's own pages stay here, the rest go to the browser.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if belongsInApp(url) { webView.load(action.request) } else { NSWorkspace.shared.open(url) }
        }
        return nil
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { trace("navigation failed: \(error)") }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { trace("load failed: \(error)") }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        trace("loaded \(webView.url?.absoluteString.prefix(60) ?? "")")
        if let title = webView.title, !title.isEmpty { window.title = title }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        webView.reload() // the page's own recovery restores any local recording
    }

    // MARK: - microphone, file picker, dialogs

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void) {
        // macOS still asks the user once for the microphone (NSMicrophoneUsageDescription).
        decisionHandler(origin.host == site.host && type == .microphone ? .grant : .deny)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.beginSheetModal(for: window) { response in
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "확인")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "확인")
        alert.addButton(withTitle: "취소")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping @MainActor (String?) -> Void) {
        let alert = NSAlert()
        alert.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 280, height: 24))
        field.stringValue = defaultText ?? ""
        alert.accessoryView = field
        alert.addButton(withTitle: "확인")
        alert.addButton(withTitle: "취소")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil) }
    }

    // MARK: - downloads (e.g. a local recording)

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping @MainActor (URL?) -> Void) {
        let folder = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask)[0]
        let base = (suggestedFilename as NSString).deletingPathExtension
        let ext = (suggestedFilename as NSString).pathExtension
        var target = folder.appendingPathComponent(suggestedFilename)
        var n = 1
        while FileManager.default.fileExists(atPath: target.path) {
            target = folder.appendingPathComponent(ext.isEmpty ? "\(base) (\(n))" : "\(base) (\(n)).\(ext)")
            n += 1
        }
        downloadTargets[ObjectIdentifier(download)] = target
        completionHandler(target)
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let target = downloadTargets.removeValue(forKey: ObjectIdentifier(download)) {
            NSWorkspace.shared.activateFileViewerSelecting([target])
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloadTargets.removeValue(forKey: ObjectIdentifier(download))
        let alert = NSAlert(error: error)
        alert.beginSheetModal(for: window)
    }

    // MARK: - menu

    private func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "MONOLITH 정보", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "MONOLITH 가리기", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "MONOLITH 종료", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        // Without these the page never sees ⌘C, ⌘V, ⌘Z or ⌘A.
        let editItem = NSMenuItem()
        let edit = NSMenu(title: "편집")
        edit.addItem(withTitle: "실행 취소", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "실행 복귀", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "오려두기", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "복사하기", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "붙여넣기", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "전체 선택", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)

        let viewItem = NSMenuItem()
        let view = NSMenu(title: "보기")
        view.addItem(withTitle: "새로고침", action: #selector(reload), keyEquivalent: "r").target = self
        view.addItem(.separator())
        view.addItem(withTitle: "확대", action: #selector(zoomIn), keyEquivalent: "+").target = self
        view.addItem(withTitle: "축소", action: #selector(zoomOut), keyEquivalent: "-").target = self
        view.addItem(withTitle: "실제 크기", action: #selector(zoomReset), keyEquivalent: "0").target = self
        view.addItem(.separator())
        view.addItem(withTitle: "브라우저에서 열기", action: #selector(openInBrowser), keyEquivalent: "").target = self
        viewItem.submenu = view
        main.addItem(viewItem)

        let windowItem = NSMenuItem()
        let win = NSMenu(title: "윈도우")
        win.addItem(withTitle: "최소화", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        win.addItem(withTitle: "닫기", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = win
        main.addItem(windowItem)
        NSApp.windowsMenu = win

        NSApp.mainMenu = main
    }

    @objc private func reload() { webView.reload() }
    @objc private func zoomIn() { webView.pageZoom = min(webView.pageZoom + 0.1, 2) }
    @objc private func zoomOut() { webView.pageZoom = max(webView.pageZoom - 0.1, 0.6) }
    @objc private func zoomReset() { webView.pageZoom = 1 }
    @objc private func openInBrowser() { NSWorkspace.shared.open(webView.url ?? site) }

    // MARK: - self test (build.sh --test): load the site, report what the page can do, quit
    // Callbacks and timers rather than async/await: in a test run the async
    // evaluateJavaScript overload never resumed.

    private var report: [String: Any] = [:]

    /// Calls `done(true)` as soon as `check` is true in the page, or `done(false)` after `seconds`.
    private func poll(_ check: String, seconds: Double, done: @escaping @MainActor (Bool) -> Void) {
        let end = Date().addingTimeInterval(seconds)
        func attempt() {
            webView.evaluateJavaScript(check) { result, _ in
                if (result as? Bool) == true { done(true); return }
                if Date() > end { done(false); return }
                Timer.scheduledTimer(withTimeInterval: 0.4, repeats: false) { _ in MainActor.assumeIsolated { attempt() } }
            }
        }
        attempt()
    }

    private func runSelfTest() {
        trace("self test started")
        poll("document.querySelector('.landing h1')?.textContent === 'MONOLITH'", seconds: 20) { [self] landing in
            report["landing"] = landing
            trace("landing: \(landing)")
            webView.evaluateJavaScript("typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported('audio/mp4') && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)") { [self] r, _ in
                report["recorder"] = (r as? Bool) ?? false
                signInIfAsked()
            }
        }
    }

    /// Signs in through the app's own sign-in form, as a person would, when the test
    /// is given an account (MONOLITH_EMAIL, and MONOLITH_PASSWORD_FILE holding its
    /// password): proves sign-in works inside this web view, not only in a browser.
    private func signInIfAsked() {
        let env = ProcessInfo.processInfo.environment
        guard let email = env["MONOLITH_EMAIL"], let file = env["MONOLITH_PASSWORD_FILE"],
              let password = try? String(contentsOfFile: file, encoding: .utf8) else { finishSelfTest(); return }
        let inject = """
        (() => {
          const set = (el, v) => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
            el.dispatchEvent(new Event('input', { bubbles: true }));
          };
          set(document.querySelector('.signin-card input[name=username]'), \(email.debugDescription));
          set(document.querySelector('.signin-card input[name=password]'), \(password.trimmingCharacters(in: .whitespacesAndNewlines).debugDescription));
          setTimeout(() => document.querySelector('.signin-card button[type=submit]').click(), 100);
          return true;
        })()
        """
        webView.evaluateJavaScript(inject) { [self] _, _ in
            poll("!!document.querySelector('.topbar') && !document.querySelector('.signin-card')", seconds: 25) { [self] ok in
                report["signedIn"] = ok
                webView.evaluateJavaScript("document.querySelectorAll('.mlist-item').length") { [self] n, _ in
                    report["meetings"] = n ?? 0
                    finishSelfTest()
                }
            }
        }
    }

    private func finishSelfTest() {
        if let data = try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]), let line = String(data: data, encoding: .utf8) {
            print("SELFTEST \(line)")
        }
        fflush(stdout)
        NSApp.terminate(nil)
    }
}

// Top-level code runs on the main thread; say so, so the main-actor delegate can be made here.
MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = AppDelegate() // app.delegate is weak; this local lives as long as run() does
    app.delegate = delegate
    app.setActivationPolicy(.regular)
    app.run()
}
