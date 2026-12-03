import type { Dots, Point } from "./dots";
import { dotCssPx, palette, threshold } from "./stipple";
import type { WorkProof, WorkRead, WorkSim, WorkView } from "./work";

type Mode = "off" | "reading" | "sim";

interface OwnShard {
  jobId: string;
  title: string;
  nights: number;
  at: number;
  ended: boolean;
  accepted: boolean;
  matched: boolean;
  settledAt: number;
  landed: boolean;
}

interface Commit {
  at: number;
  bins: number[];
  nights: number;
  planned: number;
}

interface Page {
  source: string;
  label: HTMLElement;
  bornAt: number;
  litAt: number;
  litRow: number;
}

interface Row {
  jobId: string;
  element: HTMLElement;
  check: HTMLElement;
  slot: number;
}

export interface ActsEnv {
  star(): Point;
  myName(): string;
  horizonFromBottom: number;
}

const binCount = 32;
const columnRows = 22;
const rowHeight = 38;
const rowsShown = 3;
const quoteGapMs = 430;
const quoteRushMs = 170;
const simDwellMs = 2600;
const readingPatienceMs = 1700;
const paintGraceMs = 1500;
const ownHeldLimit = 54;
const ownStaleMs = 20000;
const pageCols = 15;
const pageLines = 9;
const pagePitchPx = 112;
const pagesShown = 3;
const scanMs = 1100;
const dropMs = 400;
const activeStates = new Set(["planning", "running", "synthesizing"]);
const counted = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

function element<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function shortName(name: string): string {
  return name.split(" · ")[0]!.trim();
}

function shortHost(host: string): string {
  const labels = host.split(".");
  return labels.length > 2 && /^(api|www|services|data)$/.test(labels[0]!) ? labels.slice(1).join(".") : host;
}

function grain(a: number, b: number): number {
  let h = Math.imul(a + 1, 374761393) ^ Math.imul(b + 7, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function ownerWord(name: string): string {
  if (/^Mac/.test(name)) return "your Mac";
  if (/^iPad/.test(name)) return "your iPad";
  if (/^(Windows|Linux|Chrome OS|Browser)/.test(name)) return "this computer";
  return "your phone";
}

export function proofLine(proof: WorkProof | null): string {
  if (!proof) return "";
  const parts: string[] = [];
  if (proof.quotesChecked) parts.push(`${counted.format(proof.quotesChecked)} ${proof.quotesChecked === 1 ? "quote" : "quotes"} checked`);
  if (proof.nights) parts.push(`${counted.format(proof.nights)} simulated nights`);
  if (proof.gpuJobs) {
    parts.push(
      proof.gpuCheckedOnTwo === proof.gpuJobs
        ? "every GPU job on two devices"
        : `${counted.format(proof.gpuCheckedOnTwo)} of ${counted.format(proof.gpuJobs)} GPU jobs on two devices`,
    );
  }
  return parts.join(" · ");
}

export class Acts {
  private readonly root = element("acts");
  private readonly quotes = element("quotes");
  private readonly readsLine = element("act-reads");
  private readonly nightsLine = element("act-nights");
  private readonly legendLine = element("act-legend");
  private readonly ownLine = element("act-own");
  private readonly mark = element("act-mark");
  private readonly proof = element("proof");
  private readonly main = document.querySelector("main");
  private readonly pageLabels = element("pages");
  private pages: Page[] = [];
  private pagePresence = 0;

  private taskId: string | null = null;
  private work: WorkView | null = null;
  private mode: Mode = "off";
  private painting = false;
  private finale = false;
  private yielded = false;
  private streaming: string | null = null;
  private lastCommitAt = 0;
  private paintingSince = 0;
  private simSeenAt = 0;
  private simSince = 0;

  private rows: Row[] = [];
  private seen = new Set<string>();
  private queue: WorkRead[] = [];
  private lastQuoteAt = 0;
  private waitingRow: HTMLElement | null = null;

  private presence = 0;
  private lastTickAt = 0;
  private lastBins: number[] = [];
  private lastNights = 0;
  private commits: Commit[] = [];
  private heights = new Float32Array(binCount);
  private targets = new Float32Array(binCount);
  private binsShown: number[] = [];
  private nightsTarget = 0;
  private nightsShown = 0;
  private nightsPlanned = 0;
  private own = new Map<string, OwnShard>();
  private rendered = { reads: "", nights: "", legend: "", own: "", mark: "", proof: "" };

  constructor(
    private readonly dots: Dots,
    private readonly env: ActsEnv,
  ) {
    if (this.usable) dots.addLayer({
        active: () => this.presence > 0.01 || this.pagePresence > 0.01,
        draw: (context, now) => {
          if (this.presence > 0.01) this.draw(context);
          if (this.pagePresence > 0.01) this.drawPages(context, now);
        },
      });
  }

  private get usable(): boolean {
    return Boolean(this.root && this.quotes && this.readsLine && this.nightsLine && this.legendLine && this.ownLine && this.main && this.dots.ready);
  }

  get simShowing(): boolean {
    return this.mode === "sim";
  }

  get showing(): boolean {
    return this.mode !== "off";
  }

  topEdge(): number | null {
    if (!this.root || this.mode === "off") return null;
    const box = this.root.getBoundingClientRect();
    return this.mode === "reading" ? box.bottom - rowHeight * rowsShown : box.top;
  }

  setTask(taskId: string | null): void {
    if (taskId === this.taskId) return;
    this.taskId = taskId;
    this.work = null;
    this.yielded = false;
    this.simSeenAt = 0;
    this.seen.clear();
    this.queue = [];
    for (const page of this.pages) page.label.remove();
    this.pages = [];
    this.lastBins = [];
    this.lastNights = 0;
    this.commits = [];
    this.targets.fill(0);
    this.binsShown = [];
    this.nightsTarget = 0;
    this.nightsShown = 0;
    this.nightsPlanned = 0;
    const now = performance.now();
    for (const [jobId, shard] of this.own) if (now - shard.at > ownStaleMs) this.own.delete(jobId);
    this.setProof("");
  }

  setPainting(on: boolean): void {
    if (on && !this.painting) this.paintingSince = performance.now();
    this.painting = on;
  }

  setFinale(on: boolean): void {
    this.finale = on;
  }

  absorb(work: WorkView): void {
    if (!this.usable) return;
    if (work.taskId && work.taskId !== this.taskId) return;
    this.work = work;
    for (const read of work.reads) {
      if (read.source && this.pageLabels && this.pages.length < pagesShown && !this.pages.some((page) => page.source === read.source)) {
        const label = document.createElement("div");
        label.className = "page-host";
        label.textContent = shortHost(read.host);
        this.pageLabels.append(label);
        this.pages.push({ source: read.source, label, bornAt: performance.now(), litAt: 0, litRow: 0 });
      }
      if (!read.quote || this.seen.has(read.jobId)) {
        const row = this.rows.find((candidate) => candidate.jobId === read.jobId);
        if (row && read.checked) row.check.classList.add("on");
        continue;
      }
      this.seen.add(read.jobId);
      this.queue.push(read);
    }
    const sim = work.sim;
    if (sim && sim.shardsTotal > 0 && sim.nightsPlanned > 0) {
      if (!this.simSeenAt) this.simSeenAt = performance.now();
      this.nightsPlanned = sim.nightsPlanned;
      if (sim.bins.length >= binCount) this.pour(sim);
    }
    if (!activeStates.has(work.state)) this.setProof(work.state === "done" ? proofLine(work.proof) : "");
  }

  ownStart(jobId: string, nights: number, title: string): void {
    this.streaming = jobId;
    this.own.set(jobId, { jobId, title: title.replace(/ · shard \d+\/\d+$/, ""), nights, at: performance.now(), ended: false, accepted: false, matched: false, settledAt: 0, landed: false });
  }

  private counts(shard: OwnShard | undefined): boolean {
    if (!shard) return false;
    const label = this.work?.sim?.label;
    return !label || !shard.title || label.endsWith(shard.title);
  }

  ownEnd(jobId: string, ok: boolean): void {
    if (this.streaming === jobId) this.streaming = null;
    const shard = this.own.get(jobId);
    if (!shard) return;
    shard.ended = true;
    if (!ok) {
      this.own.delete(jobId);
      this.dots.clear("own");
    }
  }

  ownSettled(jobId: string, accepted: boolean, matched: boolean): void {
    const shard = this.own.get(jobId);
    if (!shard) return;
    if (!accepted) {
      this.own.delete(jobId);
      this.dots.clear("own");
      return;
    }
    shard.accepted = true;
    shard.matched = matched;
    shard.settledAt = performance.now();
  }

  pagesBottom(): number | null {
    if (this.mode !== "reading" || !this.pages.length) return null;
    return this.pageOrigin(0).top + pageLines * 2 * dotCssPx + 22;
  }

  private pageOrigin(index: number): { left: number; top: number } {
    const root = document.documentElement;
    const header = document.querySelector("header")?.getBoundingClientRect();
    const main = this.main!.getBoundingClientRect();
    const start = root.clientHeight < 560 ? root.clientWidth / 2 : main.left;
    const pitch = Math.min(pagePitchPx, (root.clientWidth - start - 40) / pagesShown + 12);
    return { left: Math.round((start + index * pitch) / dotCssPx) * dotCssPx, top: Math.round(((header?.bottom ?? 34) + 30) / dotCssPx) * dotCssPx };
  }

  private drawPages(context: CanvasRenderingContext2D, now: number): void {
    const presence = this.pagePresence;
    const reads = this.work?.reads ?? [];
    this.pages.forEach((page, index) => {
      const origin = this.pageOrigin(index);
      const left = origin.left / dotCssPx;
      const top = origin.top / dotCssPx;
      const lit = now - page.litAt < 520 ? page.litRow : -1;
      for (let line = 0; line < pageLines; line++) {
        const cy = top + line * 2;
        const length = line === 0 ? 8 : 6 + Math.floor(grain(index, line) * (pageCols - 6));
        context.fillStyle = line === 0 || line === lit ? palette.snow : palette.ice;
        for (let x = 0; x < length; x++) {
          if (line !== lit && threshold(left + x, cy) >= (line === 0 ? 1 : 0.8) * presence) continue;
          context.fillRect(left + x, cy, 1, 1);
        }
      }
      if (reads.some((read) => read.source === page.source && (read.state === "running" || read.state === "queued"))) {
        const sweep = top + Math.floor((((now - page.bornAt) % scanMs) / scanMs) * pageLines * 2);
        context.fillStyle = palette.snow;
        context.fillRect(left - 1, sweep, pageCols + 2, 1);
      }
      page.label.style.transform = `translate(${origin.left}px, ${origin.top + pageLines * 2 * dotCssPx + 4}px)`;
    });
  }

  hoverPoint(): Point | null {
    if (this.mode !== "sim" || this.presence < 0.5 || this.dots.count("own") >= ownHeldLimit) return null;
    if (!this.streaming || !this.counts(this.own.get(this.streaming))) return null;
    const box = this.box();
    if (!box) return null;
    const bin = this.sample(this.binsShown.length ? this.binsShown : null);
    return {
      x: (box.left + bin * box.pitch + Math.random() * (box.pitch - 1)) * dotCssPx,
      y: (box.base - columnRows - 4 - Math.floor(Math.random() * 5)) * dotCssPx,
    };
  }

  tick(now: number): void {
    if (!this.usable) return;
    const elapsed = this.lastTickAt ? Math.min(0.1, (now - this.lastTickAt) / 1000) : 0;
    this.lastTickAt = now;
    this.chooseMode(now);
    this.stepQuotes(now);
    this.stepSim(now, elapsed);
  }

  private chooseMode(now: number): void {
    const work = this.work;
    const greeting = document.body.classList.contains("greeting");
    let next: Mode = "off";
    if (work && activeStates.has(work.state) && !this.finale && !greeting) {
      const simReady = this.simSeenAt > 0;
      const quotesSettled = !this.queue.length && now - this.lastQuoteAt > 600;
      let ownWork = false;
      for (const shard of this.own.values()) if (!shard.landed && now - shard.at < ownStaleMs && this.counts(shard)) ownWork = true;
      if (this.mode === "sim" || ownWork || (simReady && (quotesSettled || now - this.simSeenAt > readingPatienceMs))) next = "sim";
      else if (work.reads.length) next = "reading";
      if (this.painting && !this.yielded) {
        const sim = work.sim;
        const wide = document.documentElement.clientWidth >= document.documentElement.clientHeight;
        const simOpen =
          simReady &&
          (this.mode !== "sim" || now - this.simSince < simDwellMs || this.commits.length > 0 || now - this.lastCommitAt < 1500 || this.dots.count("own") > 0 || (sim !== null && sim.shardsDone < sim.shardsTotal));
        const waiting = !simReady && now - this.paintingSince < paintGraceMs;
        if (wide || (!simOpen && !waiting)) this.yielded = true;
      }
      if (this.yielded) next = "off";
    }
    if (next === this.mode) return;
    if (next === "sim") this.simSince = now;
    this.mode = next;
    this.root!.classList.toggle("reading", next === "reading");
    this.root!.classList.toggle("sim", next === "sim");
    document.body.classList.toggle("acts-on", next !== "off");
    document.body.classList.toggle("acts-sim", next === "sim");
    document.body.classList.toggle("acts-reading", next === "reading");
    if (next !== "sim") {
      this.dots.stop("own");
      this.dots.clear("own");
    }
  }

  private stepQuotes(now: number): void {
    if (this.mode !== "reading") {
      if (this.mode === "sim" && this.queue.length) this.queue = [];
      return;
    }
    const work = this.work!;
    if (!this.rows.length && !this.queue.length && !this.waitingRow) {
      const hosts = [...new Set(work.reads.filter((read) => read.state === "running" || read.state === "queued").map((read) => read.host).filter(Boolean))];
      if (hosts.length) {
        this.waitingRow = this.makeRow("reading live pages through Keenable", hosts.join(" · "), "", false).element;
        this.lastQuoteAt = now;
      }
    }
    if (!this.queue.length) return;
    const gap = this.simSeenAt ? quoteRushMs : quoteGapMs;
    if (now - this.lastQuoteAt < gap) return;
    this.lastQuoteAt = now;
    const read = this.queue.shift()!;
    const index = this.pages.findIndex((page) => page.source === read.source);
    const land = () => {
      if (this.mode !== "reading") return;
      const row = this.makeRow(read.source || read.host, read.quote ?? "", read.device ? shortName(read.device) : "", true);
      row.jobId = read.jobId;
      if (read.checked || this.work?.reads.some((latest) => latest.jobId === read.jobId && latest.checked)) setTimeout(() => row.check.classList.add("on"), 320);
    };
    if (index < 0 || this.pagePresence < 0.5) {
      land();
      return;
    }
    const page = this.pages[index]!;
    page.litAt = now;
    page.litRow = 1 + Math.floor(Math.random() * (pageLines - 1));
    const origin = this.pageOrigin(index);
    const stack = this.quotes!.getBoundingClientRect();
    for (let k = 0; k < 7; k++) {
      this.dots.send("quote", { x: origin.left + k * dotCssPx, y: origin.top + page.litRow * 2 * dotCssPx }, { x: stack.left + k * 2 * dotCssPx, y: stack.bottom - 12 }, "snow", dropMs, { delay: 120 + k * 12, tail: false });
    }
    setTimeout(land, 120 + dropMs - 40);
  }

  private makeRow(source: string, quote: string, device: string, mono: boolean): Row {
    const container = this.quotes!;
    const item = document.createElement("div");
    item.className = "q";
    const head = document.createElement("div");
    head.className = "q-head";
    const from = document.createElement("span");
    from.className = "q-source";
    from.textContent = source;
    const who = document.createElement("span");
    who.className = "q-device";
    who.textContent = device;
    head.append(from, who);
    const line = document.createElement("div");
    line.className = "q-line";
    const words = document.createElement("span");
    words.className = mono ? "q-text" : "q-text hosts";
    words.textContent = quote;
    const check = document.createElement("span");
    check.className = "q-check";
    check.textContent = mono ? "✓︎" : "";
    line.append(words, check);
    item.append(head, line);
    container.append(item);
    const row: Row = { jobId: "", element: item, check, slot: -1 };
    this.rows.push(row);
    void item.offsetHeight;
    for (const each of this.rows) {
      each.slot += 1;
      each.element.style.transform = `translateY(${-each.slot * rowHeight}px)`;
      each.element.style.opacity = each.slot >= rowsShown ? "0" : String([1, 0.82, 0.6][each.slot]);
    }
    const gone = this.rows.filter((each) => each.slot >= rowsShown);
    this.rows = this.rows.filter((each) => each.slot < rowsShown);
    for (const each of gone) setTimeout(() => each.element.remove(), 400);
    return row;
  }

  private clearRows(): void {
    for (const row of this.rows) row.element.remove();
    this.rows = [];
    this.waitingRow = null;
  }

  private pour(sim: WorkSim): void {
    const bins = sim.bins.slice(0, binCount);
    const previous = this.lastBins;
    const diff = bins.map((value, index) => Math.max(0, value - (previous[index] ?? 0)));
    const grown = diff.reduce((sum, value) => sum + value, 0);
    if (grown <= 0) return;
    const now = performance.now();
    const visible = this.mode === "sim" && this.presence > 0.3;
    let landMs = visible ? 0 : 1;
    const box = this.box();
    if (visible && box) {
      const ready = [...this.own.values()].filter((shard) => shard.ended && !shard.landed && this.counts(shard) && (shard.accepted || this.pairOf(shard.jobId, sim) !== null));
      let ownLanded = 0;
      if (ready.length && this.dots.count("own") > 0) {
        ownLanded = this.dots.release(
          "own",
          () => this.columnPoint(box, this.sample(diff)),
          () => 360 + Math.random() * 240,
        );
        for (const shard of ready) shard.landed = true;
        landMs = 560 + ownLanded * 14;
      }
      const perShard = sim.shardsTotal > 0 ? sim.nightsPlanned / sim.shardsTotal : 0;
      const shards = perShard > 0 ? Math.max(1, Math.round((sim.nights - this.lastNights) / perShard)) : 1;
      const others = Math.max(0, shards - (ownLanded ? ready.length : 0));
      const rain = Math.min(22, others * 8);
      for (let i = 0; i < rain; i++) {
        const to = this.columnPoint(box, this.sample(diff));
        this.dots.send("pool", { x: to.x + (Math.random() - 0.5) * 70, y: -6 }, to, "ice", 620 + Math.random() * 320, { delay: Math.random() * 220, tail: false });
      }
      if (rain) landMs = Math.max(landMs, 780);
    }
    this.commits.push({ at: now + landMs, bins, nights: sim.nights, planned: sim.nightsPlanned });
    this.lastBins = bins;
    this.lastNights = sim.nights;
  }

  private pairOf(jobId: string, sim: WorkSim | null | undefined): { partner: string; single: boolean } | null {
    const pair = sim?.pairs.find((candidate) => candidate.jobId === jobId && (candidate.agree || candidate.single));
    if (!pair) return null;
    if (pair.single) return { partner: "", single: true };
    const mine = this.env.myName();
    if (pair.a === mine) return { partner: shortName(pair.b), single: false };
    if (pair.b === mine) return { partner: shortName(pair.a), single: false };
    return { partner: "", single: false };
  }

  private sample(weights: number[] | null): number {
    if (!weights) return 6 + Math.floor(Math.random() * 20);
    const total = weights.reduce((sum, value) => sum + value, 0);
    if (total <= 0) return 6 + Math.floor(Math.random() * 20);
    let pick = Math.random() * total;
    for (let i = 0; i < weights.length; i++) {
      pick -= weights[i]!;
      if (pick <= 0) return Math.min(binCount - 1, i);
    }
    return binCount - 1;
  }

  private box(): { left: number; base: number; pitch: number } | null {
    const main = this.main!.getBoundingClientRect();
    if (main.width < 120) return null;
    const height = document.documentElement.clientHeight;
    const pitch = Math.max(3, Math.min(5, Math.floor(Math.min(main.width, 360) / dotCssPx / binCount)));
    return {
      left: Math.round(main.left / dotCssPx),
      base: Math.floor((height * (1 - this.env.horizonFromBottom)) / dotCssPx) - 4,
      pitch,
    };
  }

  private columnPoint(box: { left: number; base: number; pitch: number }, bin: number): Point {
    return {
      x: (box.left + bin * box.pitch + Math.floor(Math.random() * (box.pitch - 1))) * dotCssPx,
      y: (box.base - Math.max(1, this.heights[bin]! * columnRows)) * dotCssPx,
    };
  }

  private stepSim(now: number, elapsed: number): void {
    const pagesWant = this.mode === "reading" ? 1 : 0;
    this.pagePresence += (pagesWant - this.pagePresence) * (1 - Math.exp(-elapsed / 0.2));
    if (Math.abs(pagesWant - this.pagePresence) < 0.01) this.pagePresence = pagesWant;
    const want = this.mode === "sim" ? 1 : 0;
    this.presence += (want - this.presence) * (1 - Math.exp(-elapsed / 0.22));
    if (Math.abs(want - this.presence) < 0.01) this.presence = want;
    while (this.commits.length && now >= this.commits[0]!.at) {
      const commit = this.commits.shift()!;
      const peak = Math.max(1, ...commit.bins) * (commit.nights > 0 && commit.planned > commit.nights ? commit.planned / commit.nights : 1);
      for (let i = 0; i < binCount; i++) this.targets[i] = Math.min(1, (commit.bins[i] ?? 0) / peak);
      this.binsShown = commit.bins;
      this.lastCommitAt = now;
      this.nightsTarget = commit.nights;
    }
    const ease = 1 - Math.exp(-elapsed / 0.11);
    for (let i = 0; i < binCount; i++) {
      const gap = this.targets[i]! - this.heights[i]!;
      this.heights[i] = Math.abs(gap) < 0.002 ? this.targets[i]! : this.heights[i]! + gap * ease;
    }
    if (this.nightsShown !== this.nightsTarget) {
      const gap = this.nightsTarget - this.nightsShown;
      this.nightsShown = Math.abs(gap) < 1000 ? this.nightsTarget : this.nightsShown + gap * (1 - Math.exp(-elapsed / 0.2));
    }
    for (const shard of this.own.values()) {
      if (!shard.accepted || shard.landed || !shard.settledAt) continue;
      const held = this.dots.count("own");
      if (held > 0 && now - shard.settledAt <= 1600) continue;
      const box = this.box();
      if (held > 0 && box) {
        this.dots.release(
          "own",
          () => this.columnPoint(box, this.sample(this.binsShown.length ? this.binsShown : null)),
          () => 360 + Math.random() * 240,
        );
      }
      shard.landed = true;
    }
    if (this.mode !== "sim") {
      if (this.mode === "off" && this.rows.length && this.presence === 0) this.clearRows();
      this.setText(this.mark, "mark", "");
      return;
    }
    if (this.rows.length) this.clearRows();
    const work = this.work;
    const sim = work?.sim;
    const proof = work?.proof;
    this.setText(
      this.readsLine,
      "reads",
      proof && proof.quotesChecked
        ? `${counted.format(proof.quotesChecked)} ${proof.quotesChecked === 1 ? "quote" : "quotes"} checked${proof.pages ? ` on ${counted.format(proof.pages)} ${proof.pages === 1 ? "page" : "pages"}` : ""}`
        : "",
    );
    const shown = Math.round(this.nightsShown / 1000) * 1000;
    this.setText(this.nightsLine, "nights", this.nightsPlanned ? `${counted.format(shown)} of ${counted.format(this.nightsPlanned)} nights simulated` : "");
    if (sim) {
      const single = sim.pairs.some((pair) => pair.single);
      const shards = `${counted.format(sim.shardsDone)} of ${counted.format(sim.shardsTotal)} shards ${single ? "accepted" : "matched"}`;
      this.setText(this.legendLine, "legend", sim.label ? `${sim.label} · ${shards}` : shards);
    }
    let ownNights = 0;
    let partner = "";
    let matched = false;
    for (const shard of this.own.values()) {
      if (!shard.accepted || !this.counts(shard) || (!shard.landed && this.dots.count("own") > 0)) continue;
      ownNights += shard.nights;
      const pair = this.pairOf(shard.jobId, sim);
      if (pair && !pair.single) {
        matched = true;
        if (pair.partner) partner = pair.partner;
      } else if (!pair && shard.matched) {
        matched = true;
      }
    }
    this.setText(
      this.ownLine,
      "own",
      ownNights && (!sim || ownNights <= sim.nightsPlanned)
        ? `${ownerWord(this.env.myName())} simulated ${counted.format(ownNights)}${matched ? ` · matched ${partner || "another device"} ✓︎` : ""}`
        : "",
    );
    this.placeMark(sim ?? null);
  }

  private placeMark(sim: WorkSim | null): void {
    const mark = this.mark;
    if (!mark) return;
    const box = this.box();
    const at = sim && box ? this.markColumn(sim, box) : null;
    if (!sim || !box || at === null || sim.threshold === null) {
      this.setText(mark, "mark", "");
      return;
    }
    this.setText(mark, "mark", `${/Kp/.test(sim.label) ? "Kp " : ""}${sim.threshold}`);
    mark.style.transform = `translate(${at * dotCssPx - 6}px, ${(box.base - columnRows - 4) * dotCssPx}px) translate(-100%, 3px)`;
  }

  private markColumn(sim: WorkSim, box: { left: number; pitch: number }): number | null {
    if (sim.threshold === null || sim.binMax <= sim.binMin) return null;
    const fraction = (sim.threshold - sim.binMin) / (sim.binMax - sim.binMin);
    if (fraction <= 0 || fraction >= 1) return null;
    return box.left + Math.round(fraction * binCount) * box.pitch - 1;
  }

  private setText(target: HTMLElement | null, key: keyof Acts["rendered"], value: string): void {
    if (!target || this.rendered[key] === value) return;
    this.rendered[key] = value;
    target.textContent = value;
  }

  private setProof(value: string): void {
    if (this.rendered.proof === value) return;
    this.rendered.proof = value;
    if (this.proof) this.proof.textContent = value;
    const second = element("proof-main");
    if (second) second.textContent = value;
  }

  private draw(context: CanvasRenderingContext2D): void {
    const box = this.box();
    if (!box) return;
    const presence = this.presence;
    const sim = this.work?.sim ?? null;
    const markAt = sim ? this.markColumn(sim, box) : null;
    const firstMint = sim && sim.threshold !== null && sim.binMax > sim.binMin ? ((sim.threshold - sim.binMin) / (sim.binMax - sim.binMin)) * binCount : binCount;
    const width = binCount * box.pitch;
    context.fillStyle = palette.ice;
    for (let x = 0; x < width - 1; x += 2) {
      if (threshold(box.left + x, box.base + 1) < presence) context.fillRect(box.left + x, box.base + 1, 1, 1);
    }
    for (let bin = 0; bin < binCount; bin++) {
      const tall = this.heights[bin]! * columnRows;
      if (tall <= 0.01) continue;
      const mint = bin + 0.5 >= firstMint;
      const top = Math.ceil(tall);
      for (let y = 0; y < top; y++) {
        const edge = Math.min(1, tall - y);
        const density = (mint ? 0.92 : 0.82) * presence * (y >= top - 1 ? Math.max(0.35, edge) : 1);
        for (let x = 0; x < box.pitch - 1; x++) {
          const cx = box.left + bin * box.pitch + x;
          const cy = box.base - y;
          const grain = threshold(cx, cy);
          if (grain >= density) continue;
          context.fillStyle = mint ? (grain < 0.14 ? palette.pale : grain < 0.74 ? palette.mint : palette.teal) : grain < 0.1 ? palette.snow : palette.ice;
          context.fillRect(cx, cy, 1, 1);
        }
      }
    }
    if (markAt !== null) {
      context.fillStyle = palette.snow;
      for (let y = 0; y <= columnRows + 4; y += 2) {
        if (threshold(markAt, box.base - y) < presence + 0.2 && presence > 0.2) context.fillRect(markAt, box.base - y, 1, 1);
      }
    }
  }
}
