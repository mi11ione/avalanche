#if os(iOS)
import SwiftUI
import UIKit
import NightshiftCore
import NightshiftSky

struct PhoneView: View {
    let model: AppModel
    @State private var page = PhoneView.launchPage
    @State private var showSettings = PhoneView.launchSettings
    @State private var laidOut = false
    private let scale = TypeScale(unit: 1)

    private static var launchPage: Int {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("--fixture-ask") ? 1 : 0
        #else
        return 0
        #endif
    }

    private static var launchSettings: Bool {
        #if DEBUG
        return ProcessInfo.processInfo.arguments.contains("--fixture-settings")
        #else
        return false
        #endif
    }

    var body: some View {
        GeometryReader { geo in
            content(PhoneMetrics(size: geo.size, insets: geo.safeAreaInsets, picture: model.stagePicture))
        }
        .environment(\.typeScale, scale)
        .background(Ink.navy)
        .statusBarHidden()
        .persistentSystemOverlays(.hidden)
    }

    private func content(_ metrics: PhoneMetrics) -> some View {
        let task = model.stageTask
        let picture = model.stagePicture
        let phase = picture.map { model.pictures.phase($0) }
        let clearing = picture != nil && (phase != .finished || model.stageOpen)
        let detail = model.showDetail && task?.state == .done
        let covered = showSettings || detail
        return ZStack(alignment: .top) {
            SkyLayer(
                model: model,
                calm: !laidOut || covered || picture != nil ? [] : metrics.calmZones(page: page, task: task),
                clear: picture != nil || covered ? [] : metrics.calmZones(page: page, task: task),
                size: CGSize(width: metrics.fullWidth, height: metrics.fullHeight),
                starsOnly: picture != nil,
                dim: picture != nil ? phase == .assembling : model.stageOpen,
                field: picture != nil
            )

            if let picture, let phase {
                PictureLayer(plan: picture, store: model.pictures, phase: phase, placement: .ground)
                    .ignoresSafeArea()
                    .opacity(covered ? 0.2 : 1)
                    .transition(.opacity)
            }

            TabView(selection: $page) {
                PhoneHome(model: model, showSettings: $showSettings, metrics: metrics)
                    .tag(0)
                PhoneAsk(model: model, metrics: metrics)
                    .tag(1)
            }
            .tabViewStyle(.page(indexDisplayMode: .never))
            .opacity(covered || clearing ? 0 : 1)
            .allowsHitTesting(!covered && !clearing)

            if let picture, clearing {
                PictureCount(plan: picture, store: model.pictures, task: task, compact: true)
                    .inked()
                    .padding(.top, metrics.pictureTop - 70)
                    .opacity(covered ? 0 : 1)
                    .transition(.opacity)
            }

            if showSettings {
                PhoneSettings(model: model, shown: $showSettings)
                    .background { Ink.navy.opacity(0.88).ignoresSafeArea() }
                    .transition(.opacity)
            }

            if detail, let task {
                DetailSheet(task: task, model: model, compact: true)
                    .transition(.opacity)
            }
        }
        .task {
            try? await Task.sleep(for: .milliseconds(600))
            laidOut = true
        }
        .animation(Motion.settle, value: showSettings)
        .animation(Motion.quick, value: detail)
        .animation(Motion.clear, value: clearing)
        .animation(Motion.clear, value: phase == .assembling)
        .animation(Motion.drift, value: picture?.id)
    }
}

struct PhoneMetrics {
    var size: CGSize
    var insets: EdgeInsets
    var picture: PicturePlan?

    var margin: CGFloat { 26 }
    var fullWidth: CGFloat { size.width + insets.leading + insets.trailing }

    var pictureHeight: CGFloat {
        guard let picture else { return 0 }
        return fullWidth * PicturePlacement.groundZoom * CGFloat(picture.height) / CGFloat(picture.width)
    }

    var fullHeight: CGFloat { size.height + insets.top + insets.bottom }
    var pictureTop: CGFloat { size.height + insets.bottom - pictureHeight }
    var storyTop: CGFloat { picture == nil ? size.height * 0.38 : max(88, size.height * 0.14) }
    var blockBottom: CGFloat { picture == nil ? size.height * 0.2 : size.height - pictureTop + 46 }

    func calmZones(page: Int, task: TaskView?) -> [CGRect] {
        let full = fullHeight
        guard size.width > 200, full > 400 else { return [] }
        func zone(_ top: CGFloat, _ height: CGFloat) -> CGRect {
            CGRect(x: 0.03, y: (insets.top + top) / full, width: 0.94, height: height / full)
        }
        if page == 0 {
            return [zone(-insets.top + 30, insets.top + 28), zone(size.height - blockBottom - 200, 216)]
        }
        var zones = [zone(-insets.top + 30, insets.top + 28), zone(size.height - blockBottom - 70, 86)]
        if task != nil { zones.append(zone(storyTop - 20, 280)) }
        return zones
    }
    var numberSize: CGFloat { min(96, (size.width * 0.185).rounded()) }
}

struct PhoneHome: View {
    let model: AppModel
    @Binding var showSettings: Bool
    let metrics: PhoneMetrics
    @State private var flash: Settlement?
    @State private var flashToken = 0
    @Environment(\.typeScale) private var scale

    var body: some View {
        let worker = model.worker
        let task = model.stageTask
        let pictured = metrics.picture != nil
        let paid = flash?.accepted == true && model.lending
        ZStack(alignment: .top) {
            HStack(alignment: .firstTextBaseline) {
                Wordmark(size: 17)
                Spacer()
                Button("settings") { showSettings = true }
                    .buttonStyle(QuietButtonStyle())
                    .font(scale.sans(15, .medium))
                    .foregroundStyle(Ink.primary.opacity(0.86))
            }
            .padding(.horizontal, metrics.margin)
            .padding(.top, 14)
            .inked()

            if pictured {
                if task?.state == .done, let headline = AnswerParts(Words.plain(task?.answer ?? "")).headline {
                    Text(headline)
                        .font(scale.sans(25, .bold))
                        .tracking(-0.4)
                        .foregroundStyle(Ink.primary)
                        .multilineTextAlignment(.center)
                        .lineSpacing(2)
                        .lineLimit(4)
                        .fixedSize(horizontal: false, vertical: true)
                        .inked()
                        .padding(.horizontal, metrics.margin)
                        .padding(.top, metrics.storyTop)
                        .transition(.opacity)
                }
            }

            VStack(spacing: 0) {
                Spacer(minLength: 0)
                VStack(spacing: 0) {
                    CountingNumber(value: Double(Credits.count(worker.earnedMicros)))
                        .font(.system(size: metrics.numberSize, weight: .regular, design: .monospaced).monospacedDigit())
                        .tracking(-metrics.numberSize * 0.04)
                        .foregroundStyle(paid ? Ink.warm : Ink.primary)
                        .minimumScaleFactor(0.5)
                        .lineLimit(1)
                        .animation(Motion.count, value: worker.earnedMicros)
                    Text("credits earned  ·  Creem wallet")
                        .font(scale.sans(15, .semibold))
                        .foregroundStyle(Ink.primary)
                        .padding(.top, 2)
                    Text(activity(worker))
                        .font(scale.sans(21, .semibold))
                        .foregroundStyle(activityColor(worker))
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .frame(maxWidth: .infinity)
                        .frame(height: 30)
                        .padding(.top, 20)
                        .contentTransition(.opacity)
                }
                .inked()
                .padding(.bottom, metrics.blockBottom)
            }
            .padding(.horizontal, metrics.margin)

            VStack {
                Spacer(minLength: 0)
                Button(model.handle) { showSettings = true }
                    .buttonStyle(QuietButtonStyle())
                    .font(scale.mono(13, .medium))
                    .foregroundStyle(Ink.primary)
                    .inked()
                    .padding(.bottom, 12)
                    .opacity(pictured ? 0 : 1)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .contentShape(Rectangle())
        .onLongPressGesture(minimumDuration: 0.6) { showSettings = true }
        .animation(Motion.drift, value: activity(worker))
        .animation(Motion.settle, value: task?.state)
        .onChange(of: worker.lastSettlement) { _, settlement in
            guard let settlement else { return }
            flash = settlement
            flashToken += 1
            let token = flashToken
            Task {
                try? await Task.sleep(for: .seconds(4))
                if token == flashToken { flash = nil }
            }
        }
    }

    private func activity(_ worker: LocalWorker) -> String {
        if let flash, model.lending {
            return flash.accepted ? Credits.gain(flash.paidMicros) : "not accepted · \(model.readable(flash.detail))"
        }
        return DeviceWords.doing(worker: worker, lending: model.lending, onlyWhenCharging: model.onlyWhenCharging, includePreparing: true)
    }

    private func activityColor(_ worker: LocalWorker) -> Color {
        if let flash, model.lending { return flash.accepted ? Ink.warm : Ink.alarm }
        return model.lending ? .white : Ink.secondary
    }
}

struct PhoneAsk: View {
    let model: AppModel
    let metrics: PhoneMetrics
    @FocusState private var focused: Bool
    @Environment(\.typeScale) private var scale

    var body: some View {
        let task = model.stageTask
        VStack(alignment: .leading, spacing: 0) {
            if let task {
                TaskStory(task: task, model: model, compact: true, scrim: model.pictures.scrim(metrics.picture), overField: metrics.picture != nil)
                    .id(task.id)
                    .padding(.top, metrics.storyTop)
                    .transition(.opacity)
            } else {
                Text("Ask the pool")
                    .font(scale.sans(19, .semibold))
                    .foregroundStyle(Ink.primary)
                    .inked()
                    .padding(.top, 16)
                if let snapshot = model.snapshot {
                    Text("\(Credits.amount(snapshot.wallet.balanceMicros))  ·  \(Cash.dollars(snapshot.wallet.balanceMicros, decimals: 2))  ·  Creem wallet")
                        .font(scale.mono(13))
                        .foregroundStyle(Ink.primary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .padding(.top, 8)
                        .inked()
                }
            }
            Spacer(minLength: 0)
            if task == nil || task?.state != .done || focused || !model.askDraft.isEmpty {
                AskLine(model: model, size: 21, focus: $focused)
                    .inked()
                    .padding(.bottom, metrics.blockBottom)
                    .transition(.opacity)
            }
        }
        .padding(.horizontal, metrics.margin)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .animation(Motion.settle, value: task?.id)
    }
}

struct PhoneSettings: View {
    let model: AppModel
    @Binding var shown: Bool
    @State private var server = ""
    @State private var owner = ""
    @Environment(\.typeScale) private var scale

    var body: some View {
        VStack(alignment: .leading, spacing: scale.pt(30)) {
            HStack(alignment: .firstTextBaseline) {
                Text("Settings")
                    .font(scale.sans(17, .semibold))
                    .foregroundStyle(Ink.primary)
                Spacer()
                Button("done") { commit(); shown = false }
                    .buttonStyle(QuietButtonStyle())
                    .font(scale.sans(15, .medium))
                    .foregroundStyle(Ink.primary)
            }
            field("Coordinator", text: $server, mono: true, keyboard: .URL)
            field("Your name on the board", text: $owner, mono: false, keyboard: .default)
            VStack(alignment: .leading, spacing: scale.pt(8)) {
                Text("Lend while I use this \(DeviceWords.selfNoun)")
                    .font(scale.sans(13))
                    .foregroundStyle(Ink.tertiary)
                Button(model.lendWhileActive ? "yes, keep working" : "no, only when idle") {
                    model.lendWhileActive.toggle()
                }
                .buttonStyle(QuietButtonStyle())
                .font(scale.sans(18))
                .foregroundStyle(Ink.primary)
            }
            VStack(alignment: .leading, spacing: scale.pt(8)) {
                Text("Lend on battery")
                    .font(scale.sans(13))
                    .foregroundStyle(Ink.tertiary)
                Button(model.onlyWhenCharging ? "no, only while charging" : "yes, until the battery is low") {
                    model.onlyWhenCharging.toggle()
                }
                .buttonStyle(QuietButtonStyle())
                .font(scale.sans(18))
                .foregroundStyle(Ink.primary)
            }
            Button(model.lending ? "Stop lending" : "Start lending") {
                model.toggleLending()
            }
            .buttonStyle(QuietButtonStyle())
            .font(scale.sans(18, .medium))
            .foregroundStyle(model.lending ? Ink.alarm.opacity(0.9) : Ink.verified)
            Spacer()
            if let device = model.thisDevice {
                Text("\(device.jobsAccepted) jobs accepted  ·  reputation \(String(format: "%.2f", device.reputation))")
                    .font(scale.mono(11))
                    .foregroundStyle(Ink.faint)
            }
        }
        .padding(.horizontal, 28)
        .padding(.top, 24)
        .padding(.bottom, 30)
        .onAppear {
            server = model.serverURLText
            owner = model.ownerName
        }
    }

    private func field(_ label: String, text: Binding<String>, mono: Bool, keyboard: UIKeyboardType) -> some View {
        VStack(alignment: .leading, spacing: scale.pt(8)) {
            Text(label)
                .font(scale.sans(13))
                .foregroundStyle(Ink.tertiary)
            TextField("", text: text)
                .textFieldStyle(.plain)
                .font(mono ? scale.mono(17) : scale.sans(18))
                .foregroundStyle(Ink.primary)
                .tint(Ink.primary)
                .keyboardType(keyboard)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .onSubmit(commit)
            Rectangle().fill(Ink.hairline).frame(height: 1)
        }
    }

    private func commit() {
        model.applyServerURL(server)
        let trimmed = owner.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed != model.ownerName { model.ownerName = trimmed }
    }
}
#endif
