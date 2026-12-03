process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9";
process.env.ANTHROPIC_API_KEY = "unreachable-on-purpose";
process.env.ORCH_WARM = "0";

import type { JobSpec, JobView, StepOutput } from "../shared/protocol";

const { createOrchestrator } = await import("./orchestrator/index");

const failures: string[] = [];
function check(cond: unknown, label: string) {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}`);
  if (!cond) failures.push(label);
}

const orchestrator = createOrchestrator({
  async search() {
    return [
      { url: "https://geo.example/aavasaksa", title: "Aavasaksa coordinates", snippet: "Aavasaksa, Lapland. GPS coordinates: 66.3975, 23.7256" },
      { url: "https://maps.example/aavasaksa", title: "Aavasaksa latitude and longitude", snippet: "Aavasaksa latitude 66.3980, 23.7250 longitude" },
    ];
  },
  note() {},
  spent() {},
  async checkKernel() {
    return { ok: true };
  },
});

const prompt = "Will we see the northern lights from Kaamos Lodge in Aavasaksa, Lapland, this Saturday night? We are there Friday and Saturday.";
const pool = { llmMedium: 1, llmSmall: 2, gpu: 4 };

function view(spec: JobSpec, round: number, state: JobView["state"], result: unknown): JobView {
  return {
    id: `j_${spec.key}`,
    taskId: "t",
    key: spec.key ?? "",
    kind: spec.kind,
    title: spec.title ?? "",
    round,
    state,
    requires: {},
    priceMicros: 100,
    attempts: [
      { leaseId: "a1", deviceId: "dev-a", state: state === "accepted" ? "accepted" : "lost", startedAt: Date.now() },
      { leaseId: "a2", deviceId: "dev-b", state: state === "accepted" ? "accepted" : "lost", startedAt: Date.now() },
    ],
    ...(result === undefined ? {} : { result }),
  } as JobView;
}

type Maker = (words: number, shard: number) => unknown;
const shapes: Record<string, { state: JobView["state"]; make: Maker }> = {
  "the last window bin is the largest": { state: "accepted", make: (words) => ({ sum: Array.from({ length: words }, (_, w) => (w === 0 ? 1000 : w === 11 ? 900 : w === 10 ? 800 : 3)) }) },
  "hash-like huge counts in every word": { state: "accepted", make: (words, shard) => ({ sum: Array.from({ length: words }, (_, w) => ((w * 2654435761 + shard * 40503) >>> 0) * 1.37) }) },
  "more nights seen than simulated": { state: "accepted", make: (words) => ({ sum: Array.from({ length: words }, (_, w) => (w === 0 ? 10 : 5000)) }) },
  "all zeros": { state: "accepted", make: (words) => ({ sum: new Array(words).fill(0) }) },
  "negative and fractional counts": { state: "accepted", make: (words) => ({ sum: Array.from({ length: words }, (_, w) => (w % 2 ? -7.5 : 12.25)) }) },
  "too few words": { state: "accepted", make: () => ({ sum: [100, 50] }) },
  "an empty sum": { state: "accepted", make: () => ({ sum: [] }) },
  "words that are not numbers": { state: "accepted", make: (words) => ({ sum: new Array(words).fill("12") }) },
  "no sum at all": { state: "accepted", make: () => ({}) },
  "a null result": { state: "accepted", make: () => null },
  "every gpu job failed": { state: "failed", make: () => ({ error: "not finished within 45s: the round moved on without it" }) },
};

let n = 0;
for (const [name, shape] of Object.entries(shapes)) {
  const taskId = `t_results_${n++}`;
  let outcome = "";
  try {
    const zero = await orchestrator.step({ taskId, prompt, round: 0, pool, jobs: [] });
    if (zero.done) throw new Error("round 0 answered at once");
    const reads = zero.jobs.map((spec) => view(spec, 0, "accepted", { fields: {}, summary: "", evidence: [] }));
    const one = await orchestrator.step({ taskId, prompt, round: 1, pool, jobs: reads });
    if (one.done) throw new Error("round 1 answered at once");
    const gpu = one.jobs.map((spec, i) => {
      if (spec.kind !== "gpu") return view(spec, 1, "failed", undefined);
      if (spec.payload.reduce === "concat") return view(spec, 1, shape.state, shape.state === "accepted" ? { bytes: 1, url: "/x", png: "/x.png" } : shape.make(0, i));
      return view(spec, 1, shape.state, shape.make(spec.payload.words, i));
    });
    const last: StepOutput = await orchestrator.step({ taskId, prompt, round: 2, pool, jobs: [...reads, ...gpu] });
    outcome = last.done ? last.answer : `asked for ${last.jobs.length} more jobs`;
    const headline = outcome.split("\n")[0] ?? "";
    const percents = [...outcome.matchAll(/(-?\d+(?:\.\d+)?)%/g)].map((m) => Number(m[1]));
    const sane = percents.every((p) => p >= 0 && p <= 100) && !/NaN|undefined|Infinity/.test(outcome);
    check(last.done && outcome.length > 0, `${name}: the answer is written (${headline.slice(0, 90)})`);
    check(sane, `${name}: no impossible number in the answer (${percents.filter((p) => p < 0 || p > 100).slice(0, 3).join(", ") || (/NaN|undefined|Infinity/.exec(outcome)?.[0] ?? "ok")})`);
  } catch (e) {
    check(false, `${name}: the orchestrator threw: ${String((e as Error)?.stack ?? e).split("\n").slice(0, 3).join(" | ")}`);
  }
}

if (failures.length) {
  console.log(`${failures.length} FAILED`);
  process.exit(1);
}
console.log("soundness-sky-results: all checks passed");
process.exit(0);
