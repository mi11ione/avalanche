import { dotCssPx, palette } from "./stipple";

export type DotTone = "snow" | "ice" | "warm";

export interface Point {
  x: number;
  y: number;
}

interface Dot {
  group: string;
  tone: DotTone;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  startAt: number;
  ms: number;
  bend: number;
  hold: boolean;
  tail: boolean;
}

interface Stream {
  next: () => { from: Point; to: Point; tone: DotTone; ms: number; hold: boolean; group: string } | null;
  perSecond: number;
  owed: number;
}

export interface Layer {
  active(): boolean;
  draw(context: CanvasRenderingContext2D, now: number): void;
}

const dotLimit = 150;
const busyFrameMs = 1000 / 10;
const frameMs = 1000 / 30;
const colors: Record<DotTone, string> = { snow: palette.snow, ice: palette.ice, warm: palette.warm };

export class Dots {
  private readonly canvas = document.getElementById("dots") as HTMLCanvasElement | null;
  private readonly context: CanvasRenderingContext2D | null;
  private dots: Dot[] = [];
  private streams = new Map<string, Stream>();
  private layers: Layer[] = [];
  private lastDrawAt = 0;
  private lastTickAt = 0;
  private cols = 0;
  private rows = 0;
  private blank = true;

  constructor() {
    this.context = this.canvas?.getContext("2d") ?? null;
  }

  get ready(): boolean {
    return this.context !== null;
  }

  addLayer(layer: Layer): void {
    this.layers.push(layer);
  }

  count(group: string): number {
    let total = 0;
    for (const dot of this.dots) if (dot.group === group) total += 1;
    return total;
  }

  send(group: string, from: Point, to: Point, tone: DotTone, ms: number, options: { hold?: boolean; delay?: number; tail?: boolean } = {}): void {
    if (!this.context || this.dots.length >= dotLimit) return;
    const lateral = (to.x - from.x) * 0.5 + (Math.random() - 0.5) * 24;
    this.dots.push({
      group,
      tone,
      fromX: from.x / dotCssPx,
      fromY: from.y / dotCssPx,
      toX: to.x / dotCssPx,
      toY: to.y / dotCssPx,
      startAt: performance.now() + (options.delay ?? 0),
      ms,
      bend: lateral / dotCssPx / 3,
      hold: options.hold === true,
      tail: options.tail !== false,
    });
  }

  stream(key: string, perSecond: number, next: Stream["next"]): void {
    if (!this.context) return;
    this.streams.set(key, { next, perSecond, owed: 1 });
  }

  burst(key: string, count: number): void {
    const stream = this.streams.get(key);
    if (stream) stream.owed += count;
  }

  stop(key: string): void {
    this.streams.delete(key);
  }

  release(group: string, target: (index: number) => Point, ms: () => number): number {
    const now = performance.now();
    let index = 0;
    for (const dot of this.dots) {
      if (dot.group !== group) continue;
      const at = this.position(dot, now);
      const to = target(index);
      dot.fromX = at.x;
      dot.fromY = at.y;
      dot.toX = to.x / dotCssPx;
      dot.toY = to.y / dotCssPx;
      dot.startAt = now + index * 14;
      dot.ms = ms();
      dot.bend = 0;
      dot.hold = false;
      dot.group = `${group}:landing`;
      index += 1;
    }
    return index;
  }

  clear(group: string): void {
    this.dots = this.dots.filter((dot) => dot.group !== group);
  }

  tick(now: number, busy: boolean): void {
    const context = this.context;
    if (!context || !this.canvas) return;
    const elapsed = this.lastTickAt ? Math.min(0.25, (now - this.lastTickAt) / 1000) : 0;
    this.lastTickAt = now;
    for (const stream of this.streams.values()) {
      stream.owed += stream.perSecond * elapsed;
      while (stream.owed >= 1) {
        stream.owed -= 1;
        const spec = stream.next();
        if (spec) this.send(spec.group, spec.from, spec.to, spec.tone, spec.ms, { hold: spec.hold });
      }
    }
    if (now - this.lastDrawAt < (busy ? busyFrameMs : frameMs) - 4) return;
    this.lastDrawAt = now;
    this.dots = this.dots.filter((dot) => dot.hold || now < dot.startAt + dot.ms);
    const layers = this.layers.filter((layer) => layer.active());
    if (!this.dots.length && !layers.length && this.blank) return;
    this.resize();
    context.clearRect(0, 0, this.cols, this.rows);
    let drew = layers.length > 0;
    for (const layer of layers) layer.draw(context, now);
    for (const dot of this.dots) {
      if (now < dot.startAt) continue;
      const at = this.position(dot, now);
      context.fillStyle = colors[dot.tone];
      context.fillRect(Math.round(at.x), Math.round(at.y), 1, 1);
      const progress = (now - dot.startAt) / dot.ms;
      if (dot.tail && progress < 1) {
        const behind = this.position(dot, now - 45);
        const tailX = Math.round(behind.x);
        const tailY = Math.round(behind.y);
        if (tailX !== Math.round(at.x) || tailY !== Math.round(at.y)) context.fillRect(tailX, tailY, 1, 1);
      }
      drew = true;
    }
    this.blank = !drew;
  }

  private position(dot: Dot, now: number): Point {
    const raw = Math.max(0, Math.min(1, (now - dot.startAt) / dot.ms));
    const fall = dot.hold ? 1 - Math.pow(1 - raw, 2) : Math.pow(raw, 1.6);
    const across = raw;
    return {
      x: dot.fromX + (dot.toX - dot.fromX) * across + dot.bend * Math.sin(Math.PI * raw) * (1 - raw),
      y: dot.fromY + (dot.toY - dot.fromY) * fall,
    };
  }

  private resize(): void {
    const root = document.documentElement;
    const cols = Math.max(1, Math.ceil(root.clientWidth / dotCssPx));
    const rows = Math.max(1, Math.ceil(root.clientHeight / dotCssPx));
    if (cols === this.cols && rows === this.rows) return;
    const canvas = this.canvas!;
    this.cols = canvas.width = cols;
    this.rows = canvas.height = rows;
    canvas.style.width = `${cols * dotCssPx}px`;
    canvas.style.height = `${rows * dotCssPx}px`;
  }
}
