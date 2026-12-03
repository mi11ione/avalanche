import Foundation

public typealias Micros = Int

public let protocolVersion = 2
public let providerShare = 0.8

public enum JSONValue: Codable, Hashable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([JSONValue].self) { self = .array(v) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }

    public static func encoding<T: Encodable>(_ value: T) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: JSONEncoder().encode(value))
    }
}

public enum DeviceKind: String, Codable, Sendable {
    case mac, iphone, ipad, web, cloud
}

public enum LlmTier: String, Codable, Sendable {
    case small, medium
}

public struct LlmCaps: Codable, Hashable, Sendable {
    public var model: String
    public var tier: LlmTier
    public var tokPerSec: Double

    public init(model: String, tier: LlmTier, tokPerSec: Double) {
        self.model = model
        self.tier = tier
        self.tokPerSec = tokPerSec
    }
}

public struct GpuCaps: Codable, Hashable, Sendable {
    public var name: String
    public var score: Double

    public init(name: String, score: Double) {
        self.name = name
        self.score = score
    }
}

public struct Capabilities: Codable, Hashable, Sendable {
    public var kind: DeviceKind
    public var name: String
    public var platform: String
    public var cores: Int
    public var ramGb: Double
    public var llm: LlmCaps?
    public var gpu: GpuCaps?

    public init(kind: DeviceKind, name: String, platform: String, cores: Int, ramGb: Double, llm: LlmCaps?, gpu: GpuCaps?) {
        self.kind = kind
        self.name = name
        self.platform = platform
        self.cores = cores
        self.ramGb = ramGb
        self.llm = llm
        self.gpu = gpu
    }
}

public enum DeviceState: String, Codable, Sendable {
    case idle, busy, away
}

public struct DeviceStatus: Codable, Hashable, Sendable {
    public var state: DeviceState
    public var charging: Bool?
    public var battery: Double?

    public init(state: DeviceState, charging: Bool?, battery: Double?) {
        self.state = state
        self.charging = charging
        self.battery = battery
    }
}

public enum JobKind: String, Codable, Sendable {
    case gpu, read, research
}

public enum GpuReduce: String, Codable, Sendable {
    case sum, concat
}

public struct GpuPayload: Codable, Hashable, Sendable {
    public var wgsl: String
    public var msl: String?
    public var kernel: String?
    public var n: Int
    public var words: Int
    public var params: [UInt32]
    public var reduce: GpuReduce
    public var tolerance: Double
}

public struct GpuResult: Codable, Hashable, Sendable {
    public var sum: [Double]?
    public var b64: String?
    public var z64: String?

    public init(sum: [Double]? = nil, b64: String? = nil, z64: String? = nil) {
        self.sum = sum
        self.b64 = b64
        self.z64 = z64
    }
}

public struct ReadPayload: Codable, Hashable, Sendable {
    public var url: String
    public var question: String
    public var fields: [String]
    public var maxChars: Int
}

public struct ResearchPayload: Codable, Hashable, Sendable {
    public var question: String
    public var queries: [String]
    public var fields: [String]
    public var maxPages: Int
}

public struct Evidence: Codable, Hashable, Sendable {
    public var url: String
    public var quote: String

    public init(url: String, quote: String) {
        self.url = url
        self.quote = quote
    }
}

public struct Finding: Codable, Hashable, Sendable {
    public var fields: [String: String?]
    public var summary: String
    public var evidence: [Evidence]

    public init(fields: [String: String?], summary: String, evidence: [Evidence]) {
        self.fields = fields
        self.summary = summary
        self.evidence = evidence
    }
}

public struct Requirements: Codable, Hashable, Sendable {
    public var llm: LlmTier?
    public var gpu: Bool?
    public var minRamGb: Double?
}

public struct JobMetrics: Codable, Hashable, Sendable {
    public var ms: Double
    public var tokensIn: Int?
    public var tokensOut: Int?
    public var webRequests: Int?

    public init(ms: Double, tokensIn: Int? = nil, tokensOut: Int? = nil, webRequests: Int? = nil) {
        self.ms = ms
        self.tokensIn = tokensIn
        self.tokensOut = tokensOut
        self.webRequests = webRequests
    }
}

public enum JobState: String, Codable, Sendable {
    case queued, running, verifying, accepted, failed
}

public enum AttemptState: String, Codable, Sendable {
    case running, submitted, accepted, rejected, lost
}

public struct AttemptView: Codable, Hashable, Sendable, Identifiable {
    public var leaseId: String
    public var deviceId: String
    public var state: AttemptState
    public var note: String?
    public var startedAt: Double
    public var metrics: JobMetrics?
    public var id: String { leaseId }
}

public struct Verification: Codable, Hashable, Sendable {
    public var method: String
    public var ok: Bool
    public var detail: String
}

public struct JobView: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var taskId: String
    public var key: String
    public var kind: JobKind
    public var title: String
    public var round: Int
    public var state: JobState
    public var requires: Requirements
    public var priceMicros: Micros
    public var attempts: [AttemptView]
    public var result: JSONValue?
    public var verification: Verification?
}

public struct TaskCost: Codable, Hashable, Sendable {
    public var providerMicros: Micros
    public var platformMicros: Micros
    public var frontierEquivMicros: Micros
    public var orchestratorMicros: Micros
}

public enum TaskState: String, Codable, Sendable {
    case planning, running, synthesizing, done, failed
}

public struct TaskNote: Codable, Hashable, Sendable {
    public var t: Double
    public var text: String
}

public struct TaskView: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var prompt: String
    public var state: TaskState
    public var notes: [TaskNote]
    public var jobs: [JobView]
    public var answer: String?
    public var error: String?
    public var cost: TaskCost
    public var createdAt: Double
    public var finishedAt: Double?
}

public struct DeviceView: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var owner: String
    public var caps: Capabilities
    public var status: DeviceStatus
    public var online: Bool
    public var earnedMicros: Micros
    public var jobsAccepted: Int
    public var jobsRejected: Int
    public var reputation: Double
    public var currentJobId: String?
    public var joinedAt: Double
}

public struct LedgerEntry: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var t: Double
    public var type: String
    public var account: String
    public var amountMicros: Micros
    public var ref: String
    public var memo: String?
}

public struct Wallet: Codable, Hashable, Sendable {
    public var account: String
    public var balanceMicros: Micros
}

public struct Totals: Codable, Hashable, Sendable {
    public var paidToProvidersMicros: Micros
    public var platformMicros: Micros
    public var jobsAccepted: Int
    public var jobsRejected: Int
}

public struct Snapshot: Codable, Hashable, Sendable {
    public var now: Double
    public var publicUrl: String
    public var devices: [DeviceView]
    public var tasks: [TaskView]
    public var wallet: Wallet
    public var ledger: [LedgerEntry]
    public var totals: Totals
}

public struct DashEvent: Codable, Hashable, Sendable {
    public var type: String
    public var deviceId: String?
    public var jobId: String?
    public var taskId: String?
    public var detail: String?
    public var text: String?
    public var amountMicros: Micros?
}

public enum JobPayload: Hashable, Sendable {
    case gpu(GpuPayload)
    case read(ReadPayload)
    case research(ResearchPayload)

    public var kind: JobKind {
        switch self {
        case .gpu: return .gpu
        case .read: return .read
        case .research: return .research
        }
    }
}

public struct Assignment: Decodable, Hashable, Sendable {
    public var leaseId: String
    public var jobId: String
    public var title: String
    public var deadlineMs: Double
    public var job: JobPayload

    enum CodingKeys: String, CodingKey {
        case leaseId, jobId, title, deadlineMs, kind, payload
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        leaseId = try c.decode(String.self, forKey: .leaseId)
        jobId = try c.decode(String.self, forKey: .jobId)
        title = try c.decode(String.self, forKey: .title)
        deadlineMs = try c.decode(Double.self, forKey: .deadlineMs)
        switch try c.decode(JobKind.self, forKey: .kind) {
        case .gpu: job = .gpu(try c.decode(GpuPayload.self, forKey: .payload))
        case .read: job = .read(try c.decode(ReadPayload.self, forKey: .payload))
        case .research: job = .research(try c.decode(ResearchPayload.self, forKey: .payload))
        }
    }
}

public struct Settlement: Codable, Hashable, Sendable {
    public var leaseId: String
    public var accepted: Bool
    public var paidMicros: Micros
    public var earnedMicros: Micros
    public var detail: String
}

public enum ServerMessage: Decodable, Sendable {
    case welcome(deviceId: String, earnedMicros: Micros)
    case assign(Assignment)
    case cancel(leaseId: String, reason: String)
    case settled(Settlement)
    case ping

    enum CodingKeys: String, CodingKey {
        case t, deviceId, earnedMicros, leaseId, reason
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        switch try c.decode(String.self, forKey: .t) {
        case "welcome":
            self = .welcome(deviceId: try c.decode(String.self, forKey: .deviceId), earnedMicros: try c.decode(Micros.self, forKey: .earnedMicros))
        case "assign":
            self = .assign(try Assignment(from: decoder))
        case "cancel":
            self = .cancel(leaseId: try c.decode(String.self, forKey: .leaseId), reason: try c.decode(String.self, forKey: .reason))
        case "settled":
            self = .settled(try Settlement(from: decoder))
        case "ping":
            self = .ping
        case let other:
            throw DecodingError.dataCorruptedError(forKey: .t, in: c, debugDescription: "unknown message \(other)")
        }
    }
}

public enum WorkerMessage: Encodable, Sendable {
    case hello(deviceId: String, owner: String, caps: Capabilities, status: DeviceStatus)
    case status(DeviceStatus)
    case progress(leaseId: String, note: String)
    case result(leaseId: String, result: JSONValue, metrics: JobMetrics)
    case failure(leaseId: String, error: String)
    case pong

    enum CodingKeys: String, CodingKey {
        case t, v, deviceId, owner, caps, status, leaseId, note, ok, result, metrics, error, kernelCache
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .hello(let deviceId, let owner, let caps, let status):
            try c.encode("hello", forKey: .t)
            try c.encode(protocolVersion, forKey: .v)
            try c.encode(deviceId, forKey: .deviceId)
            try c.encode(owner, forKey: .owner)
            try c.encode(caps, forKey: .caps)
            try c.encode(status, forKey: .status)
            try c.encode(true, forKey: .kernelCache)
        case .status(let status):
            try c.encode("status", forKey: .t)
            try c.encode(status, forKey: .status)
        case .progress(let leaseId, let note):
            try c.encode("progress", forKey: .t)
            try c.encode(leaseId, forKey: .leaseId)
            try c.encode(note, forKey: .note)
        case .result(let leaseId, let result, let metrics):
            try c.encode("result", forKey: .t)
            try c.encode(leaseId, forKey: .leaseId)
            try c.encode(true, forKey: .ok)
            try c.encode(result, forKey: .result)
            try c.encode(metrics, forKey: .metrics)
        case .failure(let leaseId, let error):
            try c.encode("result", forKey: .t)
            try c.encode(leaseId, forKey: .leaseId)
            try c.encode(false, forKey: .ok)
            try c.encode(error, forKey: .error)
        case .pong:
            try c.encode("pong", forKey: .t)
        }
    }
}

public struct WebResult: Codable, Hashable, Sendable {
    public var title: String
    public var url: String
    public var snippet: String
}

public struct WebPage: Codable, Hashable, Sendable {
    public var url: String
    public var title: String
    public var text: String
}

public func normalizeForQuote(_ s: String) -> String {
    s.lowercased().split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
}
