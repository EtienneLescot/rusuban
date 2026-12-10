// Run with xcrun swiftc -parse-as-library docs/machines/macos-desktop-qa/KeyboardShortcuts.swift test/macos-desktop-qa-keyboard.swift -o /tmp/rusuban-keyboard-test
import Carbon
import CoreGraphics

@main
enum KeyboardShortcutTests {
    static func main() {
        let french = inputSource("com.apple.keylayout.French")
        let us = inputSource("com.apple.keylayout.US")
        expect(shortcutLetterKeyCode("a", flags: .maskCommand, source: french) == UInt16(kVK_ANSI_Q))
        expect(shortcutLetterKeyCode("q", flags: .maskCommand, source: french) == UInt16(kVK_ANSI_A))
        expect(shortcutLetterKeyCode("g", flags: [.maskCommand, .maskShift], source: french) == UInt16(kVK_ANSI_G))
        expect(shortcutLetterKeyCode("a", flags: .maskCommand, source: us) == UInt16(kVK_ANSI_A))
        expect(shortcutLetterKeyCode("q", flags: .maskCommand, source: us) == UInt16(kVK_ANSI_Q))
        expect(shortcutLetterKeyCode("a", flags: .maskCommand, source: nil) == nil)
        expect(shortcutLetterKeyCode("!", flags: .maskCommand, source: us) == nil)
        print("Keyboard shortcuts use logical letters on French and US layouts.")
    }

    private static func inputSource(_ id: String) -> TISInputSource {
        let filter = [kTISPropertyInputSourceID: id] as CFDictionary
        let sources = TISCreateInputSourceList(filter, true).takeRetainedValue()
        guard CFArrayGetCount(sources) == 1, let pointer = CFArrayGetValueAtIndex(sources, 0) else {
            fatalError("Missing macOS keyboard layout \(id)")
        }
        return Unmanaged<TISInputSource>.fromOpaque(pointer).takeUnretainedValue()
    }

    private static func expect(_ outcome: Bool, line: UInt = #line) {
        precondition(outcome, "Keyboard layout check failed", line: line)
    }
}
