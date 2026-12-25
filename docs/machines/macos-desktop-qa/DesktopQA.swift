import AppKit
import ApplicationServices
import Foundation
import ScreenCaptureKit

private struct DriverError: Error, CustomStringConvertible {
    let description: String

    init(_ description: String) {
        self.description = description
    }
}

private struct Lease: Decodable {
    let run: String
    let expires: String
}

private func requireConsole() throws {
    let attrs = try FileManager.default.attributesOfItem(atPath: "/dev/console")
    let consoleAccount = Bundle.main.object(forInfoDictionaryKey: "RusubanQAConsoleAccount") as? String ?? "rusuban"
    guard
        getuid() != 0,
        NSUserName() == consoleAccount,
        (attrs[.ownerAccountID] as? NSNumber)?.uint32Value == getuid()
    else {
        throw DriverError("The configured QA account does not own the active graphical console.")
    }
}

private func requireLease(_ path: URL, run: String) throws {
    try requireConsole()
    let lease = try JSONDecoder().decode(Lease.self, from: Data(contentsOf: path))
    let format = ISO8601DateFormatter()
    format.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard lease.run == run, let expires = format.date(from: lease.expires), expires > Date() else {
        throw DriverError("This worker no longer holds the desktop QA lease.")
    }
}

private func integer(_ args: [String: Any], _ name: String) throws -> Int {
    guard let value = args[name] as? Int else { throw DriverError("Missing or invalid \(name).") }
    return value
}

private func point(_ args: [String: Any], x: String = "x", y: String = "y") throws -> CGPoint {
    let point = try CGPoint(x: integer(args, x), y: integer(args, y))
    guard CGDisplayBounds(CGMainDisplayID()).contains(point) else {
        throw DriverError("Coordinates must be within the dedicated display.")
    }
    return point
}

private func mouse(_ type: CGEventType, at point: CGPoint, button: CGMouseButton) throws -> CGEvent {
    guard let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
        throw DriverError("macOS did not create a pointer event.")
    }
    return event
}

private func key(_ code: CGKeyCode, flags: CGEventFlags = [], text: [UInt16] = []) throws {
    for down in [true, false] {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down) else {
            throw DriverError("macOS did not create a keyboard event.")
        }
        event.flags = flags
        if !text.isEmpty { event.keyboardSetUnicodeString(stringLength: text.count, unicodeString: text) }
        event.post(tap: .cghidEventTap)
    }
}

private func press(_ input: String) throws {
    let keys: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "o": 31, "u": 32, "i": 34,
        "p": 35, "return": 36, "enter": 36, "l": 37, "j": 38, "k": 40, "n": 45, "m": 46, "tab": 48,
        "space": 49, "backspace": 51, "delete": 51, "escape": 53, "esc": 53, "home": 115, "end": 119,
        "left": 123, "right": 124, "down": 125, "up": 126,
    ]
    let modifiers: [String: CGEventFlags] = [
        "cmd": .maskCommand, "command": .maskCommand, "super": .maskCommand, "meta": .maskCommand,
        "ctrl": .maskControl, "control": .maskControl, "alt": .maskAlternate, "option": .maskAlternate,
        "shift": .maskShift,
    ]
    let parts = input.lowercased().split(separator: "+").map(String.init)
    guard let last = parts.last, let code = keys[last] else { throw DriverError("Unsupported key.") }
    var flags: CGEventFlags = []
    for part in parts.dropLast() {
        guard let flag = modifiers[part] else { throw DriverError("Unsupported modifier.") }
        flags.insert(flag)
    }
    try key(code, flags: flags)
}

private func text(_ value: String) -> [String: Any] {
    ["type": "text", "text": value]
}

private func screenshot(_ args: [String: Any]) async throws -> [[String: Any]] {
    guard CGPreflightScreenCaptureAccess() else {
        throw DriverError("Allow Screen & System Audio Recording for Rusuban Desktop QA.")
    }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else {
        throw DriverError("No dedicated display is available to ScreenCaptureKit.")
    }
    let filter: SCContentFilter
    let bounds: CGRect
    if let id = args["window_id"] as? Int {
        guard let window = content.windows.first(where: { Int($0.windowID) == id }) else {
            throw DriverError("Window is no longer visible.")
        }
        filter = SCContentFilter(desktopIndependentWindow: window)
        bounds = window.frame
    } else {
        filter = SCContentFilter(display: display, excludingWindows: [])
        bounds = CGDisplayBounds(display.displayID)
    }
    let maximum = min(2048, max(320, args["max_width"] as? Int ?? 1280))
    let width = min(maximum, Int(bounds.width))
    guard width > 0 else { throw DriverError("ScreenCaptureKit returned an empty rectangle.") }
    let config = SCStreamConfiguration()
    config.width = width
    config.height = max(1, Int(bounds.height * CGFloat(width) / bounds.width))
    config.showsCursor = true
    let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
        throw DriverError("The screenshot could not be encoded.")
    }
    return [
        text("Screenshot \(config.width)×\(config.height) of \(Int(bounds.width))×\(Int(bounds.height)) at (\(Int(bounds.origin.x)), \(Int(bounds.origin.y))). Use desktop coordinates."),
        ["type": "image", "mimeType": "image/png", "data": png.base64EncodedString()],
    ]
}

private func invoke(_ name: String, _ args: [String: Any]) async throws -> [[String: Any]] {
    if name == "doctor" {
        return [text("Dedicated macOS console. Capture allowed: \(CGPreflightScreenCaptureAccess()). Input allowed: \(CGPreflightPostEventAccess()). Accessibility trusted: \(AXIsProcessTrusted()).")]
    }
    if name == "launch_openscreen" {
        let bundle = "/Applications/Openscreen.app"
        let check = Process()
        check.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
        check.arguments = [
            "--verify", "--strict",
            #"--test-requirement==anchor apple generic and identifier "com.etiennelescot.openscreen" and certificate leaf[subject.OU] = "M4LK7C6S84""#,
            bundle,
        ]
        check.standardOutput = FileHandle.nullDevice
        check.standardError = FileHandle.nullDevice
        try check.run()
        check.waitUntilExit()
        guard check.terminationStatus == 0 else { throw DriverError("The installed OpenScreen signature did not match.") }
        // Launch Services makes OpenScreen responsible for its own macOS privacy requests.
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = true
        configuration.environment = ["OPENSCREEN_MAC_SOURCE_PICKER": "legacy"]
        _ = try await NSWorkspace.shared.openApplication(
            at: URL(fileURLWithPath: bundle, isDirectory: true), configuration: configuration)
        return [text("Started the installed signed OpenScreen with its legacy source picker.")]
    }
    if name == "screenshot" { return try await screenshot(args) }
    if name == "list_windows" {
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
        let lines = windows.compactMap { window -> String? in
            guard let id = window[kCGWindowNumber as String] as? Int,
                  let app = window[kCGWindowOwnerName as String] as? String,
                  window[kCGWindowLayer as String] as? Int == 0 else { return nil }
            let title = window[kCGWindowName as String] as? String ?? ""
            return "\(id) \(app) \(title)"
        }
        return [text(lines.joined(separator: "\n"))]
    }
    guard CGPreflightPostEventAccess() else { throw DriverError("Allow Accessibility for Rusuban Desktop QA.") }
    switch name {
    case "activate_window":
        let id = try integer(args, "window_id")
        let info = CGWindowListCopyWindowInfo(.optionIncludingWindow, CGWindowID(clamping: id)) as? [[String: Any]]
        guard let window = info?.first,
              let pid = window[kCGWindowOwnerPID as String] as? pid_t,
              let app = NSRunningApplication(processIdentifier: pid), app.activate() else {
            throw DriverError("The requested window's application could not be focused.")
        }
        return [text("Activated the window's application. Use a screenshot to confirm the specific window.")]
    case "click":
        let location = try point(args)
        let button = args["button"] as? String ?? "left"
        let events: (CGEventType, CGEventType, CGMouseButton)
        switch button {
        case "left": events = (.leftMouseDown, .leftMouseUp, .left)
        case "right": events = (.rightMouseDown, .rightMouseUp, .right)
        case "middle": events = (.otherMouseDown, .otherMouseUp, .center)
        default: throw DriverError("Unsupported pointer button.")
        }
        try mouse(.mouseMoved, at: location, button: events.2).post(tap: .cghidEventTap)
        try await Task.sleep(for: .milliseconds(100))
        let count = min(3, max(1, args["click_count"] as? Int ?? 1))
        for index in 1...count {
            for type in [events.0, events.1] {
                let event = try mouse(type, at: location, button: events.2)
                event.setIntegerValueField(.mouseEventClickState, value: Int64(index))
                event.post(tap: .cghidEventTap)
            }
        }
    case "drag":
        let start = try point(args, x: "start_x", y: "start_y")
        let end = try point(args, x: "end_x", y: "end_y")
        // Core Graphics pairs the press, movement, and release using a shared event number.
        let eventNumber = Int64.random(in: 1...Int64(Int32.max))
        func postDragEvent(_ type: CGEventType, at location: CGPoint) throws {
            let event = try mouse(type, at: location, button: .left)
            event.setIntegerValueField(.mouseEventNumber, value: eventNumber)
            event.post(tap: .cghidEventTap)
        }
        try mouse(.mouseMoved, at: start, button: .left).post(tap: .cghidEventTap)
        try await Task.sleep(for: .milliseconds(100))
        var lastPosition = start
        try postDragEvent(.leftMouseDown, at: start)
        do {
            for step in 1...12 {
                try await Task.sleep(for: .milliseconds(16))
                let ratio = CGFloat(step) / 12
                let location = CGPoint(
                    x: start.x + (end.x - start.x) * ratio,
                    y: start.y + (end.y - start.y) * ratio
                )
                try postDragEvent(.leftMouseDragged, at: location)
                lastPosition = location
            }
            // Give the destination time to accept the native drag before releasing the button.
            try await Task.sleep(for: .milliseconds(100))
            try postDragEvent(.leftMouseUp, at: lastPosition)
        } catch {
            try? postDragEvent(.leftMouseUp, at: lastPosition)
            throw error
        }
    case "scroll":
        let dx: Int32
        let dy: Int32
        switch args["direction"] as? String {
        case "up": (dx, dy) = (0, 1)
        case "down": (dx, dy) = (0, -1)
        case "left": (dx, dy) = (1, 0)
        case "right": (dx, dy) = (-1, 0)
        default: throw DriverError("Unsupported scroll direction.")
        }
        let pages = args["pages"] as? Double ?? 1
        let ticks = Int32(min(80, max(1, pages * 8)))
        guard let event = CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: dy * ticks, wheel2: dx * ticks, wheel3: 0) else {
            throw DriverError("macOS did not create a scroll event.")
        }
        if args["x"] != nil || args["y"] != nil { event.location = try point(args) }
        event.post(tap: .cghidEventTap)
    case "press_key":
        try press(args["key"] as? String ?? "")
    case "type_text":
        let value = args["text"] as? String ?? ""
        guard value.utf16.count <= 1024 else { throw DriverError("Type at most 1024 UTF-16 units at once.") }
        for character in value {
            try key(0, text: Array(String(character).utf16))
        }
    default:
        throw DriverError("Unsupported desktop action.")
    }
    return [text("OK")]
}

private func send(_ payload: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: payload) else { return }
    data.append(10)
    FileHandle.standardOutput.write(data)
}

@main
struct DesktopQA {
    static func main() async {
        if CommandLine.arguments.count == 1 {
            guard (try? requireConsole()) != nil else { return }
            if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
            if !CGPreflightPostEventAccess() { _ = CGRequestPostEventAccess() }
            return
        }
        guard CommandLine.arguments.count == 2, let run = readLine(),
              run.range(of: #"^worker-\d{14}-[a-z0-9]{4}$"#, options: .regularExpression) != nil else { return }
        let workspace = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let lease = workspace.appendingPathComponent(".lease/lease.json")
        while let line = readLine() {
            guard let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
                  let id = message["id"], let method = message["method"] as? String else { continue }
            do {
                try requireLease(lease, run: run)
                let result: [String: Any]
                switch method {
                case "initialize":
                    result = ["protocolVersion": "2024-11-05", "capabilities": ["tools": [:]], "serverInfo": ["name": "rusuban-macos-desktop", "version": "0.1.0"]]
                case "ping":
                    result = [:]
                case "tools/call":
                    guard let params = message["params"] as? [String: Any],
                          let name = params["name"] as? String else { throw DriverError("Missing desktop action.") }
                    let content = try await invoke(name, params["arguments"] as? [String: Any] ?? [:])
                    try requireLease(lease, run: run)
                    result = ["content": content]
                default:
                    throw DriverError("Unsupported RPC method.")
                }
                send(["jsonrpc": "2.0", "id": id, "result": result])
            } catch {
                send(["jsonrpc": "2.0", "id": id, "result": ["isError": true, "content": [text(String(describing: error))]]])
            }
        }
    }
}
