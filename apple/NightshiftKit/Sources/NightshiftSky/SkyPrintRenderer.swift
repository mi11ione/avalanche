import CoreGraphics
import Foundation
import Metal
import QuartzCore
import simd

protocol SkyDrawing: AnyObject {
    var queue: MTLCommandQueue { get }
    func setScene(_ newScene: SkyScene)
    func settle()
    func noteGPUTime(_ seconds: Double)
    func encodeFrame(commandBuffer: MTLCommandBuffer, target: MTLTexture, scale: Float, time: Double, now: Date, headroom targetHeadroom: Float, linearOutput: Bool) throws
}

extension SkyRenderer: SkyDrawing {}

enum SkyDrawingFactory {
    static func make(device: MTLDevice, style: SkyStyle) throws -> SkyDrawing {
        switch style {
        case .print: return try SkyPrintRenderer(device: device)
        case .photographic: return try SkyRenderer(device: device)
        }
    }
}

struct PrintUniforms {
    var viewport: SIMD4<Float>
    var pole: SIMD4<Float>
    var ground: SIMD4<Float>
    var finish: SIMD4<Float>
    var drift: SIMD4<Float>
    var calm: (SIMD4<Float>, SIMD4<Float>, SIMD4<Float>, SIMD4<Float>, SIMD4<Float>, SIMD4<Float>, SIMD4<Float>, SIMD4<Float>)
    var calmLevel: (SIMD4<Float>, SIMD4<Float>)
}

struct RibbonVertex {
    var placement: SIMD4<Float>
    var params: SIMD4<Float>
}

struct LightInstance {
    var placement: SIMD4<Float>
    var color: SIMD4<Float>
    var extra: SIMD4<Float>
}

struct RibbonWave {
    var amplitude: Float
    var frequency: Float
    var speed: Float
    var phase: Float
}

struct RibbonFold {
    var period: Float
    var offset: Float
    var from: Float
    var to: Float
    var strength: Float
    var width: Float
}

struct RibbonSpec {
    var anchor: SIMD2<Float>
    var anchorRise: Float
    var anchorAt: Float
    var heading: Float
    var length: Float
    var bend: Float
    var curl: Float
    var curlStart: Float
    var waves: [RibbonWave]
    var folds: [RibbonFold]
    var rays: Float
    var gain: Float
    var threshold: Float
    var seed: Float
    var ripplePeriod: Float
}

enum PrintPalette {
    static func linear(_ hex: UInt32) -> SIMD3<Float> {
        func channel(_ value: UInt32) -> Float {
            let c = Float(value & 0xFF) / 255
            return c <= 0.04045 ? c / 12.92 : pow((c + 0.055) / 1.055, 2.4)
        }
        return SIMD3(channel(hex >> 16), channel(hex >> 8), channel(hex))
    }

    static let ink = linear(0x050A24)
    static let navy = linear(0x0B1B5E)
    static let cobalt = linear(0x1F3FB8)
    static let ice = linear(0x9FC4FF)
    static let snow = linear(0xF4F8FF)
    static let mint = linear(0x49E3B4)
    static let pale = linear(0xC9FFF0)
    static let warm = linear(0xFFE7A6)
    static let lamp = linear(0xFFD27A)
    static let ember = linear(0xD9552B)
    static let dusk = linear(0x5F86E0)
}

final class SkyPrintRenderer: SkyDrawing {
    static let ribbonSamples = 160
    static let inkFormat = MTLPixelFormat.rgba16Float

    let device: MTLDevice
    let queue: MTLCommandQueue
    private let library: MTLLibrary
    private let backPipeline: MTLRenderPipelineState
    private let ribbonPipeline: MTLRenderPipelineState
    private let lightPipeline: MTLRenderPipelineState
    private var resolvePipelines: [UInt: MTLRenderPipelineState] = [:]
    private let noiseTexture: MTLTexture
    private var inkTexture: MTLTexture?
    private var lightTexture: MTLTexture?

    private(set) var scene = SkyScene()
    private var visuals: [String: NodeVisual] = [:]
    private var energy: Float = 0
    private var thinking: Float = 0
    private var headroom: Float = 1
    private var lastTime: Double?
    private var layoutKey: (CGSize, [String])?
    private var layoutPositions: [String: CGPoint] = [:]
    private var rememberedPositions: [String: CGPoint] = [:]
    private var settled = false
    private struct CalmLayer {
        var rect: SIMD4<Float>
        var level: Float
        var wanted: Bool
    }

    private var calmLayers: [CalmLayer] = []
    private var calmHoldUntil: Double = 0
    private var calmSize: (Int, Int)?
    private var frameDelta: Float = 0
    private var frameSnap = false

    init(device: MTLDevice) throws {
        self.device = device
        guard let queue = device.makeCommandQueue() else { throw SkyRendererError.resource("command queue") }
        self.queue = queue
        let lib: MTLLibrary
        do {
            lib = try device.makeLibrary(source: SkyPrintShaderSource.text, options: nil)
        } catch {
            throw SkyRendererError.shader("\(error)")
        }
        library = lib
        func function(_ name: String) throws -> MTLFunction {
            guard let f = lib.makeFunction(name: name) else { throw SkyRendererError.shader("missing \(name)") }
            return f
        }
        let back = MTLRenderPipelineDescriptor()
        back.vertexFunction = try function("printFullVertex")
        back.fragmentFunction = try function("printBackFragment")
        back.colorAttachments[0].pixelFormat = Self.inkFormat
        backPipeline = try device.makeRenderPipelineState(descriptor: back)

        let ribbon = MTLRenderPipelineDescriptor()
        ribbon.vertexFunction = try function("printRibbonVertex")
        ribbon.fragmentFunction = try function("printRibbonFragment")
        if let attachment = ribbon.colorAttachments[0] {
            attachment.pixelFormat = Self.inkFormat
            attachment.isBlendingEnabled = true
            attachment.rgbBlendOperation = .add
            attachment.alphaBlendOperation = .add
            attachment.sourceRGBBlendFactor = .one
            attachment.destinationRGBBlendFactor = .one
            attachment.sourceAlphaBlendFactor = .zero
            attachment.destinationAlphaBlendFactor = .one
            attachment.writeMask = .green
        }
        ribbonPipeline = try device.makeRenderPipelineState(descriptor: ribbon)

        let light = MTLRenderPipelineDescriptor()
        light.vertexFunction = try function("printLightVertex")
        light.fragmentFunction = try function("printLightFragment")
        if let attachment = light.colorAttachments[0] {
            attachment.pixelFormat = Self.inkFormat
            attachment.isBlendingEnabled = true
            attachment.rgbBlendOperation = .max
            attachment.alphaBlendOperation = .max
            attachment.sourceRGBBlendFactor = .one
            attachment.destinationRGBBlendFactor = .one
            attachment.sourceAlphaBlendFactor = .one
            attachment.destinationAlphaBlendFactor = .one
        }
        lightPipeline = try device.makeRenderPipelineState(descriptor: light)

        let side = SkyBlueNoise.side
        let values = SkyBlueNoise.values()
        guard values.count == side * side else { throw SkyRendererError.resource("noise table") }
        let noiseDescriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .r16Unorm, width: side, height: side, mipmapped: false)
        noiseDescriptor.usage = [.shaderRead]
        guard let noise = device.makeTexture(descriptor: noiseDescriptor) else { throw SkyRendererError.resource("noise texture") }
        values.withUnsafeBytes { raw in
            if let base = raw.baseAddress {
                noise.replace(region: MTLRegionMake2D(0, 0, side, side), mipmapLevel: 0, withBytes: base, bytesPerRow: side * 2)
            }
        }
        noiseTexture = noise
    }

    func setScene(_ newScene: SkyScene) {
        scene = newScene
    }

    func settle() {
        settled = true
    }

    func noteGPUTime(_ seconds: Double) {}

    static func dotSize(width: Int, height: Int, scale: Float) -> Float {
        let area = Float(max(width * height, 1)) / Float(1920 * 1080)
        return max(1, max((2 * area.squareRoot()).rounded(), (scale * 1.6).rounded()))
    }

    static func horizonFraction(portrait: Bool) -> CGFloat {
        portrait ? 0.835 : 0.8
    }

    private func resolvePipeline(for format: MTLPixelFormat) throws -> MTLRenderPipelineState {
        if let existing = resolvePipelines[format.rawValue] { return existing }
        let descriptor = MTLRenderPipelineDescriptor()
        descriptor.vertexFunction = library.makeFunction(name: "printFullVertex")
        descriptor.fragmentFunction = library.makeFunction(name: "printResolveFragment")
        descriptor.colorAttachments[0].pixelFormat = format
        let state = try device.makeRenderPipelineState(descriptor: descriptor)
        resolvePipelines[format.rawValue] = state
        return state
    }

    private func ease(_ value: inout Float, to target: Float, dt: Float, tau: Float) {
        value += (target - value) * (1 - exp(-dt / max(tau, 1e-3)))
    }

    private func advance(time: Double) {
        let dt = Float(min(max(time - (lastTime ?? time), 0), 0.25))
        lastTime = time
        let snap = settled
        var present = Set<String>()
        for node in scene.nodes {
            present.insert(node.id)
            let targetOnline: Float = node.online ? 1 : 0
            let targetActivity = max(0, min(1, node.activity))
            if var v = visuals[node.id] {
                v.kind = node.kind
                v.isSelf = node.isSelf
                if snap {
                    v.presence = 1
                    v.online = targetOnline
                    v.activity = targetActivity
                } else {
                    ease(&v.presence, to: 1, dt: dt, tau: 0.3)
                    ease(&v.online, to: targetOnline, dt: dt, tau: 0.7)
                    ease(&v.activity, to: targetActivity, dt: dt, tau: 0.6)
                }
                visuals[node.id] = v
            } else {
                let seed = Float(SkyLayout.stableHash(node.id) % 10_000) / 10_000
                visuals[node.id] = NodeVisual(kind: node.kind, isSelf: node.isSelf, presence: snap ? 1 : 0, online: targetOnline, activity: targetActivity, seed: seed)
            }
        }
        for (id, var v) in visuals where !present.contains(id) {
            if snap {
                visuals[id] = nil
                continue
            }
            ease(&v.presence, to: 0, dt: dt, tau: 0.5)
            if v.presence < 0.02 {
                visuals[id] = nil
            } else {
                visuals[id] = v
            }
        }
        let targetEnergy = max(0, min(1, scene.energy))
        let targetThinking: Float = scene.thinking ? 1 : 0
        if snap {
            energy = targetEnergy
            thinking = targetThinking
        } else {
            ease(&energy, to: targetEnergy, dt: dt, tau: 2.2)
            ease(&thinking, to: targetThinking, dt: dt, tau: 1.0)
        }
        frameDelta = dt
        frameSnap = snap
    }

    private static func calmRect(_ zone: CGRect) -> SIMD4<Float>? {
        let values = [zone.minX, zone.minY, zone.maxX, zone.maxY].map { Float($0) }
        guard values.allSatisfy({ $0.isFinite }) else { return nil }
        let low = SIMD2<Float>(max(values[0], 0), max(values[1], 0))
        let high = SIMD2<Float>(min(values[2], 1), min(values[3], 1))
        let extent = high - low
        guard extent.x > 0.01, extent.y > 0.005, extent.x * extent.y < 0.9 * 0.9, !(extent.x > 0.9 && extent.y > 0.9) else { return nil }
        return SIMD4(low.x, low.y, high.x, high.y)
    }

    private func updateCalm(time: Double, width: Int, height: Int) {
        if calmSize?.0 != width || calmSize?.1 != height {
            calmSize = (width, height)
            calmHoldUntil = frameSnap ? time : time + 0.5
        }
        let held = !frameSnap && time < calmHoldUntil
        let wanted = held ? [] : scene.calmZones.compactMap(Self.calmRect)
        var matched = Set<Int>()
        for rect in wanted {
            let close = calmLayers.indices.first { index in
                !matched.contains(index) && calmLayers[index].wanted && simd_reduce_max(simd_abs(calmLayers[index].rect - rect)) < 0.02
            }
            if let close {
                matched.insert(close)
            } else {
                calmLayers.append(CalmLayer(rect: rect, level: frameSnap ? 1 : 0, wanted: true))
                matched.insert(calmLayers.count - 1)
            }
        }
        for index in calmLayers.indices {
            let keep = matched.contains(index)
            calmLayers[index].wanted = keep
            let target: Float = keep ? 1 : 0
            if frameSnap {
                calmLayers[index].level = target
            } else {
                ease(&calmLayers[index].level, to: target, dt: frameDelta, tau: 0.4)
            }
        }
        calmLayers.removeAll { !$0.wanted && $0.level < 0.01 }
        if calmLayers.count > 8 {
            calmLayers.sort { ($0.wanted ? 1 : 0, $0.level) > ($1.wanted ? 1 : 0, $1.level) }
            calmLayers.removeLast(calmLayers.count - 8)
        }
    }

    private func positionsInPoints(size: CGSize) -> [String: CGPoint] {
        let ids = scene.nodes.map(\.id).sorted()
        if let key = layoutKey, key.0 == size, key.1 == ids {
            return layoutPositions
        }
        layoutPositions = SkyLayout.positions(for: scene.nodes, in: size)
        layoutKey = (size, ids)
        for (id, point) in layoutPositions {
            rememberedPositions[id] = point
        }
        return layoutPositions
    }

    private func ensureTargets(width: Int, height: Int) throws {
        if inkTexture?.width != width || inkTexture?.height != height {
            let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: Self.inkFormat, width: width, height: height, mipmapped: false)
            descriptor.usage = [.renderTarget, .shaderRead]
            descriptor.storageMode = .private
            guard let ink = device.makeTexture(descriptor: descriptor), let light = device.makeTexture(descriptor: descriptor) else {
                throw SkyRendererError.resource("print targets")
            }
            inkTexture = ink
            lightTexture = light
        }
    }

    func encodeFrame(commandBuffer: MTLCommandBuffer, target: MTLTexture, scale: Float, time: Double, now: Date, headroom targetHeadroom: Float, linearOutput: Bool) throws {
        advance(time: time)
        let width = target.width
        let height = target.height
        updateCalm(time: time, width: width, height: height)
        let w = Float(width)
        let h = Float(height)
        let dot = Self.dotSize(width: width, height: height, scale: scale)
        let cellsWide = Int((w / dot).rounded(.up))
        let cellsHigh = Int((h / dot).rounded(.up))
        try ensureTargets(width: cellsWide, height: cellsHigh)
        guard let ink = inkTexture, let light = lightTexture else { return }
        let pointSize = CGSize(width: CGFloat(w / scale), height: CGFloat(h / scale))
        let portrait = h > w
        let horizonPx = h * Float(Self.horizonFraction(portrait: portrait))
        let originPoints = SkyLayout.origin(in: pointSize)
        let pole = snap(SIMD2<Float>(Float(originPoints.x) * scale, Float(originPoints.y) * scale), dot: dot)
        if settled { headroom = targetHeadroom } else { headroom += (targetHeadroom - headroom) * 0.08 }
        settled = false
        let t = Float(time.truncatingRemainder(dividingBy: 10_000))
        let rotation = Float((time * 0.004).truncatingRemainder(dividingBy: Double.pi * 2))
        let reference = (w * h).squareRoot() * 0.75
        let shimmer = Float((time * 0.3).truncatingRemainder(dividingBy: 1))
        var uniforms = PrintUniforms(
            viewport: SIMD4(w, h, dot, t),
            pole: SIMD4(pole.x, pole.y, rotation, thinking),
            ground: SIMD4(horizonPx, w * 0.5, energy, scale),
            finish: SIMD4(min(max(headroom, 1), 4), linearOutput ? 1 : 0, shimmer - shimmer.rounded(.down), Float(calmLayers.count)),
            drift: SIMD4(t * 0.045, reference, 0, 0),
            calm: (.zero, .zero, .zero, .zero, .zero, .zero, .zero, .zero),
            calmLevel: (.zero, .zero)
        )
        withUnsafeMutableBytes(of: &uniforms.calm) { raw in
            let slots = raw.bindMemory(to: SIMD4<Float>.self)
            for (index, layer) in calmLayers.enumerated() { slots[index] = layer.rect }
        }
        withUnsafeMutableBytes(of: &uniforms.calmLevel) { raw in
            let slots = raw.bindMemory(to: Float.self)
            for (index, layer) in calmLayers.enumerated() { slots[index] = layer.level * layer.level * (3 - 2 * layer.level) }
        }
        let uniformLength = MemoryLayout<PrintUniforms>.stride

        let ribbons = buildRibbons(width: w, height: h, horizon: horizonPx, reference: reference, dot: dot, pole: pole, time: t)
        let lights = buildLights(pointSize: pointSize, scale: scale, dot: dot, pole: pole, time: time, now: now)

        let inkPass = MTLRenderPassDescriptor()
        inkPass.colorAttachments[0].texture = ink
        inkPass.colorAttachments[0].loadAction = .dontCare
        inkPass.colorAttachments[0].storeAction = .store
        if let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: inkPass) {
            encoder.setRenderPipelineState(backPipeline)
            encoder.setFragmentBytes(&uniforms, length: uniformLength, index: 0)
            encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            if !ribbons.vertices.isEmpty, let buffer = device.makeBuffer(bytes: ribbons.vertices, length: MemoryLayout<RibbonVertex>.stride * ribbons.vertices.count, options: .storageModeShared) {
                encoder.setRenderPipelineState(ribbonPipeline)
                encoder.setVertexBytes(&uniforms, length: uniformLength, index: 0)
                encoder.setVertexBuffer(buffer, offset: 0, index: 1)
                encoder.setFragmentBytes(&uniforms, length: uniformLength, index: 0)
                for range in ribbons.ranges {
                    encoder.drawPrimitives(type: .triangleStrip, vertexStart: range.lowerBound, vertexCount: range.count)
                }
            }
            encoder.endEncoding()
        }

        let lightPass = MTLRenderPassDescriptor()
        lightPass.colorAttachments[0].texture = light
        lightPass.colorAttachments[0].loadAction = .clear
        lightPass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
        lightPass.colorAttachments[0].storeAction = .store
        if let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: lightPass) {
            if !lights.isEmpty, let buffer = device.makeBuffer(bytes: lights, length: MemoryLayout<LightInstance>.stride * lights.count, options: .storageModeShared) {
                encoder.setRenderPipelineState(lightPipeline)
                encoder.setVertexBytes(&uniforms, length: uniformLength, index: 0)
                encoder.setVertexBuffer(buffer, offset: 0, index: 1)
                encoder.setFragmentBytes(&uniforms, length: uniformLength, index: 0)
                encoder.setFragmentBuffer(buffer, offset: 0, index: 1)
                encoder.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4, instanceCount: lights.count)
            }
            encoder.endEncoding()
        }

        let resolvePass = MTLRenderPassDescriptor()
        resolvePass.colorAttachments[0].texture = target
        resolvePass.colorAttachments[0].loadAction = .dontCare
        resolvePass.colorAttachments[0].storeAction = .store
        let resolve = try resolvePipeline(for: target.pixelFormat)
        if let encoder = commandBuffer.makeRenderCommandEncoder(descriptor: resolvePass) {
            encoder.setRenderPipelineState(resolve)
            encoder.setFragmentBytes(&uniforms, length: uniformLength, index: 0)
            encoder.setFragmentTexture(ink, index: 0)
            encoder.setFragmentTexture(light, index: 1)
            encoder.setFragmentTexture(noiseTexture, index: 2)
            encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
            encoder.endEncoding()
        }
    }

    private func snap(_ p: SIMD2<Float>, dot: Float) -> SIMD2<Float> {
        SIMD2((p.x / dot).rounded(.down) * dot + dot * 0.5, (p.y / dot).rounded(.down) * dot + dot * 0.5)
    }

    private static func smooth(_ a: Float, _ b: Float, _ x: Float) -> Float {
        let k = max(0, min(1, (x - a) / (b - a)))
        return k * k * (3 - 2 * k)
    }

    private static func ribbonSpecs(portrait: Bool) -> [RibbonSpec] {
        if portrait {
            return [
                RibbonSpec(anchor: SIMD2(0.52, 0.235), anchorRise: 0.012, anchorAt: 0.4, heading: 3.3, length: 1.12, bend: -2.75, curl: -2.8, curlStart: 0.78,
                           waves: [RibbonWave(amplitude: 0.1, frequency: 1.1, speed: 0.24, phase: 0.4), RibbonWave(amplitude: 0.05, frequency: 2.4, speed: -0.37, phase: 2.0), RibbonWave(amplitude: 0.022, frequency: 4.7, speed: 0.62, phase: 1.0)],
                           folds: [RibbonFold(period: 47, offset: 0.31, from: 0.1, to: 0.5, strength: 0.8, width: 0.06)],
                           rays: 0.4, gain: 1.0, threshold: -1, seed: 0.13, ripplePeriod: 11),
                RibbonSpec(anchor: SIMD2(0.9, 0.12), anchorRise: 0.0, anchorAt: 0.5, heading: 2.4, length: 0.5, bend: -1.5, curl: 0, curlStart: 0.8,
                           waves: [RibbonWave(amplitude: 0.08, frequency: 1.3, speed: 0.28, phase: 1.1), RibbonWave(amplitude: 0.035, frequency: 3.1, speed: -0.43, phase: 0.2)],
                           folds: [],
                           rays: 0.2, gain: 0.5, threshold: 0.45, seed: 0.47, ripplePeriod: 13),
            ]
        }
        return [
            RibbonSpec(anchor: SIMD2(0.46, 0.665), anchorRise: 0.075, anchorAt: 0.45, heading: -0.04, length: 1.42, bend: -0.62, curl: -1.6, curlStart: 0.72,
                       waves: [RibbonWave(amplitude: 0.2, frequency: 1.15, speed: 0.24, phase: 0.4), RibbonWave(amplitude: 0.09, frequency: 2.4, speed: -0.37, phase: 2.0), RibbonWave(amplitude: 0.04, frequency: 4.7, speed: 0.62, phase: 1.0)],
                       folds: [RibbonFold(period: 47, offset: 0.31, from: 0.95, to: 0.38, strength: -2.1, width: 0.05)],
                       rays: 0.34, gain: 1.0, threshold: -1, seed: 0.13, ripplePeriod: 11),
            RibbonSpec(anchor: SIMD2(0.7, 0.25), anchorRise: 0.02, anchorAt: 0.36, heading: 2.62, length: 1.02, bend: -0.5, curl: -3.5, curlStart: 0.52,
                       waves: [RibbonWave(amplitude: 0.17, frequency: 1.3, speed: 0.28, phase: 1.1), RibbonWave(amplitude: 0.07, frequency: 3.1, speed: -0.43, phase: 0.2), RibbonWave(amplitude: 0.035, frequency: 5.3, speed: 0.7, phase: 2.2)],
                       folds: [RibbonFold(period: 59, offset: 0.62, from: 0.04, to: 0.42, strength: 1.9, width: 0.055)],
                       rays: 0.4, gain: 1.0, threshold: 0.2, seed: 0.47, ripplePeriod: 13),
            RibbonSpec(anchor: SIMD2(0.15, 0.4), anchorRise: 0.02, anchorAt: 0.5, heading: -0.42, length: 0.66, bend: -1.0, curl: -1.4, curlStart: 0.7,
                       waves: [RibbonWave(amplitude: 0.17, frequency: 1.5, speed: -0.26, phase: 2.6), RibbonWave(amplitude: 0.05, frequency: 3.7, speed: 0.5, phase: 0.9)],
                       folds: [],
                       rays: 0.24, gain: 0.55, threshold: 0.48, seed: 0.71, ripplePeriod: 17),
        ]
    }

    private func buildRibbons(width w: Float, height h: Float, horizon: Float, reference: Float, dot: Float, pole: SIMD2<Float>, time t: Float) -> (vertices: [RibbonVertex], ranges: [Range<Int>]) {
        let specs = Self.ribbonSpecs(portrait: h > w)
        let samples = Self.ribbonSamples
        var vertices: [RibbonVertex] = []
        var ranges: [Range<Int>] = []
        vertices.reserveCapacity(specs.count * (samples + 1) * 4)
        let zenith = SIMD2<Float>(w * 0.5, -h * 1.1)
        let portrait = h > w
        let focal = SIMD2<Float>(w * 0.5, h * 0.5)
        for (index, spec) in specs.enumerated() {
            let lead = spec.threshold < 0
            let weight: Float = lead ? 1 : Self.smooth(spec.threshold, spec.threshold + 0.25, energy)
            if weight < 0.01 { continue }
            let quiet: Float = lead ? 0.35 + 0.65 * Self.smooth(0, 0.8, energy) : weight
            let surge = Self.smooth(0.3, 0.8, Self.smoothNoise(t / 6.5 + spec.seed * 13, seed: spec.seed + 0.7)) * (0.45 + 0.55 * energy)
            let gain = spec.gain * (lead ? 0.6 + 0.4 * Self.smooth(0, 0.7, energy) : weight) * (1 + 0.35 * surge)
            let rays = spec.rays * reference * (lead ? 0.42 + 0.58 * Self.smooth(0, 0.9, energy) : 0.5 + 0.5 * weight) * (1 + 0.28 * surge)
            let wander = SIMD2<Float>(0.02 * Self.smoothNoise(t / 17, seed: spec.seed + 0.2), 0.016 * Self.smoothNoise(t / 11, seed: spec.seed + 0.3) - 0.024 * surge)
            let anchor = SIMD2<Float>((spec.anchor.x + wander.x) * w, (spec.anchor.y - spec.anchorRise * energy + wander.y) * h)
            let sway = 0.1 * Self.smoothNoise(t / 13, seed: spec.seed + 0.1) + 0.05 * sin(t * 0.11 + spec.seed * 9)
            let curl = spec.curl * (0.8 + 0.2 * Self.smoothNoise(t / 9, seed: spec.seed + 0.5)) * (0.6 + 0.4 * quiet)
            var folds: [(center: Float, strength: Float, width: Float)] = []
            for (slot, fold) in spec.folds.enumerated() {
                let phase = t / fold.period + fold.offset
                let cycle = phase.rounded(.down)
                let p = phase - cycle
                let roll = Self.hash01(UInt64(cycle) &* 7919 &+ UInt64(spec.seed * 1000) &+ UInt64(slot))
                let swell = sin(.pi * p)
                let strength = fold.strength * (0.6 + 0.4 * roll) * swell * swell * (0.45 + 0.55 * quiet)
                let center = fold.from + (fold.to - fold.from) * p * p * (3 - 2 * p)
                folds.append((center, strength, fold.width * (1.35 - 0.35 * swell)))
            }
            var waveGains: [Float] = []
            for (slot, _) in spec.waves.enumerated() {
                waveGains.append(0.68 + 0.32 * Self.smoothNoise(t / 9 + Float(slot) * 3.7, seed: spec.seed + 0.4))
            }
            let rippleLocal = (t + spec.seed * 40).truncatingRemainder(dividingBy: spec.ripplePeriod)
            let rippleCenter = rippleLocal / 3.2
            var points: [SIMD2<Float>] = []
            points.reserveCapacity(samples + 1)
            var p = SIMD2<Float>(0, 0)
            let step = spec.length / Float(samples)
            var anchorPoint = SIMD2<Float>(0, 0)
            var boosts: [Float] = []
            for i in 0...samples {
                let u = Float(i) / Float(samples)
                var theta = spec.heading + sway + spec.bend * (u - spec.anchorAt)
                let c = max(0, (u - spec.curlStart) / (1 - spec.curlStart))
                theta += curl * c * c
                for (slot, wave) in spec.waves.enumerated() {
                    theta += wave.amplitude * waveGains[slot] * sin(2 * .pi * wave.frequency * u + wave.phase - wave.speed * t)
                }
                var folded: Float = 0
                for fold in folds {
                    let bump = exp(-pow((u - fold.center) / fold.width, 2))
                    theta += fold.strength * bump
                    folded = max(folded, bump * min(abs(fold.strength), 1))
                }
                let bump = exp(-pow((u - rippleCenter) / 0.1, 2))
                theta += 0.12 * bump * sin((u - rippleCenter) * 24)
                boosts.append(0.4 * bump + 0.2 * folded)
                points.append(p)
                if abs(u - spec.anchorAt) <= 0.5 / Float(samples) { anchorPoint = p }
                p += SIMD2(cos(theta) * w, sin(theta) * h) * step
            }
            let start = vertices.count
            var spine: [RibbonVertex] = []
            var arc: Float = 0
            let reach = 0.4 + 0.6 * quiet
            for i in 0...samples {
                let u = Float(i) / Float(samples)
                let position = points[i] - anchorPoint + anchor
                let next = points[min(i + 1, samples)] - points[max(i - 1, 0)]
                let tangent = next / max(simd_length(next), 0.001)
                let toZenith = portrait ? position - focal : zenith - position
                let direction = toZenith / max(simd_length(toZenith), 0.001)
                if i > 0 { arc += simd_length(points[i] - points[i - 1]) / reference }
                let cross = abs(tangent.x * direction.y - tangent.y * direction.x)
                let edgeOn = min(1 / max(cross, 0.3), 2.4)
                let span = abs(u - spec.anchorAt) / max(spec.anchorAt, 1 - spec.anchorAt)
                let window = 1 - Self.smooth(reach * 0.72, reach, span)
                let ends = Self.smooth(0, 0.1, u) * (1 - Self.smooth(0.94, 1, u))
                let fromPole = simd_length(position - pole) / reference
                let breath = pow(0.5 + 0.5 * sin(fromPole * 9 - t * 2.1), 3)
                let patch = 0.78 + 0.34 * Self.smoothNoise(u * 4.5 - t * 0.3 + Float(index) * 5, seed: spec.seed + 0.6)
                var intensity = gain * window * ends * patch
                intensity *= 1 + 0.4 * thinking * breath + boosts[i]
                let facing = Self.smooth(0.03, 0.8, cross)
                let lift = 0.75 + 0.25 * Self.smoothNoise(u * 2.2 + t * 0.07, seed: spec.seed + 0.8)
                let length = rays * lift * (0.22 + 0.78 * Self.smooth(0.0, 0.62, cross))
                let params = SIMD4<Float>(intensity * facing, 0, spec.seed, 0)
                let high = position + direction * length
                vertices.append(RibbonVertex(placement: SIMD4(position.x, position.y, arc, 0), params: params))
                vertices.append(RibbonVertex(placement: SIMD4(high.x, high.y, arc, 1), params: params))
                let normal = SIMD2<Float>(-tangent.y, tangent.x)
                let stroke = 0.5 + 0.5 * Self.smoothNoise(u * 3.1 - t * 0.12, seed: spec.seed + 0.9)
                let half = max(dot * 1.6, reference * 0.022 * (0.55 + 0.45 * quiet) * (0.35 + 0.65 * window * ends) * (0.7 + 0.3 * stroke) * (1 + 0.3 * surge))
                let core = SIMD4<Float>(min(intensity * (0.8 + 0.1 * edgeOn), 1.55) * (spec.gain < 0.6 ? 0.5 : 1), 1, spec.seed, 0)
                spine.append(RibbonVertex(placement: SIMD4(position.x - normal.x * half, position.y - normal.y * half, arc, -1), params: core))
                spine.append(RibbonVertex(placement: SIMD4(position.x + normal.x * half, position.y + normal.y * half, arc, 1), params: core))
            }
            ranges.append(start..<vertices.count)
            let spineStart = vertices.count
            vertices.append(contentsOf: spine)
            ranges.append(spineStart..<vertices.count)
        }
        return (vertices, ranges)
    }

    private static func hash01(_ value: UInt64) -> Float {
        var state = value
        return Float(SkyLayout.splitMix(&state) % 1_000_000) / 1_000_000
    }

    private static func smoothNoise(_ x: Float, seed: Float) -> Float {
        let i = floor(x)
        let f = x - i
        let u = f * f * (3 - 2 * f)
        let a = hash01(UInt64(bitPattern: Int64(i)) &* 0x9E37_79B9 &+ UInt64(seed * 100_000))
        let b = hash01(UInt64(bitPattern: Int64(i + 1)) &* 0x9E37_79B9 &+ UInt64(seed * 100_000))
        return (a + (b - a) * u) * 2 - 1
    }

    private struct NodeEffect {
        var flare: Float = 0
        var warm: Float = 0
        var reject: Float = 0
        var ignite: Float = 1
        var shrink: Float = 1
        var nudge: Float = 0
    }

    private func control(pole: SIMD2<Float>, star: SIMD2<Float>, seed: Float) -> SIMD2<Float> {
        let mid = (pole + star) * 0.5
        let d = star - pole
        let length = simd_length(d)
        guard length > 1 else { return mid }
        let normal = SIMD2<Float>(-d.y, d.x) / length
        let side: Float = abs(d.x) > 6 ? (d.x < 0 ? 1 : -1) : (seed > 0.5 ? 1 : -1)
        return mid + normal * side * length * 0.09
    }

    private func buildLights(pointSize: CGSize, scale: Float, dot: Float, pole: SIMD2<Float>, time: Double, now: Date) -> [LightInstance] {
        let layout = positionsInPoints(size: pointSize)
        func pixel(_ id: String) -> SIMD2<Float>? {
            guard let point = layout[id] ?? rememberedPositions[id] else { return nil }
            return snap(SIMD2(Float(point.x) * scale, Float(point.y) * scale), dot: dot)
        }
        var lights: [LightInstance] = []
        let t = Float(time.truncatingRemainder(dividingBy: 10_000))
        let unit = max(scale, dot * 0.5)
        let portrait = pointSize.height > pointSize.width
        let bright = min(max(headroom, 1), 2.2)
        var effects: [String: NodeEffect] = [:]
        var poleBoost: Float = 0
        var trails: [(pulse: SkyPulse, age: Float, star: SIMD2<Float>)] = []

        for pulse in scene.pulses {
            let age = Float(now.timeIntervalSince(pulse.at))
            guard age >= 0, age < 2.6 else { continue }
            var effect = effects[pulse.nodeId] ?? NodeEffect()
            switch pulse.kind {
            case .assigned:
                if age > 0.85 { effect.nudge = max(effect.nudge, exp(-(age - 0.85) / 0.18)) }
                if age < 1.25, let p = pixel(pulse.nodeId) { trails.append((pulse, age, p)) }
            case .accepted:
                effect.flare = max(effect.flare, min(1, age / 0.05) * exp(-age / 0.32))
                if age < 1.25, let p = pixel(pulse.nodeId) { trails.append((pulse, age, p)) }
                if age > 0.8 { poleBoost = max(poleBoost, exp(-(age - 0.8) / 0.22)) }
            case .rejected:
                if age < 0.5 {
                    let on = age < 0.09 || (age > 0.16 && age < 0.25) || (age > 0.33 && age < 0.44)
                    effect.reject = max(effect.reject, on ? 1 : 0.5)
                }
            case .paid:
                if age < 0.2 { effect.warm = max(effect.warm, age < 0.14 ? 1 : 0.5) }
            case .joined:
                if age < 1.4 {
                    effect.ignite = age < 0.16 ? 1.5 * age / 0.16 : 1 + 0.5 * exp(-(age - 0.16) / 0.22)
                    if age < 0.9, let p = pixel(pulse.nodeId) {
                        let seed = Self.hash01(SkyLayout.stableHash(pulse.id))
                        let reach = (10 + 58 * (1 - exp(-age / 0.3))) * unit
                        for k in 0..<12 {
                            let roll = Self.hash01(UInt64(k) &+ SkyLayout.stableHash(pulse.id))
                            guard age < 0.4 + 0.5 * roll else { continue }
                            let angle = (Float(k) + seed) / 12 * 2 * .pi
                            let q = snap(p + SIMD2(cos(angle), sin(angle)) * reach * (0.7 + 0.6 * roll), dot: dot)
                            let small = age > 0.22 + 0.3 * roll
                            lights.append(LightInstance(placement: SIMD4(q.x, q.y, small ? dot * 0.5 : dot, small ? 3 : 0), color: SIMD4(PrintPalette.snow.x, PrintPalette.snow.y, PrintPalette.snow.z, 1), extra: .zero))
                        }
                    }
                }
            case .left:
                if age < 1.2 { effect.shrink = min(effect.shrink, max(0, 1 - age / 0.6)) }
            }
            effects[pulse.nodeId] = effect
        }

        let crowd = max(1, Float(trails.count) / 10)
        for trail in trails {
            let outbound = trail.pulse.kind == .assigned
            let seed = Self.hash01(SkyLayout.stableHash(trail.pulse.id))
            let c = control(pole: pole, star: trail.star, seed: seed)
            let a = outbound ? pole : trail.star
            let b = outbound ? trail.star : pole
            let length = max(simd_length(b - a), 1)
            let travel: Float = outbound ? 0.85 : 0.8
            let tailLength = (outbound ? 0.3 : 0.42) / crowd.squareRoot()
            let spacing = (outbound ? 7 : 9) * unit
            let count = max(4, Int(length / spacing))
            let raw = trail.age / travel
            func eased(_ x: Float) -> Float {
                let k = max(0, min(1, x))
                return outbound ? 1 - (1 - k) * (1 - k) : k * k
            }
            let head = eased(raw)
            let tail = eased(raw - tailLength)
            let poleGap = 30 * unit / length
            let starGap = 14 * unit / length
            let color = outbound ? PrintPalette.ice : PrintPalette.snow * bright
            for j in 0..<count {
                let s = (Float(j) + 0.5) / Float(count)
                guard s <= head, s >= tail else { continue }
                let fromPole = outbound ? s : 1 - s
                guard fromPole > poleGap, fromPole < 1 - starGap else { continue }
                let one = 1 - s
                let position = snap(one * one * a + 2 * one * s * c + s * s * b, dot: dot)
                let behind = (head - s) / max(head - tail, 0.001)
                let leading = (Float(j) + 1.5) / Float(count) > head
                let strong = !outbound && behind < 0.5
                let radius = leading ? (outbound ? dot : dot * 2) : (strong ? dot : dot * 0.5)
                let coverage = outbound ? 1 - 0.6 * behind : 1 - 0.4 * behind
                lights.append(LightInstance(placement: SIMD4(position.x, position.y, radius, leading || strong ? 0 : 3), color: SIMD4(color.x, color.y, color.z, coverage), extra: .zero))
            }
        }

        for (id, v) in visuals.sorted(by: { $0.key < $1.key }) {
            guard let p = pixel(id) else { continue }
            let effect = effects[id] ?? NodeEffect()
            let presence = v.presence * effect.shrink
            if v.kind == .cloud {
                let radius = 19 * unit * presence * (0.6 + 0.4 * v.online)
                guard radius > dot else { continue }
                var color = v.online > 0.5 ? PrintPalette.snow : PrintPalette.dusk
                if effect.warm > 0 { color = PrintPalette.warm * bright }
                if effect.reject > 0 { color = PrintPalette.ember * effect.reject }
                let ring = max(dot * 1.0, radius * 0.12) / radius
                lights.append(LightInstance(placement: SIMD4(p.x, p.y, radius * (1 + 0.12 * effect.flare), 2), color: SIMD4(color.x, color.y, color.z, 1), extra: SIMD4(ring, 0.46, 0, 0)))
                continue
            }
            var base: Float
            switch v.kind {
            case .mac: base = 17
            case .ipad: base = 14.5
            case .iphone: base = 12.5
            case .web: base = 10.5
            case .cloud: base = 15
            }
            if v.isSelf { base *= portrait ? 2.1 : 1.3 }
            let twinkleAmount = 0.05 + 0.13 * v.activity
            let twinkle = 1 + twinkleAmount * (0.65 * Self.smoothNoise(t * 2.3 + v.seed * 97, seed: v.seed) + 0.35 * Self.smoothNoise(t * 5.1 + v.seed * 31, seed: v.seed + 0.5))
            var radius = base * unit * (0.66 + 0.5 * v.activity) * twinkle
            let largest = 34 * unit * (v.isSelf ? (portrait ? 1.35 : 1.15) : 1)
            radius += (largest - radius) * effect.flare
            radius *= 1 + 0.14 * effect.nudge
            radius *= effect.ignite * presence * v.online
            if effect.warm > 0 { radius *= 1.12 }
            if v.online < 0.6 {
                let dim = PrintPalette.dusk
                let size = dot * (presence > 0.5 ? 1.0 : 0.5)
                lights.append(LightInstance(placement: SIMD4(p.x, p.y, size, 3), color: SIMD4(dim.x, dim.y, dim.z, presence * (1 - v.online)), extra: .zero))
            }
            guard radius > dot * 1.2 else { continue }
            var color = v.isSelf ? PrintPalette.warm : PrintPalette.snow
            if effect.flare > 0.25 { color = (v.isSelf ? PrintPalette.warm : PrintPalette.snow) * bright }
            if effect.warm > 0 { color = PrintPalette.warm * (effect.warm > 0.75 ? bright : 1) }
            if effect.reject > 0 {
                color = PrintPalette.ember * (effect.reject > 0.75 ? 1.0 : 0.45)
                radius *= effect.reject > 0.75 ? 0.9 : 0.7
            }
            let core = dot * 1.6 / radius
            let diagonal: Float = v.isSelf ? 0.5 : 0
            lights.append(LightInstance(placement: SIMD4(p.x, p.y, radius, 1), color: SIMD4(color.x, color.y, color.z, 1), extra: SIMD4(0.5, core, diagonal, 0)))
        }

        let breath = thinking * 0.1 * (0.5 + 0.5 * sin(t * 2 * .pi / 3.4))
        let poleRadius = 27 * unit * (1 + breath + 0.2 * poleBoost)
        let poleColor = PrintPalette.snow * (poleBoost > 0.3 ? bright : min(bright, 1.4))
        lights.append(LightInstance(placement: SIMD4(pole.x, pole.y, poleRadius, 1), color: SIMD4(poleColor.x, poleColor.y, poleColor.z, 1), extra: SIMD4(0.5, dot * 2.2 / poleRadius, 0.55, 0)))
        return lights
    }
}
