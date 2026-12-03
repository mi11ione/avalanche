import type { Finding, GpuResult, JobBody, JobState, TaskView } from "../shared/protocol";
import { OUTLOOK_URL, THREE_DAY_URL, cloudLines, outlookRows, threeDayFirstDate, threeDayRows, weekdayOf } from "./orchestrator/sky";

export interface WorkAttempt {
  deviceId: string;
  state: string;
  startedAt: number;
  finishedAt?: number;
  note?: string;
}

export interface WorkJob {
  id: string;
  key: string;
  title: string;
  body: JobBody;
  state: JobState;
  attempts: WorkAttempt[];
  result?: unknown;
  verification?: { method: string; ok: boolean; detail: string };
}

export interface WorkTask {
  id: string;
  state: TaskView["state"];
  jobs: WorkJob[];
}

export interface WorkRead {
  jobId: string;
  state: "queued" | "running" | "accepted" | "failed";
  device: string | null;
  host: string;
  source: string;
  quote: string | null;
  value: string | null;
  checked: boolean;
}

export interface WorkPair {
  jobId: string;
  a: string;
  b: string;
  agree: boolean;
  single?: true;
}

export interface WorkSim {
  label: string;
  nights: number;
  nightsPlanned: number;
  shardsDone: number;
  shardsTotal: number;
  bins: number[];
  binMin: number;
  binMax: number;
  threshold: number | null;
  pairs: WorkPair[];
}

export interface TaskWork {
  taskId: string;
  state: TaskView["state"];
  reads: WorkRead[];
  sim: WorkSim | null;
  picture: { done: number; total: number; width: number; height: number } | null;
  proof: { quotesChecked: number; pages: number; gpuJobs: number; gpuCheckedOnTwo: number; nights: number; pixels: number };
}

export type DeviceNames = (deviceId: string) => string | undefined;

const QUOTE_MAX = 90;
const VALUE_MAX = 60;
const AURORA_WORDS = 44;
const AURORA_BATCH = 64;
const AURORA_BINS_AT = 12;
const AURORA_BINS = 32;
const AURORA_KP_MAX = 9;
const AURORA_THRESHOLD_SLOT = 12;
const PAIRS_SHOWN = 6;
const CACHE_MS = 150;
const CACHE_MAX = 64;
const SHARD_KEY = /^(g(\d+)([a-z]))-(\d+)$/;
const IMAGE_KEY = /^img:(.+):(\d+)x(\d+):(\d+),(\d+),(\d+),(\d+)$/;
const SHARD_SUFFIX = / · shard \d+\/\d+$/;
const WEEKDAY_SHORT = (date: string) => weekdayOf(date).slice(0, 3);

const cache = new Map<string, { at: number; value: TaskWork }>();

export function taskWork(task: WorkTask, names: DeviceNames, now = Date.now()): TaskWork {
  const hit = cache.get(task.id);
  if (hit && now - hit.at < CACHE_MS) return hit.value;
  const value = computeWork(task, names);
  cache.delete(task.id);
  cache.set(task.id, { at: now, value });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  return value;
}

function displayName(deviceId: string, names: DeviceNames): string {
  if (deviceId === "verda") return "Verda";
  return names(deviceId) || deviceId;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function cutAtWord(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  const head = flat.slice(0, max - 1);
  const space = head.lastIndexOf(" ");
  return `${(space > max / 2 ? head.slice(0, space) : head).replace(/[\s,;:.-]+$/, "")}…`;
}

function isFinding(value: unknown): value is Finding {
  return !!value && typeof value === "object" && "fields" in value && Array.isArray((value as Finding).evidence);
}

function acceptedDevices(job: WorkJob): WorkAttempt[] {
  return job.attempts.filter((a) => a.state === "accepted");
}

function readState(state: JobState): WorkRead["state"] {
  if (state === "accepted" || state === "failed" || state === "queued") return state;
  return "running";
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}

function sourceOf(job: WorkJob, url: string): string {
  if (url === THREE_DAY_URL) return "NOAA 3-day forecast";
  if (url === OUTLOOK_URL) return "NOAA 27-day outlook";
  if (hostOf(url) === "api.open-meteo.com") return "Open-Meteo hourly cloud forecast";
  return cutAtWord(job.title.replace(/ · [^·]+$/, ""), 48);
}

function valueOf(job: WorkJob, url: string, finding: Finding): string | null {
  const quotes = finding.evidence.map((e) => e.quote);
  if (url === THREE_DAY_URL) {
    const rows = threeDayRows(quotes);
    if (rows.size)
      return [...rows.entries()].map(([start, values]) => `${two(start)}-${two((start + 3) % 24)}UT Kp ${values.map((v) => v.toFixed(2)).join(" ")}`).join(" · ");
    const first = threeDayFirstDate(quotes);
    return first ? `table starts ${WEEKDAY_SHORT(first)} ${first}` : null;
  }
  if (url === OUTLOOK_URL) {
    const rows = outlookRows(quotes);
    return rows.size ? [...rows.entries()].map(([date, kp]) => `max Kp ${kp} · ${WEEKDAY_SHORT(date)} ${date.slice(5)}`).join(" · ") : null;
  }
  if (hostOf(url) === "api.open-meteo.com") {
    const lines = cloudLines(quotes);
    return lines.length ? lines.map((line) => `${WEEKDAY_SHORT(line.date)} ${two(line.hour)}:00 cloud ${line.cover}%`).join(" · ") : null;
  }
  if (job.key.startsWith("sky-")) return null;
  const field = Object.values(finding.fields).find((v) => v !== null && String(v).trim() !== "");
  return field === undefined || field === null ? null : cutAtWord(String(field), VALUE_MAX);
}

function readsOf(task: WorkTask, names: DeviceNames): WorkRead[] {
  const reads: WorkRead[] = [];
  for (const job of task.jobs) {
    if (job.body.kind !== "read") continue;
    const url = job.body.payload.url;
    const accepted = acceptedDevices(job)[0];
    const working = job.attempts.find((a) => a.state === "running" || a.state === "submitted");
    const holder = accepted ?? working;
    const finding = job.state === "accepted" && isFinding(job.result) ? job.result : null;
    const firstQuote = finding?.evidence[0]?.quote;
    reads.push({
      jobId: job.id,
      state: readState(job.state),
      device: holder ? displayName(holder.deviceId, names) : null,
      host: hostOf(url),
      source: sourceOf(job, url),
      quote: firstQuote ? cutAtWord(firstQuote, QUOTE_MAX) : null,
      value: finding ? valueOf(job, url, finding) : null,
      checked: job.state === "accepted" && job.verification?.method === "evidence" && job.verification.ok === true,
    });
  }
  return reads;
}

function isAurora(job: WorkJob): boolean {
  if (job.body.kind !== "gpu") return false;
  const payload = job.body.payload;
  return payload.reduce === "sum" && payload.words === AURORA_WORDS && (typeof payload.wgsl !== "string" || payload.wgsl.includes("AURORA_BINS"));
}

function f32FromBits(bits: number): number {
  return new Float32Array(new Uint32Array([bits >>> 0]).buffer)[0]!;
}

function sumOf(job: WorkJob): number[] | null {
  const sum = (job.result as GpuResult | undefined)?.sum;
  return Array.isArray(sum) ? sum.map((v) => Number(v) || 0) : null;
}

function finishedAt(job: WorkJob): number {
  return Math.max(0, ...job.attempts.map((a) => a.finishedAt ?? a.startedAt));
}

function pairsOf(jobs: WorkJob[], names: DeviceNames): WorkPair[] {
  const events: { at: number; pair: WorkPair }[] = [];
  for (const job of jobs) {
    const winners = acceptedDevices(job);
    for (const loser of job.attempts) {
      if (loser.state !== "rejected" || !loser.note?.startsWith("disagreed")) continue;
      events.push({ at: loser.finishedAt ?? loser.startedAt, pair: { jobId: job.id, a: displayName(loser.deviceId, names), b: winners[0] ? displayName(winners[0].deviceId, names) : "", agree: false } });
    }
    if (job.state !== "accepted" || !winners.length) continue;
    const at = finishedAt(job);
    if (winners.length >= 2) events.push({ at, pair: { jobId: job.id, a: displayName(winners[0]!.deviceId, names), b: displayName(winners[1]!.deviceId, names), agree: true } });
    else events.push({ at, pair: { jobId: job.id, a: displayName(winners[0]!.deviceId, names), b: "", agree: false, single: true } });
  }
  return events.sort((x, y) => x.at - y.at).slice(-PAIRS_SHOWN).map((e) => e.pair);
}

function simOf(task: WorkTask, names: DeviceNames): WorkSim | null {
  const groups = new Map<string, { round: number; letter: string; jobs: WorkJob[]; aurora: boolean }>();
  for (const job of task.jobs) {
    if (job.body.kind !== "gpu" || job.body.payload.reduce !== "sum") continue;
    const match = SHARD_KEY.exec(job.key);
    if (!match) continue;
    const id = match[1]!;
    const group = groups.get(id) ?? { round: Number(match[2]), letter: match[3]!, jobs: [], aurora: true };
    group.jobs.push(job);
    group.aurora = group.aurora && isAurora(job);
    groups.set(id, group);
  }
  if (!groups.size) return null;
  const all = [...groups.values()];
  const ranked = [...all].sort((x, y) => Number(y.aurora) - Number(x.aurora) || y.round - x.round || x.letter.localeCompare(y.letter));
  const primary = ranked[0]!;
  const shardJobs = all.flatMap((g) => g.jobs);
  const done = primary.jobs.filter((job) => job.state === "accepted");
  const title = primary.jobs[0]!.title.replace(SHARD_SUFFIX, "");
  const pairs = pairsOf(shardJobs, names);
  if (!primary.aurora)
    return { label: title, nights: 0, nightsPlanned: 0, shardsDone: done.length, shardsTotal: primary.jobs.length, bins: [], binMin: 0, binMax: 0, threshold: null, pairs };
  const bins: number[] = [];
  let nights = 0;
  for (const job of done) {
    const sum = sumOf(job);
    if (!sum || sum.length < AURORA_WORDS) continue;
    if (!bins.length) bins.push(...new Array(AURORA_BINS).fill(0));
    nights += sum[0]!;
    for (let b = 0; b < AURORA_BINS; b++) bins[b]! += sum[AURORA_BINS_AT + b]!;
  }
  const planned = primary.jobs.reduce((total, job) => total + (job.body.kind === "gpu" ? job.body.payload.n * AURORA_BATCH : 0), 0);
  const first = primary.jobs[0]!.body;
  const thresholdBits = first.kind === "gpu" ? first.payload.params?.[AURORA_THRESHOLD_SLOT] : undefined;
  const threshold = typeof thresholdBits === "number" ? Math.round(f32FromBits(thresholdBits) * 100) / 100 : null;
  return {
    label: `peak Kp, ${title}`,
    nights,
    nightsPlanned: planned,
    shardsDone: done.length,
    shardsTotal: primary.jobs.length,
    bins,
    binMin: 0,
    binMax: AURORA_KP_MAX,
    threshold: threshold !== null && Number.isFinite(threshold) && threshold > 0 ? threshold : null,
    pairs,
  };
}

function pictureOf(task: WorkTask): TaskWork["picture"] {
  let name: string | null = null;
  let width = 0;
  let height = 0;
  for (let i = task.jobs.length - 1; i >= 0 && name === null; i--) {
    const match = IMAGE_KEY.exec(task.jobs[i]!.key);
    if (match && task.jobs[i]!.body.kind === "gpu") {
      name = match[1]!;
      width = Number(match[2]);
      height = Number(match[3]);
    }
  }
  if (name === null) return null;
  const prefix = `img:${name}:${width}x${height}:`;
  const tiles = task.jobs.filter((job) => job.body.kind === "gpu" && job.key.startsWith(prefix));
  return { done: tiles.filter((job) => job.state === "accepted").length, total: tiles.length, width, height };
}

function proofOf(task: WorkTask): TaskWork["proof"] {
  let quotesChecked = 0;
  const pages = new Set<string>();
  let gpuJobs = 0;
  let gpuCheckedOnTwo = 0;
  let nights = 0;
  let pixels = 0;
  for (const job of task.jobs) {
    if (job.state !== "accepted") continue;
    if (job.body.kind !== "gpu") {
      if (!isFinding(job.result)) continue;
      quotesChecked += job.result.evidence.length;
      for (const e of job.result.evidence.slice(0, 3)) pages.add(e.url);
      continue;
    }
    gpuJobs++;
    if (acceptedDevices(job).length >= 2) gpuCheckedOnTwo++;
    if (isAurora(job) && SHARD_KEY.test(job.key)) nights += job.body.payload.n * AURORA_BATCH;
    const image = IMAGE_KEY.exec(job.key);
    if (image) pixels += Number(image[6]) * Number(image[7]);
  }
  return { quotesChecked, pages: pages.size, gpuJobs, gpuCheckedOnTwo, nights, pixels };
}

function computeWork(task: WorkTask, names: DeviceNames): TaskWork {
  return {
    taskId: task.id,
    state: task.state,
    reads: readsOf(task, names),
    sim: simOf(task, names),
    picture: pictureOf(task),
    proof: proofOf(task),
  };
}
