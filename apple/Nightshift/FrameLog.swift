import Foundation
import QuartzCore
import MetalKit
import NightshiftCore
#if os(macOS)
import AppKit
#else
import UIKit
#endif

final class FrameLogWriter: @unchecked Sendable {
    private let queue = DispatchQueue(label: "framelog.writer", qos: .utility)
    private let handle: FileHandle?
    private var buffer = ""
    let origin = CACurrentMediaTime()

    init(path: String) {
        FileManager.default.createFile(atPath: path, contents: nil)
        handle = FileHandle(forWritingAtPath: path)
        buffer = "t,kind,value,extra,detail\n"
        queue.async { [weak self] in self?.flushLoop() }
    }

    func row(_ time: CFTimeInterval, _ kind: String, _ value: Double, _ extra: Double = 0, _ detail: String = "") {
        let t = time - origin
        let clean = detail.replacingOccurrences(of: ",", with: ";").replacingOccurrences(of: "\n", with: " ")
        let line = String(format: "%.5f,%@,%.3f,%.3f,", t, kind, value, extra) + clean + "\n"
        queue.async { [weak self] in self?.buffer += line }
    }

    private func flushLoop() {
        if !buffer.isEmpty, let handle {
            handle.write(Data(buffer.utf8))
            buffer = ""
        }
        queue.asyncAfter(deadline: .now() + 0.5) { [weak self] in self?.flushLoop() }
    }
}

final class SkyDrawProbe: NSObject, MTKViewDelegate {
    let inner: MTKViewDelegate
    let writer: FrameLogWriter
    let tag: Int
    private var last: CFTimeInterval = 0

    init(inner: MTKViewDelegate, writer: FrameLogWriter, tag: Int) {
        self.inner = inner
        self.writer = writer
        self.tag = tag
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {
        inner.mtkView(view, drawableSizeWillChange: size)
        writer.row(CACurrentMediaTime(), "mark", size.width, size.height, "sky\(tag).drawable")
    }

    func draw(in view: MTKView) {
        let start = CACurrentMediaTime()
        _ = view.currentDrawable
        let acquired = CACurrentMediaTime()
        inner.draw(in: view)
        let end = CACurrentMediaTime()
        if last > 0 { writer.row(start, "sky\(tag)", (start - last) * 1000, (end - start) * 1000, String(format: "%.3f", (acquired - start) * 1000)) }
        last = start
    }
}

@MainActor
final class FrameLog: NSObject {
    static var shared: FrameLog?

    static func startIfRequested(model: AppModel) {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--frame-log"), index + 1 < arguments.count else { return }
        let log = FrameLog(path: arguments[index + 1], model: model)
        shared = log
        log.begin()
    }

    let writer: FrameLogWriter
    let model: AppModel
    private var link: CADisplayLink?
    private var lastFrame: CFTimeInterval = 0
    private var frameCount = 0
    private var probes: [ObjectIdentifier: SkyDrawProbe] = [:]
    private var heartbeat: DispatchSourceTimer?
    private var lastLanded = 0
    private var lastComposites = 0
    private var lastCompleted = 0
    private var lastTaskState = ""
    private var lastJobId = ""
    private var lastEnergyBucket = -1
    private var jobSkyFPS: Int?

    private func setSkyRate(busy: Bool) {
        guard let fps = jobSkyFPS else { return }
        let rate = busy ? fps : 60
        for view in skyViews() { view.preferredFramesPerSecond = rate }
        writer.row(CACurrentMediaTime(), "mark", Double(rate), 0, "sky.rate")
    }

    private func skyViews() -> [MTKView] {
        #if os(macOS)
        let roots = (NSApp?.windows ?? []).compactMap(\.contentView)
        #else
        let roots = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        #endif
        var found: [MTKView] = []
        for root in roots { collect(root, into: &found) }
        return found
    }

    init(path: String, model: AppModel) {
        writer = FrameLogWriter(path: path)
        self.model = model
    }

    private func begin() {
        let writer = writer
        let previousDash = model.store.onDashUpdate
        model.store.onDashUpdate = { update in
            previousDash?(update)
            let now = CACurrentMediaTime()
            switch update {
            case .snapshot(let state):
                let jobs = state.tasks.reduce(0) { $0 + $1.jobs.count }
                writer.row(now, "mark", Double(state.devices.count), Double(jobs), "snapshot")
            case .event(let event):
                writer.row(now, "mark", 0, 0, "event \(event.type)")
            case .connected(let value):
                writer.row(now, "mark", value ? 1 : 0, 0, "dash.connected")
            }
        }
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "--frame-log-sky"), index + 1 < arguments.count, let fps = Int(arguments[index + 1]) {
            jobSkyFPS = fps
        }
        let previousWorker = model.store.onWorkerEvent
        model.store.onWorkerEvent = { [weak self] event in
            previousWorker?(event)
            let now = CACurrentMediaTime()
            switch event {
            case .assigned(let job):
                writer.row(now, "mark", 0, 0, "job.start \(job.kind) \(job.title)")
                MainActor.assumeIsolated { self?.setSkyRate(busy: true) }
            case .finished(_, let title, let ok, _, let ms):
                writer.row(now, "mark", ms, ok ? 1 : 0, "job.finish \(title)")
                MainActor.assumeIsolated { self?.setSkyRate(busy: false) }
            case .settled: writer.row(now, "mark", 0, 0, "job.settled")
            case .status(let status): writer.row(now, "mark", 0, 0, "worker.status \(status)")
            default: break
            }
        }
        startHeartbeat()
        attachLink()
        observeWindows()
        writer.row(CACurrentMediaTime(), "mark", 0, 0, "framelog.start")
    }

    private func startHeartbeat() {
        let writer = writer
        let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInteractive))
        timer.schedule(deadline: .now() + 0.5, repeating: .milliseconds(5), leeway: .microseconds(500))
        timer.setEventHandler {
            let sent = CACurrentMediaTime()
            DispatchQueue.main.async {
                let delay = (CACurrentMediaTime() - sent) * 1000
                if delay > 4 { writer.row(sent, "stall", delay) }
            }
        }
        timer.resume()
        heartbeat = timer
    }

    private func attachLink() {
        #if os(macOS)
        guard let app = NSApp, let view = app.windows.first(where: { $0.isVisible })?.contentView else {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in self?.attachLink() }
            return
        }
        let link = view.displayLink(target: self, selector: #selector(frame(_:)))
        #else
        let link = CADisplayLink(target: self, selector: #selector(frame(_:)))
        #endif
        link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 60, preferred: 60)
        link.add(to: .main, forMode: .common)
        self.link = link
        #if os(macOS)
        let screen = view.window?.screen
        writer.row(CACurrentMediaTime(), "mark", Double(screen?.maximumFramesPerSecond ?? 0), Double(screen?.backingScaleFactor ?? 0), "screen \(Int(screen?.frame.width ?? 0))x\(Int(screen?.frame.height ?? 0))")
        #else
        writer.row(CACurrentMediaTime(), "mark", Double(UIScreen.main.maximumFramesPerSecond), Double(UIScreen.main.scale), "screen")
        #endif
    }

    @objc private func frame(_ link: CADisplayLink) {
        let now = CACurrentMediaTime()
        if lastFrame > 0 { writer.row(now, "frame", (now - lastFrame) * 1000, (link.targetTimestamp - link.timestamp) * 1000) }
        lastFrame = now
        frameCount += 1
        if frameCount % 6 == 0 { poll(now) }
        if frameCount % 60 == 1 { wrapSkyViews(now) }
    }

    private func poll(_ now: CFTimeInterval) {
        let pictures = model.pictures
        let landed = pictures.landed.count
        if landed != lastLanded {
            writer.row(now, "mark", Double(landed), Double(lastLanded), "tile.landed")
            lastLanded = landed
        }
        let composites = pictures.composites.count
        if composites != lastComposites {
            writer.row(now, "mark", Double(composites), 0, "composite.count")
            lastComposites = composites
        }
        let completed = pictures.completed.count
        if completed != lastCompleted {
            writer.row(now, "mark", Double(completed), 0, "picture.completed")
            lastCompleted = completed
        }
        let state = model.stageTask.map { "\($0.id.prefix(8)) \($0.state)" } ?? "none"
        if state != lastTaskState {
            writer.row(now, "mark", 0, 0, "task \(state)")
            lastTaskState = state
        }
        let bucket = Int(model.energy * 10)
        if bucket != lastEnergyBucket {
            writer.row(now, "mark", Double(model.energy), 0, "energy")
            lastEnergyBucket = bucket
        }
    }

    private func wrapSkyViews(_ now: CFTimeInterval) {
        for view in skyViews() {
            if view.delegate is SkyDrawProbe { continue }
            guard let inner = view.delegate else { continue }
            let probe = SkyDrawProbe(inner: inner, writer: writer, tag: probes.count)
            probes[ObjectIdentifier(view)] = probe
            view.delegate = probe
            writer.row(now, "mark", Double(view.drawableSize.width), Double(view.drawableSize.height), "sky\(probe.tag).wrapped fps\(view.preferredFramesPerSecond)")
        }
    }

    #if os(macOS)
    private func collect(_ view: NSView, into found: inout [MTKView]) {
        if let metal = view as? MTKView { found.append(metal) }
        for child in view.subviews { collect(child, into: &found) }
    }

    private func observeWindows() {
        let center = NotificationCenter.default
        let writer = writer
        let names: [(Notification.Name, String)] = [
            (NSWindow.didBecomeKeyNotification, "window.key"),
            (NSWindow.didResignKeyNotification, "window.resignKey"),
            (NSWindow.didChangeOcclusionStateNotification, "window.occlusion"),
            (NSWindow.didEnterFullScreenNotification, "window.fullscreen"),
            (NSWindow.didExitFullScreenNotification, "window.windowed"),
            (NSWindow.didChangeScreenNotification, "window.screen"),
            (NSApplication.didHideNotification, "app.hidden"),
        ]
        for (name, label) in names {
            center.addObserver(forName: name, object: nil, queue: .main) { note in
                let window = note.object as? NSWindow
                MainActor.assumeIsolated {
                    let visible = window?.occlusionState.contains(.visible) ?? true
                    writer.row(CACurrentMediaTime(), "mark", visible ? 1 : 0, 0, label)
                }
            }
        }
    }
    #else
    private func collect(_ view: UIView, into found: inout [MTKView]) {
        if let metal = view as? MTKView { found.append(metal) }
        for child in view.subviews { collect(child, into: &found) }
    }

    private func observeWindows() {
        let center = NotificationCenter.default
        let writer = writer
        let names: [(Notification.Name, String)] = [
            (UIApplication.didBecomeActiveNotification, "app.active"),
            (UIApplication.willResignActiveNotification, "app.resignActive"),
            (ProcessInfo.thermalStateDidChangeNotification, "thermal"),
        ]
        for (name, label) in names {
            center.addObserver(forName: name, object: nil, queue: .main) { _ in
                writer.row(CACurrentMediaTime(), "mark", Double(ProcessInfo.processInfo.thermalState.rawValue), 0, label)
            }
        }
    }
    #endif
}
