import SwiftUI
import NightshiftCore

struct TaskStory: View {
    let task: TaskView
    let model: AppModel
    var compact = false
    var scrim = 0.38
    var ground = Ground.dark
    var overField = false
    @State private var step = 0
    @Environment(\.typeScale) private var scale

    @ViewBuilder
    private func held<Content: View>(_ content: Content) -> some View {
        if compact || scrim < 0.02 || ground == .light {
            content.inked(on: ground)
        } else {
            content.inked().stippled(min(0.3, scrim), reach: 26, feather: 44)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            switch task.state {
            case .done:
                answered
            case .failed:
                held(question)
                held(Text(model.readable(task.error ?? "This task did not finish"))
                    .font(scale.sans(compact ? 15 : 18))
                    .foregroundStyle(Ink.alarm)
                    .fixedSize(horizontal: false, vertical: true))
                    .padding(.top, scale.pt(compact ? 14 : 20))
            default:
                held(question)
                held(LiveLine(task: task, model: model, compact: compact))
                    .padding(.top, scale.pt(compact ? 16 : 24))
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .onTapGesture { model.toggleDetail() }
    }

    private var question: some View {
        Text(task.prompt)
            .font(scale.sans(compact ? 24 : 34, .semibold))
            .tracking(compact ? -0.3 : -0.6)
            .foregroundStyle(Ink.primary)
            .lineSpacing(scale.pt(2))
            .lineLimit(compact ? 6 : 4)
            .fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder
    private var answered: some View {
        let parts = AnswerParts(Words.plain(task.answer ?? ""))
        let headline = parts.headline ?? task.prompt
        let caption = parts.subline ?? (parts.headline == nil ? nil : task.prompt)
        let large: CGFloat = headline.count <= 70 ? 46 : 38
        held(Text(headline)
            .font(scale.sans(compact ? 30 : large, .bold))
            .tracking(compact ? -0.5 : -1)
            .foregroundStyle(Ink.primary)
            .lineSpacing(scale.pt(1))
            .fixedSize(horizontal: false, vertical: true))
            .arriving(step >= 1, rise: 14)
        if let caption {
            held(Text(caption)
                .font(scale.sans(compact ? 15 : 19, .medium))
                .foregroundStyle(Ink.primary.opacity(0.96))
                .lineLimit(2)
                .fixedSize(horizontal: false, vertical: true))
                .padding(.top, scale.pt(compact ? 10 : 14))
                .arriving(step >= 2)
        }
        if !task.jobs.isEmpty || TaskMoney(task).total > 0 {
            held(CostPunch(task: task, compact: compact, plain: !overField))
                .padding(.top, scale.pt(compact ? 20 : 30))
                .arriving(step >= 3)
        }
        if compact {
            HStack(spacing: scale.pt(28)) {
                Button("details") { model.showDetail = true }
                Button("new question") { model.dismissTask() }
            }
            .buttonStyle(QuietButtonStyle())
            .font(scale.sans(16, .semibold))
            .foregroundStyle(Ink.primary)
            .inked()
            .padding(.top, scale.pt(22))
            .arriving(step >= 3)
        }
        Color.clear
            .frame(height: 0)
            .task(id: task.id) {
                guard step == 0 else { return }
                try? await Task.sleep(for: .milliseconds(60))
                step = 1
                try? await Task.sleep(for: .milliseconds(650))
                step = 2
                try? await Task.sleep(for: .milliseconds(550))
                step = 3
            }
    }
}

private struct Arriving: ViewModifier {
    var shown: Bool
    var rise: CGFloat

    func body(content: Content) -> some View {
        content
            .opacity(shown ? 1 : 0)
            .offset(y: shown ? 0 : rise)
            .animation(Motion.settle, value: shown)
    }
}

extension View {
    func arriving(_ shown: Bool, rise: CGFloat = 8) -> some View {
        modifier(Arriving(shown: shown, rise: rise))
    }
}

struct LiveLine: View {
    let task: TaskView
    let model: AppModel
    var compact = false
    @Environment(\.typeScale) private var scale

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.1)) { _ in
            HStack(alignment: .firstTextBaseline, spacing: scale.pt(compact ? 9 : 14)) {
                MarkGlyph(state: .running, size: compact ? 17 : 24)
                if let count, reading == nil {
                    Text(count)
                        .font(scale.mono(compact ? 16 : 24, .medium))
                        .foregroundStyle(Ink.primary)
                        .contentTransition(.numericText())
                        .fixedSize()
                }
                Text(reading ?? activity)
                    .font(scale.sans(compact ? 17 : 25, .medium))
                    .foregroundStyle(Ink.primary.opacity(reading == nil ? 0.92 : 1))
                    .lineLimit(compact ? 2 : 1)
                    .truncationMode(.tail)
                    .contentTransition(.opacity)
                Spacer(minLength: scale.pt(8))
                Text(Clock.seconds(model.serverNowMs - task.createdAt))
                    .font(scale.mono(compact ? 15 : 22))
                    .foregroundStyle(Ink.primary.opacity(0.88))
                    .fixedSize()
            }
            .animation(Motion.quick, value: count)
        }
    }

    private var count: String? {
        guard !task.jobs.isEmpty else { return nil }
        let checked = task.jobs.filter { $0.state == .accepted }.count
        return "\(checked) of \(task.jobs.count) checked"
    }

    private var reading: String? {
        guard task.state == .running else { return nil }
        let reads = task.jobs.filter { $0.kind != .gpu }
        guard !reads.isEmpty else { return nil }
        let open = reads.contains { $0.state != .accepted && $0.state != .failed }
        let quotes = reads.reduce(0) { $0 + Sources.quotes($1).count }
        var line = open ? "reading" : "read"
        if reads.allSatisfy({ $0.kind == .read }) {
            line += " \(reads.count) live \(reads.count == 1 ? "page" : "pages")"
        } else {
            line += " live pages"
        }
        line += " through Keenable"
        if quotes > 0 { line += "  ·  \(quotes) \(quotes == 1 ? "quote" : "quotes") checked" }
        return line
    }

    private var activity: String {
        switch task.state {
        case .planning: return "planning the work"
        case .synthesizing: return "writing the answer"
        case .done: return "answered"
        case .failed: return "stopped"
        case .running: break
        }
        var newest: (job: JobView, attempt: AttemptView)?
        for job in task.jobs where job.state == .running {
            for attempt in job.attempts where attempt.state == .running {
                if newest == nil || attempt.startedAt > newest!.attempt.startedAt { newest = (job, attempt) }
            }
        }
        if let newest {
            let name = model.device(newest.attempt.deviceId)?.caps.name
            let title = Words.plain(newest.job.title)
            return compact || name == nil ? title : "\(title)  ·  \(name ?? "")"
        }
        if task.jobs.contains(where: { $0.state == .verifying }) { return "comparing results" }
        if task.jobs.isEmpty { return "planning the work" }
        return "waiting for devices"
    }
}

struct CheckedQuote: Identifiable {
    var id: String
    var host: String
    var quote: String
}

enum Sources {
    static func quotes(_ job: JobView) -> [CheckedQuote] {
        guard job.kind != .gpu, job.state == .accepted, job.verification?.ok == true,
              case .object(let object)? = job.result, case .array(let items)? = object["evidence"] else { return [] }
        var found: [CheckedQuote] = []
        for (index, item) in items.enumerated() {
            guard case .object(let entry) = item, case .string(let url)? = entry["url"], case .string(let quote)? = entry["quote"] else { continue }
            found.append(CheckedQuote(id: "\(job.id)-\(index)", host: Names.host(of: url), quote: quote))
        }
        return found
    }
}

enum JobMark {
    static func glyph(_ state: JobState) -> String {
        switch state {
        case .queued: return "·"
        case .running: return "›"
        case .verifying: return "≈"
        case .accepted: return "✓"
        case .failed: return "×"
        }
    }

    static func color(_ state: JobState) -> Color {
        switch state {
        case .queued: return Ink.faint
        case .running: return Ink.primary
        case .verifying: return Ink.warm
        case .accepted: return Ink.verified
        case .failed: return Ink.alarm
        }
    }
}

struct MarkGlyph: View {
    let state: JobState
    var size: CGFloat = 17
    @Environment(\.typeScale) private var scale

    var body: some View {
        Text(JobMark.glyph(state))
            .font(scale.mono(size, .semibold))
            .foregroundStyle(JobMark.color(state))
            .frame(minWidth: scale.pt(12))
            .phaseAnimator(state == .running || state == .verifying ? [1.0, 0.35] : [1.0]) { view, phase in
                view.opacity(phase)
            } animation: { _ in .easeInOut(duration: 1.1) }
    }
}

struct TaskMoney {
    var total: Micros
    var elapsedMs: Double
    var ratio: String?

    init(_ task: TaskView) {
        total = task.cost.providerMicros + task.cost.platformMicros
        elapsedMs = (task.finishedAt ?? task.createdAt) - task.createdAt
        ratio = Cash.ratio(task.cost.frontierEquivMicros, over: total)
    }
}

struct CostPunch: View {
    let task: TaskView
    var compact = false
    var plain = false
    @Environment(\.typeScale) private var scale

    var body: some View {
        let money = TaskMoney(task)
        if compact {
            VStack(alignment: .leading, spacing: scale.pt(6)) {
                HStack(alignment: .firstTextBaseline, spacing: scale.pt(8)) {
                    Text(Credits.whole(money.total))
                        .font(scale.mono(28))
                        .foregroundStyle(Ink.primary)
                    Text("credits  ·  \(Cash.dollars(money.total))")
                        .font(scale.mono(13))
                        .foregroundStyle(Ink.primary.opacity(0.92))
                }
                Text(tail(money))
                    .font(scale.sans(15, .semibold))
                    .foregroundStyle(plain ? Ink.primary : Ink.verified)
                    .fixedSize(horizontal: false, vertical: true)
            }
        } else {
            HStack(alignment: .firstTextBaseline, spacing: scale.pt(12)) {
                Text(Credits.whole(money.total))
                    .font(scale.mono(34))
                    .tracking(-0.5)
                    .foregroundStyle(Ink.primary)
                Text("credits")
                    .font(scale.sans(19))
                    .foregroundStyle(Ink.primary.opacity(0.92))
                dot
                Text(Cash.dollars(money.total))
                    .font(scale.mono(18))
                    .foregroundStyle(Ink.primary.opacity(0.92))
                dot
                Text(Clock.seconds(money.elapsedMs))
                    .font(scale.mono(18))
                    .foregroundStyle(Ink.primary.opacity(0.92))
                if let ratio = money.ratio {
                    dot
                    Text("\(ratio) less than the \(Cash.frontierLabel)")
                        .font(scale.sans(19, .semibold))
                        .foregroundStyle(plain ? Ink.primary : Ink.verified)
                }
            }
            .lineLimit(1)
            .fixedSize()
        }
    }

    private var dot: some View {
        Text("·")
            .font(scale.sans(19))
            .foregroundStyle(Ink.primary.opacity(0.6))
    }

    private func tail(_ money: TaskMoney) -> String {
        let time = Clock.seconds(money.elapsedMs)
        guard let ratio = money.ratio else { return time }
        return "\(time)  ·  \(ratio) less than the \(Cash.frontierLabel)"
    }
}

struct WorkLedger {
    struct Row: Identifiable {
        var id: String
        var title: String
        var who: String
        var check: String
    }

    struct Hand: Identifiable {
        var id: String
        var name: String
        var results: Int
    }

    var summary: String
    var rows: [Row] = []
    var hands: [Hand] = []

    static func pairLine(two: Int, single: Int, noun: String) -> String {
        if single == 0 { return two == 1 ? "checked on two devices" : "every \(noun) checked on two devices" }
        if two == 0 { return single == 1 ? "from a single device" : "all from a single device" }
        return "\(two) checked on two devices, \(single) from a single device"
    }

    @MainActor
    init(task: TaskView, model: AppModel) {
        let accepted = task.jobs.filter { $0.state == .accepted }
        var byDevice: [String: Hand] = [:]
        var pieces = 0
        var piecesTwo = 0
        var pieceHands = Set<String>()
        var computeTwo = 0
        var computeSingle = 0
        var readsPassed = 0
        var readsOther = 0
        for job in accepted {
            let winners = job.attempts.filter { $0.state == .accepted }
            let devices = Set(winners.map(\.deviceId))
            var names: [String] = []
            for id in devices.sorted() {
                let name = model.device(id)?.caps.name ?? "a device"
                if !names.contains(name) { names.append(name) }
                var hand = byDevice[id] ?? Hand(id: id, name: name, results: 0)
                hand.results += 1
                byDevice[id] = hand
            }
            let paired = devices.count >= 2
            if job.kind == .gpu {
                if paired { computeTwo += 1 } else { computeSingle += 1 }
            } else if job.verification?.ok == true {
                readsPassed += 1
            } else {
                readsOther += 1
            }
            if TileKey.parse(job.key) != nil {
                pieces += 1
                if paired { piecesTwo += 1 }
                pieceHands.formUnion(devices)
            } else {
                let stated = model.readable(job.verification?.detail ?? "")
                let check: String
                if job.kind == .gpu {
                    check = paired ? "checked on two devices" : "from a single device"
                } else if job.verification?.ok == true {
                    check = stated.isEmpty ? "check passed" : stated
                } else {
                    check = stated.isEmpty ? "no check recorded" : stated
                }
                rows.append(Row(id: job.id, title: Words.plain(job.title), who: names.joined(separator: " + "), check: check))
            }
        }
        if pieces > 0 {
            rows.append(Row(
                id: "pieces",
                title: "\(pieces) \(pieces == 1 ? "piece" : "pieces") of the picture",
                who: "\(pieceHands.count) \(pieceHands.count == 1 ? "device" : "devices")",
                check: Self.pairLine(two: piecesTwo, single: pieces - piecesTwo, noun: "piece")
            ))
        }
        hands = byDevice.values.sorted { $0.results == $1.results ? $0.name < $1.name : $0.results > $1.results }

        let jobWord = accepted.count == 1 ? "job" : "jobs"
        if accepted.isEmpty {
            summary = "no accepted jobs in this task"
        } else if computeSingle == 0 && readsOther == 0 {
            summary = accepted.count == 1 ? "1 job, its result checked" : "\(accepted.count) \(jobWord), every result checked"
        } else {
            var parts: [String] = []
            let compute = computeTwo + computeSingle
            if compute > 0 {
                let noun = pieces == compute ? (compute == 1 ? "piece rendered" : "pieces rendered") : (compute == 1 ? "GPU job" : "GPU jobs")
                parts.append("\(compute) \(noun) · " + Self.pairLine(two: computeTwo, single: computeSingle, noun: pieces == compute ? "piece" : "job"))
            }
            let reads = readsPassed + readsOther
            if reads > 0 {
                var line = "\(reads) \(reads == 1 ? "page job" : "page jobs") · \(readsPassed) with quotes checked"
                if readsOther > 0 { line += ", \(readsOther) without a passed check" }
                parts.append(line)
            }
            summary = parts.joined(separator: "\n")
        }
        let open = task.jobs.count - accepted.count
        if open > 0 { summary += "\n\(open) \(open == 1 ? "job was" : "jobs were") not accepted" }
    }
}

struct DetailSheet: View {
    let task: TaskView
    let model: AppModel
    var compact = false
    @Environment(\.typeScale) private var scale

    var body: some View {
        let parts = AnswerParts(Words.plain(task.answer ?? ""))
        let ledger = WorkLedger(task: task, model: model)
        ZStack(alignment: .top) {
            Ink.navy.opacity(0.9)
                .ignoresSafeArea()
                .contentShape(Rectangle())
                .onTapGesture { model.showDetail = false }
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: scale.pt(compact ? 22 : 30)) {
                    HStack(alignment: .firstTextBaseline, spacing: scale.pt(20)) {
                        Text(task.prompt)
                            .font(scale.sans(compact ? 14 : 17))
                            .foregroundStyle(Ink.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                        Button(DeviceWords.keyed("close", key: "esc")) { model.showDetail = false }
                            .buttonStyle(QuietButtonStyle())
                            .font(scale.sans(compact ? 15 : 15, .medium))
                            .foregroundStyle(Ink.secondary)
                            .fixedSize()
                            .quietHover()
                    }
                    if let headline = parts.headline {
                        Text(headline)
                            .font(scale.sans(compact ? 22 : 28, .semibold))
                            .tracking(-0.4)
                            .foregroundStyle(Ink.primary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if !parts.rest.isEmpty {
                        MarkdownView(source: parts.rest, bodySize: compact ? 15 : 17)
                    }
                    let quotes = task.jobs.flatMap { Sources.quotes($0) }
                    if !quotes.isEmpty {
                        section("Read through Keenable") { quoteRows(quotes) }
                    }
                    section("What it cost") { costRows }
                    section("Who did the work") { workRows(ledger) }
                }
                .frame(maxWidth: scale.pt(780), alignment: .leading)
                .padding(.horizontal, compact ? 28 : scale.pt(48))
                .padding(.top, compact ? 30 : scale.pt(64))
                .padding(.bottom, scale.pt(80))
                .frame(maxWidth: .infinity)
            }
            .scrollIndicators(.hidden)
        }
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: scale.pt(12)) {
            Rectangle().fill(Ink.hairline).frame(height: 1)
            Text(title)
                .font(scale.sans(compact ? 13 : 14, .semibold))
                .foregroundStyle(Ink.tertiary)
                .padding(.bottom, scale.pt(2))
            content()
        }
    }

    private func quoteRows(_ quotes: [CheckedQuote]) -> some View {
        VStack(alignment: .leading, spacing: scale.pt(12)) {
            ForEach(quotes.prefix(12)) { item in
                VStack(alignment: .leading, spacing: scale.pt(3)) {
                    Text("“\(item.quote)”")
                        .font(scale.sans(compact ? 14 : 16))
                        .foregroundStyle(Ink.primary.opacity(0.92))
                        .lineLimit(2)
                    Text("\(item.host)  ·  via Keenable  ·  quote checked against the page")
                        .font(scale.sans(compact ? 12 : 13))
                        .foregroundStyle(Ink.verified)
                        .lineLimit(1)
                }
            }
            if quotes.count > 12 {
                Text("\(quotes.count - 12) more checked quotes")
                    .font(scale.sans(compact ? 12 : 13))
                    .foregroundStyle(Ink.tertiary)
            }
        }
    }

    @ViewBuilder
    private var costRows: some View {
        let cost = task.cost
        let money = TaskMoney(task)
        Grid(alignment: .leading, horizontalSpacing: scale.pt(16), verticalSpacing: scale.pt(7)) {
            moneyRow(Credits.whole(money.total), "credits for this answer  ·  \(Cash.dollars(money.total))", strong: true)
            moneyRow(Credits.whole(cost.providerMicros), "to the devices that did the work")
            moneyRow(Credits.whole(cost.platformMicros), "platform fee")
            if cost.frontierEquivMicros > 0 {
                moneyRow(Cash.compact(cost.frontierEquivMicros), Cash.frontierLabel)
            }
            moneyRow(Clock.seconds(money.elapsedMs), "from question to answer")
        }
        Text(Credits.rateLine)
            .font(scale.mono(compact ? 11 : 12))
            .foregroundStyle(Ink.faint)
    }

    private func moneyRow(_ value: String, _ label: String, strong: Bool = false) -> some View {
        GridRow {
            Text(value)
                .font(scale.mono(compact ? 15 : 17, strong ? .medium : .regular))
                .foregroundStyle(strong ? Ink.primary : Ink.secondary)
                .gridColumnAlignment(.trailing)
            Text(label)
                .font(scale.sans(compact ? 14 : 16))
                .foregroundStyle(strong ? Ink.secondary : Ink.tertiary)
        }
    }

    @ViewBuilder
    private func workRows(_ ledger: WorkLedger) -> some View {
        Text(ledger.summary)
            .font(scale.sans(compact ? 14 : 16))
            .foregroundStyle(Ink.secondary)
            .fixedSize(horizontal: false, vertical: true)
        VStack(alignment: .leading, spacing: scale.pt(compact ? 10 : 7)) {
            ForEach(ledger.rows) { row in
                if compact {
                    VStack(alignment: .leading, spacing: scale.pt(2)) {
                        Text(row.title)
                            .font(scale.sans(14))
                            .foregroundStyle(Ink.primary.opacity(0.9))
                        Text("\(row.who)  ·  \(row.check)")
                            .font(scale.sans(12))
                            .foregroundStyle(Ink.tertiary)
                    }
                    .lineLimit(1)
                } else {
                    HStack(alignment: .firstTextBaseline, spacing: scale.pt(14)) {
                        Text(row.title)
                            .foregroundStyle(Ink.primary.opacity(0.9))
                            .frame(width: scale.pt(310), alignment: .leading)
                        Text(row.who)
                            .foregroundStyle(Ink.tertiary)
                            .frame(width: scale.pt(190), alignment: .leading)
                        Text(row.check)
                            .foregroundStyle(Ink.verified)
                    }
                    .font(scale.sans(15))
                    .lineLimit(1)
                }
            }
        }
        .padding(.top, scale.pt(4))
        Grid(alignment: .leading, horizontalSpacing: scale.pt(16), verticalSpacing: scale.pt(6)) {
            ForEach(ledger.hands.prefix(24)) { hand in
                GridRow {
                    Text("\(hand.results)")
                        .font(scale.mono(compact ? 13 : 15))
                        .foregroundStyle(Ink.secondary)
                        .gridColumnAlignment(.trailing)
                    Text("\(hand.results == 1 ? "result" : "results") from \(hand.name)")
                        .font(scale.sans(compact ? 14 : 15))
                        .foregroundStyle(Ink.tertiary)
                }
            }
        }
        .padding(.top, scale.pt(10))
    }
}
