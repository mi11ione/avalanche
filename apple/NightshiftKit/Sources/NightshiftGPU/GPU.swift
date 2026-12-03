import Foundation
import Metal
import NightshiftCore

public func makeGPUWorker() async -> WorkerModule? {
    guard let device = MTLCreateSystemDefaultDevice(), let runner = MetalKernelRunner(device: device) else { return nil }
    let score = (try? await runner.measureScore()) ?? 0
    let name = device.name
    return WorkerModule(
        executors: [GPUJobExecutor(runner: runner)],
        gpu: GpuCaps(name: name, score: score),
        measureGpu: {
            guard let score = try? await runner.measureScore(), score > 0 else { return nil }
            return GpuCaps(name: name, score: score)
        }
    )
}

public struct GPUJobExecutor: JobExecutor {
    public let runner: MetalKernelRunner

    public init(runner: MetalKernelRunner) {
        self.runner = runner
    }

    public var kinds: Set<JobKind> { [.gpu] }

    public func run(_ assignment: Assignment, context: JobContext) async throws -> JobOutput {
        guard case .gpu(var payload) = assignment.job else {
            throw GPUJobError.invalidPayload("expected a gpu job, got \(assignment.job.kind.rawValue)")
        }
        if let kernel = payload.kernel, !kernel.isEmpty {
            if let msl = payload.msl, !msl.isEmpty {
                runner.remember(kernel: kernel, msl: msl)
            } else if let msl = runner.source(forKernel: kernel) {
                payload.msl = msl
            } else {
                let msl = try await Self.fetchKernel(kernel, serverURL: context.serverURL)
                runner.remember(kernel: kernel, msl: msl)
                payload.msl = msl
            }
        }
        if let msl = payload.msl, !msl.isEmpty {
            _ = try await runner.pipeline(for: msl)
        }
        let started = ContinuousClock.now
        let result = try await runner.run(payload, progress: context.progress)
        let elapsed = ContinuousClock.now - started
        let ms = Double(elapsed.components.seconds) * 1000 + Double(elapsed.components.attoseconds) / 1e15
        return JobOutput(result: try JSONValue.encoding(result), metrics: JobMetrics(ms: ms))
    }
}

extension GPUJobExecutor {
    static func fetchKernel(_ kernel: String, serverURL: URL) async throws -> String {
        var components = URLComponents(url: serverURL.appendingPathComponent("api/kernels/\(kernel)"), resolvingAgainstBaseURL: false)
        components?.queryItems = [URLQueryItem(name: "form", value: "msl")]
        guard let url = components?.url else { throw GPUJobError.invalidPayload("unknown kernel \(kernel)") }
        let (data, response) = try await URLSession.shared.data(from: url)
        guard (response as? HTTPURLResponse)?.statusCode == 200,
              let body = try? JSONDecoder().decode([String: String].self, from: data),
              let msl = body["msl"], !msl.isEmpty
        else { throw GPUJobError.invalidPayload("unknown kernel \(kernel)") }
        return msl
    }
}

public enum GPUJobError: Error, LocalizedError, Sendable {
    case missingMetalSource
    case invalidPayload(String)
    case compileFailed(String)
    case executionFailed(String)

    public var errorDescription: String? {
        switch self {
        case .missingMetalSource: return "gpu payload has no msl translation"
        case .invalidPayload(let detail): return "invalid gpu payload: \(detail)"
        case .compileFailed(let detail): return "metal compile failed: \(detail)"
        case .executionFailed(let detail): return "gpu execution failed: \(detail)"
        }
    }
}
