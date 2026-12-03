import SwiftUI
#if os(macOS)
import AppKit
import Metal
import QuartzCore
#endif

enum LivingPicture {
    static let flagKey = "nightshift.livingPicture"
    static let enabledByDefault = true
    static let framesPerSecond = 12.0
    static let speed = 1.0
    static let stillness: TimeInterval = 1.2
    static let fadeIn: TimeInterval = 1.5
    static let fadeOut: TimeInterval = 0.6
    static let slowFrame: TimeInterval = 0.25
    static let slowFramesAllowed = 3
    static let contentionFactor = 2.2
    static let contentionPause: TimeInterval = 2.0

    static var enabled: Bool {
        let defaults = UserDefaults.standard
        return defaults.object(forKey: flagKey) == nil ? enabledByDefault : defaults.bool(forKey: flagKey)
    }
}

struct LivingPictureHook: View {
    let plan: PicturePlan
    let phase: PicturePhase
    var placement = PicturePlacement.fill
    let source: TileSource

    var body: some View {
        #if os(macOS)
        if LivingPicture.enabled, phase == .finished, case .server(let url) = source {
            LivingPictureView(taskId: plan.taskId, serverURL: url, size: CGSize(width: plan.width, height: plan.height), placement: placement)
                .id(plan.id)
                .ignoresSafeArea()
                .allowsHitTesting(false)
                .accessibilityHidden(true)
        }
        #endif
    }
}

#if os(macOS)
struct LivingPictureSpec: Decodable, Sendable {
    let name: String
    let width: Int
    let height: Int
    let msl: String
    let params: [UInt32]
    let timeSlot: Int
}

struct LivingPictureFailure: Error, CustomStringConvertible {
    let description: String
}

final class LivingPictureRenderer: @unchecked Sendable {
    static let workgroupSize = 64
    static let bufferCount = 3

    let width: Int
    let height: Int
    private let queue: MTLCommandQueue
    private let pipeline: MTLComputePipelineState
    private let buffers: [MTLBuffer]
    private var slots: [UInt32]
    private let timeSlot: Int
    private let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
    private(set) var startTime: Float

    init(spec: LivingPictureSpec) throws {
        guard spec.width > 0, spec.height > 0, spec.width * spec.height <= 65535 * Self.workgroupSize else {
            throw LivingPictureFailure(description: "picture size \(spec.width)x\(spec.height) is out of range")
        }
        guard spec.params.count == 16, spec.timeSlot >= 8, spec.timeSlot < 16 else {
            throw LivingPictureFailure(description: "picture params are malformed")
        }
        guard let device = MTLCreateSystemDefaultDevice(), let queue = device.makeCommandQueue() else {
            throw LivingPictureFailure(description: "no Metal device")
        }
        let options = MTLCompileOptions()
        options.mathMode = .safe
        options.mathFloatingPointFunctions = .precise
        let library = try device.makeLibrary(source: spec.msl, options: options)
        let names = library.functionNames
        guard let name = names.contains("main_") ? "main_" : names.first, let function = library.makeFunction(name: name) else {
            throw LivingPictureFailure(description: "no kernel function in the picture source")
        }
        let pipeline = try device.makeComputePipelineState(function: function)
        guard pipeline.maxTotalThreadsPerThreadgroup >= Self.workgroupSize else {
            throw LivingPictureFailure(description: "kernel does not fit a workgroup of \(Self.workgroupSize)")
        }
        let length = spec.width * spec.height * 4
        var buffers: [MTLBuffer] = []
        for _ in 0..<Self.bufferCount {
            guard let buffer = device.makeBuffer(length: length, options: .storageModeShared) else {
                throw LivingPictureFailure(description: "cannot allocate a \(length) byte frame")
            }
            buffers.append(buffer)
        }
        self.width = spec.width
        self.height = spec.height
        self.queue = queue
        self.pipeline = pipeline
        self.buffers = buffers
        var slots = spec.params
        slots[0] = UInt32(spec.width * spec.height)
        slots[1] = 0
        slots[3] = UInt32(spec.width)
        slots[4] = UInt32(spec.height)
        slots[5] = 0
        slots[6] = 0
        slots[7] = UInt32(spec.width)
        self.slots = slots
        self.timeSlot = spec.timeSlot
        self.startTime = Float(bitPattern: spec.params[spec.timeSlot])
    }

    func render(time: Float, into index: Int) throws -> (gpu: Double, wall: Double) {
        let buffer = buffers[index % buffers.count]
        slots[timeSlot] = time.bitPattern
        guard let commandBuffer = queue.makeCommandBuffer(), let encoder = commandBuffer.makeComputeCommandEncoder() else {
            throw LivingPictureFailure(description: "cannot create a command buffer")
        }
        encoder.setComputePipelineState(pipeline)
        slots.withUnsafeBytes { encoder.setBytes($0.baseAddress!, length: $0.count, index: 0) }
        encoder.setBuffer(buffer, offset: 0, index: 1)
        var outBytes = UInt32(buffer.length)
        encoder.setBytes(&outBytes, length: MemoryLayout<UInt32>.size, index: 2)
        let count = width * height
        encoder.dispatchThreadgroups(
            MTLSize(width: (count + Self.workgroupSize - 1) / Self.workgroupSize, height: 1, depth: 1),
            threadsPerThreadgroup: MTLSize(width: Self.workgroupSize, height: 1, depth: 1)
        )
        encoder.endEncoding()
        let started = DispatchTime.now().uptimeNanoseconds
        commandBuffer.commit()
        commandBuffer.waitUntilCompleted()
        let wall = Double(DispatchTime.now().uptimeNanoseconds - started) / 1e9
        if commandBuffer.status == .error {
            throw LivingPictureFailure(description: commandBuffer.error?.localizedDescription ?? "command buffer failed")
        }
        return (commandBuffer.gpuEndTime - commandBuffer.gpuStartTime, wall)
    }

    func pixels(_ index: Int) -> UnsafeRawBufferPointer {
        let buffer = buffers[index % buffers.count]
        return UnsafeRawBufferPointer(start: buffer.contents(), count: buffer.length)
    }

    func image(_ index: Int) -> CGImage? {
        let buffer = buffers[index % buffers.count]
        let retained = Unmanaged.passRetained(buffer as AnyObject).toOpaque()
        guard let provider = CGDataProvider(
            dataInfo: retained,
            data: buffer.contents(),
            size: buffer.length,
            releaseData: { info, _, _ in
                if let info { Unmanaged<AnyObject>.fromOpaque(info).release() }
            }
        ) else {
            Unmanaged<AnyObject>.fromOpaque(retained).release()
            return nil
        }
        return CGImage(
            width: width,
            height: height,
            bitsPerComponent: 8,
            bitsPerPixel: 32,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
            provider: provider,
            decode: nil,
            shouldInterpolate: false,
            intent: .defaultIntent
        )
    }
}

final class LivingPictureLoop: @unchecked Sendable {
    private let lock = NSLock()
    private var cancelled = false
    private var presenting = false
    private var held = true

    var isCancelled: Bool { lock.withLock { cancelled } }

    private var isHeld: Bool { lock.withLock { held } }

    func release() { lock.withLock { held = false } }

    func cancel() { lock.withLock { cancelled = true } }

    func presented() { lock.withLock { presenting = false } }

    private func beginPresenting() -> Bool {
        lock.withLock {
            if presenting { return false }
            presenting = true
            return true
        }
    }

    func start(
        spec: LivingPictureSpec,
        present: @escaping @Sendable (CGImage, Bool) -> Void,
        fail: @escaping @Sendable (String) -> Void
    ) {
        let thread = Thread { [self] in
            run(spec: spec, present: present, fail: fail)
        }
        thread.name = "living-picture"
        thread.qualityOfService = .userInitiated
        thread.start()
    }

    private func run(spec: LivingPictureSpec, present: @escaping @Sendable (CGImage, Bool) -> Void, fail: @escaping @Sendable (String) -> Void) {
        let renderer: LivingPictureRenderer
        do {
            renderer = try LivingPictureRenderer(spec: spec)
        } catch {
            if !isCancelled { fail("compile: \(error)") }
            return
        }
        let interval = 1.0 / LivingPicture.framesPerSecond
        var frame = 0
        var clock = 0.0
        var lastTick: UInt64?
        var slowStreak = 0
        var baseline = Double.infinity
        var contended = 0
        var resumeAt: UInt64 = 0
        var scheduled: UInt64 = 0
        while !isCancelled {
            let now = DispatchTime.now().uptimeNanoseconds
            if now < resumeAt {
                Thread.sleep(forTimeInterval: 0.05)
                lastTick = nil
                continue
            }
            guard beginPresenting() else {
                Thread.sleep(forTimeInterval: 0.01)
                continue
            }
            if let lastTick { clock += Double(now - lastTick) / 1e9 }
            lastTick = frame == 0 ? nil : now
            let time = renderer.startTime + Float(clock * LivingPicture.speed)
            let timing: (gpu: Double, wall: Double)
            do {
                timing = try renderer.render(time: time, into: frame)
            } catch {
                presented()
                fail("render: \(error)")
                return
            }
            slowStreak = timing.wall > LivingPicture.slowFrame ? slowStreak + 1 : 0
            if slowStreak >= LivingPicture.slowFramesAllowed {
                presented()
                fail("\(slowStreak) frames over \(Int(LivingPicture.slowFrame * 1000)) ms")
                return
            }
            if timing.gpu > 0 { baseline = min(baseline, timing.gpu) }
            contended = timing.wall > max(baseline * LivingPicture.contentionFactor, baseline + 0.03) ? contended + 1 : 0
            guard let image = renderer.image(frame) else {
                presented()
                fail("cannot wrap the frame as an image")
                return
            }
            if isCancelled {
                presented()
                return
            }
            present(image, frame == 0)
            if frame == 0 {
                while isHeld && !isCancelled { Thread.sleep(forTimeInterval: 0.02) }
                lastTick = DispatchTime.now().uptimeNanoseconds
                scheduled = lastTick ?? 0
            }
            frame += 1
            if contended >= 2 {
                contended = 0
                resumeAt = DispatchTime.now().uptimeNanoseconds + UInt64(LivingPicture.contentionPause * 1e9)
                scheduled = resumeAt
                continue
            }
            let after = DispatchTime.now().uptimeNanoseconds
            scheduled = max(scheduled + UInt64(interval * 1e9), after)
            if scheduled > after { Thread.sleep(forTimeInterval: Double(scheduled - after) / 1e9) }
        }
    }
}

final class LivingPictureTarget: @unchecked Sendable {
    weak var view: LivingPictureNSView?

    init(_ view: LivingPictureNSView) { self.view = view }
}

final class LivingPictureNSView: NSView {
    let taskId: String
    let serverURL: URL
    let size: CGSize
    var placement: PicturePlacement {
        didSet { needsLayout = true }
    }

    private let imageLayer = CALayer()
    private let loop = LivingPictureLoop()
    private var fetch: Task<Void, Never>?
    private var observers: [NSObjectProtocol] = []
    private var appearedAt = Date()
    private var stopped = false
    private var shown = false

    init(taskId: String, serverURL: URL, size: CGSize, placement: PicturePlacement) {
        self.taskId = taskId
        self.serverURL = serverURL
        self.size = size
        self.placement = placement
        super.init(frame: .zero)
        wantsLayer = true
        layer?.backgroundColor = .clear
        imageLayer.magnificationFilter = .nearest
        imageLayer.minificationFilter = .nearest
        imageLayer.contentsGravity = .resize
        imageLayer.opacity = 0
        imageLayer.actions = ["contents": NSNull(), "bounds": NSNull(), "position": NSNull(), "frame": NSNull(), "opacity": NSNull()]
        layer?.addSublayer(imageLayer)
    }

    required init?(coder: NSCoder) { nil }

    override var isFlipped: Bool { true }

    override func hitTest(_ point: NSPoint) -> NSView? { nil }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        guard let window else {
            stop()
            return
        }
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: NSApplication.didHideNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.abandon("app was hidden") }
        })
        observers.append(center.addObserver(forName: NSWindow.didChangeOcclusionStateNotification, object: window, queue: .main) { [weak self, weak window] _ in
            MainActor.assumeIsolated {
                guard let window, !window.occlusionState.contains(.visible) else { return }
                self?.abandon("window is hidden")
            }
        })
        observers.append(center.addObserver(forName: NSWindow.didMiniaturizeNotification, object: window, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.abandon("window minimized") }
        })
        begin()
    }

    override func layout() {
        super.layout()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        imageLayer.frame = pictureRect(in: bounds.size)
        CATransaction.commit()
    }

    private func pictureRect(in view: CGSize) -> CGRect {
        let pixel = max(1, window?.backingScaleFactor ?? 2)
        let scale: CGFloat
        let origin: CGPoint
        if case .fit(let top) = placement, view.height > view.width {
            scale = view.width / size.width
            origin = CGPoint(x: 0, y: top)
        } else {
            scale = max(view.width / size.width, view.height / size.height)
            origin = CGPoint(x: (view.width - size.width * scale) / 2, y: (view.height - size.height * scale) / 2)
        }
        func snap(_ value: CGFloat) -> CGFloat { (value * pixel).rounded() / pixel }
        let minX = snap(origin.x), minY = snap(origin.y)
        let maxX = snap(origin.x + size.width * scale), maxY = snap(origin.y + size.height * scale)
        return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
    }

    private func begin() {
        guard fetch == nil, !stopped else { return }
        if let window, NSApp.isHidden || window.isMiniaturized || !window.occlusionState.contains(.visible) {
            abandon("window is not visible")
            return
        }
        appearedAt = Date()
        let url = serverURL.appending(path: "api/tasks/\(taskId)/picture")
        let expected = size
        let loop = loop
        let target = LivingPictureTarget(self)
        fetch = Task { [weak self] in
            do {
                var request = URLRequest(url: url)
                request.timeoutInterval = 10
                let (data, response) = try await URLSession.shared.data(for: request)
                guard (response as? HTTPURLResponse)?.statusCode == 200 else {
                    throw LivingPictureFailure(description: "picture endpoint answered \((response as? HTTPURLResponse)?.statusCode ?? 0)")
                }
                let spec = try JSONDecoder().decode(LivingPictureSpec.self, from: data)
                guard CGFloat(spec.width) == expected.width, CGFloat(spec.height) == expected.height else {
                    throw LivingPictureFailure(description: "picture is \(spec.width)x\(spec.height), the still is \(Int(expected.width))x\(Int(expected.height))")
                }
                guard !Task.isCancelled else { return }
                loop.start(
                    spec: spec,
                    present: { image, first in
                        DispatchQueue.main.async {
                            loop.presented()
                            MainActor.assumeIsolated { target.view?.show(image, first: first) }
                        }
                    },
                    fail: { reason in
                        DispatchQueue.main.async {
                            MainActor.assumeIsolated { target.view?.abandon(reason) }
                        }
                    }
                )
            } catch {
                guard !Task.isCancelled else { return }
                self?.abandon("fetch: \(error)")
            }
        }
    }

    func show(_ image: CGImage, first: Bool) {
        guard !stopped else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        imageLayer.contents = image
        CATransaction.commit()
        guard first, !shown else { return }
        shown = true
        print("living picture playing \(image.width)x\(image.height) for task \(taskId)")
        let wait = max(0, LivingPicture.stillness - Date().timeIntervalSince(appearedAt))
        DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [weak self] in
            MainActor.assumeIsolated { self?.fade(to: 1, over: LivingPicture.fadeIn) }
        }
    }

    private func fade(to target: Float, over duration: TimeInterval) {
        guard target == 0 || !stopped else { return }
        if target > 0 { loop.release() }
        let animation = CABasicAnimation(keyPath: "opacity")
        animation.fromValue = imageLayer.presentation()?.opacity ?? imageLayer.opacity
        animation.toValue = target
        animation.duration = duration
        animation.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
        imageLayer.opacity = target
        imageLayer.add(animation, forKey: "fade")
    }

    func abandon(_ reason: String) {
        guard !stopped else { return }
        print("living picture stopped: \(reason)")
        stop()
    }

    func stop() {
        guard !stopped else { return }
        stopped = true
        loop.cancel()
        fetch?.cancel()
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        if shown {
            fade(to: 0, over: LivingPicture.fadeOut)
            DispatchQueue.main.asyncAfter(deadline: .now() + LivingPicture.fadeOut + 0.1) { [weak self] in
                MainActor.assumeIsolated { self?.imageLayer.contents = nil }
            }
        } else {
            imageLayer.contents = nil
        }
    }
}

struct LivingPictureView: NSViewRepresentable {
    let taskId: String
    let serverURL: URL
    let size: CGSize
    var placement = PicturePlacement.fill

    func makeNSView(context: Context) -> LivingPictureNSView {
        LivingPictureNSView(taskId: taskId, serverURL: serverURL, size: size, placement: placement)
    }

    func updateNSView(_ view: LivingPictureNSView, context: Context) {
        if view.placement != placement { view.placement = placement }
    }

    static func dismantleNSView(_ view: LivingPictureNSView, coordinator: ()) {
        view.stop()
    }
}
#endif
