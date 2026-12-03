import SwiftUI
import CoreGraphics
import ImageIO
import Observation
import NightshiftCore

struct TileKey: Hashable, Sendable {
    var name: String
    var width: Int
    var height: Int
    var x0: Int
    var y0: Int
    var w: Int
    var h: Int

    static func parse(_ key: String) -> TileKey? {
        guard key.hasPrefix("img:") else { return nil }
        let parts = key.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count >= 4 else { return nil }
        let rect = parts[parts.count - 1].split(separator: ",").compactMap { Int($0) }
        let size = parts[parts.count - 2].split(separator: "x").compactMap { Int($0) }
        guard rect.count == 4, size.count == 2, size[0] > 0, size[1] > 0, rect[2] > 0, rect[3] > 0 else { return nil }
        guard rect[0] >= 0, rect[1] >= 0, rect[0] + rect[2] <= size[0], rect[1] + rect[3] <= size[1] else { return nil }
        let name = parts[1..<(parts.count - 2)].joined(separator: ":")
        return TileKey(name: name, width: size[0], height: size[1], x0: rect[0], y0: rect[1], w: rect[2], h: rect[3])
    }

    var picture: String { "\(name):\(width)x\(height)" }

    var key: String { "img:\(name):\(width)x\(height):\(x0),\(y0),\(w),\(h)" }
}

struct PictureTile: Identifiable, Equatable {
    var id: String
    var key: TileKey
    var state: JobState
    var resultPath: String?
    var pngPath: String?
    var renderers: [String]
    var selfRendering: Bool
    var selfRendered: Bool
}

struct PicturePlan: Equatable {
    var taskId: String
    var name: String
    var width: Int
    var height: Int
    var tiles: [PictureTile]
    var taskOpen: Bool
    var devices: Int
    var simulationSettled: Bool

    var id: String { "\(taskId)|\(name):\(width)x\(height)" }

    var landedCount: Int { tiles.filter { $0.state == .accepted }.count }

    static func make(task: TaskView, devices: [DeviceView], selfId: String) -> PicturePlan? {
        var groups: [String: [(JobView, TileKey)]] = [:]
        var latestRound: [String: Int] = [:]
        for job in task.jobs where job.kind == .gpu {
            guard let key = TileKey.parse(job.key) else { continue }
            groups[key.picture, default: []].append((job, key))
            latestRound[key.picture] = max(latestRound[key.picture] ?? 0, job.round)
        }
        guard let chosen = groups.keys.max(by: { a, b in
            let ra = latestRound[a] ?? 0, rb = latestRound[b] ?? 0
            if ra != rb { return ra < rb }
            return (groups[a]?.count ?? 0) < (groups[b]?.count ?? 0)
        }), let members = groups[chosen], let first = members.first?.1 else { return nil }

        var byKey: [String: (JobView, TileKey)] = [:]
        var order: [String] = []
        for (job, key) in members {
            let id = key.key
            if let existing = byKey[id] {
                if existing.0.state == .accepted && job.state != .accepted { continue }
            } else {
                order.append(id)
            }
            byKey[id] = (job, key)
        }
        var hands = Set<String>()
        for (job, _) in members {
            for attempt in job.attempts where attempt.state == .running || attempt.state == .submitted || attempt.state == .accepted {
                hands.insert(attempt.deviceId)
            }
        }
        let names = Dictionary(devices.map { ($0.id, $0.caps.name) }, uniquingKeysWith: { a, _ in a })
        let tiles = order.compactMap { id -> PictureTile? in
            guard let (job, key) = byKey[id] else { return nil }
            let working = job.attempts.filter { $0.state == .running || $0.state == .submitted }
            var renderers: [String] = []
            for attempt in working {
                let name = names[attempt.deviceId] ?? "a device"
                if !renderers.contains(name) { renderers.append(name) }
            }
            let accepted = job.attempts.filter { $0.state == .accepted }.map(\.deviceId)
            return PictureTile(
                id: "\(task.id)|\(key.key)",
                key: key,
                state: job.state,
                resultPath: Self.resultPath(job.result, "url"),
                pngPath: Self.resultPath(job.result, "png"),
                renderers: renderers,
                selfRendering: !selfId.isEmpty && working.contains { $0.deviceId == selfId },
                selfRendered: !selfId.isEmpty && job.state == .accepted && accepted.contains(selfId)
            )
        }
        return PicturePlan(
            taskId: task.id,
            name: first.name,
            width: first.width,
            height: first.height,
            tiles: tiles,
            taskOpen: task.state != .done && task.state != .failed,
            devices: hands.count,
            simulationSettled: task.jobs.allSatisfy { $0.kind != .gpu || $0.state == .accepted || TileKey.parse($0.key) != nil }
        )
    }

    static func resultPath(_ result: JSONValue?, _ field: String) -> String? {
        guard case .object(let object)? = result, case .string(let url)? = object[field], !url.isEmpty else { return nil }
        return url
    }
}

enum PicturePhase: Equatable {
    case assembling
    case alone
    case finished
}

struct TileRequest: Sendable {
    var jobId: String
    var path: String
    var png: Bool
    var key: TileKey
}

struct TileError: LocalizedError {
    var message: String
    var errorDescription: String? { message }
}

enum TileSource: Sendable {
    case server(URL)
    case fixture(FixtureTiles)

    static let session: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.httpMaximumConnectionsPerHost = 6
        configuration.requestCachePolicy = .useProtocolCachePolicy
        configuration.urlCache = URLCache(memoryCapacity: 48 << 20, diskCapacity: 96 << 20)
        configuration.timeoutIntervalForRequest = 20
        return URLSession(configuration: configuration)
    }()

    func data(for request: TileRequest) async throws -> Data {
        switch self {
        case .server(let base):
            guard let url = URL(string: request.path, relativeTo: base)?.absoluteURL else {
                throw TileError(message: "bad tile url \(request.path)")
            }
            var http = URLRequest(url: url)
            http.timeoutInterval = 20
            let (data, response) = try await Self.session.data(for: http)
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else { throw TileError(message: "tile \(request.jobId): HTTP \(status)") }
            return data
        case .fixture(let tiles):
            try await Task.sleep(for: .milliseconds(Int.random(in: 40...140)))
            return try request.png ? tiles.png(for: request.key) : tiles.result(for: request.key)
        }
    }
}

enum TileDecoder {
    static let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()

    static func image(_ data: Data, png: Bool, width: Int, height: Int) throws -> CGImage {
        guard png else { return try decode(data, width: width, height: height) }
        let options = [kCGImageSourceShouldCacheImmediately: true] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(source, 0, options) else {
            throw TileError(message: "tile is not a readable image (\(data.count) bytes)")
        }
        guard image.width == width, image.height == height else {
            throw TileError(message: "tile image is \(image.width)x\(image.height), expected \(width)x\(height)")
        }
        return image
    }

    static func decode(_ data: Data, width: Int, height: Int) throws -> CGImage {
        let result: GpuResult
        do {
            result = try JSONDecoder().decode(GpuResult.self, from: data)
        } catch {
            throw TileError(message: "tile result is not a GpuResult: \(error.localizedDescription)")
        }
        guard let b64 = result.b64, let bytes = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) else {
            throw TileError(message: "tile result has no b64 pixels")
        }
        let needed = width * height * 4
        guard bytes.count >= needed else {
            throw TileError(message: "tile has \(bytes.count) bytes, expected \(needed)")
        }
        let pixels = bytes.count == needed ? bytes : Data(bytes.prefix(needed))
        guard let provider = CGDataProvider(data: pixels as CFData),
              let image = CGImage(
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
              ) else {
            throw TileError(message: "could not make a \(width)x\(height) image")
        }
        return image
    }

    static let lumaColumns = 32

    static func lumaGrid(in context: CGContext, width: Int, height: Int) -> [Double] {
        guard let data = context.data, width >= lumaColumns, height >= 18 else { return [] }
        let rows = 18
        let rowBytes = context.bytesPerRow
        let bytes = data.bindMemory(to: UInt8.self, capacity: rowBytes * height)
        var grid = [Double](repeating: 0, count: lumaColumns * rows)
        for cy in 0..<rows {
            for cx in 0..<lumaColumns {
                var total = 0
                var count = 0
                for y in stride(from: cy * height / rows, to: (cy + 1) * height / rows, by: 2) {
                    for x in stride(from: cx * width / lumaColumns, to: (cx + 1) * width / lumaColumns, by: 2) {
                        let index = y * rowBytes + x * 4
                        total += (Int(bytes[index]) * 3 + Int(bytes[index + 1]) * 6 + Int(bytes[index + 2])) / 10
                        count += 1
                    }
                }
                grid[cy * lumaColumns + cx] = count == 0 ? 0 : Double(total) / Double(count) / 255
            }
        }
        return grid
    }

    static func shade(in context: CGContext, width: Int, height: Int) -> Double {
        guard let data = context.data else { return 0.5 }
        let rowBytes = context.bytesPerRow
        let bytes = data.bindMemory(to: UInt8.self, capacity: rowBytes * height)
        var total = 0
        var count = 0
        for y in stride(from: height * 26 / 100, to: height * 62 / 100, by: 3) {
            for x in stride(from: 0, to: width * 62 / 100, by: 3) {
                let index = y * rowBytes + x * 4
                total += (Int(bytes[index]) * 3 + Int(bytes[index + 1]) * 6 + Int(bytes[index + 2])) / 10
                count += 1
            }
        }
        return count == 0 ? 0.5 : Double(total) / Double(count) / 255
    }

    static func sparkles(in context: CGContext, width: Int, height: Int) -> [Sparkle] {
        guard let data = context.data else { return [] }
        let rowBytes = context.bytesPerRow
        let bytes = data.bindMemory(to: UInt8.self, capacity: rowBytes * height)
        var found: [Sparkle] = []
        var state: UInt64 = 0x51ED_270B
        let step = max(2, width / 320)
        for y in stride(from: 0, to: height, by: step) {
            for x in stride(from: 0, to: width, by: step) {
                let index = y * rowBytes + x * 4
                let light = (Int(bytes[index]) * 3 + Int(bytes[index + 1]) * 6 + Int(bytes[index + 2])) / 10
                guard light > 150, Dots.next(&state) % 100 < 7 else { continue }
                found.append(Sparkle(
                    x: Double(x),
                    y: Double(y),
                    speed: 0.5 + Dots.unit(&state) * 1.3,
                    phase: Dots.unit(&state) * 6.283
                ))
            }
        }
        let limit = 460
        guard found.count > limit else { return found }
        let stride = Double(found.count) / Double(limit)
        return (0..<limit).map { found[Int(Double($0) * stride)] }
    }
}

struct Sparkle: Sendable {
    var x: Double
    var y: Double
    var speed: Double
    var phase: Double
}

enum Dots {
    static func next(_ state: inout UInt64) -> UInt64 {
        state = state &+ 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }

    static func unit(_ state: inout UInt64) -> Double {
        Double(next(&state) % 100_000) / 100_000
    }

    static func seed(_ text: String) -> UInt64 {
        var hash: UInt64 = 1_469_598_103_934_665_603
        for byte in text.utf8 { hash = (hash ^ UInt64(byte)) &* 1_099_511_628_211 }
        return hash
    }

    static func unit(_ seed: UInt64, _ a: Int, _ b: Int) -> Double {
        var state = seed &+ UInt64(truncatingIfNeeded: a) &* 0xD6E8_FEB8_6659_FD93 &+ UInt64(truncatingIfNeeded: b) &* 0xA076_1D64_78BD_642F
        return unit(&state)
    }
}

struct LandedTile {
    var image: CGImage
    var at: Date
    var live: Bool
}

@MainActor
@Observable
final class PictureStore {
    static let reveal: TimeInterval = 0.5
    static let stagger: TimeInterval = 0.075
    static let concurrent = 6
    static let takeoverDelay: TimeInterval = 4
    static let emphasis: TimeInterval = 4.6
    static let dissolve: TimeInterval = 0.8
    static let beat: TimeInterval = 1.0

    private(set) var landed: [String: LandedTile] = [:]
    private(set) var composites: [String: CGImage] = [:]
    private(set) var sparkles: [String: [Sparkle]] = [:]
    private(set) var shades: [String: Double] = [:]
    private(set) var lumas: [String: [Double]] = [:]
    private(set) var takenOver: Set<String> = []
    @ObservationIgnored var immediateTakeover = false
    @ObservationIgnored private var held: [String: [(id: String, image: CGImage, live: Bool)]] = [:]
    @ObservationIgnored private var heldIds: Set<String> = []
    private(set) var completed: Set<String> = []
    private(set) var alone: Set<String> = []
    private(set) var finale: [String: Date] = [:]

    @ObservationIgnored var source: () -> TileSource = { .server(Preferences.defaultServerURL) }
    @ObservationIgnored private var inFlight: Set<String> = []
    @ObservationIgnored private var retryAt: [String: (attempts: Int, at: Date)] = [:]
    @ObservationIgnored private var seenOpen: Set<String> = []
    @ObservationIgnored private var canvases: [String: CGContext] = [:]
    @ObservationIgnored private var slots: [String: (plan: String, key: TileKey, width: Int, height: Int)] = [:]
    @ObservationIgnored private var recentPlans: [String] = []
    @ObservationIgnored private var planJobs: [String: Set<String>] = [:]
    @ObservationIgnored private var lastLanding = Date.distantPast
    @ObservationIgnored private(set) var shownAt: [String: Date] = [:]
    @ObservationIgnored private(set) var takenAt: [String: Date] = [:]

    func sync(_ plan: PicturePlan?, now: Date = Date()) {
        guard let plan else { return }
        remember(plan)
        takeOverIfDue(plan, now: now)
        for tile in plan.tiles {
            guard tile.state == .accepted else {
                seenOpen.insert(tile.id)
                if tile.state == .running || tile.state == .verifying, takenAt[tile.id] == nil {
                    takenAt[tile.id] = now
                }
                continue
            }
            if landed[tile.id] == nil, takenAt[tile.id] == nil, seenOpen.contains(tile.id) {
                takenAt[tile.id] = now
            }
            guard landed[tile.id] == nil, !inFlight.contains(tile.id), !heldIds.contains(tile.id), let path = tile.pngPath ?? tile.resultPath else { continue }
            if let retry = retryAt[tile.id], retry.at > now { continue }
            guard inFlight.count < Self.concurrent else { break }
            fetch(tile, path: path, png: tile.pngPath != nil, live: seenOpen.contains(tile.id))
        }
        checkCompletion(plan)
    }

    func phase(_ plan: PicturePlan) -> PicturePhase {
        guard completed.contains(plan.id) else { return .assembling }
        return alone.contains(plan.id) ? .alone : .finished
    }

    func luminance(_ plan: PicturePlan?, unit rect: CGRect) -> Double? {
        guard let plan, let grid = lumas[plan.id], !grid.isEmpty else { return nil }
        let columns = TileDecoder.lumaColumns, rows = grid.count / TileDecoder.lumaColumns
        let x0 = max(0, min(columns - 1, Int(rect.minX * Double(columns))))
        let x1 = max(x0, min(columns - 1, Int(rect.maxX * Double(columns))))
        let y0 = max(0, min(rows - 1, Int(rect.minY * Double(rows))))
        let y1 = max(y0, min(rows - 1, Int(rect.maxY * Double(rows))))
        var total = 0.0
        var count = 0.0
        for y in y0...y1 {
            for x in x0...x1 {
                total += grid[y * columns + x]
                count += 1
            }
        }
        return total / count
    }

    func ground(_ plan: PicturePlan?, screen rect: CGRect, in size: CGSize) -> Ground {
        guard let plan, size.width > 1, size.height > 1 else { return .dark }
        let fill = max(size.width / CGFloat(plan.width), size.height / CGFloat(plan.height))
        let width = CGFloat(plan.width) * fill, height = CGFloat(plan.height) * fill
        let origin = CGPoint(x: (size.width - width) / 2, y: (size.height - height) / 2)
        let unit = CGRect(x: (rect.minX - origin.x) / width, y: (rect.minY - origin.y) / height, width: rect.width / width, height: rect.height / height)
        guard let light = luminance(plan, unit: unit) else { return .dark }
        return light > 0.56 ? .light : .dark
    }

    func scrim(_ plan: PicturePlan?) -> Double {
        guard let plan else { return 0.32 }
        guard let light = shades[plan.id] else { return 0.5 }
        return min(0.62, max(0.28, light * 2.3))
    }

    func landedCount(_ plan: PicturePlan, now: Date = Date()) -> Int {
        plan.tiles.filter { tile in
            guard let landing = landed[tile.id] else { return false }
            return landing.at <= now
        }.count
    }

    private func remember(_ plan: PicturePlan) {
        planJobs[plan.id] = Set(plan.tiles.map(\.id))
        for tile in plan.tiles where slots[tile.id] == nil {
            slots[tile.id] = (plan.id, tile.key, plan.width, plan.height)
        }
        if shownAt[plan.id] == nil { shownAt[plan.id] = Date() }
        if let index = recentPlans.firstIndex(of: plan.id) {
            if index == recentPlans.count - 1 { return }
            recentPlans.remove(at: index)
        }
        recentPlans.append(plan.id)
        while recentPlans.count > 3 {
            let old = recentPlans.removeFirst()
            let jobs = planJobs.removeValue(forKey: old) ?? []
            for id in jobs {
                landed[id] = nil
                takenAt[id] = nil
                slots[id] = nil
                heldIds.remove(id)
            }
            held[old] = nil
            takenOver.remove(old)
            canvases[old] = nil
            composites[old] = nil
            sparkles[old] = nil
            shades[old] = nil
            lumas[old] = nil
            shownAt[old] = nil
        }
    }

    private func fetch(_ tile: PictureTile, path: String, png: Bool, live: Bool) {
        inFlight.insert(tile.id)
        let request = TileRequest(jobId: tile.id, path: path, png: png, key: tile.key)
        let source = source()
        Task { [weak self] in
            do {
                let data = try await source.data(for: request)
                let made = try await Task.detached(priority: .userInitiated) {
                    let image = try TileDecoder.image(data, png: request.png, width: request.key.w, height: request.key.h)
                    return image
                }.value
                self?.land(request.jobId, image: made, live: live)
            } catch {
                self?.failed(request.jobId, error: error)
            }
        }
    }

    func presents(_ plan: PicturePlan?) -> PicturePlan? {
        guard let plan, takenOver.contains(plan.id) else { return nil }
        return plan
    }

    private func takeOverIfDue(_ plan: PicturePlan, now: Date) {
        guard !takenOver.contains(plan.id) else { return }
        let waited = now.timeIntervalSince(shownAt[plan.id] ?? now)
        guard immediateTakeover || plan.simulationSettled || !plan.taskOpen || waited >= Self.takeoverDelay else { return }
        takenOver.insert(plan.id)
        for item in held.removeValue(forKey: plan.id) ?? [] {
            heldIds.remove(item.id)
            land(item.id, image: item.image, live: item.live)
        }
    }

    private func land(_ id: String, image: CGImage, live: Bool) {
        inFlight.remove(id)
        retryAt[id] = nil
        if let slot = slots[id], !takenOver.contains(slot.plan) {
            heldIds.insert(id)
            held[slot.plan, default: []].append((id, image, live))
            return
        }
        let now = Date()
        blit(id, image: image)
        guard live else {
            landed[id] = LandedTile(image: image, at: now.addingTimeInterval(-Self.reveal), live: false)
            return
        }
        let at = max(now, lastLanding.addingTimeInterval(Self.stagger))
        lastLanding = at
        landed[id] = LandedTile(image: image, at: at, live: true)
    }

    private func blit(_ id: String, image: CGImage) {
        guard let slot = slots[id] else { return }
        let canvas: CGContext
        if let existing = canvases[slot.plan] {
            canvas = existing
        } else {
            guard let made = CGContext(
                data: nil,
                width: slot.width,
                height: slot.height,
                bitsPerComponent: 8,
                bytesPerRow: slot.width * 4,
                space: TileDecoder.colorSpace,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            ) else { return }
            made.interpolationQuality = .none
            canvases[slot.plan] = made
            canvas = made
        }
        canvas.draw(image, in: CGRect(x: slot.key.x0, y: slot.height - slot.key.y0 - slot.key.h, width: slot.key.w, height: slot.key.h))
        if let picture = canvas.makeImage() { composites[slot.plan] = picture }
    }

    private func failed(_ id: String, error: Error) {
        inFlight.remove(id)
        let attempts = (retryAt[id]?.attempts ?? 0) + 1
        retryAt[id] = (attempts, Date().addingTimeInterval(min(20, 0.6 * pow(2, Double(attempts - 1)))))
        print("tile \(id) failed (attempt \(attempts)): \(error.localizedDescription)")
    }

    private func checkCompletion(_ plan: PicturePlan) {
        guard !plan.tiles.isEmpty else { return }
        let settled = plan.tiles.allSatisfy { tile in
            if landed[tile.id] != nil { return true }
            if tile.state == .failed { return true }
            return !plan.taskOpen && tile.state != .accepted
        }
        let complete = plan.tiles.allSatisfy { landed[$0.id] != nil }
        if complete, sparkles[plan.id] == nil, let canvas = canvases[plan.id] {
            sparkles[plan.id] = TileDecoder.sparkles(in: canvas, width: plan.width, height: plan.height)
            shades[plan.id] = TileDecoder.shade(in: canvas, width: plan.width, height: plan.height)
            lumas[plan.id] = TileDecoder.lumaGrid(in: canvas, width: plan.width, height: plan.height)
        }
        guard settled, !completed.contains(plan.id) else { return }
        completed.insert(plan.id)
        let watchedLive = plan.tiles.contains { landed[$0.id]?.live == true }
        guard watchedLive else { return }
        let id = plan.id
        let last = plan.tiles.compactMap { landed[$0.id]?.at }.max() ?? Date()
        let finaleAt = last.addingTimeInterval(Self.reveal)
        finale[id] = finaleAt
        alone.insert(id)
        let until = finaleAt.addingTimeInterval(Self.dissolve + Self.beat)
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0.1, until.timeIntervalSinceNow)))
            self?.alone.remove(id)
        }
    }
}

enum PicturePlacement: Equatable {
    case fill
    case fit(top: CGFloat)
    case ground

    static let groundZoom: CGFloat = 1.15
}

struct PictureLayer: View {
    let plan: PicturePlan
    let store: PictureStore
    let phase: PicturePhase
    var placement = PicturePlacement.fill
    var avoid: [CGRect] = []
    @Environment(\.displayScale) private var displayScale
    @Environment(\.typeScale) private var scale

    var body: some View {
        TimelineView(.animation(minimumInterval: phase == .finished ? 1.0 / 12 : 1.0 / 60)) { timeline in
            let composite = store.composites[plan.id]
            let sparkles = store.sparkles[plan.id] ?? []
            let landed = store.landed
            let finale = store.finale[plan.id]
            let epoch = finale ?? store.shownAt[plan.id] ?? timeline.date
            let taken = store.takenAt
            Canvas(rendersAsynchronously: false) { context, size in
                draw(context, size: size, now: timeline.date, landed: landed, composite: composite, sparkles: sparkles, finale: finale, epoch: epoch, taken: taken)
            }
        }
        .ignoresSafeArea()
        .overlay { LivingPictureHook(plan: plan, phase: phase, placement: placement, source: store.source()) }
        .allowsHitTesting(false)
        .accessibilityElement()
        .accessibilityLabel("A picture made by the pool, \(plan.landedCount) of \(plan.tiles.count) pieces in")
    }

    private struct Frame {
        var origin: CGPoint
        var scale: CGFloat
        var pixel: CGFloat

        func snap(_ value: CGFloat) -> CGFloat { (value * pixel).rounded() / pixel }

        func rect(x: Int, y: Int, w: Int, h: Int) -> CGRect {
            let minX = snap(origin.x + CGFloat(x) * scale)
            let minY = snap(origin.y + CGFloat(y) * scale)
            let maxX = snap(origin.x + CGFloat(x + w) * scale)
            let maxY = snap(origin.y + CGFloat(y + h) * scale)
            return CGRect(x: minX, y: minY, width: maxX - minX, height: maxY - minY)
        }

        func rect(_ key: TileKey) -> CGRect { rect(x: key.x0, y: key.y0, w: key.w, h: key.h) }
    }

    private func frame(in size: CGSize) -> Frame {
        if case .fit(let top) = placement, size.height > size.width {
            return Frame(origin: CGPoint(x: 0, y: top), scale: size.width / CGFloat(plan.width), pixel: max(1, displayScale))
        }
        if placement == .ground, size.height > size.width {
            let fit = size.width / CGFloat(plan.width) * PicturePlacement.groundZoom
            let origin = CGPoint(x: (size.width - CGFloat(plan.width) * fit) / 2, y: size.height - CGFloat(plan.height) * fit)
            return Frame(origin: origin, scale: fit, pixel: max(1, displayScale))
        }
        let fill = max(size.width / CGFloat(plan.width), size.height / CGFloat(plan.height))
        let origin = CGPoint(x: (size.width - CGFloat(plan.width) * fill) / 2, y: (size.height - CGFloat(plan.height) * fill) / 2)
        return Frame(origin: origin, scale: fill, pixel: max(1, displayScale))
    }

    private func draw(_ context: GraphicsContext, size: CGSize, now: Date, landed: [String: LandedTile], composite: CGImage?, sparkles: [Sparkle], finale: Date?, epoch: Date, taken: [String: Date]) {
        let t = phase == .assembling ? 0 : max(0, now.timeIntervalSince(epoch))
        let frame = frame(in: size)
        let pixel = frame.pixel
        let hairline = max(1, (0.5 * scale.unit * pixel).rounded()) / pixel
        let dot = max(2, (1.7 * scale.unit * pixel).rounded()) / pixel
        let grounded = placement == .ground && size.height > size.width
        let screen = CGRect(origin: .zero, size: size)

        func progress(_ landing: LandedTile) -> Double {
            min(1, max(0, now.timeIntervalSince(landing.at) / PictureStore.reveal))
        }

        let whole = frame.rect(x: 0, y: 0, w: plan.width, h: plan.height)
        var art = context
        if grounded {
            let edge = scale.pt(44)
            let steps = 11
            art.clipToLayer { clip in
                for step in 0..<steps {
                    let t = (Double(step) + 0.5) / Double(steps)
                    guard let mask = Stipple.shading(density: t * t * (3 - 2 * t), dot: dot) else { continue }
                    let from = frame.snap(whole.minY + edge * CGFloat(step) / CGFloat(steps))
                    let to = frame.snap(whole.minY + edge * CGFloat(step + 1) / CGFloat(steps))
                    clip.fill(Path(CGRect(x: whole.minX, y: from, width: whole.width, height: to - from)), with: mask)
                }
                let solid = frame.snap(whole.minY + edge)
                clip.fill(Path(CGRect(x: whole.minX, y: solid, width: whole.width, height: whole.maxY - solid + 4)), with: .color(.white))
            }
        }

        var settled = !plan.tiles.isEmpty
        for tile in plan.tiles {
            guard let landing = landed[tile.id], progress(landing) >= 1 else {
                settled = false
                break
            }
        }

        var cells: [(tile: PictureTile, rect: CGRect, p: Double, appear: Double)] = []
        for tile in plan.tiles {
            let landing = landed[tile.id]
            let p = landing.map(progress) ?? 0
            let working = tile.state == .running || tile.state == .verifying || (tile.state == .accepted && landing == nil)
            guard p < 1, working || landing != nil || taken[tile.id] != nil else { continue }
            let rect = frame.rect(tile.key)
            guard rect.intersects(screen) else { continue }
            let appear = taken[tile.id].map { min(1, max(0, now.timeIntervalSince($0) / 0.45)) } ?? (landing == nil ? 0 : 1)
            cells.append((tile, rect, p, appear))
        }

        if !cells.isEmpty {
            var scatter = context
            scatter.clipToLayer { clip in
                for cell in cells {
                    let age = taken[cell.tile.id].map { now.timeIntervalSince($0) } ?? 0
                    let gather = min(1, max(0, age / 3))
                    guard let mask = Stipple.shading(density: 0.05 * gather, dot: dot) else { continue }
                    clip.opacity = cell.appear * (1 - cell.p)
                    clip.fill(Path(cell.rect.insetBy(dx: hairline, dy: hairline)), with: mask)
                }
            }
            for cell in cells {
                scatter.fill(Path(cell.rect), with: .color(Ink.pale.opacity(grounded ? 0.34 : 0.6)))
            }
        }

        if let composite {
            let picture = Image(decorative: composite, scale: 1).interpolation(.none)
            if settled {
                art.draw(picture, in: whole)
                for sparkle in sparkles {
                    let wave = 0.5 + 0.5 * sin(t * sparkle.speed + sparkle.phase)
                    let glint = pow(wave, 9)
                    guard glint > 0.04 else { continue }
                    let spot = frame.rect(x: Int(sparkle.x), y: Int(sparkle.y), w: 1, h: 1)
                    guard spot.intersects(screen) else { continue }
                    art.fill(Path(spot), with: .color(Ink.primary.opacity(0.62 * glint * min(1, t / 2))))
                }
            } else {
                var layer = art
                layer.clipToLayer { clip in
                    var solid = Path()
                    for tile in plan.tiles {
                        guard let landing = landed[tile.id] else { continue }
                        let p = progress(landing)
                        guard p > 0 else { continue }
                        let rect = frame.rect(tile.key)
                        guard rect.intersects(screen) else { continue }
                        if p >= 1 {
                            solid.addRect(rect)
                        } else if let mask = Stipple.shading(density: p * p * (3 - 2 * p), dot: dot) {
                            clip.fill(Path(rect), with: mask)
                        }
                    }
                    clip.fill(solid, with: .color(.white))
                }
                layer.draw(picture, in: whole)
            }
        }

        let gridAlpha: Double
        if let finale {
            gridAlpha = 1 - min(1, max(0, now.timeIntervalSince(finale) / PictureStore.dissolve))
        } else {
            gridAlpha = phase == .assembling ? 1 : 0
        }
        guard gridAlpha > 0.003 else { return }

        let nameFont = Font.system(size: max(11, scale.pt(12)), weight: .semibold)
        let inset = max(6, scale.pt(8))
        let breath = (grounded ? 0.5 : 0.72) + 0.2 * sin(now.timeIntervalSinceReferenceDate * 2 * .pi / 1.8)
        let step = 1 / pixel
        for cell in cells {
            let alpha = gridAlpha * cell.appear * (1 - cell.p)
            let outline = cell.rect.insetBy(dx: hairline / 2, dy: hairline / 2)
            context.stroke(Path(outline), with: .color(Ink.primary.opacity(breath * alpha)), lineWidth: hairline)
            guard !grounded, cell.rect.width >= scale.pt(96) else { continue }
            let name = cell.tile.selfRendering ? "this \(DeviceWords.selfNoun)" : cell.tile.renderers.first ?? ""
            guard !name.isEmpty else { continue }
            let centre = CGPoint(x: cell.rect.midX, y: cell.rect.midY)
            guard screen.insetBy(dx: inset, dy: inset).contains(centre), !avoid.contains(where: { $0.contains(centre) }) else { continue }
            let edge = Text(name).font(nameFont).foregroundStyle(Ink.navy.opacity(0.9 * alpha))
            for shift in [CGSize(width: step, height: 0), CGSize(width: -step, height: 0), CGSize(width: 0, height: step), CGSize(width: 0, height: -step)] {
                context.draw(edge, at: CGPoint(x: centre.x + shift.width, y: centre.y + shift.height), anchor: .center)
            }
            context.draw(Text(name).font(nameFont).foregroundStyle(Ink.primary.opacity(alpha)), at: centre, anchor: .center)
        }

        let visible = screen.insetBy(dx: 16, dy: 16)
        var marks: [(tile: PictureTile, age: Double)] = []
        for tile in plan.tiles where tile.selfRendered {
            guard let landing = landed[tile.id], landing.live else { continue }
            let age = now.timeIntervalSince(landing.at)
            if age > 0 && age < PictureStore.emphasis { marks.append((tile, age)) }
        }
        marks.sort { $0.age < $1.age }
        let chosen = marks.first { visible.contains(CGPoint(x: frame.rect($0.tile.key).midX, y: frame.rect($0.tile.key).midY)) } ?? marks.first
        guard let chosen else { return }
        let rect = frame.rect(chosen.tile.key)
        let alpha = min(1, chosen.age / 0.5) * min(1, max(0, (PictureStore.emphasis - chosen.age) / 1.0)) * gridAlpha
        let centred = visible.contains(CGPoint(x: rect.midX, y: rect.midY))
        let lineSize = scale.pt(15)
        let words = DeviceWords.madePiece(onScreen: centred)
        let bright = Double(chosen.tile.key.y0 + chosen.tile.key.h) / Double(max(1, plan.height)) > 0.72
        let line = Text(words)
            .font(.system(size: lineSize, weight: .bold))
            .foregroundStyle((bright ? Ink.navy : Ink.primary).opacity(alpha))
        let width = CGFloat(words.count) * lineSize * 0.56
        let height = lineSize * 1.3
        var anchor = CGPoint(x: size.width / 2 - width / 2, y: size.height * 0.42)
        if centred {
            context.stroke(Path(rect.insetBy(dx: hairline, dy: hairline)), with: .color(Ink.primary.opacity(0.95 * alpha)), lineWidth: hairline * 2)
            let x = min(max(rect.minX + inset, visible.minX), visible.maxX - width)
            let options = [rect.maxY - inset - height, rect.minY + inset]
            let y = options.first { y in
                let label = CGRect(x: x, y: y, width: width, height: height)
                return visible.contains(label) && !avoid.contains { $0.intersects(label) }
            } ?? rect.maxY - inset - height
            anchor = CGPoint(x: x, y: y)
        }
        context.draw(line, at: anchor, anchor: .topLeading)
    }
}

struct PictureCount: View {
    let plan: PicturePlan
    let store: PictureStore
    let task: TaskView?
    var compact = false
    @Environment(\.typeScale) private var scale

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.1)) { timeline in
            let landed = store.landedCount(plan, now: timeline.date)
            let total = plan.tiles.count
            HStack(alignment: .firstTextBaseline, spacing: scale.pt(compact ? 10 : 14)) {
                Text("\(landed) of \(total) pieces")
                    .foregroundStyle(Ink.primary)
                    .contentTransition(.numericText())
                Text("·").foregroundStyle(Ink.faint)
                Text(tail(landed: landed, total: total))
                    .foregroundStyle(Ink.secondary)
                    .contentTransition(.numericText())
            }
            .font(scale.mono(compact ? 20 : 28, .medium))
            .lineLimit(1)
            .fixedSize()
            .animation(Motion.quick, value: landed)
        }
        .allowsHitTesting(false)
    }

    private func tail(landed: Int, total: Int) -> String {
        if landed >= total, let task, task.state != .done, task.state != .failed { return "writing the answer" }
        let devices = plan.devices
        return "\(devices) \(devices == 1 ? "device" : "devices")"
    }
}

extension DeviceWords {
    static func madePiece(onScreen: Bool) -> String {
        #if os(macOS)
        let who = "this Mac"
        #else
        let who = "you"
        #endif
        return onScreen ? "\(who) made this piece" : "\(who) made a piece of this"
    }
}

struct AnswerParts: Equatable {
    var headline: String?
    var subline: String?
    var rest: String

    init(_ answer: String) {
        let lines = answer.components(separatedBy: "\n")
        var index = 0
        while index < lines.count, lines[index].trimmingCharacters(in: .whitespaces).isEmpty { index += 1 }
        guard index < lines.count, let first = Self.plainLine(lines[index]) else {
            headline = nil
            subline = nil
            rest = answer
            return
        }
        guard first.count <= 120 else {
            headline = Self.lead(first)
            subline = nil
            rest = answer
            return
        }
        headline = first
        index += 1
        if index < lines.count, let second = Self.plainLine(lines[index]), second.count <= 140 {
            subline = second
            index += 1
        } else {
            subline = nil
        }
        rest = lines[index...].joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func lead(_ text: String) -> String {
        if let stop = text.range(of: ". "), text.distance(from: text.startIndex, to: stop.lowerBound) <= 120 {
            return String(text[..<stop.lowerBound])
        }
        var words: [Substring] = []
        var length = 0
        for word in text.split(separator: " ") {
            if length + word.count > 96 { break }
            words.append(word)
            length += word.count + 1
        }
        return words.joined(separator: " ") + "…"
    }

    private static func plainLine(_ raw: String) -> String? {
        let line = raw.trimmingCharacters(in: .whitespaces)
        guard !line.isEmpty, !line.hasPrefix("|"), !line.hasPrefix("```"), !line.hasPrefix("- "), !line.hasPrefix("* "), !line.hasPrefix(">") else { return nil }
        let stripped = line
            .drop(while: { $0 == "#" })
            .replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: "__", with: "")
            .replacingOccurrences(of: "`", with: "")
            .trimmingCharacters(in: .whitespaces)
        return stripped.isEmpty ? nil : stripped
    }
}
