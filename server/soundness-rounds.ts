import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Capabilities, JobSpec, KernelToolchain, Orchestrator, OrchestratorDeps, ServerToWorker, StepInput, StepOutput, TaskView, WorkerToServer } from "../shared/protocol";
import { PROTOCOL_VERSION } from "../shared/protocol";
import { startCoordinator, type Coordinator, type Timing } from "./coordinator";
import type { Billing, BillingDeps } from "./creem/index";
import type { WebSource } from "./keenable";

const SCRATCH = process.env.SOUNDNESS_DIR || "/private/tmp";
const started = Date.now();
const out = (s: string) => console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(5)}s ${s}`);
const failures: string[] = [];
function check(cond: unknown, label: string) {
  out(`${cond ? "PASS" : "FAIL"} ${label}`);
  if (!cond) failures.push(label);
}

const PAGE = "Aurora borealis is a natural light display in the sky of the Earth, seen mostly in high-latitude regions around the Arctic.";
const web: WebSource = {
  async search() {
    return [];
  },
  async fetchPage(url) {
    return { url, title: "page", text: PAGE };
  },
};

const toolchain: KernelToolchain = {
  async check(wgsl) {
    return { ok: true, msl: `kernel ${wgsl.length}` };
  },
};

function billing(deps: BillingDeps): Billing {
  void deps;
  return {
    async handle() {
      return null;
    },
    onCharge() {},
  };
}

const WGSL = [
  "struct Params { v: array<u32, 16> }",
  "@group(0) @binding(0) var<storage, read> params: Params;",
  "@group(0) @binding(1) var<storage, read_write> out: array<u32>;",
  "@compute @workgroup_size(64)",
  "fn main(@builtin(global_invocation_id) gid: vec3<u32>) {",
  "  if (gid.x >= params.v[0]) { return; }",
  "  out[gid.x] = 1u;",
  "}",
].join("\n");

const gpuJob = (key: string): JobSpec => ({ key, title: key, kind: "gpu", payload: { wgsl: WGSL, n: 64, words: 1, params: [64, 0, 7], reduce: "sum", tolerance: 0 } });
const readJob = (key: string): JobSpec => ({ key, title: key, kind: "read", payload: { url: "https://example.org/aurora", question: "What is it?", fields: ["what"], maxChars: 2000 } });

type Assign = Extract<ServerToWorker, { t: "assign" }>;
type Behaviour = (assign: Assign, send: (msg: WorkerToServer) => void, baseUrl: string) => void | Promise<void>;

const caps = (name: string, llm: boolean, gpu: boolean): Capabilities => ({
  kind: llm ? "mac" : "web",
  name,
  platform: "soundness",
  cores: 8,
  ramGb: 16,
  llm: llm ? { model: "double", tier: "medium", tokPerSec: 40 } : null,
  gpu: gpu ? { name: "double", score: 500 } : null,
});

function worker(baseUrl: string, id: string, c: Capabilities, behave: Behaviour): { close(): void; assigned: number } {
  const ws = new WebSocket(`${baseUrl.replace(/^http/, "ws")}/ws/worker`);
  const handle = { close: () => ws.close(), assigned: 0 };
  const send = (msg: WorkerToServer) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  };
  ws.onopen = () => send({ t: "hello", v: PROTOCOL_VERSION, deviceId: id, owner: "soundness", caps: c, status: { state: "idle", charging: true, battery: null } });
  ws.onmessage = (event) => {
    const msg = JSON.parse(String(event.data)) as ServerToWorker;
    if (msg.t === "ping") send({ t: "pong" });
    if (msg.t === "assign") {
      handle.assigned++;
      void behave(msg, send, baseUrl);
    }
  };
  return handle;
}

const honestGpu: Behaviour = (a, send) => send({ t: "result", leaseId: a.leaseId, ok: true, result: { sum: [64] }, metrics: { ms: 5 } });
const failingGpu: Behaviour = (a, send) => send({ t: "result", leaseId: a.leaseId, ok: false, error: "shader did not compile" });
const silentForever: Behaviour = () => {};
const fabricatingReader: Behaviour = async (a, send, baseUrl) => {
  if (a.kind !== "read") return;
  await fetch(`${baseUrl}/k/fetch`, { method: "POST", headers: { "Content-Type": "application/json", "X-Lease": a.leaseId }, body: JSON.stringify({ url: a.payload.url }) });
  send({ t: "result", leaseId: a.leaseId, ok: true, result: { fields: { what: "a comet" }, summary: "", evidence: [{ url: a.payload.url, quote: "this sentence is not on the page at all" }] }, metrics: { ms: 5 } });
};

interface Scenario {
  name: string;
  timing: Partial<Timing>;
  rounds: JobSpec[][];
  hangStep?: number;
  devices: { id: string; caps: Capabilities; behave: Behaviour }[];
  withinMs: number;
  settleMs?: number;
  expect(task: TaskView, steps: StepInput[]): void;
}

let dbCounter = 0;
function start(timing: Partial<Timing>, orchestrator: (deps: OrchestratorDeps) => Orchestrator): { coord: Coordinator; path: string; lines: string[] } {
  const path = join(SCRATCH, `ns-soundness-${process.pid}-${dbCounter++}.sqlite`);
  const lines: string[] = [];
  const coord = startCoordinator({
    port: 0,
    hostname: "127.0.0.1",
    dbPath: path,
    publicUrl: "http://soundness.local",
    webDist: join(import.meta.dir, "..", "web", "dist"),
    web,
    toolchain,
    createOrchestrator: orchestrator,
    createBilling: billing,
    seedWalletMicros: 5_000_000,
    timing: { pingMs: 1000, silenceMs: 4000, ...timing },
    log: (line) => lines.push(line),
  });
  return { coord, path, lines };
}

function cleanup(coord: Coordinator, path: string) {
  coord.stop();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
}

async function submit(coord: Coordinator, prompt: string): Promise<{ status: number; body: { taskId?: string; error?: string } }> {
  const res = await fetch(`${coord.url}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt }) });
  return { status: res.status, body: (await res.json()) as { taskId?: string; error?: string } };
}

async function finished(coord: Coordinator, taskId: string, withinMs: number): Promise<TaskView | null> {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline) {
    const view = coord.taskView(taskId);
    if (view && (view.state === "done" || view.state === "failed")) return view;
    await Bun.sleep(50);
  }
  return coord.taskView(taskId);
}

async function run(s: Scenario) {
  out("");
  out(`--- ${s.name} ---`);
  const steps: StepInput[] = [];
  let notes: ((taskId: string, text: string) => void) | undefined;
  const { coord, path, lines } = start(s.timing, (deps) => {
    notes = deps.note;
    return {
    async step(input: StepInput): Promise<StepOutput> {
      steps.push(input);
      if (s.hangStep === input.round) {
        setTimeout(() => notes?.(input.taskId, "late note from a step that had already timed out"), 2600);
        return new Promise<StepOutput>(() => {});
      }
      const jobs = s.rounds[input.round];
      if (jobs) return { done: false, jobs };
      const accepted = input.jobs.filter((j) => j.state === "accepted").length;
      return { done: true, answer: `${accepted} of ${input.jobs.length} jobs checked` };
    },
    };
  });
  const workers = s.devices.map((d) => worker(coord.url, d.id, d.caps, d.behave));
  try {
    await Bun.sleep(300);
    const t0 = Date.now();
    const sent = await submit(coord, s.name);
    const view = await finished(coord, sent.body.taskId ?? "", s.withinMs);
    const ended = !!view && (view.state === "done" || view.state === "failed");
    check(ended, `${s.name}: the task ends within ${s.withinMs}ms (state ${view?.state}, ${Date.now() - t0}ms)`);
    if (view) {
      const open = view.jobs.filter((j) => j.state !== "accepted" && j.state !== "failed");
      check(open.length === 0, `${s.name}: no job is left neither accepted nor failed (${open.map((j) => `${j.key}=${j.state}`).join(", ") || "none"})`);
      if (ended && s.settleMs) await Bun.sleep(s.settleMs);
      if (ended) s.expect(coord.taskView(view.id) ?? view, steps);
      else for (const line of lines.slice(-6)) out(`      | ${line.slice(0, 170)}`);
    }
  } finally {
    for (const w of workers) w.close();
    cleanup(coord, path);
  }
}

async function duplicateSubmit() {
  out("");
  out("--- the presenter presses Enter twice ---");
  const { coord, path } = start({}, () => ({
    async step(input: StepInput): Promise<StepOutput> {
      await Bun.sleep(600);
      return { done: true, answer: `answer for ${input.taskId}` };
    },
  }));
  try {
    const prompt = "Will we see the northern lights this Saturday night?";
    const [a, b] = await Promise.all([submit(coord, prompt), submit(coord, prompt)]);
    check(a.status === 200 && b.status === 200 && a.body.taskId === b.body.taskId, `two identical submissions in the same instant give one task (${a.body.taskId} / ${b.body.taskId ?? b.body.error})`);
    const other = await submit(coord, "A different question entirely");
    check(other.status === 200 && other.body.taskId !== a.body.taskId, "a different prompt still starts its own task");
    await finished(coord, a.body.taskId ?? "", 3000);
    await finished(coord, other.body.taskId ?? "", 3000);
    const again = await submit(coord, prompt);
    check(again.status === 200 && again.body.taskId !== a.body.taskId, "the same prompt after the first run finished starts a new task");
    await finished(coord, again.body.taskId ?? "", 3000);
  } finally {
    cleanup(coord, path);
  }
}

async function main() {
  await run({
    name: "gpu job that every device fails",
    timing: { noDeviceFailMs: 20_000 },
    rounds: [[gpuJob("both-fail"), gpuJob("fine")]],
    devices: [
      { id: "snd-a", caps: caps("a", false, true), behave: (a, send, url) => (a.title === "both-fail" ? failingGpu(a, send, url) : honestGpu(a, send, url)) },
      { id: "snd-b", caps: caps("b", false, true), behave: (a, send, url) => (a.title === "both-fail" ? failingGpu(a, send, url) : honestGpu(a, send, url)) },
    ],
    withinMs: 12_000,
    expect(task, steps) {
      check(task.state === "done", `the task still answers (${task.state}: ${task.answer ?? task.error})`);
      check(task.jobs.find((j) => j.key === "both-fail")?.state === "failed" && task.jobs.find((j) => j.key === "fine")?.state === "accepted", "the failing job is failed, the other accepted");
      check(steps.length === 2, `the orchestrator was asked for the answer (${steps.length} steps)`);
    },
  });

  await run({
    name: "read that every reader gets wrong",
    timing: { noDeviceFailMs: 20_000 },
    rounds: [[readJob("unquotable")]],
    devices: [
      { id: "snd-r1", caps: caps("r1", true, false), behave: fabricatingReader },
      { id: "snd-r2", caps: caps("r2", true, false), behave: fabricatingReader },
    ],
    withinMs: 12_000,
    expect(task) {
      const job = task.jobs[0];
      check(task.state === "done" && job?.state === "failed", `the read is failed and the task answers (${task.state}, job ${job?.state}: ${job?.verification?.detail})`);
      check(task.cost.providerMicros === 0, "nothing was paid for rejected reads");
    },
  });

  await run({
    name: "second device never returns its gpu result",
    timing: { roundMs: 3000, leaseMs: { gpu: 60_000, read: 60_000, research: 60_000 } },
    rounds: [[gpuJob("half-done"), readJob("nobody-reads")]],
    devices: [
      { id: "snd-fast", caps: caps("fast", false, true), behave: honestGpu },
      { id: "snd-mute", caps: caps("mute", true, true), behave: silentForever },
    ],
    withinMs: 8000,
    expect(task) {
      check(task.state === "done", `the task answers after the round budget (${task.state}: ${task.answer ?? task.error})`);
      const half = task.jobs.find((j) => j.key === "half-done");
      check(half?.state === "accepted" && /on reputation/.test(half.verification?.detail ?? ""), `the gpu job with one result is accepted on reputation and says so (${half?.state}: ${half?.verification?.detail})`);
      check(task.cost.providerMicros === 40, `one device is paid for it, the silent one is not (${task.cost.providerMicros} micros)`);
      check(task.jobs.find((j) => j.key === "nobody-reads")?.state === "failed", "the read nobody returned is failed");
      check(task.notes.some((n) => /1 job did not finish within/.test(n.text)), `a note says what was left out (${task.notes.map((n) => n.text).join(" | ")})`);
    },
  });

  await run({
    name: "orchestrator step that never returns",
    timing: { taskMs: 2000, stepFloorMs: 500 },
    rounds: [],
    hangStep: 0,
    devices: [],
    withinMs: 5000,
    settleMs: 1200,
    expect(task) {
      check(task.state === "failed" && /no answer within/.test(task.error ?? ""), `the task fails with a plain reason (${task.error})`);
      check(!task.notes.some((n) => /late note/.test(n.text)), "a note that arrives after the task ended is not shown");
    },
  });

  await duplicateSubmit();

  out("");
  if (failures.length) {
    out(`${failures.length} FAILED:`);
    for (const f of failures) out(`  - ${f}`);
    process.exit(1);
  }
  out("soundness-rounds: all checks passed");
  process.exit(0);
}

await main();
