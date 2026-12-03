import Foundation
import CoreGraphics
import ImageIO
import Observation
import NightshiftCore
import NightshiftSky

struct FixtureTiles: @unchecked Sendable {
    let image: CGImage

    func result(for key: TileKey) throws -> Data {
        var pixels = [UInt8](repeating: 0, count: key.w * key.h * 4)
        let drawn: Bool = pixels.withUnsafeMutableBytes { buffer in
            guard let context = CGContext(
                data: buffer.baseAddress,
                width: key.w,
                height: key.h,
                bitsPerComponent: 8,
                bytesPerRow: key.w * 4,
                space: TileDecoder.colorSpace,
                bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
            ) else { return false }
            context.interpolationQuality = .none
            context.draw(image, in: CGRect(x: -key.x0, y: -(key.height - key.y0 - key.h), width: key.width, height: key.height))
            return true
        }
        guard drawn else { throw TileError(message: "could not cut fixture tile \(key.key)") }
        for index in stride(from: 3, to: pixels.count, by: 4) { pixels[index] = 255 }
        return try JSONEncoder().encode(GpuResult(b64: Data(pixels).base64EncodedString()))
    }

    func png(for key: TileKey) throws -> Data {
        let cut = CGRect(x: key.x0, y: key.y0, width: key.w, height: key.h)
        let data = NSMutableData()
        guard let piece = image.cropping(to: cut),
              let destination = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil) else {
            throw TileError(message: "could not cut fixture tile \(key.key)")
        }
        CGImageDestinationAddImage(destination, piece, nil)
        guard CGImageDestinationFinalize(destination) else { throw TileError(message: "could not encode fixture tile \(key.key)") }
        return data as Data
    }

    static func load(path: String) -> FixtureTiles? {
        let url = URL(fileURLWithPath: (path as NSString).expandingTildeInPath)
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            print("fixture render: cannot read \(url.path)")
            return nil
        }
        return FixtureTiles(image: image)
    }
}

struct FixtureRender {
    struct Tile {
        var jobId: String
        var key: TileKey
        var devices: [String]
        var start: Double
        var submit: Double
        var land: Double

        func stage(at t: Double) -> Int {
            if t >= land { return 3 }
            if t >= submit { return 2 }
            if t >= start { return 1 }
            return 0
        }
    }

    static let taskId = "t_sky"
    static let tilePrice: Micros = 5

    var tiles: [Tile]
    var lead: Double
    var hold: Double?
    var began: Date
    var baseEarned: [String: Micros]
    var baseBalance: Micros
    var baseAccepted: Int
    var baseCost: TaskCost
    var createdAt: Double
    var lastStages: [String: Int] = [:]
    var lastSignature = -1

    var lastLand: Double { tiles.map(\.land).max() ?? 0 }
    var synthesizingAt: Double { lastLand + 0.5 }
    var doneAt: Double { lastLand + 2.2 }

    func clock(_ now: Date) -> Double {
        if let hold { return hold }
        return now.timeIntervalSince(began) - lead
    }

    static func order(width: Int, height: Int, tilesX: Int, tilesY: Int) -> [TileKey] {
        func spans(_ total: Int, _ count: Int) -> [(Int, Int)] {
            (0..<count).map { i in
                let start = i * total / count
                let end = (i + 1) * total / count
                return (start, end - start)
            }
        }
        var keys: [(TileKey, Double)] = []
        let diagonal = hypot(Double(width), Double(height))
        var index = 0
        for (y0, h) in spans(height, tilesY) {
            for (x0, w) in spans(width, tilesX) {
                let key = TileKey(name: "sky", width: width, height: height, x0: x0, y0: y0, w: w, h: h)
                let dx = (Double(x0) + Double(w) / 2 - Double(width) * 0.5) / diagonal
                let dy = (Double(y0) + Double(h) / 2 - Double(height) * 0.36) / diagonal
                var state = UInt64(index + 1) &* 0x9E37_79B9_7F4A_7C15
                let jitter = Double(FixtureRandom.next(&state) % 1000) / 1000 * 0.035
                let swirl = ((atan2(dy, dx) / (2 * .pi) + 0.5).truncatingRemainder(dividingBy: 1)) * 0.02
                keys.append((key, hypot(dx * 0.85, dy * 1.25) + jitter + swirl))
                index += 1
            }
        }
        return keys.sorted { $0.1 < $1.1 }.map(\.0)
    }

    static func schedule(keys: [TileKey], devices: [DeviceView], phoneId: String) -> [Tile] {
        var free: [String: Double] = [:]
        var score: [String: Double] = [:]
        for (offset, device) in devices.enumerated() {
            free[device.id] = Double(offset % 5) * 0.12
            score[device.id] = device.caps.gpu?.score ?? 1
        }
        var random = UInt64(20261205)
        let centre = keys.first { key in
            let cx = Double(key.width) * 0.5, cy = Double(key.height) * 0.47
            return Double(key.x0) <= cx && cx < Double(key.x0 + key.w) && Double(key.y0) <= cy && cy < Double(key.y0 + key.h)
        }
        func earliest(excluding: Set<String>) -> String? {
            free.filter { !excluding.contains($0.key) }.min { a, b in
                if abs(a.value - b.value) > 0.001 { return a.value < b.value }
                return (score[a.key] ?? 0) > (score[b.key] ?? 0)
            }?.key
        }
        var tiles: [Tile] = []
        for (index, key) in keys.enumerated() {
            var pair: [String] = []
            if key == centre, free[phoneId] != nil { pair.append(phoneId) }
            while pair.count < 2, let next = earliest(excluding: Set(pair)) { pair.append(next) }
            guard pair.count == 2 else { break }
            let start = max(free[pair[0]] ?? 0, free[pair[1]] ?? 0)
            let slowest = min(score[pair[0]] ?? 1, score[pair[1]] ?? 1)
            let jitter = 0.85 + Double(FixtureRandom.next(&random) % 1000) / 1000 * 0.35
            let duration = (0.5 + 2.4 / (slowest + 0.6).squareRoot()) * jitter
            let submit = start + duration
            let land = submit + 0.3 + Double(FixtureRandom.next(&random) % 1000) / 1000 * 0.25
            for id in pair { free[id] = submit + 0.08 }
            tiles.append(Tile(jobId: "j_tile_\(index)", key: key, devices: pair, start: start, submit: submit, land: land))
        }
        return tiles
    }
}

enum FixtureRandom {
    static func next(_ state: inout UInt64) -> UInt64 {
        state = state &+ 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

@MainActor
@Observable
final class FixtureWorld {
    var snapshot: Snapshot
    var events: [DashEvent] = []
    var lending = true
    var worker: LocalWorker
    var packs: [CreditPack]
    @ObservationIgnored var forcedEnergy: Float?
    @ObservationIgnored var tiles: FixtureTiles?
    @ObservationIgnored var render: FixtureRender?
    @ObservationIgnored private var nextPulse = Date()

    init(snapshot: Snapshot, worker: LocalWorker, packs: [CreditPack]) {
        self.snapshot = snapshot
        self.worker = worker
        self.packs = packs
    }

    func advance(model: AppModel, now: Date) {
        #if DEBUG
        if render != nil { playRender(model: model, now: now) }
        #endif
        guard now >= nextPulse else { return }
        nextPulse = now.addingTimeInterval(Double.random(in: 1.4...3.2))
        let online = snapshot.devices.filter(\.online)
        guard let device = online.randomElement() else { return }
        let kinds: [SkyPulseKind] = device.currentJobId == nil ? [.paid, .accepted] : [.assigned, .accepted, .paid]
        model.emitFixturePulse(SkyPulse(id: UUID().uuidString, nodeId: device.id, kind: kinds.randomElement() ?? .assigned, at: now))
    }

    static func launchArguments() -> Set<String> {
        Set(ProcessInfo.processInfo.arguments)
    }

    static func load(compactSelf: Bool) -> FixtureWorld? {
        #if DEBUG
        let args = launchArguments()
        guard args.contains("--fixture") || args.contains("--fixture-render") else { return nil }
        let decoder = JSONDecoder()
        guard var snapshot = try? decoder.decode(Snapshot.self, from: Data(FixtureJSON.snapshot.utf8)) else {
            if let error = Result(catching: { try decoder.decode(Snapshot.self, from: Data(FixtureJSON.snapshot.utf8)) }).failureDescription {
                print("fixture decode failed: \(error)")
            }
            return nil
        }
        let shift = Clock.nowMs - snapshot.now
        snapshot.now += shift
        for i in snapshot.tasks.indices {
            snapshot.tasks[i].createdAt += shift
            snapshot.tasks[i].finishedAt = snapshot.tasks[i].finishedAt.map { $0 + shift }
            for n in snapshot.tasks[i].notes.indices { snapshot.tasks[i].notes[n].t += shift }
            for j in snapshot.tasks[i].jobs.indices {
                for a in snapshot.tasks[i].jobs[j].attempts.indices { snapshot.tasks[i].jobs[j].attempts[a].startedAt += shift }
            }
        }
        if args.contains("--fixture-empty") { snapshot.tasks = [] }
        if args.contains("--fixture-done") { snapshot.tasks.removeAll { $0.state != .done } }
        let packs = (try? decoder.decode([CreditPack].self, from: Data(FixtureJSON.packs.utf8))) ?? []
        let selfId = compactSelf ? "d_ip1" : "d_self"
        let settlement = try? decoder.decode(Settlement.self, from: Data(FixtureJSON.settlement.utf8))
        let worker = LocalWorker(
            connected: true,
            deviceId: selfId,
            status: DeviceStatus(state: .busy, charging: true, battery: 0.84),
            current: compactSelf
                ? CurrentWork(kind: .gpu, title: "Paths 10–15M", note: "running 5M paths")
                : CurrentWork(kind: .gpu, title: "Paths 10–15M", note: "running 5M paths"),
            earnedMicros: compactSelf ? 12_640 : 41_280,
            jobsAccepted: compactSelf ? 17 : 52,
            preparing: args.contains("--fixture-preparing") ? "preparing the on-device model" : nil,
            log: [
                WorkLogItem(id: "l1", at: Date().addingTimeInterval(-14), text: "verified · Paths 0–5M · +$0.00064", paidMicros: 640),
                WorkLogItem(id: "l2", at: Date().addingTimeInterval(-58), text: "verified · Spot price on kraken.com · +$0.00096", paidMicros: 960),
                WorkLogItem(id: "l3", at: Date().addingTimeInterval(-131), text: "verified · Read hetzner.com pricing · +$0.00096", paidMicros: 960),
                WorkLogItem(id: "l4", at: Date().addingTimeInterval(-260), text: "joined the pool as mika", paidMicros: nil),
            ],
            lastSettlement: settlement
        )
        if args.contains("--fixture-idle") {
            var idle = worker
            idle.current = nil
            idle.status = DeviceStatus(state: .idle, charging: true, battery: 0.91)
            return FixtureWorld(snapshot: snapshot, worker: idle, packs: packs)
        }
        let world = FixtureWorld(snapshot: snapshot, worker: worker, packs: packs)
        if let flag = ProcessInfo.processInfo.arguments.firstIndex(of: "--fixture-energy"), flag + 1 < ProcessInfo.processInfo.arguments.count {
            world.forcedEnergy = Float(ProcessInfo.processInfo.arguments[flag + 1])
        }
        let ordered = ProcessInfo.processInfo.arguments
        if let flag = ordered.firstIndex(of: "--fixture-render") {
            let given = flag + 1 < ordered.count && !ordered[flag + 1].hasPrefix("-") ? ordered[flag + 1] : nil
            let path = given ?? ProcessInfo.processInfo.environment["NIGHTSHIFT_FIXTURE_SKY"] ?? ""
            var hold: Double?
            if let at = ordered.firstIndex(of: "--fixture-render-at"), at + 1 < ordered.count { hold = Double(ordered[at + 1]) }
            if let tiles = FixtureTiles.load(path: path) {
                world.setUpRender(tiles: tiles, hold: hold, selfId: selfId)
            }
        }
        return world
        #else
        return nil
        #endif
    }
}

private extension Result where Failure == Error {
    var failureDescription: String? {
        if case .failure(let error) = self { return String(describing: error) }
        return nil
    }
}

#if DEBUG
extension FixtureWorld {
    private static func decode<T: Decodable>(_ object: Any) -> T? {
        guard let data = try? JSONSerialization.data(withJSONObject: object) else { return nil }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            print("fixture render decode failed: \(error)")
            return nil
        }
    }

    func setUpRender(tiles: FixtureTiles, hold: Double?, selfId: String) {
        let width = tiles.image.width
        let height = tiles.image.height
        let began = Date()
        let lead = 2.0
        let startMs = began.timeIntervalSince1970 * 1000 + lead * 1000
        let createdAt = startMs - 11_000

        snapshot.tasks.removeAll { $0.id == "t_live" }
        let guests: [(String, String, String, Double)] = [
            ("d_web4", "Safari on iPhone 16", "WebGPU Apple GPU", 1.3),
            ("d_web5", "Chrome on Galaxy S25", "WebGPU Adreno 830", 1.5),
            ("d_web6", "Safari on iPhone 15 Pro", "WebGPU Apple GPU", 1.2),
            ("d_web7", "Chrome on Pixel 8", "WebGPU Mali-G715", 0.9),
            ("d_web8", "Safari on iPad Air", "WebGPU Apple GPU", 1.8),
            ("d_web9", "Firefox on Framework", "WebGPU Radeon 780M", 1.1),
        ]
        for (offset, guest) in guests.enumerated() {
            let device: [String: Any] = [
                "id": guest.0, "owner": "guest",
                "caps": ["kind": "web", "name": guest.1, "platform": "web", "cores": 8, "ramGb": 8, "gpu": ["name": guest.2, "score": guest.3]],
                "status": ["state": "idle"], "online": true, "earnedMicros": 0, "jobsAccepted": 0, "jobsRejected": 0,
                "reputation": 1, "joinedAt": createdAt - Double(60_000 - offset * 7_000),
            ]
            if let view: DeviceView = Self.decode(device) { snapshot.devices.append(view) }
        }
        for index in snapshot.devices.indices { snapshot.devices[index].currentJobId = nil }

        let gpuDevices = snapshot.devices.filter { $0.online && $0.caps.kind != .cloud && $0.caps.gpu != nil }
        var grid = [8, 6]
        let launch = ProcessInfo.processInfo.arguments
        if let flag = launch.firstIndex(of: "--fixture-grid"), flag + 1 < launch.count {
            let given = launch[flag + 1].split(separator: "x").compactMap { Int($0) }
            if given.count == 2, given[0] > 0, given[1] > 0 { grid = given }
        }
        let keys = FixtureRender.order(width: width, height: height, tilesX: grid[0], tilesY: grid[1])
        let schedule = FixtureRender.schedule(keys: keys, devices: gpuDevices, phoneId: selfId)

        func attempt(_ lease: String, _ device: String, _ state: String, _ t: Double, _ ms: Double? = nil) -> [String: Any] {
            var value: [String: Any] = ["leaseId": lease, "deviceId": device, "state": state, "startedAt": t]
            if let ms { value["metrics"] = ["ms": ms, "tokensIn": 2400, "tokensOut": 120, "webRequests": 1] }
            return value
        }
        func readJob(_ id: String, _ key: String, _ kind: String, _ title: String, _ attempts: [[String: Any]], _ price: Int, _ detail: String, _ tier: String = "small", quotes: [(String, String)] = []) -> [String: Any] {
            [
                "id": id, "taskId": FixtureRender.taskId, "key": key, "kind": kind, "title": title, "round": 1, "state": "accepted",
                "requires": ["llm": tier], "priceMicros": price, "attempts": attempts,
                "verification": ["method": "evidence", "ok": true, "detail": detail],
                "result": ["fields": [String: String](), "summary": title, "evidence": quotes.map { ["url": $0.0, "quote": $0.1] }],
            ]
        }
        var jobs: [[String: Any]] = [
            readJob("j_s1", "kp", "read", "Kp forecast on swpc.noaa.gov", [attempt("ls_s1", "d_ip3", "accepted", createdAt + 1800, 4200)], 1000, "1 quote matched on 1 page", quotes: [("https://www.swpc.noaa.gov/products/3-day-forecast", "21-00UT 3.67 3.33 2.67")]),
            readJob("j_s2", "cloud", "read", "Cloud cover at Kaamos Lodge on yr.no", [
                attempt("ls_s2", "d_ipad1", "lost", createdAt + 1900),
                attempt("ls_s3", "verda", "accepted", createdAt + 4300, 2100),
            ], 3000, "1 quote matched on 1 page", quotes: [("https://www.yr.no/en/forecast/daily-table", "Cloud cover 97 % through the night")]),
            readJob("j_s3", "oval", "research", "Aurora oval reach for Saturday", [attempt("ls_s4", "d_m2", "accepted", createdAt + 2000, 6100)], 4500, "2 quotes matched on 2 pages", "medium", quotes: [("https://www.gi.alaska.edu/monitors/aurora-forecast", "Auroral activity will be active"), ("https://www.swpc.noaa.gov/products/aurora-30-minute-forecast", "the oval reaches northern Lapland at Kp 3")]),
            readJob("j_s4", "lat", "read", "Where Kaamos Lodge is", [attempt("ls_s5", "d_self", "accepted", createdAt + 2100, 2600)], 1000, "1 quote matched on 1 page", quotes: [("https://kaamoslodge.fi", "68.4° north, 250 km above the Arctic Circle")]),
        ]
        for (index, night) in ["Saturday", "Sunday"].enumerated() {
            jobs.append([
                "id": "j_n\(index)", "taskId": FixtureRender.taskId, "key": "g2\(index)", "kind": "gpu",
                "title": "\(night) night at Kaamos Lodge · 1M nights", "round": 2, "state": ProcessInfo.processInfo.arguments.contains("--fixture-sim-open") ? "running" : "accepted",
                "requires": ["gpu": true], "priceMicros": 40,
                "attempts": [attempt("ls_n\(index)a", "d_self", "accepted", createdAt + 9000), attempt("ls_n\(index)b", "d_ipad1", "accepted", createdAt + 9000)],
                "verification": ["method": "redundancy", "ok": true, "detail": "2 devices agree within tolerance 0"],
            ])
        }
        for tile in schedule {
            jobs.append([
                "id": tile.jobId, "taskId": FixtureRender.taskId, "key": tile.key.key, "kind": "gpu",
                "title": "Sky tile \(tile.key.x0),\(tile.key.y0) (\(tile.key.w)x\(tile.key.h))", "round": 2, "state": "queued",
                "requires": ["gpu": true], "priceMicros": FixtureRender.tilePrice, "attempts": [],
            ])
        }
        let notes: [[String: Any]] = [
            ["t": createdAt + 1200, "text": "Kaamos Lodge is at 68.4°N. Reading Saturday's Kp forecast, cloud cover and the aurora oval."],
            ["t": createdAt + 6400, "text": "Kp 3.7 at 23:00 clears the Kp 3 needed here. Cloud is the question: 97% forecast all night."],
            ["t": createdAt + 10_600, "text": "Forecast cloud is 97%: rendering the sky above the clouds, Saturday 23:00, Kp 3.7: \(schedule.count) tiles across \(gpuDevices.count) GPUs"],
        ]
        let task: [String: Any] = [
            "id": FixtureRender.taskId,
            "prompt": AppModel.stagePrompt,
            "state": "running",
            "createdAt": createdAt,
            "notes": notes,
            "jobs": jobs,
            "cost": ["providerMicros": 0, "platformMicros": 0, "frontierEquivMicros": 186_000, "orchestratorMicros": 31_000],
        ]
        guard let view: TaskView = Self.decode(task) else { return }
        snapshot.tasks.insert(view, at: 0)

        var baseCost = view.cost
        for job in view.jobs where job.state == .accepted {
            let winners = max(1, job.attempts.filter { $0.state == .accepted }.count)
            let pool = Int((Double(job.priceMicros) * providerShare).rounded(.down))
            baseCost.providerMicros += pool / winners * winners
            baseCost.platformMicros += job.priceMicros - pool / winners * winners
        }
        self.tiles = tiles
        render = FixtureRender(
            tiles: schedule,
            lead: lead,
            hold: hold,
            began: began,
            baseEarned: Dictionary(snapshot.devices.map { ($0.id, $0.earnedMicros) }, uniquingKeysWith: { a, _ in a }),
            baseBalance: snapshot.wallet.balanceMicros,
            baseAccepted: snapshot.totals.jobsAccepted,
            baseCost: baseCost,
            createdAt: createdAt
        )
        worker.current = nil
        worker.status = DeviceStatus(state: .idle, charging: true, battery: 0.9)
        worker.lastSettlement = nil
    }

    func playRender(model: AppModel, now: Date) {
        guard var render, let taskIndex = snapshot.tasks.firstIndex(where: { $0.id == FixtureRender.taskId }) else { return }
        let t = render.clock(now)
        let taskStage = t >= render.doneAt ? 2 : t >= render.synthesizingAt ? 1 : 0
        let signature = render.tiles.reduce(taskStage * 10_000) { $0 + $1.stage(at: t) }
        guard signature != render.lastSignature else { return }
        render.lastSignature = signature

        let tilesStartMs = render.createdAt + 11_000
        let ms = { (seconds: Double) in tilesStartMs + seconds * 1000 }
        var task = snapshot.tasks[taskIndex]
        var earned = render.baseEarned
        var cost = render.baseCost
        var spent: Micros = 0
        var accepted = 0
        var busy: [String: String] = [:]
        let perProvider = Int((Double(FixtureRender.tilePrice) * providerShare).rounded(.down)) / 2
        let me = worker.deviceId
        var selfCurrent: CurrentWork?

        for tile in render.tiles {
            guard let jobIndex = task.jobs.firstIndex(where: { $0.id == tile.jobId }) else { continue }
            var job = task.jobs[jobIndex]
            let stage = tile.stage(at: t)
            let previous = render.lastStages[tile.jobId] ?? 0
            render.lastStages[tile.jobId] = stage
            let attemptState: String
            switch stage {
            case 0:
                job.state = .queued
                job.attempts = []
                job.result = nil
                job.verification = nil
                task.jobs[jobIndex] = job
                continue
            case 1: job.state = .running; attemptState = "running"
            case 2: job.state = .verifying; attemptState = "submitted"
            default: job.state = .accepted; attemptState = "accepted"
            }
            job.attempts = tile.devices.enumerated().compactMap { offset, device in
                var value: [String: Any] = ["leaseId": "\(tile.jobId)_\(offset)", "deviceId": device, "state": attemptState, "startedAt": ms(tile.start)]
                if stage == 1 { value["note"] = "rendering \((tile.key.w * tile.key.h).formatted()) pixels" }
                if stage >= 2 { value["metrics"] = ["ms": (tile.submit - tile.start) * 1000] }
                return Self.decode(value) as AttemptView?
            }
            if stage == 1 {
                for device in tile.devices { busy[device] = tile.jobId }
                if tile.devices.contains(me) {
                    selfCurrent = CurrentWork(kind: .gpu, title: job.title, note: "rendering \((tile.key.w * tile.key.h).formatted()) pixels")
                }
            }
            if stage == 3 {
                job.result = .object([
                    "bytes": .number(Double(tile.key.w * tile.key.h * 4)),
                    "url": .string("/api/jobs/\(tile.jobId)/result"),
                    "png": .string("/api/jobs/\(tile.jobId)/result.png"),
                ])
                job.verification = Self.decode(["method": "redundancy", "ok": true, "detail": "2 devices agree within tolerance 0.02"])
                for device in tile.devices { earned[device, default: 0] += perProvider }
                cost.providerMicros += perProvider * 2
                cost.platformMicros += FixtureRender.tilePrice - perProvider * 2
                spent += FixtureRender.tilePrice
                accepted += 1
                if previous < 3 && render.hold == nil {
                    for device in tile.devices {
                        model.emitFixturePulse(SkyPulse(id: UUID().uuidString, nodeId: device, kind: .accepted, at: now))
                    }
                    if tile.devices.contains(me) { settle(job.title, paid: perProvider, now: now) }
                }
            } else {
                job.result = nil
                job.verification = nil
                if stage == 1 && previous < 1 && render.hold == nil {
                    for device in tile.devices {
                        model.emitFixturePulse(SkyPulse(id: UUID().uuidString, nodeId: device, kind: .assigned, at: now))
                    }
                }
            }
            task.jobs[jobIndex] = job
        }

        task.cost = cost
        if taskStage >= 1, task.notes.count < 4, let note: TaskNote = Self.decode(["t": ms(render.lastLand + 0.4), "text": "All \(render.tiles.count) tiles match on two devices each. Writing the answer."]) {
            task.notes.append(note)
        }
        switch taskStage {
        case 2:
            task.state = .done
            task.answer = FixtureJSON.skyAnswer
            task.finishedAt = ms(render.doneAt)
        case 1:
            task.state = .synthesizing
        default:
            task.state = .running
        }
        snapshot.tasks[taskIndex] = task
        snapshot.now = Clock.nowMs
        snapshot.wallet.balanceMicros = render.baseBalance - spent
        snapshot.totals.jobsAccepted = render.baseAccepted + accepted
        for index in snapshot.devices.indices {
            let id = snapshot.devices[index].id
            snapshot.devices[index].currentJobId = busy[id]
            snapshot.devices[index].earnedMicros = earned[id] ?? snapshot.devices[index].earnedMicros
        }
        worker.current = selfCurrent
        worker.status = DeviceStatus(state: selfCurrent == nil ? .idle : .busy, charging: true, battery: 0.9)
        if let mine = earned[me] { worker.earnedMicros = mine }
        self.render = render
    }

    private func settle(_ title: String, paid: Micros, now: Date) {
        let settlement: Settlement? = Self.decode([
            "leaseId": UUID().uuidString, "accepted": true, "paidMicros": paid,
            "earnedMicros": worker.earnedMicros + paid, "detail": "2 devices agree",
        ])
        worker.lastSettlement = settlement
        worker.jobsAccepted += 1
        worker.log.insert(WorkLogItem(id: UUID().uuidString, at: now, text: "verified · \(title) · \(Credits.gain(paid))", paidMicros: paid), at: 0)
    }
}

enum FixtureJSON {
    static let skyAnswer = """
    8% chance from Kaamos Lodge on Saturday: aurora likely, 97% cloud
    Rendered: the sky above the clouds, Saturday 23:00, Kp 3.7

    ```
    ground view   ▇▁▁▁▁▁▁▁▁▁  8%
    aurora out    ▇▇▇▇▇▇▇▇▁▁ 81%
    clear window  ▇▁▁▁▁▁▁▁▁▁  9%
    ```

    The aurora itself should be out on Saturday: Kp 3.7 at 23:00 is more than the Kp 3 needed at 68.4°N. The weather is the problem. A thick deck of cloud is forecast all night, so seeing it from the ground depends on a gap opening. Look north between 22:00 and 01:00.

    - Seen from the ground on 8.2% of 1,000,000 simulated Saturday nights; by window (local): 19:00 2%, 22:00 6%, 01:00 3%.
    - The aurora itself: Kp reaches 3 (needed at 68.4°N) in a dark window on 81% of nights. A clear enough dark window comes up on 9%.
    - Saturday Kp per 3-hour window: 19:00 Kp 2.67 (NOAA SWPC), 22:00 Kp 3.67 (NOAA SWPC), 01:00 Kp 3.33 (NOAA SWPC).
    - Saturday cloud cover: 97% (yr.no); latitude 68.4°N (kaamoslodge.fi).
    - Sunday night for comparison: 21.4%, best 22:00, peak Kp 3.3, 64% cloud.

    **Sources** (quotes checked against the pages served to the devices)
    - [swpc.noaa.gov](https://www.swpc.noaa.gov/products/3-day-forecast): "21-00UT 3.67 3.33 2.67"
    - [yr.no](https://www.yr.no/en/forecast/daily-table): "Cloud cover 97 % through the night"
    - [kaamoslodge.fi](https://kaamoslodge.fi): "68.4° north, 250 km above the Arctic Circle"

    _2,000,000 nights simulated on 2 devices; 48 sky tiles rendered on 15 devices; every result checked twice._

    Sunday 22:00 is the better bet: 21%
    """

    static let packs = """
    [
      {"id":"pack_5","name":"Starter","priceCents":500,"creditMicros":5000000},
      {"id":"pack_20","name":"Builder","priceCents":2000,"creditMicros":21000000},
      {"id":"pack_50","name":"Fleet","priceCents":5000,"creditMicros":55000000}
    ]
    """

    static let settlement = """
    {"leaseId":"l_91","accepted":true,"paidMicros":640,"earnedMicros":41280,"detail":"2 devices agree"}
    """

    static let snapshot = #"""
    {
      "now": 1796299200000,
      "publicUrl": "https://pool.example.org",
      "wallet": { "account": "requester:demo", "balanceMicros": 18734210 },
      "totals": { "paidToProvidersMicros": 412880, "platformMicros": 103220, "jobsAccepted": 1284, "jobsRejected": 9 },
      "ledger": [
        { "id": "le_1", "t": 1796299190000, "type": "provider_earn", "account": "device:d_self", "amountMicros": 640, "ref": "j_l4" },
        { "id": "le_2", "t": 1796299190000, "type": "platform_fee", "account": "platform", "amountMicros": 160, "ref": "j_l4" }
      ],
      "devices": [
        { "id": "d_self", "owner": "stage", "caps": { "kind": "mac", "name": "MacBook Pro", "platform": "macOS 26.2", "cores": 14, "ramGb": 36, "llm": { "model": "Qwen3 4B", "tier": "medium", "tokPerSec": 61 }, "gpu": { "name": "Apple M4 Max", "score": 9.4 } },
          "status": { "state": "busy", "charging": true, "battery": null }, "online": true, "earnedMicros": 41280, "jobsAccepted": 52, "jobsRejected": 0, "reputation": 1, "currentJobId": "j_l6", "joinedAt": 1796298000000 },
        { "id": "d_m2", "owner": "lev", "caps": { "kind": "mac", "name": "Mac mini", "platform": "macOS 26.1", "cores": 10, "ramGb": 16, "llm": { "model": "Qwen3 1.7B", "tier": "small", "tokPerSec": 48 }, "gpu": { "name": "Apple M4", "score": 4.1 } },
          "status": { "state": "busy", "charging": true, "battery": null }, "online": true, "earnedMicros": 28800, "jobsAccepted": 31, "jobsRejected": 1, "reputation": 0.97, "currentJobId": "j_l3", "joinedAt": 1796298100000 },
        { "id": "d_ip1", "owner": "mika", "caps": { "kind": "iphone", "name": "iPhone 17 Pro", "platform": "iOS 26.2", "cores": 6, "ramGb": 12, "llm": { "model": "Apple on-device", "tier": "small", "tokPerSec": 30 }, "gpu": { "name": "Apple A19 Pro", "score": 2.6 } },
          "status": { "state": "busy", "charging": true, "battery": 0.84 }, "online": true, "earnedMicros": 12640, "jobsAccepted": 17, "jobsRejected": 0, "reputation": 1, "currentJobId": "j_l6", "joinedAt": 1796298300000 },
        { "id": "d_ip2", "owner": "sasha", "caps": { "kind": "iphone", "name": "iPhone 15", "platform": "iOS 26.1", "cores": 6, "ramGb": 6, "llm": null, "gpu": { "name": "Apple A16", "score": 1.4 } },
          "status": { "state": "idle", "charging": true, "battery": 0.66 }, "online": true, "earnedMicros": 5120, "jobsAccepted": 8, "jobsRejected": 0, "reputation": 1, "joinedAt": 1796298400000 },
        { "id": "d_ip3", "owner": "noor", "caps": { "kind": "iphone", "name": "iPhone Air", "platform": "iOS 26.2", "cores": 6, "ramGb": 12, "llm": { "model": "Apple on-device", "tier": "small", "tokPerSec": 28 }, "gpu": { "name": "Apple A19 Pro", "score": 2.4 } },
          "status": { "state": "idle", "charging": true, "battery": 0.92 }, "online": true, "earnedMicros": 7680, "jobsAccepted": 11, "jobsRejected": 0, "reputation": 1, "joinedAt": 1796298500000 },
        { "id": "d_ipad1", "owner": "ines", "caps": { "kind": "ipad", "name": "iPad Pro", "platform": "iPadOS 26.2", "cores": 10, "ramGb": 16, "llm": { "model": "Apple on-device", "tier": "small", "tokPerSec": 34 }, "gpu": { "name": "Apple M5", "score": 5.2 } },
          "status": { "state": "idle", "charging": true, "battery": 0.71 }, "online": true, "earnedMicros": 9600, "jobsAccepted": 12, "jobsRejected": 0, "reputation": 1, "joinedAt": 1796298550000 },
        { "id": "d_web1", "owner": "guest", "caps": { "kind": "web", "name": "Chrome on Pixel 9", "platform": "Android 16", "cores": 8, "ramGb": 12, "llm": null, "gpu": { "name": "WebGPU Mali-G715", "score": 0.9 } },
          "status": { "state": "idle", "charging": null, "battery": null }, "online": true, "earnedMicros": 1920, "jobsAccepted": 3, "jobsRejected": 0, "reputation": 1, "joinedAt": 1796298900000 },
        { "id": "d_web2", "owner": "guest", "caps": { "kind": "web", "name": "Safari on iPhone 13", "platform": "iOS 26.0", "cores": 6, "ramGb": 4, "llm": null, "gpu": { "name": "WebGPU Apple GPU", "score": 0.8 } },
          "status": { "state": "idle", "charging": null, "battery": null }, "online": true, "earnedMicros": 1280, "jobsAccepted": 2, "jobsRejected": 0, "reputation": 1, "joinedAt": 1796299000000 },
        { "id": "d_web3", "owner": "guest", "caps": { "kind": "web", "name": "Firefox on ThinkPad", "platform": "Linux", "cores": 8, "ramGb": 16, "llm": null, "gpu": { "name": "WebGPU Iris Xe", "score": 0.7 } },
          "status": { "state": "busy", "charging": null, "battery": null }, "online": true, "earnedMicros": 640, "jobsAccepted": 1, "jobsRejected": 0, "reputation": 1, "currentJobId": "j_l6", "joinedAt": 1796299100000 },
        { "id": "d_m3", "owner": "ola", "caps": { "kind": "mac", "name": "MacBook Air", "platform": "macOS 26.1", "cores": 8, "ramGb": 16, "llm": { "model": "Qwen3 1.7B", "tier": "small", "tokPerSec": 40 }, "gpu": { "name": "Apple M3", "score": 3.0 } },
          "status": { "state": "away", "charging": false, "battery": 0.41 }, "online": false, "earnedMicros": 14080, "jobsAccepted": 19, "jobsRejected": 1, "reputation": 0.95, "joinedAt": 1796297000000 },
        { "id": "d_ip4", "owner": "tom", "caps": { "kind": "iphone", "name": "iPhone 14", "platform": "iOS 26.1", "cores": 6, "ramGb": 6, "llm": null, "gpu": { "name": "Apple A15", "score": 1.1 } },
          "status": { "state": "idle", "charging": false, "battery": 0.2 }, "online": false, "earnedMicros": 2560, "jobsAccepted": 4, "jobsRejected": 0, "reputation": 1, "joinedAt": 1796297500000 },
        { "id": "verda", "owner": "verda", "caps": { "kind": "cloud", "name": "Verda", "platform": "Verda Inference", "cores": 8, "ramGb": 0, "llm": { "model": "Qwen3 32B", "tier": "medium", "tokPerSec": 140 }, "gpu": null },
          "status": { "state": "idle", "charging": null, "battery": null }, "online": true, "earnedMicros": 7200, "jobsAccepted": 3, "jobsRejected": 0, "reputation": 1, "joinedAt": 1796297000000 }
      ],
      "tasks": [
        {
          "id": "t_live",
          "prompt": "Price a one-year Asian call on BTC with 40 million Monte Carlo paths, using today's spot from three exchanges.",
          "state": "running",
          "createdAt": 1796299181000,
          "notes": [
            { "t": 1796299182500, "text": "Eight GPU shards of 5M paths each, plus three spot quotes." },
            { "t": 1796299184000, "text": "Kernel checked: WGSL compiled to Metal for the native devices." },
            { "t": 1796299191000, "text": "Kraken quotes $97,412; waiting for two more exchanges." }
          ],
          "cost": { "providerMicros": 2240, "platformMicros": 560, "frontierEquivMicros": 0, "orchestratorMicros": 14200 },
          "jobs": [
            { "id": "j_l1", "taskId": "t_live", "key": "spot-kraken", "kind": "read", "title": "Spot price on kraken.com", "round": 1, "state": "accepted", "requires": { "llm": "small" }, "priceMicros": 960,
              "attempts": [ { "leaseId": "ls_1", "deviceId": "d_ip3", "state": "accepted", "startedAt": 1796299184200, "metrics": { "ms": 3900, "tokensIn": 2100, "tokensOut": 90, "webRequests": 1 } } ],
              "verification": { "method": "evidence", "ok": true, "detail": "3 quotes matched" } },
            { "id": "j_l2", "taskId": "t_live", "key": "spot-coinbase", "kind": "read", "title": "Spot price on coinbase.com", "round": 1, "state": "verifying", "requires": { "llm": "small" }, "priceMicros": 960,
              "attempts": [ { "leaseId": "ls_2", "deviceId": "d_ipad1", "state": "submitted", "startedAt": 1796299184300 } ] },
            { "id": "j_l3", "taskId": "t_live", "key": "spot-bitstamp", "kind": "read", "title": "Spot price on bitstamp.net", "round": 1, "state": "running", "requires": { "llm": "small" }, "priceMicros": 960,
              "attempts": [ { "leaseId": "ls_3", "deviceId": "d_m2", "state": "running", "note": "reading bitstamp.net…", "startedAt": 1796299186000 } ] },
            { "id": "j_l4", "taskId": "t_live", "key": "paths-0", "kind": "gpu", "title": "Paths 0–5M", "round": 1, "state": "accepted", "requires": { "gpu": true }, "priceMicros": 640,
              "attempts": [ { "leaseId": "ls_4", "deviceId": "d_self", "state": "accepted", "startedAt": 1796299184500 }, { "leaseId": "ls_5", "deviceId": "d_ip2", "state": "accepted", "startedAt": 1796299184500 } ],
              "verification": { "method": "redundancy", "ok": true, "detail": "2 devices agree" } },
            { "id": "j_l5", "taskId": "t_live", "key": "paths-5", "kind": "gpu", "title": "Paths 5–10M", "round": 1, "state": "accepted", "requires": { "gpu": true }, "priceMicros": 640,
              "attempts": [ { "leaseId": "ls_6", "deviceId": "d_ip1", "state": "accepted", "startedAt": 1796299184600 }, { "leaseId": "ls_7", "deviceId": "d_web1", "state": "accepted", "startedAt": 1796299184600 } ],
              "verification": { "method": "redundancy", "ok": true, "detail": "2 devices agree" } },
            { "id": "j_l6", "taskId": "t_live", "key": "paths-10", "kind": "gpu", "title": "Paths 10–15M", "round": 1, "state": "running", "requires": { "gpu": true }, "priceMicros": 640,
              "attempts": [ { "leaseId": "ls_8", "deviceId": "d_self", "state": "running", "note": "running 5M paths", "startedAt": 1796299190000 }, { "leaseId": "ls_9", "deviceId": "d_ip1", "state": "running", "note": "running 5M paths", "startedAt": 1796299190000 } ] },
            { "id": "j_l7", "taskId": "t_live", "key": "paths-15", "kind": "gpu", "title": "Paths 15–20M", "round": 1, "state": "verifying", "requires": { "gpu": true }, "priceMicros": 640,
              "attempts": [ { "leaseId": "ls_10", "deviceId": "d_web2", "state": "submitted", "startedAt": 1796299188000 }, { "leaseId": "ls_11", "deviceId": "d_ip3", "state": "submitted", "startedAt": 1796299188000 } ] },
            { "id": "j_l8", "taskId": "t_live", "key": "paths-20", "kind": "gpu", "title": "Paths 20–25M", "round": 1, "state": "failed", "requires": { "gpu": true }, "priceMicros": 640,
              "attempts": [ { "leaseId": "ls_12", "deviceId": "d_web3", "state": "rejected", "startedAt": 1796299185000 }, { "leaseId": "ls_13", "deviceId": "d_ip2", "state": "accepted", "startedAt": 1796299185000 } ],
              "verification": { "method": "redundancy", "ok": false, "detail": "outputs disagree by 3.1%" } },
            { "id": "j_l9", "taskId": "t_live", "key": "paths-25", "kind": "gpu", "title": "Paths 25–30M", "round": 1, "state": "queued", "requires": { "gpu": true }, "priceMicros": 640, "attempts": [] },
            { "id": "j_l10", "taskId": "t_live", "key": "paths-30", "kind": "gpu", "title": "Paths 30–35M", "round": 1, "state": "queued", "requires": { "gpu": true }, "priceMicros": 640, "attempts": [] }
          ]
        },
        {
          "id": "t_done",
          "prompt": "Which GPU clouds in Europe rent an H100 for under $2.50 an hour?",
          "state": "done",
          "createdAt": 1796298700000,
          "finishedAt": 1796298724600,
          "notes": [
            { "t": 1796298701900, "text": "Searching for European H100 on-demand pricing." },
            { "t": 1796298706400, "text": "Five provider pages to read, one research sweep for the rest." },
            { "t": 1796298719800, "text": "All prices carry verbatim quotes. Writing the answer." }
          ],
          "cost": { "providerMicros": 4608, "platformMicros": 1152, "frontierEquivMicros": 412000, "orchestratorMicros": 21800 },
          "jobs": [
            { "id": "j_d1", "taskId": "t_done", "key": "sweep", "kind": "research", "title": "European H100 on-demand offers", "round": 1, "state": "accepted", "requires": { "llm": "medium" }, "priceMicros": 1600,
              "attempts": [ { "leaseId": "ls_d1", "deviceId": "d_m2", "state": "accepted", "startedAt": 1796298702500 } ],
              "verification": { "method": "evidence", "ok": true, "detail": "4 quotes matched" } },
            { "id": "j_d2", "taskId": "t_done", "key": "verda", "kind": "read", "title": "Read verda.com pricing", "round": 1, "state": "accepted", "requires": { "llm": "small" }, "priceMicros": 960,
              "attempts": [ { "leaseId": "ls_d2", "deviceId": "d_ip3", "state": "accepted", "startedAt": 1796298707000 } ],
              "verification": { "method": "evidence", "ok": true, "detail": "2 quotes matched" } },
            { "id": "j_d3", "taskId": "t_done", "key": "nebius", "kind": "read", "title": "Read nebius.com pricing", "round": 1, "state": "accepted", "requires": { "llm": "small" }, "priceMicros": 960,
              "attempts": [ { "leaseId": "ls_d3", "deviceId": "d_ipad1", "state": "accepted", "startedAt": 1796298707100 } ],
              "verification": { "method": "evidence", "ok": true, "detail": "3 quotes matched" } },
            { "id": "j_d4", "taskId": "t_done", "key": "scaleway", "kind": "read", "title": "Read scaleway.com pricing", "round": 1, "state": "accepted", "requires": { "llm": "small" }, "priceMicros": 960,
              "attempts": [ { "leaseId": "ls_d4", "deviceId": "d_self", "state": "accepted", "startedAt": 1796298707200 } ],
              "verification": { "method": "evidence", "ok": true, "detail": "2 quotes matched" } },
            { "id": "j_d5", "taskId": "t_done", "key": "hetzner", "kind": "read", "title": "Read hetzner.com pricing", "round": 1, "state": "accepted", "requires": { "llm": "small" }, "priceMicros": 960,
              "attempts": [ { "leaseId": "ls_d5", "deviceId": "d_ip1", "state": "accepted", "startedAt": 1796298707300 } ],
              "verification": { "method": "evidence", "ok": true, "detail": "1 quote matched" } }
          ],
          "answer": "## H100s in Europe under $2.50 an hour\n\nThree providers clear the bar for **on-demand** H100 80GB capacity hosted in the EU. Prices are per GPU-hour, before VAT, as quoted on each provider's pricing page today.\n\n| Provider | Region | H100 / hour | Billing |\n|---|---|---|---|\n| Verda | Helsinki | $2.19 | per minute |\n| Nebius | Paris, Finland | $2.29 | per second |\n| Scaleway | Paris | €2.40 | per minute |\n| Hetzner | Falkenstein | n/a | dedicated only |\n\n### What to know\n\n- **Verda** (formerly DataCrunch) is the cheapest and runs on renewable power in Finland.\n- **Nebius** gives the finest billing granularity, useful for short jobs.\n- Scaleway quotes in euro; at today's rate it lands just under $2.50.\n- Hetzner does not rent H100s by the hour.\n\nSources: [verda.com/pricing](https://verda.com/pricing), [nebius.com/prices](https://nebius.com/prices), [scaleway.com/en/pricing](https://www.scaleway.com/en/pricing/)."
        }
      ]
    }
    """#
}
#endif
