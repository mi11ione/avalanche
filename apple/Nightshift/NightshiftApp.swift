import SwiftUI

@main
struct NightshiftApp: App {
    @State private var model: AppModel

    init() {
        #if os(iOS)
        let compactSelf = UIDevice.current.userInterfaceIdiom == .phone
        #else
        let compactSelf = false
        #endif
        let model = AppModel(fixture: FixtureWorld.load(compactSelf: compactSelf))
        model.pictures.immediateTakeover = compactSelf
        #if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("--fixture-join") { model.showJoin = true }
        if arguments.contains("--fixture-detail") { model.showDetail = true }
        if arguments.contains("--fixture-packs") { model.showPacks = true }
        if arguments.contains("--fixture-recall") { model.askDraft = AppModel.stagePrompt }
        #endif
        Stipple.warm()
        _model = State(initialValue: model)
        FrameLog.startIfRequested(model: model)
    }

    var body: some Scene {
        WindowGroup(Brand.name) {
            RootView(model: model)
                .preferredColorScheme(.dark)
                .onAppear { model.start() }
        }
        #if os(macOS)
        .windowStyle(.hiddenTitleBar)
        .defaultSize(width: 1440, height: 900)
        .windowBackgroundDragBehavior(.enabled)
        .commands {
            CommandGroup(replacing: .newItem) {}
            CommandMenu("Stage") {
                Button(model.showJoin ? "Hide Join Code" : "Show Join Code") { model.showJoin.toggle() }
                Button("Recall the Stage Question") { model.recallStagePrompt() }
                Button(model.showDetail ? "Hide Details" : "Show Details") { model.toggleDetail() }
                Button(model.showPacks ? "Hide Credit Packs" : "Add Credits") { model.showPacks.toggle() }
                Button(model.lending ? "Stop Lending This Mac" : "Lend This Mac") { model.toggleLending() }
                Divider()
                Button("Earlier Task") { model.stepTask(1) }
                Button("Later Task") { model.stepTask(-1) }
                Button("Clear Task") { model.dismissTask() }
            }
        }
        #endif
    }
}

struct RootView: View {
    let model: AppModel
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif

    var body: some View {
        #if os(iOS)
        if UIDevice.current.userInterfaceIdiom == .pad && sizeClass == .regular {
            StageView(model: model)
                .statusBarHidden()
                .persistentSystemOverlays(.hidden)
        } else {
            PhoneView(model: model)
        }
        #else
        StageView(model: model)
            .frame(minWidth: 900, minHeight: 600)
        #endif
    }
}
