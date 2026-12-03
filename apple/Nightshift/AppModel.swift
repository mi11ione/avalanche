import Foundation
import Observation
import NightshiftCore
import NightshiftSky
import NightshiftGPU
import NightshiftLLM

struct CurrentWork: Equatable {
    var kind: JobKind
    var title: String
    var note: String
}

struct WorkLogItem: Identifiable, Equatable {
    var id: String
    var at: Date
    var text: String
    var paidMicros: Micros?
}

struct StarCheck: Equatable {
    var text: String
    var at: Date
}

struct StarGain: Equatable {
    var micros: Micros
    var at: Date
}

struct LocalWorker: Equatable {
    var connected: Bool
    var deviceId: String
    var status: DeviceStatus
    var current: CurrentWork?
    var earnedMicros: Micros
    var jobsAccepted: Int
    var preparing: String?
    var log: [WorkLogItem]
    var lastSettlement: Settlement?
}

@MainActor
final class PrepareRelay {
    weak var store: NightshiftStore?

    func report(_ text: String?) {
        store?.reportPreparing(text)
    }
}

enum Preferences {
    static var defaultServerURL: URL {
        let raw = Bundle.main.object(forInfoDictionaryKey: "NightshiftServerURL") as? String
        return URL(string: raw ?? "") ?? URL(string: "http://localhost:8790")!
    }
}

@MainActor
@Observable
final class AppModel {
    let store: NightshiftStore
    let relay: PrepareRelay
    let pictures = PictureStore()
    var fixture: FixtureWorld?

    private(set) var pulses: [SkyPulse] = []
    private(set) var energy: Float = 0
    var focusedTaskId: String?
    var dismissedTaskId: String?
    var submitting = false
    var submitError: String?
    var showJoin = false
    var showDetail = false
    var showPacks = false
    var askDraft = ""
    private(set) var gains: [String: StarGain] = [:]
    private(set) var spotlights: [String: Date] = [:]
    private(set) var checks: [String: StarCheck] = [:]

    static let spotlightSeconds: TimeInterval = 4.5

    static let stagePrompt = "Will we see the northern lights from Kaamos Lodge in Aavasaksa, Lapland, this Saturday night? We are there Friday and Saturday."

    @ObservationIgnored private var lastTick = Date()
    @ObservationIgnored private var lastServerNow: Double = 0
    @ObservationIgnored private(set) var serverSkewMs: Double = 0
    @ObservationIgnored private var started = false
    @ObservationIgnored private var lastEarned: [String: Micros] = [:]
    @ObservationIgnored private var lastJob: [String: String] = [:]

    init(fixture: FixtureWorld? = nil) {
        let relay = PrepareRelay()
        self.relay = relay
        self.fixture = fixture
        store = NightshiftStore(defaultServerURL: Preferences.defaultServerURL, modules: {
            let progress: @Sendable (String) -> Void = { text in
                Task { @MainActor in relay.report(text) }
            }
            return [await makeGPUWorker(), await makeLLMWorker(progress: progress)].compactMap { $0 }
        })
        relay.store = store
        store.onDashUpdate = { [weak self] update in
            guard case .event(let event) = update else { return }
            self?.ingest(event)
        }
        let store = store
        pictures.source = { [weak self] in
            if let tiles = self?.fixture?.tiles { return .fixture(tiles) }
            return .server(store.serverURL)
        }
    }

    func start() {
        guard !started else { return }
        started = true
        if fixture == nil {
            store.start()
        }
        Task { [weak self] in
            while let self {
                self.tick()
                try? await Task.sleep(for: .milliseconds(80))
            }
        }
    }

    var isFixture: Bool { fixture != nil }

    var snapshot: Snapshot? { fixture?.snapshot ?? store.snapshot }

    var events: [DashEvent] { fixture?.events ?? store.events }

    var connected: Bool { fixture != nil || store.dashConnected }

    var lending: Bool { fixture?.lending ?? store.lending }

    var worker: LocalWorker {
        if let fixture { return fixture.worker }
        let w = store.worker
        return LocalWorker(
            connected: w.connected,
            deviceId: w.deviceId,
            status: w.status,
            current: w.currentJob.map { CurrentWork(kind: $0.kind, title: $0.title, note: $0.note) },
            earnedMicros: w.earnedMicros,
            jobsAccepted: w.jobsAccepted,
            preparing: w.preparing,
            log: w.log.map { WorkLogItem(id: $0.id.uuidString, at: $0.at, text: $0.text, paidMicros: $0.paidMicros) },
            lastSettlement: w.lastSettlement
        )
    }

    var selfId: String { fixture?.worker.deviceId ?? store.worker.deviceId }

    var thisDevice: DeviceView? {
        let id = selfId
        guard !id.isEmpty else { return nil }
        return snapshot?.devices.first { $0.id == id }
    }

    var tasksNewestFirst: [TaskView] {
        (snapshot?.tasks ?? []).sorted { $0.createdAt > $1.createdAt }
    }

    var newestTask: TaskView? { tasksNewestFirst.first }

    var stageTask: TaskView? {
        let tasks = tasksNewestFirst
        if let id = focusedTaskId { return tasks.first { $0.id == id } }
        guard let newest = tasks.first, newest.id != dismissedTaskId else { return nil }
        return newest
    }

    func dismissTask() {
        if let task = stageTask { dismissedTaskId = task.id }
        focusedTaskId = nil
        showDetail = false
    }

    func stepTask(_ delta: Int) {
        let tasks = tasksNewestFirst
        guard !tasks.isEmpty else { return }
        let currentIndex = stageTask.flatMap { t in tasks.firstIndex { $0.id == t.id } } ?? (delta > 0 ? -1 : tasks.count)
        let next = min(max(currentIndex + delta, 0), tasks.count - 1)
        focusedTaskId = tasks[next].id
        dismissedTaskId = nil
    }

    func device(_ id: String) -> DeviceView? {
        snapshot?.devices.first { $0.id == id }
    }

    func job(_ id: String) -> JobView? {
        for task in snapshot?.tasks ?? [] {
            if let job = task.jobs.first(where: { $0.id == id }) { return job }
        }
        return nil
    }

    func doingLine(for device: DeviceView) -> String? {
        guard let jobId = device.currentJobId, let job = job(jobId) else { return nil }
        let attempt = job.attempts.last { $0.deviceId == device.id }
        if let note = attempt?.note, !note.isEmpty { return note }
        return job.title
    }

    var skyScene: SkyScene {
        SkyScene(nodes: skyNodes, pulses: pulses, energy: energy, thinking: thinking)
    }

    func skyScene(calm: [CGRect], clear: [CGRect] = [], in size: CGSize? = nil, hideSelf: Bool = false, starsOnly: Bool = false) -> SkyScene {
        if starsOnly {
            return SkyScene(nodes: [], pulses: [], energy: 0, thinking: false, calmZones: Array(calm.prefix(8)))
        }
        var nodes = hideSelf ? skyNodes.filter { !$0.isSelf } : skyNodes
        if let size, size.width > 200, size.height > 200, !clear.isEmpty {
            let zones = clear.map { CGRect(x: $0.minX * size.width, y: $0.minY * size.height, width: $0.width * size.width, height: $0.height * size.height) }
            for _ in 0..<3 {
                let positions = SkyLayout.positions(for: nodes, in: size)
                let hidden = Set(nodes.filter { node in
                    guard !node.isSelf, let point = positions[node.id] else { return false }
                    return zones.contains { $0.insetBy(dx: -14, dy: -14).contains(point) }
                }.map(\.id))
                if hidden.isEmpty { break }
                nodes.removeAll { hidden.contains($0.id) }
            }
        }
        return SkyScene(nodes: nodes, pulses: pulses, energy: energy, thinking: thinking, calmZones: Array(calm.prefix(8)))
    }

    var handle: String { store.handle }

    var skyNodes: [SkyNode] {
        let me = selfId
        return (snapshot?.devices ?? []).map { device in
            SkyNode(
                id: device.id,
                kind: SkyNodeKind(rawValue: device.caps.kind.rawValue) ?? .web,
                online: device.online,
                activity: device.currentJobId == nil ? 0.05 : 1,
                isSelf: !me.isEmpty && device.id == me
            )
        }
    }

    var thinking: Bool {
        guard let state = newestTask?.state else { return false }
        return state == .planning || state == .synthesizing
    }

    private var targetEnergy: Float {
        if let forced = fixture?.forcedEnergy { return forced }
        let online = (snapshot?.devices ?? []).filter(\.online)
        guard !online.isEmpty else { return 0 }
        let busy = online.filter { $0.currentJobId != nil }.count
        return Float(busy) / Float(online.count)
    }

    private func tick() {
        let now = Date()
        let dt = now.timeIntervalSince(lastTick)
        lastTick = now

        let target = targetEnergy
        let blend = Float(1 - exp(-dt / 1.8))
        let next = energy + (target - energy) * blend
        if abs(next - energy) > 0.0005 || (energy != target && abs(target - next) < 0.0005) {
            energy = abs(target - next) < 0.0005 ? target : next
        }

        if pulses.contains(where: { now.timeIntervalSince($0.at) > 9 }) {
            pulses.removeAll { now.timeIntervalSince($0.at) > 9 }
        }

        if let serverNow = snapshot?.now, serverNow != lastServerNow {
            lastServerNow = serverNow
            serverSkewMs = serverNow - now.timeIntervalSince1970 * 1000
        }

        fixture?.advance(model: self, now: now)
        trackGains(now: now)
        pictures.sync(stagePicture, now: now)
    }

    private func trackGains(now: Date) {
        for device in snapshot?.devices ?? [] {
            if let before = lastEarned[device.id], device.earnedMicros > before {
                let running = gains[device.id].map { now.timeIntervalSince($0.at) < 1.2 ? $0.micros : 0 } ?? 0
                gains[device.id] = StarGain(micros: running + device.earnedMicros - before, at: now)
            }
            if lastEarned[device.id] != device.earnedMicros { lastEarned[device.id] = device.earnedMicros }
            let job = device.online ? device.currentJobId ?? "" : ""
            if lastJob[device.id] != job {
                if let before = lastJob[device.id], !before.isEmpty, let done = self.job(before), done.state == .accepted {
                    let partner = done.attempts.first { $0.state == .accepted && $0.deviceId != device.id }
                    let text: String
                    if done.kind == .gpu {
                        text = partner.flatMap { self.device($0.deviceId)?.caps.name }.map { "✓ matched \($0)" } ?? "✓ accepted"
                    } else {
                        text = "✓ quote checked"
                    }
                    checks[device.id] = StarCheck(text: text, at: now)
                }
                lastJob[device.id] = job
                if !job.isEmpty { spotlights[device.id] = now }
            }
            if let gain = gains[device.id], gain.at == now { spotlights[device.id] = now }
        }
        if checks.contains(where: { now.timeIntervalSince($0.value.at) > 1.3 }) {
            checks = checks.filter { now.timeIntervalSince($0.value.at) <= 1.3 }
        }
        if spotlights.contains(where: { now.timeIntervalSince($0.value) > Self.spotlightSeconds }) {
            spotlights = spotlights.filter { now.timeIntervalSince($0.value) <= Self.spotlightSeconds }
        }
        if gains.contains(where: { now.timeIntervalSince($0.value.at) > 3.2 }) {
            gains = gains.filter { now.timeIntervalSince($0.value.at) <= 3.2 }
        }
    }

    var stageOpen: Bool {
        guard let state = stageTask?.state else { return false }
        return state != .done && state != .failed
    }

    func recallStagePrompt() {
        showJoin = false
        showDetail = false
        askDraft = Self.stagePrompt
    }

    func beginQuestion(_ typed: String = "") {
        if stageTask != nil { dismissTask() }
        showPacks = false
        askDraft += typed
    }

    func advanceShow() {
        if showJoin {
            showJoin = false
            return
        }
        guard !stageOpen, !submitting else { return }
        showDetail = false
        showPacks = false
        askDraft = ""
        Task { _ = await submit(Self.stagePrompt) }
    }

    func reopenJoin() {
        showDetail = false
        showJoin = true
    }

    func toggleDetail() {
        guard stageTask?.state == .done else { return }
        showJoin = false
        showDetail.toggle()
    }

    var stagePicture: PicturePlan? {
        guard let task = stageTask else { return nil }
        return PicturePlan.make(task: task, devices: snapshot?.devices ?? [], selfId: selfId)
    }

    func guaranteedTier(_ task: TaskView) -> (name: String, micros: Micros)? {
        var micros: Micros = 0
        var name: String?
        for job in task.jobs where job.state == .accepted {
            let winners = job.attempts.filter { $0.state == .accepted }
            let clouds = winners.compactMap { device($0.deviceId) }.filter { $0.caps.kind == .cloud }
            guard !clouds.isEmpty else { continue }
            let perProvider = Int((Double(job.priceMicros) * providerShare).rounded(.down)) / max(1, winners.count)
            micros += perProvider * clouds.count
            name = name ?? clouds.first?.caps.name
        }
        guard micros > 0, let name else { return nil }
        return (name, micros)
    }

    func readable(_ text: String) -> String {
        Words.readable(text, devices: snapshot?.devices ?? [])
    }

    var serverNowMs: Double { Clock.nowMs + serverSkewMs }

    private func ingest(_ event: DashEvent) {
        guard fixture == nil, let pulse = Self.pulse(for: event, at: Date()) else { return }
        pulses.append(pulse)
    }

    static func pulse(for event: DashEvent, at date: Date) -> SkyPulse? {
        guard let nodeId = event.deviceId else { return nil }
        let kind: SkyPulseKind
        switch event.type {
        case "job.assigned": kind = .assigned
        case "job.accepted": kind = .accepted
        case "job.rejected": kind = .rejected
        case "paid": kind = .paid
        case "device.joined": kind = .joined
        case "device.left": kind = .left
        default: return nil
        }
        return SkyPulse(id: UUID().uuidString, nodeId: nodeId, kind: kind, at: date)
    }

    func emitFixturePulse(_ pulse: SkyPulse) {
        pulses.append(pulse)
    }

    func setLending(_ on: Bool) {
        if fixture != nil { fixture?.lending = on; return }
        store.setLending(on)
    }

    func toggleLending() { setLending(!lending) }

    func submit(_ prompt: String) async -> Bool {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !submitting else { return false }
        showDetail = false
        if fixture != nil {
            focusedTaskId = newestTask?.id
            dismissedTaskId = nil
            return true
        }
        submitting = true
        submitError = nil
        defer { submitting = false }
        do {
            let id = try await store.submitTask(trimmed)
            focusedTaskId = id.isEmpty ? nil : id
            dismissedTaskId = nil
            return true
        } catch {
            submitError = Self.describe(error)
            return false
        }
    }

    func creditPacks() async throws -> [CreditPack] {
        if let fixture { return fixture.packs }
        return try await store.creditPacks()
    }

    func checkoutURL(packId: String) async throws -> URL {
        if fixture != nil { return URL(string: "https://www.creem.io")! }
        return try await store.checkoutURL(packId: packId)
    }

    var serverURLText: String { store.serverURL.absoluteString }

    func applyServerURL(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: trimmed), url.scheme != nil, url.host() != nil else { return }
        guard url != store.serverURL else { return }
        store.serverURL = url
    }

    var ownerName: String {
        get { store.ownerName }
        set { store.ownerName = newValue }
    }

    var onlyWhenCharging: Bool {
        get { store.onlyWhenCharging }
        set { store.onlyWhenCharging = newValue }
    }

    var lendWhileActive: Bool {
        get { store.lendWhileActive }
        set { store.lendWhileActive = newValue }
    }

    var joinURL: String? {
        guard let base = snapshot?.publicUrl, !base.isEmpty else { return nil }
        return base.hasSuffix("/") ? base + "join" : base + "/join"
    }

    static func describe(_ error: Error) -> String {
        if let url = error as? URLError {
            switch url.code {
            case .cannotConnectToHost, .cannotFindHost, .notConnectedToInternet, .networkConnectionLost:
                return "the coordinator is not reachable"
            case .timedOut: return "the coordinator did not answer in time"
            default: return url.localizedDescription.lowercased()
            }
        }
        return error.localizedDescription
    }
}
