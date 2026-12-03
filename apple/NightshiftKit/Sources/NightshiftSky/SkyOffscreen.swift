import CoreGraphics
import Foundation
import Metal

public struct SkyBenchmark: Sendable {
    public var minimumMilliseconds: Double
    public var medianMilliseconds: Double
    public var p90Milliseconds: Double
    public var auroraFraction: Float
    public var auroraSteps: Int
}

public enum SkyOffscreen {
    public static func renderImage(scene: SkyScene, width: Int, height: Int, scale: Float, time: Double, now: Date, auroraFraction: Float? = nil, auroraSteps: Int? = nil, style: SkyStyle = .standard, extendedRange: Bool = false) throws -> CGImage {
        guard let device = MTLCreateSystemDefaultDevice() else { throw SkyRendererError.noDevice }
        let renderer = try SkyDrawingFactory.make(device: device, style: style)
        if let classic = renderer as? SkyRenderer {
            classic.auroraFraction = auroraFraction ?? SkyRenderer.budgetAuroraFraction(width: width, height: height)
            classic.auroraSteps = auroraSteps ?? classic.auroraSteps
        }
        renderer.setScene(scene)
        renderer.settle()
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: extendedRange ? .bgra8Unorm_srgb : .bgra8Unorm, width: width, height: height, mipmapped: false)
        descriptor.usage = [.renderTarget, .shaderRead]
        descriptor.storageMode = .private
        guard let target = device.makeTexture(descriptor: descriptor) else { throw SkyRendererError.resource("target") }
        let bytesPerRow = width * 4
        guard let readback = device.makeBuffer(length: bytesPerRow * height, options: .storageModeShared),
              let commandBuffer = renderer.queue.makeCommandBuffer() else { throw SkyRendererError.resource("readback") }
        try renderer.encodeFrame(commandBuffer: commandBuffer, target: target, scale: scale, time: time, now: now, headroom: 1, linearOutput: extendedRange)
        if let blit = commandBuffer.makeBlitCommandEncoder() {
            blit.copy(from: target, sourceSlice: 0, sourceLevel: 0, sourceOrigin: MTLOrigin(x: 0, y: 0, z: 0), sourceSize: MTLSize(width: width, height: height, depth: 1), to: readback, destinationOffset: 0, destinationBytesPerRow: bytesPerRow, destinationBytesPerImage: bytesPerRow * height)
            blit.endEncoding()
        }
        commandBuffer.commit()
        commandBuffer.waitUntilCompleted()
        if let error = commandBuffer.error { throw SkyRendererError.resource("\(error)") }
        let data = Data(bytes: readback.contents(), count: bytesPerRow * height)
        guard let provider = CGDataProvider(data: data as CFData),
              let space = CGColorSpace(name: CGColorSpace.sRGB),
              let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: bytesPerRow, space: space, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue), provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent) else {
            throw SkyRendererError.resource("image")
        }
        return image
    }

    public static func renderLive(frames: Int, framesPerSecond: Double, width: Int, height: Int, scale: Float, time: Double, now: Date, style: SkyStyle = .standard, scene: (Int) -> SkyScene, frame: (Int, CGImage) throws -> Void) throws {
        guard let device = MTLCreateSystemDefaultDevice() else { throw SkyRendererError.noDevice }
        let renderer = try SkyDrawingFactory.make(device: device, style: style)
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .bgra8Unorm, width: width, height: height, mipmapped: false)
        descriptor.usage = [.renderTarget, .shaderRead]
        descriptor.storageMode = .private
        guard let target = device.makeTexture(descriptor: descriptor) else { throw SkyRendererError.resource("target") }
        let bytesPerRow = width * 4
        guard let readback = device.makeBuffer(length: bytesPerRow * height, options: .storageModeShared),
              let space = CGColorSpace(name: CGColorSpace.sRGB) else { throw SkyRendererError.resource("readback") }
        for index in 0..<frames {
            let offset = Double(index) / framesPerSecond
            renderer.setScene(scene(index))
            guard let commandBuffer = renderer.queue.makeCommandBuffer() else { throw SkyRendererError.resource("command buffer") }
            try renderer.encodeFrame(commandBuffer: commandBuffer, target: target, scale: scale, time: time + offset, now: now.addingTimeInterval(offset), headroom: 1, linearOutput: false)
            if let blit = commandBuffer.makeBlitCommandEncoder() {
                blit.copy(from: target, sourceSlice: 0, sourceLevel: 0, sourceOrigin: MTLOrigin(x: 0, y: 0, z: 0), sourceSize: MTLSize(width: width, height: height, depth: 1), to: readback, destinationOffset: 0, destinationBytesPerRow: bytesPerRow, destinationBytesPerImage: bytesPerRow * height)
                blit.endEncoding()
            }
            commandBuffer.commit()
            commandBuffer.waitUntilCompleted()
            if let error = commandBuffer.error { throw SkyRendererError.resource("\(error)") }
            let data = Data(bytes: readback.contents(), count: bytesPerRow * height)
            guard let provider = CGDataProvider(data: data as CFData),
                  let image = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: bytesPerRow, space: space, bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue), provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent) else {
                throw SkyRendererError.resource("image")
            }
            try frame(index, image)
        }
    }

    public static func benchmark(scene: SkyScene, width: Int, height: Int, scale: Float, frames: Int, time: Double, now: Date, auroraFraction: Float? = nil, auroraSteps: Int? = nil, adaptive: Bool = false, style: SkyStyle = .standard) throws -> SkyBenchmark {
        guard let device = MTLCreateSystemDefaultDevice() else { throw SkyRendererError.noDevice }
        let renderer = try SkyDrawingFactory.make(device: device, style: style)
        let classic = renderer as? SkyRenderer
        classic?.auroraFraction = auroraFraction ?? SkyRenderer.budgetAuroraFraction(width: width, height: height)
        classic?.auroraSteps = auroraSteps ?? classic?.auroraSteps ?? 32
        classic?.adaptive = adaptive
        renderer.setScene(scene)
        renderer.settle()
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: .rgba16Float, width: width, height: height, mipmapped: false)
        descriptor.usage = [.renderTarget]
        descriptor.storageMode = .private
        guard let target = device.makeTexture(descriptor: descriptor) else { throw SkyRendererError.resource("target") }
        var samples: [Double] = []
        for frame in 0..<(frames + 10) {
            guard let commandBuffer = renderer.queue.makeCommandBuffer() else { continue }
            let offset = Double(frame) / 60
            try renderer.encodeFrame(commandBuffer: commandBuffer, target: target, scale: scale, time: time + offset, now: now.addingTimeInterval(offset), headroom: 2, linearOutput: true)
            commandBuffer.commit()
            commandBuffer.waitUntilCompleted()
            let seconds = commandBuffer.gpuEndTime - commandBuffer.gpuStartTime
            if adaptive, seconds > 0 {
                renderer.noteGPUTime(seconds)
            }
            if frame >= 10 {
                samples.append(seconds * 1000)
            }
        }
        if adaptive {
            samples = Array(samples.suffix(max(samples.count / 3, 1)))
        }
        let sorted = samples.sorted()
        return SkyBenchmark(
            minimumMilliseconds: sorted[0],
            medianMilliseconds: sorted[sorted.count / 2],
            p90Milliseconds: sorted[min(sorted.count - 1, sorted.count * 9 / 10)],
            auroraFraction: classic?.auroraFraction ?? 1,
            auroraSteps: classic?.auroraSteps ?? 0
        )
    }
}
