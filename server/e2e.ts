import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  DashEvent,
  JobSpec,
  KernelToolchain,
  Micros,
  Orchestrator,
  OrchestratorDeps,
  PoolSlim,
  ServerToDash,
  StepInput,
  StepOutput,
  TaskView,
} from "../shared/protocol";
import { PROVIDER_SHARE } from "../shared/protocol";
import { deviceAccount, FINISHED_ELSEWHERE, PLATFORM_ACCOUNT, REQUESTER_ACCOUNT, startCoordinator, type Coordinator } from "./coordinator";
import type { Billing, BillingDeps } from "./creem/index";
import { createKeenable, type WebSource } from "./keenable";
import {
  GPU_ATTEMPT_PRICE_MICROS,
  GPU_ATTEMPT_PROVIDER_MICROS,
  GPU_JOB_EXPECTED_MICROS,
  READ_PRICE_MICROS,
  RESEARCH_BASE_MICROS,
  RESEARCH_PER_PAGE_MICROS,
  VERDA_PRICE_MULTIPLIER,
} from "./pricing";
import { inflateSync } from "node:zlib";
import { pickQuote, startSimDevice, startSimDevices, type SimDevice, type SimDeviceSpec } from "./sim";
import type { CloudRunner } from "./verda/types";
import { gpuAgree } from "./verify";

const SEED: Micros = 5_000_000;
const started = Date.now();
const elapsed = () => `${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s`;
const out = (s: string) => console.log(`${elapsed()} ${s}`);

const failures: string[] = [];
function check(cond: unknown, label: string) {
  if (cond) out(`PASS ${label}`);
  else {
    out(`FAIL ${label}`);
    failures.push(label);
  }
}

const kernel = (body: string) =>
  [
    "struct Params { v: array<u32, 16> }",
    "@group(0) @binding(0) var<storage, read> params: Params;",
    "@group(0) @binding(1) var<storage, read_write> out: array<u32>;",
    "@compute @workgroup_size(64)",
    "fn main(@builtin(global_invocation_id) gid: vec3<u32>) {",
    "  if (gid.x >= params.v[0]) { return; }",
    `  ${body}`,
    "}",
  ].join("\n");

const toolchainDouble: KernelToolchain = {
  async check(wgsl) {
    await Bun.sleep(5);
    if (!wgsl.includes("@compute")) return { ok: false, error: "no @compute entry point" };
    if (wgsl.includes("undefined_fn")) return { ok: false, error: "unresolved call to undefined_fn" };
    return { ok: true, msl: `kernel void main0(device uint* out [[buffer(1)]]) { }\nconstant uint sourceBytes = ${wgsl.length};` };
  },
};

function gpuJob(key: string, n: number, offset: number, seed: number, reduce: "sum" | "concat"): JobSpec {
  return {
    key,
    title: `GPU ${reduce} shard ${key}`,
    kind: "gpu",
    payload: {
      wgsl: kernel("out[gid.x] = params.v[2] ^ (params.v[1] + gid.x);"),
      n,
      words: reduce === "sum" ? 2 : 1,
      params: [n, offset, seed],
      reduce,
      tolerance: reduce === "sum" ? 1e-6 : 0,
    },
  };
}

const roundOneJobs: JobSpec[] = [
  {
    key: "verda",
    title: "Research Verda GPU pricing",
    kind: "research",
    payload: { question: "What does an H100 cost per hour on Verda?", queries: ["verda gpu cloud pricing"], fields: ["price"], maxPages: 2 },
  },
  {
    key: "webgpu",
    title: "Research WebGPU compute support",
    kind: "research",
    payload: { question: "Which browsers ship WebGPU?", queries: ["webgpu browser support compute shaders"], fields: ["browsers"], maxPages: 2 },
  },
  {
    key: "pg",
    title: "Read PostgreSQL versioning policy",
    kind: "read",
    payload: { url: "https://www.postgresql.org/support/versioning/", question: "How long is a major version supported?", fields: ["support"], maxChars: 8000 },
  },
  {
    key: "wiki",
    title: "Read the WebGPU article",
    kind: "read",
    payload: { url: "https://en.wikipedia.org/wiki/WebGPU", question: "Who develops WebGPU?", fields: ["developer"], maxChars: 8000 },
  },
  gpuJob("g1", 200_000, 0, 7, "sum"),
  gpuJob("g2", 200_000, 200_000, 7, "sum"),
  gpuJob("g3", 200_000, 400_000, 7, "sum"),
  gpuJob("g4", 4096, 0, 11, "concat"),
  {
    key: "bad",
    title: "GPU kernel that does not compile",
    kind: "gpu",
    payload: { wgsl: kernel("out[gid.x] = undefined_fn(gid.x);"), n: 1000, words: 1, params: [1000, 0, 1], reduce: "sum", tolerance: 0 },
  },
  {
    key: "badparams",
    title: "GPU job with a negative param",
    kind: "gpu",
    payload: { wgsl: kernel("out[gid.x] = gid.x;"), n: 1000, words: 1, params: [1000, 0, -1], reduce: "sum", tolerance: 0 },
  },
];

const IMAGE_W = 1280;
const IMAGE_H = 360;
const TILE_W = 160;
const TILE_H = 90;

function imageTile(name: string, width: number, height: number, x0: number, y0: number, w: number, h: number): JobSpec {
  return {
    key: `img:${name}:${width}x${height}:${x0},${y0},${w},${h}`,
    title: `Tile ${x0},${y0} of ${name}`,
    kind: "gpu",
    payload: {
      wgsl: kernel("out[gid.x] = 0xff000000u | ((params.v[1] + gid.x) & 0xffffffu);"),
      n: w * h,
      words: 1,
      params: [w * h, 0, 5, width, height, x0, y0, w],
      reduce: "concat",
      tolerance: 0.01,
    },
  };
}

const imageJobs: JobSpec[] = [];
for (let y0 = 0; y0 < IMAGE_H; y0 += TILE_H) {
  for (let x0 = 0; x0 < IMAGE_W; x0 += TILE_W) imageJobs.push(imageTile("e2e", IMAGE_W, IMAGE_H, x0, y0, TILE_W, TILE_H));
}
imageJobs.push(imageTile("big", 640, 360, 0, 0, 640, 360));

const stepLog: StepInput[] = [];
function orchestratorDouble(deps: OrchestratorDeps): Orchestrator {
  return {
    async step(input: StepInput): Promise<StepOutput> {
      stepLog.push(input);
      if (input.round === 0) {
        deps.note(input.taskId, `planning for pool ${JSON.stringify(input.pool)}`);
        const probe = await deps.search("webgpu compute shader", 3);
        deps.note(input.taskId, `server-side search returned ${probe.length} results`);
        const bad = await deps.checkKernel("fn nothing() {}");
        deps.note(input.taskId, `checkKernel on a bad kernel: ${bad.ok ? "ok" : (bad as { error: string }).error}`);
        deps.spent(input.taskId, 12_345);
        return { done: false, jobs: roundOneJobs };
      }
      if (input.round === 1) {
        deps.note(input.taskId, `rendering ${imageJobs.length} image tiles`);
        return { done: false, jobs: imageJobs };
      }
      const accepted = input.jobs.filter((j) => j.state === "accepted");
      deps.note(input.taskId, `synthesizing from ${accepted.length} verified jobs`);
      deps.spent(input.taskId, 6_000);
      const lines = accepted.map((j) => `- ${j.title}: ${j.verification?.detail}`);
      return { done: true, answer: `Verified results:\n${lines.join("\n")}` };
    },
  };
}

const charges: { account: string; micros: Micros; ref: string; settledBeforeCharge: boolean }[] = [];
function billingDouble(deps: BillingDeps): Billing {
  return {
    async handle(req, url) {
      if (req.method === "GET" && url.pathname === "/api/billing/packs") {
        return Response.json({ packs: [{ id: "test", name: "Test pack", priceCents: 500, creditMicros: 5_000_000 }] });
      }
      if (req.method === "POST" && url.pathname === "/api/billing/dev-topup") {
        const { micros = 1_000_000 } = (await req.json().catch(() => ({}))) as { micros?: number };
        deps.ledger.credit(deps.requesterAccount, micros, "topup", "e2e", "e2e top-up");
        deps.onTopup(micros);
        return Response.json({ ok: true, balanceMicros: deps.ledger.balance(deps.requesterAccount) });
      }
      return null;
    },
    onCharge(account, micros, ref) {
      const forRef = deps.ledger.entries().filter((e) => e.ref === ref);
      const settled = forRef.filter((e) => e.type === "provider_earn" || e.type === "platform_fee").reduce((s, e) => s + e.amountMicros, 0);
      const settledBeforeCharge = forRef.length > 0 && settled === micros;
      charges.push({ account, micros, ref, settledBeforeCharge });
    },
  };
}

async function waitFor<T>(label: string, timeoutMs: number, fn: () => T | null | undefined | false): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } | { error: string } {
  const buf = Buffer.from(bytes);
  if (!buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return { error: "bad signature" };
  let pos = 8;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const body = buf.subarray(pos + 4, pos + 8 + len);
    if ((Bun.hash.crc32(body) >>> 0) !== buf.readUInt32BE(pos + 8 + len)) return { error: `bad CRC on ${type}` };
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[9] !== 6) return { error: "not RGBA8" };
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * 4;
  if (raw.length !== (stride + 1) * height) return { error: `IDAT inflates to ${raw.length} bytes` };
  const rgba = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    if (raw[y * (stride + 1)] !== 0) return { error: `row ${y} uses filter ${raw[y * (stride + 1)]}` };
    rgba.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), y * stride);
  }
  return { width, height, rgba };
}

async function limitsScenario(web: WebSource, path: string) {
  out("");
  out("--- task limits: 2 running at once, 3 a minute per client through the tunnel ---");
  const coord = startCoordinator({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: path,
    publicUrl: "http://e2e.local",
    webDist: join(import.meta.dir, "..", "web", "dist"),
    web,
    toolchain: toolchainDouble,
    createOrchestrator: () => ({
      async step(input) {
        if (input.prompt.startsWith("slow")) await Bun.sleep(1_500);
        return { done: true, answer: "ok" };
      },
    }),
    createBilling: billingDouble,
    seedWalletMicros: SEED,
    log: () => {},
  });
  const submit = (prompt: string, ip?: string) =>
    fetch(`${coord.url}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json", ...(ip ? { "cf-connecting-ip": ip, "cf-ray": "e2e" } : {}) }, body: JSON.stringify({ prompt }) });
  const statuses: number[] = [];
  for (let i = 0; i < 4; i++) {
    statuses.push((await submit(`quick ${i}`, "198.51.100.7")).status);
    await Bun.sleep(60);
  }
  const otherIp = (await submit("quick other", "198.51.100.8")).status;
  const local = [];
  for (let i = 0; i < 4; i++) {
    local.push((await submit(`quick local ${i}`)).status);
    await Bun.sleep(60);
  }
  check(statuses.join(",") === "200,200,200,429" && otherIp === 200 && local.every((x) => x === 200), `per-client limit through the tunnel: ${statuses.join(",")}; another address ${otherIp}; this machine ${local.join(",")}`);
  const a = await submit("slow a");
  const b = await submit("slow b");
  const c = await submit("slow c");
  const cBody = (await c.json()) as { error?: string };
  await Bun.sleep(1_800);
  const d = await submit("slow d");
  check(a.status === 200 && b.status === 200 && c.status === 429 && d.status === 200, `at most 2 tasks at once: ${a.status},${b.status},${c.status} ("${cBody.error}"), then ${d.status} once they finished`);
  await Bun.sleep(1_700);
  coord.stop();
}

async function firstPieceScenario(web: WebSource, path: string) {
  out("");
  out("--- every device gets a piece of the picture, newest joiners first ---");
  const tiles = Array.from({ length: 4 }, (_, i) => imageTile("piece", 640, 90, i * 160, 0, 160, 90));
  const shards = Array.from({ length: 4 }, (_, i) => gpuJob(`piece-shard-${i}`, 50_000, i * 50_000, 3, "sum"));
  const coord = startCoordinator({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: path,
    publicUrl: "http://e2e.local",
    webDist: join(import.meta.dir, "..", "web", "dist"),
    web,
    toolchain: toolchainDouble,
    createOrchestrator: () => ({
      async step(input) {
        return input.round === 0 ? { done: false, jobs: [...shards, ...tiles] } : { done: true, answer: "ok" };
      },
    }),
    createBilling: billingDouble,
    seedWalletMicros: SEED,
    log: () => {},
  });
  const ids = ["fp-web-1", "fp-web-2", "fp-web-3", "fp-web-4"];
  const sims: SimDevice[] = [];
  for (const id of ids) {
    sims.push(startSimDevice(coord.url, { id, profile: "web", workMs: [150, 250] }, () => {}));
    await waitFor(`${id} online`, 3000, () => coord.snapshot().devices.some((d) => d.id === id && d.online));
    await Bun.sleep(30);
  }
  const res = await fetch(`${coord.url}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "paint" }) });
  const { taskId } = (await res.json()) as { taskId: string };
  const final = await waitFor("piece task", 20_000, () => {
    const t = coord.taskView(taskId);
    return t && (t.state === "done" || t.state === "failed") ? t : null;
  });
  const order = final.jobs
    .filter((j) => j.key.startsWith("img:"))
    .flatMap((j) => j.attempts)
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((a) => a.deviceId);
  const firstFour = order.slice(0, ids.length);
  check(
    final.state === "done" && new Set(firstFour).size === ids.length,
    `after the shards, the first ${ids.length} picture tiles went to ${ids.length} different devices before anyone got a second (${firstFour.join(", ")})`,
  );
  for (const sim of sims) sim.stop();
  coord.stop();
}

const BACKUP_READ_MS = 1_500;
const GPU_BACKUP_MIN_MS = 2_000;
const STALL_MS = 30_000;
const STALL_URL = "https://en.wikipedia.org/wiki/WebGPU";

function fakeCloud(): CloudRunner {
  return {
    id: "e2e-cloud",
    owner: "e2e cloud tier",
    capacity: 4,
    caps: () => ({ kind: "cloud", name: "E2E cloud", platform: "e2e", cores: 0, ramGb: 0, llm: { model: "e2e-cloud", tier: "medium", tokPerSec: 120 }, gpu: null }),
    async run(body, ctx) {
      const started = Date.now();
      if (body.kind === "gpu") throw new Error("the cloud tier has no gpu");
      const url = body.kind === "read" ? body.payload.url : (await ctx.search(body.payload.queries[0] ?? body.payload.question, 3))[0]?.url;
      if (!url) throw new Error("nothing to read");
      const page = await ctx.fetch(url, 8000);
      const quote = pickQuote(page.text);
      const names = body.payload.fields ?? [];
      const fields: Record<string, string | null> = Object.fromEntries(names.map((f) => [f, null]));
      if (quote && names[0]) fields[names[0]] = quote.slice(0, 60);
      await Bun.sleep(150);
      return {
        result: { fields, summary: `cloud read ${page.title}`, evidence: quote ? [{ url: page.url, quote }] : [] },
        metrics: { ms: Date.now() - started, tokensIn: 600, tokensOut: 90, costMicros: 20, model: "e2e-cloud", llmCalls: 1, hedges: 0, retries: 0 },
      };
    },
  };
}

async function backupScenario(web: WebSource, path: string, withCloud: boolean) {
  const label = withCloud ? "backup/cloud" : "backup/pool";
  out("");
  out(`--- ${label}: a device stalls on a read${withCloud ? " and another on a gpu tile" : ""} ---`);
  const marks: { round0?: number; round1?: number } = {};
  const tiles = withCloud ? Array.from({ length: 6 }, (_, i) => imageTile("stall", 960, 90, i * 160, 0, 160, 90)) : [];
  const orchestrator = (): Orchestrator => ({
    async step(input) {
      if (input.round === 0) {
        marks.round0 = Date.now();
        return {
          done: false,
          jobs: [
            { key: "stall-read", title: "Read the WebGPU article (stall test)", kind: "read", payload: { url: STALL_URL, question: "Who develops WebGPU?", fields: ["developer"], maxChars: 8000 } },
            ...tiles,
          ],
        };
      }
      marks.round1 ??= Date.now();
      return { done: true, answer: "backup scenario done" };
    },
  });
  const lines: string[] = [];
  const coord = startCoordinator({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: path,
    publicUrl: "http://e2e.local",
    webDist: join(import.meta.dir, "..", "web", "dist"),
    web,
    toolchain: toolchainDouble,
    createOrchestrator: orchestrator,
    createBilling: billingDouble,
    seedWalletMicros: SEED,
    timing: { silenceMs: 4000, pingMs: 1000 },
    cloud: withCloud ? [fakeCloud()] : [],
    backupAfterMs: BACKUP_READ_MS,
    gpuBackupMinMs: GPU_BACKUP_MIN_MS,
    log: (line) => {
      lines.push(line);
      if (/BACKUP|cancelled after|straggled|holding it|LOST|REJECTED|DONE/.test(line)) out(`bk    | ${line}`);
    },
  });
  const events: DashEvent[] = [];
  const dash = new WebSocket(`${coord.url.replace("http", "ws")}/ws/dash`);
  dash.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as ServerToDash;
    if (msg.t === "event") events.push(msg.event);
  };
  const quiet = () => {};
  const sims: SimDevice[] = [startSimDevice(coord.url, { id: "bk-reader-stall", profile: "iphone", stall: { kind: "read", ms: STALL_MS }, workMs: [100, 250] }, quiet)];
  if (withCloud) {
    sims.push(startSimDevice(coord.url, { id: "bk-gpu-stall", profile: "web", stall: { kind: "gpu", ms: STALL_MS }, workMs: [100, 250] }, quiet));
    for (const id of ["bk-web-1", "bk-web-2", "bk-web-3"]) sims.push(startSimDevice(coord.url, { id, profile: "web", workMs: [100, 250] }, quiet));
  }
  const expected = 1 + (withCloud ? 4 : 0) + (withCloud ? 1 : 0);
  await waitFor(`${label} devices online`, 5000, () => coord.snapshot().devices.filter((d) => d.online).length === expected);
  const res = await fetch(`${coord.url}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: "stall test" }) });
  const { taskId } = (await res.json()) as { taskId: string };
  if (!withCloud) {
    await Bun.sleep(300);
    sims.push(startSimDevice(coord.url, { id: "bk-mac-late", profile: "mac", workMs: [100, 250] }, quiet));
  }
  const final = await waitFor(`${label} task`, 30_000, () => {
    const t = coord.taskView(taskId);
    return t && (t.state === "done" || t.state === "failed") ? t : null;
  });
  await Bun.sleep(300);
  const snap = coord.snapshot();
  const roundMs = (marks.round1 ?? Date.now()) - (marks.round0 ?? 0);
  const backupMs = withCloud ? GPU_BACKUP_MIN_MS : BACKUP_READ_MS;
  out(`${label}: round 0 took ${roundMs}ms (backup threshold ${backupMs}ms)`);
  for (const j of final.jobs) {
    if (!j.attempts.some((a) => a.backup || a.note === FINISHED_ELSEWHERE)) continue;
    out(`  ${j.title}: ${j.attempts.map((a) => `${a.deviceId}:${a.state}${a.backup ? "(backup)" : ""}${a.note === FINISHED_ELSEWHERE ? `(${a.note})` : ""}`).join(", ")}`);
  }

  check(final.state === "done", `${label}: task done (${final.state})`);
  check(roundMs < backupMs + 1_000, `${label}: round finished in ${roundMs}ms, within the ${backupMs}ms backup threshold plus a normal job`);
  const read = final.jobs.find((j) => j.key === "stall-read");
  const stalledRead = read?.attempts.find((a) => a.deviceId === "bk-reader-stall");
  const readWinner = read?.attempts.find((a) => a.state === "accepted");
  const readTarget = withCloud ? "e2e-cloud" : "bk-mac-late";
  check(
    read?.state === "accepted" && stalledRead?.state === "lost" && stalledRead.note === FINISHED_ELSEWHERE && readWinner?.deviceId === readTarget && !!readWinner.backup,
    `${label}: stalled read finished on ${readWinner?.deviceId} (backup "${readWinner?.backup}"), staller ${stalledRead?.state} (${stalledRead?.note})`,
  );
  if (withCloud) {
    const gpuJob = final.jobs.find((j) => j.kind === "gpu" && j.attempts.some((a) => a.deviceId === "bk-gpu-stall"));
    const stalled = gpuJob?.attempts.find((a) => a.deviceId === "bk-gpu-stall");
    const agreeing = gpuJob?.attempts.filter((a) => a.state === "accepted") ?? [];
    check(
      gpuJob?.state === "accepted" && stalled?.state === "lost" && stalled.note === FINISHED_ELSEWHERE && agreeing.length === 2 && gpuJob.attempts.some((a) => a.backup) && gpuJob.attempts.length <= 3,
      `${label}: stalled tile accepted from ${agreeing.map((a) => a.deviceId).join(" + ")} with ${gpuJob?.attempts.length} attempts; staller ${stalled?.state}`,
    );
    check(final.jobs.filter((j) => j.kind === "gpu").every((j) => j.state === "accepted"), `${label}: all ${tiles.length} tiles accepted`);
  }
  const ledgerAll = coord.store.ledger.entries();
  for (const id of withCloud ? ["bk-reader-stall", "bk-gpu-stall"] : ["bk-reader-stall"]) {
    const d = snap.devices.find((x) => x.id === id);
    const earned = ledgerAll.filter((e) => e.account === deviceAccount(id) && e.type === "provider_earn" && final.jobs.some((j) => j.id === e.ref && j.attempts.some((a) => a.deviceId === id && a.state === "lost"))).length;
    check(earned === 0 && d?.jobsRejected === 0 && d.reputation >= 0.9, `${label}: ${id} unpaid for the job it stalled on, no rejection, reputation ${d?.reputation}`);
  }
  const sum = (type: string, account?: string) => ledgerAll.filter((e) => e.type === type && (!account || e.account === account)).reduce((s, e) => s + e.amountMicros, 0);
  const debit = -sum("job_charge", REQUESTER_ACCOUNT);
  const priceTotal = final.jobs.filter((j) => j.state === "accepted").reduce((s, j) => s + j.priceMicros, 0);
  check(
    debit === priceTotal && debit === sum("provider_earn") + sum("platform_fee", PLATFORM_ACCOUNT) && coord.store.ledger.balance(REQUESTER_ACCOUNT) === SEED - debit,
    `${label}: ledger balances (debit ${debit} = prices ${priceTotal} = providers ${sum("provider_earn")} + platform ${sum("platform_fee", PLATFORM_ACCOUNT)})`,
  );
  check(
    events.some((e) => e.type === "job.assigned" && e.reason?.startsWith("backup")) && events.some((e) => e.type === "job.lost" && e.reason === FINISHED_ELSEWHERE),
    `${label}: dashboard saw the backup job.assigned and job.lost "${FINISHED_ELSEWHERE}"`,
  );
  check(read?.priceMicros === (withCloud ? READ_PRICE_MICROS * VERDA_PRICE_MULTIPLIER : READ_PRICE_MICROS), `${label}: the read cost ${read?.priceMicros} credits`);
  check(!final.jobs.some((j) => j.attempts.some((a) => a.state === "running")), `${label}: nothing left running`);
  for (const s of sims) s.stop();
  dash.close();
  coord.stop();
}

async function main() {
  if (!process.env.KEENABLE_API_KEY) throw new Error("KEENABLE_API_KEY must be set (run with bun --env-file=.env)");
  const dbPath = join(tmpdir(), `nightshift-e2e-${process.pid}-${Date.now()}.sqlite`);
  const emptyDbPath = `${dbPath}.empty`;
  const coordLines: string[] = [];
  const web = createKeenable({ apiKey: process.env.KEENABLE_API_KEY, mode: "pro" });
  const coord: Coordinator = startCoordinator({
    port: 0,
    hostname: "127.0.0.1",
    dbPath,
    publicUrl: "http://e2e.local",
    webDist: join(import.meta.dir, "..", "web", "dist"),
    web,
    toolchain: toolchainDouble,
    createOrchestrator: orchestratorDouble,
    createBilling: billingDouble,
    seedWalletMicros: SEED,
    timing: { silenceMs: 4000, pingMs: 1000 },
    log: (line) => {
      coordLines.push(line);
      out(`coord | ${line}`);
    },
  });
  const base = coord.url;

  const dashEvents: DashEvent[] = [];
  let dashSnapshots = 0;
  const remoteSnapshotTimes: number[] = [];
  const remoteDash = new WebSocket(`${base.replace("http", "ws")}/ws/dash`, { headers: { "cf-connecting-ip": "203.0.113.50", "cf-ray": "e2e" } } as unknown as string[]);
  remoteDash.onmessage = (ev) => {
    if (String(ev.data).startsWith('{"t":"snapshot"')) remoteSnapshotTimes.push(Date.now());
  };
  const dash = new WebSocket(`${base.replace("http", "ws")}/ws/dash`);
  dash.onmessage = (ev) => {
    const msg = JSON.parse(String(ev.data)) as ServerToDash;
    if (msg.t === "snapshot") dashSnapshots++;
    else dashEvents.push(msg.event);
  };

  const specs: SimDeviceSpec[] = [
    { id: "e2e-mac-honest", profile: "mac" },
    { id: "e2e-mac-cheat", profile: "mac", cheat: true },
    { id: "e2e-iphone-drop", profile: "iphone", drop: "close" },
    { id: "e2e-web-1", profile: "web", z64: true },
    { id: "e2e-web-2", profile: "web", jitter: true, kernelCache: true },
    { id: "e2e-web-cheat", profile: "web", cheat: true },
    { id: "e2e-web-silent", profile: "web", drop: "silent" },
    { id: "e2e-web-away", profile: "web", drop: "away" },
  ];
  const sims = startSimDevices(base, specs, (line) => out(`sim   | ${line}`));
  await waitFor("8 devices online", 5000, () => coord.snapshot().devices.filter((d) => d.online).length === 8);
  out("all 8 simulated devices online");

  const bogus = await fetch(`${base}/k/fetch`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Lease": "l_bogus" },
    body: JSON.stringify({ url: "https://example.com" }),
  });
  check(bogus.status === 403, `proxy rejects unknown lease (status ${bogus.status})`);
  const root = await fetch(`${base}/`, { redirect: "manual" });
  check(root.status === 302 && root.headers.get("location") === "/join", "GET / redirects to /join");
  check(root.headers.get("access-control-allow-origin") === "*", "CORS header present");

  const createRes = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "Compare GPU cloud prices with what idle consumer devices could do, and run the numbers." }),
  });
  const { taskId } = (await createRes.json()) as { taskId: string };
  check(createRes.status === 200 && !!taskId, `task created ${taskId}`);
  const pendingGpu = await waitFor("an unaccepted gpu job", 20_000, () =>
    coord.taskView(taskId)?.jobs.find((j) => j.kind === "gpu" && (j.state === "queued" || j.state === "running" || j.state === "verifying")),
  );
  check(pendingGpu.priceMicros === GPU_JOB_EXPECTED_MICROS, `an unaccepted gpu job shows the expected price ${pendingGpu.priceMicros} (${GPU_JOB_EXPECTED_MICROS})`);

  const task = await waitFor("task to finish", 90_000, () => {
    const t = coord.taskView(taskId);
    return t && (t.state === "done" || t.state === "failed") ? t : null;
  });
  await Bun.sleep(400);
  const viaHttp = (await (await fetch(`${base}/api/tasks/${taskId}`)).json()) as TaskView;
  const final = viaHttp;

  out("");
  out(`task ${final.id} ${final.state} in ${(((final.finishedAt ?? Date.now()) - final.createdAt) / 1000).toFixed(1)}s`);
  for (const j of final.jobs.filter((x) => !x.key.startsWith("img:"))) {
    const attempts = j.attempts.map((a) => `${a.deviceId}:${a.state}${a.note ? `(${a.note.slice(0, 50)})` : ""}`).join(", ");
    out(`  ${j.kind.padEnd(8)} ${j.state.padEnd(8)} ${j.title.padEnd(36)} price=${j.priceMicros} | ${j.verification?.detail ?? "-"}`);
    out(`           attempts: ${attempts}`);
  }
  out(`  answer: ${(final.answer ?? final.error ?? "").split("\n").join(" / ").slice(0, 400)}`);
  out(`  cost: ${JSON.stringify(final.cost)}`);
  out("");

  check(task.state === "done", `task completed (state ${task.state})`);
  check(stepLog.map((s) => s.round).join(",") === "0,1,2", `orchestrator stepped with rounds ${stepLog.map((s) => s.round).join(",")}`);
  check(final.jobs.every((j) => j.round === (j.key.startsWith("img:") ? 1 : 0)), "jobs carry the round they were planned in (0 and 1)");
  check(stepLog[0].pool.llmMedium === 2 && stepLog[0].pool.gpu === 8, `pool counts ${JSON.stringify(stepLog[0].pool)}`);
  check(final.notes.length >= 4, `task notes recorded (${final.notes.length})`);
  check(final.cost.orchestratorMicros === 18_345, `orchestrator spend recorded (${final.cost.orchestratorMicros})`);

  const evidenceJobs = final.jobs.filter((j) => j.kind !== "gpu");
  for (const j of evidenceJobs) {
    check(
      j.state === "accepted" && j.verification?.method === "evidence" && j.verification.ok && /quotes? matched/.test(j.verification.detail),
      `${j.kind} "${j.title}" accepted with verified quotes: ${j.verification?.detail}`,
    );
  }
  const gpuJobs = final.jobs.filter((j) => j.kind === "gpu" && j.key !== "bad" && j.key !== "badparams");
  for (const j of gpuJobs.filter((x) => !x.key.startsWith("img:"))) {
    const acc = j.attempts.filter((a) => a.state === "accepted");
    check(j.state === "accepted" && acc.length >= 2 && new Set(acc.map((a) => a.deviceId)).size === acc.length, `gpu ${j.key} accepted by ${acc.length} distinct devices: ${j.verification?.detail}`);
  }
  const bad = final.jobs.find((j) => j.key === "bad");
  check(bad?.state === "failed" && /kernel rejected/.test(bad?.verification?.detail ?? "") && bad.attempts.length === 0, `bad kernel failed before dispatch: ${bad?.verification?.detail}`);
  const badParams = final.jobs.find((j) => j.key === "badparams");
  check(badParams?.state === "failed" && /not a u32/.test(badParams?.verification?.detail ?? "") && badParams.attempts.length === 0, `non-u32 params failed before dispatch: ${badParams?.verification?.detail}`);

  const tiles = final.jobs.filter((j) => j.key.startsWith("img:"));
  const tilesAccepted = tiles.filter((j) => j.state === "accepted" && j.attempts.filter((a) => a.state === "accepted").length >= 2);
  check(tiles.length === imageJobs.length && tilesAccepted.length === tiles.length, `${tilesAccepted.length}/${tiles.length} image tiles accepted by 2+ devices`);
  const tileFirst = Math.min(...tiles.flatMap((j) => j.attempts.map((a) => a.startedAt)));
  const tileLast = Math.max(...tiles.flatMap((j) => j.attempts.map((a) => a.startedAt + (a.metrics?.ms ?? 0))));
  out(`image round: ${tiles.length} tiles, ${tiles.reduce((n, j) => n + j.attempts.length, 0)} attempts in ${((tileLast - tileFirst) / 1000).toFixed(1)}s`);
  const tilesPerDevice = new Map<string, number>();
  for (const j of tiles) for (const a of j.attempts) tilesPerDevice.set(a.deviceId, (tilesPerDevice.get(a.deviceId) ?? 0) + 1);
  out(`tile attempts per device: ${[...tilesPerDevice].map(([d, n]) => `${d}=${n}`).join(" ")}`);
  for (const id of ["e2e-mac-honest", "e2e-web-1", "e2e-web-2", "e2e-web-away"]) {
    const acceptedTiles = tiles.filter((j) => j.attempts.some((a) => a.deviceId === id && a.state === "accepted")).length;
    check(acceptedTiles >= 1, `${id} rendered ${acceptedTiles} accepted tile(s)`);
  }
  const jitterAgreed = tiles.filter((j) => j.attempts.some((a) => a.deviceId === "e2e-web-2" && a.state === "accepted") && j.attempts.some((a) => a.deviceId !== "e2e-web-2" && a.state === "accepted"));
  check(jitterAgreed.length >= 1, `jittering device agreed with exact devices on ${jitterAgreed.length} tile(s) (channel slack 3)`);
  const allConcat = final.jobs.filter((j) => j.kind === "gpu" && j.state === "accepted" && (j.key === "g4" || j.key.startsWith("img:")));
  const shapesOk = allConcat.every((j) => {
    const r = j.result as { bytes?: number; url?: string; b64?: string; z64?: string; png?: string };
    const png = j.key.startsWith("img:") ? r.png === `/api/jobs/${j.id}/result.png` : r.png === undefined;
    return r && r.b64 === undefined && r.z64 === undefined && r.url === `/api/jobs/${j.id}/result` && typeof r.bytes === "number" && r.bytes > 0 && png;
  });
  check(shapesOk, `every accepted concat JobView carries {bytes, url} plus png for picture tiles (${allConcat.length} jobs)`);
  const z64Lines = coordLines.filter((l) => l.startsWith("result from e2e-web-1 ") && l.includes("(z64 "));
  const mixed = allConcat.filter((j) => {
    const winners = j.attempts.filter((a) => a.state === "accepted").map((a) => a.deviceId);
    return winners.includes("e2e-web-1") && winners.some((id) => id !== "e2e-web-1");
  });
  check(z64Lines.length > 0 && mixed.length > 0, `z64 uploads (${z64Lines.length}) verified against b64 uploads from other devices on ${mixed.length} concat job(s)`);
  const pngJob = allConcat.find((j) => j.key.startsWith("img:e2e:"));
  if (pngJob) {
    const [w, h] = pngJob.key.split(",").slice(-2).map(Number) as [number, number];
    const pngRes = await fetch(`${base}${(pngJob.result as { png: string }).png}`);
    const pngBytes = new Uint8Array(await pngRes.arrayBuffer());
    const json = (await (await fetch(`${base}/api/jobs/${pngJob.id}/result`)).json()) as { b64?: string };
    const decoded = decodePng(pngBytes);
    const stored = Buffer.from(json.b64 ?? "", "base64");
    check(
      pngRes.status === 200 &&
        pngRes.headers.get("content-type") === "image/png" &&
        pngRes.headers.get("access-control-allow-origin") === "*" &&
        /immutable/.test(pngRes.headers.get("cache-control") ?? "") &&
        "rgba" in decoded &&
        decoded.width === w &&
        decoded.height === h &&
        Buffer.from(decoded.rgba).equals(stored),
      `GET ${(pngJob.result as { png: string }).png} returns a ${pngBytes.length}-byte PNG that decodes to the stored ${w}x${h} pixels (${"error" in decoded ? decoded.error : "CRCs ok"})`,
    );
    const g4 = allConcat.find((j) => j.key === "g4");
    if (g4) check((await fetch(`${base}/api/jobs/${g4.id}/result.png`)).status === 404, "a concat job that is not a picture tile has no PNG");
  } else check(false, "an accepted e2e picture tile exists");
  const big = final.jobs.find((j) => j.key.startsWith("img:big:"));
  if (big) {
    const res = await fetch(`${base}${(big.result as { url: string }).url}`);
    const full = (await res.json()) as { b64?: string };
    const bytes = full.b64 ? Buffer.from(full.b64, "base64").length : 0;
    check(res.status === 200 && res.headers.get("access-control-allow-origin") === "*" && bytes === 640 * 360 * 4 && (big.result as { bytes: number }).bytes === bytes, `GET result of the 640x360 tile returns ${bytes} bytes (${full.b64?.length ?? 0} chars of base64 over the worker socket)`);
  }
  const snapJson = JSON.stringify(coord.snapshot());
  const taskJson = JSON.stringify(final);
  check(!snapJson.includes('"b64"') && !taskJson.includes('"b64"'), `no pixel data in snapshot (${snapJson.length} chars) or GET /api/tasks/:id`);
  check(!snapJson.includes("wgsl") && !snapJson.includes('"msl"'), "no kernel source in snapshot");
  const stepJson = JSON.stringify(stepLog.map((s) => s.jobs));
  check(!stepJson.includes('"b64"') && stepJson.includes("/api/jobs/") && stepJson.includes("/result.png"), "orchestrator step input gets the stripped concat form with png links");
  check(snapJson.includes("/result.png"), "snapshot carries png links");
  const cacheSim = sims.find((x) => x.spec.id === "e2e-web-2")!;
  const nativeSim = sims.find((x) => x.spec.id === "e2e-mac-honest")!;
  const firstByKernel = new Map<string, number>();
  let repeatsWithSource = 0;
  let repeats = 0;
  cacheSim.gpuAssigns.forEach((a, i) => {
    if (!a.kernel) return;
    if (!firstByKernel.has(a.kernel)) firstByKernel.set(a.kernel, i);
    else {
      repeats++;
      if (a.wgsl > 0 || a.msl > 0) repeatsWithSource++;
    }
  });
  const firsts = [...firstByKernel.values()].map((i) => cacheSim.gpuAssigns[i]!);
  check(
    firsts.length > 0 && firsts.every((a) => a.wgsl > 0 && a.msl === 0) && repeats > 0 && repeatsWithSource === 0,
    `a web device that caches kernels gets WGSL only, once per kernel (${firsts.length} kernels, ${repeats} later assigns without source, ${Math.max(...cacheSim.gpuAssigns.map((a) => a.bytes))} bytes largest, ${Math.min(...cacheSim.gpuAssigns.map((a) => a.bytes))} smallest)`,
  );
  check(
    nativeSim.gpuAssigns.length > 0 && nativeSim.gpuAssigns.every((a) => a.wgsl === 0 && a.msl > 0),
    `a native device without the cache flag gets Metal only, every time (${nativeSim.gpuAssigns.length} assigns)`,
  );
  const someKernel = firsts[0]?.kernel;
  const kernelRes = someKernel ? await fetch(`${base}/api/kernels/${someKernel}?form=wgsl`) : null;
  const kernelBody = kernelRes ? ((await kernelRes.json()) as { wgsl?: string }) : {};
  check(kernelRes?.status === 200 && (kernelBody.wgsl ?? "").includes("@compute"), `GET /api/kernels/<hash>?form=wgsl returns the source (${kernelBody.wgsl?.length ?? 0} chars)`);
  const snapNow = coord.snapshot();
  check(
    snapNow.tasks.length <= 6 && snapNow.tasks.slice(1).every((t) => t.jobs.length === 0 && t.notes.length === 0 && !!t.summary) && snapNow.ledger.length <= 20,
    `snapshot: newest task in full, ${snapNow.tasks.length - 1} summaries, ${snapNow.ledger.length} ledger entries, ${JSON.stringify(snapNow).length} bytes`,
  );
  const slim = (await (await fetch(`${base}/api/pool/slim`)).json()) as PoolSlim;
  check(
    slim.task?.id === final.id && slim.task.tiles.length > 0 && slim.task.tiles.every((t) => t.state !== "accepted" || (t.png ?? "").endsWith("/result.png")) && JSON.stringify(slim).length < 12_000,
    `GET /api/pool/slim: ${slim.task?.tiles.length} tiles, ${JSON.stringify(slim).length} bytes, headline "${slim.task?.headline?.slice(0, 40)}"`,
  );
  check(coordLines.some((l) => / joined: .* ws-deflate=(yes|no)$/.test(l)), `device joins log whether per-message deflate was offered (${coordLines.find((l) => l.includes("ws-deflate="))?.split("ws-deflate=")[1] ?? "none"})`);
  const evidence = final.jobs.filter((j) => j.kind !== "gpu" && j.state === "accepted");
  check(
    evidence.length > 0 && evidence.every((j) => j.priceMicros === (j.kind === "read" ? READ_PRICE_MICROS : RESEARCH_BASE_MICROS + RESEARCH_PER_PAGE_MICROS * 2)),
    `pool reads cost ${READ_PRICE_MICROS} and research ${RESEARCH_BASE_MICROS} + ${RESEARCH_PER_PAGE_MICROS} per page (${evidence.map((j) => `${j.kind} ${j.priceMicros}`).join(", ")})`,
  );
  const notFound = await fetch(`${base}/api/jobs/j_nope/result`);
  check(notFound.status === 404, `unknown job result -> ${notFound.status}`);

  const concatPayload = { wgsl: "", n: 1000, words: 1, params: [], reduce: "concat" as const, tolerance: 0.01 };
  const baseBytes = new Uint8Array(4000).map((_, i) => (i * 37) & 0xff);
  const asResult = (b: Uint8Array) => ({ b64: Buffer.from(b).toString("base64") });
  const shifted = (amount: number, every: number) => baseBytes.map((v, i) => (i % every === 0 ? Math.max(0, Math.min(255, v + amount)) : v));
  check(gpuAgree(asResult(baseBytes), asResult(shifted(3, 1)), concatPayload), "concat: every channel off by 3 agrees");
  check(!gpuAgree(asResult(baseBytes), asResult(shifted(4, 1)), concatPayload), "concat: every channel off by 4 disagrees");
  check(gpuAgree(asResult(baseBytes), asResult(shifted(60, 200)), concatPayload), "concat: 0.5% of channels far off agrees at tolerance 0.01");
  check(!gpuAgree(asResult(baseBytes), asResult(shifted(60, 50)), concatPayload), "concat: 2% of channels far off disagrees at tolerance 0.01");
  check(!gpuAgree(asResult(baseBytes), asResult(baseBytes.slice(0, 3996)), concatPayload), "concat: different lengths never agree");

  const snap = coord.snapshot();
  const ledgerAll = coord.store.ledger.entries();
  for (const cheater of ["e2e-mac-cheat", "e2e-web-cheat"]) {
    const d = snap.devices.find((x) => x.id === cheater);
    const rejectedAttempts = final.jobs.flatMap((j) => j.attempts).filter((a) => a.deviceId === cheater && a.state === "rejected");
    const paid = ledgerAll.filter((e) => e.account === deviceAccount(cheater));
    check(rejectedAttempts.length >= 1 && (d?.jobsRejected ?? 0) >= 1, `${cheater} rejected ${rejectedAttempts.length} time(s)`);
    check(d?.earnedMicros === 0 && paid.length === 0, `${cheater} unpaid (earned ${d?.earnedMicros}, ledger entries ${paid.length})`);
    check((d?.reputation ?? 1) < 0.9, `${cheater} lost reputation (${d?.reputation})`);
  }
  const cheaters = ["e2e-mac-cheat", "e2e-web-cheat"];
  const majority = gpuJobs.filter((j) => j.attempts.some((a) => cheaters.includes(a.deviceId)));
  for (const j of majority) {
    const cheatAttempts = j.attempts.filter((a) => cheaters.includes(a.deviceId));
    check(
      cheatAttempts.every((a) => a.state === "rejected" || a.state === "lost") && /devices agree;.*rejected/.test(j.verification?.detail ?? ""),
      `gpu ${j.key} vote rejected the cheater(s): ${j.verification?.detail}`,
    );
  }

  const dropAttempts = final.jobs.flatMap((j) => j.attempts.map((a) => ({ j, a }))).filter(({ a }) => a.deviceId === "e2e-iphone-drop");
  const lost = dropAttempts.find(({ a }) => a.state === "lost");
  check(!!lost, `dropped device lost its lease (${lost?.a.note})`);
  if (lost) {
    const finishedElsewhere = lost.j.state === "accepted" && lost.j.attempts.some((a) => a.state === "accepted" && a.deviceId !== "e2e-iphone-drop");
    check(finishedElsewhere, `dropped job "${lost.j.title}" finished on ${lost.j.attempts.filter((a) => a.state === "accepted").map((a) => a.deviceId).join(", ")}`);
  }
  for (const [id, pattern] of [
    ["e2e-web-silent", /silent for|finished elsewhere first/],
    ["e2e-web-away", /went away/],
  ] as const) {
    const hit = final.jobs.flatMap((j) => j.attempts.map((a) => ({ j, a }))).find(({ a }) => a.deviceId === id && a.state === "lost");
    check(!!hit && pattern.test(hit.a.note ?? ""), `${id} lost its lease (${hit?.a.note})`);
    if (hit) {
      const others = hit.j.attempts.filter((a) => a.state === "accepted" && a.deviceId !== id).map((a) => a.deviceId);
      check(hit.j.state === "accepted" && others.length > 0, `${id}'s job "${hit.j.title}" finished on ${others.join(", ")}`);
    }
  }
  check(dashEvents.some((e) => e.type === "device.away"), "dashboard saw device.away");
  check(dashEvents.some((e) => e.type === "device.left"), "dashboard saw device.left");
  check(dashEvents.some((e) => e.type === "job.lost"), "dashboard saw job.lost");
  check(dashEvents.some((e) => e.type === "job.rejected"), "dashboard saw job.rejected");
  check(dashEvents.some((e) => e.type === "paid"), "dashboard saw paid");
  check(dashEvents.some((e) => e.type === "task.done"), "dashboard saw task.done");
  check(dashSnapshots >= 2, `dashboard got ${dashSnapshots} snapshots`);
  const gaps = remoteSnapshotTimes.slice(1).map((t, i) => t - remoteSnapshotTimes[i]!);
  check(
    remoteSnapshotTimes.length >= 2 && Math.min(...gaps) >= 700 && remoteSnapshotTimes.length < dashSnapshots,
    `a dashboard through the tunnel gets at most one snapshot a second (${remoteSnapshotTimes.length} snapshots, shortest gap ${Math.min(...gaps)} ms; local dashboard ${dashSnapshots})`,
  );
  remoteDash.close();
  const gz = await fetch(`${base}/api/state`, { headers: { "Accept-Encoding": "gzip" } });
  check(gz.status === 200 && gz.headers.get("content-encoding") === "gzip" && Array.isArray(((await gz.json()) as { tasks?: unknown[] }).tasks), "GET /api/state is gzipped when the client accepts it");

  const sum = (type: string, account?: string) =>
    ledgerAll.filter((e) => e.type === type && (!account || e.account === account)).reduce((s, e) => s + e.amountMicros, 0);
  const acceptedJobs = final.jobs.filter((j) => j.state === "accepted");
  const priceTotal = acceptedJobs.reduce((s, j) => s + j.priceMicros, 0);
  const debit = -sum("job_charge", REQUESTER_ACCOUNT);
  const providerTotal = sum("provider_earn");
  const platformTotal = sum("platform_fee", PLATFORM_ACCOUNT);
  out(`ledger: debit ${debit}, providers ${providerTotal}, platform ${platformTotal}, accepted prices ${priceTotal}`);
  check(charges.every((c) => c.settledBeforeCharge && c.account === REQUESTER_ACCOUNT), "provider_earn and platform_fee entries add up to the charge before every onCharge");
  check(debit === priceTotal, `requester debited exactly the accepted prices (${debit} = ${priceTotal})`);
  check(debit === providerTotal + platformTotal, `debit = provider credits + platform fee (${debit} = ${providerTotal} + ${platformTotal})`);
  const acceptedAttempts = acceptedJobs.reduce((s, j) => s + j.attempts.filter((a) => a.state === "accepted").length, 0);
  check(providerTotal <= Math.floor(priceTotal * PROVIDER_SHARE) && providerTotal >= Math.floor(priceTotal * PROVIDER_SHARE) - acceptedAttempts, `providers got 80% (${providerTotal} of ${priceTotal})`);
  const acceptedGpu = acceptedJobs.filter((j) => j.kind === "gpu");
  const gpuPriced = acceptedGpu.filter((j) => {
    const winners = j.attempts.filter((a) => a.state === "accepted");
    const paid = ledgerAll.filter((e) => e.ref === j.id && e.type === "provider_earn");
    const fee = ledgerAll.filter((e) => e.ref === j.id && e.type === "platform_fee").reduce((s, e) => s + e.amountMicros, 0);
    return (
      winners.length >= 1 &&
      j.priceMicros === winners.length * GPU_ATTEMPT_PRICE_MICROS &&
      paid.length === winners.length &&
      paid.every((e) => e.amountMicros === GPU_ATTEMPT_PROVIDER_MICROS) &&
      fee === winners.length * (GPU_ATTEMPT_PRICE_MICROS - GPU_ATTEMPT_PROVIDER_MICROS)
    );
  });
  check(
    acceptedGpu.length > 0 && gpuPriced.length === acceptedGpu.length,
    `gpu jobs priced ${GPU_ATTEMPT_PRICE_MICROS} per accepted attempt, ${GPU_ATTEMPT_PROVIDER_MICROS} to each device (${gpuPriced.length} of ${acceptedGpu.length}, total ${acceptedGpu.reduce((s, j) => s + j.priceMicros, 0)} micros)`,
  );
  const unpaidGpu = acceptedGpu.flatMap((j) => j.attempts.filter((a) => a.state !== "accepted").map((a) => ({ j, a })));
  check(
    unpaidGpu.every(({ j, a }) => !ledgerAll.some((e) => e.ref === j.id && e.type === "provider_earn" && e.account === deviceAccount(a.deviceId))),
    `no pay for the ${unpaidGpu.length} cancelled, lost or disagreeing gpu attempts`,
  );
  check(!final.notes.some((n) => n.text.startsWith("GPU: ")), "no GPU device-seconds note");
  check(coord.store.ledger.balance(REQUESTER_ACCOUNT) === SEED - debit, `wallet balance ${coord.store.ledger.balance(REQUESTER_ACCOUNT)} = seed - debit`);
  check(charges.length === acceptedJobs.length && charges.reduce((s, c) => s + c.micros, 0) === debit, `billing.onCharge called ${charges.length} times for ${debit} micros`);
  const deviceEarned = snap.devices.reduce((s, d) => s + d.earnedMicros, 0);
  check(deviceEarned === providerTotal, `device earnings match ledger (${deviceEarned})`);
  check(final.cost.providerMicros === providerTotal && final.cost.platformMicros === platformTotal, "task cost matches ledger");
  check(final.cost.frontierEquivMicros > 0, `frontier equivalent cost ${final.cost.frontierEquivMicros} micros`);
  check(snap.totals.paidToProvidersMicros === providerTotal, "snapshot totals match ledger");

  const honest = snap.devices.find((d) => d.id === "e2e-mac-honest");
  const rejoin = startSimDevice(base, { id: "e2e-mac-honest", profile: "mac" }, (line) => out(`sim   | ${line}`));
  const welcomed = await waitFor("rejoin welcome", 3000, () => rejoin.log.find((l) => l.startsWith("welcome")));
  check(welcomed === `welcome, earned so far ${honest?.earnedMicros}`, `reconnect keeps earnings (${welcomed})`);
  rejoin.stop();

  for (const s of sims) s.stop();
  dash.close();
  coord.stop();

  const empty = startCoordinator({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: emptyDbPath,
    publicUrl: "http://e2e.local",
    webDist: join(import.meta.dir, "..", "web", "dist"),
    web,
    toolchain: toolchainDouble,
    createOrchestrator: orchestratorDouble,
    createBilling: billingDouble,
    log: (line) => out(`coord2| ${line}`),
  });
  const broke = await fetch(`${empty.url}/api/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: "anything" }),
  });
  const brokeBody = (await broke.json()) as { error?: string };
  check(broke.status === 402 && brokeBody.error === "wallet is empty", `empty wallet -> ${broke.status} ${JSON.stringify(brokeBody)}`);
  empty.stop();

  await limitsScenario(web, `${dbPath}.limits`);
  await firstPieceScenario(web, `${dbPath}.pieces`);
  await backupScenario(web, `${dbPath}.backup-cloud`, true);
  await backupScenario(web, `${dbPath}.backup-pool`, false);

  for (const p of [dbPath, emptyDbPath, `${dbPath}.limits`, `${dbPath}.pieces`, `${dbPath}.backup-cloud`, `${dbPath}.backup-pool`]) for (const suffix of ["", "-wal", "-shm"]) rmSync(`${p}${suffix}`, { force: true });

  out("");
  if (failures.length) {
    out(`E2E FAILED: ${failures.length} check(s) failed`);
    for (const f of failures) out(`  - ${f}`);
    process.exit(1);
  }
  out("E2E PASSED");
  process.exit(0);
}

main().catch((e) => {
  out(`E2E ERROR: ${(e as Error).stack ?? e}`);
  process.exit(1);
});
