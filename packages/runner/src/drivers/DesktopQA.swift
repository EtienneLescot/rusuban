import AppKit
import ApplicationServices
import Darwin
import Foundation
import ScreenCaptureKit

private struct DriverError: Error, CustomStringConvertible {
    let description: String

    init(_ description: String) {
        self.description = description
    }
}

private func requireConsole() throws {
    let attrs = try FileManager.default.attributesOfItem(atPath: "/dev/console")
    let consoleAccount = Bundle.main.object(forInfoDictionaryKey: "RusubanQAConsoleAccount") as? String
    if getuid() == 0 {
        throw DriverError("RusubanRunnerGUI must run inside the graphical Aqua user session, not as root.")
    }
    if let expected = consoleAccount, !expected.isEmpty, NSUserName() != expected {
        throw DriverError("The configured QA account (\(expected)) does not match current user \(NSUserName()).")
    }
    if let ownerUid = (attrs[.ownerAccountID] as? NSNumber)?.uint32Value, ownerUid != getuid() {
        throw DriverError("The current user does not own the active graphical console.")
    }
}

private func integer(_ args: [String: Any], _ name: String) throws -> Int {
    if let value = args[name] as? Int { return value }
    if let value = args[name] as? Double { return Int(value.rounded()) }
    throw DriverError("Missing or invalid \(name).")
}

private func point(_ args: [String: Any], x: String = "x", y: String = "y") throws -> CGPoint {
    let pt = try CGPoint(x: integer(args, x), y: integer(args, y))
    guard CGDisplayBounds(CGMainDisplayID()).contains(pt) else {
        throw DriverError("Coordinates (\(Int(pt.x)), \(Int(pt.y))) must be within the primary display.")
    }
    return pt
}

private func validatePoint(_ x: Int, _ y: Int) throws -> CGPoint {
    let pt = CGPoint(x: x, y: y)
    guard CGDisplayBounds(CGMainDisplayID()).contains(pt) else {
        throw DriverError("Coordinates (\(x), \(y)) must be within the primary display.")
    }
    return pt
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
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
        "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    ]
    let modifiers: [String: CGEventFlags] = [
        "cmd": .maskCommand, "command": .maskCommand, "super": .maskCommand, "meta": .maskCommand,
        "ctrl": .maskControl, "control": .maskControl, "alt": .maskAlternate, "option": .maskAlternate,
        "shift": .maskShift,
    ]
    let parts = input.lowercased().split(separator: "+").map(String.init)
    guard let last = parts.last, let code = keys[last] else { throw DriverError("Unsupported key: \(input)") }
    var flags: CGEventFlags = []
    for part in parts.dropLast() {
        guard let flag = modifiers[part] else { throw DriverError("Unsupported modifier: \(part)") }
        flags.insert(flag)
    }
    try key(code, flags: flags)
}

private func text(_ value: String) -> [String: Any] {
    ["type": "text", "text": value]
}

private func screenshot(_ args: [String: Any]) async throws -> [[String: Any]] {
    guard CGPreflightScreenCaptureAccess() else {
        throw DriverError("Allow Screen & System Audio Recording for RusubanRunnerGUI.")
    }
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let display = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) else {
        throw DriverError("No dedicated display is available to ScreenCaptureKit.")
    }
    let filter: SCContentFilter
    let bounds: CGRect
    if let id = args["window_id"] as? Int {
        guard let window = content.windows.first(where: { Int($0.windowID) == id }) else {
            throw DriverError("Window \(id) is no longer visible.")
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
        text("Screenshot \(config.width)x\(config.height) of \(Int(bounds.width))x\(Int(bounds.height)) at (\(Int(bounds.origin.x)), \(Int(bounds.origin.y)))."),
        ["type": "image", "mimeType": "image/png", "data": png.base64EncodedString()],
    ]
}

private func performDragTrajectory(_ args: [String: Any]) async throws -> String {
    var waypoints: [(CGPoint, Int)] = []
    if let rawPoints = args["points"] as? [[String: Any]], rawPoints.count >= 2 {
        let totalDuration = max(0, args["duration_ms"] as? Int ?? 300)
        let defaultStep = max(5, totalDuration / (rawPoints.count - 1))
        for (index, item) in rawPoints.enumerated() {
            let x = try integer(item, "x")
            let y = try integer(item, "y")
            let pt = try validatePoint(x, y)
            let delay = index == 0 ? 0 : max(0, item["delayMs"] as? Int ?? defaultStep)
            waypoints.append((pt, delay))
        }
    } else {
        let start = try point(args, x: "start_x", y: "start_y")
        let end = try point(args, x: "end_x", y: "end_y")
        let steps = max(2, min(240, args["steps"] as? Int ?? 24))
        let durationMs = max(20, min(30_000, args["duration_ms"] as? Int ?? 400))
        let stepDelay = max(1, durationMs / steps)
        waypoints.append((start, 0))
        for step in 1...steps {
            let ratio = CGFloat(step) / CGFloat(steps)
            let pt = CGPoint(x: start.x + (end.x - start.x) * ratio, y: start.y + (end.y - start.y) * ratio)
            waypoints.append((pt, stepDelay))
        }
    }

    guard let first = waypoints.first, let last = waypoints.last else {
        throw DriverError("Empty drag trajectory.")
    }

    try mouse(.mouseMoved, at: first.0, button: .left).post(tap: .cghidEventTap)
    try await Task.sleep(for: .milliseconds(50))
    try mouse(.leftMouseDown, at: first.0, button: .left).post(tap: .cghidEventTap)
    do {
        for (pt, delayMs) in waypoints.dropFirst() {
            if delayMs > 0 {
                try await Task.sleep(for: .milliseconds(delayMs))
            }
            try mouse(.leftMouseDragged, at: pt, button: .left).post(tap: .cghidEventTap)
        }
        try mouse(.leftMouseUp, at: last.0, button: .left).post(tap: .cghidEventTap)
    } catch {
        try? mouse(.leftMouseUp, at: last.0, button: .left).post(tap: .cghidEventTap)
        throw error
    }
    return "Dragged trajectory across \(waypoints.count) waypoints"
}

private func invoke(_ name: String, _ args: [String: Any]) async throws -> [[String: Any]] {
    if name == "doctor" {
        let capture = CGPreflightScreenCaptureAccess()
        let input = CGPreflightPostEventAccess()
        let ax = AXIsProcessTrusted()
        return [text(
            "{\"os\":\"macos\",\"screenRecording\":\(capture),\"accessibility\":\(ax),\"postEvent\":\(input),\"user\":\"\(NSUserName())\"}"
        )]
    }

    if name == "launch_app" {
        guard let bundle = args["bundle_path"] as? String, !bundle.isEmpty else {
            throw DriverError("Missing bundle_path for launch_app.")
        }
        if let expectedBundleId = args["expected_bundle_id"] as? String,
           let expectedTeamId = args["expected_team_id"] as? String {
            let check = Process()
            check.executableURL = URL(fileURLWithPath: "/usr/bin/codesign")
            check.arguments = [
                "--verify", "--strict",
                #"--test-requirement==anchor apple generic and identifier "\#(expectedBundleId)" and certificate leaf[subject.OU] = "\#(expectedTeamId)""#,
                bundle,
            ]
            check.standardOutput = FileHandle.nullDevice
            check.standardError = FileHandle.nullDevice
            try check.run()
            check.waitUntilExit()
            guard check.terminationStatus == 0 else {
                throw DriverError("The installed app signature did not match \(expectedBundleId) (\(expectedTeamId)).")
            }
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.createsNewApplicationInstance = true
        if let env = args["env"] as? [String: String], !env.isEmpty {
            configuration.environment = env
        }
        _ = try await NSWorkspace.shared.openApplication(
            at: URL(fileURLWithPath: bundle, isDirectory: true),
            configuration: configuration
        )
        return [text("Launched \(bundle) in active Aqua session.")]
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

    guard CGPreflightPostEventAccess() else {
        throw DriverError("Allow Accessibility for RusubanRunnerGUI.")
    }

    switch name {
    case "activate_window":
        let id = try integer(args, "window_id")
        let info = CGWindowListCopyWindowInfo(.optionIncludingWindow, CGWindowID(clamping: id)) as? [[String: Any]]
        guard let window = info?.first,
              let pid = window[kCGWindowOwnerPID as String] as? pid_t,
              let app = NSRunningApplication(processIdentifier: pid),
              app.activate() else {
            throw DriverError("Window \(id) could not be activated.")
        }
        return [text("Activated window \(id).")]

    case "click":
        let location = try point(args)
        let button = args["button"] as? String ?? "left"
        let events: (CGEventType, CGEventType, CGMouseButton)
        switch button {
        case "left": events = (.leftMouseDown, .leftMouseUp, .left)
        case "right": events = (.rightMouseDown, .rightMouseUp, .right)
        case "middle": events = (.otherMouseDown, .otherMouseUp, .center)
        default: throw DriverError("Unsupported pointer button: \(button)")
        }
        try mouse(.mouseMoved, at: location, button: events.2).post(tap: .cghidEventTap)
        try await Task.sleep(for: .milliseconds(60))
        let count = min(3, max(1, args["click_count"] as? Int ?? 1))
        for index in 1...count {
            for type in [events.0, events.1] {
                let event = try mouse(type, at: location, button: events.2)
                event.setIntegerValueField(.mouseEventClickState, value: Int64(index))
                event.post(tap: .cghidEventTap)
            }
        }
        return [text("OK")]

    case "drag":
        let start = try point(args, x: "start_x", y: "start_y")
        let end = try point(args, x: "end_x", y: "end_y")
        try mouse(.mouseMoved, at: start, button: .left).post(tap: .cghidEventTap)
        try await Task.sleep(for: .milliseconds(60))
        try mouse(.leftMouseDown, at: start, button: .left).post(tap: .cghidEventTap)
        for step in 1...12 {
            let ratio = CGFloat(step) / 12
            let at = CGPoint(x: start.x + (end.x - start.x) * ratio, y: start.y + (end.y - start.y) * ratio)
            try await Task.sleep(for: .milliseconds(16))
            try mouse(.leftMouseDragged, at: at, button: .left).post(tap: .cghidEventTap)
        }
        try mouse(.leftMouseUp, at: end, button: .left).post(tap: .cghidEventTap)
        return [text("OK")]

    case "drag_trajectory", "scrub":
        let summary = try await performDragTrajectory(args)
        return [text(summary)]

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
        return [text("OK")]

    case "press_key":
        try press(args["key"] as? String ?? "")
        return [text("OK")]

    case "type_text":
        let value = args["text"] as? String ?? ""
        guard value.utf16.count <= 1024 else { throw DriverError("Type at most 1024 UTF-16 units at once.") }
        for character in value {
            try key(0, text: Array(String(character).utf16))
        }
        return [text("OK")]

    default:
        throw DriverError("Unsupported desktop action: \(name)")
    }
}

private func encodeJsonLine(_ payload: [String: Any]) -> Data? {
    guard var data = try? JSONSerialization.data(withJSONObject: payload) else { return nil }
    data.append(10)
    return data
}

private func send(_ payload: [String: Any]) {
    guard let data = encodeJsonLine(payload) else { return }
    FileHandle.standardOutput.write(data)
}

private func handleJsonRpcLine(_ line: String) async -> Data? {
    if line.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
    guard let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any],
          let id = message["id"],
          let method = message["method"] as? String else {
        return nil
    }
    do {
        try requireConsole()
        let result: [String: Any]
        switch method {
        case "initialize":
            result = [
                "protocolVersion": "2024-11-05",
                "capabilities": ["tools": [:]],
                "serverInfo": ["name": "rusuban-runner-macos-gui", "version": "0.3.0"],
            ]
        case "ping":
            result = [:]
        case "tools/call":
            guard let params = message["params"] as? [String: Any],
                  let name = params["name"] as? String else {
                throw DriverError("Missing desktop action.")
            }
            let content = try await invoke(name, params["arguments"] as? [String: Any] ?? [:])
            result = ["content": content]
        default:
            throw DriverError("Unsupported RPC method: \(method)")
        }
        return encodeJsonLine(["jsonrpc": "2.0", "id": id, "result": result])
    } catch {
        return encodeJsonLine([
            "jsonrpc": "2.0",
            "id": id,
            "result": ["isError": true, "content": [text(String(describing: error))]],
        ])
    }
}

private func writeAll(fd: Int32, data: Data) -> Bool {
    return data.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress else { return true }
        var sent = 0
        while sent < rawBuf.count {
            let n = Darwin.write(fd, base.advanced(by: sent), rawBuf.count - sent)
            if n <= 0 {
                if n < 0 && errno == EINTR { continue }
                return false
            }
            sent += n
        }
        return true
    }
}

private func handleSocketClient(fd: Int32) async {
    defer { Darwin.close(fd) }
    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 8192)
    while true {
        let n = Darwin.read(fd, &chunk, chunk.count)
        if n < 0 && errno == EINTR { continue }
        if n <= 0 { break }
        buffer.append(chunk, count: n)
        while let newlineIndex = buffer.firstIndex(of: 10) {
            let lineData = buffer.prefix(upTo: newlineIndex)
            buffer.removeSubrange(...newlineIndex)
            guard let line = String(data: lineData, encoding: .utf8) else { continue }
            if let reply = await handleJsonRpcLine(line) {
                if !writeAll(fd: fd, data: reply) { return }
            }
        }
    }
}

private func runUnixSocketServer(socketPath: String) async throws {
    try requireConsole()
    Darwin.signal(SIGPIPE, SIG_IGN)
    Darwin.unlink(socketPath)

    let serverFd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard serverFd >= 0 else {
        throw DriverError("Failed to create Unix socket (errno=\(errno)).")
    }

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(socketPath.utf8)
    let maxPathLen = MemoryLayout.size(ofValue: addr.sun_path)
    guard pathBytes.count < maxPathLen else {
        Darwin.close(serverFd)
        throw DriverError("Socket path exceeds sun_path limit (\(maxPathLen - 1) bytes).")
    }
    withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
        ptr.withMemoryRebound(to: UInt8.self, capacity: maxPathLen) { buf in
            for (i, byte) in pathBytes.enumerated() {
                buf[i] = byte
            }
            buf[pathBytes.count] = 0
        }
    }

    let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
    let bindResult = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            Darwin.bind(serverFd, sockPtr, addrLen)
        }
    }
    guard bindResult == 0 else {
        let err = errno
        Darwin.close(serverFd)
        throw DriverError("Failed to bind Unix socket at \(socketPath) (errno=\(err)).")
    }

    _ = Darwin.chmod(socketPath, mode_t(0o660))
    guard Darwin.listen(serverFd, 16) == 0 else {
        let err = errno
        Darwin.close(serverFd)
        Darwin.unlink(socketPath)
        throw DriverError("Failed to listen on Unix socket at \(socketPath) (errno=\(err)).")
    }

    while true {
        let clientFd = Darwin.accept(serverFd, nil, nil)
        if clientFd < 0 {
            if errno == EINTR { continue }
            break
        }
        await handleSocketClient(fd: clientFd)
    }

    Darwin.close(serverFd)
    Darwin.unlink(socketPath)
}

@main
struct DesktopQA {
    static func main() async {
        if CommandLine.arguments.contains("--request-tcc") {
            guard (try? requireConsole()) != nil else { return }
            if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
            if !CGPreflightPostEventAccess() { _ = CGRequestPostEventAccess() }
            return
        }

        if let idx = CommandLine.arguments.firstIndex(of: "--socket"),
           idx + 1 < CommandLine.arguments.count {
            let socketPath = CommandLine.arguments[idx + 1]
            do {
                try await runUnixSocketServer(socketPath: socketPath)
            } catch {
                fputs("DesktopQA socket server error: \(error)\n", stderr)
                exit(1)
            }
            return
        }

        while let line = readLine() {
            if let reply = await handleJsonRpcLine(line) {
                FileHandle.standardOutput.write(reply)
            }
        }
    }
}
