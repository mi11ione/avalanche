#if os(macOS)
import SwiftUI
import AppKit

struct StageKeys: NSViewRepresentable {
    let model: AppModel
    var askFocused: FocusState<Bool>.Binding

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> NSView {
        let view = NSView()
        context.coordinator.install(model: model, askFocused: askFocused)
        return view
    }

    func updateNSView(_ nsView: NSView, context: Context) {
        context.coordinator.askFocused = askFocused
    }

    static func dismantleNSView(_ nsView: NSView, coordinator: Coordinator) {
        coordinator.uninstall()
    }

    @MainActor
    final class Coordinator {
        var monitor: Any?
        var askFocused: FocusState<Bool>.Binding?
        var cursorTimer: Timer?

        func install(model: AppModel, askFocused: FocusState<Bool>.Binding) {
            self.askFocused = askFocused
            monitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
                guard let self else { return event }
                return self.handle(event, model: model)
            }
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(400))
                for window in NSApp.windows where window.firstResponder is NSTextView {
                    window.makeFirstResponder(nil)
                }
                askFocused.wrappedValue = false
            }
            if model.isFixture {
                Task { @MainActor in
                    try? await Task.sleep(for: .milliseconds(150))
                    for window in NSApp.windows where window.isVisible && window.canBecomeMain {
                        window.title = "TEST"
                        window.setContentSize(NSSize(width: 960, height: 600))
                        if let screen = window.screen ?? NSScreen.main {
                            window.setFrameOrigin(NSPoint(x: screen.visibleFrame.maxX - 980, y: screen.visibleFrame.minY + 20))
                        }
                        window.orderBack(nil)
                    }
                }
            }
            cursorTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { _ in
                MainActor.assumeIsolated { CursorHider.check() }
            }
        }

        func uninstall() {
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
            cursorTimer?.invalidate()
        }

        private func handle(_ event: NSEvent, model: AppModel) -> NSEvent? {
            let editing = NSApp.keyWindow?.firstResponder is NSTextView
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
            if event.keyCode == 53 {
                if model.showDetail { model.showDetail = false; return nil }
                if model.showJoin { model.showJoin = false; return nil }
                if model.showPacks { model.showPacks = false; return nil }
                if editing {
                    askFocused?.wrappedValue = false
                    model.askDraft = ""
                    NSApp.keyWindow?.makeFirstResponder(nil)
                    return nil
                }
                model.dismissTask()
                return nil
            }
            let plain = flags.subtracting([.function, .numericPad]).isEmpty
            if event.keyCode == 121 || (event.keyCode == 124 && !editing && plain) {
                model.advanceShow()
                return nil
            }
            if event.keyCode == 116 || (event.keyCode == 123 && !editing && plain) {
                model.reopenJoin()
                return nil
            }
            guard !editing, flags.subtracting([.shift, .function, .numericPad]).isEmpty else { return event }
            switch event.charactersIgnoringModifiers?.lowercased() {
            case "j":
                model.showDetail = false
                model.showJoin.toggle()
                return nil
            case "/":
                model.showJoin = false
                model.showDetail = false
                askFocused?.wrappedValue = true
                return nil
            case "r":
                model.recallStagePrompt()
                askFocused?.wrappedValue = true
                return nil
            case "d", " ":
                guard model.stageTask?.state == .done else { return event }
                model.toggleDetail()
                return nil
            case "c":
                guard model.stageTask == nil, model.askDraft.isEmpty else { return type(event, model: model) }
                model.showPacks.toggle()
                return nil
            case "[":
                model.stepTask(1)
                return nil
            case "]":
                model.stepTask(-1)
                return nil
            case "l":
                model.toggleLending()
                return nil
            default:
                return type(event, model: model)
            }
        }

        private func type(_ event: NSEvent, model: AppModel) -> NSEvent? {
            guard !model.showJoin, !model.showDetail, !model.stageOpen,
                  let typed = event.characters, typed.count == 1, let scalar = typed.unicodeScalars.first,
                  scalar.value >= 0x21, !(0xF700...0xF8FF).contains(scalar.value), scalar.value != 0x7F else { return event }
            model.beginQuestion(typed)
            askFocused?.wrappedValue = true
            Task { @MainActor in
                for wait in [60, 180] {
                    try? await Task.sleep(for: .milliseconds(wait))
                    guard let field = NSApp.keyWindow?.firstResponder as? NSTextView else { continue }
                    field.setSelectedRange(NSRange(location: field.string.utf16.count, length: 0))
                }
            }
            return nil
        }
    }
}

@MainActor
enum CursorHider {
    private static var hiddenForIdle = false

    static func check() {
        guard let window = NSApp.keyWindow, window.styleMask.contains(.fullScreen) else {
            hiddenForIdle = false
            return
        }
        let idle = CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .mouseMoved)
        if idle > 2.5 {
            if !hiddenForIdle {
                NSCursor.setHiddenUntilMouseMoves(true)
                hiddenForIdle = true
            }
        } else {
            hiddenForIdle = false
        }
    }
}
#endif
