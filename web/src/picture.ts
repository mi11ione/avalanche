import type { GpuPayload, GpuResult, JobView, Snapshot, TaskView } from "../../shared/protocol";
import { dotCssPx, threshold } from "./stipple";

export interface TileGeometry {
  width: number;
  height: number;
  x0: number;
  y0: number;
  w: number;
  h: number;
}

interface Group {
  name: string;
  width: number;
  height: number;
}

interface Fill {
  jobId: string;
  tile: TileGeometry;
  pixels: Uint8ClampedArray<ArrayBuffer>;
  startedAt: number;
  ms: number;
}

const tileKey = /^img:([^:]+):(\d+)x(\d+):(\d+),(\d+),(\d+),(\d+)$/;
const activeStates = new Set<TaskView["state"]>(["planning", "running", "synthesizing"]);
const recentMs = 180000;
const slimRestMs = 2500;
const wakeGapMs = 900;
const legacyActiveMs = 4000;
const fetchLanes = 4;
const condenseMs = 620;
const headlineAfterFinaleMs = 1300;
const sharpLimit = 3;
const edgeTopFraction = 0.2;
const edgeBottomFraction = 0.06;

export function tileGeometry(payload: GpuPayload): TileGeometry | null {
  if (payload.reduce !== "concat" || payload.words !== 1) return null;
  const [width, height, x0, y0, w] = payload.params.slice(3, 8);
  if (!width || !height || !w || x0 === undefined || y0 === undefined) return null;
  const h = Math.floor(payload.n / w);
  if (h < 1 || w * h !== payload.n || x0 + w > width || y0 + h > height) return null;
  return { width, height, x0, y0, w, h };
}

function keyGeometry(key: string): (TileGeometry & { name: string }) | null {
  const match = key.match(tileKey);
  if (!match) return null;
  const [, name, width, height, x0, y0, w, h] = match;
  return { name: name!, width: +width!, height: +height!, x0: +x0!, y0: +y0!, w: +w!, h: +h! };
}

function bytesOf(b64: string): Uint8Array | null {
  let raw: string;
  try {
    raw = atob(b64);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream === "undefined") return null;
  try {
    const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

function opaque(raw: Uint8Array, count: number): Uint8ClampedArray<ArrayBuffer> | null {
  if (raw.length < count * 4) return null;
  const pixels = new Uint8ClampedArray(count * 4);
  pixels.set(raw.subarray(0, count * 4));
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  return pixels;
}

export async function resultPixels(result: { b64?: string; z64?: string }, count: number): Promise<Uint8ClampedArray<ArrayBuffer> | null> {
  if (result.b64) {
    const raw = bytesOf(result.b64);
    return raw ? opaque(raw, count) : null;
  }
  if (result.z64) {
    const packed = bytesOf(result.z64);
    const raw = packed ? await inflateRaw(packed) : null;
    return raw ? opaque(raw, count) : null;
  }
  return null;
}

async function imagePixels(url: string, tile: TileGeometry): Promise<Uint8ClampedArray<ArrayBuffer>> {
  const response = await fetch(new URL(url, location.origin + "/"));
  if (!response.ok) throw new Error(String(response.status));
  const blob = await response.blob();
  const scratch = document.createElement("canvas");
  scratch.width = tile.w;
  scratch.height = tile.h;
  const context = scratch.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("no 2d context");
  context.imageSmoothingEnabled = false;
  await drawBlob(context, blob, tile);
  const pixels = context.getImageData(0, 0, tile.w, tile.h).data;
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255;
  return pixels as Uint8ClampedArray<ArrayBuffer>;
}

async function bitmapOf(blob: Blob): Promise<ImageBitmap | null> {
  if (typeof createImageBitmap !== "function") return null;
  try {
    return await createImageBitmap(blob, { colorSpaceConversion: "none", premultiplyAlpha: "none" });
  } catch {
    return createImageBitmap(blob).catch(() => null);
  }
}

async function drawBlob(context: CanvasRenderingContext2D, blob: Blob, tile: TileGeometry): Promise<void> {
  const bitmap = await bitmapOf(blob);
  if (bitmap) {
    context.drawImage(bitmap, 0, 0, tile.w, tile.h);
    bitmap.close?.();
    return;
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    context.drawImage(image, 0, 0, tile.w, tile.h);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function jsonPixels(url: string, tile: TileGeometry): Promise<Uint8ClampedArray<ArrayBuffer>> {
  const response = await fetch(new URL(url, location.origin + "/"));
  if (!response.ok) throw new Error(String(response.status));
  const pixels = await resultPixels((await response.json()) as GpuResult, tile.w * tile.h);
  if (!pixels) throw new Error("unreadable tile");
  return pixels;
}

async function fetchSlim(): Promise<Snapshot | null> {
  let body: unknown;
  try {
    const response = await fetch(new URL("api/pool/slim", location.origin + "/"), { cache: "no-store" });
    if (!response.ok) return null;
    body = await response.json();
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || !("task" in body)) return null;
  const slim = body as { now?: unknown; task?: unknown };
  const now = typeof slim.now === "number" ? slim.now : Date.now();
  const task = slim.task as { id?: unknown; state?: unknown; createdAt?: unknown; finishedAt?: unknown; headline?: unknown; tiles?: unknown } | null;
  if (!task || typeof task !== "object" || typeof task.id !== "string" || typeof task.state !== "string") return { now, tasks: [] } as unknown as Snapshot;
  const jobs = (Array.isArray(task.tiles) ? task.tiles : []).flatMap((entry) => {
    const tile = entry as { id?: unknown; key?: unknown; state?: unknown; png?: unknown } | null;
    if (!tile || typeof tile.key !== "string") return [];
    return [
      {
        id: typeof tile.id === "string" ? tile.id : tile.key,
        key: tile.key,
        state: typeof tile.state === "string" ? tile.state : "queued",
        result: typeof tile.png === "string" && tile.png ? { png: tile.png } : undefined,
      },
    ];
  });
  const view = {
    id: task.id,
    state: task.state,
    createdAt: typeof task.createdAt === "number" ? task.createdAt : 0,
    finishedAt: typeof task.finishedAt === "number" ? task.finishedAt : undefined,
    answer: typeof task.headline === "string" ? task.headline : undefined,
    jobs,
  };
  return { now, tasks: [view] } as unknown as Snapshot;
}

function headlineOf(answer: string | undefined): string | null {
  if (!answer) return null;
  const first = answer
    .split("\n")
    .map((line) => line.replace(/^[#>*\-\s]+/, "").replace(/\*\*|__|`/g, "").trim())
    .find((line) => line.length > 0);
  return first ? first.slice(0, 160) : null;
}

function metered(): boolean {
  const connection = (navigator as Navigator & { connection?: { type?: string; saveData?: boolean } }).connection;
  return connection?.saveData === true || connection?.type === "cellular";
}

function portraitNow(): boolean {
  return document.documentElement.clientWidth < document.documentElement.clientHeight;
}

export interface PictureBounds {
  top: number;
  bottom: number;
}

export interface PictureHandlers {
  task(taskId: string | null, state: string, recent: boolean): void;
  shown(on: boolean): void;
  finale(on: boolean, cover: boolean): void;
  headline(text: string | null, delayMs: number): void;
  piece(): void;
  changed(): void;
}

export class Picture {
  private readonly frame = document.getElementById("frame") as HTMLElement;
  private readonly canvas = document.getElementById("picture") as HTMLCanvasElement;
  private readonly mine = document.getElementById("mine") as unknown as SVGSVGElement;
  private readonly context = this.canvas.getContext("2d");
  private taskId: string | null = null;
  private group: Group | null = null;
  private landed = new Set<string>();
  private requested = new Set<string>();
  private covered = 0;
  private complete = false;
  private finished = false;
  private finaleAt = 0;
  private headline: string | null = null;
  private seenActive: string | null = null;
  relaxed = false;
  private fetchedAt = -100000;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private polling = false;
  private visible = true;
  private queue: { jobId: string; url: string; png: boolean; tile: TileGeometry }[] = [];
  private cache = new Map<string, Uint8ClampedArray<ArrayBuffer>>();
  private lanes = 0;
  private fills: Fill[] = [];
  private own: { jobId: string; tile: TileGeometry; pixels: Uint8ClampedArray<ArrayBuffer> } | null = null;
  private showing = false;
  private pieceAnnounced = false;
  private fit: { top: number; bottom: number } | null = null;
  private pieces = new Map<string, { tile: TileGeometry; pixels: Uint8ClampedArray<ArrayBuffer> }>();
  private sharp: HTMLCanvasElement | null = null;
  private composedAs = "";

  constructor(
    private readonly handlers: PictureHandlers,
    private readonly bounds: () => PictureBounds,
  ) {
    addEventListener("resize", () => this.place());
  }

  get filling(): boolean {
    return this.showing && !this.finished;
  }

  start(): void {
    this.poll(400);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (visible) this.poll(0);
    else if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  wake(): void {
    this.poll(Math.max(0, wakeGapMs - (performance.now() - this.fetchedAt)));
  }

  async showPiece(jobId: string, tile: TileGeometry, result: GpuResult): Promise<void> {
    const pixels = await resultPixels(result, tile.w * tile.h);
    if (!pixels) return;
    if (!this.group || this.group.width !== tile.width || this.group.height !== tile.height) {
      this.useGroup({ name: this.group?.name ?? "", width: tile.width, height: tile.height });
    }
    this.own = { jobId, tile, pixels };
    this.pieces.set(jobId, { tile, pixels });
    if (!this.landed.has(jobId)) this.condense(jobId, tile, pixels);
    this.markMine(tile);
    this.reveal();
    if (!this.pieceAnnounced) {
      this.pieceAnnounced = true;
      this.handlers.piece();
    }
  }

  tick(now: number): void {
    if (!this.fills.length || !this.context) return;
    const still: Fill[] = [];
    for (const fill of this.fills) {
      const progress = Math.min(1, (now - fill.startedAt) / fill.ms);
      this.drawFill(fill, progress);
      if (progress < 1) still.push(fill);
    }
    this.fills = still;
    if (!still.length) this.maybeFinale();
  }

  private condense(jobId: string, tile: TileGeometry, pixels: Uint8ClampedArray<ArrayBuffer>): void {
    if (this.fills.some((fill) => fill.jobId === jobId)) return;
    this.fills.push({ jobId, tile, pixels, startedAt: performance.now(), ms: condenseMs });
  }

  private drawFill(fill: Fill, progress: number): void {
    this.putTile(fill.tile, fill.pixels, progress >= 1 ? 1 : 1 - Math.pow(1 - progress, 2.2));
  }

  private putTile(tile: TileGeometry, pixels: Uint8ClampedArray<ArrayBuffer>, shown: number): void {
    if (!this.context) return;
    const block = this.dotInImagePixels();
    const masked = portraitNow();
    const edgeTop = masked ? Math.max(1, tile.height * edgeTopFraction) : 0.001;
    const edgeBottom = masked ? Math.max(1, tile.height * edgeBottomFraction) : 0.001;
    const out = new Uint8ClampedArray(pixels.length);
    for (let y = 0; y < tile.h; y++) {
      const row = tile.y0 + y;
      const keep = Math.min(shown, (row + 0.5) / edgeTop, (tile.height - row - 0.5) / edgeBottom);
      if (keep <= 0) continue;
      const by = Math.floor(row / block);
      const start = y * tile.w * 4;
      if (keep >= 1) {
        out.set(pixels.subarray(start, start + tile.w * 4), start);
        continue;
      }
      for (let x = 0; x < tile.w; x++) {
        if (threshold(Math.floor((tile.x0 + x) / block), by) >= keep) continue;
        const i = start + x * 4;
        out[i] = pixels[i]!;
        out[i + 1] = pixels[i + 1]!;
        out[i + 2] = pixels[i + 2]!;
        out[i + 3] = 255;
      }
    }
    this.context.putImageData(new ImageData(out, tile.w, tile.h), tile.x0, tile.y0);
  }

  private dotInImagePixels(): number {
    const group = this.group;
    const width = this.frame.getBoundingClientRect().width;
    if (!group || width < 1) return 4;
    return Math.max(1, Math.round((dotCssPx * group.width) / width));
  }

  private reveal(): void {
    if (this.showing) return;
    this.showing = true;
    this.place();
    this.handlers.shown(true);
    this.handlers.changed();
  }

  private markMine(tile: TileGeometry): void {
    const style = this.mine.style;
    style.left = `calc(${(tile.x0 / tile.width) * 100}% - 5px)`;
    style.top = `calc(${(tile.y0 / tile.height) * 100}% - 5px)`;
    style.width = `calc(${(tile.w / tile.width) * 100}% + 10px)`;
    style.height = `calc(${(tile.h / tile.height) * 100}% + 10px)`;
    this.mine.classList.add("shown");
  }

  tileRect(tile: TileGeometry): { left: number; top: number; width: number; height: number } {
    const width = document.documentElement.clientWidth;
    const height = document.documentElement.clientHeight;
    let scale = width / tile.width;
    let left = 0;
    let top = Math.max(this.bounds().top + 20, height * 0.15);
    if (width >= height) {
      scale = Math.max(width / tile.width, height / tile.height);
      left = Math.floor((width - Math.ceil(tile.width * scale)) / 2);
      top = Math.floor((height - Math.ceil(tile.height * scale)) / 2);
    }
    return { left: left + tile.x0 * scale, top: top + tile.y0 * scale, width: tile.w * scale, height: tile.h * scale };
  }

  get finale(): boolean {
    return this.finished && this.showing;
  }

  get revealed(): boolean {
    return this.showing;
  }

  fitRect(): { top: number; bottom: number } | null {
    return this.finished && this.showing ? this.fit : null;
  }

  private place(): void {
    const group = this.group;
    if (!group) return;
    const width = document.documentElement.clientWidth;
    const height = document.documentElement.clientHeight;
    const portrait = width < height;
    document.body.classList.toggle("cover", !portrait);
    if (portrait) {
      const bandHeight = (width * group.height) / group.width;
      const { top } = this.bounds();
      const bandTop = Math.max(top + 20, height * 0.15);
      this.fit = { top: bandTop, bottom: bandTop + bandHeight };
      this.frame.style.width = `${width}px`;
      this.frame.style.height = `${bandHeight}px`;
      this.frame.style.transform = `translate(0px, ${bandTop.toFixed(1)}px)`;
      document.documentElement.style.setProperty("--picture-bottom", `${(bandTop + bandHeight).toFixed(1)}px`);
    } else {
      this.fit = null;
      const scale = Math.max(width / group.width, height / group.height);
      const shownWidth = Math.ceil(group.width * scale);
      const shownHeight = Math.ceil(group.height * scale);
      this.frame.style.width = `${shownWidth}px`;
      this.frame.style.height = `${shownHeight}px`;
      this.frame.style.transform = `translate(${Math.floor((width - shownWidth) / 2)}px, ${Math.floor((height - shownHeight) / 2)}px)`;
    }
    if (this.finished) {
      this.compose(portrait);
      this.handlers.finale(true, !portrait);
    }
  }

  private compose(portrait: boolean): void {
    const group = this.group;
    if (!group || !this.context) return;
    const shownWidth = this.frame.getBoundingClientRect().width || group.width;
    const deviceScale = (shownWidth * (window.devicePixelRatio || 1)) / group.width;
    const factor = portrait ? 1 : Math.max(1, Math.min(sharpLimit, Math.ceil(deviceScale - 0.05)));
    const signature = `${portrait}:${factor}:${this.pieces.size}`;
    if (signature === this.composedAs) return;
    this.composedAs = signature;
    this.context.clearRect(0, 0, group.width, group.height);
    for (const piece of this.pieces.values()) this.putTile(piece.tile, piece.pixels, 1);
    this.sharp?.remove();
    this.sharp = null;
    this.canvas.style.imageRendering = "";
    if (portrait) return;
    if (factor === 1) {
      this.canvas.style.imageRendering = "auto";
      return;
    }
    const sharp = document.createElement("canvas");
    sharp.width = group.width * factor;
    sharp.height = group.height * factor;
    const context = sharp.getContext("2d");
    if (!context) return;
    context.imageSmoothingEnabled = false;
    context.drawImage(this.canvas, 0, 0, sharp.width, sharp.height);
    sharp.className = "sharp";
    this.frame.insertBefore(sharp, this.mine);
    this.sharp = sharp;
  }

  private poll(delay: number): void {
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.fetchState();
    }, delay);
  }

  private async fetchState(): Promise<void> {
    if (this.polling || !this.visible) return;
    this.polling = true;
    this.fetchedAt = performance.now();
    let next = slimRestMs;
    try {
      const slim = await fetchSlim();
      if (slim) {
        next = this.absorb(slim) ?? slimRestMs;
      } else {
        next = metered() ? 20000 : 6000;
        const response = await fetch(new URL("api/state", location.origin + "/"), { cache: "no-store" });
        if (response.ok) next = Math.max(legacyActiveMs, this.absorb((await response.json()) as Snapshot) ?? next);
      }
    } catch {
      next = 5000;
    } finally {
      this.polling = false;
      if (this.visible) this.poll(next);
    }
  }

  private absorb(state: Snapshot): number | null {
    const task = state.tasks[0];
    if (!task) {
      this.handlers.task(null, "", false);
      return null;
    }
    if (task.id !== this.taskId) this.reset(task.id, task.jobs.some((job) => job.id === this.own?.jobId));
    const active = activeStates.has(task.state);
    if (active) this.seenActive = task.id;
    const recent = !active && (this.seenActive === task.id || state.now - (task.finishedAt ?? task.createdAt) < recentMs);
    this.handlers.task(task.id, task.state, recent);
    if (!active && !recent && !this.finished) return null;

    const tiles = task.jobs.filter((job) => job.key.startsWith("img:"));
    const newest = tiles.length ? keyGeometry(tiles[tiles.length - 1]!.key) : null;
    if (newest) {
      const group = this.group;
      if (!group || group.width !== newest.width || group.height !== newest.height || (group.name && group.name !== newest.name)) {
        this.useGroup({ name: newest.name, width: newest.width, height: newest.height });
      } else if (!group.name) {
        group.name = newest.name;
      }
    }
    if (this.group) for (const job of tiles) this.consider(job);

    const headline = task.state === "done" ? headlineOf(task.answer) : null;
    if (headline !== this.headline) {
      this.headline = headline;
      this.announce();
    }

    const waiting = this.group !== null && !this.finished;
    if (active || waiting) return this.relaxed && active ? 2400 : 1200;
    return null;
  }

  private announce(): void {
    if (!this.finished || !this.headline) {
      this.handlers.headline(null, 0);
      return;
    }
    this.handlers.headline(this.headline, this.finaleAt + headlineAfterFinaleMs - performance.now());
  }

  private reset(taskId: string, keepOwn: boolean): void {
    const own = keepOwn ? this.own : null;
    this.taskId = taskId;
    this.relaxed = false;
    this.pieceAnnounced = own !== null;
    this.cache.clear();
    this.sharp?.remove();
    this.sharp = null;
    this.composedAs = "";
    this.group = null;
    this.own = null;
    this.landed.clear();
    this.requested.clear();
    this.queue = [];
    this.fills = [];
    this.covered = 0;
    this.complete = false;
    this.context?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.mine.classList.remove("shown");
    if (this.finished) {
      this.finished = false;
      this.handlers.finale(false, false);
      this.place();
    }
    if (this.showing) {
      this.showing = false;
      this.handlers.shown(false);
    }
    if (this.headline) {
      this.headline = null;
      this.handlers.headline(null, 0);
    }
    if (own) {
      this.useGroup({ name: "", width: own.tile.width, height: own.tile.height });
      this.own = own;
      this.pieces.set(own.jobId, own);
      this.putTile(own.tile, own.pixels, 1);
      this.markMine(own.tile);
      this.reveal();
    }
    this.handlers.changed();
  }

  private useGroup(group: Group): void {
    this.group = group;
    this.pieces.clear();
    this.landed.clear();
    this.requested.clear();
    this.queue = [];
    this.fills = [];
    this.covered = 0;
    this.complete = false;
    this.canvas.width = group.width;
    this.canvas.height = group.height;
    this.context?.clearRect(0, 0, group.width, group.height);
    this.place();
  }

  private consider(job: JobView): void {
    const tile = keyGeometry(job.key);
    const group = this.group!;
    if (!tile || tile.name !== group.name || tile.width !== group.width || tile.height !== group.height) return;
    if (job.state !== "accepted" || this.requested.has(job.id)) return;
    const result = job.result as { url?: string; png?: string; b64?: string; z64?: string } | undefined;
    if (!result) return;
    this.requested.add(job.id);
    const cached = this.cache.get(job.id);
    if (cached) {
      this.paint(job.id, tile, cached);
      return;
    }
    if (result.b64 || result.z64) {
      const groupAtStart = this.group;
      void resultPixels(result, tile.w * tile.h).then((pixels) => {
        if (this.group !== groupAtStart) return;
        if (pixels) this.paint(job.id, tile, pixels);
        else this.requested.delete(job.id);
      });
      return;
    }
    const url = result.png ?? result.url;
    if (!url) return;
    this.queue.push({ jobId: job.id, url, png: Boolean(result.png), tile });
    this.drain();
  }

  private drain(): void {
    while (this.lanes < fetchLanes && this.queue.length) {
      const next = this.queue.shift()!;
      const groupAtStart = this.group;
      this.lanes += 1;
      (next.png ? imagePixels(next.url, next.tile) : jsonPixels(next.url, next.tile))
        .then((pixels) => {
          this.cache.set(next.jobId, pixels);
          if (this.group === groupAtStart) this.paint(next.jobId, next.tile, pixels);
        })
        .catch(() => {
          if (this.group === groupAtStart) this.requested.delete(next.jobId);
        })
        .finally(() => {
          this.lanes -= 1;
          this.drain();
        });
    }
  }

  private paint(jobId: string, tile: TileGeometry, pixels: Uint8ClampedArray<ArrayBuffer>): void {
    const group = this.group;
    if (!group || !this.context || this.landed.has(jobId)) return;
    this.landed.add(jobId);
    if (this.own?.jobId !== jobId) this.pieces.set(jobId, { tile, pixels });
    this.covered += tile.w * tile.h;
    if (this.own?.jobId === jobId) {
      if (!this.fills.some((fill) => fill.jobId === jobId)) this.putTile(tile, pixels, 1);
    } else {
      this.condense(jobId, tile, pixels);
    }
    this.reveal();
    if (this.covered >= group.width * group.height) this.complete = true;
    this.maybeFinale();
  }

  private maybeFinale(): void {
    if (!this.complete || this.finished || this.fills.length) return;
    this.finished = true;
    this.finaleAt = performance.now();
    this.mine.classList.remove("shown");
    this.place();
    this.announce();
    this.handlers.changed();
  }
}
