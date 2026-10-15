// Ambiently's menu bar item: a link to the dashboard, and whether the proxy, the worker and the
// dashboard are up. `pnpm service start` builds it (deploy/ambiently, build_menu) and runs it as a
// launchd agent, passing that script's path: the menu shows the script's `status --json`, and
// Restart goes through the script too, so every check lives in one place.
import AppKit

struct Row: Decodable {
    let name: String
    let state: String
    let level: String
    let detail: String
}

struct Status: Decodable {
    let on: Bool
    let healthy: Bool
    let dashboard: String
    let logs: String
    let rows: [Row]
}

/// The rows the menu shows, in the script's order, with the names people know them by.
let titles = ["proxy": "Proxy", "worker": "Worker", "web": "Dashboard", "postgres": "Postgres", "redis": "Redis", "set aside": "Set aside", "hooks": "Claude Code hooks", "jira": "Jira", "monday": "monday.com", "github": "GitHub", "tools": "Jira and monday.com", "tunnel": "Webhook tunnel"]
/// The parts whose logs the Logs submenu opens.
let logged = ["web", "worker", "proxy", "tunnel"]

final class MenuBar: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let script: String
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private var status: Status?
    private var checked = false
    private var checking = false
    private var restarting = false
    /// The rows in trouble at the last check, so each is told once, and again only after it recovers.
    private var told = Set<String>()

    init(script: String) {
        self.script = script
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        menu.delegate = self
        menu.autoenablesItems = false
        item.menu = menu
        draw()
        check()
        // Often enough that the icon shows trouble without anyone opening the menu.
        let timer = Timer(timeInterval: 15, repeats: true) { [weak self] _ in self?.check() }
        RunLoop.main.add(timer, forMode: .common)
    }

    func menuWillOpen(_ menu: NSMenu) {
        check()
    }

    /// Asks the script for the status in the background, then redraws.
    private func check() {
        if checking { return }
        checking = true
        DispatchQueue.global(qos: .utility).async {
            let output = self.run(["status", "--json"])
            let decoded = output.flatMap { try? JSONDecoder().decode(Status.self, from: $0) }
            DispatchQueue.main.async {
                self.checking = false
                self.checked = true
                self.status = decoded
                self.draw()
                self.tell()
            }
        }
    }

    @discardableResult
    private func run(_ arguments: [String]) -> Data? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: script)
        process.arguments = arguments
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
        } catch {
            return nil
        }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return data
    }

    private func draw() {
        let on = status?.on ?? false
        let trouble = on && !(status?.healthy ?? false)
        // A board's three columns, or a warning while something is down.
        let symbol = trouble ? "exclamationmark.triangle" : "rectangle.split.3x1"
        if #available(macOS 11.0, *), let image = NSImage(systemSymbolName: symbol, accessibilityDescription: "Ambiently") {
            image.isTemplate = true
            item.button?.image = image
        } else {
            item.button?.title = trouble ? "AW!" : "AW"
        }
        item.button?.appearsDisabled = !on
        item.button?.toolTip = !on ? "Ambiently is off" : trouble ? "Ambiently: something needs attention" : "Ambiently is running"

        menu.removeAllItems()
        add("Open Dashboard", action: #selector(openDashboard)).isEnabled = on
        menu.addItem(.separator())
        if let status = status {
            if !status.on {
                note("Off. Run pnpm service start to turn it on.")
            }
            for row in status.rows {
                guard let title = titles[row.name] else { continue }
                // Trouble says what it is; a part that is fine just says so.
                var text = "\(title): \(row.state)"
                if row.level != "green" && !row.detail.isEmpty {
                    text += ", \(row.detail)"
                }
                let line = note(text.count > 90 ? String(text.prefix(89)) + "…" : text)
                line.image = dot(row.level)
                line.toolTip = row.detail
            }
        } else {
            note(checked ? "Can't read the status. Run pnpm service status." : "Checking…")
        }
        menu.addItem(.separator())
        add(restarting ? "Restarting…" : "Restart Services", action: #selector(restartServices)).isEnabled = on && !restarting
        let logs = NSMenuItem(title: "Logs", action: nil, keyEquivalent: "")
        logs.submenu = NSMenu()
        for part in logged {
            let entry = NSMenuItem(title: titles[part] ?? part, action: #selector(openLog(_:)), keyEquivalent: "")
            entry.target = self
            entry.representedObject = part
            entry.isEnabled = status != nil
            logs.submenu?.addItem(entry)
        }
        menu.addItem(logs)
        menu.addItem(.separator())
        add("Quit Menu Bar Item", action: #selector(quit))
    }

    /// A notification for each row newly in trouble. The triangle alone is easy to miss, and on
    /// Oct 12, 2026 a day of work never reached the dashboard while nothing looked wrong.
    private func tell() {
        guard let status = status, status.on, !restarting else { return }
        let red = status.rows.filter { $0.level == "red" }
        let new = red.filter { !told.contains($0.name) }
        told = Set(red.map { $0.name })
        guard !new.isEmpty else { return }
        let text = new.map { "\(titles[$0.name] ?? $0.name): \($0.state), \($0.detail)" }.joined(separator: "\n")
        // The text goes in as an argument, so nothing in it can break the script.
        let notify = Process()
        notify.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        notify.arguments = ["-e", "on run argv", "-e", "display notification (item 1 of argv) with title \"Ambiently needs attention\"", "-e", "end run", text]
        try? notify.run()
    }

    @discardableResult
    private func add(_ title: String, action: Selector) -> NSMenuItem {
        let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
        entry.target = self
        menu.addItem(entry)
        return entry
    }

    @discardableResult
    private func note(_ title: String) -> NSMenuItem {
        let entry = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        entry.isEnabled = false
        menu.addItem(entry)
        return entry
    }

    private func dot(_ level: String) -> NSImage {
        let color: NSColor = level == "green" ? .systemGreen : level == "yellow" ? .systemOrange : .systemRed
        return NSImage(size: NSSize(width: 10, height: 10), flipped: false) { rect in
            color.setFill()
            NSBezierPath(ovalIn: rect.insetBy(dx: 1, dy: 1)).fill()
            return true
        }
    }

    @objc private func openDashboard() {
        if let url = URL(string: status?.dashboard ?? "http://localhost:4100") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func restartServices() {
        restarting = true
        draw()
        DispatchQueue.global(qos: .utility).async {
            self.run(["restart"])
            DispatchQueue.main.async {
                self.restarting = false
                self.check()
            }
        }
    }

    @objc private func openLog(_ sender: NSMenuItem) {
        guard let part = sender.representedObject as? String, let logs = status?.logs else { return }
        let open = Process()
        open.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        open.arguments = ["-a", "Console", "\(logs)/\(part).log"]
        try? open.run()
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let menuBar = MenuBar(script: CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "")
app.delegate = menuBar
app.run()
