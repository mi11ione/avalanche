import Foundation

public enum WorkerEvent: Sendable {
    case connected(deviceId: String, earnedMicros: Micros)
    case disconnected(reason: String)
    case status(DeviceStatus)
    case assigned(ActiveJob)
    case progress(leaseId: String, note: String)
    case finished(leaseId: String, title: String, ok: Bool, error: String?, ms: Double)
    case cancelled(leaseId: String, title: String, reason: String)
    case declined(leaseId: String, title: String, reason: String)
    case settled(Settlement, title: String?)
}

public struct CapsRefresh: Sendable {
    public var gpu: (@Sendable () async -> GpuCaps?)?
    public var llm: (@Sendable () async -> LlmCaps?)?

    public init(gpu: (@Sendable () async -> GpuCaps?)? = nil, llm: (@Sendable () async -> LlmCaps?)? = nil) {
        self.gpu = gpu
        self.llm = llm
    }
}

public actor WorkerClient {
    public nonisolated let serverURL: URL
    public nonisolated let deviceId: String
    public nonisolated let owner: String
    public nonisolated let caps: Capabilities
    public nonisolated let events: AsyncStream<WorkerEvent>

    public static let silenceLimit: TimeInterval = 15
    public static let connectLimit: TimeInterval = 7
    public static let progressInterval: Duration = .milliseconds(400)
    public static let remeasureCheck: Duration = .seconds(2)
    public static let settleAfterFirstJob: TimeInterval = 3
    public static let remeasureWhenIdle: TimeInterval = 45
    public static let capsChangeThreshold = 0.1

    private let executors: [any JobExecutor]
    private let continuation: AsyncStream<WorkerEvent>.Continuation
    private let session: URLSession
    private var conditions: DeviceConditions
    private var lendWhileActive: Bool
    private var onlyWhenCharging: Bool
    private var lastStatus: DeviceStatus?
    private var socket: URLSessionWebSocketTask?
    private var loop: Task<Void, Never>?
    private var current: RunningJob?
    private var titles: [String: String] = [:]
    private var lastHeard = Date()
    private var heardSinceConnect = false
    private var paused = false
    private var stopped = false
    private let refresh: CapsRefresh
    private var advertised: Capabilities
    private var refresher: Task<Void, Never>?
    private var lastActivity = Date()
    private var lastMeasured = Date()
    private var jobsDone = 0
    private var measuredAfterFirstJob = false
    private var measuring = false
    private var idleMeasureDone = false
    private var assignmentsSeen = 0
    private var observedTokPerSec: Double = 0

    private enum Finished: Sendable {
        case success(frame: String?, ms: Double)
        case failure(String, ms: Double)
    }

    private struct RunningJob {
        let assignment: Assignment
        let work: Task<Void, Never>
        let relay: Task<Void, Never>
        let notes: AsyncStream<String>.Continuation
    }

    public init(serverURL: URL, deviceId: String, owner: String, caps: Capabilities, executors: [any JobExecutor], conditions: DeviceConditions, lendWhileActive: Bool, onlyWhenCharging: Bool = false, refresh: CapsRefresh = CapsRefresh()) {
        self.onlyWhenCharging = onlyWhenCharging
        self.serverURL = serverURL
        self.refresh = refresh
        self.advertised = caps
        self.deviceId = deviceId
        self.owner = owner
        self.caps = caps
        self.executors = executors
        self.conditions = conditions
        self.lendWhileActive = lendWhileActive
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 20
        self.session = URLSession(configuration: configuration)
        (events, continuation) = AsyncStream.makeStream(of: WorkerEvent.self, bufferingPolicy: .unbounded)
    }

    public var status: DeviceStatus {
        if paused { return DeviceStatus(state: .away, charging: conditions.charging, battery: conditions.battery) }
        return conditions.status(lendWhileActive: lendWhileActive, busy: current != nil, onlyWhenCharging: onlyWhenCharging)
    }

    public func start() {
        guard loop == nil, !stopped else { return }
        continuation.yield(.status(status))
        lastStatus = status
        loop = Task { await self.run() }
        guard refresh.gpu != nil || refresh.llm != nil else { return }
        refresher = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.remeasureCheck)
                await self?.remeasureIfDue()
            }
        }
    }

    public var advertisedCaps: Capabilities { advertised }

    public var bestObservedTokPerSec: Double? {
        observedTokPerSec > 0 ? (observedTokPerSec * 10).rounded() / 10 : nil
    }

    private func remeasureIfDue() async {
        guard !measuring, !stopped, current == nil, socket != nil else { return }
        let now = Date()
        let idleFor = now.timeIntervalSince(lastActivity)
        let afterFirstJob = jobsDone > 0 && !measuredAfterFirstJob && idleFor >= Self.settleAfterFirstJob
        let idleRound = !idleMeasureDone && idleFor >= Self.remeasureWhenIdle && now.timeIntervalSince(lastMeasured) >= Self.remeasureWhenIdle
        guard afterFirstJob || idleRound else { return }
        measuring = true
        let seen = assignmentsSeen
        let gpu = await refresh.gpu?()
        let llm = current == nil ? await refresh.llm?() : nil
        measuring = false
        lastMeasured = Date()
        if jobsDone > 0 { measuredAfterFirstJob = true }
        guard assignmentsSeen == seen, current == nil, !stopped else { return }
        if idleRound { idleMeasureDone = true }
        var next = advertised
        if let gpu, gpu.score > 0 { next.gpu = gpu }
        if var llm, llm.tokPerSec > 0 {
            llm.tokPerSec = (max(llm.tokPerSec, observedTokPerSec) * 10).rounded() / 10
            next.llm = llm
        }
        advertise(next)
    }

    private func advertise(_ next: Capabilities) {
        guard Self.differs(next, advertised) else { return }
        advertised = next
    }

    static func differs(_ a: Capabilities, _ b: Capabilities) -> Bool {
        func apart(_ x: Double?, _ y: Double?) -> Bool {
            guard let x, let y else { return (x == nil) != (y == nil) }
            return abs(x - y) > capsChangeThreshold * max(abs(y), 1e-9)
        }
        return apart(a.gpu?.score, b.gpu?.score) || apart(a.llm?.tokPerSec, b.llm?.tokPerSec)
    }

    public func stop() {
        stopped = true
        loop?.cancel()
        loop = nil
        refresher?.cancel()
        refresher = nil
        if let current {
            abandon(current)
        }
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        session.invalidateAndCancel()
        continuation.finish()
    }

    public func update(conditions: DeviceConditions, lendWhileActive: Bool, onlyWhenCharging: Bool = false) {
        self.conditions = conditions
        self.lendWhileActive = lendWhileActive
        self.onlyWhenCharging = onlyWhenCharging
        if let job = current, let reason = conditions.awayReason(lendWhileActive: lendWhileActive, onlyWhenCharging: onlyWhenCharging) {
            abandon(job)
            continuation.yield(.cancelled(leaseId: job.assignment.leaseId, title: job.assignment.title, reason: "away · \(reason)"))
        }
        publishStatus()
    }

    private func run() async {
        var failures = 0
        while !Task.isCancelled && !stopped {
            let began = Date()
            let reason = await connectOnce()
            if Task.isCancelled || stopped { break }
            if let job = current {
                abandon(job)
                continuation.yield(.cancelled(leaseId: job.assignment.leaseId, title: job.assignment.title, reason: "connection lost"))
            }
            continuation.yield(.disconnected(reason: reason))
            if Date().timeIntervalSince(began) > 10 { failures = 0 }
            failures += 1
            let delay = min(0.25 * pow(2, Double(failures - 1)), 2)
            try? await Task.sleep(for: .seconds(delay))
        }
    }

    private func connectOnce() async -> String {
        let task = session.webSocketTask(with: SocketURL.make(serverURL, path: "ws/worker"))
        task.maximumMessageSize = 16 << 20
        socket = task
        lastHeard = Date()
        heardSinceConnect = false
        task.resume()
        let state = status
        lastStatus = state
        send(.hello(deviceId: deviceId, owner: owner, caps: advertised, status: state))
        let watchdog = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(2))
                await self?.checkSilence(of: task)
            }
        }
        defer {
            watchdog.cancel()
            if socket === task { socket = nil }
            task.cancel(with: .goingAway, reason: nil)
        }
        do {
            while !Task.isCancelled {
                let message = try await task.receive()
                lastHeard = Date()
                heardSinceConnect = true
                handle(message)
            }
            return "stopped"
        } catch {
            return error.localizedDescription
        }
    }

    private func checkSilence(of task: URLSessionWebSocketTask) {
        let limit = heardSinceConnect ? Self.silenceLimit : Self.connectLimit
        guard socket === task, Date().timeIntervalSince(lastHeard) > limit else { return }
        task.cancel(with: .goingAway, reason: nil)
        task.cancel()
    }

    public func reconnectNow() {
        paused = false
        guard let task = socket, !stopped else { return }
        task.cancel(with: .goingAway, reason: nil)
        task.cancel()
    }

    public func pause() {
        guard !stopped, !paused else { return }
        paused = true
        if let job = current {
            abandon(job)
            continuation.yield(.cancelled(leaseId: job.assignment.leaseId, title: job.assignment.title, reason: "app left the foreground"))
        }
        publishStatus()
    }

    public func resume() {
        guard !stopped, paused else { return }
        paused = false
        publishStatus()
    }

    private func send(_ message: WorkerMessage) {
        guard let frame = Self.encode(message) else { return }
        send(frame: frame)
    }

    private func send(frame: String) {
        socket?.send(.string(frame)) { _ in }
    }

    private nonisolated static func encode(_ message: WorkerMessage) -> String? {
        guard let data = try? JSONEncoder().encode(message) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    private func observe(tokPerSec: Double) {
        observedTokPerSec = max(observedTokPerSec, tokPerSec)
    }

    private func handle(_ frame: URLSessionWebSocketTask.Message) {
        let data: Data
        switch frame {
        case .string(let text): data = Data(text.utf8)
        case .data(let bytes): data = bytes
        @unknown default: return
        }
        let message: ServerMessage
        do {
            message = try JSONDecoder().decode(ServerMessage.self, from: data)
        } catch {
            Trace.warn("worker message not understood: \(error) in \(String(decoding: data.prefix(200), as: UTF8.self))")
            return
        }
        switch message {
        case .ping:
            send(.pong)
        case .welcome(let id, let earned):
            continuation.yield(.connected(deviceId: id, earnedMicros: earned))
        case .assign(let assignment):
            begin(assignment)
        case .cancel(let leaseId, let reason):
            guard let job = current, job.assignment.leaseId == leaseId else { return }
            abandon(job)
            continuation.yield(.cancelled(leaseId: leaseId, title: job.assignment.title, reason: reason))
            publishStatus()
        case .settled(let settlement):
            continuation.yield(.settled(settlement, title: titles[settlement.leaseId]))
        }
    }

    private func begin(_ assignment: Assignment) {
        if let job = current {
            abandon(job)
            continuation.yield(.cancelled(leaseId: job.assignment.leaseId, title: job.assignment.title, reason: "superseded"))
        }
        if titles.count > 200 { titles.removeAll() }
        titles[assignment.leaseId] = assignment.title
        assignmentsSeen += 1
        idleMeasureDone = false
        lastActivity = Date()
        let leaseId = assignment.leaseId
        if let reason = conditions.awayReason(lendWhileActive: lendWhileActive, onlyWhenCharging: onlyWhenCharging) {
            decline(assignment, reason: "device away: \(reason)")
            return
        }
        let kind = assignment.job.kind
        guard let executor = executors.first(where: { $0.kinds.contains(kind) }) else {
            decline(assignment, reason: "no \(kind.rawValue) runner on this device")
            return
        }
        let (notes, noteSink) = AsyncStream.makeStream(of: String.self, bufferingPolicy: .bufferingNewest(1))
        let relay = Task { [weak self] in
            for await note in notes {
                guard let self else { return }
                await self.forward(leaseId: leaseId, note: note)
                try? await Task.sleep(for: Self.progressInterval)
            }
        }
        let context = JobContext(serverURL: serverURL, leaseId: leaseId, progress: { note in noteSink.yield(note) })
        let started = Date()
        let work = Task.detached { [weak self] in
            let finished: Finished
            do {
                var output = try await executor.run(assignment, context: context)
                let ms = Date().timeIntervalSince(started) * 1000
                if output.metrics.ms <= 0 { output.metrics.ms = ms.rounded() }
                let frame = Self.encode(.result(leaseId: leaseId, result: output.result, metrics: output.metrics))
                finished = .success(frame: frame, ms: ms)
                if assignment.job.kind != .gpu, let tokens = output.metrics.tokensOut, output.metrics.ms > 0 {
                    await self?.observe(tokPerSec: Double(tokens) / (output.metrics.ms / 1000))
                }
            } catch {
                let ms = Date().timeIntervalSince(started) * 1000
                finished = .failure(error is CancellationError ? "cancelled" : error.localizedDescription, ms: ms)
            }
            await self?.complete(leaseId: leaseId, finished: finished)
        }
        current = RunningJob(assignment: assignment, work: work, relay: relay, notes: noteSink)
        continuation.yield(.assigned(ActiveJob(leaseId: leaseId, jobId: assignment.jobId, kind: kind, title: assignment.title, note: "", startedAt: started)))
        publishStatus()
    }

    private func decline(_ assignment: Assignment, reason: String) {
        send(.failure(leaseId: assignment.leaseId, error: reason))
        continuation.yield(.declined(leaseId: assignment.leaseId, title: assignment.title, reason: reason))
    }

    private func forward(leaseId: String, note: String) {
        guard current?.assignment.leaseId == leaseId else { return }
        send(.progress(leaseId: leaseId, note: note))
        continuation.yield(.progress(leaseId: leaseId, note: note))
    }

    private func complete(leaseId: String, finished: Finished) {
        guard let job = current, job.assignment.leaseId == leaseId else { return }
        current = nil
        job.notes.finish()
        job.relay.cancel()
        lastActivity = Date()
        switch finished {
        case .success(let frame?, let ms):
            send(frame: frame)
            jobsDone += 1
            continuation.yield(.finished(leaseId: leaseId, title: job.assignment.title, ok: true, error: nil, ms: ms))
        case .success(nil, let ms):
            let message = "could not encode the result"
            send(.failure(leaseId: leaseId, error: message))
            continuation.yield(.finished(leaseId: leaseId, title: job.assignment.title, ok: false, error: message, ms: ms))
        case .failure(let message, let ms):
            send(.failure(leaseId: leaseId, error: message))
            continuation.yield(.finished(leaseId: leaseId, title: job.assignment.title, ok: false, error: message, ms: ms))
        }
        publishStatus()
    }

    private func abandon(_ job: RunningJob) {
        if current?.assignment.leaseId == job.assignment.leaseId { current = nil }
        job.work.cancel()
        job.notes.finish()
        job.relay.cancel()
    }

    private func publishStatus() {
        let state = status
        guard state != lastStatus else { return }
        lastStatus = state
        send(.status(state))
        continuation.yield(.status(state))
    }
}

enum SocketURL {
    static func make(_ server: URL, path: String) -> URL {
        guard var components = URLComponents(url: server, resolvingAgainstBaseURL: false) else { return server }
        let secure = components.scheme == "https" || components.scheme == "wss"
        components.scheme = secure ? "wss" : "ws"
        var base = components.path
        while base.hasSuffix("/") { base.removeLast() }
        components.path = base + "/" + path
        components.query = nil
        components.fragment = nil
        return components.url ?? server
    }
}

enum Trace {
    static func warn(_ text: String) {
        FileHandle.standardError.write(Data("nightshift: \(text)\n".utf8))
    }
}
