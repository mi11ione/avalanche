import Metal
import MetalKit
import QuartzCore
import SwiftUI

final class SkyViewCoordinator: NSObject, MTKViewDelegate {
    var renderer: SkyDrawing?
    private var pendingScene: SkyScene?
    private let frameSlots = DispatchSemaphore(value: 2)
    private let renderQueue = DispatchQueue(label: "nightshift.sky.render", qos: .userInteractive)
    private let start = CACurrentMediaTime()
    private let timeOffset = 180.0

    func makeView(scene: SkyScene, style: SkyStyle) -> MTKView {
        let view = MTKView(frame: .zero, device: MTLCreateSystemDefaultDevice())
        view.colorPixelFormat = .rgba16Float
        view.framebufferOnly = true
        view.preferredFramesPerSecond = 60
        view.enableSetNeedsDisplay = false
        view.isPaused = false
        view.clearColor = style == .print ? MTLClearColor(red: 0.0015, green: 0.003, blue: 0.0176, alpha: 1) : MTLClearColor(red: 0, green: 0, blue: 0, alpha: 1)
        #if os(macOS)
        view.wantsLayer = true
        view.layer?.isOpaque = true
        view.layer?.backgroundColor = CGColor(gray: 0, alpha: 1)
        #else
        view.isOpaque = true
        view.backgroundColor = .black
        #endif
        if let layer = view.layer as? CAMetalLayer {
            layer.wantsExtendedDynamicRangeContent = true
            layer.colorspace = CGColorSpace(name: CGColorSpace.extendedLinearSRGB)
            layer.pixelFormat = .rgba16Float
        }
        if let device = view.device {
            do {
                let renderer = try SkyDrawingFactory.make(device: device, style: style)
                (renderer as? SkyRenderer)?.adaptive = true
                renderer.setScene(scene)
                self.renderer = renderer
            } catch {
                print("NightshiftSky: \(error)")
            }
        }
        view.delegate = self
        return view
    }

    func update(scene: SkyScene) {
        pendingScene = scene
    }

    func mtkView(_ view: MTKView, drawableSizeWillChange size: CGSize) {}

    private func headroom(for view: MTKView) -> Float {
        #if os(macOS)
        return Float(view.window?.screen?.maximumExtendedDynamicRangeColorComponentValue ?? 1)
        #else
        return Float(view.window?.windowScene?.screen.currentEDRHeadroom ?? 1)
        #endif
    }

    func draw(in view: MTKView) {
        guard let renderer, view.bounds.width > 0, view.drawableSize.width > 0, let layer = view.layer as? CAMetalLayer else { return }
        guard frameSlots.wait(timeout: .now()) == .success else { return }
        let scale = Float(view.drawableSize.width / view.bounds.width)
        let time = CACurrentMediaTime() - start + timeOffset
        let now = Date()
        let room = headroom(for: view)
        let scene = pendingScene
        pendingScene = nil
        let slots = frameSlots
        renderQueue.async {
            if let scene { renderer.setScene(scene) }
            guard let drawable = layer.nextDrawable(), let commandBuffer = renderer.queue.makeCommandBuffer() else {
                slots.signal()
                return
            }
            if let classic = renderer as? SkyRenderer, classic.auroraFractionNeedsDefault {
                classic.auroraFraction = SkyRenderer.budgetAuroraFraction(width: drawable.texture.width, height: drawable.texture.height)
                classic.auroraFractionNeedsDefault = false
            }
            do {
                try renderer.encodeFrame(commandBuffer: commandBuffer, target: drawable.texture, scale: scale, time: time, now: now, headroom: room, linearOutput: true)
            } catch {
                print("NightshiftSky: \(error)")
                slots.signal()
                return
            }
            commandBuffer.addCompletedHandler { [weak renderer] buffer in
                let seconds = buffer.gpuEndTime - buffer.gpuStartTime
                if seconds > 0 { renderer?.noteGPUTime(seconds) }
                slots.signal()
            }
            commandBuffer.present(drawable)
            commandBuffer.commit()
        }
    }
}

#if os(macOS)
struct SkyMetalView: NSViewRepresentable {
    let scene: SkyScene
    let style: SkyStyle

    func makeCoordinator() -> SkyViewCoordinator {
        SkyViewCoordinator()
    }

    func makeNSView(context: Context) -> MTKView {
        context.coordinator.makeView(scene: scene, style: style)
    }

    func updateNSView(_ view: MTKView, context: Context) {
        context.coordinator.update(scene: scene)
    }
}
#else
struct SkyMetalView: UIViewRepresentable {
    let scene: SkyScene
    let style: SkyStyle

    func makeCoordinator() -> SkyViewCoordinator {
        SkyViewCoordinator()
    }

    func makeUIView(context: Context) -> MTKView {
        context.coordinator.makeView(scene: scene, style: style)
    }

    func updateUIView(_ view: MTKView, context: Context) {
        context.coordinator.update(scene: scene)
    }
}
#endif
