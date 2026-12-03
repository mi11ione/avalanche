import type { Finding, GpuResult, JobSpec, JobView, Orchestrator, OrchestratorDeps, StepInput, StepOutput, WebResult } from "../../shared/protocol";
import {
  LIBRARY,
  IMAGE_WIDTH,
  IMAGE_HEIGHT,
  encodeArg,
  decodeWords,
  gbmHalfRange,
  pnlRange,
  interpretGbm,
  interpretPnl,
  interpretAurora,
  interpretRunway,
  interpretSweep,
  describeSweep,
  packAuroraWindow,
  auroraOutcome,
  auroraCountsPlausible,
  type AuroraOutcome,
  fmt,
  type Interpretation,
} from "./kernels";
import { callStructured, modelName, fastModelName, warmCache as warmModelCache, type ModelCall } from "./llm";
import {
  isSkyTask,
  townCandidates,
  coordinateQuery,
  normalizeName,
  locateFromResults,
  buildSkyContext,
  nightsNamedIn,
  skyRoundZeroJobs,
  skyInputs,
  skyExtractSystem,
  windowLabel,
  CLOUD_PRIOR,
  SKY_EXTRACT_SCHEMA,
  type SkyContext,
  type SkyExtract,
  type SkyInputs,
  type SkyLocation,
} from "./sky";
import { systemPrompt, PLAN_SCHEMA, REPAIR_SCHEMA, REPAIR_SYSTEM, type PlanOutput } from "./prompt";
import { declined, declineAnswer, declineLine, copiedFromPrompt, type UseVerdict } from "./gate";
import { PRODUCT_NAME } from "../brand";

export const MAX_ROUND = 3;
const READ_MAX_CHARS = 6000;
const RESEARCH_MAX_PAGES = 3;
const INVOCATIONS_PER_SHARD = 16384;
const MAX_INVOCATIONS_PER_SHARD = 4_000_000;
const STEP_BUDGET_PER_SHARD = 720_000_000;
const AURORA_BATCH = 64;

export interface ModelCallInfo {
  taskId: string;
  round: number;
  purpose: string;
  model: string;
  ms: number;
  micros: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface SkyImageOptions {
  name: string;
  width: number;
  height: number;
  tilesX: number;
  tilesY: number;
  kp: number;
  cloud: number;
  hour: number;
  seed: number;
  samples?: number;
}

export type SkyImageJobs = (opts: SkyImageOptions) => JobSpec[];

export interface OrchestratorHooks {
  onModelCall?(info: ModelCallInfo): void;
  skyImageJobs?: SkyImageJobs;
}

const SKY_WIDTH = 1280;
const SKY_HEIGHT = 720;

export function skyTileGrid(gpuDevices: number): { tilesX: number; tilesY: number } {
  const target = gpuDevices <= 1 ? 4 : clamp(Math.round(3 * gpuDevices), 6, 60);
  const low = gpuDevices <= 1 ? 4 : 6;
  let best = { tilesX: 2, tilesY: 2, score: Infinity };
  for (let tilesX = 1; tilesX <= 16; tilesX++)
    for (let tilesY = 1; tilesY <= 9; tilesY++) {
      const count = tilesX * tilesY;
      if (count < low || count > 60) continue;
      const aspect = SKY_WIDTH / tilesX / (SKY_HEIGHT / tilesY);
      const score = Math.abs(count - target) / Math.max(1, target / 6) + 4 * Math.abs(Math.log(aspect));
      if (score < best.score) best = { tilesX, tilesY, score };
    }
  return { tilesX: best.tilesX, tilesY: best.tilesY };
}

export function shardsPerSimulation(gpuDevices: number): number {
  return gpuDevices <= 1 ? 1 : clamp(Math.round(1.5 * gpuDevices), 2, 16);
}

const RETIRED_NAMES = /\b(?:nightshift|nocturne)\b/gi;

export function brandSafe(text: string, prompt: string): string {
  let out = text.replace(RETIRED_NAMES, PRODUCT_NAME);
  if (/kaamos lodge/i.test(prompt)) out = out.replace(/\bKaamos\b(?!\s+Lodge)/g, "Kaamos Lodge");
  else out = out.replace(/\bKaamos(?:\s+Lodge)?\b/gi, "the site");
  return out;
}

async function loadSkyImageJobs(): Promise<SkyImageJobs | null> {
  try {
    const module = (await import(new URL("../kernels/index.ts", import.meta.url).href)) as { skyImageJobs?: SkyImageJobs };
    return typeof module.skyImageJobs === "function" ? module.skyImageJobs : null;
  } catch {
    return null;
  }
}

interface Shard {
  offset: number;
  n: number;
}

interface Sim {
  id: string;
  kernel: string;
  title: string;
  args: Record<string, number>;
  words: number;
  reduce: "sum" | "concat";
  labels: string[];
  unitsPerInvocation: number;
  workUnit: string;
  shards: Map<string, Shard>;
}

interface TaskMemory {
  sims: Map<string, Sim>;
  renderKeys: Set<string>;
  pendingAnswer: string | null;
  skyValues: AuroraOutcome | null;
  skySum: number[] | null;
  auroraSums: Map<string, number[]>;
  sky: { context: SkyContext; inputs: SkyInputs | null; simIds: string[]; render: string | null } | null;
}

interface RoundSummary {
  text: string;
  histograms: string[];
  sources: { url: string; quote: string }[];
  computeLine: string;
}

type PlanGpu = PlanOutput["gpu"][number];

function clamp(value: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, value));
}

function finite(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function trim(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

const DEVICE_WORDS = /\b(?:(?:\d+|the|a|an|one|two|three|four|five|six|seven|eight|nine|ten|some|several|all|our)\s+)?(?:Macs?|MacBooks?|iPhones?|iPads?|phones?|tablets?|browsers?|laptops?|Verda)\b/gi;

export function poolWords(text: string): string {
  return text
    .replace(DEVICE_WORDS, "the pool")
    .replace(/\bthe pool(?:\s*(?:\/|,|and|or)\s*the pool)+/g, "the pool")
    .replace(/\b(asking|sending|giving|handing)\s+the pool\s+(?=for|to)/gi, "$1 ")
    .replace(/\bthe pool\s+(reads?|is reading|will read|looks? up|researche?s)\b/gi, "$1")
    .replace(/\b(on|across) the pool's GPUs\b/gi, "$1 the GPUs")
    .replace(/,?\s*(each|every) (shard|job|result)s? (is )?(checked|run|verified|cross-checked)( on two devices)?( and (results are )?(compared|cross-checked))?/gi, "");
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function isFinding(value: unknown): value is Finding {
  return !!value && typeof value === "object" && "fields" in value && "evidence" in value;
}

function acceptedDevices(job: JobView): string[] {
  return job.attempts.filter((attempt) => attempt.state === "accepted").map((attempt) => attempt.deviceId);
}

function warmCache(): Promise<void> {
  return warmModelCache(systemPrompt(), PLAN_SCHEMA);
}

export function createOrchestrator(deps: OrchestratorDeps & OrchestratorHooks): Orchestrator {
  const memories = new Map<string, TaskMemory>();
  const verifiedKernels = new Set<string>();
  const prompts = new Map<string, string>();
  const note = (taskId: string, text: string) => deps.note(taskId, brandSafe(text, prompts.get(taskId) ?? ""));

  function memoryFor(taskId: string): TaskMemory {
    let memory = memories.get(taskId);
    if (!memory) {
      memory = { sims: new Map(), renderKeys: new Set(), pendingAnswer: null, skyValues: null, skySum: null, auroraSums: new Map(), sky: null };
      memories.set(taskId, memory);
    }
    return memory;
  }

  async function callModel<T>(taskId: string, round: number, purpose: string, system: string, user: string, schema: Record<string, unknown>, maxTokens: number, model?: string): Promise<T> {
    let call: ModelCall<T>;
    try {
      call = await callStructured<T>(system, user, schema, maxTokens, model);
    } catch (error) {
      const micros = (error as { micros?: number }).micros;
      if (micros) deps.spent(taskId, micros);
      throw error;
    }
    deps.spent(taskId, call.micros);
    deps.onModelCall?.({
      taskId,
      round,
      purpose,
      model: call.model,
      ms: call.ms,
      micros: call.micros,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      cacheReadTokens: call.cacheReadTokens,
    });
    return call.data;
  }

  async function checkWithRepair(taskId: string, round: number, title: string, wgsl: string): Promise<string | null> {
    let current = wgsl;
    for (let attempt = 0; attempt <= 2; attempt++) {
      if (verifiedKernels.has(current)) return current;
      let result: { ok: true } | { ok: false; error: string };
      try {
        result = await deps.checkKernel(current);
      } catch (error) {
        result = { ok: false, error: (error as Error).message };
      }
      if (result.ok) {
        verifiedKernels.add(current);
        return current;
      }
      if (attempt === 2) break;
      note(taskId, `kernel for "${title}" failed validation, repairing (attempt ${attempt + 1} of 2)`);
      try {
        const repaired = await callModel<{ wgsl: string }>(
          taskId,
          round,
          "repair",
          REPAIR_SYSTEM,
          `Kernel:\n${current}\n\nValidator error:\n${trim(result.error, 1500)}`,
          REPAIR_SCHEMA,
          6000,
        );
        current = repaired.wgsl;
      } catch (error) {
        note(taskId, `kernel repair failed: ${trim((error as Error).message, 120)}`);
        break;
      }
    }
    note(taskId, `dropped "${title}": its kernel does not pass validation`);
    return null;
  }

  function poolLine(input: StepInput): string {
    const { llmMedium, llmSmall, gpu } = input.pool;
    const lines = [`Pool online now: ${llmMedium} Macs with a research model, ${llmSmall} phones/tablets with a small model, ${gpu} GPUs.`];
    if (llmMedium === 0 && llmSmall > 0) lines.push("No research devices: use reads (search query or exact url) instead of research.");
    if (llmMedium + llmSmall === 0) lines.push("No LLM devices online: skip research and reads; use clearly labeled assumptions from your own knowledge.");
    if (gpu === 0) lines.push("No GPUs online: skip gpu jobs.");
    return lines.join(" ");
  }

  function summarize(input: StepInput, memory: TaskMemory): RoundSummary {
    const lines: string[] = [];
    const histograms: string[] = [];
    const sources: { url: string; quote: string }[] = [];
    const seenSources = new Set<string>();
    let reads = 0;
    let research = 0;
    let quotes = 0;
    let gpuShards = 0;
    let invocations = 0;
    const simulated = new Map<string, number>();
    const pages = new Set<string>();

    for (const job of input.jobs) {
      if (job.kind === "gpu") continue;
      const label = `[${job.key}] ${job.kind} "${job.title}"`;
      if (job.state === "accepted" && isFinding(job.result)) {
        if (job.kind === "research") research++;
        else reads++;
        const finding = job.result;
        const fields = Object.entries(finding.fields)
          .map(([name, value]) => `${name}=${value === null ? "not found" : trim(String(value), 80)}`)
          .join("; ");
        lines.push(`${label}: verified\n  fields: ${fields}\n  summary: ${trim(finding.summary ?? "", 240)}`);
        quotes += (finding.evidence ?? []).length;
        for (const evidence of (finding.evidence ?? []).slice(0, 3)) {
          pages.add(evidence.url);
          lines.push(`  quote: "${trim(evidence.quote, 220)}" (${evidence.url})`);
          if (!seenSources.has(evidence.url) && sources.length < 8) {
            seenSources.add(evidence.url);
            sources.push({ url: evidence.url, quote: trim(evidence.quote, 220) });
          }
        }
      } else if (job.state === "failed") {
        const reason = job.verification?.detail ?? job.attempts.at(-1)?.note ?? "";
        lines.push(`${label}: FAILED${reason ? ` (${trim(reason, 100)})` : ""}`);
      } else {
        lines.push(`${label}: not finished (${job.state})`);
      }
    }

    for (const sim of memory.sims.values()) {
      const jobs = input.jobs.filter((job) => sim.shards.has(job.key));
      if (!jobs.length) continue;
      const accepted = jobs.filter((job) => job.state === "accepted" && job.result);
      const sum = new Array(sim.words).fill(0);
      const top: { score: number; index: number; loss: number }[] = [];
      const concatStats = { count: 0, min: new Array(sim.words).fill(Infinity), max: new Array(sim.words).fill(-Infinity), total: new Array(sim.words).fill(0) };
      let acceptedUnits = 0;
      let evaluated = 0;
      for (const job of accepted) {
        const shard = sim.shards.get(job.key)!;
        const result = job.result as GpuResult;
        gpuShards++;
        invocations += shard.n * Math.max(1, acceptedDevices(job).length);
        acceptedUnits += shard.n * sim.unitsPerInvocation;
        if (sim.reduce === "sum" && Array.isArray(result.sum)) {
          for (let w = 0; w < sim.words; w++) sum[w] += finite(result.sum[w], 0);
        } else if (sim.reduce === "concat" && typeof result.b64 === "string") {
          const words = decodeWords(result.b64);
          if (sim.kernel === "price_sweep") {
            interpretSweep(words, shard.offset, sim.args, top);
            evaluated += shard.n;
          } else if (sim.kernel === "custom") {
            for (let i = 0; i * sim.words < words.length; i++) {
              concatStats.count++;
              for (let w = 0; w < sim.words; w++) {
                const value = words[i * sim.words + w] ?? 0;
                concatStats.min[w] = Math.min(concatStats.min[w], value);
                concatStats.max[w] = Math.max(concatStats.max[w], value);
                concatStats.total[w] += value;
              }
            }
          }
        }
      }
      simulated.set(sim.workUnit, (simulated.get(sim.workUnit) ?? 0) + acceptedUnits);
      const paired = accepted.filter((job) => acceptedDevices(job).length >= 2).length;
      const single = accepted.length - paired;
      const header = `[${sim.id}] gpu ${sim.kernel} "${sim.title}": ${accepted.length}/${jobs.length} shards accepted${accepted.length ? ` (${paired} on two agreeing devices${single ? `, ${single} from a single device because no second one was free` : ""})` : ""}`;
      if (!accepted.length) {
        lines.push(`${header}. No verified output.`);
        continue;
      }
      let interpretation: Interpretation | null = null;
      if (sim.kernel === "gbm_paths") interpretation = interpretGbm(sum, sim.args);
      else if (sim.kernel === "pnl_mc") interpretation = interpretPnl(sum, sim.args);
      else if (sim.kernel === "aurora_night") {
        interpretation = interpretAurora(sum, sim.args);
        memory.skyValues = auroraOutcome(sum, sim.args);
        memory.skySum = sum;
        memory.auroraSums.set(sim.id, sum);
      }
      else if (sim.kernel === "runway_mc") interpretation = interpretRunway(sum, sim.args);
      else if (sim.kernel === "price_sweep") interpretation = { text: describeSweep(top, sim.args, evaluated), histogram: "" };
      else if (sim.kernel === "fan_image") {
        const rows = accepted.reduce((total, job) => total + sim.shards.get(job.key)!.n / IMAGE_WIDTH, 0);
        interpretation = { text: `rendered ${rows} of ${IMAGE_HEIGHT} rows of the ${IMAGE_WIDTH}x${IMAGE_HEIGHT} price cone (visual only)`, histogram: "" };
      } else if (sim.reduce === "sum") {
        const text = sim.labels.length
          ? sum.map((value, w) => `${sim.labels[w] ?? `word_${w}`}=${value}`).join(", ")
          : sum.map((value, w) => `word_${w}=${value}`).join(", ");
        interpretation = { text: `invocations=${accepted.reduce((t, job) => t + sim.shards.get(job.key)!.n, 0)}; sums: ${text}`, histogram: "" };
      } else {
        const text = Array.from({ length: sim.words }, (_, w) => {
          const name = sim.labels[w] ?? `word_${w}`;
          return `${name}: min ${concatStats.min[w]}, max ${concatStats.max[w]}, mean ${(concatStats.total[w] / Math.max(1, concatStats.count)).toFixed(3)}`;
        }).join("; ");
        interpretation = { text: `${concatStats.count} invocations; ${text}`, histogram: "" };
      }
      lines.push(`${header}\n  ${interpretation.text.split("\n").join("\n  ")}`);
      if (interpretation.histogram) histograms.push(interpretation.histogram);
    }

    const renderJobs = input.jobs.filter((job) => memory.renderKeys.has(job.key));
    const renderAccepted = renderJobs.filter((job) => job.state === "accepted");
    const gpuAccepted = input.jobs.filter((job) => job.kind === "gpu" && job.state === "accepted");
    const gpuPaired = gpuAccepted.filter((job) => acceptedDevices(job).length >= 2).length;
    const gpuSingle = gpuAccepted.length - gpuPaired;
    const simulatedText = [...simulated.entries()]
      .filter(([, units]) => units > 0)
      .map(([unit, units]) => `${fmt(units, 0)} ${unit}`)
      .join(" and ");
    const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const parts: string[] = [];
    const webParts = [reads ? plural(reads, "page read") : "", research ? plural(research, "research job") : ""].filter(Boolean);
    if (webParts.length) parts.push(`${webParts.join(" and ")}, ${plural(quotes, "quote")} checked on ${plural(pages.size, "page")}`);
    if (gpuAccepted.length) {
      const what = [gpuShards ? `${plural(gpuShards, "simulation shard")}, ${fmt(invocations, 0)} kernel invocations run${simulatedText ? `, ${simulatedText} simulated` : ""}` : "", renderJobs.length ? `the ${SKY_WIDTH}x${SKY_HEIGHT} sky in ${renderAccepted.length} of ${renderJobs.length} tiles` : ""]
        .filter(Boolean)
        .join("; ");
      const checked = gpuSingle === 0
        ? `each run on two devices and compared`
        : gpuPaired === 0
          ? `each accepted from a single device because no second one was free`
          : `${gpuPaired} run on two devices and compared, ${gpuSingle} accepted from a single device because no second one was free`;
      parts.push(`${plural(gpuAccepted.length, "GPU job")} (${what}): ${checked}`);
    }
    const computeLine = parts.length ? `Verified work: ${parts.join("; ")}.` : "No work was verified.";
    return { text: lines.join("\n") || "(no results yet)", histograms, sources, computeLine };
  }

  function composeAnswer(answer: string, summary: RoundSummary | null): string {
    const body = answer.trim() || "No answer could be produced from verified results.";
    const blocks: string[] = [];
    const split = body.indexOf("\n");
    const headline = (split < 0 ? body : body.slice(0, split)).replace(/[*_`#>]/g, "").replace(/^\s*[-+]\s+/, "").trim();
    const rest = split < 0 ? "" : body.slice(split + 1).trim();
    blocks.push(headline);
    if (summary?.histograms.length) blocks.push(summary.histograms.map((h) => "```\n" + h + "\n```").join("\n"));
    if (rest) blocks.push(rest);
    if (summary?.sources.length) {
      blocks.push(["**Sources**", ...summary.sources.map((s) => `- [${hostOf(s.url)}](${s.url}): "${s.quote}"`)].join("\n"));
    }
    if (summary) blocks.push(`_${summary.computeLine}_`);
    return blocks.join("\n\n");
  }

  function fallbackAnswer(summary: RoundSummary | null, error: string): string {
    return composeAnswer(
      `The orchestrator model was unavailable; verified results so far are below\n\n${trim(error, 160)}\n\n${summary ? "```\n" + summary.text + "\n```" : ""}`,
      summary,
    );
  }

  async function plan(input: StepInput, summary: RoundSummary | null, final: boolean, extra = ""): Promise<PlanOutput> {
    const user = [
      `Task: ${input.prompt}`,
      `Round ${input.round} (rounds 0..${MAX_ROUND}).${final ? " FINAL: set done=true and write the answer now from what is verified." : ""}`,
      poolLine(input),
      summary ? `Results so far:\n${summary.text}` : "No results yet: plan round 0.",
      extra,
    ]
      .filter(Boolean)
      .join("\n\n");
    return callModel<PlanOutput>(input.taskId, input.round, final ? "final" : `plan r${input.round}`, systemPrompt(), user, PLAN_SCHEMA, 8000);
  }

  async function readJobs(input: StepInput, specs: PlanOutput["reads"], capacity: number): Promise<JobSpec[]> {
    if (!specs.length) return [];
    const perSpec = clamp(Math.floor(capacity / specs.length), 1, 3);
    const searched = await Promise.all(
      specs.map(async (spec) => {
        if (spec.url && /^https?:\/\//.test(spec.url)) return [spec.url];
        const query = spec.query || spec.question;
        try {
          const results: WebResult[] = await deps.search(query, 8);
          const urls: string[] = [];
          for (const result of results) {
            if (urls.length >= perSpec) break;
            if (!/^https?:\/\//.test(result.url) || /\.pdf($|\?)/i.test(result.url) || urls.includes(result.url)) continue;
            urls.push(result.url);
          }
          return urls;
        } catch (error) {
          note(input.taskId, `search failed for "${trim(query, 60)}": ${trim((error as Error).message, 80)}`);
          return [];
        }
      }),
    );
    const jobs: JobSpec[] = [];
    specs.forEach((spec, k) => {
      searched[k]!.forEach((url, j) => {
        jobs.push({
          key: `r${input.round}-read-${k}-${j}`,
          title: `${trim(spec.title, 60)} · ${hostOf(url)}`,
          kind: "read",
          payload: { url, question: spec.question, fields: spec.fields.slice(0, 3), maxChars: READ_MAX_CHARS },
        });
      });
    });
    const searchedCount = specs.filter((spec) => !(spec.url && /^https?:\/\//.test(spec.url))).length;
    if (searchedCount) note(input.taskId, `searched the web for ${searchedCount} question${searchedCount > 1 ? "s" : ""}: ${jobs.length} pages to read`);
    return jobs;
  }

  function buildShards(simId: string, title: string, round: number, kernel: string, args: Record<string, number>, spec: PlanGpu, baseShards: number) {
    const library = LIBRARY[kernel];
    const params = new Array(16).fill(0);
    const seed = (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1;
    params[2] = seed;
    if (library) for (const arg of library.args) params[arg.slot] = encodeArg(arg.type, args[arg.name]!);
    if (kernel === "aurora_night") for (let w = 0; w < 8; w++) params[3 + w] = packAuroraWindow(args[`kp${w}`]!, args[`cloud${w}`]!);
    if (!library)
      spec.args.slice(0, 13).forEach((arg, k) => {
        params[3 + k] = encodeArg(/_u32$/.test(arg.name) ? "u32" : "f32", finite(arg.value, 0));
      });

    const pieces: { offset: number; n: number; params: number[]; title: string; key?: string }[] = [];
    let unitsPerInvocation = 1;
    const work = clamp(finite(spec.work, library?.defaultWork ?? 1_000_000), 1, library?.maxWork ?? 256_000_000);

    const evenSharding = (total: number, shards: number) => {
      const n = Math.ceil(total / shards);
      for (let s = 0; s < shards; s++) {
        const offset = s * n;
        const count = Math.min(n, total - offset);
        if (count <= 0) break;
        pieces.push({ offset, n: count, params: [...params], title: `${title} · shard ${s + 1}/${shards}` });
      }
    };

    if (kernel === "gbm_paths" || kernel === "pnl_mc" || kernel === "runway_mc") {
      const stepsPerUnit = kernel === "gbm_paths" ? args.steps! : kernel === "runway_mc" ? args.months! : 4;
      const perShardCap = Math.max(1, Math.floor(STEP_BUDGET_PER_SHARD / Math.max(1, stepsPerUnit)));
      const shards = clamp(Math.max(baseShards, Math.ceil(work / perShardCap)), 1, 64);
      const n = clamp(Math.ceil(work / shards), 1, INVOCATIONS_PER_SHARD);
      const per = clamp(Math.ceil(work / (shards * n)), 1, 2048);
      unitsPerInvocation = per;
      const perSlot = kernel === "gbm_paths" ? 10 : kernel === "pnl_mc" ? 14 : 13;
      params[perSlot] = per;
      if (kernel === "gbm_paths") params[11] = encodeArg("f32", args.halfRange!);
      if (kernel === "pnl_mc") {
        params[12] = encodeArg("f32", args.lo!);
        params[13] = encodeArg("f32", args.hi!);
      }
      for (let s = 0; s < shards; s++) pieces.push({ offset: s * n, n, params: [...params], title: `${title} · shard ${s + 1}/${shards}` });
    } else if (kernel === "aurora_night") {
      unitsPerInvocation = AURORA_BATCH;
      const perShardCap = Math.floor(STEP_BUDGET_PER_SHARD / 8);
      const shards = clamp(Math.max(baseShards, Math.ceil(work / perShardCap)), 1, 64);
      const n = clamp(Math.ceil(work / (shards * AURORA_BATCH)), 1, MAX_INVOCATIONS_PER_SHARD);
      for (let s = 0; s < shards; s++) pieces.push({ offset: s * n, n, params: [...params], title: `${title} · shard ${s + 1}/${shards}` });
    } else if (kernel === "price_sweep") {
      const grid = args.priceSteps! * args.capSteps!;
      const shards = clamp(Math.max(baseShards, Math.ceil((grid * args.scenarios!) / 64_000_000)), 1, 64);
      evenSharding(grid, shards);
    } else if (kernel === "fan_image") {
      params[3] = IMAGE_WIDTH;
      params[4] = IMAGE_HEIGHT;
      params[5] = 0;
      params[7] = IMAGE_WIDTH;
      params[15] = encodeArg("f32", 1);
      const tiles = clamp(Math.max(baseShards, 4), 4, 32);
      const rowsPerTile = Math.ceil(IMAGE_HEIGHT / tiles);
      for (let t = 0; t < tiles; t++) {
        const row = t * rowsPerTile;
        const rows = Math.min(rowsPerTile, IMAGE_HEIGHT - row);
        if (rows <= 0) break;
        const tileParams = [...params];
        tileParams[6] = row;
        pieces.push({
          offset: 0,
          n: rows * IMAGE_WIDTH,
          params: tileParams,
          title: `${title} \u00b7 tile ${t + 1}/${tiles}`,
          key: `img:fan${round}:${IMAGE_WIDTH}x${IMAGE_HEIGHT}:0,${row},${IMAGE_WIDTH},${rows}`,
        });
      }
    } else {
      const total = clamp(Math.round(work), 1, 16_000_000);
      const shards = clamp(Math.max(baseShards, Math.ceil(total / MAX_INVOCATIONS_PER_SHARD)), 1, 64);
      evenSharding(total, shards);
    }

    const jobs: JobSpec[] = [];
    const shardMap = new Map<string, Shard>();
    pieces.forEach((piece, s) => {
      piece.params[0] = piece.n;
      piece.params[1] = piece.offset;
      const key = piece.key ?? `${simId}-${s}`;
      shardMap.set(key, { offset: piece.offset, n: piece.n });
      jobs.push({ key, title: piece.title, kind: "gpu", payload: { wgsl: "", n: piece.n, words: 0, params: piece.params, reduce: "sum", tolerance: 0 } });
    });
    return { jobs, shardMap, unitsPerInvocation, round };
  }

  function resolveArgs(kernel: string, spec: PlanGpu): Record<string, number> {
    const library = LIBRARY[kernel];
    const args: Record<string, number> = {};
    for (const arg of spec.args) args[arg.name] = finite(arg.value, NaN);
    if (!library) return args;
    const resolved: Record<string, number> = {};
    for (const arg of library.args) resolved[arg.name] = Number.isFinite(args[arg.name]) ? args[arg.name]! : arg.fallback;
    if (args.notional !== undefined && Number.isFinite(args.notional)) resolved.notional = args.notional;
    if (kernel === "gbm_paths") {
      resolved.steps = clamp(Math.round(resolved.steps!), 1, 2000);
      resolved.halfRange = gbmHalfRange(resolved.vol!, resolved.steps!, resolved.stepYears!);
    }
    if (kernel === "pnl_mc") Object.assign(resolved, pnlRange(resolved));
    if (kernel === "runway_mc") resolved.months = clamp(Math.round(resolved.months!), 1, 240);
    if (kernel === "price_sweep") {
      resolved.priceSteps = clamp(Math.round(resolved.priceSteps!), 1, 2000);
      resolved.capSteps = clamp(Math.round(resolved.capSteps!), 1, 2000);
      resolved.scenarios = clamp(Math.round(resolved.scenarios!), 1, 8192);
    }
    if (kernel === "aurora_night") {
      resolved.darkMask = clamp(Math.round(resolved.darkMask!), 0, 255);
      resolved.cloud = clamp(Number.isFinite(args.cloud) ? args.cloud! : 0.5, 0, 1);
      resolved.firstWindowUtc = Number.isFinite(args.firstWindowUtc) ? Math.round(args.firstWindowUtc!) : 15;
      resolved.utcOffset = Number.isFinite(args.utcOffset) ? args.utcOffset! : 2;
      for (let w = 0; w < 8; w++) {
        const raw = args[`cloud${w}`];
        const cloud = Number.isFinite(raw) ? raw! : resolved.cloud;
        resolved[`cloud${w}`] = clamp(cloud > 1 ? cloud / 100 : cloud, 0, 1);
        resolved[`kp${w}`] = clamp(resolved[`kp${w}`]!, 0, 9);
      }
    }
    return resolved;
  }

  async function gpuJobs(input: StepInput, memory: TaskMemory, specs: PlanGpu[]): Promise<JobSpec[]> {
    if (!specs.length) return [];
    if (input.pool.gpu === 0) {
      note(input.taskId, "no GPUs online: skipping the simulation");
      return [];
    }
    const chosen = specs.slice(0, 3);
    const baseShards = shardsPerSimulation(input.pool.gpu);
    const prepared = await Promise.all(
      chosen.map(async (spec, index) => {
        const kernel = LIBRARY[spec.kernel] ? spec.kernel : "custom";
        const library = LIBRARY[kernel];
        if (!library && !spec.wgsl.trim()) {
          note(input.taskId, `dropped "${spec.title}": custom kernel without code`);
          return null;
        }
        if (!library && copiedFromPrompt(spec.wgsl, input.prompt)) {
          note(input.taskId, `dropped "${spec.title}": its kernel repeats code from the task, and only kernels the orchestrator writes are run`);
          return null;
        }
        const wgsl = await checkWithRepair(input.taskId, input.round, spec.title, library ? library.wgsl : spec.wgsl);
        if (!wgsl) return null;
        const args = resolveArgs(kernel, spec);
        const simId = `g${input.round}${String.fromCharCode(97 + index)}`;
        const built = buildShards(simId, trim(spec.title, 70), input.round, kernel, args, spec, baseShards);
        const words = library ? library.words : clamp(Math.round(finite(spec.words, 1)), 1, 64);
        const reduce = library ? library.reduce : spec.reduce === "concat" ? "concat" : "sum";
        const tolerance = library ? library.tolerance : clamp(finite(spec.tolerance, 0.002), 0, 0.05);
        for (const job of built.jobs) {
          if (job.kind !== "gpu") continue;
          job.payload.wgsl = wgsl;
          job.payload.words = words;
          job.payload.reduce = reduce;
          job.payload.tolerance = tolerance;
        }
        memory.sims.set(simId, {
          id: simId,
          kernel,
          title: spec.title,
          args,
          words,
          reduce,
          labels: spec.labels ?? [],
          unitsPerInvocation: built.unitsPerInvocation,
          workUnit: library?.workUnit ?? "invocations",
          shards: built.shardMap,
        });
        const units = built.jobs.reduce((total, job) => total + (job.kind === "gpu" ? job.payload.n : 0), 0) * built.unitsPerInvocation;
        const what = library && kernel !== "fan_image" ? `${fmt(units, 0)} ${library.workUnit}` : kernel === "fan_image" ? `a ${IMAGE_WIDTH}x${IMAGE_HEIGHT} price cone` : `${fmt(units, 0)} kernel invocations`;
        const which = chosen.length > 1 ? ` for ${trim(spec.title, 50)}` : "";
        note(input.taskId, `${kernel === "fan_image" ? "rendering" : "simulating"} ${what}${which} in ${built.jobs.length} ${kernel === "fan_image" ? "tile" : "shard"}${built.jobs.length === 1 ? "" : "s"} across ${input.pool.gpu} GPU${input.pool.gpu === 1 ? "" : "s"}, checked on two devices where two are free`);
        return built.jobs;
      }),
    );
    if (input.pool.gpu === 1) note(input.taskId, "only one GPU online: shards cannot be compared on a second device unless one joins");
    return prepared.flatMap((jobs) => jobs ?? []);
  }

  async function searchResults(query: string, timeoutMs = 6000): Promise<WebResult[]> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        deps.search(query, 8),
        new Promise<WebResult[]>((resolve) => {
          timer = setTimeout(() => resolve([]), timeoutMs);
        }),
      ]);
    } catch {
      return [];
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function degrees(location: SkyLocation): string {
    return `${location.latitude.toFixed(2)}°N ${location.longitude.toFixed(2)}°E`;
  }

  function hh(hour: number): string {
    return String(hour).padStart(2, "0");
  }

  function meanOf(values: number[]): number {
    return values.reduce((a, b) => a + b, 0) / Math.max(1, values.length);
  }

  function decline(input: StepInput, verdict: UseVerdict): StepOutput {
    note(input.taskId, declineLine(verdict));
    memories.delete(input.taskId);
    return { done: true, answer: declineAnswer(verdict) };
  }

  async function skyRoundZero(input: StepInput, memory: TaskMemory): Promise<StepOutput> {
    const now = new Date();
    const towns = townCandidates(input.prompt);
    const early = new Map<string, Promise<WebResult[]>>();
    for (const town of towns) early.set(normalizeName(town), searchResults(coordinateQuery(town)));
    const extract = await callModel<SkyExtract>(input.taskId, 0, "sky extract", skyExtractSystem(now), input.prompt, SKY_EXTRACT_SCHEMA, 400, fastModelName()).catch((error: Error) => {
      note(input.taskId, `place lookup failed (${trim(error.message, 60)}), using the place name and the night as written`);
      return null;
    });
    if (declined(extract)) return decline(input, extract);
    const facts: SkyExtract = extract ?? {
      use_category: "allowed",
      use_activity: "",
      place: towns[0] ?? "the site",
      town: towns[0] ?? "",
      region: "",
      night_date: nightsNamedIn(input.prompt, now)[0] ?? now.toISOString().slice(0, 10),
      other_night_date: nightsNamedIn(input.prompt, now)[1] ?? "",
      utc_offset_hours: 2,
      latitude: NaN,
      longitude: NaN,
    };
    const target = (facts.town || facts.place || "").trim();
    const results = target ? await (early.get(normalizeName(target)) ?? searchResults(coordinateQuery(target))) : [];
    const found = target ? locateFromResults(results, target) : null;
    const location: SkyLocation = found
      ? { name: target, ...found }
      : { name: target || "the site", latitude: finite(facts.latitude, 66.5), longitude: finite(facts.longitude, 25.7), checked: false, hosts: [] };
    const context = buildSkyContext(facts, now, location);
    memory.sky = { context, inputs: null, simIds: [], render: null };
    const nightsText = context.nights.map((night) => `${night.weekday} ${night.date}`).join(" and ");
    note(
      input.taskId,
      location.checked
        ? `${context.place}: ${location.name}, ${degrees(location)} (${location.hosts.length} search results agree); ${nightsText}`
        : `${context.place}: location not confirmed by search, about ${location.latitude.toFixed(1)}°N (estimate); ${nightsText}`,
    );
    const llm = input.pool.llmMedium + input.pool.llmSmall;
    if (llm === 0) {
      note(input.taskId, "no LLM devices in the pool: simulating from typical values");
      return skyRoundOne({ ...input, round: 0 }, memory);
    }
    const jobs = skyRoundZeroJobs(context);
    note(
      input.taskId,
      `reading NOAA's Kp forecast${context.cloudReads.length ? ` and the hourly cloud forecast for ${location.name}` : " (no cloud forecast without a confirmed location)"}: ${jobs.length} reads`,
    );
    return { done: false, jobs };
  }

  async function skyRoundOne(input: StepInput, memory: TaskMemory): Promise<StepOutput> {
    const sky = memory.sky!;
    const context = sky.context;
    const inputs = skyInputs(context, input.jobs);
    sky.inputs = inputs;
    const perNight = context.nights
      .map((night, n) => {
        const own = inputs.nights[n]!;
        const kpText = own.kpCheckedDark
          ? `peak Kp ${Math.max(...own.kp).toFixed(1)}${own.kpCheckedDark < own.darkCount ? ` (${own.kpCheckedDark}/${own.darkCount} windows checked)` : ""}`
          : "no checked Kp";
        return `${night.weekday}: ${kpText}, ${own.cloudChecked ? `${Math.round(100 * meanOf(own.cloud))}% cloud` : "cloud unknown"}`;
      })
      .join("; ");
    note(input.taskId, `${perNight}; Kp ${inputs.kpNeeded} needed at ${inputs.latitude.toFixed(1)}°N`);
    const work = clamp(Math.round((input.pool.gpu * 25_000_000) / context.nights.length), 50_000_000, 600_000_000);
    const specs: PlanGpu[] = context.nights.map((night, n) => {
      const own = inputs.nights[n]!;
      const args: { name: string; value: number }[] = [];
      own.kp.forEach((value, w) => args.push({ name: `kp${w}`, value }));
      own.cloud.forEach((value, w) => args.push({ name: `cloud${w}`, value }));
      args.push(
        { name: "darkMask", value: own.darkMask },
        { name: "kpNeeded", value: inputs.kpNeeded },
        { name: "kpSd", value: own.kpSd },
        { name: "cloudSd", value: own.cloudChecked ? 0.12 : 0.25 },
        { name: "clearBelow", value: 0.5 },
        { name: "firstWindowUtc", value: night.firstWindowUtc },
        { name: "utcOffset", value: context.utcOffset },
      );
      return { title: `${night.weekday} night`, kernel: "aurora_night", work, args, wgsl: "", words: 0, reduce: "sum", tolerance: 0, labels: [] };
    });
    sky.simIds = specs.map((_, i) => `g${input.round}${String.fromCharCode(97 + i)}`);
    const night = context.nights[0]!;
    const main = inputs.nights[0]!;
    const parted = !main.cloudChecked || main.cloud[main.bestWindow]! > 0.5;
    const w = parted ? main.peakKpWindow : main.bestWindow;
    const hour = night.windows[w]!.localStart;
    const kp = main.kp[w]!;
    const kpText = main.kpSource[w] === "typical value" ? `typical Kp ${kp.toFixed(1)}` : `Kp ${kp.toFixed(1)}`;
    const time = `${night.weekday} ${hh(hour)}:00`;
    sky.render = parted ? `Rendered: the sky if the clouds part, ${time}, ${kpText}` : `Rendered: the forecast sky from ${context.place}, ${time}, ${kpText}`;
    const caption = parted
      ? `${main.cloudChecked ? `forecast cloud is ${Math.round(main.cloud[w]! * 100)}%` : "cloud unknown"}: rendering the sky if the clouds part, ${time}, ${kpText}`
      : `rendering the forecast sky from ${context.place}, ${time}, ${kpText}, ${Math.round(main.cloud[w]! * 100)}% cloud`;
    const [simulation, tiles] = await Promise.all([
      gpuJobs(input, memory, specs),
      skyJobs(input, memory, { wanted: true, kp, cloud: parted ? 0 : main.cloud[w]!, hour }, caption),
    ]);
    if (!tiles.length) sky.render = null;
    const jobs = [...simulation, ...tiles];
    if (jobs.length) return { done: false, jobs };
    return skyFinal(input, memory);
  }

  async function skyFinal(input: StepInput, memory: TaskMemory): Promise<StepOutput> {
    const sky = memory.sky!;
    const context = sky.context;
    const location = context.location;
    const inputs = sky.inputs ?? skyInputs(context, input.jobs);
    const summary = summarize(input, memory);
    const results = context.nights.map((_, n) => {
      const simId = sky.simIds[n];
      const sum = simId ? memory.auroraSums.get(simId) : undefined;
      const sim = simId ? memory.sims.get(simId) : undefined;
      return sum && sim && sum[0] && auroraCountsPlausible(sum) ? { sum, args: sim.args, outcome: auroraOutcome(sum, sim.args) } : null;
    });
    const mainSum = sky.simIds[0] ? memory.auroraSums.get(sky.simIds[0]) : undefined;
    const impossible = !!mainSum && mainSum.some((value) => value !== 0) && !auroraCountsPlausible(mainSum);
    const night = context.nights[0]!;
    const main = results[0];
    const mainInputs = inputs.nights[0]!;
    const meanCloud = Math.round(100 * meanOf(mainInputs.cloud));
    const kpAll = mainInputs.darkCount > 0 && mainInputs.kpCheckedDark === mainInputs.darkCount;
    const kpAny = mainInputs.kpCheckedDark > 0;
    const cloudText = mainInputs.cloudChecked ? `${meanCloud}% cloud` : "cloud unknown";
    const shareText = (p: number) => (p >= 99.5 ? ">99%" : p < 1 ? "<1%" : `${Math.round(p)}%`);
    const bullets: string[] = [];
    let headline: string;
    let histogram = "";
    if (main) {
      const nights = main.sum[0]!;
      const percent = main.outcome.probability * 100;
      const strong = main.sum[2]! / nights;
      const best = windowLabel(night, main.outcome.bestWindow);
      if (!kpAny) headline = `Forecast unavailable: typical odds ${shareText(percent)} for ${context.place} on ${night.weekday}`;
      else {
        const suffix = kpAll && strong >= 0.6 && (!mainInputs.cloudChecked || meanCloud > 50) ? `: aurora likely, ${cloudText}` : strong < 0.3 ? `: weak geomagnetic forecast, ${cloudText}` : `, best ${best}`;
        headline = `${shareText(percent)} chance from ${context.place} on ${night.weekday}${suffix}`;
      }
      histogram = interpretAurora(main.sum, main.args).histogram;
      const perWindow = night.windows
        .map((window, i) => (window.dark ? `${windowLabel(night, i)} ${((100 * main.sum[4 + i]!) / nights).toFixed(0)}%` : ""))
        .filter(Boolean)
        .join(", ");
      bullets.push(`- Seen from the ground on ${percent.toFixed(1)}% of ${fmt(nights, 0)} simulated ${night.weekday} nights; by window (local): ${perWindow}.`);
      bullets.push(
        `- The aurora itself: Kp reaches ${inputs.kpNeeded} (needed at ${inputs.latitude.toFixed(1)}°N) in a dark window on ${Math.round(100 * strong)}% of nights${kpAll ? "" : kpAny ? " (partly from typical values)" : " (from typical values)"}. A clear enough dark window comes up on ${Math.round((100 * main.sum[3]!) / nights)}%.`,
      );
    } else {
      headline = `Aurora odds from ${context.place} on ${night.weekday} could not be computed`;
      bullets.push(
        impossible
          ? "- The simulation shards came back with counts that cannot be right (for example more aurora nights than nights simulated), so no probability is given."
          : "- The Monte Carlo shards did not finish with agreeing results, so no probability is given.",
      );
    }
    const checked: string[] = [];
    const typical: string[] = [];
    const kpSources = [...new Set(mainInputs.kpSource.filter((source, i) => night.windows[i]!.dark && source !== "typical value"))].map((source) =>
      source === "3-day forecast" ? "NOAA 3-day forecast" : "NOAA 27-day outlook",
    );
    if (kpAll) checked.push(`Kp (${kpSources.join(" and ")})`);
    else if (kpAny) {
      checked.push(`Kp for ${mainInputs.kpCheckedDark} of ${mainInputs.darkCount} dark windows (${kpSources.join(" and ")})`);
      typical.push(`Kp for the other ${mainInputs.darkCount - mainInputs.kpCheckedDark}`);
    } else typical.push("Kp");
    if (mainInputs.cloudChecked) checked.push(`cloud (hourly forecast: ${mainInputs.cloudHours.join(", ")})`);
    else typical.push(`cloud (${Math.round(CLOUD_PRIOR * 100)}%)`);
    const placeText = location.checked ? `${location.name}, ${degrees(location)}` : `about ${location.latitude.toFixed(1)}°N, estimated`;
    const inputsLine = `Quote-checked forecasts: ${checked.join(", ") || "none"}. Typical values: ${typical.join(", ") || "none"}. Location: ${placeText}.`;
    const kpLine = night.windows.map((window, i) => `${hh(window.localStart)}:00 Kp ${mainInputs.kp[i]!.toFixed(2)} (${mainInputs.kpSource[i]})`).join(", ");
    bullets.push(`- ${night.weekday} Kp per 3-hour window: ${kpLine}.`);
    bullets.push(
      `- ${night.weekday} cloud cover: ${mainInputs.cloudChecked ? `${meanCloud}% (hourly forecast at ${mainInputs.cloudHours.join(", ")})` : `unknown, a typical ${Math.round(CLOUD_PRIOR * 100)}% was used`}; latitude ${inputs.latitude.toFixed(1)}°N (${location.checked ? `${location.name}, ${location.hosts.length} search results agree` : "estimated"}).`,
    );
    let betterBet = "";
    const other = context.nights[1];
    const alt = results[1];
    if (other && alt) {
      const otherInputs = inputs.nights[1]!;
      const altPercent = alt.outcome.probability * 100;
      const altBest = windowLabel(other, alt.outcome.bestWindow);
      const altCloud = otherInputs.cloudChecked ? `${Math.round(100 * meanOf(otherInputs.cloud))}% cloud` : "cloud unknown";
      const altKp = otherInputs.kpCheckedDark ? `peak Kp ${Math.max(...otherInputs.kp).toFixed(1)}` : "typical Kp";
      bullets.push(`- ${other.weekday} night for comparison: ${altPercent.toFixed(1)}%, best ${altBest}, ${altKp}, ${altCloud}.`);
      const mainPercent = main ? main.outcome.probability * 100 : 0;
      betterBet =
        altPercent > mainPercent + 2
          ? `${other.weekday} ${altBest} is the better bet: ${shareText(altPercent)}`
          : altPercent >= mainPercent - 2
            ? `${other.weekday} is no better: ${shareText(altPercent)} as well.`
            : `${night.weekday} is still the better night; ${other.weekday} comes out at ${shareText(altPercent)}.`;
    }
    for (const assumption of inputs.assumptions) bullets.push(`- Assumed: ${assumption}.`);
    let reasoning = "";
    try {
      const nightName = night.date === new Date().toISOString().slice(0, 10) ? "tonight" : `${night.weekday} night`;
      const result = await callModel<{ reasoning: string }>(
        input.taskId,
        input.round,
        "sky reasoning",
        `You explain an aurora forecast to travellers. Write 2-3 plain sentences (at most 60 words, no markdown, no numbers that are not in the facts) on what decides the chance of seeing it from the ground: geomagnetic activity versus clouds, and when to look. Call the night "${nightName}".${typical.length ? ` ${typical.join(" and ")} ${typical.length > 1 ? "are" : "is"} a typical value, not a forecast: say plainly that no forecast could be checked for it.` : ""} Call the aurora likely only if the first line does. Never use the word "evidence".`,
        `${headline}\n${inputsLine}\n${bullets.join("\n")}${betterBet ? `\n${betterBet}` : ""}`,
        { type: "object", additionalProperties: false, required: ["reasoning"], properties: { reasoning: { type: "string" } } },
        300,
        fastModelName(),
      );
      reasoning = result.reasoning.trim().replace(/\bevidence\b/gi, "sources");
    } catch (error) {
      note(input.taskId, `reasoning call failed: ${trim((error as Error).message, 80)}`);
    }
    const tilesAll = memory.renderKeys.size;
    const tilesDone = input.jobs.filter((job) => memory.renderKeys.has(job.key) && job.state === "accepted").length;
    const renderLine = sky.render && tilesDone ? `${sky.render}${tilesDone < tilesAll ? ` (${tilesDone} of ${tilesAll} tiles)` : ""}` : "";
    const blocks: string[] = [[headline, inputsLine, renderLine].filter(Boolean).join("\n")];
    if (histogram) blocks.push("```\n" + histogram + "\n```");
    if (reasoning) blocks.push(reasoning);
    blocks.push(bullets.join("\n"));
    if (summary.sources.length) blocks.push(["**Sources** (quotes checked against the pages served to the devices)", ...summary.sources.map((s) => `- [${hostOf(s.url)}](${s.url}): "${s.quote}"`)].join("\n"));
    blocks.push(`_${summary.computeLine}_`);
    if (betterBet) blocks.push(betterBet);
    memories.delete(input.taskId);
    return { done: true, answer: blocks.join("\n\n") };
  }

  async function skyJobs(input: StepInput, memory: TaskMemory, sky: PlanOutput["sky_render"], caption?: string): Promise<JobSpec[]> {
    if (input.pool.gpu === 0) {
      note(input.taskId, "no GPUs online: skipping the sky render");
      return [];
    }
    const make = deps.skyImageJobs ?? (await loadSkyImageJobs());
    if (!make) {
      note(input.taskId, "sky renderer is not available on this server: skipping the render");
      return [];
    }
    const { tilesX, tilesY } = skyTileGrid(input.pool.gpu);
    const simulated = memory.skyValues;
    const kp = clamp(simulated ? simulated.kp : finite(sky.kp, 3), 0, 9);
    const rawCloud = simulated ? simulated.cloud : finite(sky.cloud, 0.5);
    const cloud = clamp(rawCloud > 1 ? rawCloud / 100 : rawCloud, 0, 1);
    const hour = ((finite(simulated ? simulated.bestHour : sky.hour, 22) % 24) + 24) % 24;
    let tiles: JobSpec[];
    try {
      tiles = make({ name: "sky", width: SKY_WIDTH, height: SKY_HEIGHT, tilesX, tilesY, kp, cloud, hour, seed: (Math.floor(Math.random() * 0xffffffff) >>> 0) || 1 });
    } catch (error) {
      note(input.taskId, `sky renderer failed: ${trim((error as Error).message, 100)}`);
      return [];
    }
    const kernels = [...new Set(tiles.flatMap((job) => (job.kind === "gpu" ? [job.payload.wgsl] : [])))];
    for (const wgsl of kernels) {
      if (verifiedKernels.has(wgsl)) continue;
      const result = await deps.checkKernel(wgsl).catch((error: Error) => ({ ok: false as const, error: error.message }));
      if (!result.ok) {
        note(input.taskId, `sky kernel failed validation, skipping the render: ${trim(result.error, 100)}`);
        return [];
      }
      verifiedKernels.add(wgsl);
    }
    for (const job of tiles) memory.renderKeys.add(job.key);
    if (caption) note(input.taskId, `${caption}: ${tiles.length} tiles across ${input.pool.gpu} GPU${input.pool.gpu === 1 ? "" : "s"}`);
    else note(input.taskId, `rendering the night sky at Kp ${kp.toFixed(1)}, ${Math.round(cloud * 100)}% cloud, ${String(Math.floor(hour)).padStart(2, "0")}:${String(Math.round((hour % 1) * 60)).padStart(2, "0")}: ${tiles.length} tiles across ${input.pool.gpu} GPUs`);
    return tiles;
  }

  async function materialize(input: StepInput, memory: TaskMemory, planned: PlanOutput): Promise<JobSpec[]> {
    const { llmMedium, llmSmall } = input.pool;
    const llmDevices = llmMedium + llmSmall;
    let research = planned.research;
    const reads = [...planned.reads];
    if (research.length && llmMedium === 0) {
      if (llmDevices > 0) {
        note(input.taskId, `no research devices in the pool: turning ${research.length} research question${research.length > 1 ? "s" : ""} into page reads`);
        for (const spec of research) reads.push({ title: spec.title, url: "", query: spec.queries[0] ?? spec.question, question: spec.question, fields: spec.fields.slice(0, 3) });
      }
      research = [];
    }
    if (llmDevices === 0 && (research.length || reads.length)) {
      note(input.taskId, "no LLM devices online: skipping web research, the answer will use stated assumptions");
      research = [];
      reads.length = 0;
    }
    const researchCap = Math.max(1, llmMedium * 2);
    if (research.length > researchCap) research = research.slice(0, researchCap);
    const researchJobs: JobSpec[] = research.map((spec, k) => ({
      key: `r${input.round}-research-${k}`,
      title: trim(spec.title, 80),
      kind: "research",
      payload: { question: spec.question, queries: spec.queries.slice(0, 3), fields: spec.fields.slice(0, 4), maxPages: RESEARCH_MAX_PAGES },
    }));
    const readCapacity = Math.max(reads.length, llmSmall * 2 + Math.max(0, llmMedium * 2 - researchJobs.length));
    const [readSpecs, gpu] = await Promise.all([readJobs(input, reads, readCapacity), gpuJobs(input, memory, planned.gpu)]);
    return [...researchJobs, ...readSpecs, ...gpu];
  }

  if (process.env.ORCH_WARM !== "0" && (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN)) {
    const warm = () => warmCache().catch(() => undefined);
    void warm();
    const timer = setInterval(warm, 4 * 60 * 1000);
    (timer as { unref?: () => void }).unref?.();
  }

  async function step(input: StepInput): Promise<StepOutput> {
    prompts.set(input.taskId, input.prompt);
    try {
      const output = await run(input);
      if (!output.done) return output;
      prompts.delete(input.taskId);
      return { done: true, answer: brandSafe(output.answer, input.prompt) };
    } catch (error) {
      prompts.delete(input.taskId);
      throw error;
    }
  }

  async function run(input: StepInput): Promise<StepOutput> {
    const memory = memoryFor(input.taskId);
    if (input.round === 0 && isSkyTask(input.prompt)) return skyRoundZero(input, memory);
    if (memory.sky) {
      if (!memory.sky.inputs) return skyRoundOne(input, memory);
      return skyFinal(input, memory);
    }
    const summary = input.round > 0 ? summarize(input, memory) : null;
    if (memory.pendingAnswer !== null) {
      const answer = composeAnswer(memory.pendingAnswer, summary);
      memories.delete(input.taskId);
      return { done: true, answer };
    }
    const final = input.round >= MAX_ROUND;
    if (input.round === 0) note(input.taskId, `planning with ${modelName()}`);
    let planned: PlanOutput;
    try {
      planned = await plan(input, summary, final);
    } catch (error) {
      const message = (error as Error).message;
      note(input.taskId, `orchestrator model error: ${trim(message, 120)}`);
      if (input.round === 0) throw error;
      memories.delete(input.taskId);
      return { done: true, answer: fallbackAnswer(summary, message) };
    }
    if (input.round === 0 && declined(planned)) return decline(input, planned);
    if (planned.gpu.some((spec) => !LIBRARY[spec.kernel] && copiedFromPrompt(spec.wgsl, input.prompt))) {
      note(input.taskId, "a planned kernel repeated code from the task: the orchestrator writes its own");
      try {
        planned = await plan(
          input,
          summary,
          final,
          "Your custom kernel repeated code from the task. The pool runs only kernels you write: write your own WGSL for the same computation, with your own code and the standard interface, or use a library kernel.",
        );
      } catch (error) {
        note(input.taskId, `re-planning failed: ${trim((error as Error).message, 80)}`);
      }
    }
    for (const line of planned.notes.slice(0, 3)) if (line.trim()) note(input.taskId, trim(poolWords(line), 160));
    const wantsRender = !!planned.sky_render?.wanted && input.pool.gpu > 0 && !memory.renderKeys.size;
    const plansWork = planned.gpu.length + planned.reads.length + planned.research.length > 0;
    if ((planned.done && !wantsRender && !plansWork) || final) {
      memories.delete(input.taskId);
      return { done: true, answer: composeAnswer(planned.answer, summary) };
    }
    const jobs = await materialize(input, memory, planned);
    const simulating = jobs.some((job) => job.kind === "gpu");
    if (planned.sky_render?.wanted && simulating) note(input.taskId, "sky render waits for the simulation results");
    if (planned.sky_render?.wanted && !simulating) {
      const tiles = await skyJobs(input, memory, planned.sky_render);
      if (tiles.length) {
        memory.pendingAnswer = planned.answer || null;
        if (memory.pendingAnswer !== null) return { done: false, jobs: [...jobs, ...tiles] };
        jobs.push(...tiles);
      }
    }
    if (jobs.length) return { done: false, jobs };
    note(input.taskId, "nothing runnable on the current pool: answering from what is verified");
    try {
      const closing = await plan(input, summary, true, "None of the planned jobs can run on the current pool.");
      memories.delete(input.taskId);
      return { done: true, answer: composeAnswer(closing.answer, summary) };
    } catch (error) {
      memories.delete(input.taskId);
      return { done: true, answer: fallbackAnswer(summary, (error as Error).message) };
    }
  }

  return { step };
}
