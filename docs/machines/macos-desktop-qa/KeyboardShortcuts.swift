import Carbon
import CoreGraphics

func shortcutLetterKeyCode(
    _ letter: String,
    flags: CGEventFlags,
    source: TISInputSource? = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue()
) -> CGKeyCode? {
    guard letter.utf8.count == 1, let character = letter.utf8.first, (97...122).contains(character),
          let source, let property = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
    else { return nil }

    let data = Unmanaged<CFData>.fromOpaque(property).takeUnretainedValue()
    guard let bytes = CFDataGetBytePtr(data) else { return nil }
    let layout = UnsafeRawPointer(bytes).assumingMemoryBound(to: UCKeyboardLayout.self)
    let keyboardType = UInt32(LMGetKbdType())
    // Command can select a shortcut-specific layout, as with Dvorak–QWERTY Command.
    // Other flags do not change which letter the caller meant (for example Shift+A).
    let modifiers = flags.contains(.maskCommand) ? UInt32(cmdKey) >> 8 : 0
    var buffer = [UniChar](repeating: 0, count: 8)

    for code: CGKeyCode in 0..<128 {
        var deadKeyState: UInt32 = 0
        var length = 0
        let status = UCKeyTranslate(
            layout, code, UInt16(kUCKeyActionDown), modifiers, keyboardType,
            OptionBits(kUCKeyTranslateNoDeadKeysMask), &deadKeyState, buffer.count, &length, &buffer
        )
        if status == noErr, String(utf16CodeUnits: buffer, count: length).lowercased() == letter {
            return code
        }
    }

    return nil
}
