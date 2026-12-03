import SwiftUI
import NightshiftCore
import NightshiftSky

struct SkyLayer: View {
    let model: AppModel
    var calm: [CGRect] = []
    var clear: [CGRect] = []
    var size: CGSize?
    var hideSelf = false
    var starsOnly = false
    var dim = false
    var field = false

    var body: some View {
        ZStack {
            SkyView(scene: model.skyScene(calm: calm, clear: clear, in: size, hideSelf: hideSelf, starsOnly: starsOnly))
            if field {
                NightField()
                    .transition(.opacity)
            }
        }
        .colorMultiply(dim ? Ink.dim : .white)
        .animation(.easeInOut(duration: 0.5), value: dim)
        .background(Ink.navy)
        .ignoresSafeArea()
        .accessibilityHidden(true)
    }
}

struct NightField: View {
    @Environment(\.displayScale) private var displayScale

    struct Star {
        var x: Int
        var y: Int
        var level: Int
        var rate: Double
        var phase: Double
    }

    static let base = Color(red: 11.0 / 255, green: 27.0 / 255, blue: 94.0 / 255)
    static let tones: [(Color, Double, Double)] = [
        (Color(red: 0.624, green: 0.769, blue: 1.0), 0.3, 0.62),
        (Ink.primary, 0.55, 0.9),
        (.white, 0.8, 1.0),
    ]

    @MainActor private static var cache: [Int: [Star]] = [:]

    @MainActor
    static func stars(columns: Int, rows: Int) -> [Star] {
        let key = columns * 100_000 + rows
        if let cached = cache[key] { return cached }
        var found: [Star] = []
        let seed: UInt64 = 0x5EED_0F57_A5A5
        for y in 0..<rows {
            for x in 0..<columns where Dots.unit(seed, x, y) < 0.013 {
                let kind = Dots.unit(seed &+ 1, x, y)
                found.append(Star(
                    x: x,
                    y: y,
                    level: kind < 0.72 ? 0 : kind < 0.95 ? 1 : 2,
                    rate: 0.5 + Dots.unit(seed &+ 2, x, y) * 1.6,
                    phase: Dots.unit(seed &+ 3, x, y) * 6.283
                ))
            }
        }
        cache = [key: found]
        return found
    }

    var body: some View {
        GeometryReader { geo in
            let pixel = max(1, displayScale)
            let dot = max(2, (1.7 * pixel).rounded()) / pixel
            let stars = Self.stars(columns: Int(geo.size.width / dot) + 1, rows: Int(geo.size.height / dot) + 1)
            TimelineView(.animation(minimumInterval: 0.12)) { timeline in
                Canvas(rendersAsynchronously: false) { context, size in
                    let whole = CGRect(origin: .zero, size: size)
                    context.fill(Path(whole), with: .color(Self.base))
                    if let mask = Stipple.shading(density: 0.2, dot: dot) {
                        var speck = context
                        speck.clipToLayer { clip in
                            clip.fill(Path(whole), with: mask)
                        }
                        speck.fill(Path(whole), with: .color(Ink.navy))
                    }
                    let clock = timeline.date.timeIntervalSinceReferenceDate
                    var groups = [Path](repeating: Path(), count: Self.tones.count * 2)
                    for star in stars {
                        let lit = sin(clock * star.rate + star.phase) > 0
                        groups[star.level * 2 + (lit ? 1 : 0)].addRect(CGRect(x: CGFloat(star.x) * dot, y: CGFloat(star.y) * dot, width: dot, height: dot))
                    }
                    for (index, tone) in Self.tones.enumerated() {
                        context.fill(groups[index * 2], with: .color(tone.0.opacity(tone.1)))
                        context.fill(groups[index * 2 + 1], with: .color(tone.0.opacity(tone.2)))
                    }
                }
            }
        }
        .allowsHitTesting(false)
    }
}

struct PlacedLabel: Identifiable {
    var id: String
    var name: String
    var detail: String?
    var paid: Bool
    var busy: Bool
    var rect: CGRect
    var alignment: HorizontalAlignment
}

struct StarLabels: View {
    let model: AppModel
    var exclusions: [CGRect] = []
    var hideSelf = false
    @Environment(\.typeScale) private var scale

    var body: some View {
        GeometryReader { geo in
            let positions = SkyLayout.positions(for: model.skyNodes, in: geo.size)
            let placed = placements(in: geo.size, positions: positions)
            ForEach(placed) { label in
                StarLabel(name: label.name, detail: label.detail, paid: label.paid, busy: label.busy, alignment: label.alignment)
                    .frame(width: label.rect.width, height: label.rect.height, alignment: Alignment(horizontal: label.alignment, vertical: .center))
                    .position(x: label.rect.midX, y: label.rect.midY)
                    .transition(.asymmetric(insertion: .opacity.animation(.easeOut(duration: 0.25).delay(0.24)), removal: .opacity.animation(.easeOut(duration: 0.22))))
            }
            .animation(Motion.quick, value: placed.map(\.id))
        }
        .allowsHitTesting(false)
    }

    private var gap: CGFloat { scale.pt(24) }

    private func estimatedWidth(_ name: String, _ detail: String?) -> CGFloat {
        let nameWidth = CGFloat(name.count) * 11.6 * scale.unit
        let detailWidth = CGFloat(detail?.count ?? 0) * 12.2 * scale.unit
        return min(460 * scale.unit, max(nameWidth, detailWidth))
    }

    private func placements(in size: CGSize, positions: [String: CGPoint]) -> [PlacedLabel] {
        guard !positions.isEmpty else { return [] }
        let me = model.selfId
        let devices = (model.snapshot?.devices ?? [])
            .filter { $0.online && positions[$0.id] != nil && (model.stageOpen || model.spotlights[$0.id] != nil) && !(hideSelf && $0.id == me) }
            .sorted { a, b in
                let ra = (a.currentJobId != nil ? 0 : a.id == me ? 1 : 2)
                let rb = (b.currentJobId != nil ? 0 : b.id == me ? 1 : 2)
                if ra != rb { return ra < rb }
                return a.earnedMicros > b.earnedMicros
            }
        var taken = exclusions
        var result: [PlacedLabel] = []
        let starRects = positions.values.map { CGRect(x: $0.x - 9, y: $0.y - 9, width: 18, height: 18) }
        let bounds = CGRect(origin: .zero, size: size).insetBy(dx: 10, dy: 10)
        for device in devices {
            guard let star = positions[device.id] else { continue }
            let name = device.id == me ? "this \(DeviceWords.selfNoun)" : device.caps.name
            let gain = model.gains[device.id]
            let check = model.checks[device.id]?.text
            let detail = check ?? gain.map { Credits.gain($0.micros) } ?? model.doingLine(for: device).map { Words.plain($0) }
            let full = estimatedWidth(name, detail)
            let height = (detail == nil ? 28 : 56) * scale.unit
            let gap = device.caps.kind == .cloud ? self.gap + scale.pt(10) : self.gap
            var candidates: [(CGRect, HorizontalAlignment)] = []
            for width in [full, max(full * 0.62, CGFloat(name.count) * 11.6 * scale.unit)] {
                let centred = min(max(star.x - width / 2, bounds.minX), bounds.maxX - width)
                candidates.append((CGRect(x: star.x + gap, y: star.y - height / 2, width: width, height: height), .leading))
                candidates.append((CGRect(x: star.x - gap - width, y: star.y - height / 2, width: width, height: height), .trailing))
                candidates.append((CGRect(x: centred, y: star.y + gap, width: width, height: height), .center))
                candidates.append((CGRect(x: centred, y: star.y - gap - height, width: width, height: height), .center))
                candidates.append((CGRect(x: star.x - 8, y: star.y - gap - height, width: width, height: height), .leading))
                candidates.append((CGRect(x: star.x - 8, y: star.y + gap, width: width, height: height), .leading))
                candidates.append((CGRect(x: star.x + 8 - width, y: star.y - gap - height, width: width, height: height), .trailing))
                candidates.append((CGRect(x: star.x + 8 - width, y: star.y + gap, width: width, height: height), .trailing))
            }
            for (rect, alignment) in candidates {
                guard bounds.contains(rect) else { continue }
                let blocked = taken.contains { $0.intersects(rect) } || starRects.contains { $0.intersects(rect) }
                if blocked { continue }
                taken.append(rect.insetBy(dx: -10, dy: -6))
                result.append(PlacedLabel(id: device.id + "|" + (detail ?? ""), name: name, detail: detail, paid: check != nil || gain != nil, busy: device.currentJobId != nil, rect: rect, alignment: alignment))
                break
            }
        }
        return result
    }
}

struct SparkShape: Shape {
    func path(in rect: CGRect) -> Path {
        let centre = CGPoint(x: rect.midX, y: rect.midY)
        let long = min(rect.width, rect.height) / 2
        let thin = long * 0.2
        var spark = Path()
        spark.move(to: CGPoint(x: centre.x, y: centre.y - long))
        spark.addLine(to: CGPoint(x: centre.x + thin, y: centre.y - thin))
        spark.addLine(to: CGPoint(x: centre.x + long, y: centre.y))
        spark.addLine(to: CGPoint(x: centre.x + thin, y: centre.y + thin))
        spark.addLine(to: CGPoint(x: centre.x, y: centre.y + long))
        spark.addLine(to: CGPoint(x: centre.x - thin, y: centre.y + thin))
        spark.addLine(to: CGPoint(x: centre.x - long, y: centre.y))
        spark.addLine(to: CGPoint(x: centre.x - thin, y: centre.y - thin))
        spark.closeSubpath()
        return spark
    }
}

struct WorkingSpark: Identifiable {
    var id: String
    var point: CGPoint
}

struct StarLabel: View {
    let name: String
    let detail: String?
    let paid: Bool
    let busy: Bool
    let alignment: HorizontalAlignment
    @Environment(\.typeScale) private var scale

    var body: some View {
        VStack(alignment: alignment, spacing: scale.pt(2)) {
            Text(name)
                .font(scale.sans(20, .semibold))
                .foregroundStyle(Color.white.opacity(busy || paid ? 1 : 0.66))
            if let detail {
                Text(detail)
                    .font(scale.mono(20, .semibold))
                    .foregroundStyle(paid ? (detail.hasPrefix("+") ? Ink.warm : Ink.verified) : Color.white)
                    .truncationMode(.tail)
                    .contentTransition(.opacity)
                    .transition(.opacity)
            }
        }
        .lineLimit(1)
        .inked()
        .animation(Motion.quick, value: detail)
    }
}
