import CryptoKit
import Foundation
import Metal
import NightshiftCore

public final class MetalKernelRunner: @unchecked Sendable {
    public static let paramSlots = 16
    public static let workgroupSize = 64
    public static let maxWorkgroupsPerDispatch = 65535
    public static let maxChunkBytes = 32 * 1024 * 1024
    public static let maxConcatBytes = 64 * 1024 * 1024
    public static let maxWords = 4096
    public static let firstChunk = 4096
    public static let headlessChunkSeconds = 0.03
    public static let interactiveChunkSeconds = 0.008
    nonisolated(unsafe) public static var defaultChunkSeconds: Double = {
        if let ms = ProcessInfo.processInfo.environment["NIGHTSHIFT_GPU_CHUNK_MS"].flatMap(Double.init), ms > 0 { return ms / 1000 }
        return Bundle.main.bundleURL.pathExtension == "app" ? interactiveChunkSeconds : headlessChunkSeconds
    }()
    public static let rawTileTransport = ProcessInfo.processInfo.environment["NIGHTSHIFT_TILE_B64"] == "1"

    public let device: MTLDevice
    private let queue: MTLCommandQueue
    private let lock = NSLock()
    private var pipelines: [String: MTLComputePipelineState] = [:]
    private var compiling: [String: Task<MTLComputePipelineState, Error>] = [:]
    private var kernelSources: [String: String] = [:]

    public func remember(kernel: String, msl: String) {
        lock.withLock { kernelSources[kernel] = msl }
    }

    public func source(forKernel kernel: String) -> String? {
        lock.withLock { kernelSources[kernel] }
    }
    private var chunkTarget: Double

    public init?(device: MTLDevice, chunkSeconds: Double = MetalKernelRunner.defaultChunkSeconds) {
        guard let queue = device.makeCommandQueue() else { return nil }
        self.device = device
        self.queue = queue
        self.chunkTarget = max(0.001, chunkSeconds)
    }

    public var chunkSeconds: Double {
        get { lock.withLock { chunkTarget } }
        set { lock.withLock { chunkTarget = max(0.001, newValue) } }
    }

    public func pipeline(for msl: String) async throws -> MTLComputePipelineState {
        let key = SHA256.hash(data: Data(msl.utf8)).map { String(format: "%02x", $0) }.joined()
        let pending: Task<MTLComputePipelineState, Error> = lock.withLock {
            if let cached = pipelines[key] { return Task { cached } }
            if let running = compiling[key] { return running }
            let device = device
            let task = Task { try await Self.compile(msl, device: device) }
            compiling[key] = task
            return task
        }
        do {
            let state = try await pending.value
            lock.withLock {
                pipelines[key] = state
                compiling[key] = nil
            }
            return state
        } catch {
            lock.withLock { compiling[key] = nil }
            throw error
        }
    }

    private static func compile(_ msl: String, device: MTLDevice) async throws -> MTLComputePipelineState {
        let options = MTLCompileOptions()
        options.mathMode = .safe
        options.mathFloatingPointFunctions = .precise
        let library: MTLLibrary
        do {
            library = try await device.makeLibrary(source: msl, options: options)
        } catch {
            throw GPUJobError.compileFailed(error.localizedDescription)
        }
        let names = library.functionNames
        guard let name = names.contains("main_") ? "main_" : names.first, let function = library.makeFunction(name: name) else {
            throw GPUJobError.compileFailed("no kernel function in translated source")
        }
        let state: MTLComputePipelineState
        do {
            state = try await device.makeComputePipelineState(function: function)
        } catch {
            throw GPUJobError.compileFailed(error.localizedDescription)
        }
        guard state.maxTotalThreadsPerThreadgroup >= Self.workgroupSize else {
            throw GPUJobError.compileFailed("kernel needs too many registers for a workgroup of \(Self.workgroupSize)")
        }
        return state
    }

    public func run(_ payload: GpuPayload, progress: (@Sendable (String) -> Void)? = nil) async throws -> GpuResult {
        guard let msl = payload.msl, !msl.isEmpty else { throw GPUJobError.missingMetalSource }
        return try await run(
            msl: msl,
            n: payload.n,
            words: payload.words,
            params: payload.params,
            reduce: payload.reduce,
            progress: progress
        )
    }

    public func run(
        msl: String,
        n: Int,
        words: Int,
        params: [UInt32],
        reduce: GpuReduce,
        progress: (@Sendable (String) -> Void)? = nil,
        fixedChunk: Int? = nil
    ) async throws -> GpuResult {
        guard n >= 0 else { throw GPUJobError.invalidPayload("n must be non-negative") }
        guard words >= 1, words <= Self.maxWords else {
            throw GPUJobError.invalidPayload("words must be between 1 and \(Self.maxWords)")
        }
        let bytesPerItem = words * 4
        if reduce == .concat, n * bytesPerItem > Self.maxConcatBytes {
            throw GPUJobError.invalidPayload("concat output of \(n * bytesPerItem) bytes exceeds \(Self.maxConcatBytes)")
        }
        let pipeline = try await pipeline(for: msl)

        var slots = [UInt32](repeating: 0, count: Self.paramSlots)
        for (index, value) in params.prefix(Self.paramSlots).enumerated() { slots[index] = value }
        let baseOffset = slots[1]

        let byteLimitedChunk = max(Self.workgroupSize, (Self.maxChunkBytes / bytesPerItem) / Self.workgroupSize * Self.workgroupSize)
        let maxChunk = min(Self.maxWorkgroupsPerDispatch * Self.workgroupSize, byteLimitedChunk)
        let capacity = max(Self.workgroupSize, min(maxChunk, roundUpToWorkgroup(n)))
        guard let output = device.makeBuffer(length: capacity * bytesPerItem, options: .storageModeShared) else {
            throw GPUJobError.executionFailed("cannot allocate \(capacity * bytesPerItem) byte output buffer")
        }

        var sums = [UInt64](repeating: 0, count: reduce == .sum ? words : 0)
        var concat = reduce == .concat ? Data(count: n * bytesPerItem) : Data()
        var chunk = min(fixedChunk.map(roundUpToWorkgroup) ?? Self.firstChunk, maxChunk)
        let target = chunkSeconds
        var done = 0
        var lastNote = ContinuousClock.now

        while done < n {
            try Task.checkCancellation()
            let count = min(chunk, n - done)
            slots[0] = UInt32(count)
            slots[1] = baseOffset &+ UInt32(truncatingIfNeeded: done)
            let gpuSeconds = try await dispatch(pipeline: pipeline, slots: slots, output: output, count: count, bytesPerItem: bytesPerItem)

            let pointer = output.contents()
            switch reduce {
            case .sum:
                accumulate(pointer.bindMemory(to: UInt32.self, capacity: count * words), count: count, words: words, into: &sums)
            case .concat:
                concat.withUnsafeMutableBytes { raw in
                    raw.baseAddress!.advanced(by: done * bytesPerItem).copyMemory(from: pointer, byteCount: count * bytesPerItem)
                }
            }
            done += count

            if fixedChunk == nil {
                let scale = gpuSeconds > 0 ? target / gpuSeconds : 4
                let grown = Int(Double(count) * min(4, max(0.25, scale)))
                chunk = max(Self.workgroupSize, min(maxChunk, grown / Self.workgroupSize * Self.workgroupSize))
            }
            if let progress, ContinuousClock.now - lastNote > .seconds(1), done < n {
                lastNote = ContinuousClock.now
                progress("gpu \(done * 100 / max(n, 1))% (\(done)/\(n) invocations)")
            }
        }

        switch reduce {
        case .sum: return GpuResult(sum: sums.map { Double($0) })
        case .concat: return try Self.concatResult(concat)
        }
    }

    public static func concatResult(_ bytes: Data) throws -> GpuResult {
        if rawTileTransport { return GpuResult(b64: bytes.base64EncodedString()) }
        let deflated: NSData
        do {
            deflated = try (bytes as NSData).compressed(using: .zlib)
        } catch {
            throw GPUJobError.executionFailed("cannot compress the tile: \(error.localizedDescription)")
        }
        return GpuResult(z64: deflated.base64EncodedString())
    }

    private func roundUpToWorkgroup(_ value: Int) -> Int {
        (value + Self.workgroupSize - 1) / Self.workgroupSize * Self.workgroupSize
    }

    private func dispatch(
        pipeline: MTLComputePipelineState,
        slots: [UInt32],
        output: MTLBuffer,
        count: Int,
        bytesPerItem: Int
    ) async throws -> Double {
        guard let commandBuffer = queue.makeCommandBuffer() else {
            throw GPUJobError.executionFailed("cannot create command buffer")
        }
        let length = count * bytesPerItem
        guard let blit = commandBuffer.makeBlitCommandEncoder() else {
            throw GPUJobError.executionFailed("cannot create blit encoder")
        }
        blit.fill(buffer: output, range: 0..<length, value: 0)
        blit.endEncoding()
        guard let encoder = commandBuffer.makeComputeCommandEncoder() else {
            throw GPUJobError.executionFailed("cannot create compute encoder")
        }
        encoder.setComputePipelineState(pipeline)
        slots.withUnsafeBytes { encoder.setBytes($0.baseAddress!, length: $0.count, index: 0) }
        encoder.setBuffer(output, offset: 0, index: 1)
        var sizes = UInt32(length)
        encoder.setBytes(&sizes, length: MemoryLayout<UInt32>.size, index: 2)
        let groups = (count + Self.workgroupSize - 1) / Self.workgroupSize
        encoder.dispatchThreadgroups(
            MTLSize(width: groups, height: 1, depth: 1),
            threadsPerThreadgroup: MTLSize(width: Self.workgroupSize, height: 1, depth: 1)
        )
        encoder.endEncoding()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            commandBuffer.addCompletedHandler { _ in continuation.resume() }
            commandBuffer.commit()
        }
        if commandBuffer.status == .error {
            throw GPUJobError.executionFailed(commandBuffer.error?.localizedDescription ?? "command buffer failed")
        }
        return commandBuffer.gpuEndTime - commandBuffer.gpuStartTime
    }

    private func accumulate(_ values: UnsafeMutablePointer<UInt32>, count: Int, words: Int, into sums: inout [UInt64]) {
        if words == 1 {
            var total: UInt64 = 0
            for index in 0..<count { total &+= UInt64(values[index]) }
            sums[0] &+= total
            return
        }
        sums.withUnsafeMutableBufferPointer { target in
            var row = values
            for _ in 0..<count {
                for word in 0..<words { target[word] &+= UInt64(row[word]) }
                row += words
            }
        }
    }

    public func measureScore() async throws -> Double {
        let pipeline = try await pipeline(for: ReferenceKernel.msl)
        let count = ReferenceKernel.scoreInvocations
        guard let output = device.makeBuffer(length: count * 4, options: .storageModePrivate) else {
            throw GPUJobError.executionFailed("cannot allocate the score buffer")
        }
        var slots = ReferenceKernel.params
        slots[0] = UInt32(count)
        _ = try await timedReferenceDispatch(pipeline: pipeline, slots: slots, output: output, count: count)
        var best = Double.infinity
        for _ in 0..<ReferenceKernel.scoreRuns {
            best = min(best, try await timedReferenceDispatch(pipeline: pipeline, slots: slots, output: output, count: count))
        }
        return (Double(count) / max(1e-6, best) / 1e6 * 10).rounded() / 10
    }

    private func timedReferenceDispatch(pipeline: MTLComputePipelineState, slots: [UInt32], output: MTLBuffer, count: Int) async throws -> Double {
        guard let commandBuffer = queue.makeCommandBuffer(), let encoder = commandBuffer.makeComputeCommandEncoder() else {
            throw GPUJobError.executionFailed("cannot create command buffer")
        }
        encoder.setComputePipelineState(pipeline)
        slots.withUnsafeBytes { encoder.setBytes($0.baseAddress!, length: $0.count, index: 0) }
        encoder.setBuffer(output, offset: 0, index: 1)
        var sizes = UInt32(count * 4)
        encoder.setBytes(&sizes, length: MemoryLayout<UInt32>.size, index: 2)
        encoder.dispatchThreadgroups(
            MTLSize(width: (count + Self.workgroupSize - 1) / Self.workgroupSize, height: 1, depth: 1),
            threadsPerThreadgroup: MTLSize(width: Self.workgroupSize, height: 1, depth: 1)
        )
        encoder.endEncoding()
        let started = ContinuousClock.now
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            commandBuffer.addCompletedHandler { _ in continuation.resume() }
            commandBuffer.commit()
        }
        let elapsed = seconds(ContinuousClock.now - started)
        if commandBuffer.status == .error {
            throw GPUJobError.executionFailed(commandBuffer.error?.localizedDescription ?? "command buffer failed")
        }
        return elapsed
    }

    private func seconds(_ duration: Duration) -> Double {
        Double(duration.components.seconds) + Double(duration.components.attoseconds) / 1e18
    }
}

public enum ReferenceKernel {
    public static let rounds: UInt32 = 64
    public static let scoreInvocations = 1 << 21
    public static let scoreRuns = 5
    public static let params: [UInt32] = [0, 0, 0x5eed_1234, rounds, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]

    public static let msl = """
    #pragma METAL fp contract(off)
    #include <metal_stdlib>
    using namespace metal;

    static inline uint mix32(uint x) {
        uint h = x;
        h ^= h >> 16;
        h *= 0x7feb352du;
        h ^= h >> 15;
        h *= 0x846ca68bu;
        h ^= h >> 16;
        return h;
    }

    struct Params { uint v[16]; };

    kernel void main_(uint3 gid [[thread_position_in_grid]],
                      device const Params& params [[buffer(0)]],
                      device uint* out [[buffer(1)]],
                      constant uint& outBytes [[buffer(2)]]) {
        if (gid.x >= params.v[0]) { return; }
        uint h = mix32(params.v[2] ^ mix32(params.v[1] + gid.x));
        float acc = 0.0f;
        uint ones = 0u;
        for (uint r = 0u; r < params.v[3]; r++) {
            h = mix32(h + r);
            float u = float(h >> 8) * (1.0f / 16777216.0f);
            acc = acc * 0.5f + u;
            ones += h >> 31;
        }
        uint word = ones + (acc > 1.0f ? 1u : 0u);
        if (gid.x * 4u < outBytes) { out[gid.x] = word; }
    }
    """
}
