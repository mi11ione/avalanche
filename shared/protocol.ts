export const PROTOCOL_VERSION = 2;

export type Micros = number;

export const PROVIDER_SHARE = 0.8;

export const CREDITS_PER_MICRO = 1;

export type DeviceKind = "mac" | "iphone" | "ipad" | "web" | "cloud";

export type LlmTier = "small" | "medium";

export interface Capabilities {
  kind: DeviceKind;
  name: string;
  platform: string;
  cores: number;
  ramGb: number;
  llm: { model: string; tier: LlmTier; tokPerSec: number } | null;
  gpu: { name: string; score: number } | null;
}

export interface DeviceStatus {
  state: "idle" | "busy" | "away";
  charging: boolean | null;
  battery: number | null;
}

export type JobKind = "gpu" | "read" | "research";

export const GPU_PARAM_SLOTS = 16;
export const GPU_PARAM_N = 0;
export const GPU_PARAM_OFFSET = 1;
export const GPU_PARAM_SEED = 2;
export const GPU_PARAM_USER = 3;

export interface GpuPayload {
  wgsl: string;
  msl?: string;
  kernel?: string;
  n: number;
  words: number;
  params: number[];
  reduce: "sum" | "concat";
  tolerance: number;
}

export interface GpuResult {
  sum?: number[];
  b64?: string;
  z64?: string;
}

export interface ReadPayload {
  url: string;
  question: string;
  fields: string[];
  maxChars: number;
}

export interface ResearchPayload {
  question: string;
  queries: string[];
  fields: string[];
  maxPages: number;
}

export interface Evidence {
  url: string;
  quote: string;
}

export interface Finding {
  fields: Record<string, string | null>;
  summary: string;
  evidence: Evidence[];
}

export interface Requirements {
  llm?: LlmTier;
  gpu?: boolean;
  minRamGb?: number;
}

export type JobBody =
  | { kind: "gpu"; payload: GpuPayload }
  | { kind: "read"; payload: ReadPayload }
  | { kind: "research"; payload: ResearchPayload };

export type JobSpec = { key: string; title: string } & JobBody;

export interface JobMetrics {
  ms: number;
  tokensIn?: number;
  tokensOut?: number;
  webRequests?: number;
}

export type JobState = "queued" | "running" | "verifying" | "accepted" | "failed";

export interface AttemptView {
  leaseId: string;
  deviceId: string;
  state: "running" | "submitted" | "accepted" | "rejected" | "lost";
  note?: string;
  startedAt: number;
  metrics?: JobMetrics;
  backup?: string;
}

export interface JobView {
  id: string;
  taskId: string;
  key: string;
  kind: JobKind;
  title: string;
  round: number;
  state: JobState;
  requires: Requirements;
  priceMicros: Micros;
  attempts: AttemptView[];
  result?: unknown;
  verification?: { method: "redundancy" | "evidence"; ok: boolean; detail: string };
}

export interface TaskCost {
  providerMicros: Micros;
  platformMicros: Micros;
  frontierEquivMicros: Micros;
  orchestratorMicros: Micros;
}

export interface TaskView {
  id: string;
  prompt: string;
  state: "planning" | "running" | "synthesizing" | "done" | "failed";
  notes: { t: number; text: string }[];
  jobs: JobView[];
  answer?: string;
  error?: string;
  cost: TaskCost;
  createdAt: number;
  finishedAt?: number;
  summary?: { jobs: number; accepted: number; devices: number };
}

export interface PoolSlim {
  now: number;
  task: null | {
    id: string;
    state: TaskView["state"];
    createdAt: number;
    finishedAt?: number;
    headline: string | null;
    tiles: { id: string; key: string; state: JobState; png: string | null }[];
  };
}

export interface DeviceView {
  id: string;
  owner: string;
  caps: Capabilities;
  status: DeviceStatus;
  online: boolean;
  earnedMicros: Micros;
  jobsAccepted: number;
  jobsRejected: number;
  reputation: number;
  currentJobId?: string;
  joinedAt: number;
}

export interface LedgerEntry {
  id: string;
  t: number;
  type: "topup" | "job_charge" | "provider_earn" | "platform_fee" | "payout";
  account: string;
  amountMicros: Micros;
  ref: string;
  memo?: string;
}

export interface Snapshot {
  now: number;
  publicUrl: string;
  devices: DeviceView[];
  tasks: TaskView[];
  wallet: { account: string; balanceMicros: Micros };
  ledger: LedgerEntry[];
  totals: { paidToProvidersMicros: Micros; platformMicros: Micros; jobsAccepted: number; jobsRejected: number };
}

export type WorkerToServer =
  | { t: "hello"; v: number; deviceId: string; owner: string; caps: Capabilities; status: DeviceStatus; kernelCache?: boolean }
  | { t: "status"; status: DeviceStatus }
  | { t: "progress"; leaseId: string; note: string }
  | { t: "result"; leaseId: string; ok: true; result: unknown; metrics: JobMetrics }
  | { t: "result"; leaseId: string; ok: false; error: string; metrics?: JobMetrics }
  | { t: "pong" };

export type ServerToWorker =
  | { t: "welcome"; deviceId: string; earnedMicros: Micros }
  | ({ t: "assign"; leaseId: string; jobId: string; title: string; deadlineMs: number } & JobBody)
  | { t: "cancel"; leaseId: string; reason: string }
  | { t: "settled"; leaseId: string; accepted: boolean; paidMicros: Micros; earnedMicros: Micros; detail: string }
  | { t: "ping" };

export type DashEvent =
  | { type: "device.joined" | "device.left" | "device.away"; deviceId: string }
  | { type: "job.assigned" | "job.lost"; jobId: string; deviceId: string; reason?: string }
  | { type: "job.accepted" | "job.rejected"; jobId: string; deviceId: string; detail: string }
  | { type: "paid"; deviceId: string; amountMicros: Micros; jobId: string }
  | { type: "task.note"; taskId: string; text: string }
  | { type: "task.done"; taskId: string }
  | { type: "topup"; amountMicros: Micros };

export type ServerToDash = { t: "snapshot"; state: Snapshot } | { t: "event"; event: DashEvent };

export interface WebResult {
  title: string;
  url: string;
  snippet: string;
}

export interface WebPage {
  url: string;
  title: string;
  text: string;
}

export function normalizeForQuote(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

export interface OrchestratorDeps {
  search(query: string, limit?: number): Promise<WebResult[]>;
  note(taskId: string, text: string): void;
  spent(taskId: string, micros: Micros): void;
  checkKernel(wgsl: string): Promise<{ ok: true } | { ok: false; error: string }>;
}

export interface StepInput {
  taskId: string;
  prompt: string;
  round: number;
  pool: { llmMedium: number; llmSmall: number; gpu: number };
  jobs: JobView[];
}

export type StepOutput = { done: false; jobs: JobSpec[] } | { done: true; answer: string };

export interface Orchestrator {
  step(input: StepInput): Promise<StepOutput>;
}

export interface LedgerApi {
  credit(account: string, amountMicros: Micros, type: LedgerEntry["type"], ref: string, memo?: string): void;
  balance(account: string): Micros;
  entries(account?: string): LedgerEntry[];
}

export interface KernelToolchain {
  check(wgsl: string): Promise<{ ok: true; msl: string } | { ok: false; error: string }>;
}
