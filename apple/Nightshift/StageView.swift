import SwiftUI
import NightshiftCore

struct StageView: View {
    let model: AppModel
    @FocusState private var askFocused: Bool
    @State private var laidOut = false

    var body: some View {
        GeometryReader { geo in
            let scale = TypeScale.forSize(geo.size, compact: false)
            let layout = StageLayout(size: geo.size, scale: scale)
            let task = model.stageTask
            let picture = model.pictures.presents(model.stagePicture)
            let phase = picture.map { model.pictures.phase($0) }
            let clearing = picture != nil && (phase != .finished || model.stageOpen)
            let resting = task == nil
            let detail = model.showDetail && task?.state == .done
            let covered = model.showJoin || detail
            let asking = (resting || askFocused || !model.askDraft.isEmpty) && !clearing && !covered
            let settled = task?.state == .done || task?.state == .failed
            let assembling = picture != nil && phase == .assembling
            let dimmed = picture != nil ? assembling : model.stageOpen
            let storyRect = CGRect(x: layout.columnRect.minX, y: layout.columnRect.minY, width: layout.columnRect.width * 0.9, height: 230 * scale.unit)
            let markRect = CGRect(x: layout.mastheadRect.minX, y: layout.mastheadRect.minY, width: 220 * scale.unit, height: 40 * scale.unit)
            let cornerRect = CGRect(x: layout.footerRect.maxX - 260 * scale.unit, y: layout.cornerY, width: 260 * scale.unit, height: 24 * scale.unit)
            let exclusions = layout.exclusions(resting: resting) + WorkTrace.labelZones(layout, task: task)
            ZStack(alignment: .topLeading) {
                SkyLayer(model: model, calm: !laidOut || covered ? [] : picture != nil ? (clearing ? layout.countZone : []) : layout.calmZones(resting: resting, settled: settled, asking: asking, draft: !model.askDraft.isEmpty) + WorkTrace.calm(layout, task: task), clear: !laidOut || covered || picture != nil || model.stageOpen ? [] : layout.calmZones(resting: resting, settled: settled, asking: asking, draft: !model.askDraft.isEmpty), size: geo.size, dim: dimmed)

                if let picture, let phase {
                    PictureLayer(plan: picture, store: model.pictures, phase: phase, avoid: [layout.countRect])
                        .opacity(model.showJoin ? 0.25 : 1)
                        .transition(.opacity)
                    Ink.navy
                        .opacity(phase == .finished && !model.stageOpen && !model.showJoin ? 0.45 : 0)
                        .animation(.easeInOut(duration: 0.9), value: phase == .finished)
                        .frame(width: geo.size.width, height: geo.size.height)
                        .allowsHitTesting(false)
                }

                StarLabels(model: model, exclusions: exclusions)
                    .opacity(covered || picture != nil || settled ? 0 : 1)

                Masthead(model: model, resting: resting)
                    .inked(on: model.pictures.ground(picture, screen: markRect, in: geo.size))
                    .stippled(picture != nil && phase == .finished && model.pictures.ground(picture, screen: markRect, in: geo.size) == .dark ? 0.3 : 0, reach: 14, feather: 22)
                    .frame(width: layout.mastheadRect.width, alignment: .leading)
                    .offset(x: layout.mastheadRect.minX, y: layout.mastheadRect.minY)
                    .opacity(clearing || detail ? 0 : 1)

                WalletBlock(model: model)
                    .inked()
                    .frame(width: layout.walletRect.width, alignment: .trailing)
                    .offset(x: layout.walletRect.minX, y: layout.walletRect.minY)
                    .opacity(resting && !covered ? 1 : 0)
                    .allowsHitTesting(resting && !covered)

                if let task, !clearing {
                    TaskStory(task: task, model: model, scrim: picture == nil ? 0 : model.pictures.scrim(picture), ground: model.pictures.ground(picture, screen: storyRect, in: geo.size))
                        .id(task.id)
                        .frame(width: layout.columnRect.width, alignment: .topLeading)
                        .offset(x: layout.columnRect.minX, y: layout.columnRect.minY)
                        .opacity(covered ? 0 : 1)
                        .transition(.opacity)
                }

                WorkTrace(model: model, task: task, layout: layout, yields: covered || asking || picture != nil)

                AskLine(model: model, size: 26, focus: $askFocused)
                    .inked()
                    .frame(width: layout.askRect.width)
                    .frame(height: layout.askRect.height, alignment: .bottom)
                    .offset(x: layout.askRect.minX, y: layout.askRect.minY)
                    .opacity(asking ? 1 : 0)
                    .allowsHitTesting(asking)

                if settled, !covered, !clearing, task != nil {
                    Color.clear
                        .contentShape(Rectangle())
                        .frame(width: geo.size.width, height: geo.size.height * 0.36)
                        .offset(y: geo.size.height * 0.64)
                        .onTapGesture {
                            model.beginQuestion()
                            askFocused = true
                        }
                }

                FooterLine(model: model, resting: resting, ground: model.pictures.ground(picture, screen: cornerRect, in: geo.size))
                    .frame(width: layout.footerRect.width, alignment: .trailing)
                    .offset(x: layout.footerRect.minX, y: picture != nil ? layout.cornerY : layout.footerRect.minY)
                    .opacity(clearing || detail ? 0 : 1)
                    .allowsHitTesting(!clearing && !detail)

                if let picture, clearing {
                    PictureCount(plan: picture, store: model.pictures, task: task)
                        .inked()
                        .frame(width: layout.countRect.width, height: layout.countRect.height, alignment: .topLeading)
                        .offset(x: layout.countRect.minX, y: layout.countRect.minY)
                        .opacity(model.showJoin ? 0 : 1)
                        .transition(.opacity)
                }

                if model.showJoin {
                    Ink.navy.opacity(0.6)
                        .transition(.opacity)
                    JoinOverlay(model: model)
                        .transition(.opacity)
                }

                if detail, let task {
                    DetailSheet(task: task, model: model)
                        .transition(.opacity)
                }
            }
            .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
            .environment(\.typeScale, scale)
            .task {
                try? await Task.sleep(for: .milliseconds(600))
                laidOut = true
            }
            .animation(Motion.settle, value: model.showJoin)
            .animation(Motion.quick, value: detail)
            .animation(Motion.clear, value: clearing)
            .animation(Motion.clear, value: assembling)
            .animation(Motion.clear, value: settled)
            .animation(Motion.clear, value: resting)
            .animation(Motion.quick, value: asking)
            .animation(Motion.drift, value: picture?.id)
        }
        .background(Ink.navy)
        .ignoresSafeArea()
        #if os(macOS)
        .background(StageKeys(model: model, askFocused: $askFocused))
        #endif
    }
}

struct StageLayout {
    let size: CGSize
    let scale: TypeScale

    var margin: CGFloat { max(28, 48 * scale.unit) }
    var topInset: CGFloat { max(36, 44 * scale.unit) }
    var portrait: Bool { size.height > size.width }

    var mastheadRect: CGRect {
        CGRect(x: margin, y: topInset, width: size.width * 0.45, height: 64 * scale.unit)
    }

    var walletRect: CGRect {
        let width = min(size.width * 0.46, 620 * scale.unit)
        return CGRect(x: size.width - margin - width, y: topInset - 6 * scale.unit, width: width, height: 84 * scale.unit)
    }

    var bandY: CGFloat { portrait ? size.height * 0.8 : size.height * 0.775 }
    var cornerY: CGFloat { size.height - margin - 22 * scale.unit }

    var askRect: CGRect {
        let width = min(size.width - margin * 2, max(760 * scale.unit, size.width * 0.5))
        let height = 220 * scale.unit
        return CGRect(x: (size.width - width) / 2, y: bandY - height, width: width, height: height)
    }

    var askLineRect: CGRect {
        CGRect(x: askRect.minX, y: askRect.maxY - 56 * scale.unit, width: askRect.width, height: 56 * scale.unit)
    }

    var footerRect: CGRect {
        let width = min(size.width * 0.4, 420 * scale.unit)
        return CGRect(x: size.width - margin - width, y: bandY - 26 * scale.unit, width: width, height: 22 * scale.unit)
    }

    var countRect: CGRect {
        CGRect(x: margin, y: topInset, width: min(size.width - margin * 2, 620 * scale.unit), height: 34 * scale.unit)
    }

    var columnRect: CGRect {
        let top = portrait ? size.height * 0.24 : size.height * 0.3
        let width = portrait ? size.width - margin * 2 : min(size.width - margin * 2, max(size.width * 0.54, 700 * scale.unit))
        return CGRect(x: margin, y: top, width: width, height: max(200, askLineRect.minY - 40 * scale.unit - top))
    }

    func calmZones(resting: Bool, settled: Bool, asking: Bool, draft: Bool) -> [CGRect] {
        var zones: [CGRect] = [mastheadRect.insetBy(dx: -20 * scale.unit, dy: -16 * scale.unit)]
        if resting {
            zones.append(walletRect.insetBy(dx: -20 * scale.unit, dy: -16 * scale.unit))
        } else {
            let height = (settled ? 300 : 210) * scale.unit
            zones.append(CGRect(x: 0, y: columnRect.minY - 36 * scale.unit, width: columnRect.maxX + margin, height: height + 72 * scale.unit))
        }
        if asking {
            let lift = (draft ? 150 : 64) * scale.unit
            zones.append(CGRect(x: askRect.minX - 40 * scale.unit, y: askRect.maxY - lift, width: askRect.width + 80 * scale.unit, height: lift + 16 * scale.unit))
        }
        guard size.width > 200, size.height > 200 else { return [] }
        return zones.compactMap { zone in
            let unit = CGRect(x: zone.minX / size.width, y: zone.minY / size.height, width: zone.width / size.width, height: zone.height / size.height)
                .intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
            guard !unit.isNull, unit.width > 0.01, unit.height > 0.01, unit.width * unit.height < 0.5 else { return nil }
            return unit
        }
    }

    var countZone: [CGRect] {
        guard size.width > 200, size.height > 200 else { return [] }
        let zone = countRect.insetBy(dx: -24 * scale.unit, dy: -18 * scale.unit)
        return [CGRect(x: zone.minX / size.width, y: zone.minY / size.height, width: zone.width / size.width, height: zone.height / size.height)
            .intersection(CGRect(x: 0, y: 0, width: 1, height: 1))]
    }

    func exclusions(resting: Bool) -> [CGRect] {
        var rects = [
            mastheadRect.insetBy(dx: -12, dy: -12),
            footerRect.insetBy(dx: -12, dy: -12),
            askLineRect.insetBy(dx: -24, dy: -24),
        ]
        if resting {
            rects.append(walletRect.insetBy(dx: -12, dy: -12))
        } else {
            rects.append(CGRect(x: 0, y: columnRect.minY - 24 * scale.unit, width: columnRect.maxX, height: 236 * scale.unit))
        }
        return rects
    }
}

struct Masthead: View {
    let model: AppModel
    var resting = true
    @Environment(\.typeScale) private var scale

    var body: some View {
        VStack(alignment: .leading, spacing: scale.pt(9)) {
            Wordmark(size: 25)
            Text(poolLine)
                .font(scale.mono(14))
                .foregroundStyle(Ink.primary)
                .contentTransition(.numericText())
                .animation(Motion.drift, value: poolLine)
                .opacity(resting ? 1 : 0)
        }
    }

    private var poolLine: String {
        guard let snapshot = model.snapshot else {
            return model.connected ? "connecting" : "looking for the coordinator"
        }
        return Pool.onlineLine(snapshot.devices)
    }
}

struct WalletBlock: View {
    let model: AppModel
    @State private var packs: [CreditPack] = []
    @State private var packError: String?
    @State private var opening: String?
    @Environment(\.typeScale) private var scale
    @Environment(\.openURL) private var openURL

    var body: some View {
        let balance = model.snapshot?.wallet.balanceMicros
        VStack(alignment: .trailing, spacing: scale.pt(6)) {
            Group {
                if let balance {
                    CountingNumber(value: Double(Credits.count(balance)))
                        .animation(Motion.count, value: balance)
                } else {
                    Text("—")
                }
            }
            .font(scale.mono(44))
            .tracking(-1)
            .foregroundStyle(Ink.primary)
            .lineLimit(1)
            .minimumScaleFactor(0.6)
            HStack(alignment: .firstTextBaseline, spacing: scale.pt(14)) {
                Text(caption(balance))
                    .foregroundStyle(Ink.primary)
                Button(model.showPacks ? "close" : "add credits") { model.showPacks.toggle() }
                    .buttonStyle(QuietButtonStyle())
                    .fontWeight(.semibold)
                    .foregroundStyle(Ink.primary)
                    .quietHover()
            }
            .font(scale.sans(15, .medium))
            if model.showPacks {
                packRow
                    .padding(.top, scale.pt(14))
                    .transition(.opacity.combined(with: .offset(y: -4)))
            }
        }
        .animation(Motion.settle, value: model.showPacks)
        .onChange(of: model.showPacks, initial: true) { _, shown in
            if shown { loadPacks() }
        }
    }

    private func caption(_ balance: Micros?) -> String {
        guard let balance else { return "credits  ·  Creem wallet" }
        return "credits  ·  \(Cash.dollars(balance, decimals: 2))  ·  Creem wallet"
    }

    @ViewBuilder
    private var packRow: some View {
        if let packError {
            Text(packError)
                .font(scale.sans(14))
                .foregroundStyle(Ink.alarm)
        } else if packs.isEmpty {
            Text("loading packs")
                .font(scale.sans(14))
                .foregroundStyle(Ink.tertiary)
        } else {
            VStack(alignment: .trailing, spacing: scale.pt(12)) {
                HStack(alignment: .firstTextBaseline, spacing: scale.pt(30)) {
                    ForEach(packs) { pack in
                        Button { checkout(pack) } label: {
                            VStack(alignment: .trailing, spacing: scale.pt(3)) {
                                Text(String(format: "$%.0f", Double(pack.priceCents) / 100))
                                    .font(scale.mono(30, .medium))
                                    .foregroundStyle(Ink.primary)
                                Text(opening == pack.id ? "opening Creem" : Credits.amount(pack.creditMicros))
                                    .font(scale.mono(14))
                                    .foregroundStyle(Ink.primary)
                            }
                        }
                        .buttonStyle(QuietButtonStyle())
                        .quietHover()
                    }
                }
                Text("pay with Creem in the browser  ·  \(Credits.rateLine)")
                    .font(scale.sans(14, .medium))
                    .foregroundStyle(Ink.primary.opacity(0.9))
            }
        }
    }

    private func loadPacks() {
        packError = nil
        Task {
            do {
                packs = try await model.creditPacks()
                if packs.isEmpty { packError = "no credit packs on this coordinator" }
            } catch {
                packError = AppModel.describe(error)
            }
        }
    }

    private func checkout(_ pack: CreditPack) {
        opening = pack.id
        Task {
            defer { opening = nil }
            do {
                let url = try await model.checkoutURL(packId: pack.id)
                openURL(url)
                model.showPacks = false
            } catch {
                packError = AppModel.describe(error)
            }
        }
    }
}

enum DeviceWords {
    static var selfNoun: String {
        #if os(macOS)
        return "Mac"
        #else
        return UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        #endif
    }

    static func keyed(_ word: String, key: String) -> String {
        #if os(macOS)
        return "\(word)  \(key)"
        #else
        return word
        #endif
    }

    static func paused(_ status: DeviceStatus, onlyWhenCharging: Bool) -> String {
        guard status.charging == false else { return "paused · in use" }
        if let battery = status.battery, battery < 0.2 { return "paused · battery low" }
        return onlyWhenCharging ? "paused · not charging" : "paused · in use"
    }

    static func doing(worker: LocalWorker, lending: Bool, onlyWhenCharging: Bool = false, includePreparing: Bool = true) -> String {
        if !lending { return "resting" }
        if let preparing = worker.preparing { return includePreparing ? preparing : "getting ready to lend" }
        if !worker.connected { return "looking for the pool" }
        if let current = worker.current {
            return current.note.isEmpty ? current.title : current.note
        }
        switch worker.status.state {
        case .away:
            return paused(worker.status, onlyWhenCharging: onlyWhenCharging)
        case .busy:
            return "working"
        case .idle:
            return "lending · waiting for work"
        }
    }
}

struct FooterLine: View {
    let model: AppModel
    var resting = true
    var ground = Ground.dark
    @Environment(\.typeScale) private var scale

    var body: some View {
        HStack(spacing: scale.pt(26)) {
            if model.snapshot != nil, !model.isFixture, !model.connected {
                Text("reconnecting")
                    .foregroundStyle(Ink.warm)
            }
            if model.showJoin {
                hint("close", key: "J") { model.showJoin = false }
            } else if resting {
                hint("join", key: "J") { model.showJoin = true }
            } else if model.stageTask?.state == .done {
                hint("details", key: "D") { model.toggleDetail() }
                hint("type a new question", key: "esc") { model.dismissTask() }
            } else if model.stageTask?.state == .failed {
                hint("new question", key: "esc") { model.dismissTask() }
            }
        }
        .font(scale.sans(16, .semibold))
        .lineLimit(1)
        .fixedSize()
        .inked(on: ground)
    }

    private func hint(_ word: String, key: String, action: @escaping () -> Void) -> some View {
        Button(DeviceWords.keyed(word, key: key), action: action)
            .buttonStyle(QuietButtonStyle())
            .foregroundStyle(Ink.primary)
    }
}
