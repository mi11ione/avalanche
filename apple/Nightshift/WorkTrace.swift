import SwiftUI
import NightshiftCore

#if os(macOS)
import AppKit
import NightshiftSky

private extension KeyedDecodingContainer {
    func loose<T: Decodable>(_ key: Key) -> T? {
        (try? decodeIfPresent(T.self, forKey: key)) ?? nil
    }
}

struct WorkRead: Decodable, Equatable, Sendable, Identifiable {
    var jobId: String?
    var state: String?
    var device: String?
    var host: String?
    var source: String?
    var quote: String?
    var value: String?
    var checked = false

    enum Keys: String, CodingKey { case jobId, state, device, host, source, quote, value, checked }

    init(from decoder: Decoder) throws {
        guard let box = try? decoder.container(keyedBy: Keys.self) else { return }
        jobId = box.loose(.jobId)
        state = box.loose(.state)
        device = box.loose(.device)
        host = box.loose(.host)
        source = box.loose(.source)
        quote = box.loose(.quote)
        value = box.loose(.value)
        checked = box.loose(.checked) ?? false
    }

    var id: String { jobId ?? "\(host ?? "")|\(source ?? "")|\(device ?? "")" }
    var name: String { source ?? host ?? "a live page" }
    var seen: Bool { state == "running" || state == "accepted" || state == "failed" }
    var line: String? {
        guard state == "accepted", let quote else { return nil }
        let flat = quote.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return flat.isEmpty ? nil : flat
    }
}

struct WorkPair: Decodable, Equatable, Sendable {
    var jobId: String?
    var a: String?
    var b: String?
    var agree = false
    var single = false

    enum Keys: String, CodingKey { case jobId, a, b, agree, single }

    init(from decoder: Decoder) throws {
        guard let box = try? decoder.container(keyedBy: Keys.self) else { return }
        jobId = box.loose(.jobId)
        a = box.loose(.a)
        b = box.loose(.b)
        agree = box.loose(.agree) ?? false
        single = box.loose(.single) ?? false
    }
}

struct WorkSim: Decodable, Equatable, Sendable {
    var label: String?
    var nights: Double?
    var nightsPlanned: Double?
    var shardsDone: Double?
    var shardsTotal: Double?
    var bins: [Double] = []
    var binMin: Double?
    var binMax: Double?
    var threshold: Double?
    var pairs: [WorkPair] = []

    enum Keys: String, CodingKey { case label, nights, nightsPlanned, shardsDone, shardsTotal, bins, binMin, binMax, threshold, pairs }

    init(from decoder: Decoder) throws {
        guard let box = try? decoder.container(keyedBy: Keys.self) else { return }
        label = box.loose(.label)
        nights = box.loose(.nights)
        nightsPlanned = box.loose(.nightsPlanned)
        shardsDone = box.loose(.shardsDone)
        shardsTotal = box.loose(.shardsTotal)
        let raw: [Double] = box.loose(.bins) ?? []
        bins = raw.map { $0.isFinite ? max(0, $0) : 0 }
        binMin = box.loose(.binMin)
        binMax = box.loose(.binMax)
        threshold = box.loose(.threshold)
        pairs = box.loose(.pairs) ?? []
    }
}

struct WorkPicture: Decodable, Equatable, Sendable {
    var done: Double?
    var total: Double?
    var width: Double?
    var height: Double?

    enum Keys: String, CodingKey { case done, total, width, height }

    init(from decoder: Decoder) throws {
        guard let box = try? decoder.container(keyedBy: Keys.self) else { return }
        done = box.loose(.done)
        total = box.loose(.total)
        width = box.loose(.width)
        height = box.loose(.height)
    }
}

struct WorkProof: Decodable, Equatable, Sendable {
    var quotesChecked: Double?
    var pages: Double?
    var gpuJobs: Double?
    var gpuCheckedOnTwo: Double?
    var nights: Double?
    var pixels: Double?

    enum Keys: String, CodingKey { case quotesChecked, pages, gpuJobs, gpuCheckedOnTwo, nights, pixels }

    init(from decoder: Decoder) throws {
        guard let box = try? decoder.container(keyedBy: Keys.self) else { return }
        quotesChecked = box.loose(.quotesChecked)
        pages = box.loose(.pages)
        gpuJobs = box.loose(.gpuJobs)
        gpuCheckedOnTwo = box.loose(.gpuCheckedOnTwo)
        nights = box.loose(.nights)
        pixels = box.loose(.pixels)
    }

    static func whole(_ value: Double?) -> Int? {
        guard let value, value.isFinite, value >= 1, value < 1e15 else { return nil }
        return Int(value.rounded())
    }

    static func counted(_ count: Int, _ one: String, _ many: String) -> String {
        "\(Credits.grouped(count)) \(count == 1 ? one : many)"
    }

    var quotesLine: String? {
        guard let quotes = Self.whole(quotesChecked) else { return nil }
        var line = Self.counted(quotes, "quote", "quotes") + " checked"
        if let pages = Self.whole(pages) { line += " on " + Self.counted(pages, "page", "pages") }
        return line
    }

    var line: String? {
        var parts: [String] = []
        if let quotesLine { parts.append(quotesLine) }
        if let nights = Self.whole(nights) { parts.append(Self.counted(nights, "simulated night", "simulated nights")) }
        if let jobs = Self.whole(gpuJobs) {
            let twice = Self.whole(gpuCheckedOnTwo) ?? 0
            var part = Self.counted(jobs, "GPU job", "GPU jobs")
            if twice >= jobs {
                part += jobs == 1 ? ", on two devices" : ", each on two devices"
            } else if twice > 0 {
                part += ", \(Credits.grouped(twice)) on two devices"
            }
            parts.append(part)
        }
        if let pixels = Self.whole(pixels) { parts.append(Self.counted(pixels, "pixel", "pixels")) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

struct WorkSnapshot: Decodable, Equatable, Sendable {
    var taskId: String?
    var state: String?
    var reads: [WorkRead] = []
    var sim: WorkSim?
    var picture: WorkPicture?
    var proof: WorkProof?

    enum Keys: String, CodingKey { case taskId, state, reads, sim, picture, proof }

    init(from decoder: Decoder) throws {
        guard let box = try? decoder.container(keyedBy: Keys.self) else { return }
        taskId = box.loose(.taskId)
        state = box.loose(.state)
        reads = box.loose(.reads) ?? []
        sim = box.contains(.sim) ? box.loose(.sim) : nil
        picture = box.contains(.picture) ? box.loose(.picture) : nil
        proof = box.loose(.proof)
    }

    var quotesLine: String? {
        if let line = proof?.quotesLine { return line }
        let checked = reads.filter { $0.state == "accepted" && $0.checked && $0.quote != nil }
        guard !checked.isEmpty else { return nil }
        let pages = Set(checked.map { $0.host ?? $0.name }).count
        return WorkProof.counted(checked.count, "quote", "quotes") + " checked on " + WorkProof.counted(pages, "page", "pages")
    }
}

enum WorkAct: Equatable {
    case none, reading, simulating

    static func of(_ snapshot: WorkSnapshot?, live: Bool, yields: Bool, settled: Bool) -> WorkAct {
        guard live, !yields, let snapshot else { return .none }
        if let sim = snapshot.sim {
            let open = snapshot.reads.contains { $0.state == "queued" || $0.state == "running" }
            let begun = (sim.shardsDone ?? 0) > 0 || !sim.pairs.isEmpty || (sim.nights ?? 0) > 0
            if begun || !open { return settled || !WorkTrace.simulatingOn ? .none : .simulating }
        }
        if snapshot.picture != nil, snapshot.sim == nil { return .none }
        return WorkTrace.readingOn && snapshot.reads.contains(where: \.seen) ? .reading : .none
    }
}

struct WorkReadout: Equatable {
    var at: CGPoint
    var text: String
}

struct WorkBusy {
    var at: CGPoint
    var job: UInt64
    var gpu: Bool
    var done: Bool
}

struct WorkGeometry {
    var size = CGSize.zero
    var stars: [String: CGPoint] = [:]
    var spare: [CGPoint] = []
    var pole = CGPoint.zero
    var plot = CGRect.zero
    var dot: CGFloat = 1.5
    var unit: CGFloat = 1
    var readouts: [WorkReadout] = []
    var busy: [WorkBusy] = []
    var row = CGPoint.zero
    var column = CGRect.zero
    var masthead = CGRect.zero
    var avoid = CGRect.zero

    func star(_ name: String?) -> CGPoint? {
        guard let name, !name.isEmpty else { return nil }
        if let point = stars[name] { return point }
        guard !spare.isEmpty else { return nil }
        return spare[Int(WorkField.hash(name) % UInt64(spare.count))]
    }
}

final class WorkField: @unchecked Sendable {
    struct Dot {
        var shard: Int32
        var bin: Int16
        var side: UInt8
        var delay: Float
        var span: Float
        var jitter: Float
        var sway: Float
    }

    struct Shard {
        var id: Int32
        var delta: [Double]
        var from: [String]
        var start: Double
        var ends: Double
        var assigned: [Int32]
        var landed: [Int32]
        var points: [CGPoint] = []
        var bends: [CGFloat] = []
    }

    struct Page {
        var id: String
        var host: String
        var device: String
        var previous: String?
        var movedAt: Double
        var slot: Int
        var openedAt: Double
        var acceptedAt: Double?
        var failedAt: Double?
        var seed: UInt64
        var cell = -1
        var lap = 0
    }

    struct Packet {
        var a: CGPoint
        var c: CGPoint
        var b: CGPoint
        var start: Double
        var span: Double
        var tone: UInt8
    }

    struct Link {
        var at: CGPoint
        var born: Double
        var seen: Double
        var next: Double
        var working: Bool
        var phase: Double
    }

    struct Web {
        var id: String
        var device: String
        var host: String
        var slot: Int
        var born: Double
        var until: Double
    }

    static let travel = 1.0
    static let linger = 0.8
    static let spacing = 0.34
    static let rowPulses = false
    static let ice = Color(red: 0.624, green: 0.769, blue: 1.0)
    static let snow = Color(red: 0.957, green: 0.973, blue: 1.0)
    static let mint = Color(red: 0.286, green: 0.89, blue: 0.706)
    static let pale = Color(red: 0.788, green: 1.0, blue: 0.941)
    static let tiltCos = CGFloat(cos(-0.35))
    static let tiltSin = CGFloat(sin(-0.35))

    private var packets: [Packet] = []
    private var links: [Link] = []
    private var webs: [Web] = []
    private var bursts: [Double] = []
    private var assigned: Set<UInt64> = []
    private var returned: Set<UInt64> = []
    private var placed: [CGRect] = []

    private static func point(_ a: CGPoint, _ c: CGPoint, _ b: CGPoint, _ t: CGFloat) -> CGPoint {
        let u = 1 - t
        return CGPoint(x: u * u * a.x + 2 * t * u * c.x + t * t * b.x, y: u * u * a.y + 2 * t * u * c.y + t * t * b.y)
    }

    private static func ease(_ t: Double) -> Double {
        let x = min(1, max(0, t))
        return x * x * (3 - 2 * x)
    }

    private func arc(to star: CGPoint) -> CGPoint {
        let pole = geometry.pole
        let dx = star.x - pole.x
        let dy = star.y - pole.y
        let length = max(1, hypot(dx, dy))
        var nx = -dy / length
        var ny = dx / length
        if nx < 0 {
            nx = -nx
            ny = -ny
        }
        let bow = 0.2 * dx
        return CGPoint(x: (pole.x + star.x) / 2 + nx * bow, y: (pole.y + star.y) / 2 + ny * bow)
    }

    private func bow(_ star: CGPoint, _ edge: CGPoint) -> CGPoint {
        if edge.y < 4 { return CGPoint(x: (star.x + edge.x) / 2 + 26 * geometry.unit, y: (star.y + edge.y) / 2) }
        return CGPoint(x: (star.x + edge.x) / 2, y: (star.y + edge.y) / 2 - abs(edge.x - star.x) * 0.12)
    }

    private func linkable(_ star: CGPoint) -> Bool {
        if hypot(star.x - geometry.pole.x, star.y - geometry.pole.y) < 30 * geometry.unit { return false }
        return !(star.x < geometry.avoid.maxX && star.y > geometry.avoid.minY - 12 * geometry.unit)
    }

    private func send(_ a: CGPoint, _ c: CGPoint, _ b: CGPoint, at start: Double, span: Double, tone: UInt8) {
        guard packets.count < 96 else { return }
        packets.append(Packet(a: a, c: c, b: b, start: start, span: span, tone: tone))
    }

    private func slot(on star: CGPoint, now: Double) -> Double? {
        guard let index = links.firstIndex(where: { abs($0.at.x - star.x) < 2 && abs($0.at.y - star.y) < 2 }) else { return now }
        let start = max(now, links[index].next)
        guard start - now < 0.7 else { return nil }
        links[index].next = start + Self.spacing
        return start
    }

    private func reach(_ web: Web) -> (CGPoint, CGPoint)? {
        guard let star = geometry.star(web.device) else { return nil }
        let unit = geometry.unit
        let size = geometry.size
        let right = star.x >= size.width / 2
        if !right, star.y > geometry.avoid.minY - 12 * unit { return nil }
        if !right {
            return (star, CGPoint(x: star.x + (CGFloat(web.slot) * 64 - 30) * unit, y: 2))
        }
        let low = (right ? 44 : 112) * unit
        let high = right ? geometry.plot.minY - 30 * unit : geometry.avoid.minY - 26 * unit
        guard high - low > 60 * unit else { return nil }
        let gap = min(52 * unit, (high - low) / 3)
        let base = min(high - gap * 3, max(low, star.y - gap * 1.5))
        return (star, CGPoint(x: right ? size.width - 4 : 4, y: base + CGFloat(web.slot) * gap))
    }

    func web(_ read: WorkRead, at now: Double) {
        guard let device = read.device, !device.isEmpty, !webs.contains(where: { $0.id == read.id }) else { return }
        let taken = webs.filter { $0.device == device }.map(\.slot)
        guard let free = (0..<4).first(where: { !taken.contains($0) }) else { return }
        let web = Web(id: read.id, device: device, host: (read.host ?? read.name).replacingOccurrences(of: "www.", with: ""), slot: free, born: now, until: 0)
        webs.append(web)
        if let (star, edge) = reach(web) {
            send(star, bow(star, edge), edge, at: now, span: 0.9, tone: 0)
        }
    }

    func unweb(_ id: String, at now: Double, fetched: Bool) -> Bool {
        guard let index = webs.firstIndex(where: { $0.id == id }), webs[index].until == 0 else { return false }
        webs[index].until = now + (fetched ? 0.8 : 0.4)
        if fetched, let (star, edge) = reach(webs[index]) {
            send(edge, bow(star, edge), star, at: now, span: 0.6, tone: 1)
            return true
        }
        return false
    }

    func result(from name: String?, at now: Double, toRow: Bool) {
        let pole = geometry.pole
        let unit = geometry.unit
        let star = geometry.star(name) ?? pole
        var start = now
        if linkable(star), let free = slot(on: star, now: now) {
            send(star, arc(to: star), pole, at: free, span: Self.travel, tone: 1)
            start = free
        }
        bursts.append(start + Self.travel)
        if bursts.count > 16 { bursts.removeFirst(bursts.count - 16) }
        if toRow, geometry.row != .zero, Self.rowPulses {
            let elbow = CGPoint(x: geometry.avoid.maxX + 54 * unit, y: geometry.row.y)
            send(pole, CGPoint(x: elbow.x + 70 * unit, y: pole.y), elbow, at: start + Self.travel, span: 0.8, tone: 1)
            send(elbow, CGPoint(x: (elbow.x + geometry.row.x) / 2, y: elbow.y), geometry.row, at: start + Self.travel + 0.8, span: 0.5, tone: 1)
        }
    }

    private func verified(_ sources: [String], at now: Double) -> Double {
        guard !sources.isEmpty, geometry.plot.width > 0 else { return now }
        let pole = geometry.pole
        bursts.append(now)
        if bursts.count > 16 { bursts.removeFirst(bursts.count - 16) }
        let top = CGPoint(x: geometry.plot.midX, y: geometry.plot.minY - 12 * geometry.unit)
        send(pole, CGPoint(x: top.x + geometry.size.width * 0.1, y: pole.y), top, at: now + 0.1, span: Self.travel, tone: 1)
        return now + 0.1 + Self.travel
    }

    private func disc(_ context: inout GraphicsContext, at p: CGPoint, radius: CGFloat, color: Color) {
        context.fill(Path(ellipseIn: CGRect(x: p.x - radius, y: p.y - radius, width: radius * 2, height: radius * 2)), with: .color(color))
    }

    private func halo(_ context: inout GraphicsContext, at p: CGPoint, radius: CGFloat, color: Color, strength: Double) {
        let rect = CGRect(x: p.x - radius, y: p.y - radius, width: radius * 2, height: radius * 2)
        context.fill(Path(ellipseIn: rect), with: .radialGradient(Gradient(colors: [color.opacity(strength), color.opacity(strength * 0.35), color.opacity(0)]), center: p, startRadius: 0, endRadius: radius))
    }

    private func comet(_ context: inout GraphicsContext, _ a: CGPoint, _ c: CGPoint, _ b: CGPoint, at t: Double, head: Color, core: Color, size: CGFloat, alpha: Double) {
        let unit = geometry.unit
        var path = Path()
        path.move(to: a)
        path.addQuadCurve(to: b, control: c)
        let tail = 0.25
        for j in 0..<12 {
            let from = t - tail * Double(12 - j) / 12
            let to = t - tail * Double(11 - j) / 12
            guard to > 0 else { continue }
            let fade = Double(j + 1) / 12
            let piece = path.trimmedPath(from: max(0, from), to: min(1, to))
            context.stroke(piece, with: .color(head.opacity(0.28 * fade * alpha)), style: StrokeStyle(lineWidth: 6 * unit, lineCap: .round))
            context.stroke(piece, with: .color(core.opacity(0.95 * fade * alpha)), style: StrokeStyle(lineWidth: 2 * unit, lineCap: .round))
        }
        let p = Self.point(a, c, b, CGFloat(t))
        halo(&context, at: p, radius: size * 4 * unit, color: head, strength: 0.55 * alpha)
        disc(&context, at: p, radius: size * unit, color: core.opacity(alpha))
    }

    private func drawNetwork(_ context: inout GraphicsContext, now: Double, font: Font) {
        let pole = geometry.pole
        let unit = geometry.unit
        for index in links.indices { links[index].working = false }
        for entry in geometry.busy {
            let point = entry.at
            var found = links.firstIndex(where: { abs($0.at.x - point.x) < 2 && abs($0.at.y - point.y) < 2 })
            if found == nil, links.count < 32 {
                links.append(Link(at: point, born: now, seen: now, next: now, working: false, phase: Self.unit(UInt64(abs(Int(point.x * 7 + point.y * 13))))))
                found = links.count - 1
            }
            guard let index = found else { continue }
            links[index].seen = now
            if !entry.done { links[index].working = true }
            guard linkable(point) else { continue }
            if assigned.count < 4096, assigned.insert(entry.job).inserted, let free = slot(on: point, now: now) {
                send(pole, arc(to: point), point, at: free, span: Self.travel, tone: 0)
            }
            if entry.done, entry.gpu, returned.count < 4096, returned.insert(entry.job).inserted, let free = slot(on: point, now: now) {
                send(point, arc(to: point), pole, at: free, span: Self.travel, tone: 1)
            }
        }
        if links.contains(where: { now - $0.seen > Self.linger }) { links.removeAll { now - $0.seen > Self.linger } }
        if webs.contains(where: { $0.until > 0 && now > $0.until }) { webs.removeAll { $0.until > 0 && now > $0.until } }
        guard !links.isEmpty || !webs.isEmpty || !packets.isEmpty || !bursts.isEmpty else { return }
        var glow = context
        glow.blendMode = .plusLighter
        for link in links where linkable(link.at) {
            let grow = Self.ease((now - link.born) / 0.4)
            let fade = 1 - Self.ease((now - link.seen) / Self.linger)
            let alpha = grow * fade
            guard alpha > 0.01 else { continue }
            var path = Path()
            path.move(to: pole)
            path.addQuadCurve(to: link.at, control: arc(to: link.at))
            let shade = Gradient(stops: [
                .init(color: Self.ice.opacity(0.25 * alpha), location: 0),
                .init(color: Self.ice.opacity(0.7 * alpha), location: 0.5),
                .init(color: Self.snow.opacity(0.85 * alpha), location: 0.85),
                .init(color: Self.snow.opacity(0.4 * alpha), location: 1),
            ])
            glow.stroke(path, with: .color(Self.ice.opacity(0.12 * alpha)), style: StrokeStyle(lineWidth: 7 * unit, lineCap: .round))
            glow.stroke(path, with: .linearGradient(shade, startPoint: pole, endPoint: link.at), style: StrokeStyle(lineWidth: 1.6 * unit, lineCap: .round))
            if link.working {
                let cycle = ((now - link.born) / 2.2 + link.phase).truncatingRemainder(dividingBy: 1)
                comet(&glow, pole, arc(to: link.at), link.at, at: Self.ease(cycle), head: Self.ice, core: Self.snow, size: 2.2, alpha: 0.75 * alpha * sin(Double.pi * cycle))
            }
        }
        var inked = context
        inked.addFilter(.shadow(color: Ink.navy.opacity(0.9), radius: 2))
        placed.removeAll(keepingCapacity: true)
        for web in webs {
            guard let (star, edge) = reach(web) else { continue }
            let grow = Self.ease((now - web.born) / 0.4)
            let fade = web.until > 0 ? min(1, max(0, (web.until - now) / 0.8)) : 1
            let alpha = grow * fade
            guard alpha > 0.01 else { continue }
            let control = bow(star, edge)
            var path = Path()
            path.move(to: star)
            path.addQuadCurve(to: edge, control: control)
            glow.stroke(path, with: .color(Self.snow.opacity(0.85 * alpha)), style: StrokeStyle(lineWidth: 2 * unit, lineCap: .round, dash: [0.1, 7 * unit], dashPhase: CGFloat(-now * 8) * unit))
            if web.until == 0 {
                let cycle = ((now - web.born) / 2.4).truncatingRemainder(dividingBy: 1)
                if cycle < 0.5 {
                    comet(&glow, star, control, edge, at: Self.ease(cycle * 2), head: Self.ice, core: Self.snow, size: 1.8, alpha: alpha)
                } else {
                    comet(&glow, edge, control, star, at: Self.ease(cycle * 2 - 1), head: Self.ice, core: Self.snow, size: 1.8, alpha: alpha)
                }
            }
            let mid = Self.point(star, control, edge, 0.55)
            let label = inked.resolve(Text(web.host).font(font).foregroundStyle(Ink.primary.opacity(0.92 * alpha)))
            let measured = label.measure(in: geometry.size)
            var box = CGRect(x: mid.x - measured.width / 2, y: mid.y - 9 * unit - measured.height, width: measured.width, height: measured.height)
            if box.intersects(geometry.masthead.insetBy(dx: -10 * unit, dy: -10 * unit)) { box.origin.x = max(box.minX, geometry.masthead.maxX + 14 * unit) }
            box.origin.x = min(max(8 * unit, box.minX), geometry.size.width - box.width - 8 * unit)
            box.origin.y = max(4 * unit, box.minY)
            var free = false
            for shift in [0, 1, -1, 2, -2] as [CGFloat] {
                let moved = box.offsetBy(dx: 0, dy: shift * (measured.height + 4 * unit))
                if !placed.contains(where: { $0.intersects(moved) }) {
                    box = moved
                    free = true
                    break
                }
            }
            guard free else { continue }
            if placed.count < 16 { placed.append(box) }
            inked.draw(label, in: box)
        }
        for packet in packets {
            let raw = (now - packet.start) / packet.span
            guard raw >= 0, raw <= 1 else { continue }
            let mint = packet.tone == 1
            comet(&glow, packet.a, packet.c, packet.b, at: Self.ease(raw), head: mint ? Self.mint : Self.ice, core: mint ? Self.pale : Self.snow, size: 3, alpha: 1)
        }
        if packets.contains(where: { now > $0.start + $0.span }) { packets.removeAll { now > $0.start + $0.span } }
        if bursts.contains(where: { now - $0 > 0.9 }) { bursts.removeAll { now - $0 > 0.9 } }
    }

    static let capacity = 4096
    static let flight = 0.5
    static let carry = 0.95

    var geometry = WorkGeometry()
    var threshold: Double?
    var mark: String?
    var simulating = false

    private var base: [Double] = []
    private var target: [Double] = []
    private var shown: [Double] = []
    private var shards: [Shard] = []
    private var dots: [Dot] = []
    private var seenPairs: Set<String> = []
    private var closed: Set<String> = []
    private var flashes: [(String, Double)] = []
    private var nextShard: Int32 = 0
    private var seed: UInt64 = 0x2545_F491_4F6C_DD1D
    private var peak = 0.0
    private var peakTarget = 0.0
    private var lastDraw = 0.0
    private(set) var pages: [Page] = []

    init() {
        dots.reserveCapacity(Self.capacity)
        packets.reserveCapacity(96)
        links.reserveCapacity(32)
        webs.reserveCapacity(16)
        bursts.reserveCapacity(16)
    }

    static func hash(_ text: String) -> UInt64 {
        var value: UInt64 = 1_469_598_103_934_665_603
        for byte in text.utf8 { value = (value ^ UInt64(byte)) &* 1_099_511_628_211 }
        return value
    }

    static func unit(_ value: UInt64) -> Double {
        var x = value &* 0x9E37_79B9_7F4A_7C15
        x ^= x >> 29
        x = x &* 0xBF58_476D_1CE4_E5B9
        x ^= x >> 32
        return Double(x >> 40) / Double(1 << 24)
    }

    private func random() -> Double {
        seed = seed &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
        return Double(seed >> 40) / Double(1 << 24)
    }

    func reset() {
        base = []
        target = []
        shown = []
        shards = []
        dots.removeAll(keepingCapacity: true)
        seenPairs = []
        closed = []
        flashes = []
        packets.removeAll(keepingCapacity: true)
        links.removeAll(keepingCapacity: true)
        webs.removeAll(keepingCapacity: true)
        bursts.removeAll(keepingCapacity: true)
        assigned.removeAll(keepingCapacity: true)
        returned.removeAll(keepingCapacity: true)
        pages = []
        peak = 0
        peakTarget = 0
        threshold = nil
        mark = nil
    }

    func take(_ sim: WorkSim, at now: Double) {
        let bins = Array(sim.bins.prefix(64))
        var sources: [String] = []
        for pair in sim.pairs {
            let key = "\(pair.jobId ?? "")|\(pair.a ?? "")|\(pair.b ?? "")|\(pair.agree)"
            guard seenPairs.insert(key).inserted, pair.agree || pair.single else { continue }
            if let a = pair.a, !a.isEmpty { sources.append(a) }
            if !pair.single, let b = pair.b, !b.isEmpty { sources.append(b) }
        }
        let span = (sim.binMax ?? 0) - (sim.binMin ?? 0)
        if let value = sim.threshold, span > 0, let low = sim.binMin {
            let at = (value - low) / span
            threshold = at >= 0 && at <= 1 ? at : nil
        } else {
            threshold = nil
        }
        guard bins != target else { return }
        if bins.count != target.count {
            base = bins.map { _ in 0 }
            shards = []
            dots.removeAll(keepingCapacity: true)
            target = base
        }
        let delta = bins.indices.map { max(0, bins[$0] - target[$0]) }
        if zip(bins, target).contains(where: { $0 < $1 }) {
            base = bins
            shards = []
            dots.removeAll(keepingCapacity: true)
        }
        target = bins
        var share = 1.0
        if let planned = sim.nightsPlanned, let nights = sim.nights, planned > 0, nights > 0 {
            share = min(1, nights / planned)
        } else if let total = sim.shardsTotal, let done = sim.shardsDone, total > 0, done > 0 {
            share = min(1, done / total)
        }
        peakTarget = (bins.max() ?? 0) / max(0.02, share)
        if peak <= 0 { peak = peakTarget }
        spawn(delta, from: Array(sources.suffix(6)), at: now)
    }

    private func spawn(_ delta: [Double], from sources: [String], at now: Double) {
        let sum = delta.reduce(0, +)
        guard sum > 0, shards.count < 12 else {
            if sum > 0 { for index in delta.indices where index < base.count { base[index] += delta[index] } }
            return
        }
        let streams: [String] = []
        let each = 0
        let begin = verified(sources, at: now)
        var shard = Shard(
            id: nextShard,
            delta: delta,
            from: streams,
            start: begin,
            ends: begin + Self.flight,
            assigned: delta.map { _ in 0 },
            landed: delta.map { _ in 0 }
        )
        nextShard += 1
        if each > 0 {
            var running = 0.0
            let ladder = delta.map { value -> Double in
                running += value / sum
                return running
            }
            for side in streams.indices {
                for index in 0..<each {
                    let pick = (Double(index) + random()) / Double(each)
                    let bin = ladder.firstIndex { $0 >= pick } ?? (delta.count - 1)
                    shard.assigned[bin] += 1
                    dots.append(Dot(
                        shard: shard.id,
                        bin: Int16(bin),
                        side: UInt8(side),
                        delay: Float(random() * 0.62),
                        span: Float(0.72 + random() * 0.36),
                        jitter: Float(random()),
                        sway: Float(random() * 2 - 1)
                    ))
                }
            }
        }
        shards.append(shard)
    }

    func open(_ read: WorkRead, at now: Double) {
        guard let device = read.device, !device.isEmpty else { return }
        if let index = pages.firstIndex(where: { $0.id == read.id }) {
            if pages[index].device != device, pages[index].acceptedAt == nil {
                pages[index].previous = pages[index].device
                pages[index].device = device
                pages[index].movedAt = now
            }
            if read.state == "accepted", pages[index].acceptedAt == nil, pages[index].failedAt == nil { pages[index].acceptedAt = now }
            if read.state == "failed", pages[index].failedAt == nil, pages[index].acceptedAt == nil { pages[index].failedAt = now }
            return
        }
        guard read.state == "running" || read.state == "accepted", pages.count < 24, !closed.contains(read.id) else { return }
        let together = pages.map(\.slot)
        var slot = 0
        while together.contains(slot) { slot += 1 }
        var page = Page(
            id: read.id,
            host: (read.host ?? read.name).replacingOccurrences(of: "www.", with: ""),
            device: device,
            previous: nil,
            movedAt: now,
            slot: slot,
            openedAt: now,
            acceptedAt: read.state == "accepted" ? now + 0.25 : nil,
            failedAt: nil,
            seed: Self.hash(read.id)
        )
        shelve()
        place(&page)
        pages.append(page)
    }

    func draw(_ context: inout GraphicsContext, now: Double, hostFont: Font, markFont: Font) {
        let step = lastDraw > 0 ? min(0.1, max(0, now - lastDraw)) : 0
        lastDraw = now
        peak += (peakTarget - peak) * (1 - exp(-step / 0.3))
        let dot = geometry.dot
        drawNetwork(&context, now: now, font: hostFont)
        guard simulating else { return }
        let plot = geometry.plot
        let count = target.count
        if count > 0, plot.width > dot * 16, plot.height > dot * 8 {
            for index in shards.indices {
                for bin in shards[index].landed.indices { shards[index].landed[bin] = 0 }
                if shards[index].points.count != shards[index].from.count {
                    shards[index].points = shards[index].from.map { _ in .zero }
                    shards[index].bends = shards[index].from.map { _ in 0 }
                }
                for side in shards[index].from.indices {
                    let star = geometry.star(shards[index].from[side]) ?? geometry.pole
                    shards[index].points[side] = star
                    shards[index].bends[side] = bend(from: star, floor: plot.maxY, left: plot.minX)
                }
            }
            var cursor = 0
            for particle in dots {
                if cursor >= shards.count || shards[cursor].id != particle.shard {
                    guard let index = shards.firstIndex(where: { $0.id == particle.shard }) else { continue }
                    cursor = index
                }
                if now - shards[cursor].start - Double(particle.delay) >= Double(particle.span) {
                    shards[cursor].landed[Int(particle.bin)] += 1
                }
            }
            if shown.count != count { shown = [Double](repeating: 0, count: count) }
            for bin in 0..<count { shown[bin] = bin < base.count ? base[bin] : 0 }
            for shard in shards {
                let linear = min(1, max(0, (now - shard.start) / max(0.01, shard.ends - shard.start)))
                let whole = 1 - (1 - linear) * (1 - linear) * (1 - linear)
                for bin in 0..<min(count, shard.delta.count) {
                    let part = shard.assigned[bin] > 0 ? Double(shard.landed[bin]) / Double(shard.assigned[bin]) : whole
                    shown[bin] += shard.delta[bin] * part
                }
            }
            let cells = Int(plot.width / dot)
            let pitch = max(2, cells / count)
            let gap = pitch >= 7 ? 2 : 1
            let bar = max(1, pitch - gap)
            let rows = Int(plot.height / dot)
            let floorY = (plot.maxY / dot).rounded(.down) * dot
            let left = (plot.minX / dot).rounded(.down) * dot
            let scale = peak > 0 ? 1 / peak : 0
            let bands: [(Double, Double)] = [(0.0, 0.9), (0.34, 0.7), (0.67, 0.5)]
            for bin in 0..<count {
                let tall = min(rows, Int((shown[bin] * scale * Double(rows - 1)).rounded()))
                guard tall > 0 else { continue }
                let lit = threshold.map { (Double(bin) + 0.5) / Double(count) >= $0 } ?? true
                let x = left + CGFloat(bin * pitch) * dot
                let wide = CGFloat(bar) * dot
                let body = max(0, tall - 1)
                for (order, band) in bands.enumerated() {
                    let low = Int((Double(rows) * band.0).rounded())
                    let high = order + 1 < bands.count ? Int((Double(rows) * bands[order + 1].0).rounded()) : rows
                    let from = min(body, low)
                    let to = min(body, high)
                    guard to > from else { continue }
                    let rect = CGRect(x: x, y: floorY - CGFloat(to) * dot, width: wide, height: CGFloat(to - from) * dot)
                    if let shading = WorkDots.shading(tone: lit ? 1 : 0, density: 0.8 + band.1 * 0.2, dot: dot) {
                        context.fill(Path(rect), with: shading)
                    }
                }
                let cap = CGRect(x: x, y: floorY - CGFloat(tall) * dot, width: wide, height: dot)
                if let shading = WorkDots.shading(tone: 2, density: 1, dot: dot) {
                    context.fill(Path(cap), with: shading)
                }
            }
            if let threshold {
                let column = Int((threshold * Double(count)).rounded())
                let x = left + (CGFloat(column * pitch) - CGFloat(gap + 1) / 2) * dot
                let top = floorY - CGFloat(rows) * dot
                context.fill(Path(CGRect(x: x, y: top - dot * 6, width: dot * 2, height: floorY - top + dot * 8)), with: .color(Ink.primary))
                if let mark {
                    var inked = context
                    inked.addFilter(.shadow(color: Ink.navy.opacity(0.95), radius: 2))
                    let text = inked.resolve(Text(mark).font(markFont).foregroundStyle(Ink.primary))
                    inked.draw(text, at: CGPoint(x: x + dot * 7, y: top), anchor: .leading)
                }
            }
            if shards.contains(where: { now >= $0.ends }) {
                for shard in shards where now >= shard.ends {
                    for bin in 0..<min(base.count, shard.delta.count) { base[bin] += shard.delta[bin] }
                    dots.removeAll { $0.shard == shard.id }
                }
                shards.removeAll { now >= $0.ends }
            }
        }
        if !geometry.readouts.isEmpty {
            var inked = context
            inked.addFilter(.shadow(color: Ink.navy.opacity(0.95), radius: 2))
            for readout in geometry.readouts {
                let text = inked.resolve(Text(readout.text).font(hostFont).foregroundStyle(Ink.primary.opacity(0.92)))
                inked.draw(text, at: CGPoint(x: readout.at.x, y: readout.at.y + 30 * geometry.unit), anchor: .top)
            }
        }
    }

    private func bend(from star: CGPoint, floor: CGFloat, left: CGFloat) -> CGFloat {
        let zone = geometry.avoid
        guard zone.width > 0, star.x < zone.maxX, star.y < zone.maxY, floor > star.y + 1 else { return 0 }
        let need = zone.maxX + 26 * geometry.unit
        var most = need
        for edge in [zone.minY, zone.maxY] {
            let t = min(0.92, max(0.12, ((edge - star.y) / (floor - star.y)).squareRoot()))
            let value = (need - (1 - t) * (1 - t) * star.x - t * t * left) / (2 * t * (1 - t))
            most = max(most, value)
        }
        return min(most, geometry.size.width * 1.6)
    }

    private func anchor(_ page: Page, now: Double) -> CGPoint {
        var star = geometry.star(page.device) ?? geometry.pole
        if let previous = page.previous {
            let old = geometry.star(previous) ?? geometry.pole
            let raw = min(1, max(0, (now - page.movedAt) / 0.5))
            let t = CGFloat(1 - pow(1 - raw, 3))
            star = CGPoint(x: old.x + (star.x - old.x) * t, y: old.y + (star.y - old.y) * t)
        }
        return star
    }

    private var shelf: [CGRect] = []
    private var shelfKey = ""

    private func shelve() {
        let unit = geometry.unit
        let size = geometry.size
        let key = "\(Int(size.width))x\(Int(size.height))|\(geometry.stars.count)|\(Int(geometry.column.maxX))|\(Int(geometry.column.minY))|\(Int(geometry.plot.minY))"
        guard key != shelfKey, size.width > 200 else { return }
        shelfKey = key
        shelf = []
        let wide = 176 * unit
        let tall = 110 * unit
        var marks = Array(Set(geometry.stars.values.map { "\(Int($0.x)),\(Int($0.y))" })).compactMap { text -> CGPoint? in
            let parts = text.split(separator: ",").compactMap { Double($0) }
            return parts.count == 2 ? CGPoint(x: parts[0], y: parts[1]) : nil
        }
        marks.append(geometry.pole)
        func scan(_ region: CGRect) {
            guard region.width >= wide, region.height >= tall else { return }
            let columns = Int(region.width / wide)
            let rows = Int(region.height / tall)
            let slackX = (region.width - CGFloat(columns) * wide) / CGFloat(columns)
            for row in 0..<rows {
                for column in 0..<columns {
                    let rect = CGRect(x: region.minX + CGFloat(column) * (wide + slackX), y: region.minY + CGFloat(row) * tall, width: wide - 18 * unit, height: tall - 14 * unit)
                    let guardRect = rect.insetBy(dx: -10 * unit, dy: -10 * unit)
                    if !marks.contains(where: { guardRect.contains($0) }) { shelf.append(rect) }
                }
            }
        }
        let column = geometry.column
        let split = column.minY - 12 * unit
        scan(CGRect(x: column.minX + 210 * unit, y: 26 * unit, width: size.width - 16 * unit - column.minX - 210 * unit, height: split - 26 * unit))
        scan(CGRect(x: column.maxX + 30 * unit, y: split, width: size.width - 16 * unit - column.maxX - 30 * unit, height: geometry.plot.minY - 14 * unit - split))
        for index in pages.indices { pages[index].cell = -1 }
        for index in pages.indices {
            var page = pages[index]
            place(&page, skipping: index)
            pages[index] = page
        }
    }

    private func place(_ page: inout Page, skipping: Int = -1) {
        guard !shelf.isEmpty else { return }
        let star = geometry.star(page.device) ?? geometry.pole
        var load = [Int](repeating: 0, count: shelf.count)
        for (index, other) in pages.enumerated() where index != skipping && other.cell >= 0 && other.cell < shelf.count { load[other.cell] += 1 }
        let least = load.min() ?? 0
        var best = -1
        var near = CGFloat.greatestFiniteMagnitude
        for (index, rect) in shelf.enumerated() where load[index] == least {
            let reach = hypot(rect.midX - star.x, rect.midY - star.y)
            if reach < near {
                near = reach
                best = index
            }
        }
        page.cell = best
        page.lap = least
    }

    private func corner(_ page: Page, star: CGPoint) -> CGPoint {
        let unit = geometry.unit
        if page.cell >= 0, page.cell < shelf.count {
            let lap = CGFloat(page.lap) * 12 * unit
            return CGPoint(x: shelf[page.cell].minX + lap, y: shelf[page.cell].minY + lap)
        }
        return CGPoint(x: star.x + (44 + CGFloat(page.slot % 3) * 176) * unit, y: star.y + (20 + CGFloat(page.slot / 3) * 110) * unit)
    }

    private func drawPages(_ context: inout GraphicsContext, now: Double, font: Font) {
        guard !pages.isEmpty else { return }
        shelve()
        let dot = geometry.dot
        let unit = geometry.unit
        let lines = 9
        let sheet = (150 * unit / dot).rounded() * dot
        for page in pages {
            let star = anchor(page, now: now)
            let spot = corner(page, star: star)
            let age = now - page.openedAt
            var alpha = min(1, max(0, age / 0.3))
            if let accepted = page.acceptedAt { alpha *= 1 - min(1, max(0, (now - accepted - 0.4) / 0.6)) }
            if let failed = page.failedAt { alpha *= 0.55 * (1 - min(1, max(0, (now - failed) / 0.7))) }
            let origin = CGPoint(x: (spot.x / dot).rounded() * dot, y: (spot.y / dot).rounded() * dot)
            let top = origin.y + 22 * unit
            let quoted = Int(page.seed % UInt64(lines - 2)) + 1
            if alpha > 0.01 {
                var layer = context
                layer.opacity = alpha
                if page.lap == 0 {
                    var inked = layer
                    inked.addFilter(.shadow(color: Ink.navy.opacity(0.95), radius: 2))
                    let label = inked.resolve(Text(page.host).font(font).foregroundStyle(Ink.primary))
                    inked.draw(label, at: CGPoint(x: origin.x, y: origin.y + 8 * unit), anchor: .leading)
                }
                var rows = Path()
                var bright = Path()
                let reading = page.acceptedAt == nil && page.failedAt == nil
                let sweep = reading ? Int(age * 10) % lines : -1
                for line in 0..<lines {
                    let share = 0.4 + 0.6 * Self.unit(page.seed &+ UInt64(line) &* 131)
                    let width = line == sweep ? sheet : (sheet * CGFloat(share) / dot).rounded() * dot
                    let rect = CGRect(x: origin.x, y: top + CGFloat(line * 5) * dot, width: width, height: dot * 2)
                    if line == sweep || (page.acceptedAt != nil && line == quoted) {
                        bright.addRect(rect.insetBy(dx: 0, dy: -dot / 2))
                    } else {
                        rows.addRect(rect)
                    }
                }
                if let shading = WorkDots.shading(tone: 3, density: 0.7, dot: dot) { layer.fill(rows, with: shading) }
                layer.fill(bright, with: .color(page.acceptedAt != nil ? Ink.warm : Ink.primary))
                var beam = Path()
                let target = CGPoint(x: origin.x - 8 * unit, y: top + CGFloat(lines) * 2.5 * dot)
                let reach = hypot(target.x - star.x, target.y - star.y)
                let steps = max(1, Int(reach / (dot * 4)))
                for step in 3..<max(4, steps) {
                    let t = CGFloat(step) / CGFloat(steps)
                    let x = ((star.x + (target.x - star.x) * t) / dot).rounded(.down) * dot
                    let y = ((star.y + (target.y - star.y) * t) / dot).rounded(.down) * dot
                    beam.addRect(CGRect(x: x, y: y, width: dot * 2, height: dot * 2))
                }
                layer.fill(beam, with: .color(Ink.primary.opacity(reading ? 0.95 : 0.5)))
            }
            if let accepted = page.acceptedAt {
                let t = now - accepted
                guard t >= 0.18, t < Self.carry else { continue }
                let from = CGPoint(x: origin.x + sheet / 2, y: top + CGFloat(quoted * 5) * dot)
                var point = from
                if t < 0.5 {
                    let raw = CGFloat((t - 0.18) / 0.32)
                    let k = raw * raw * (3 - 2 * raw)
                    point = CGPoint(x: from.x + (star.x - from.x) * k, y: from.y + (star.y - from.y) * k)
                } else {
                    let raw = CGFloat((t - 0.5) / (Self.carry - 0.5))
                    let k = raw * raw * (3 - 2 * raw)
                    point = CGPoint(x: star.x + (geometry.pole.x - star.x) * k, y: star.y + (geometry.pole.y - star.y) * k)
                }
                let length = max(dot * 8, sheet * (1 - CGFloat(t / Self.carry) * 0.7))
                let bar = CGRect(x: (point.x / dot).rounded() * dot - length / 2, y: (point.y / dot).rounded() * dot - dot * 2, width: length, height: dot * 4)
                context.fill(Path(bar), with: .color(Ink.warm))
            }
        }
        for page in pages {
            if let accepted = page.acceptedAt, now - accepted > 1.2 { closed.insert(page.id) }
            if let failed = page.failedAt, now - failed > 0.9 { closed.insert(page.id) }
        }
        if !closed.isEmpty { pages.removeAll { closed.contains($0.id) || now - $0.openedAt > 120 } }
    }
}

@MainActor
@Observable
final class WorkTraceModel {
    static let shared = WorkTraceModel()

    private(set) var taskId: String?
    private(set) var snapshot: WorkSnapshot?
    private(set) var order: [String] = []
    private(set) var proofs: [String: String] = [:]
    private(set) var engaged: String?
    private(set) var landed: WorkSim?
    private(set) var revealed: Set<String> = []
    private(set) var settled = false
    @ObservationIgnored private var settling = false
    @ObservationIgnored private var scheduled: Set<String> = []
    nonisolated let field = WorkField()

    func snapshot(for id: String) -> WorkSnapshot? {
        taskId == id ? snapshot : nil
    }

    func apply(_ next: WorkSnapshot, for id: String, now: Date) {
        let stamp = now.timeIntervalSinceReferenceDate
        if taskId != id {
            taskId = id
            snapshot = nil
            engaged = nil
            landed = nil
            revealed = []
            scheduled = []
            settled = false
            settling = false
            order = []
            field.reset()
        }
        let fresh = next.reads.filter(\.seen).map(\.id).filter { !order.contains($0) }
        if !fresh.isEmpty { order.append(contentsOf: fresh) }
        for read in next.reads where read.seen {
            if read.state == "running" { field.web(read, at: stamp) }
            if read.state == "failed" { _ = field.unweb(read.id, at: stamp, fetched: false) }
            if read.line != nil, !revealed.contains(read.id), !scheduled.contains(read.id) {
                scheduled.insert(read.id)
                if snapshot == nil {
                    revealed.insert(read.id)
                } else {
                    let fetched = field.unweb(read.id, at: stamp, fetched: true)
                    field.result(from: read.device, at: stamp + (fetched ? 0.25 : 0), toRow: true)
                    reveal(read.id, for: id, after: (fetched ? 0.25 : 0) + 1.0)
                }
            }
        }
        if let sim = next.sim, sim != snapshot?.sim {
            field.take(sim, at: stamp)
            if landed == nil || snapshot?.sim == nil {
                landed = sim
            } else {
                land(sim, for: id)
            }
            let total = sim.shardsTotal ?? 0
            if total > 0, (sim.shardsDone ?? 0) >= total, !settling {
                settling = true
                settle(for: id, after: snapshot?.sim == nil ? 0.2 : WorkField.flight + 1.9)
            }
        }
        if let line = next.proof?.line, proofs[id] != line { proofs[id] = line }
        if snapshot != next { snapshot = next }
        refresh()
    }

    private func refresh() {
        guard let id = taskId, let snapshot else { return }
        let showing = WorkAct.of(snapshot, live: true, yields: false, settled: settled) != .none ? id : nil
        if engaged != showing { engaged = showing }
    }

    private func reveal(_ read: String, for id: String, after delay: Double) {
        guard delay > 0 else {
            revealed.insert(read)
            return
        }
        Task {
            try? await Task.sleep(for: .seconds(delay))
            if taskId == id { revealed.insert(read) }
        }
    }

    private func land(_ sim: WorkSim, for id: String) {
        Task {
            try? await Task.sleep(for: .seconds(0.9))
            if taskId == id { landed = sim }
        }
    }

    private func settle(for id: String, after delay: Double) {
        Task {
            try? await Task.sleep(for: .seconds(delay))
            guard taskId == id else { return }
            settled = true
            refresh()
        }
    }
}

struct WorkSource: Sendable {
    var url: URL?
    var fixture: Bool

    func fetch(_ taskId: String) async -> (WorkSnapshot?, Bool) {
        if fixture { return (WorkFixture.frame(at: Date()), true) }
        guard let url else { return (nil, false) }
        var request = URLRequest(url: url.appendingPathComponent("api/tasks/\(taskId)/work"))
        request.timeoutInterval = 2
        request.cachePolicy = .reloadIgnoringLocalCacheData
        guard let (data, response) = try? await URLSession.shared.data(for: request),
              (response as? HTTPURLResponse)?.statusCode == 200 else { return (nil, false) }
        return (try? JSONDecoder().decode(WorkSnapshot.self, from: data), true)
    }
}

struct WorkTrace: View {
    let model: AppModel
    let task: TaskView?
    let layout: StageLayout
    var yields = false
    @State private var trace = WorkTraceModel.shared
    @Environment(\.displayScale) private var displayScale

    static let flag = "nightshift.workTrace"
    static let hold = 0.26
    static let handover = AnyTransition.asymmetric(
        insertion: .opacity.animation(.easeOut(duration: 0.4).delay(0.28)),
        removal: .opacity.animation(.easeOut(duration: 0.26))
    )

    static func flagged(_ key: String, argument: String) -> Bool {
        if ProcessInfo.processInfo.arguments.contains(argument) { return false }
        guard UserDefaults.standard.object(forKey: key) != nil else { return true }
        return UserDefaults.standard.bool(forKey: key)
    }

    static let readingOn = flagged("nightshift.workTrace.reading", argument: "--work-trace-no-reading")
    static let simulatingOn = flagged("nightshift.workTrace.simulating", argument: "--work-trace-no-simulating")
    static let pagesOn = false
    static let overPicture = ProcessInfo.processInfo.arguments.contains("--work-trace-over-picture")

    static let enabled: Bool = {
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--no-work-trace") { return false }
        if arguments.contains("--work-trace") || arguments.contains("--fixture-work") { return true }
        guard UserDefaults.standard.object(forKey: flag) != nil else { return true }
        return UserDefaults.standard.bool(forKey: flag)
    }()

    @MainActor
    static func proof(for taskId: String?) -> String? {
        guard enabled, let taskId else { return nil }
        return WorkTraceModel.shared.proofs[taskId]
    }

    @MainActor
    static func calm(_ layout: StageLayout, task: TaskView?) -> [CGRect] {
        guard enabled, let task, task.state != .done, task.state != .failed, layout.size.width > 200, layout.size.height > 200 else { return [] }
        guard WorkTraceModel.shared.engaged == task.id else { return [] }
        let block = rect(layout: layout, prompt: task.prompt)
        guard block.height > 40 else { return [] }
        let pad = 28 * layout.scale.unit
        let zone = CGRect(x: 0, y: block.minY - pad, width: block.maxX + layout.margin, height: block.height + pad * 1.6)
        return [CGRect(x: 0, y: zone.minY / layout.size.height, width: min(1, zone.width / layout.size.width), height: zone.height / layout.size.height)]
    }

    @MainActor
    static func labelZones(_ layout: StageLayout, task: TaskView?) -> [CGRect] {
        guard enabled, let task, task.state != .done, task.state != .failed, layout.size.width > 200, layout.size.height > 200 else { return [] }
        let unit = layout.scale.unit
        let block = rect(layout: layout, prompt: task.prompt)
        let story = CGRect(x: 0, y: layout.columnRect.minY - 24 * unit, width: max(layout.columnRect.maxX, block.maxX) + 16 * unit, height: max(block.maxY, layout.columnRect.minY + 236 * unit) - layout.columnRect.minY + 30 * unit)
        guard WorkTraceModel.shared.engaged == task.id else { return [story] }
        let chart = plot(layout: layout)
        return [story, CGRect(x: chart.minX - 20 * unit, y: chart.minY - 44 * unit, width: chart.width + 20 * unit, height: chart.height + 60 * unit)]
    }

    static func rect(layout: StageLayout, prompt: String?) -> CGRect {
        let scale = layout.scale
        let column = layout.columnRect
        let font = NSFont.systemFont(ofSize: scale.pt(34), weight: .semibold)
        let line = ceil(font.ascender - font.descender + font.leading)
        let bounds = NSAttributedString(string: prompt ?? "", attributes: [.font: font, .kern: -0.6])
            .boundingRect(with: CGSize(width: column.width, height: 10_000), options: [.usesLineFragmentOrigin])
        let lines = CGFloat(min(4, max(1, Int((bounds.height / line).rounded()))))
        let story = lines * (line + scale.pt(2)) + scale.pt(24) + scale.pt(26)
        let top = column.minY + story + scale.pt(34)
        let bottom = layout.askLineRect.minY - scale.pt(6)
        return CGRect(x: column.minX, y: top, width: column.width, height: max(0, bottom - top))
    }

    static func plot(layout: StageLayout) -> CGRect {
        let size = layout.size
        let unit = layout.scale.unit
        let horizon = SkyLayout.horizon(in: size)
        let left = max(size.width * 0.4, layout.margin + 400 * unit)
        let right = size.width - layout.margin
        let height = min(size.height * 0.26, horizon - 16 * unit - layout.columnRect.minY - 190 * unit)
        let floor = horizon - 16 * unit
        return CGRect(x: left, y: floor - height, width: max(120, right - left), height: height)
    }

    private func geometry(block: CGRect) -> WorkGeometry {
        let size = layout.size
        var geometry = WorkGeometry()
        geometry.size = size
        geometry.unit = layout.scale.unit
        geometry.dot = Stipple.dot(unit: layout.scale.unit, pixel: max(1, displayScale))
        geometry.pole = SkyLayout.origin(in: size)
        geometry.plot = Self.plot(layout: layout)
        geometry.column = layout.columnRect.union(block)
        geometry.masthead = layout.mastheadRect
        let headTop = layout.columnRect.minY - 22 * layout.scale.unit
        geometry.avoid = CGRect(x: 0, y: headTop, width: layout.columnRect.maxX + 22 * layout.scale.unit, height: max(0, block.minY - 8 * layout.scale.unit - headTop))
        let positions = SkyLayout.positions(for: model.skyNodes, in: size)
        let devices = (model.snapshot?.devices ?? []).sorted { $0.id < $1.id }
        for device in devices {
            guard let point = positions[device.id] else { continue }
            geometry.stars[device.id] = point
            if geometry.stars[device.caps.name] == nil { geometry.stars[device.caps.name] = point }
        }
        if let cloud = positions["verda"], geometry.stars["Verda"] == nil { geometry.stars["Verda"] = cloud }
        if model.isFixture {
            geometry.spare = devices.filter(\.online).compactMap { positions[$0.id] }
        }
        if Self.pagesOn, let task, let sim = trace.snapshot(for: task.id)?.sim {
            let total = Int(sim.shardsTotal ?? 0)
            let each = total > 0 ? (sim.nightsPlanned ?? 0) / Double(total) : 0
            var seen = Set<String>()
            for job in task.jobs where job.kind == .gpu && (job.state == .running || job.state == .verifying) && !job.key.hasPrefix("img:") {
                guard let dash = job.key.lastIndex(of: "-"), let number = Int(job.key[job.key.index(after: dash)...]) else { continue }
                var text = total > 0 ? "shard \(number) of \(total)" : "shard \(number)"
                if each >= 1 { text += " · \(Credits.grouped(Int(each.rounded()))) nights" }
                for attempt in job.attempts where attempt.state == .running {
                    guard seen.insert(attempt.deviceId).inserted, let point = positions[attempt.deviceId] else { continue }
                    geometry.readouts.append(WorkReadout(at: point, text: text))
                }
            }
        }
        return geometry
    }

    private func fill(_ geometry: inout WorkGeometry, block: CGRect, live: Bool, snapshot: WorkSnapshot?) {
        guard live, let task else { return }
        let positions = SkyLayout.positions(for: model.skyNodes, in: layout.size)
        for job in task.jobs where job.state == .running || job.state == .verifying {
            for attempt in job.attempts where attempt.state == .running || attempt.state == .submitted {
                guard let point = positions[attempt.deviceId] else { continue }
                geometry.busy.append(WorkBusy(at: point, job: WorkField.hash(job.id + "|" + attempt.deviceId), gpu: job.kind == .gpu, done: attempt.state == .submitted))
            }
        }
        for read in snapshot?.reads ?? [] where read.state == "running" {
            guard let point = geometry.star(read.device), !geometry.busy.contains(where: { $0.at == point }) else { continue }
            geometry.busy.append(WorkBusy(at: point, job: WorkField.hash(read.id), gpu: false, done: false))
        }
        let unit = layout.scale.unit
        let rows = min(5, max(1, trace.order.count))
        geometry.row = CGPoint(x: block.minX + 300 * unit, y: block.minY + (CGFloat(rows) - 0.5) * 38 * unit)
    }

    var body: some View {
        if Self.enabled {
            let live = task.map { $0.state != .done && $0.state != .failed } ?? false
            let snapshot = task.flatMap { trace.snapshot(for: $0.id) }
            let act = WorkAct.of(snapshot, live: live, yields: yields && !(Self.overPicture && !model.showJoin && !model.showDetail && model.askDraft.isEmpty), settled: trace.settled)
            let block = Self.rect(layout: layout, prompt: task?.prompt)
            var geometry = geometry(block: block)
            let _ = fill(&geometry, block: block, live: live && !yields, snapshot: snapshot)
            ZStack(alignment: .topLeading) {
                WorkCanvas(field: trace.field, geometry: geometry, sim: act == .simulating ? snapshot?.sim : nil, running: live && !yields)
                    .frame(width: layout.size.width, height: layout.size.height)
                    .opacity(live && !yields ? 1 : 0)
                ZStack(alignment: .topLeading) {
                    if act == .reading, let snapshot {
                        WorkReadings(reads: snapshot.reads, order: trace.order, revealed: trace.revealed, height: block.height, maxWidth: block.width)
                            .transition(Self.handover)
                    }
                    if act == .simulating, let snapshot, let sim = trace.landed ?? snapshot.sim {
                        WorkSimulation(sim: sim, summary: snapshot.quotesLine, height: block.height)
                            .transition(Self.handover)
                    }
                }
                .frame(width: block.width, height: block.height, alignment: .topLeading)
                .offset(x: block.minX, y: block.minY)
            }
            .frame(width: layout.size.width, height: layout.size.height, alignment: .topLeading)
            .allowsHitTesting(false)
            .accessibilityHidden(act == .none)
            .animation(Motion.quick, value: act)
            .task(id: WorkPollKey(taskId: task?.id, live: live)) {
                WorkFixture.dress()
                Task.detached(priority: .utility) { _ = WorkDots.tiles.count }
                guard let id = task?.id else { return }
                await poll(id, live: live)
            }
        }
    }

    private func poll(_ id: String, live: Bool) async {
        let source = WorkSource(url: model.isFixture ? nil : model.store.serverURL, fixture: model.isFixture && WorkFixture.requested)
        guard source.fixture || source.url != nil else { return }
        var misses = 0
        while !Task.isCancelled {
            let (snapshot, reached) = await source.fetch(id)
            if Task.isCancelled { return }
            if let snapshot { trace.apply(snapshot, for: id, now: Date()) }
            misses = reached && snapshot != nil ? 0 : misses + 1
            if !live { return }
            try? await Task.sleep(for: .milliseconds(misses > 8 ? 2000 : 250))
        }
    }
}

struct WorkPollKey: Hashable {
    var taskId: String?
    var live: Bool
}

struct WorkCanvas: View {
    let field: WorkField
    let geometry: WorkGeometry
    let sim: WorkSim?
    let running: Bool
    @Environment(\.typeScale) private var scale

    var body: some View {
        let hostFont = scale.mono(15, .medium)
        let markFont = scale.sans(16, .semibold)
        let field = field
        let _ = prepare()
        TimelineView(.animation(paused: !running)) { timeline in
            Canvas(rendersAsynchronously: false) { context, _ in
                field.draw(&context, now: timeline.date.timeIntervalSinceReferenceDate, hostFont: hostFont, markFont: markFont)
            }
        }
        .accessibilityHidden(true)
    }

    private func prepare() {
        field.geometry = geometry
        field.simulating = sim != nil
        field.mark = sim.flatMap(Self.mark)
    }

    static func mark(_ sim: WorkSim) -> String? {
        guard let threshold = sim.threshold, threshold.isFinite else { return nil }
        var number = String(format: "%.2f", threshold)
        while number.hasSuffix("0") { number.removeLast() }
        if number.hasSuffix(".") { number.removeLast() }
        let kp = sim.label?.contains("Kp") ?? ((sim.binMin ?? -1) >= 0 && (sim.binMax ?? 99) <= 9.5)
        return kp ? "aurora from Kp \(number)" : "from \(number)"
    }
}

struct WorkReadings: View {
    let reads: [WorkRead]
    let order: [String]
    let revealed: Set<String>
    let height: CGFloat
    var maxWidth: CGFloat = 780
    @Environment(\.typeScale) private var scale

    private static let fade: [Double] = [1, 1, 1, 0.95, 0.9]

    var body: some View {
        let pitch = scale.pt(38)
        let rows = min(5, max(0, Int(height / pitch)))
        let known = order.compactMap { id in reads.first { $0.id == id } }
        let window = Array(known.suffix(rows))
        ZStack(alignment: .topLeading) {
            Color.clear
                .frame(width: min(scale.pt(780), maxWidth), height: CGFloat(rows) * pitch)
            ForEach(Array(window.enumerated()), id: \.element.id) { index, read in
                WorkReadRow(read: read, landed: revealed.contains(read.id))
                    .frame(height: pitch, alignment: .leading)
                    .opacity(Self.fade[min(Self.fade.count - 1, window.count - 1 - index)])
                    .offset(y: CGFloat(index) * pitch)
                    .transition(.asymmetric(insertion: .opacity.combined(with: .offset(y: scale.pt(10))), removal: .opacity))
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .animation(.easeOut(duration: 0.25), value: window.map(\.id))
    }
}

struct WorkReadRow: View {
    let read: WorkRead
    var landed = true
    @Environment(\.typeScale) private var scale

    var body: some View {
        let quote = landed ? read.line : nil
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text(read.name)
                .font(scale.sans(16, .medium))
                .foregroundStyle(Ink.primary)
                .lineLimit(1)
                .truncationMode(.tail)
                .minimumScaleFactor(0.86)
                .padding(.trailing, scale.pt(14))
                .frame(width: scale.pt(292), alignment: .leading)
            ZStack(alignment: .leading) {
                if let quote {
                    HStack(alignment: .firstTextBaseline, spacing: scale.pt(14)) {
                        Text(quote)
                            .font(scale.mono(22, .medium))
                            .foregroundStyle(Ink.primary)
                            .lineLimit(1)
                            .truncationMode(.tail)
                            .minimumScaleFactor(0.8)
                        if read.checked {
                            Text("✓")
                                .font(scale.mono(21, .bold))
                                .foregroundStyle(Ink.verified)
                                .fixedSize()
                        }
                        if let device = read.device {
                            Text(device)
                                .font(scale.sans(16, .medium))
                                .foregroundStyle(Ink.primary.opacity(0.95))
                                .lineLimit(1)
                                .fixedSize()
                        }
                    }
                    .transition(.opacity.combined(with: .offset(y: scale.pt(6))))
                } else {
                    Text(waiting)
                        .font(scale.sans(17))
                        .foregroundStyle(Ink.primary.opacity(0.92))
                        .lineLimit(1)
                        .transition(.opacity)
                }
            }
            Spacer(minLength: 0)
        }
        .inked()
        .animation(.easeOut(duration: 0.25), value: quote)
    }

    private var waiting: String {
        if read.state == "failed" { return "no quote confirmed" }
        if read.state == "accepted", landed { return read.device.map { "read on \($0)" } ?? "read" }
        return read.device.map { "being read on \($0)" } ?? "being read"
    }
}

struct WorkSimulation: View {
    let sim: WorkSim
    let summary: String?
    let height: CGFloat
    @Environment(\.typeScale) private var scale

    var body: some View {
        let head = scale.pt(summary == nil ? 0 : 36)
        let counter = scale.pt(98)
        VStack(alignment: .leading, spacing: 0) {
            if let summary {
                HStack(alignment: .firstTextBaseline, spacing: scale.pt(10)) {
                    Text("✓")
                        .font(scale.mono(18, .bold))
                        .foregroundStyle(Ink.verified)
                    Text(summary)
                        .font(scale.sans(18, .medium))
                        .foregroundStyle(Ink.primary)
                }
                .frame(height: head, alignment: .top)
            }
            WorkCounter(sim: sim)
                .frame(height: counter, alignment: .top)
            WorkPairs(pairs: sim.pairs, height: max(0, height - head - counter))
        }
        .inked()
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

struct WorkCounter: View {
    let sim: WorkSim
    @Environment(\.typeScale) private var scale

    var body: some View {
        let counted = (sim.nightsPlanned ?? 0) > 0 || (sim.nights ?? 0) > 0
        let total = sim.shardsTotal ?? 0
        let share = total > 0 ? min(1, max(0, (sim.shardsDone ?? 0) / total)) : 0
        let estimate = counted ? (sim.nightsPlanned ?? 0) * share : sim.shardsDone ?? 0
        let nights = max(0, counted ? max(sim.nights ?? 0, estimate) : sim.shardsDone ?? 0)
        let planned = max(counted ? sim.nightsPlanned ?? 0 : sim.shardsTotal ?? 0, nights)
        VStack(alignment: .leading, spacing: scale.pt(4)) {
            if nights > 0 {
                CountingNumber(value: nights)
                    .animation(.easeOut(duration: 0.5), value: nights)
                    .font(scale.mono(48, .medium))
                    .tracking(-1)
                    .foregroundStyle(Ink.primary)
                    .transition(.opacity)
            }
            HStack(alignment: .firstTextBaseline, spacing: scale.pt(8)) {
                if planned > 0 {
                    Text(nights > 0 ? "of \(Credits.grouped(Int(planned.rounded())))" : Credits.grouped(Int(planned.rounded())))
                        .font(scale.mono(18))
                        .foregroundStyle(Ink.primary.opacity(0.95))
                }
                Text(counted ? noun : "GPU jobs checked")
                    .font(scale.sans(18, .medium))
                    .foregroundStyle(Ink.primary)
            }
        }
        .lineLimit(1)
        .fixedSize()
    }

    private var noun: String {
        let label = sim.label ?? ""
        let days = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
        if let day = days.first(where: { label.localizedCaseInsensitiveContains($0) }) { return "simulated \(day) nights" }
        return "simulated nights"
    }
}

struct WorkPairs: View {
    let pairs: [WorkPair]
    let height: CGFloat
    @Environment(\.typeScale) private var scale

    private static let fade: [Double] = [1, 0.95, 0.9]

    var body: some View {
        let pitch = scale.pt(30)
        let rows = min(3, max(0, Int(height / pitch)))
        let keyed = pairs.enumerated().map { (id: "\($0.element.jobId ?? "pair-\($0.offset)")|\($0.element.a ?? "")|\($0.element.b ?? "")|\($0.element.agree)", pair: $0.element) }
        let window = Array(keyed.suffix(rows))
        ZStack(alignment: .topLeading) {
            ForEach(Array(window.enumerated()), id: \.element.id) { index, item in
                row(item.pair)
                    .frame(height: pitch, alignment: .leading)
                    .opacity(Self.fade[min(Self.fade.count - 1, window.count - 1 - index)])
                    .offset(y: CGFloat(index) * pitch)
                    .transition(.asymmetric(insertion: .opacity.combined(with: .offset(y: scale.pt(8))), removal: .opacity))
            }
        }
        .frame(height: CGFloat(rows) * pitch, alignment: .topLeading)
        .animation(.easeOut(duration: 0.25), value: window.map(\.id))
    }

    private func row(_ pair: WorkPair) -> some View {
        let first = Self.named(pair.a) ?? Self.named(pair.b) ?? "a device"
        let second = Self.named(pair.a) == nil ? nil : Self.named(pair.b)
        return HStack(alignment: .firstTextBaseline, spacing: scale.pt(9)) {
            Text(first)
                .foregroundStyle(Ink.primary)
            if pair.single || (pair.agree && second == nil) {
                Text("· single device")
                    .foregroundStyle(Ink.primary.opacity(0.95))
            } else if pair.agree, let second {
                Text("=")
                    .font(scale.mono(20, .medium))
                    .foregroundStyle(Ink.primary.opacity(0.95))
                Text(second)
                    .foregroundStyle(Ink.primary)
                Text("✓")
                    .font(scale.mono(20, .bold))
                    .foregroundStyle(Ink.verified)
            } else {
                Text("≠")
                    .font(scale.mono(20, .medium))
                    .foregroundStyle(Ink.warm)
                if let second {
                    Text(second)
                        .foregroundStyle(Ink.primary)
                }
                Text("run again")
                    .foregroundStyle(Ink.warm)
            }
        }
        .font(scale.sans(20, .medium))
        .lineLimit(1)
        .fixedSize()
    }

    private static func named(_ value: String?) -> String? {
        guard let value, !value.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        return value
    }
}

enum WorkDots {
    static let side = Stipple.cell
    static let levels = 10
    static let tones: [(UInt8, UInt8, UInt8)] = [(73, 227, 180), (201, 255, 240), (244, 248, 255), (159, 196, 255)]

    static let tiles: [[CGImage]] = tones.map { tone in
        (1...levels).compactMap { level in
            var pixels = [UInt8](repeating: 0, count: side * side * 4)
            let cut = Double(level) / Double(levels)
            for y in 0..<side {
                for x in 0..<side where level == levels || Stipple.threshold(x, y) < cut {
                    let index = (y * side + x) * 4
                    pixels[index] = tone.0
                    pixels[index + 1] = tone.1
                    pixels[index + 2] = tone.2
                    pixels[index + 3] = 255
                }
            }
            guard let provider = CGDataProvider(data: Data(pixels) as CFData) else { return nil }
            return CGImage(
                width: side,
                height: side,
                bitsPerComponent: 8,
                bitsPerPixel: 32,
                bytesPerRow: side * 4,
                space: CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.premultipliedLast.rawValue),
                provider: provider,
                decode: nil,
                shouldInterpolate: false,
                intent: .defaultIntent
            )
        }
    }

    static func shading(tone: Int, density: Double, dot: CGFloat) -> GraphicsContext.Shading? {
        guard tone < tiles.count, tiles[tone].count == levels else { return nil }
        let level = min(levels, max(1, Int((density * Double(levels)).rounded())))
        return .tiledImage(Image(decorative: tiles[tone][level - 1], scale: 1).interpolation(.none), scale: dot)
    }
}

enum WorkFixture {
    static let requested: Bool = {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("--fixture-work")
        #else
        return false
        #endif
    }()

    static let hold: Int? = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--fixture-work-at"), index + 1 < arguments.count else { return nil }
        return Int(arguments[index + 1])
    }()

    static let began = Date()

    static let frames: [WorkSnapshot] = (0..<frameCount).compactMap { step in
        guard let data = try? JSONSerialization.data(withJSONObject: json(step)) else { return nil }
        return try? JSONDecoder().decode(WorkSnapshot.self, from: data)
    }

    static let recorded: [(Double, WorkSnapshot)] = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--fixture-work-file"), index + 1 < arguments.count,
              let text = try? String(contentsOfFile: arguments[index + 1], encoding: .utf8) else { return [] }
        var rows: [(Double, WorkSnapshot)] = []
        for line in text.split(whereSeparator: \.isNewline) {
            guard let object = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { continue }
            var body = object["body"] ?? object
            if let string = body as? String, let parsed = try? JSONSerialization.jsonObject(with: Data(string.utf8)) { body = parsed }
            guard JSONSerialization.isValidJSONObject(body), let data = try? JSONSerialization.data(withJSONObject: body),
                  let snapshot = try? JSONDecoder().decode(WorkSnapshot.self, from: data) else { continue }
            rows.append(((object["t"] as? Double) ?? Double(rows.count) * 250, snapshot))
        }
        return rows
    }()

    static let slow: Double = {
        let arguments = ProcessInfo.processInfo.arguments
        guard let index = arguments.firstIndex(of: "--fixture-work-slow"), index + 1 < arguments.count else { return 1 }
        return max(0.1, Double(arguments[index + 1]) ?? 1)
    }()

    static func frame(at now: Date) -> WorkSnapshot? {
        let lead = 2.0
        if !recorded.isEmpty {
            let at = (now.timeIntervalSince(began) - lead) * 1000 / slow
            return recorded.last { $0.0 <= at }?.1 ?? recorded[0].1
        }
        guard !frames.isEmpty else { return nil }
        let step = hold ?? max(0, Int((now.timeIntervalSince(began) - lead) * 4 / slow))
        return frames[min(frames.count - 1, max(0, step))]
    }

    @MainActor
    static func dress() {
        let staged = ProcessInfo.processInfo.arguments.contains("--work-trace-test")
        guard requested || staged, !dressed else { return }
        dressed = true
        Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(700))
            for window in NSApp.windows where window.isVisible && window.canBecomeMain {
                window.makeFirstResponder(nil)
                if staged {
                    window.title = "TEST work trace"
                    if let screen = window.screen ?? NSScreen.main { window.setFrame(screen.visibleFrame, display: true) }
                    window.orderBack(nil)
                }
            }
        }
    }

    @MainActor static var dressed = false

    static let frameCount = 52
    static let simStart = 19
    static let shards = 12
    static let planned = 100_000_000.0
    static let pictureAt = 48

    static let reads: [(String, String, String, String, String, Int, Int)] = [
        ("NOAA 3-day forecast", "services.swpc.noaa.gov", "15-18UT       2.00         3.00         3.33", "iPhone Air", "3.33", 1, 5),
        ("NOAA 3-day forecast", "services.swpc.noaa.gov", "18-21UT       1.67         3.33         3.67", "Verda", "3.67", 1, 7),
        ("NOAA 3-day forecast", "services.swpc.noaa.gov", "21-00UT       3.33         3.67         3.67", "MacBook Pro", "3.67", 2, 6),
        ("Open-Meteo hourly cloud forecast", "api.open-meteo.com", "2026-12-05T23:00,100,1,83,87", "iPhone 17 Pro", "100", 2, 9),
        ("Open-Meteo hourly cloud forecast", "api.open-meteo.com", "2026-12-06T00:00,96,0,78,91", "iPhone Air", "96", 5, 10),
        ("NOAA 27-day outlook", "services.swpc.noaa.gov", "2026 Dec 05     145          12          4", "MacBook Pro", "4", 6, 12),
        ("UAF aurora forecast", "www.gi.alaska.edu", "Saturday, December 5: Active, Kp 4", "Verda", "4", 7, 13),
        ("timeanddate Aavasaksa", "www.timeanddate.com", "Sunrise 10:52  Sunset 13:34  Moon 14.2%", "iPhone 17 Pro", "14.2", 9, 15),
        ("NOAA 27-day outlook", "services.swpc.noaa.gov", "2026 Dec 06     140           8          3", "iPhone Air", "3", 10, 17),
    ]

    static let pairs: [(String, String, Bool)] = [
        ("iPhone Air", "MacBook Pro", false),
        ("Verda", "iPhone 17 Pro", false),
        ("MacBook Pro", "Verda", false),
        ("iPhone 17 Pro", "iPhone Air", false),
        ("iPhone Air", "Verda", false),
        ("MacBook Pro", "iPhone 17 Pro", false),
        ("iPhone Air", "", true),
        ("Verda", "MacBook Pro", false),
        ("iPhone 17 Pro", "Verda", false),
        ("iPhone Air", "MacBook Pro", false),
        ("MacBook Pro", "Verda", false),
        ("iPhone 17 Pro", "iPhone Air", false),
    ]

    static func json(_ step: Int) -> [String: Any] {
        let readRows: [[String: Any]] = reads.enumerated().map { index, read in
            var row: [String: Any] = ["jobId": "j_read\(index)", "host": read.1, "source": read.0, "checked": false]
            if step >= read.6 {
                row["state"] = "accepted"
                row["device"] = read.3
                row["quote"] = read.2
                row["value"] = read.4
                row["checked"] = true
            } else if step >= read.5 {
                row["state"] = "running"
                row["device"] = read.3
            } else {
                row["state"] = "queued"
            }
            return row
        }
        let quotes = reads.filter { step >= $0.6 }.count
        let pages = Set(reads.filter { step >= $0.6 }.map(\.1)).count
        let done = step < simStart ? 0 : min(shards, (step - simStart) / 2)
        let nights = (planned * Double(done) / Double(shards)).rounded()
        var state: UInt64 = 0x9E37_79B9_7F4A_7C15 &+ UInt64(done) &* 0x2545_F491_4F6C_DD1D
        let bins: [Double] = (0..<32).map { index in
            let kp = (Double(index) + 0.5) / 32 * 9
            let shape = exp(-pow(log(max(0.05, kp) / 3.1), 2) / (2 * 0.36 * 0.36)) / max(0.05, kp)
            state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
            let noise = 1 + (Double(state >> 40) / Double(1 << 24) - 0.5) * (done == shards ? 0.02 : 0.12)
            return (shape * nights * 0.21 * noise).rounded()
        }
        var object: [String: Any] = [
            "taskId": "t_live",
            "state": step >= pictureAt ? "synthesizing" : "running",
            "reads": readRows,
            "proof": [
                "quotesChecked": quotes, "pages": pages, "gpuJobs": done, "gpuCheckedOnTwo": max(0, done - (done >= 7 ? 1 : 0)),
                "nights": nights, "pixels": step >= pictureAt ? 921_600 : 0,
            ],
        ]
        if step >= simStart {
            object["sim"] = [
                "label": "peak Kp, Saturday night at Kaamos Lodge", "nights": nights, "nightsPlanned": planned, "shardsDone": done, "shardsTotal": shards,
                "bins": bins, "binMin": 0, "binMax": 9, "threshold": 5,
                "pairs": pairs.prefix(done).enumerated().map { index, pair -> [String: Any] in
                    pair.2
                        ? ["jobId": "j_shard\(index)", "a": pair.0, "b": "", "agree": false, "single": true]
                        : ["jobId": "j_shard\(index)", "a": pair.0, "b": pair.1, "agree": true]
                },
            ]
        }
        if step >= pictureAt {
            object["picture"] = ["done": max(0, (step - pictureAt) * 4), "total": 48, "width": 1280, "height": 720]
        }
        return object
    }
}

#else

struct WorkTrace: View {
    let model: AppModel
    let task: TaskView?
    let layout: StageLayout
    var yields = false

    static func proof(for taskId: String?) -> String? { nil }
    static func calm(_ layout: StageLayout, task: TaskView?) -> [CGRect] { [] }

    var body: some View { EmptyView() }
}

#endif
