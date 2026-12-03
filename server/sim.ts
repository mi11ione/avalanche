import type {
  Capabilities,
  DeviceStatus,
  Evidence,
  Finding,
  GpuPayload,
  GpuResult,
  JobKind,
  JobMetrics,
  ReadPayload,
  ResearchPayload,
  ServerToWorker,
  WebPage,
  WebResult,
  WorkerToServer,
} from "../shared/protocol";
import { rmSync, writeFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GPU_PARAM_OFFSET, GPU_PARAM_SEED, PROTOCOL_VERSION } from "../shared/protocol";

export type SimProfile = "mac" | "iphone" | "web";
export type DropMode = "close" | "silent" | "away";

export interface SimDeviceSpec {
  id: string;
  profile: SimProfile;
  cheat?: boolean;
  jitter?: boolean;
  drop?: DropMode;
  workMs?: [number, number];
  gpuRunner?: "hash" | "deno";
  stall?: { kind: JobKind; ms: number };
  z64?: boolean;
  kernelCache?: boolean;
}

export interface SimDevice {
  spec: SimDeviceSpec;
  log: string[];
  settled: { leaseId: string; accepted: boolean; paidMicros: number; detail: string }[];
  gpuAssigns: { kernel?: string; wgsl: number; msl: number; bytes: number }[];
  dropped: boolean;
  stop(): void;
}

const CAPS: Record<SimProfile, (name: string) => Capabilities> = {
  mac: (name) => ({
    kind: "mac",
    name,
    platform: "macOS 26 (sim)",
    cores: 12,
    ramGb: 36,
    llm: { model: "qwen3-8b-sim", tier: "medium", tokPerSec: 48 },
    gpu: { name: "Apple M4 Pro (sim)", score: 900 },
  }),
  iphone: (name) => ({
    kind: "iphone",
    name,
    platform: "iOS 26 (sim)",
    cores: 6,
    ramGb: 8,
    llm: { model: "apple-foundation-sim", tier: "small", tokPerSec: 22 },
    gpu: { name: "Apple A18 (sim)", score: 320 },
  }),
  web: (name) => ({
    kind: "web",
    name,
    platform: "WebGPU (sim)",
    cores: 8,
    ramGb: 16,
    llm: null,
    gpu: { name: "WebGPU adapter (sim)", score: 180 },
  }),
};

function hash32(seed: number, i: number): number {
  let h = (seed ^ Math.imul(i, 0x9e3779b1)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

function saltOf(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
  return h;
}

export function simulateKernel(payload: GpuPayload, cheatSalt: string | null, jitter = false): GpuResult {
  const n = payload.n;
  const words = payload.words;
  const offset = payload.params[GPU_PARAM_OFFSET] ?? 0;
  const seed = payload.params[GPU_PARAM_SEED] ?? 0;
  const value = (i: number, w: number) => hash32((seed + w * 7919) >>> 0, offset + i) & 0xffff;
  const salt = cheatSalt === null ? 0 : saltOf(cheatSalt);
  if (payload.reduce === "sum") {
    const sum = new Array<number>(words).fill(0);
    for (let i = 0; i < n; i++) for (let w = 0; w < words; w++) sum[w] += value(i, w);
    return { sum: cheatSalt === null ? sum : sum.map((s, w) => Math.round(s * 1.37) + (hash32(salt, w) & 0xffff)) };
  }
  const out = new Uint32Array(n * words);
  for (let i = 0; i < n; i++) {
    for (let w = 0; w < words; w++) out[i * words + w] = cheatSalt === null ? value(i, w) : hash32(salt, i * words + w);
  }
  const bytes = new Uint8Array(out.buffer);
  if (jitter) {
    for (let i = 0; i < bytes.length; i++) {
      const nudge = (hash32(4242, i) % 5) - 2;
      bytes[i] = Math.max(0, Math.min(255, bytes[i] + nudge));
    }
  }
  return { b64: Buffer.from(bytes.buffer).toString("base64") };
}

const DEVGPU = join(import.meta.dir, "orchestrator", "devgpu.ts");
let denoRuns = 0;

export async function runKernelWithDeno(payload: GpuPayload): Promise<GpuResult> {
  const file = join(tmpdir(), `nightshift-sim-${process.pid}-${++denoRuns}.json`);
  writeFileSync(file, JSON.stringify([{ key: "sim", wgsl: payload.wgsl, n: payload.n, words: payload.words, params: payload.params, reduce: payload.reduce }]));
  try {
    const proc = Bun.spawn(["deno", "run", "--unstable-webgpu", "-A", DEVGPU, "run", file], { stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    let parsed: unknown;
    try {
      parsed = JSON.parse(out.trim().split("\n").pop() ?? "");
    } catch {
      throw new Error(`devgpu printed no JSON: ${(err || out).trim().slice(0, 300)}`);
    }
    const first = Array.isArray(parsed) ? parsed[0] : ((parsed as Record<string, unknown>)?.sim ?? parsed);
    const r = first as { ok?: boolean; error?: string; result?: GpuResult };
    if (!r?.ok || !r.result) throw new Error(`kernel failed: ${r?.error ?? "unknown"}`);
    return r.result;
  } finally {
    rmSync(file, { force: true });
  }
}

export function pickQuote(text: string): string | null {
  const lines = text
    .split(/\n+/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 60 && !/[\[\]()|*#`<>_]/.test(l));
  const line = lines[0];
  if (!line) {
    const flat = text.replace(/\s+/g, " ").trim();
    if (flat.length < 40) return null;
    const start = Math.min(Math.floor(flat.length / 3), Math.max(0, flat.length - 80));
    return flat.slice(start, start + 80);
  }
  const words = line.split(" ");
  let quote = "";
  for (const w of words) {
    if (quote.length + w.length + 1 > 140) break;
    quote = quote ? `${quote} ${w}` : w;
  }
  return quote.length >= 25 ? quote : line.slice(0, 140);
}

const FABRICATED = "This sentence was never on the page and the coordinator should notice that.";

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

export function startSimDevice(baseUrl: string, spec: SimDeviceSpec, onLog?: (line: string) => void): SimDevice {
  const wsUrl = `${baseUrl.replace(/^http/, "ws")}/ws/worker`;
  const caps = CAPS[spec.profile](spec.id);
  const device: SimDevice = { spec, log: [], settled: [], gpuAssigns: [], dropped: false, stop: () => {} };
  const say = (s: string) => {
    device.log.push(s);
    onLog?.(`[${spec.id}] ${s}`);
  };
  let ws: WebSocket | null = null;
  let stopped = false;
  let current: string | null = null;
  const cancelled = new Set<string>();

  const sendMsg = (msg: WorkerToServer) => {
    if (device.dropped && spec.drop === "silent") return;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  const setStatus = (state: DeviceStatus["state"]) => sendMsg({ t: "status", status: { state, charging: true, battery: 0.9 } });

  async function proxy<T>(leaseId: string, path: string, body: unknown): Promise<T> {
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Lease": leaseId },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${path} ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  }

  async function doRead(leaseId: string, p: ReadPayload): Promise<{ finding: Finding; chars: number; requests: number }> {
    sendMsg({ t: "progress", leaseId, note: `reading ${p.url}` });
    const page = await proxy<WebPage>(leaseId, "/k/fetch", { url: p.url, maxChars: p.maxChars });
    const quote = spec.cheat ? FABRICATED : pickQuote(page.text);
    const fields: Record<string, string | null> = {};
    for (const f of p.fields) fields[f] = null;
    const evidence: Evidence[] = [];
    if (quote) {
      if (p.fields[0]) fields[p.fields[0]] = quote.slice(0, 60);
      evidence.push({ url: page.url, quote });
    }
    return {
      finding: { fields, summary: `${page.title}: ${quote ?? "no usable text"}`, evidence },
      chars: page.text.length,
      requests: 1,
    };
  }

  async function doResearch(leaseId: string, p: ResearchPayload): Promise<{ finding: Finding; chars: number; requests: number }> {
    const query = p.queries[0] ?? p.question;
    sendMsg({ t: "progress", leaseId, note: `searching "${query}"` });
    const { results } = await proxy<{ results: WebResult[] }>(leaseId, "/k/search", { query, limit: 5 });
    let requests = 1;
    let chars = 0;
    const evidence: Evidence[] = [];
    const titles: string[] = [];
    for (const r of results) {
      if (evidence.length >= Math.min(2, p.maxPages)) break;
      try {
        sendMsg({ t: "progress", leaseId, note: `reading ${r.url}` });
        requests++;
        const page = await proxy<WebPage>(leaseId, "/k/fetch", { url: r.url, maxChars: 12000 });
        chars += page.text.length;
        const quote = spec.cheat ? FABRICATED : pickQuote(page.text);
        if (quote) {
          evidence.push({ url: page.url, quote });
          titles.push(page.title);
        }
      } catch (e) {
        say(`fetch failed ${r.url}: ${(e as Error).message}`);
      }
    }
    const fields: Record<string, string | null> = {};
    for (const f of p.fields) fields[f] = null;
    if (evidence.length && p.fields[0]) fields[p.fields[0]] = evidence[0].quote.slice(0, 60);
    return { finding: { fields, summary: `Read ${titles.join("; ")}`, evidence }, chars, requests };
  }

  async function runJob(msg: Extract<ServerToWorker, { t: "assign" }>) {
    const started = Date.now();
    current = msg.leaseId;
    setStatus("busy");
    say(`assigned ${msg.kind} "${msg.title}" lease ${msg.leaseId}`);
    if (spec.drop && !device.dropped) {
      await sleep(300);
      device.dropped = true;
      say(`dropping mid-job (${spec.drop})`);
      if (spec.drop === "close") ws?.close();
      if (spec.drop === "away") {
        sendMsg({ t: "status", status: { state: "away", charging: false, battery: 0.6 } });
        await sleep(1500);
        say("back from away");
        setStatus("idle");
      }
      return;
    }
    const [lo, hi] = spec.workMs ?? [200, 700];
    if (spec.stall && spec.stall.kind === msg.kind) {
      say(`stalling ${spec.stall.ms}ms on ${msg.leaseId}`);
      const until = Date.now() + spec.stall.ms;
      while (Date.now() < until && !cancelled.has(msg.leaseId) && !stopped) await sleep(50);
      if (cancelled.has(msg.leaseId) || stopped) {
        if (current === msg.leaseId) current = null;
        setStatus("idle");
        return;
      }
    }
    try {
      let result: unknown;
      const metrics: JobMetrics = { ms: 0 };
      if (msg.kind === "gpu") {
        if (spec.gpuRunner === "deno" && !spec.cheat) {
          sendMsg({ t: "progress", leaseId: msg.leaseId, note: `running ${msg.payload.n} invocations on WebGPU (deno)` });
          result = await runKernelWithDeno(msg.payload);
        } else {
          result = simulateKernel(msg.payload, spec.cheat ? spec.id : null, !!spec.jitter);
          await sleep(lo + Math.random() * (hi - lo));
        }
        const packed = result as GpuResult;
        if (spec.z64 && typeof packed.b64 === "string") result = { z64: deflateRawSync(Buffer.from(packed.b64, "base64")).toString("base64") };
      } else {
        const out = msg.kind === "read" ? await doRead(msg.leaseId, msg.payload) : await doResearch(msg.leaseId, msg.payload);
        result = out.finding;
        metrics.tokensIn = Math.round(out.chars / 4) + 300;
        metrics.tokensOut = 120 + 40 * Object.keys(out.finding.fields).length;
        metrics.webRequests = out.requests;
        await sleep(lo + Math.random() * (hi - lo));
      }
      metrics.ms = Date.now() - started;
      if (cancelled.has(msg.leaseId)) return;
      sendMsg({ t: "result", leaseId: msg.leaseId, ok: true, result, metrics });
      say(`result sent for ${msg.leaseId}${spec.cheat ? " (cheating)" : ""}`);
    } catch (e) {
      if (cancelled.has(msg.leaseId)) return;
      sendMsg({ t: "result", leaseId: msg.leaseId, ok: false, error: (e as Error).message, metrics: { ms: Date.now() - started } });
      say(`job failed: ${(e as Error).message}`);
    } finally {
      if (current === msg.leaseId) current = null;
      setStatus("idle");
    }
  }

  function connect() {
    if (stopped) return;
    ws = new WebSocket(wsUrl);
    ws.onopen = () => {
      sendMsg({
        t: "hello",
        v: PROTOCOL_VERSION,
        deviceId: spec.id,
        owner: `sim-owner-${spec.profile}`,
        caps,
        status: { state: "idle", charging: true, battery: 0.9 },
        ...(spec.kernelCache ? { kernelCache: true } : {}),
      });
    };
    ws.onmessage = (ev) => {
      if (device.dropped && spec.drop === "silent") return;
      const msg = JSON.parse(String(ev.data)) as ServerToWorker;
      if (msg.t === "ping") sendMsg({ t: "pong" });
      else if (msg.t === "welcome") say(`welcome, earned so far ${msg.earnedMicros}`);
      else if (msg.t === "assign") {
        if (msg.kind === "gpu") device.gpuAssigns.push({ kernel: msg.payload.kernel, wgsl: msg.payload.wgsl?.length ?? 0, msl: msg.payload.msl?.length ?? 0, bytes: String(ev.data).length });
        void runJob(msg);
      }
      else if (msg.t === "cancel") {
        cancelled.add(msg.leaseId);
        say(`cancelled ${msg.leaseId}: ${msg.reason}`);
      } else if (msg.t === "settled") {
        device.settled.push({ leaseId: msg.leaseId, accepted: msg.accepted, paidMicros: msg.paidMicros, detail: msg.detail });
        say(`settled ${msg.leaseId}: ${msg.accepted ? `+${msg.paidMicros} micros` : "rejected"} (${msg.detail})`);
      }
    };
    ws.onclose = () => {
      if (!stopped) say("socket closed");
    };
  }

  connect();
  device.stop = () => {
    stopped = true;
    ws?.close();
  };
  return device;
}

export function startSimDevices(baseUrl: string, specs: SimDeviceSpec[], onLog?: (line: string) => void): SimDevice[] {
  return specs.map((s) => startSimDevice(baseUrl, s, onLog));
}

function parseArgs(argv: string[]) {
  const args = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const [k, v] = a.slice(2).split("=");
    if (v !== undefined) args.set(k, v);
    else if (argv[i + 1] && !argv[i + 1].startsWith("--")) args.set(k, argv[++i]);
    else args.set(k, "true");
  }
  return args;
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  const url = args.get("url") ?? `http://localhost:${process.env.PORT || 8790}`;
  const macs = Number(args.get("macs") ?? 2);
  const phones = Number(args.get("phones") ?? 1);
  const webs = Number(args.get("webs") ?? 2);
  const prefix = args.get("prefix") ?? "sim";
  const cheat = args.get("cheat");
  const drop = args.get("drop");
  const requestedMode = args.get("drop-mode");
  const dropMode: DropMode = requestedMode === "silent" || requestedMode === "away" ? requestedMode : "close";
  const specs: SimDeviceSpec[] = [];
  for (let i = 1; i <= macs; i++) specs.push({ id: `${prefix}-mac-${i}`, profile: "mac" });
  for (let i = 1; i <= phones; i++) specs.push({ id: `${prefix}-iphone-${i}`, profile: "iphone" });
  for (let i = 1; i <= webs; i++) specs.push({ id: `${prefix}-web-${i}`, profile: "web" });
  const gpuRunner = args.get("gpu") === "deno" ? "deno" : "hash";
  for (const s of specs) {
    s.gpuRunner = gpuRunner;
    if (cheat && s.id.endsWith(cheat)) s.cheat = true;
    if (drop && s.id.endsWith(drop)) s.drop = dropMode;
  }
  console.log(`sim: ${specs.length} devices (gpu runner ${gpuRunner}) -> ${url}${cheat ? `, cheater *${cheat}` : ""}${drop ? `, dropper *${drop} (${dropMode})` : ""}`);
  const devices = startSimDevices(url, specs, (line) => console.log(line));
  process.on("SIGINT", () => {
    for (const d of devices) d.stop();
    process.exit(0);
  });
}
