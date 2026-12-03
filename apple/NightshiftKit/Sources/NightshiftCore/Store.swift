import Foundation
import Observation
#if os(iOS)
import UIKit
#endif

public struct ActiveJob: Hashable, Sendable {
    public var leaseId: String
    public var jobId: String
    public var kind: JobKind
    public var title: String
    public var note: String
    public var startedAt: Date

    public init(leaseId: String, jobId: String, kind: JobKind, title: String, note: String, startedAt: Date) {
        self.leaseId = leaseId
        self.jobId = jobId
        self.kind = kind
        self.title = title
        self.note = note
        self.startedAt = startedAt
    }
}

public struct WorkerLogLine: Hashable, Sendable, Identifiable {
    public var id: UUID
    public var at: Date
    public var text: String
    public var paidMicros: Micros?

    public init(id: UUID = UUID(), at: Date = Date(), text: String, paidMicros: Micros? = nil) {
        self.id = id
        self.at = at
        self.text = text
        self.paidMicros = paidMicros
    }
}

public struct WorkerState: Sendable {
    public var connected = false
    public var deviceId = ""
    public var caps: Capabilities?
    public var status = DeviceStatus(state: .idle, charging: nil, battery: nil)
    public var currentJob: ActiveJob?
    public var earnedMicros: Micros = 0
    public var jobsAccepted = 0
    public var jobsRejected = 0
    public var lastSettlement: Settlement?
    public var log: [WorkerLogLine] = []
    public var preparing: String?
    public var observedTokPerSec: Double?

    public init() {}
}

public struct CreditPack: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var priceCents: Int
    public var creditMicros: Micros
}

enum StoreKeys {
    static let serverURL = "nightshift.serverURL"
    static let ownerName = "nightshift.ownerName"
    static let handle = "nightshift.handle"
    static let lendWhileActive = "nightshift.lendWhileActive"
    static let onlyWhenCharging = "nightshift.onlyWhenCharging"
    static let remeasureSpeeds = "nightshift.remeasureSpeeds"
    static let lending = "nightshift.lending"
    static let deviceId = "nightshift.deviceId"
}

@MainActor
@Observable
public final class NightshiftStore {
    public var serverURL: URL {
        didSet {
            guard serverURL != oldValue else { return }
            defaults.set(serverURL.absoluteString, forKey: StoreKeys.serverURL)
            scheduleReconnect(dash: true)
        }
    }

    public var ownerName: String {
        didSet {
            guard ownerName != oldValue else { return }
            defaults.set(ownerName, forKey: StoreKeys.ownerName)
            scheduleReconnect(dash: false)
        }
    }

    public var lendWhileActive: Bool {
        didSet {
            guard lendWhileActive != oldValue else { return }
            defaults.set(lendWhileActive, forKey: StoreKeys.lendWhileActive)
            pushConditions()
        }
    }

    public var onlyWhenCharging: Bool {
        didSet {
            guard onlyWhenCharging != oldValue else { return }
            defaults.set(onlyWhenCharging, forKey: StoreKeys.onlyWhenCharging)
            pushConditions()
        }
    }

    public var remeasureSpeeds: Bool {
        didSet {
            guard remeasureSpeeds != oldValue else { return }
            defaults.set(remeasureSpeeds, forKey: StoreKeys.remeasureSpeeds)
        }
    }

    public private(set) var lending = false
    public private(set) var snapshot: Snapshot?
    public private(set) var dashConnected = false
    public private(set) var events: [DashEvent] = []
    public private(set) var worker = WorkerState()

    public static let eventLimit = 100
    public static let logLimit = 50
    public static let reconnectGrace: Duration = .seconds(4)
    public static let staleAfterBackground: TimeInterval = 2

    @ObservationIgnored public var onWorkerEvent: ((WorkerEvent) -> Void)?
    @ObservationIgnored public var onDashUpdate: ((DashUpdate) -> Void)?
    @ObservationIgnored public let deviceId: String
    @ObservationIgnored public let handle: String
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let modulesProvider: @Sendable () async -> [WorkerModule]
    @ObservationIgnored private var started = false
    @ObservationIgnored private var modulesCache: [WorkerModule]?
    @ObservationIgnored private var modulesLoading: Task<[WorkerModule], Never>?
    @ObservationIgnored private var client: WorkerClient?
    @ObservationIgnored private var clientEvents: Task<Void, Never>?
    @ObservationIgnored private var preparation: Task<Void, Never>?
    @ObservationIgnored private var dash: DashClient?
    @ObservationIgnored private var dashUpdates: Task<Void, Never>?
    @ObservationIgnored private var monitor: Task<Void, Never>?
    @ObservationIgnored private var reconnect: Task<Void, Never>?
    @ObservationIgnored private var conditions: DeviceConditions?
    @ObservationIgnored private var everConnected = false
    @ObservationIgnored private var workerGrace: Task<Void, Never>?
    @ObservationIgnored private var dashGrace: Task<Void, Never>?
    @ObservationIgnored private var lifecycle: [NSObjectProtocol] = []
    @ObservationIgnored private var leftForegroundAt: Date?

    public convenience init(defaultServerURL: URL, modules: @escaping @Sendable () async -> [WorkerModule]) {
        self.init(defaultServerURL: defaultServerURL, defaults: .standard, modules: modules)
    }

    public init(defaultServerURL: URL, defaults: UserDefaults, modules: @escaping @Sendable () async -> [WorkerModule]) {
        self.defaults = defaults
        self.modulesProvider = modules
        let storedURL = defaults.string(forKey: StoreKeys.serverURL).flatMap(URL.init(string:))
        self.serverURL = storedURL ?? defaultServerURL
        let handle = defaults.string(forKey: StoreKeys.handle) ?? Handle.generate()
        defaults.set(handle, forKey: StoreKeys.handle)
        self.handle = handle
        self.ownerName = defaults.string(forKey: StoreKeys.ownerName) ?? handle
        self.lendWhileActive = defaults.object(forKey: StoreKeys.lendWhileActive) as? Bool ?? true
        self.onlyWhenCharging = defaults.object(forKey: StoreKeys.onlyWhenCharging) as? Bool ?? false
        self.remeasureSpeeds = ProcessInfo.processInfo.environment["NIGHTSHIFT_REMEASURE"] == "1" || defaults.bool(forKey: StoreKeys.remeasureSpeeds)
        self.lending = defaults.object(forKey: StoreKeys.lending) as? Bool ?? true
        let deviceId = defaults.string(forKey: StoreKeys.deviceId) ?? UUID().uuidString.lowercased()
        defaults.set(deviceId, forKey: StoreKeys.deviceId)
        self.deviceId = deviceId
        worker.deviceId = deviceId
    }

    public var owner: String {
        let trimmed = ownerName.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? handle : trimmed
    }

    public var api: NightshiftAPI {
        NightshiftAPI(serverURL: serverURL)
    }

    public func start() {
        guard !started else { return }
        started = true
        sampleConditions()
        startMonitor()
        watchLifecycle()
        connectDash()
        if lending { beginLending() }
    }

    private func watchLifecycle() {
        #if os(iOS)
        guard lifecycle.isEmpty else { return }
        let center = NotificationCenter.default
        lifecycle.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.leftForeground() }
        })
        lifecycle.append(center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.returnedToForeground() }
        })
        lifecycle.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.becameActive() }
        })
        #endif
    }

    private func leftForeground() {
        leftForegroundAt = Date()
        guard let client else { return }
        Task { [weak self] in
            guard self?.leftForegroundAt != nil else { return }
            await client.pause()
        }
    }

    private func healPause() {
        #if os(iOS)
        guard leftForegroundAt == nil, UIApplication.shared.applicationState == .active, let client else { return }
        Task { await client.resume() }
        #endif
    }

    private func becameActive() {
        if let client { Task { await client.resume() } }
    }

    private func returnedToForeground() {
        let awayFor = leftForegroundAt.map { Date().timeIntervalSince($0) } ?? 0
        leftForegroundAt = nil
        guard started else { return }
        guard awayFor > Self.staleAfterBackground else {
            if let client { Task { await client.resume() } }
            return
        }
        if let client { Task { await client.reconnectNow() } }
        if let dash { Task { await dash.reconnectNow() } }
    }

    public func stop() {
        guard started else { return }
        started = false
        monitor?.cancel()
        monitor = nil
        reconnect?.cancel()
        disconnectDash()
        preparation?.cancel()
        stopWorker()
        DeviceInfo.keepAwake(false)
    }

    public func setLending(_ on: Bool) {
        defaults.set(on, forKey: StoreKeys.lending)
        guard on != lending else { return }
        lending = on
        guard started else { return }
        if on {
            beginLending()
        } else {
            preparation?.cancel()
            preparation = nil
            stopWorker()
            log("stopped lending")
        }
    }

    public func reportPreparing(_ note: String?) {
        if modulesCache == nil || note == nil {
            worker.preparing = note
        }
    }

    public func submitTask(_ prompt: String) async throws -> String {
        try await api.submitTask(prompt)
    }

    public func creditPacks() async throws -> [CreditPack] {
        try await api.creditPacks()
    }

    public func checkoutURL(packId: String) async throws -> URL {
        try await api.checkoutURL(packId: packId)
    }

    public func requestPayout() async throws {
        try await api.requestPayout(deviceId: worker.deviceId.isEmpty ? deviceId : worker.deviceId)
    }

    public var thisDevice: DeviceView? {
        snapshot?.devices.first { $0.id == worker.deviceId }
    }

    private func scheduleReconnect(dash includeDash: Bool) {
        guard started else { return }
        let reconnectDash = includeDash
        reconnect?.cancel()
        reconnect = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled, let self else { return }
            if reconnectDash { self.connectDash() }
            if self.lending { self.beginLending() }
        }
    }

    private func startMonitor() {
        monitor?.cancel()
        monitor = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard let self else { return }
                self.sampleConditions()
                self.healPause()
            }
        }
    }

    private func sampleConditions() {
        let sample = DeviceInfo.conditions()
        guard sample != conditions else { return }
        conditions = sample
        pushConditions()
    }

    private func pushConditions() {
        guard let conditions else { return }
        let lendWhileActive = lendWhileActive
        let onlyWhenCharging = onlyWhenCharging
        if let client {
            Task { await client.update(conditions: conditions, lendWhileActive: lendWhileActive, onlyWhenCharging: onlyWhenCharging) }
        } else {
            worker.status = conditions.status(lendWhileActive: lendWhileActive, busy: false, onlyWhenCharging: onlyWhenCharging)
        }
    }

    private func beginLending() {
        preparation?.cancel()
        preparation = Task { [weak self] in
            guard let self else { return }
            let modules = await self.loadModules()
            guard !Task.isCancelled, self.lending, self.started else { return }
            self.launchWorker(modules: modules)
        }
    }

    private func loadModules() async -> [WorkerModule] {
        if let modulesCache { return modulesCache }
        if let modulesLoading { return await modulesLoading.value }
        if worker.preparing == nil { worker.preparing = "preparing models" }
        let provider = modulesProvider
        let loading = Task.detached { await provider() }
        modulesLoading = loading
        let modules = await loading.value
        modulesCache = modules
        modulesLoading = nil
        worker.preparing = nil
        return modules
    }

    private func launchWorker(modules: [WorkerModule]) {
        stopWorker()
        let caps = DeviceInfo.capabilities(modules: modules)
        let conditions = self.conditions ?? DeviceInfo.conditions()
        self.conditions = conditions
        worker.caps = caps
        worker.deviceId = deviceId
        worker.status = conditions.status(lendWhileActive: lendWhileActive, busy: false, onlyWhenCharging: onlyWhenCharging)
        let client = WorkerClient(
            serverURL: serverURL,
            deviceId: deviceId,
            owner: owner,
            caps: caps,
            executors: modules.flatMap(\.executors),
            conditions: conditions,
            lendWhileActive: lendWhileActive,
            onlyWhenCharging: onlyWhenCharging,
            refresh: remeasureSpeeds ? CapsRefresh(
                gpu: modules.lazy.compactMap(\.measureGpu).first,
                llm: modules.lazy.compactMap(\.measureLlm).first
            ) : CapsRefresh()
        )
        self.client = client
        clientEvents = Task { [weak self] in
            for await event in client.events {
                guard let self else { return }
                self.apply(event)
            }
        }
        Task { await client.start() }
        DeviceInfo.keepAwake(true)
    }

    private func stopWorker() {
        clientEvents?.cancel()
        clientEvents = nil
        if let client {
            Task { await client.stop() }
        }
        client = nil
        workerGrace?.cancel()
        workerGrace = nil
        worker.connected = false
        worker.currentJob = nil
        DeviceInfo.keepAwake(false)
    }

    private func apply(_ event: WorkerEvent) {
        defer { onWorkerEvent?(event) }
        switch event {
        case .connected(let id, let earned):
            workerGrace?.cancel()
            workerGrace = nil
            worker.connected = true
            if !id.isEmpty { worker.deviceId = id }
            worker.earnedMicros = earned
            if !everConnected {
                everConnected = true
                log("joined the pool as \(owner)")
            }
        case .disconnected:
            workerGrace?.cancel()
            workerGrace = Task { [weak self] in
                try? await Task.sleep(for: Self.reconnectGrace)
                guard !Task.isCancelled, let self else { return }
                self.worker.connected = false
            }
        case .status(let status):
            worker.status = status
        case .assigned(let job):
            worker.currentJob = job
        case .progress(let leaseId, let note):
            if worker.currentJob?.leaseId == leaseId {
                worker.currentJob?.note = note
            }
        case .finished(let leaseId, let title, let ok, let error, _):
            if worker.currentJob?.leaseId == leaseId { worker.currentJob = nil }
            if !ok { log("failed · \(title) · \(error ?? "error")") }
            if ok, let client {
                Task { [weak self] in
                    guard let best = await client.bestObservedTokPerSec, let self, best != self.worker.observedTokPerSec else { return }
                    self.worker.observedTokPerSec = best
                }
            }
        case .cancelled(let leaseId, let title, let reason):
            if worker.currentJob?.leaseId == leaseId { worker.currentJob = nil }
            log("cancelled · \(title) · \(reason)")
        case .declined(_, let title, let reason):
            log("declined · \(title) · \(reason)")
        case .settled(let settlement, let title):
            worker.lastSettlement = settlement
            worker.earnedMicros = settlement.earnedMicros
            if settlement.accepted {
                worker.jobsAccepted += 1
                log("verified · \(title ?? "job") · \(Money.signed(settlement.paidMicros))", paid: settlement.paidMicros)
            } else {
                worker.jobsRejected += 1
                log("rejected · \(settlement.detail)")
            }
        }
    }

    private func log(_ text: String, paid: Micros? = nil) {
        worker.log.insert(WorkerLogLine(text: text, paidMicros: paid), at: 0)
        if worker.log.count > Self.logLimit {
            worker.log.removeLast(worker.log.count - Self.logLimit)
        }
    }

    private func connectDash() {
        disconnectDash()
        let dash = DashClient(serverURL: serverURL)
        self.dash = dash
        dashUpdates = Task { [weak self] in
            for await update in dash.updates {
                guard let self else { return }
                self.apply(update)
            }
        }
        Task { await dash.start() }
    }

    private func disconnectDash() {
        dashUpdates?.cancel()
        dashUpdates = nil
        if let dash {
            Task { await dash.stop() }
        }
        dash = nil
        dashGrace?.cancel()
        dashGrace = nil
        dashConnected = false
    }

    private func apply(_ update: DashUpdate) {
        defer { onDashUpdate?(update) }
        switch update {
        case .connected(let value):
            dashGrace?.cancel()
            dashGrace = nil
            if value {
                dashConnected = true
            } else {
                dashGrace = Task { [weak self] in
                    try? await Task.sleep(for: Self.reconnectGrace)
                    guard !Task.isCancelled, let self else { return }
                    self.dashConnected = false
                }
            }
        case .snapshot(let state):
            snapshot = state
            if let device = state.devices.first(where: { $0.id == worker.deviceId }) {
                worker.jobsAccepted = max(worker.jobsAccepted, device.jobsAccepted)
                worker.jobsRejected = max(worker.jobsRejected, device.jobsRejected)
            }
        case .event(let event):
            events.insert(event, at: 0)
            if events.count > Self.eventLimit {
                events.removeLast(events.count - Self.eventLimit)
            }
        }
    }
}
