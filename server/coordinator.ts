import type { Server, ServerWebSocket } from "bun";
import { existsSync, statSync } from "node:fs";
import { join, normalize, resolve } from "node:path";
import type {
  AttemptView,
  Capabilities,
  DashEvent,
  DeviceStatus,
  DeviceView,
  GpuPayload,
  GpuResult,
  JobBody,
  JobKind,
  JobMetrics,
  JobSpec,
  JobState,
  JobView,
  KernelToolchain,
  Micros,
  Orchestrator,
  OrchestratorDeps,
  PoolSlim,
  ReadPayload,
  Requirements,
  ResearchPayload,
  ServerToDash,
  ServerToWorker,
  Snapshot,
  TaskView,
  WebPage,
  WebResult,
  WorkerToServer,
} from "../shared/protocol";
import { PROTOCOL_VERSION } from "../shared/protocol";
import type { Billing, BillingDeps } from "./creem/index";
import { openStore, type Store } from "./db";
import { validateGpuPayload } from "./gpu/index";
import { urlKey, WebError, type WebSource } from "./keenable";
import { frontierEquivMicros, priceCloudJob, priceGpuAttempts, priceJob, splitPrice } from "./pricing";
import type { CloudJobContext, CloudRunner } from "./verda/types";
import { encodePng, tileDims, unpackGpuResult } from "./tiles";
import { taskPicture } from "./picture";
import { taskWork } from "./work";
import { gpuAgree, gpuShapeError, verifyFinding } from "./verify";

export const REQUESTER_ACCOUNT = "requester:demo";
export const PLATFORM_ACCOUNT = "platform";
export const deviceAccount = (id: string) => `device:${id}`;

export interface Timing {
  pingMs: number;
  silenceMs: number;
  tickMs: number;
  soloAcceptMs: number;
  noDeviceFailMs: number;
  snapshotMs: number;
  stepTimeoutMs: number;
  stepFloorMs: number;
  roundMs: number;
  roundResearchMs: number;
  taskMs: number;
  exhaustedFailMs: number;
  leaseMs: Record<JobKind, number>;
}

export const DEFAULT_TIMING: Timing = {
  pingMs: 5_000,
  silenceMs: 12_000,
  tickMs: 500,
  soloAcceptMs: 800,
  noDeviceFailMs: 20_000,
  snapshotMs: 200,
  stepTimeoutMs: 240_000,
  stepFloorMs: 20_000,
  roundMs: 45_000,
  roundResearchMs: 120_000,
  taskMs: 150_000,
  exhaustedFailMs: 5_000,
  leaseMs: { gpu: 45_000, read: 90_000, research: 150_000 },
};

export const MAX_ROUNDS = 5;
export const MAX_RUNNING_TASKS = 2;
export const TASK_RATE_PER_CLIENT = 3;
export const TASK_RATE_WINDOW_MS = 60_000;
export const MAX_FAILED_ATTEMPTS = 4;
export const MAX_GPU_ATTEMPTS = 6;
const DEFAULT_FETCH_CHARS = 12_000;
const MAX_FETCH_CHARS = 50_000;

export interface CoordinatorOptions {
  port: number;
  hostname?: string;
  dbPath: string;
  publicUrl: string;
  webDist: string;
  web: WebSource;
  toolchain: KernelToolchain;
  createOrchestrator(deps: OrchestratorDeps): Orchestrator;
  createBilling(deps: BillingDeps): Billing;
  seedWalletMicros?: number;
  timing?: Partial<Timing>;
  log?: (line: string) => void;
  cloud?: CloudRunner[];
  cloudAfterMs?: number;
  backupAfterMs?: number;
  gpuBackupMinMs?: number;
}

export const DEFAULT_CLOUD_AFTER_MS = 4_000;
export const CLOUD_AFTER_REJECTIONS = 2;
export const DEFAULT_BACKUP_AFTER_MS = 5_000;
export const DEFAULT_GPU_BACKUP_MIN_MS = 2_000;
export const GPU_BACKUP_MEDIAN_FACTOR = 4;
export const MAX_RUNNING_GPU_ATTEMPTS = 3;
export const FINISHED_ELSEWHERE = "finished elsewhere first";
const TAIL_DEFER_MAX_MS = 1_500;
export const DUPLICATE_SUBMIT_MS = 10_000;
const DASH_BACKLOG_BYTES = 512 * 1024;
export const SNAPSHOT_SUMMARIES = 5;
export const SNAPSHOT_LEDGER = 20;
export const DASH_REMOTE_MIN_MS = 1_000;

interface Attempt {
  leaseId: string;
  viewId: string;
  deviceId: string;
  state: AttemptView["state"];
  note?: string;
  startedAt: number;
  deadline: number;
  metrics?: JobMetrics;
  result?: unknown;
  served: Map<string, string[]>;
  webRequests: number;
  paidMicros: Micros;
  finishedAt?: number;
  backup?: string;
  backups?: number;
}

interface Job {
  id: string;
  taskId: string;
  key: string;
  title: string;
  round: number;
  body: JobBody;
  state: JobState;
  requires: Requirements;
  priceMicros: Micros;
  attempts: Attempt[];
  result?: unknown;
  verification?: JobView["verification"];
  failures: number;
  createdAt: number;
  waitingSince: number;
  unservedSince?: number;
  soloSince?: number;
  disagreementsLogged?: number;
  perfKey: string;
  deferSince?: number;
  deferLogged?: boolean;
}

interface Task {
  id: string;
  prompt: string;
  state: TaskView["state"];
  notes: { t: number; text: string }[];
  jobs: Job[];
  answer?: string;
  error?: string;
  cost: TaskView["cost"];
  createdAt: number;
  finishedAt?: number;
  round: number;
  roundWaiter?: () => void;
  optionalTimer?: ReturnType<typeof setTimeout>;
  assignedPerDevice: Map<string, number>;
  tilesPerDevice: Map<string, number>;
  stragglers: Map<string, Set<JobKind>>;
}

interface Device {
  id: string;
  owner: string;
  caps: Capabilities;
  status: DeviceStatus;
  online: boolean;
  earnedMicros: Micros;
  jobsAccepted: number;
  jobsRejected: number;
  reputation: number;
  joinedAt: number;
  leaseId?: string;
  ws?: ServerWebSocket<SocketData>;
  lastSeen: number;
  cloud?: { runner: CloudRunner; leases: Map<string, AbortController> };
  kernelCache?: boolean;
  kernelsSent?: Set<string>;
}

type SocketData = { role: "worker"; deviceId?: string; deflate?: boolean } | { role: "dash"; remote?: boolean; lastSentAt?: number };

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Lease, Authorization, creem-signature",
  "Access-Control-Max-Age": "86400",
};

function withCors(res: Response): Response {
  for (const [k, v] of Object.entries(CORS)) res.headers.set(k, v);
  return res;
}

function json(body: unknown, status = 200): Response {
  return withCors(Response.json(body, { status }));
}

const COMPRESSIBLE = /json|text|html|javascript|css|svg|xml/;

async function compressResponse(req: Request, res: Response): Promise<Response> {
  if (req.method === "HEAD" || res.status === 204 || res.headers.has("content-encoding")) return res;
  if (!/\bgzip\b/.test(req.headers.get("accept-encoding") ?? "")) return res;
  if (!COMPRESSIBLE.test(res.headers.get("content-type") ?? "")) return res;
  const body = new Uint8Array(await res.arrayBuffer());
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  if (body.length < 1_024) return new Response(body, { status: res.status, headers });
  headers.set("Content-Encoding", "gzip");
  headers.append("Vary", "Accept-Encoding");
  return new Response(Bun.gzipSync(body), { status: res.status, headers });
}

export function headlineOf(answer: string | undefined): string | null {
  if (!answer) return null;
  const first = answer
    .split("\n")
    .map((line) => line.replace(/^[#>*\-\s]+/, "").replace(/\*\*|__|`/g, "").trim())
    .find((line) => line.length > 0);
  return first ? first.slice(0, 160) : null;
}

let idCounter = 0;
function newId(prefix: string): string {
  idCounter = (idCounter + 1) % 46656;
  return `${prefix}_${Date.now().toString(36)}${idCounter.toString(36).padStart(3, "0")}${Math.random().toString(36).slice(2, 5)}`;
}

function requirementsFor(kind: JobKind): Requirements {
  if (kind === "gpu") return { gpu: true };
  if (kind === "read") return { llm: "small" };
  return { llm: "medium" };
}

function canRun(caps: Capabilities, req: Requirements): boolean {
  if (req.gpu && !caps.gpu) return false;
  if (req.llm === "small" && !caps.llm) return false;
  if (req.llm === "medium" && caps.llm?.tier !== "medium") return false;
  if (req.minRamGb && caps.ramGb < req.minRamGb) return false;
  return true;
}

function isCloudDevice(d: { caps: Capabilities }): boolean {
  return d.caps.kind === "cloud";
}

function speedFor(caps: Capabilities, kind: JobKind): number {
  if (kind === "gpu") return Math.max(1, caps.gpu?.score ?? 1);
  return Math.max(1, caps.llm?.tokPerSec ?? 1);
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function perfKeyFor(body: JobBody): string {
  if (body.kind !== "gpu") return body.kind;
  let h = 0x811c9dc5;
  const s = body.payload.wgsl ?? "";
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return `gpu:${(h >>> 0).toString(36)}`;
}

function workUnits(body: JobBody): number {
  return body.kind === "gpu" ? Math.max(1, Number(body.payload.n) || 1) : 1;
}

function fmtUsd(micros: number): string {
  return `$${(micros / 1_000_000).toFixed(4)}`;
}

function clock(): string {
  const d = new Date();
  return `${d.toTimeString().slice(0, 8)}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

const PROXY_HEADERS = ["cf-connecting-ip", "cf-ray", "x-forwarded-for", "x-real-ip", "forwarded"];
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function isLocalRequest(req: Request, srv: { requestIP(req: Request): { address: string } | null }): boolean {
  if (PROXY_HEADERS.some((h) => req.headers.has(h))) return false;
  return LOOPBACK.has(srv.requestIP(req)?.address ?? "");
}

export function jobResultUrl(jobId: string): string {
  return `/api/jobs/${encodeURIComponent(jobId)}/result`;
}

export function jobPngUrl(jobId: string): string {
  return `/api/jobs/${encodeURIComponent(jobId)}/result.png`;
}

function base64ByteLength(b64: string): number {
  const clean = b64.replace(/[^A-Za-z0-9+/]/g, "");
  return Math.floor((clean.length * 3) / 4);
}

function publicResult(job: { id: string; body: JobBody; result?: unknown }): unknown {
  const value = job.result;
  if (job.body.kind !== "gpu" || job.body.payload.reduce !== "concat") return value;
  if (!value || typeof value !== "object" || typeof (value as GpuResult).b64 !== "string") return value;
  const stripped: { bytes: number; url: string; png?: string } = { bytes: base64ByteLength((value as GpuResult).b64 as string), url: jobResultUrl(job.id) };
  if (tileDims(job.body.payload)) stripped.png = jobPngUrl(job.id);
  return stripped;
}

export interface Coordinator {
  server: Server<SocketData>;
  port: number;
  url: string;
  store: Store;
  snapshot(): Snapshot;
  taskView(id: string): TaskView | null;
  stop(): void;
}

export function startCoordinator(opts: CoordinatorOptions): Coordinator {
  const timing: Timing = { ...DEFAULT_TIMING, ...opts.timing, leaseMs: { ...DEFAULT_TIMING.leaseMs, ...opts.timing?.leaseMs } };
  const log = opts.log ?? ((line: string) => console.log(`${clock()} ${line}`));
  const store = openStore(opts.dbPath);
  const ledger = store.ledger;

  const devices = new Map<string, Device>();
  const tasks = new Map<string, Task>();
  const jobs = new Map<string, Job>();
  const leases = new Map<string, { job: Job; attempt: Attempt }>();
  const dashes = new Set<ServerWebSocket<SocketData>>();
  const kernelCache = new Map<string, Promise<{ ok: true; msl: string } | { ok: false; error: string }>>();

  for (const t of store.recentTasks(20)) {
    if (t.state !== "done" && t.state !== "failed") {
      t.state = "failed";
      t.error = t.error ?? "coordinator restarted while the task was running";
      store.saveTask(t);
    }
  }
  const historicTasks = store.recentTasks(20).map((t) => ({
    ...t,
    jobs: t.jobs.map((j) => {
      const r = j.result as GpuResult | undefined;
      if (j.kind === "gpu" && r && typeof r === "object" && typeof r.b64 === "string") {
        return { ...j, result: { bytes: base64ByteLength(r.b64), url: jobResultUrl(j.id) } };
      }
      return j;
    }),
  }));

  if (opts.seedWalletMicros && opts.seedWalletMicros > 0 && store.ledgerCount(REQUESTER_ACCOUNT) === 0) {
    ledger.credit(REQUESTER_ACCOUNT, Math.floor(opts.seedWalletMicros), "topup", "seed", "initial demo credit");
    log(`wallet seeded ${REQUESTER_ACCOUNT} with ${fmtUsd(opts.seedWalletMicros)}`);
  }

  function checkKernel(wgsl: string) {
    let p = kernelCache.get(wgsl);
    if (!p) {
      p = Promise.resolve().then(() => opts.toolchain.check(wgsl)).catch((e: unknown) => ({ ok: false as const, error: `toolchain error: ${String((e as Error)?.message ?? e)}` }));
      kernelCache.set(wgsl, p);
    }
    return p;
  }

  const billing = opts.createBilling({
    ledger,
    publicUrl: opts.publicUrl,
    requesterAccount: REQUESTER_ACCOUNT,
    onTopup(amountMicros) {
      log(`topup ${fmtUsd(amountMicros)} -> wallet ${fmtUsd(ledger.balance(REQUESTER_ACCOUNT))}`);
      emit({ type: "topup", amountMicros });
    },
  });

  function noteTask(taskId: string, text: string) {
    const task = tasks.get(taskId);
    if (!task || task.state === "done" || task.state === "failed") return;
    task.notes.push({ t: Date.now(), text });
    log(`task ${taskId} note: ${text.length > 140 ? `${text.slice(0, 137)}...` : text}`);
    emit({ type: "task.note", taskId, text });
    persistTask(task);
  }

  const orchestrator = opts.createOrchestrator({
    search: (query, limit) => opts.web.search(query, Math.max(1, Math.min(20, limit ?? 6))),
    note: noteTask,
    spent(taskId, micros) {
      const task = tasks.get(taskId);
      if (!task || !Number.isFinite(micros)) return;
      task.cost.orchestratorMicros += Math.round(micros);
      changed();
    },
    async checkKernel(wgsl) {
      const r = await checkKernel(wgsl);
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    },
  });

  let dirty = false;
  let snapshotTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSnapshotAt = 0;

  function changed() {
    dirty = true;
    if (snapshotTimer) return;
    const wait = Math.max(0, timing.snapshotMs - (Date.now() - lastSnapshotAt));
    snapshotTimer = setTimeout(flushSnapshot, wait);
  }

  const behind = new Set<ServerWebSocket<SocketData>>();

  function flushSnapshot() {
    snapshotTimer = null;
    if (!dirty && behind.size === 0) return;
    const everyone = dirty;
    dirty = false;
    const now = Date.now();
    lastSnapshotAt = now;
    for (const ws of behind) if (!dashes.has(ws)) behind.delete(ws);
    if (dashes.size === 0) return;
    const msg = JSON.stringify({ t: "snapshot", state: snapshot() } satisfies ServerToDash);
    let nextRemoteIn = Infinity;
    for (const ws of everyone ? [...dashes] : [...behind]) {
      const data = ws.data as { remote?: boolean; lastSentAt?: number };
      const wait = data.remote ? (data.lastSentAt ?? 0) + DASH_REMOTE_MIN_MS - now : 0;
      if (wait > 0) {
        behind.add(ws);
        nextRemoteIn = Math.min(nextRemoteIn, wait);
      } else if (ws.getBufferedAmount() > DASH_BACKLOG_BYTES) behind.add(ws);
      else {
        behind.delete(ws);
        data.lastSentAt = now;
        ws.send(msg);
      }
    }
    if (behind.size > 0 && !snapshotTimer) snapshotTimer = setTimeout(flushSnapshot, Math.max(timing.snapshotMs, Math.min(nextRemoteIn, DASH_REMOTE_MIN_MS)));
  }

  function emit(event: DashEvent) {
    const msg = JSON.stringify({ t: "event", event } satisfies ServerToDash);
    for (const ws of dashes) ws.send(msg);
    changed();
  }

  function persistTask(task: Task) {
    store.saveTask(taskView(task));
  }

  function persistDevice(d: Device) {
    store.saveDevice({
      id: d.id,
      owner: d.owner,
      caps: d.caps,
      earnedMicros: d.earnedMicros,
      jobsAccepted: d.jobsAccepted,
      jobsRejected: d.jobsRejected,
      reputation: d.reputation,
      joinedAt: d.joinedAt,
    });
  }

  function attemptView(a: Attempt): AttemptView {
    const v: AttemptView = { leaseId: a.viewId, deviceId: a.deviceId, state: a.state, startedAt: a.startedAt };
    if (a.note) v.note = a.note;
    if (a.metrics) v.metrics = a.metrics;
    if (a.backup) v.backup = a.backup;
    return v;
  }

  function jobView(job: Job): JobView {
    const v: JobView = {
      id: job.id,
      taskId: job.taskId,
      key: job.key,
      kind: job.body.kind,
      title: job.title,
      round: job.round,
      state: job.state,
      requires: job.requires,
      priceMicros: job.priceMicros,
      attempts: job.attempts.map(attemptView),
    };
    if (job.result !== undefined) v.result = publicResult(job);
    if (job.verification) v.verification = job.verification;
    return v;
  }

  function taskView(task: Task): TaskView {
    const v: TaskView = {
      id: task.id,
      prompt: task.prompt,
      state: task.state,
      notes: task.notes,
      jobs: task.jobs.map(jobView),
      cost: task.cost,
      createdAt: task.createdAt,
    };
    if (task.answer !== undefined) v.answer = task.answer;
    if (task.error !== undefined) v.error = task.error;
    if (task.finishedAt !== undefined) v.finishedAt = task.finishedAt;
    return v;
  }

  function deviceView(d: Device): DeviceView {
    const v: DeviceView = {
      id: d.id,
      owner: d.owner,
      caps: d.caps,
      status: d.status,
      online: d.online,
      earnedMicros: d.earnedMicros,
      jobsAccepted: d.jobsAccepted,
      jobsRejected: d.jobsRejected,
      reputation: Math.round(d.reputation * 1000) / 1000,
      joinedAt: d.joinedAt,
    };
    const leaseId = d.leaseId ?? (d.cloud ? d.cloud.leases.keys().next().value : undefined);
    const lease = leaseId ? leases.get(leaseId) : undefined;
    if (lease) v.currentJobId = lease.job.id;
    return v;
  }

  function taskSummary(v: TaskView): TaskView {
    const devicesUsed = new Set(v.jobs.flatMap((j) => j.attempts.filter((a) => a.state === "accepted").map((a) => a.deviceId)));
    const out: TaskView = {
      id: v.id,
      prompt: v.prompt,
      state: v.state,
      notes: [],
      jobs: [],
      cost: v.cost,
      createdAt: v.createdAt,
      summary: v.summary ?? { jobs: v.jobs.length, accepted: v.jobs.filter((j) => j.state === "accepted").length, devices: devicesUsed.size },
    };
    if (v.answer !== undefined) out.answer = headlineOf(v.answer) ?? "";
    if (v.error !== undefined) out.error = v.error.slice(0, 200);
    if (v.finishedAt !== undefined) out.finishedAt = v.finishedAt;
    return out;
  }

  function recentTaskEntries(): { createdAt: number; running: boolean; view: () => TaskView }[] {
    const live = [...tasks.values()].map((t) => ({ createdAt: t.createdAt, running: t.state !== "done" && t.state !== "failed", view: () => taskView(t) }));
    const older = historicTasks.filter((t) => !tasks.has(t.id)).map((t) => ({ createdAt: t.createdAt, running: false, view: () => t as TaskView }));
    return [...live, ...older].sort((a, b) => b.createdAt - a.createdAt);
  }

  function snapshot(): Snapshot {
    const allTasks: TaskView[] = [];
    let summaries = 0;
    recentTaskEntries().forEach((entry, i) => {
      if (i === 0 || entry.running) allTasks.push(entry.view());
      else if (summaries < SNAPSHOT_SUMMARIES) {
        summaries++;
        allTasks.push(taskSummary(entry.view()));
      }
    });
    const totals = store.ledgerTotals();
    let jobsAccepted = 0;
    let jobsRejected = 0;
    for (const d of devices.values()) {
      jobsAccepted += d.jobsAccepted;
      jobsRejected += d.jobsRejected;
    }
    return {
      now: Date.now(),
      publicUrl: opts.publicUrl,
      devices: [...devices.values()].sort((a, b) => Number(b.online) - Number(a.online) || a.joinedAt - b.joinedAt).map(deviceView),
      tasks: allTasks,
      wallet: { account: REQUESTER_ACCOUNT, balanceMicros: ledger.balance(REQUESTER_ACCOUNT) },
      ledger: store.ledgerRecent(SNAPSHOT_LEDGER),
      totals: { paidToProvidersMicros: totals.providerMicros, platformMicros: totals.platformMicros, jobsAccepted, jobsRejected },
    };
  }

  function poolSlim(): PoolSlim {
    const newest = recentTaskEntries()[0];
    if (!newest) return { now: Date.now(), task: null };
    const v = newest.view();
    const tiles = v.jobs
      .filter((j) => j.key.startsWith("img:"))
      .map((j) => ({ id: j.id, key: j.key, state: j.state, png: (j.result as { png?: string } | undefined)?.png ?? null }));
    const task: NonNullable<PoolSlim["task"]> = { id: v.id, state: v.state, createdAt: v.createdAt, headline: v.state === "done" ? headlineOf(v.answer) : null, tiles };
    if (v.finishedAt !== undefined) task.finishedAt = v.finishedAt;
    return { now: Date.now(), task };
  }

  function send(d: Device, msg: ServerToWorker): boolean {
    if (d.cloud) {
      if (msg.t === "cancel") d.cloud.leases.get(msg.leaseId)?.abort(new Error(msg.reason));
      return d.online;
    }
    if (!d.ws || !d.online) return false;
    try {
      const r = d.ws.send(JSON.stringify(msg));
      return r !== 0;
    } catch {
      return false;
    }
  }

  function poolCounts() {
    let llmMedium = 0;
    let llmSmall = 0;
    let gpu = 0;
    for (const d of devices.values()) {
      if (!d.online || d.status.state === "away") continue;
      if (d.caps.llm?.tier === "medium") llmMedium++;
      if (d.caps.llm?.tier === "small") llmSmall++;
      if (d.caps.gpu) gpu++;
    }
    return { llmMedium, llmSmall, gpu };
  }

  function activeAttempts(job: Job): Attempt[] {
    return job.attempts.filter((a) => a.state === "running" || a.state === "submitted");
  }

  function refreshJobState(job: Job) {
    if (job.state === "accepted" || job.state === "failed") return;
    const running = job.attempts.some((a) => a.state === "running");
    const submitted = job.attempts.some((a) => a.state === "submitted");
    const prev = job.state;
    job.state = submitted ? "verifying" : running ? "running" : "queued";
    if (job.state === "queued" && prev !== "queued") job.waitingSince = Date.now();
  }

  function releaseDevice(attempt: Attempt) {
    const d = devices.get(attempt.deviceId);
    if (d && d.leaseId === attempt.leaseId) d.leaseId = undefined;
    const control = d?.cloud?.leases.get(attempt.leaseId);
    if (d?.cloud && control) {
      if (attempt.state !== "submitted" && attempt.state !== "accepted") control.abort(new Error(attempt.note ?? "lease ended"));
      d.cloud.leases.delete(attempt.leaseId);
      d.status = { ...d.status, state: d.cloud.leases.size > 0 ? "busy" : "idle" };
      changed();
    }
  }

  function isFree(d: Device): boolean {
    if (d.cloud) return d.cloud.leases.size < d.cloud.runner.capacity;
    return !d.leaseId;
  }

  function finishLease(attempt: Attempt) {
    releaseDevice(attempt);
  }

  function failJob(job: Job, detail: string) {
    if (job.state === "accepted" || job.state === "failed") return;
    for (const a of job.attempts) {
      if (a.state === "running" || a.state === "submitted") {
        if (a.state === "running") {
          const d = devices.get(a.deviceId);
          if (d) send(d, { t: "cancel", leaseId: a.leaseId, reason: "job failed" });
        }
        a.state = "lost";
        a.note = "cancelled: job failed";
        finishLease(a);
      }
    }
    job.state = "failed";
    job.verification = { method: job.body.kind === "gpu" ? "redundancy" : "evidence", ok: false, detail };
    if (job.result === undefined) job.result = { error: detail };
    log(`job ${job.id} "${job.title}" FAILED: ${detail}`);
    changed();
    afterJobSettled(job);
  }

  function noteFailure(job: Job) {
    job.failures++;
    const gpuExhausted = job.body.kind === "gpu" && job.attempts.length >= MAX_GPU_ATTEMPTS && activeAttempts(job).length === 0;
    if (job.failures >= MAX_FAILED_ATTEMPTS || gpuExhausted) {
      failJob(job, `${job.failures} failed attempts`);
      return true;
    }
    return false;
  }

  function loseAttempt(job: Job, attempt: Attempt, reason: string, notifyDevice: boolean) {
    if (attempt.state !== "running" && attempt.state !== "submitted") return;
    attempt.state = "lost";
    attempt.note = reason;
    finishLease(attempt);
    const d = devices.get(attempt.deviceId);
    if (notifyDevice && d) send(d, { t: "cancel", leaseId: attempt.leaseId, reason });
    log(`lease ${attempt.leaseId} LOST on ${attempt.deviceId} (${reason}); job ${job.id} "${job.title}" goes back to the queue`);
    emit({ type: "job.lost", jobId: job.id, deviceId: attempt.deviceId, reason });
    if (!noteFailure(job)) {
      refreshJobState(job);
      evaluateGpu(job);
      schedule();
    }
  }

  function rejectAttempt(job: Job, attempt: Attempt, detail: string) {
    attempt.state = "rejected";
    attempt.note = detail;
    finishLease(attempt);
    const d = devices.get(attempt.deviceId);
    if (d) {
      d.jobsRejected++;
      d.reputation = isCloudDevice(d) ? 1 : Math.max(0.05, d.reputation * 0.6);
      persistDevice(d);
      send(d, { t: "settled", leaseId: attempt.leaseId, accepted: false, paidMicros: 0, earnedMicros: d.earnedMicros, detail });
    }
    log(`job ${job.id} "${job.title}" REJECTED result from ${attempt.deviceId}: ${detail}`);
    emit({ type: "job.rejected", jobId: job.id, deviceId: attempt.deviceId, detail });
  }

  function acceptJob(job: Job, winners: Attempt[], method: "redundancy" | "evidence", detail: string, result: unknown) {
    if (job.state === "accepted" || job.state === "failed") return;
    const task = tasks.get(job.taskId);
    const onCloud = winners.some((a) => {
      const d = devices.get(a.deviceId);
      return !!d && isCloudDevice(d);
    });
    let shares: Micros[];
    if (job.body.kind === "gpu") {
      const gpu = priceGpuAttempts(winners.length);
      job.priceMicros = gpu.priceMicros;
      shares = winners.map(() => gpu.perProvider);
    } else {
      job.priceMicros = onCloud ? priceCloudJob(job.body) : priceJob(job.body);
      const { perProvider } = splitPrice(job.priceMicros, winners.length);
      shares = winners.map(() => perProvider);
    }
    const providerTotal = shares.reduce((s, x) => s + x, 0);
    const platform = job.priceMicros - providerTotal;
    ledger.credit(REQUESTER_ACCOUNT, -job.priceMicros, "job_charge", job.id, job.title);
    if (platform > 0) ledger.credit(PLATFORM_ACCOUNT, platform, "platform_fee", job.id, job.title);
    winners.forEach((a, i) => {
      if (shares[i] > 0) ledger.credit(deviceAccount(a.deviceId), shares[i], "provider_earn", job.id, `${job.title} (${a.leaseId})`);
    });
    try {
      billing.onCharge(REQUESTER_ACCOUNT, job.priceMicros, job.id);
    } catch (e) {
      log(`billing.onCharge failed for ${job.id}: ${String((e as Error)?.message ?? e)}`);
    }
    job.state = "accepted";
    job.result = result;
    try {
      const dims = job.body.kind === "gpu" ? tileDims(job.body.payload) : null;
      store.saveJobResult(job.id, JSON.stringify(dims && result && typeof result === "object" ? { ...(result as object), ...dims } : result));
    } catch (e) {
      log(`could not persist result of ${job.id}: ${String((e as Error)?.message ?? e)}`);
    }
    job.verification = { method, ok: true, detail };
    const settledAt = Date.now();
    for (const a of job.attempts) {
      if (a.state === "running") {
        const d = devices.get(a.deviceId);
        if (d) send(d, { t: "cancel", leaseId: a.leaseId, reason: FINISHED_ELSEWHERE });
        a.state = "lost";
        a.note = FINISHED_ELSEWHERE;
        finishLease(a);
        const ranMs = settledAt - a.startedAt;
        recordPerf(a.deviceId, job, ranMs, true);
        if (a.backups && task) markStraggler(task, a.deviceId, job.body.kind);
        log(`lease ${a.leaseId} on ${a.deviceId} cancelled after ${ranMs}ms: ${FINISHED_ELSEWHERE} (unpaid, no penalty)`);
        emit({ type: "job.lost", jobId: job.id, deviceId: a.deviceId, reason: FINISHED_ELSEWHERE });
      }
    }
    for (const [i, a] of winners.entries()) {
      const perProvider = shares[i];
      a.state = "accepted";
      a.paidMicros = perProvider;
      finishLease(a);
      const d = devices.get(a.deviceId);
      if (d) {
        d.earnedMicros += perProvider;
        d.jobsAccepted++;
        d.reputation = isCloudDevice(d) ? 1 : Math.min(1, d.reputation + (1 - d.reputation) * 0.15);
        persistDevice(d);
        send(d, { t: "settled", leaseId: a.leaseId, accepted: true, paidMicros: perProvider, earnedMicros: d.earnedMicros, detail });
      }
      if (task) {
        task.cost.frontierEquivMicros += frontierEquivMicros(a.metrics?.tokensIn ?? 0, a.metrics?.tokensOut ?? 0);
      }
      emit({ type: "job.accepted", jobId: job.id, deviceId: a.deviceId, detail });
      if (perProvider > 0) emit({ type: "paid", deviceId: a.deviceId, amountMicros: perProvider, jobId: job.id });
    }
    if (task) {
      task.cost.providerMicros += providerTotal;
      task.cost.platformMicros += platform;
    }
    log(
      `job ${job.id} "${job.title}" ACCEPTED (${detail}); charged ${fmtUsd(job.priceMicros)}, paid ${winners
        .map((w, i) => `${w.deviceId} ${fmtUsd(shares[i])}${job.body.kind === "gpu" ? ` for ${w.metrics?.ms ?? 0}ms` : ""}`)
        .join(", ")}, platform ${fmtUsd(platform)}`,
    );
    afterJobSettled(job);
  }

  function afterJobSettled(job: Job) {
    const task = tasks.get(job.taskId);
    if (task) {
      persistTask(task);
      const open = task.jobs.some((j) => j.round === task.round && j.state !== "accepted" && j.state !== "failed");
      if (!open && task.roundWaiter) {
        const w = task.roundWaiter;
        task.roundWaiter = undefined;
        w();
      } else if (open) dropOptionalSoon(task);
    }
    changed();
    schedule();
  }

  function dropOptionalSoon(task: Task) {
    const open = task.jobs.filter((j) => j.round === task.round && j.state !== "accepted" && j.state !== "failed");
    if (!open.length || open.some((j) => !j.key.startsWith("opt-")) || task.optionalTimer) return;
    const round = task.round;
    task.optionalTimer = setTimeout(() => {
      task.optionalTimer = undefined;
      for (const j of task.jobs) if (j.round === round && j.key.startsWith("opt-")) failJob(j, "optional read dropped: the round's other jobs had finished");
    }, 2000);
  }

  function evaluateGpu(job: Job) {
    if (job.body.kind !== "gpu" || job.state === "accepted" || job.state === "failed") return;
    const payload = job.body.payload;
    const submitted = job.attempts.filter((a) => a.state === "submitted");
    if (submitted.length >= 2) {
      const weight = (group: Attempt[]) => group.reduce((sum, a) => sum + (devices.get(a.deviceId)?.reputation ?? 0.5), 0);
      let best: Attempt[] = [];
      let bestWeight = -1;
      for (const s of submitted) {
        const group = submitted.filter((t) => t === s || gpuAgree(s.result as GpuResult, t.result as GpuResult, payload));
        const w = weight(group);
        if (group.length > 1 && (w > bestWeight || (w === bestWeight && group.length > best.length))) {
          best = group;
          bestWeight = w;
        }
      }
      const outvoted = submitted.filter((s) => !best.includes(s));
      if (best.length >= 2 && bestWeight > weight(outvoted)) {
        const losers = outvoted;
        for (const l of losers) {
          rejectAttempt(job, l, `disagreed with ${best.length} matching devices (${best.map((b) => b.deviceId).join(", ")})`);
        }
        const detail =
          losers.length > 0
            ? `${best.length} of ${submitted.length} devices agree; ${losers.map((l) => l.deviceId).join(", ")} rejected`
            : `2 devices agree within tolerance ${payload.tolerance}`;
        acceptJob(job, best, "redundancy", detail, best[0].result);
        return;
      }
      const running = job.attempts.some((a) => a.state === "running");
      const tieBreakers = [...devices.values()].filter(
        (d) => d.online && d.status.state !== "away" && canRun(d.caps, job.requires) && !job.attempts.some((a) => a.deviceId === d.id),
      );
      const budgetLeft = job.attempts.filter((a) => a.state !== "lost").length < MAX_GPU_ATTEMPTS;
      if (!running && (tieBreakers.length === 0 || !budgetLeft)) {
        if (!job.soloSince) job.soloSince = Date.now();
        if (Date.now() - job.soloSince >= timing.soloAcceptMs) {
          for (const s of submitted) rejectAttempt(job, s, "results disagree and no tie-breaking device was available");
          failJob(job, `${submitted.length} devices disagree and no tie-breaking device was available`);
        }
        return;
      }
      if (job.disagreementsLogged !== submitted.length) {
        job.disagreementsLogged = submitted.length;
        log(`job ${job.id} "${job.title}": ${submitted.length} results disagree, sending to another device`);
      }
      job.soloSince = undefined;
      return;
    }
    if (submitted.length === 1 && !job.attempts.some((a) => a.state === "running")) {
      const others = [...devices.values()].filter(
        (d) => d.online && d.status.state !== "away" && canRun(d.caps, job.requires) && !job.attempts.some((a) => a.deviceId === d.id),
      );
      if (others.length === 0) {
        if (!job.soloSince) job.soloSince = Date.now();
        if (Date.now() - job.soloSince >= timing.soloAcceptMs) {
          const only = submitted[0];
          acceptJob(
            job,
            [only],
            "redundancy",
            `accepted on reputation (${only.deviceId}, ${devices.get(only.deviceId)?.reputation.toFixed(2) ?? "?"}): no second device was available`,
            only.result,
          );
        }
        return;
      }
      job.soloSince = undefined;
    }
  }

  function wantedAttempts(job: Job): number {
    if (job.state === "accepted" || job.state === "failed") return 0;
    const running = job.attempts.filter((a) => a.state === "running").length;
    const submitted = job.attempts.filter((a) => a.state === "submitted").length;
    if (job.body.kind !== "gpu") return running + submitted > 0 ? 0 : 1;
    const required = submitted <= 1 ? 2 : submitted + 1;
    const budget = MAX_GPU_ATTEMPTS - job.attempts.filter((a) => a.state !== "lost").length;
    return Math.max(0, Math.min(required - submitted - running, budget));
  }

  function eligibleDevices(job: Job): Device[] {
    const excluded = new Set<string>();
    for (const a of job.attempts) {
      if (job.body.kind === "gpu") excluded.add(a.deviceId);
      else if (a.state !== "lost") excluded.add(a.deviceId);
    }
    return [...devices.values()].filter(
      (d) => d.online && isFree(d) && d.status.state !== "away" && canRun(d.caps, job.requires) && !excluded.has(d.id),
    );
  }

  const cloudAfterMs = Math.max(0, opts.cloudAfterMs ?? DEFAULT_CLOUD_AFTER_MS);
  const envBackupMs = Number(process.env.BACKUP_AFTER_MS);
  const backupAfterMs = Math.max(0, opts.backupAfterMs ?? (Number.isFinite(envBackupMs) && envBackupMs > 0 ? envBackupMs : DEFAULT_BACKUP_AFTER_MS));
  const gpuBackupMinMs = Math.max(0, opts.gpuBackupMinMs ?? DEFAULT_GPU_BACKUP_MIN_MS);

  const perf = new Map<string, Map<string, number>>();
  const backupTimers = new Set<ReturnType<typeof setTimeout>>();

  function armBackupTimer(job: Job, attempt: Attempt) {
    const delay = job.body.kind === "gpu" ? gpuBackupThresholdMs(job) : backupAfterMs;
    const timer = setTimeout(() => {
      backupTimers.delete(timer);
      if (attempt.state === "running") dispatchBackups(Date.now());
    }, delay + 5);
    backupTimers.add(timer);
  }

  function recordPerf(deviceId: string, job: Job, wallMs: number, lowerBound = false) {
    if (!Number.isFinite(wallMs) || wallMs <= 0) return;
    let mine = perf.get(deviceId);
    if (!mine) perf.set(deviceId, (mine = new Map()));
    const value = wallMs / workUnits(job.body);
    const prev = mine.get(job.perfKey);
    mine.set(job.perfKey, prev === undefined ? value : lowerBound ? Math.max(prev, value) : prev * 0.5 + value * 0.5);
  }

  function estimateMs(d: Device, job: Job): number | undefined {
    const own = perf.get(d.id)?.get(job.perfKey);
    if (own !== undefined) return own * workUnits(job.body);
    if (job.body.kind !== "gpu" || !d.caps.gpu?.score) return undefined;
    const scaled: number[] = [];
    for (const [id, mine] of perf) {
      const v = mine.get(job.perfKey);
      const score = devices.get(id)?.caps.gpu?.score;
      if (v !== undefined && score) scaled.push(v * score);
    }
    return scaled.length ? (median(scaled) / d.caps.gpu.score) * workUnits(job.body) : undefined;
  }

  function markStraggler(task: Task, deviceId: string, kind: JobKind) {
    let kinds = task.stragglers.get(deviceId);
    if (!kinds) task.stragglers.set(deviceId, (kinds = new Set()));
    if (kinds.has(kind)) return;
    kinds.add(kind);
    log(`device ${deviceId} straggled on a ${kind} job of task ${task.id}: other devices take its ${kind} jobs for the rest of the task`);
  }

  function isStraggler(task: Task | undefined, deviceId: string, kind: JobKind): boolean {
    return !!task?.stragglers.get(deviceId)?.has(kind);
  }

  function fastest(candidates: Device[], job: Job): Device | null {
    let best: Device | null = null;
    let bestEst = Infinity;
    for (const d of candidates) {
      const est = estimateMs(d, job);
      if (est !== undefined && est < bestEst) {
        best = d;
        bestEst = est;
      }
    }
    if (best) return best;
    let bestSpeed = -Infinity;
    for (const d of candidates) {
      const speed = speedFor(d.caps, job.body.kind) * (0.3 + d.reputation);
      if (speed > bestSpeed) {
        best = d;
        bestSpeed = speed;
      }
    }
    return best;
  }

  function gpuBackupThresholdMs(job: Job): number {
    const durations: number[] = [];
    for (const j of tasks.get(job.taskId)?.jobs ?? []) {
      if (j.body.kind !== "gpu") continue;
      for (const a of j.attempts) if ((a.state === "accepted" || a.state === "submitted") && a.finishedAt) durations.push(a.finishedAt - a.startedAt);
    }
    return Math.max(gpuBackupMinMs, durations.length ? GPU_BACKUP_MEDIAN_FACTOR * median(durations) : 0);
  }

  function dispatchBackups(now: number) {
    for (const job of jobs.values()) {
      if (job.state === "accepted" || job.state === "failed") continue;
      const running = job.attempts.filter((a) => a.state === "running");
      if (running.length === 0) continue;
      const gpu = job.body.kind === "gpu";
      if (gpu) {
        if (running.length >= MAX_RUNNING_GPU_ATTEMPTS) continue;
        if (job.attempts.filter((a) => a.state !== "lost").length >= MAX_GPU_ATTEMPTS) continue;
      } else if (running.length !== 1) continue;
      const threshold = gpu ? gpuBackupThresholdMs(job) : backupAfterMs;
      const slow = running.find((a) => {
        const d = devices.get(a.deviceId);
        if (!d || (!gpu && isCloudDevice(d))) return false;
        return now - a.startedAt >= threshold * (1 + (a.backups ?? 0));
      });
      if (!slow) continue;
      const task = tasks.get(job.taskId);
      const eligible = eligibleDevices(job);
      const cloud = gpu ? [] : eligible.filter(isCloudDevice);
      const pool = eligible.filter((d) => !isCloudDevice(d));
      const fresh = pool.filter((d) => !isStraggler(task, d.id, job.body.kind));
      const target = cloud[0] ?? fastest(fresh.length > 0 || hasNonStragglerCapable(job, task) ? fresh : pool, job);
      if (!target) continue;
      slow.backups = (slow.backups ?? 0) + 1;
      const ranS = ((now - slow.startedAt) / 1000).toFixed(1);
      const why = `backup for ${slow.deviceId} after ${ranS}s`;
      log(`job ${job.id} "${job.title}" BACKUP: ${slow.deviceId} has run it for ${ranS}s (threshold ${(threshold / 1000).toFixed(1)}s); also sending it to ${target.id}`);
      assign(job, target, why);
    }
  }

  function firstPieceDevice(job: Job, task: Task, candidates: Device[]): Device | null {
    if (job.body.kind !== "gpu" || !tileDims(job.body.payload)) return null;
    let newest: Device | null = null;
    for (const d of candidates) {
      if ((task.tilesPerDevice.get(d.id) ?? 0) > 0) continue;
      if (!newest || d.joinedAt > newest.joinedAt) newest = d;
    }
    return newest;
  }

  function hasNonStragglerCapable(job: Job, task: Task | undefined): boolean {
    for (const d of devices.values()) {
      if (!d.online || d.cloud || d.status.state === "away" || !canRun(d.caps, job.requires)) continue;
      if (isStraggler(task, d.id, job.body.kind)) continue;
      if (job.attempts.some((a) => a.deviceId === d.id && (job.body.kind === "gpu" || a.state !== "lost"))) continue;
      return true;
    }
    return false;
  }

  function tailOfRound(task: Task, round: number): boolean {
    let wanted = 0;
    let total = 0;
    for (const j of task.jobs) {
      if (j.round !== round) continue;
      total += j.body.kind === "gpu" ? 2 : 1;
      wanted += wantedAttempts(j);
    }
    return wanted <= Math.max(2, Math.ceil(total * 0.15));
  }

  function fasterBusyDevice(job: Job, bestIdleMs: number, now: number): { d: Device; ms: number } | null {
    let found: { d: Device; ms: number } | null = null;
    for (const d of devices.values()) {
      if (!d.online || d.cloud || d.status.state === "away" || !d.leaseId || !canRun(d.caps, job.requires)) continue;
      if (job.attempts.some((a) => a.deviceId === d.id)) continue;
      if (isStraggler(tasks.get(job.taskId), d.id, job.body.kind)) continue;
      const lease = leases.get(d.leaseId);
      if (!lease) continue;
      const current = estimateMs(d, lease.job);
      const next = estimateMs(d, job);
      if (current === undefined || next === undefined) continue;
      const elapsed = now - lease.attempt.startedAt;
      if (elapsed >= current) continue;
      const ms = current - elapsed + next;
      if (ms < bestIdleMs / 2 && (!found || ms < found.ms)) found = { d, ms };
    }
    return found;
  }

  function cloudReason(job: Job, now: number): string | null {
    if (job.body.kind === "gpu") return null;
    const rejected = job.attempts.filter((a) => a.state === "rejected").length;
    if (rejected >= CLOUD_AFTER_REJECTIONS) return `rejected ${rejected} times on the pool`;
    const poolCapable = [...devices.values()].some(
      (d) =>
        !isCloudDevice(d) &&
        d.online &&
        d.status.state !== "away" &&
        canRun(d.caps, job.requires) &&
        !job.attempts.some((a) => a.deviceId === d.id && (job.body.kind === "gpu" || a.state !== "lost")),
    );
    if (!poolCapable) return "no capable pool device online";
    if (job.unservedSince !== undefined && now - job.unservedSince >= cloudAfterMs) {
      return `waited ${((now - job.unservedSince) / 1000).toFixed(1)}s for the pool`;
    }
    return null;
  }

  let scheduling = false;
  let scheduleAgain = false;

  function schedule() {
    if (scheduling) {
      scheduleAgain = true;
      return;
    }
    scheduling = true;
    try {
      do {
        scheduleAgain = false;
        scheduleOnce();
      } while (scheduleAgain);
    } finally {
      scheduling = false;
    }
  }

  function scheduleOnce() {
    const now = Date.now();
    const pending: Job[] = [];
    for (const j of jobs.values()) {
      if (j.state !== "accepted" && j.state !== "failed" && wantedAttempts(j) > 0) pending.push(j);
      else j.unservedSince = undefined;
    }
    if (pending.length === 0) return;
    const pendingKinds = new Set(pending.map((j) => j.body.kind));
    const restrictiveness = (j: Job) => [...devices.values()].filter((d) => d.online && canRun(d.caps, j.requires)).length;
    pending.sort((a, b) => restrictiveness(a) - restrictiveness(b) || a.createdAt - b.createdAt);
    for (const job of pending) {
      let want = wantedAttempts(job);
      while (want > 0) {
        const task = tasks.get(job.taskId);
        const kind = job.body.kind;
        const eligible = eligibleDevices(job);
        const cloud = eligible.filter(isCloudDevice);
        const pool = eligible.filter((d) => !isCloudDevice(d));
        const fresh = pool.filter((d) => !isStraggler(task, d.id, kind));
        const poolCandidates = fresh.length > 0 || hasNonStragglerCapable(job, task) ? fresh : pool;
        const reason = cloud.length ? cloudReason(job, now) : null;
        const candidates = reason ? cloud : poolCandidates;
        if (candidates.length === 0) break;
        if (reason) log(`job ${job.id} "${job.title}" goes to the guaranteed tier: ${reason}`);
        let best: Device | null = !reason && task ? firstPieceDevice(job, task, candidates) : null;
        if (best) {
          log(`job ${job.id} "${job.title}": first piece of the picture for ${best.id}`);
        } else if (!reason && task && tailOfRound(task, job.round)) {
          best = fastest(candidates, job);
          const bestMs = best ? estimateMs(best, job) : undefined;
          if (best && bestMs !== undefined && kind === "gpu") {
            const busy = fasterBusyDevice(job, bestMs, now);
            if (busy) {
              job.deferSince ??= now;
              if (now - job.deferSince < TAIL_DEFER_MAX_MS) {
                if (!job.deferLogged) {
                  job.deferLogged = true;
                  log(`job ${job.id} "${job.title}": holding it for ${busy.d.id} (about ${Math.round(busy.ms)}ms) rather than ${best.id} (about ${Math.round(bestMs)}ms)`);
                }
                break;
              }
            }
          }
        } else {
          const maxSpeed = Math.max(...candidates.map((d) => speedFor(d.caps, kind)));
          let bestScore = -Infinity;
          for (const d of candidates) {
            const speed = speedFor(d.caps, kind) / maxSpeed;
            const used = task?.assignedPerDevice.get(d.id) ?? 0;
            let versatility = 0;
            if (kind === "gpu" && d.caps.llm) {
              if (pendingKinds.has("read")) versatility++;
              if (pendingKinds.has("research") && d.caps.llm.tier === "medium") versatility++;
            }
            const score = (0.35 + 0.65 * speed) * (0.3 + d.reputation) / (1 + 1.5 * used) / (1 + 0.75 * versatility);
            if (score > bestScore) {
              bestScore = score;
              best = d;
            }
          }
        }
        if (!best) break;
        job.deferSince = undefined;
        assign(job, best);
        want--;
      }
      if (want > 0 && wantedAttempts(job) > 0) job.unservedSince ??= now;
      else job.unservedSince = undefined;
    }
  }

  const kernelSources = new Map<string, { wgsl: string; msl?: string }>();

  function kernelHash(wgsl: string): string {
    return new Bun.CryptoHasher("sha256").update(wgsl).digest("hex").slice(0, 32);
  }

  function gpuPayloadFor(d: Device, p: GpuPayload): GpuPayload {
    const native = d.caps.kind === "mac" || d.caps.kind === "iphone" || d.caps.kind === "ipad";
    const out: GpuPayload = { ...p };
    if (native) out.wgsl = "";
    else delete out.msl;
    if (d.kernelCache && p.kernel) {
      d.kernelsSent ??= new Set();
      if (d.kernelsSent.has(p.kernel)) {
        out.wgsl = "";
        delete out.msl;
      } else d.kernelsSent.add(p.kernel);
    }
    return out;
  }

  function assign(job: Job, d: Device, backup?: string) {
    const now = Date.now();
    const attempt: Attempt = {
      leaseId: newId("l"),
      viewId: newId("a"),
      deviceId: d.id,
      state: "running",
      startedAt: now,
      deadline: now + timing.leaseMs[job.body.kind],
      served: new Map(),
      webRequests: 0,
      paidMicros: 0,
    };
    if (backup) attempt.backup = backup;
    job.attempts.push(attempt);
    leases.set(attempt.leaseId, { job, attempt });
    if (d.cloud) {
      d.cloud.leases.set(attempt.leaseId, new AbortController());
      d.status = { ...d.status, state: "busy" };
    } else d.leaseId = attempt.leaseId;
    const task = tasks.get(job.taskId);
    if (task) {
      task.assignedPerDevice.set(d.id, (task.assignedPerDevice.get(d.id) ?? 0) + 1);
      if (job.body.kind === "gpu" && tileDims(job.body.payload)) task.tilesPerDevice.set(d.id, (task.tilesPerDevice.get(d.id) ?? 0) + 1);
    }
    refreshJobState(job);
    const body = job.body.kind === "gpu" ? { kind: "gpu" as const, payload: gpuPayloadFor(d, job.body.payload) } : job.body;
    const msg = { t: "assign", leaseId: attempt.leaseId, jobId: job.id, title: job.title, deadlineMs: attempt.deadline, ...body } as ServerToWorker;
    log(`job ${job.id} "${job.title}" -> ${d.id} (${d.caps.kind} ${d.caps.name}) lease ${attempt.leaseId}${backup ? ` (${backup})` : ""}`);
    emit(backup ? { type: "job.assigned", jobId: job.id, deviceId: d.id, reason: backup } : { type: "job.assigned", jobId: job.id, deviceId: d.id });
    if (d.cloud) runOnCloud(d, job, attempt);
    else if (!send(d, msg)) loseAttempt(job, attempt, "could not deliver assignment", false);
    else armBackupTimer(job, attempt);
  }

  function runOnCloud(d: Device, job: Job, attempt: Attempt) {
    const cloud = d.cloud;
    const control = cloud?.leases.get(attempt.leaseId);
    if (!cloud || !control) return;
    const lease = { job, attempt };
    const ctx: CloudJobContext = {
      taskId: job.taskId,
      leaseId: attempt.leaseId,
      deadline: attempt.deadline,
      signal: control.signal,
      search: (query, limit) => proxySearch(lease, query, limit),
      fetch: (url, maxChars) => proxyFetch(lease, url, maxChars),
      progress(note) {
        if (attempt.state !== "running") return;
        attempt.note = note.slice(0, 300);
        log(`progress ${d.id} ${job.id}: ${attempt.note.slice(0, 120)}`);
        changed();
      },
    };
    void Promise.resolve()
      .then(() => cloud.runner.run(job.body, ctx))
      .then(
        ({ result, metrics }) => receiveResult(d, attempt.leaseId, { ok: true, result, metrics }),
        (e: unknown) => {
          if (control.signal.aborted) return;
          receiveResult(d, attempt.leaseId, { ok: false, error: String((e as Error)?.message ?? e), metrics: { ms: Date.now() - attempt.startedAt } });
        },
      )
      .catch((e: unknown) => log(`cloud result handling failed for ${attempt.leaseId}: ${String((e as Error)?.stack ?? e)}`));
  }

  function validateSpec(spec: JobSpec): string | null {
    if (!spec || typeof spec !== "object") return "job spec is not an object";
    if (spec.kind === "gpu") {
      const p = spec.payload as GpuPayload;
      if (!p || typeof p !== "object") return "gpu job has no payload";
      if (typeof p.wgsl !== "string" || !p.wgsl.trim()) return "gpu job has no wgsl";
      return validateGpuPayload({ ...p, params: p.params ?? [], tolerance: p.tolerance == null ? 0 : Number(p.tolerance) });
    }
    if (spec.kind === "read") {
      const p = spec.payload as ReadPayload;
      if (!p || typeof p.url !== "string" || !/^https?:\/\//i.test(p.url)) return "read job needs an http(s) url";
      return null;
    }
    if (spec.kind === "research") {
      const p = spec.payload as ResearchPayload;
      if (!p || typeof p.question !== "string") return "research job needs a question";
      return null;
    }
    return `unknown job kind ${(spec as { kind?: string }).kind}`;
  }

  function normalizeBody(spec: JobSpec): JobBody {
    if (spec.kind === "gpu") {
      const p = spec.payload;
      return {
        kind: "gpu",
        payload: { wgsl: p.wgsl, n: p.n, words: p.words, params: p.params ?? [], reduce: p.reduce, tolerance: p.tolerance == null ? 0 : Number(p.tolerance) },
      };
    }
    if (spec.kind === "read") {
      const p = spec.payload;
      return {
        kind: "read",
        payload: { url: p.url, question: p.question ?? "", fields: p.fields ?? [], maxChars: p.maxChars || DEFAULT_FETCH_CHARS },
      };
    }
    const p = spec.payload;
    return {
      kind: "research",
      payload: { question: p.question, queries: p.queries?.length ? p.queries : [p.question], fields: p.fields ?? [], maxPages: p.maxPages || 3 },
    };
  }

  async function createJobs(task: Task, specs: JobSpec[], round: number) {
    const created: Job[] = [];
    const usedKeys = new Set(task.jobs.map((j) => j.key));
    for (const spec of specs) {
      const now = Date.now();
      const invalid = validateSpec(spec);
      const kind: JobKind = (["gpu", "read", "research"] as const).includes(spec?.kind) ? spec.kind : "read";
      let key = String(spec?.key ?? newId("k"));
      while (usedKeys.has(key)) key = `${key}'`;
      usedKeys.add(key);
      const body = invalid ? ({ kind, payload: (spec as { payload?: unknown })?.payload ?? {} } as JobBody) : normalizeBody(spec);
      const job: Job = {
        id: newId("j"),
        taskId: task.id,
        key,
        title: String(spec?.title ?? key),
        round,
        body,
        state: "queued",
        requires: requirementsFor(kind),
        priceMicros: invalid ? 0 : priceJob(body),
        attempts: [],
        failures: 0,
        createdAt: now,
        waitingSince: now,
        perfKey: perfKeyFor(body),
      };
      task.jobs.push(job);
      created.push(job);
      if (invalid) {
        jobs.set(job.id, job);
        failJob(job, `invalid job spec: ${invalid}`);
      }
    }
    await Promise.all(
      created
        .filter((j) => j.body.kind === "gpu" && j.state === "queued")
        .map(async (job) => {
          const payload = job.body.payload as GpuPayload;
          const checked = await checkKernel(payload.wgsl);
          if (checked.ok) {
            payload.msl = checked.msl;
            payload.kernel = kernelHash(payload.wgsl);
            kernelSources.set(payload.kernel, { wgsl: payload.wgsl, msl: checked.msl });
          }
          else {
            jobs.set(job.id, job);
            failJob(job, `kernel rejected: ${checked.error}`);
          }
        }),
    );
    for (const job of created) {
      if (job.state === "failed") continue;
      jobs.set(job.id, job);
      log(`job ${job.id} created: ${job.body.kind} "${job.title}" price ${fmtUsd(job.priceMicros)}`);
      if (job.body.kind === "read") prefetch((job.body.payload as ReadPayload).url, task.id);
    }
    changed();
    schedule();
  }

  function waitForRound(task: Task): Promise<void> {
    return new Promise((resolveRound) => {
      const round = task.round;
      const isOpen = (j: Job) => j.round === round && j.state !== "accepted" && j.state !== "failed";
      if (!task.jobs.some(isOpen)) return resolveRound();
      const allowed = task.jobs.some((j) => j.round === round && j.body.kind === "research") ? timing.roundResearchMs : timing.roundMs;
      const budget = Math.max(1_000, Math.min(allowed, task.createdAt + timing.taskMs - Date.now()));
      const roundTimer = setTimeout(() => {
        try {
          const seconds = Math.round(budget / 1000);
          for (const j of task.jobs.filter(isOpen)) {
            const submitted = j.attempts.filter((a) => a.state === "submitted");
            if (j.body.kind !== "gpu" || submitted.length !== 1) continue;
            const only = submitted[0]!;
            acceptJob(j, [only], "redundancy", `accepted on reputation (${only.deviceId}, ${devices.get(only.deviceId)?.reputation.toFixed(2) ?? "?"}): no second result within ${seconds} s`, only.result);
          }
          const late = task.jobs.filter(isOpen);
          if (!late.length) return;
          noteTask(task.id, `${late.length} job${late.length === 1 ? "" : "s"} did not finish within ${seconds} s: answering without ${late.length === 1 ? "it" : "them"}`);
          for (const j of late) failJob(j, `not finished within ${seconds}s: the round moved on without it`);
        } catch (e) {
          log(`round timer of task ${task.id} failed: ${String((e as Error)?.stack ?? e)}`);
        }
      }, budget);
      task.roundWaiter = () => {
        clearTimeout(roundTimer);
        resolveRound();
      };
      dropOptionalSoon(task);
    });
  }

  async function runTask(task: Task) {
    const deadline = task.createdAt + timing.taskMs;
    const overtime = () => {
      const checked = task.jobs.filter((j) => j.state === "accepted").length;
      return new Error(`no answer within ${Math.round((Date.now() - task.createdAt) / 1000)} s: ${checked} of ${task.jobs.length} jobs had been checked when the task was stopped`);
    };
    try {
      for (let round = 0; round <= MAX_ROUNDS; round++) {
        task.round = round;
        task.state = round === 0 ? "planning" : "synthesizing";
        changed();
        persistTask(task);
        log(`task ${task.id} step round ${round}`);
        const stepStarted = Date.now();
        let stepTimer: ReturnType<typeof setTimeout> | undefined;
        const stepBudget = Math.min(timing.stepTimeoutMs, Math.max(timing.stepFloorMs, deadline - Date.now()));
        const out = await Promise.race([
          Promise.resolve().then(() =>
            orchestrator.step({
              taskId: task.id,
              prompt: task.prompt,
              round,
              pool: poolCounts(),
              jobs: task.jobs.map(jobView),
            }),
          ),
          new Promise<never>((_, reject) => {
            stepTimer = setTimeout(() => reject(stepBudget < timing.stepTimeoutMs ? overtime() : new Error(`orchestrator step ${round} timed out after ${timing.stepTimeoutMs / 1000}s`)), stepBudget);
          }),
        ]).finally(() => clearTimeout(stepTimer));
        if (!out || typeof out !== "object") throw new Error("orchestrator returned nothing");
        log(`task ${task.id} step round ${round} answered in ${((Date.now() - stepStarted) / 1000).toFixed(1)}s: ${out.done ? "done" : `${Array.isArray(out.jobs) ? out.jobs.length : 0} job(s)`}`);
        if (out.done) {
          task.answer = out.answer;
          task.state = "done";
          task.finishedAt = Date.now();
          log(`task ${task.id} DONE in ${((task.finishedAt - task.createdAt) / 1000).toFixed(1)}s after ${round} round(s) of jobs`);
          persistTask(task);
          emit({ type: "task.done", taskId: task.id });
          return;
        }
        if (round >= MAX_ROUNDS) throw new Error(`orchestrator still planning after ${MAX_ROUNDS} rounds`);
        if (Date.now() >= deadline) throw overtime();
        const specs = Array.isArray(out.jobs) ? out.jobs : [];
        log(`task ${task.id} round ${round}: ${specs.length} job(s)`);
        task.state = "running";
        await createJobs(task, specs, round);
        await waitForRound(task);
      }
    } catch (e) {
      task.state = "failed";
      task.error = String((e as Error)?.message ?? e);
      task.finishedAt = Date.now();
      for (const j of task.jobs) if (j.state !== "accepted" && j.state !== "failed") failJob(j, "task failed");
      log(`task ${task.id} FAILED: ${task.error}`);
      persistTask(task);
      emit({ type: "task.done", taskId: task.id });
    }
  }

  function goOffline(d: Device, reason: string) {
    if (!d.online) return;
    d.online = false;
    const ws = d.ws;
    d.ws = undefined;
    log(`device ${d.id} offline (${reason})`);
    if (d.leaseId) {
      const lease = leases.get(d.leaseId);
      if (lease) loseAttempt(lease.job, lease.attempt, reason, false);
      d.leaseId = undefined;
    }
    emit({ type: "device.left", deviceId: d.id });
    try {
      ws?.close();
    } catch {}
    persistDevice(d);
    for (const j of jobs.values()) evaluateGpu(j);
    schedule();
  }

  function onWorkerMessage(ws: ServerWebSocket<SocketData>, msg: WorkerToServer) {
    const data = ws.data as { role: "worker"; deviceId?: string; deflate?: boolean };
    if (msg.t === "hello") {
      if (!msg.deviceId || !msg.caps) {
        ws.close(1008, "hello needs deviceId and caps");
        return;
      }
      if (msg.v !== PROTOCOL_VERSION) log(`device ${msg.deviceId} speaks protocol v${msg.v}, server is v${PROTOCOL_VERSION}`);
      if (devices.get(msg.deviceId)?.cloud) {
        ws.close(1008, "device id is reserved");
        return;
      }
      if (msg.caps.kind === "cloud") {
        log(`device ${msg.deviceId} claimed kind cloud over the worker socket; refused`);
        ws.close(1008, "kind cloud is reserved for the coordinator's own cloud tier");
        return;
      }
      let d = devices.get(msg.deviceId);
      if (!d) {
        const saved = store.loadDevice(msg.deviceId);
        d = {
          id: msg.deviceId,
          owner: msg.owner ?? "",
          caps: msg.caps,
          status: { state: "idle", charging: null, battery: null },
          online: false,
          earnedMicros: saved?.earnedMicros ?? 0,
          jobsAccepted: saved?.jobsAccepted ?? 0,
          jobsRejected: saved?.jobsRejected ?? 0,
          reputation: saved?.reputation ?? 0.9,
          joinedAt: saved?.joinedAt ?? Date.now(),
          lastSeen: Date.now(),
        };
        devices.set(d.id, d);
      }
      if (d.ws && d.ws !== ws) {
        const old = d.ws;
        d.ws = undefined;
        try {
          old.close(1000, "replaced by a new connection");
        } catch {}
      }
      if (d.leaseId) {
        const lease = leases.get(d.leaseId);
        if (lease) loseAttempt(lease.job, lease.attempt, "device reconnected", false);
        d.leaseId = undefined;
      }
      data.deviceId = d.id;
      d.ws = ws;
      d.online = true;
      d.owner = msg.owner ?? d.owner;
      d.caps = msg.caps;
      d.kernelCache = msg.kernelCache === true;
      d.kernelsSent = new Set();
      d.status = { state: msg.status?.state ?? "idle", charging: msg.status?.charging ?? null, battery: msg.status?.battery ?? null };
      d.lastSeen = Date.now();
      persistDevice(d);
      send(d, { t: "welcome", deviceId: d.id, earnedMicros: d.earnedMicros });
      const llm = d.caps.llm ? ` llm=${d.caps.llm.model}/${d.caps.llm.tier}@${d.caps.llm.tokPerSec}tok/s` : "";
      const gpu = d.caps.gpu ? ` gpu=${d.caps.gpu.name}/${d.caps.gpu.score}` : "";
      log(`device ${d.id} joined: ${d.caps.kind} "${d.caps.name}" owner=${d.owner}${llm}${gpu} earned=${fmtUsd(d.earnedMicros)} ws-deflate=${data.deflate ? "yes" : "no"}`);
      emit({ type: "device.joined", deviceId: d.id });
      for (const j of jobs.values()) evaluateGpu(j);
      schedule();
      return;
    }
    const d = data.deviceId ? devices.get(data.deviceId) : undefined;
    if (!d || d.ws !== ws) {
      if (msg.t !== "pong") ws.send(JSON.stringify({ t: "error", error: "send hello first" }));
      return;
    }
    d.lastSeen = Date.now();
    switch (msg.t) {
      case "pong":
        return;
      case "status": {
        const prev = d.status.state;
        d.status = { state: msg.status?.state ?? "idle", charging: msg.status?.charging ?? null, battery: msg.status?.battery ?? null };
        if (d.status.state === "away" && prev !== "away") {
          log(`device ${d.id} is away`);
          emit({ type: "device.away", deviceId: d.id });
          if (d.leaseId) {
            const lease = leases.get(d.leaseId);
            if (lease) loseAttempt(lease.job, lease.attempt, "device went away", true);
          }
        } else if (prev === "away" && d.status.state !== "away") {
          log(`device ${d.id} is back (${d.status.state})`);
        }
        changed();
        schedule();
        return;
      }
      case "progress": {
        const lease = leases.get(msg.leaseId);
        if (!lease || lease.attempt.deviceId !== d.id || lease.attempt.state !== "running") return;
        lease.attempt.note = String(msg.note ?? "").slice(0, 300);
        log(`progress ${d.id} ${lease.job.id}: ${lease.attempt.note.slice(0, 120)}`);
        changed();
        return;
      }
      case "result": {
        receiveResult(d, msg.leaseId, msg);
        return;
      }
    }
  }

  function receiveResult(
    d: Device,
    leaseId: string,
    msg: { ok: true; result: unknown; metrics: JobMetrics } | { ok: false; error: string; metrics?: JobMetrics },
  ) {
    const lease = leases.get(leaseId);
    if (!lease || lease.attempt.deviceId !== d.id) {
      log(`device ${d.id} sent a result for unknown lease ${leaseId}`);
      return;
    }
    const { job, attempt } = lease;
    if (attempt.state !== "running") {
      log(`late result from ${d.id} for lease ${leaseId} (${attempt.state}), ignored`);
      return;
    }
    const wallMs = Date.now() - attempt.startedAt;
    const metrics: JobMetrics = { ms: Number(msg.metrics?.ms) || wallMs };
    if (job.body.kind === "gpu") metrics.ms = Math.max(0, Math.min(Math.round(metrics.ms), wallMs));
    if (msg.metrics?.tokensIn != null) metrics.tokensIn = Number(msg.metrics.tokensIn) || 0;
    if (msg.metrics?.tokensOut != null) metrics.tokensOut = Number(msg.metrics.tokensOut) || 0;
    if (job.body.kind !== "gpu") metrics.webRequests = attempt.webRequests;
    if (d.cloud && msg.metrics) {
      const extra = msg.metrics as JobMetrics & { costMicros?: number; model?: string; llmCalls?: number; hedges?: number; retries?: number };
      Object.assign(metrics, {
        costMicros: Number(extra.costMicros) || 0,
        model: extra.model,
        llmCalls: extra.llmCalls,
        hedges: Number(extra.hedges) || 0,
        retries: Number(extra.retries) || 0,
      });
    }
    attempt.metrics = metrics;
    if (!msg.ok) {
      if (job.body.kind === "gpu" && job.body.payload.kernel && /unknown kernel/i.test(String(msg.error ?? ""))) d.kernelsSent?.delete(job.body.payload.kernel);
      loseAttempt(job, attempt, `device error: ${String(msg.error ?? "unknown").slice(0, 200)}`, false);
      return;
    }
    attempt.result = msg.result;
    attempt.state = "submitted";
    attempt.finishedAt = Date.now();
    if (!d.cloud) recordPerf(d.id, job, wallMs);
    finishLease(attempt);
    const cost = (metrics as { costMicros?: number }).costMicros;
    const packed = msg.result as GpuResult | undefined;
    const wire = job.body.kind === "gpu" && packed && typeof packed === "object" ? (typeof packed.z64 === "string" ? ` (z64 ${packed.z64.length} chars)` : typeof packed.b64 === "string" ? ` (b64 ${packed.b64.length} chars)` : "") : "";
    log(`result from ${d.id} for job ${job.id} "${job.title}" in ${metrics.ms}ms${wire}${cost !== undefined ? ` (Verda cost ${fmtUsd(cost)}, ${metrics.tokensIn ?? 0} in / ${metrics.tokensOut ?? 0} out tokens, ${(metrics as { hedges?: number }).hedges ?? 0} hedged, ${(metrics as { retries?: number }).retries ?? 0} retried)` : ""}`);
    verifySubmission(job, attempt);
    schedule();
  }

  function verifySubmission(job: Job, attempt: Attempt) {
    if (job.state === "accepted" || job.state === "failed") {
      attempt.state = "lost";
      attempt.note = "arrived after the job settled";
      return;
    }
    if (job.body.kind === "gpu") {
      const unpacked = unpackGpuResult(attempt.result, job.body.payload);
      if (unpacked.ok) attempt.result = unpacked.result;
      const shape = unpacked.ok ? gpuShapeError(attempt.result, job.body.payload) : unpacked.error;
      if (shape) {
        rejectAttempt(job, attempt, `malformed gpu result: ${shape}`);
        if (!noteFailure(job)) {
          refreshJobState(job);
          evaluateGpu(job);
        }
        changed();
        return;
      }
      refreshJobState(job);
      evaluateGpu(job);
      changed();
      return;
    }
    const fields = job.body.payload.fields ?? [];
    const verdict = verifyFinding(attempt.result, fields, attempt.served);
    if (verdict.ok) {
      acceptJob(job, [attempt], "evidence", verdict.detail, verdict.finding);
    } else {
      rejectAttempt(job, attempt, verdict.detail);
      job.verification = { method: "evidence", ok: false, detail: verdict.detail };
      if (!noteFailure(job)) refreshJobState(job);
      changed();
    }
  }

  function tick() {
    const now = Date.now();
    for (const d of devices.values()) {
      if (d.cloud) d.lastSeen = now;
      else if (d.online && now - d.lastSeen > timing.silenceMs) goOffline(d, `silent for ${Math.round((now - d.lastSeen) / 1000)}s`);
    }
    for (const { job, attempt } of [...leases.values()]) {
      if (attempt.state === "running" && now > attempt.deadline) loseAttempt(job, attempt, "lease deadline passed", true);
    }
    for (const [id, { attempt }] of leases) {
      if (attempt.state !== "running" && now - attempt.startedAt > 30 * 60_000) leases.delete(id);
    }
    dispatchBackups(now);
    for (const job of jobs.values()) {
      if (job.state === "accepted" || job.state === "failed") continue;
      evaluateGpu(job);
      if (job.state === "queued" && activeAttempts(job).length === 0) {
        const capable = [...devices.values()].filter((d) => d.online && d.status.state !== "away" && canRun(d.caps, job.requires));
        const untried = capable.some((d) => !job.attempts.some((a) => a.deviceId === d.id && (job.body.kind === "gpu" || a.state !== "lost")));
        if (untried) job.waitingSince = now;
        else if (capable.length === 0) {
          if (now - job.waitingSince > timing.noDeviceFailMs) failJob(job, `no capable device online for ${Math.round(timing.noDeviceFailMs / 1000)}s`);
        } else if (now - job.waitingSince > Math.min(timing.exhaustedFailMs, timing.noDeviceFailMs)) {
          failJob(job, `every capable device online already tried it (${job.attempts.length} attempts)`);
        }
      }
    }
    schedule();
  }

  for (const runner of opts.cloud ?? []) {
    const saved = store.loadDevice(runner.id);
    const d: Device = {
      id: runner.id,
      owner: runner.owner,
      caps: runner.caps(),
      status: { state: "idle", charging: true, battery: null },
      online: true,
      earnedMicros: saved?.earnedMicros ?? 0,
      jobsAccepted: saved?.jobsAccepted ?? 0,
      jobsRejected: saved?.jobsRejected ?? 0,
      reputation: 1,
      joinedAt: saved?.joinedAt ?? Date.now(),
      lastSeen: Date.now(),
      cloud: { runner, leases: new Map() },
    };
    devices.set(d.id, d);
    persistDevice(d);
    log(`device ${d.id} joined: cloud "${d.caps.name}" ${d.caps.platform}, up to ${runner.capacity} jobs at once, earned=${fmtUsd(d.earnedMicros)}`);
    emit({ type: "device.joined", deviceId: d.id });
  }

  const cloudCapsTimer = setInterval(() => {
    for (const d of devices.values()) {
      if (!d.cloud) continue;
      const next = d.cloud.runner.caps();
      if (JSON.stringify(next) !== JSON.stringify(d.caps)) {
        d.caps = next;
        changed();
      }
    }
  }, 2_000);

  let lastPing = 0;
  const tickTimer = setInterval(() => {
    try {
      tick();
    } catch (e) {
      log(`tick failed: ${String((e as Error)?.stack ?? e)}`);
    }
    const now = Date.now();
    if (now - lastPing >= timing.pingMs) {
      lastPing = now;
      for (const d of devices.values()) if (d.online) send(d, { t: "ping" });
    }
  }, timing.tickMs);

  function leaseFor(req: Request): { job: Job; attempt: Attempt } | Response {
    const leaseId = req.headers.get("x-lease") ?? "";
    const lease = leases.get(leaseId);
    if (!lease) return json({ error: "unknown lease" }, 403);
    if (lease.attempt.state !== "running") return json({ error: `lease is ${lease.attempt.state}` }, 403);
    return lease;
  }

  function prefetch(url: string, taskId: string) {
    const started = Date.now();
    opts.web.fetchPage(url, taskId).then(
      (page) => log(`prefetch ${urlKey(url).slice(0, 80)} -> ${page.text.length} chars in ${Date.now() - started}ms`),
      (e: Error) => log(`prefetch ${urlKey(url).slice(0, 80)} failed: ${e.message}`),
    );
  }

  function recordServed(attempt: Attempt, url: string, text: string) {
    const key = urlKey(url);
    const list = attempt.served.get(key);
    if (list) list.push(text);
    else attempt.served.set(key, [text]);
  }

  async function proxySearch(lease: { job: Job; attempt: Attempt }, query: string, limit: number): Promise<WebResult[]> {
    if (lease.attempt.state !== "running") throw new WebError(`lease is ${lease.attempt.state}`, 403, "lease_ended");
    lease.attempt.webRequests++;
    const started = Date.now();
    try {
      const results = await opts.web.search(query, limit, lease.job.taskId);
      for (const r of results) if (r.snippet) recordServed(lease.attempt, r.url, r.snippet);
      log(`k/search ${lease.attempt.deviceId} "${query}" -> ${results.length} results in ${Date.now() - started}ms`);
      return results;
    } catch (e) {
      log(`k/search ${lease.attempt.deviceId} "${query}" failed: ${(e as Error).message}`);
      throw e;
    }
  }

  async function proxyFetch(lease: { job: Job; attempt: Attempt }, url: string, maxChars: number): Promise<WebPage> {
    if (lease.attempt.state !== "running") throw new WebError(`lease is ${lease.attempt.state}`, 403, "lease_ended");
    const chars = Math.max(200, Math.min(MAX_FETCH_CHARS, Math.floor(maxChars || DEFAULT_FETCH_CHARS)));
    lease.attempt.webRequests++;
    const started = Date.now();
    try {
      const page = await opts.web.fetchPage(url, lease.job.taskId);
      const text = page.text.slice(0, chars);
      recordServed(lease.attempt, url, text);
      if (urlKey(page.url) !== urlKey(url)) recordServed(lease.attempt, page.url, text);
      log(`k/fetch ${lease.attempt.deviceId} ${urlKey(url).slice(0, 80)} -> ${text.length} chars in ${Date.now() - started}ms`);
      return { url: page.url, title: page.title, text };
    } catch (e) {
      log(`k/fetch ${lease.attempt.deviceId} ${url} failed: ${(e as Error).message}`);
      throw e;
    }
  }

  function webErrorResponse(e: unknown): Response {
    const err = e as WebError;
    const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 502;
    return json({ error: err.message, code: err.code ?? "error" }, status);
  }

  async function handleSearch(req: Request): Promise<Response> {
    const lease = leaseFor(req);
    if (lease instanceof Response) return lease;
    const body = (await req.json().catch(() => null)) as { query?: unknown; limit?: unknown } | null;
    const query = typeof body?.query === "string" ? body.query.trim() : "";
    if (!query) return json({ error: "query is required" }, 400);
    const limit = Math.max(1, Math.min(10, Math.floor(Number(body?.limit) || 6)));
    try {
      return json({ results: await proxySearch(lease, query, limit) });
    } catch (e) {
      return webErrorResponse(e);
    }
  }

  async function handleFetch(req: Request): Promise<Response> {
    const lease = leaseFor(req);
    if (lease instanceof Response) return lease;
    const body = (await req.json().catch(() => null)) as { url?: unknown; maxChars?: unknown } | null;
    const url = typeof body?.url === "string" ? body.url.trim() : "";
    if (!/^https?:\/\//i.test(url)) return json({ error: "url must be an absolute http(s) url" }, 400);
    try {
      return json(await proxyFetch(lease, url, Number(body?.maxChars) || DEFAULT_FETCH_CHARS));
    } catch (e) {
      return webErrorResponse(e);
    }
  }

  const submissions = new Map<string, number[]>();

  function clientKey(req: Request, srv: { requestIP(req: Request): { address: string } | null }): string | null {
    if (isLocalRequest(req, srv)) return null;
    const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    return req.headers.get("cf-connecting-ip")?.trim() || forwarded || srv.requestIP(req)?.address || "unknown";
  }

  async function handleCreateTask(req: Request, srv: { requestIP(req: Request): { address: string } | null }): Promise<Response> {
    const body = (await req.json().catch(() => null)) as { prompt?: unknown } | null;
    const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return json({ error: "prompt is required" }, 400);
    const twin = [...tasks.values()].find((t) => t.prompt === prompt && t.state !== "done" && t.state !== "failed" && Date.now() - t.createdAt < DUPLICATE_SUBMIT_MS);
    if (twin) {
      log(`task ${twin.id}: the same prompt was sent again within ${DUPLICATE_SUBMIT_MS / 1000}s, answering with the running task`);
      return json({ taskId: twin.id });
    }
    const running = [...tasks.values()].filter((t) => t.state !== "done" && t.state !== "failed").length;
    if (running >= MAX_RUNNING_TASKS) {
      log(`task refused: ${running} tasks already running`);
      return json({ error: `The pool is already working on ${running} tasks. Try again when one finishes.`, code: "busy" }, 429);
    }
    const client = clientKey(req, srv);
    if (client) {
      const now = Date.now();
      const recent = (submissions.get(client) ?? []).filter((t) => now - t < TASK_RATE_WINDOW_MS);
      if (recent.length >= TASK_RATE_PER_CLIENT) {
        submissions.set(client, recent);
        log(`task refused: ${client} already sent ${recent.length} tasks in the last minute`);
        return json({ error: `At most ${TASK_RATE_PER_CLIENT} questions a minute from one place. Try again in a moment.`, code: "rate_limited" }, 429);
      }
      recent.push(now);
      submissions.set(client, recent);
      if (submissions.size > 5_000) for (const [k, v] of submissions) if (!v.some((t) => now - t < TASK_RATE_WINDOW_MS)) submissions.delete(k);
    }
    const balance = ledger.balance(REQUESTER_ACCOUNT);
    if (balance <= 0) {
      log(`task rejected: wallet empty (${fmtUsd(balance)})`);
      return json(
        { error: "wallet is empty", code: "insufficient_funds", balanceMicros: balance, account: REQUESTER_ACCOUNT, topup: "/api/billing/packs" },
        402,
      );
    }
    const task: Task = {
      id: newId("t"),
      prompt,
      state: "planning",
      notes: [],
      jobs: [],
      cost: { providerMicros: 0, platformMicros: 0, frontierEquivMicros: 0, orchestratorMicros: 0 },
      createdAt: Date.now(),
      round: 0,
      assignedPerDevice: new Map(),
      tilesPerDevice: new Map(),
      stragglers: new Map(),
    };
    tasks.set(task.id, task);
    log(`task ${task.id} created: "${prompt.length > 100 ? `${prompt.slice(0, 97)}...` : prompt}" wallet ${fmtUsd(balance)}`);
    persistTask(task);
    changed();
    void runTask(task);
    return json({ taskId: task.id });
  }

  const distRoot = resolve(opts.webDist);

  function serveStatic(pathname: string): Response | null {
    let rel = pathname;
    if (rel === "/join" || rel === "/join/") rel = "/index.html";
    else if (rel.startsWith("/join/")) rel = rel.slice(5);
    const target = normalize(join(distRoot, decodeURIComponent(rel)));
    if (!target.startsWith(distRoot)) return null;
    if (existsSync(target) && statSync(target).isFile()) return withCors(new Response(Bun.file(target)));
    if (pathname === "/join" || pathname.startsWith("/join/")) {
      const index = join(distRoot, "index.html");
      if (existsSync(index)) return withCors(new Response(Bun.file(index), { headers: { "Content-Type": "text/html; charset=utf-8" } }));
      return withCors(new Response("web/dist is not built yet", { status: 503 }));
    }
    return null;
  }

  const pngCache = new Map<string, Buffer>();
  const PNG_CACHE_MAX = 1_000;

  function tilePng(id: string): Buffer | string {
    const cached = pngCache.get(id);
    if (cached) return cached;
    const job = jobs.get(id);
    let b64: unknown;
    let dims: { width: number; height: number } | null = null;
    if (job) {
      if (job.state !== "accepted") return `job is ${job.state}`;
      if (job.body.kind !== "gpu") return "job has no picture";
      dims = tileDims(job.body.payload);
      b64 = (job.result as GpuResult | undefined)?.b64;
    } else {
      const stored = store.loadJobResult(id);
      if (stored == null) return "job result not found";
      try {
        const parsed = JSON.parse(stored) as GpuResult & { width?: number; height?: number };
        b64 = parsed.b64;
        if (Number.isInteger(parsed.width) && Number.isInteger(parsed.height)) dims = { width: parsed.width!, height: parsed.height! };
      } catch {
        return "stored result is unreadable";
      }
    }
    if (!dims || typeof b64 !== "string") return "job result is not a picture tile";
    const rgba = Buffer.from(b64, "base64");
    if (rgba.length !== dims.width * dims.height * 4) return "tile size does not match its dimensions";
    const png = encodePng(rgba, dims.width, dims.height);
    if (pngCache.size >= PNG_CACHE_MAX) pngCache.delete(pngCache.keys().next().value!);
    pngCache.set(id, png);
    return png;
  }

  const server = Bun.serve<SocketData>({
    port: opts.port,
    hostname: opts.hostname ?? "0.0.0.0",
    idleTimeout: 120,
    async fetch(req, srv) {
      const res = await route(req, srv);
      return res ? compressResponse(req, res) : res;
    },
    websocket: {
      perMessageDeflate: true,
      idleTimeout: 60,
      maxPayloadLength: 32 * 1024 * 1024,
      open(ws) {
        socketOpen(ws);
      },
      message(ws, raw) {
        socketMessage(ws, raw);
      },
      close(ws) {
        socketClose(ws);
      },
    },
  });

  async function route(req: Request, srv: Server<SocketData>): Promise<Response | undefined> {
      const url = new URL(req.url);
      const path = url.pathname;
      try {
        if (path === "/ws/worker") {
          if (srv.upgrade(req, { data: { role: "worker", deflate: /permessage-deflate/i.test(req.headers.get("sec-websocket-extensions") ?? "") } })) return undefined;
          return json({ error: "expected websocket" }, 426);
        }
        if (path === "/ws/dash") {
          if (srv.upgrade(req, { data: { role: "dash", remote: !isLocalRequest(req, srv), lastSentAt: 0 } })) return undefined;
          return json({ error: "expected websocket" }, 426);
        }
        if (req.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));
        if (path.startsWith("/api/billing/")) {
          const res = await billing.handle(req, url, { local: isLocalRequest(req, srv) });
          return res ? withCors(res) : json({ error: "not found" }, 404);
        }
        if (path.startsWith("/api/jobs/") && path.endsWith("/result.png") && req.method === "GET") {
          const id = decodeURIComponent(path.slice("/api/jobs/".length, -"/result.png".length));
          const png = tilePng(id);
          if (typeof png === "string") return json({ error: png }, 404);
          log(`result download ${id} png ${png.length} bytes by ${(req.headers.get("user-agent") ?? "?").slice(0, 70)}${req.headers.get("cf-connecting-ip") ? " via tunnel" : ""}`);
          return withCors(new Response(png, { headers: { "Content-Type": "image/png", "Cache-Control": "public, max-age=31536000, immutable" } }));
        }
        if (path.startsWith("/api/tasks/") && path.endsWith("/picture") && req.method === "GET") {
          const picture = taskPicture(tasks.get(decodeURIComponent(path.slice("/api/tasks/".length, -"/picture".length)))?.jobs ?? []);
          return picture ? json(picture) : json({ error: "task has no picture" }, 404);
        }
        if (path.startsWith("/api/tasks/") && path.endsWith("/work") && req.method === "GET") {
          const task = tasks.get(decodeURIComponent(path.slice("/api/tasks/".length, -"/work".length)));
          return task ? json(taskWork(task, (id) => devices.get(id)?.caps.name)) : json({ error: "task not found" }, 404);
        }
        if (path === "/api/tasks" && req.method === "POST") return await handleCreateTask(req, srv);
        if (path === "/api/tasks" && req.method === "GET") return json({ tasks: snapshot().tasks });
        if (path === "/api/pool/slim" && req.method === "GET") return json(poolSlim());
        if (path.startsWith("/api/kernels/") && req.method === "GET") {
          const hash = decodeURIComponent(path.slice("/api/kernels/".length));
          const source = kernelSources.get(hash);
          if (!source) return json({ error: "unknown kernel" }, 404);
          const form = url.searchParams.get("form");
          const body = form === "wgsl" ? { kernel: hash, wgsl: source.wgsl } : form === "msl" ? { kernel: hash, msl: source.msl ?? "" } : { kernel: hash, ...source };
          return withCors(new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=31536000, immutable" } }));
        }
        if (path.startsWith("/api/tasks/") && req.method === "GET") {
          const id = decodeURIComponent(path.slice("/api/tasks/".length));
          const task = tasks.get(id);
          if (task) return json(taskView(task));
          const old = historicTasks.find((t) => t.id === id);
          return old ? json(old) : json({ error: "task not found" }, 404);
        }
        if (path.startsWith("/api/jobs/") && path.endsWith("/result") && req.method === "GET") {
          const id = decodeURIComponent(path.slice("/api/jobs/".length, -"/result".length));
          const job = jobs.get(id);
          if (job && job.state !== "accepted") return json({ error: `job is ${job.state}`, state: job.state }, 404);
          const body = job ? JSON.stringify(job.result) : store.loadJobResult(id);
          if (body == null) return json({ error: "job result not found" }, 404);
          log(`result download ${id} json ${body.length} bytes "${job?.title ?? "stored"}" by ${(req.headers.get("user-agent") ?? "?").slice(0, 70)}${req.headers.get("cf-connecting-ip") ? " via tunnel" : ""}`);
          return withCors(new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=31536000, immutable" } }));
        }
        if (path === "/api/state" && req.method === "GET") return json(snapshot());
        if (path === "/k/search" && req.method === "POST") return await handleSearch(req);
        if (path === "/k/fetch" && req.method === "POST") return await handleFetch(req);
        if (path === "/health") return json({ ok: true, devices: [...devices.values()].filter((d) => d.online).length });
        if (path === "/" && req.method === "GET") return withCors(new Response(null, { status: 302, headers: { Location: "/join" } }));
        if (req.method === "GET") {
          const res = serveStatic(path);
          if (res) return res;
        }
        return json({ error: "not found" }, 404);
      } catch (e) {
        log(`http ${req.method} ${path} error: ${String((e as Error)?.stack ?? e)}`);
        return json({ error: "internal error" }, 500);
      }
  }

  function socketOpen(ws: ServerWebSocket<SocketData>) {
    if (ws.data.role === "dash") {
      dashes.add(ws);
      ws.data.lastSentAt = Date.now();
      ws.send(JSON.stringify({ t: "snapshot", state: snapshot() } satisfies ServerToDash));
    }
  }

  function socketMessage(ws: ServerWebSocket<SocketData>, raw: string | Buffer) {
    if (ws.data.role !== "worker") return;
    let msg: WorkerToServer;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object" || typeof (msg as { t?: unknown }).t !== "string") return;
    try {
      onWorkerMessage(ws, msg);
    } catch (e) {
      log(`worker message ${msg.t} error: ${String((e as Error)?.stack ?? e)}`);
    }
  }

  function socketClose(ws: ServerWebSocket<SocketData>) {
    if (ws.data.role === "dash") {
      dashes.delete(ws);
      return;
    }
    const id = ws.data.deviceId;
    const d = id ? devices.get(id) : undefined;
    if (d && d.ws === ws) goOffline(d, "socket closed");
  }

  log(`coordinator listening on :${server.port} (public ${opts.publicUrl}, db ${opts.dbPath})`);

  return {
    server,
    port: server.port as number,
    url: `http://localhost:${server.port}`,
    store,
    snapshot,
    taskView(id) {
      const t = tasks.get(id);
      return t ? taskView(t) : null;
    },
    stop() {
      clearInterval(tickTimer);
      clearInterval(cloudCapsTimer);
      if (snapshotTimer) clearTimeout(snapshotTimer);
      for (const t of backupTimers) clearTimeout(t);
      backupTimers.clear();
      server.stop(true);
      store.close();
    },
  };
}
