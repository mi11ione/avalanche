import Foundation

public enum DashUpdate: Sendable {
    case connected(Bool)
    case snapshot(Snapshot)
    case event(DashEvent)
}

enum DashMessage: Decodable {
    case snapshot(Snapshot)
    case event(DashEvent)
    case other(String)

    enum CodingKeys: String, CodingKey {
        case t, state, event
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(String.self, forKey: .t) {
        case "snapshot": self = .snapshot(try c.decode(Snapshot.self, forKey: .state))
        case "event": self = .event(try c.decode(DashEvent.self, forKey: .event))
        case let other: self = .other(other)
        }
    }
}

public actor DashClient {
    public nonisolated let serverURL: URL
    public nonisolated let updates: AsyncStream<DashUpdate>

    private let continuation: AsyncStream<DashUpdate>.Continuation
    private let session: URLSession
    private var socket: URLSessionWebSocketTask?
    private var loop: Task<Void, Never>?
    private var lastHeard = Date()
    private var stopped = false
    private var connected = false

    public init(serverURL: URL) {
        self.serverURL = serverURL
        let configuration = URLSessionConfiguration.default
        configuration.timeoutIntervalForRequest = 20
        self.session = URLSession(configuration: configuration)
        (updates, continuation) = AsyncStream.makeStream(of: DashUpdate.self, bufferingPolicy: .unbounded)
    }

    public func start() {
        guard loop == nil, !stopped else { return }
        loop = Task { await self.run() }
    }

    public func stop() {
        stopped = true
        loop?.cancel()
        loop = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        session.invalidateAndCancel()
        continuation.finish()
    }

    private func run() async {
        var failures = 0
        while !Task.isCancelled && !stopped {
            let began = Date()
            await connectOnce()
            if Task.isCancelled || stopped { break }
            setConnected(false)
            if Date().timeIntervalSince(began) > 10 { failures = 0 }
            failures += 1
            try? await Task.sleep(for: .seconds(min(0.25 * pow(2, Double(failures - 1)), 2)))
        }
    }

    private func setConnected(_ value: Bool) {
        guard value != connected else { return }
        connected = value
        continuation.yield(.connected(value))
    }

    private func connectOnce() async {
        let task = session.webSocketTask(with: SocketURL.make(serverURL, path: "ws/dash"))
        task.maximumMessageSize = 64 << 20
        socket = task
        lastHeard = Date()
        task.resume()
        let keepalive = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(4))
                await self?.keepAlive(task)
            }
        }
        defer {
            keepalive.cancel()
            if socket === task { socket = nil }
            task.cancel(with: .goingAway, reason: nil)
        }
        let decoder = JSONDecoder()
        do {
            while !Task.isCancelled {
                let frame = try await task.receive()
                lastHeard = Date()
                setConnected(true)
                let data: Data
                switch frame {
                case .string(let text): data = Data(text.utf8)
                case .data(let bytes): data = bytes
                @unknown default: continue
                }
                do {
                    switch try decoder.decode(DashMessage.self, from: data) {
                    case .snapshot(let snapshot): continuation.yield(.snapshot(snapshot))
                    case .event(let event): continuation.yield(.event(event))
                    case .other: break
                    }
                } catch {
                    Trace.warn("dash message not understood: \(error)")
                }
            }
        } catch {
            return
        }
    }

    public func reconnectNow() {
        guard let task = socket, !stopped else { return }
        task.cancel(with: .goingAway, reason: nil)
        task.cancel()
    }

    private func keepAlive(_ task: URLSessionWebSocketTask) {
        guard socket === task else { return }
        if Date().timeIntervalSince(lastHeard) > 15 {
            task.cancel(with: .goingAway, reason: nil)
            task.cancel()
            return
        }
        task.sendPing { [weak self] error in
            guard error == nil else { return }
            Task { await self?.heard(task) }
        }
    }

    private func heard(_ task: URLSessionWebSocketTask) {
        if socket === task { lastHeard = Date() }
    }
}
