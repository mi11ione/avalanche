import { CREDITS_PER_MICRO } from "../../shared/protocol";

function element<T extends Element>(id: string): T {
  return document.getElementById(id) as unknown as T;
}

const grouping = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export function credits(micros: number): string {
  return grouping.format(Math.max(0, Math.round(micros * CREDITS_PER_MICRO)));
}

export type LineTone = "plain" | "paid" | "proud";

const greetingMs = 3200;
const proudHoldMs = 3000;

export class Face {
  private readonly earned = element<HTMLDivElement>("earned");
  private readonly amount = element<HTMLSpanElement>("credits");
  private readonly doing = element<HTMLDivElement>("doing");
  private readonly headline = element<HTMLElement>("headline-text");
  private readonly helloName = element<HTMLElement>("hello-name");
  private readonly tally = element<HTMLElement>("tally");
  readonly handle = element<HTMLInputElement>("handle");

  private shownMicros = 0;
  private targetMicros = 0;
  private lastTickAt = 0;
  private renderedText = "";

  private baseLine = "joining the pool";
  private flashLine = "";
  private flashTone: LineTone = "plain";
  private flashUntil = 0;
  private renderedLine = "";
  private renderedTone: LineTone = "plain";
  private holdUntil = 0;
  private pending: { text: string; ms: number; tone: LineTone } | null = null;
  private greetingEndsAt = 0;
  private headlineTimer: ReturnType<typeof setTimeout> | null = null;

  setEarned(micros: number, animate: boolean): void {
    this.targetMicros = Math.max(0, micros);
    if (!animate) {
      this.shownMicros = this.targetMicros;
      this.paintMoney();
    }
  }

  setTally(text: string): void {
    this.tally.textContent = text;
    this.tally.hidden = !text;
  }

  setLine(text: string): void {
    this.baseLine = text;
  }

  flash(text: string, ms: number, tone: LineTone = "plain"): void {
    const now = performance.now();
    if (tone !== "proud" && now < this.holdUntil) {
      this.pending = { text, ms, tone };
      return;
    }
    if (tone === "proud") this.holdUntil = now + proudHoldMs;
    this.flashLine = text;
    this.flashTone = tone;
    this.flashUntil = performance.now() + ms;
  }

  greet(name: string, ms = greetingMs): void {
    this.helloName.textContent = name;
    document.body.classList.add("greeting");
    this.greetingEndsAt = performance.now() + ms;
  }

  get greeting(): boolean {
    return document.body.classList.contains("greeting");
  }

  setHeadline(text: string | null, delayMs: number): void {
    if (this.headlineTimer) clearTimeout(this.headlineTimer);
    this.headlineTimer = null;
    if (!text) {
      document.body.classList.remove("headline-on");
      this.headline.textContent = "";
      return;
    }
    this.headlineTimer = setTimeout(() => {
      this.headlineTimer = null;
      this.headline.textContent = text;
      document.body.classList.add("headline-on");
    }, Math.max(0, delayMs));
  }

  tick(now: number): void {
    if (this.greetingEndsAt && now >= this.greetingEndsAt) {
      this.greetingEndsAt = 0;
      document.body.classList.remove("greeting");
    }
    const elapsed = this.lastTickAt ? Math.min(0.1, (now - this.lastTickAt) / 1000) : 0;
    this.lastTickAt = now;
    if (this.shownMicros !== this.targetMicros) {
      const gap = this.targetMicros - this.shownMicros;
      const step = gap * (1 - Math.exp(-elapsed / 0.42));
      const minimum = Math.sign(gap) * Math.min(Math.abs(gap), 0.012 * elapsed * 60);
      this.shownMicros += Math.abs(step) > Math.abs(minimum) ? step : minimum;
      if (Math.abs(this.targetMicros - this.shownMicros) * CREDITS_PER_MICRO < 0.5) this.shownMicros = this.targetMicros;
      this.paintMoney();
    }
    if (this.pending && now >= this.holdUntil) {
      const next = this.pending;
      this.pending = null;
      this.flash(next.text, next.ms, next.tone);
    }
    const flashing = now < this.flashUntil;
    const line = flashing ? this.flashLine : this.baseLine;
    const tone = flashing ? this.flashTone : "plain";
    if (line !== this.renderedLine || tone !== this.renderedTone) {
      this.renderedLine = line;
      this.renderedTone = tone;
      this.doing.textContent = line;
      this.doing.classList.toggle("paid", tone === "paid");
      this.doing.classList.toggle("proud", tone === "proud");
    }
  }

  private paintMoney(): void {
    const text = credits(this.shownMicros);
    if (text === this.renderedText) return;
    if (text.length !== this.renderedText.length) this.earned.style.setProperty("--digits", String(Math.max(5, text.length)));
    this.renderedText = text;
    this.amount.textContent = text;
  }
}

export class Spark {
  private readonly svg = element<SVGSVGElement>("spark");
  private readonly startedAt = performance.now();
  private busy = 0;
  private busyTarget = 0;
  private pulse = 0;
  private lastTickAt = 0;
  private warmUntil = 0;
  private x = 0;
  private y = 0;

  place(x: number, y: number): void {
    this.x = x;
    this.y = y;
  }

  setBusy(busy: boolean): void {
    this.busyTarget = busy ? 1 : 0;
  }

  earn(): void {
    this.pulse = 1;
    this.warmUntil = performance.now() + 520;
    this.svg.classList.add("warm");
  }

  hello(): void {
    this.pulse = Math.max(this.pulse, 0.7);
  }

  tick(now: number): void {
    const elapsed = this.lastTickAt ? Math.min(0.1, (now - this.lastTickAt) / 1000) : 0;
    this.lastTickAt = now;
    this.busy += (this.busyTarget - this.busy) * (1 - Math.exp(-elapsed / 0.5));
    this.pulse *= Math.exp(-elapsed / 0.38);
    if (this.warmUntil && now > this.warmUntil) {
      this.warmUntil = 0;
      this.svg.classList.remove("warm");
    }
    const t = (now - this.startedAt) / 1000;
    const rest = 0.05 * Math.sin(t * 1.4) + 0.03 * Math.sin(t * 2.9 + 1.3);
    const working = this.busy * 0.16 * Math.sin(t * 7.5);
    const bump = this.pulse > 0.002 ? 0.75 * this.pulse * (1 - Math.exp(-(1 - this.pulse) * 14)) + 0.35 * this.pulse : 0;
    const scale = 1 + rest + working + bump;
    this.svg.style.transform = `translate(${this.x.toFixed(1)}px, ${this.y.toFixed(1)}px) scale(${scale.toFixed(3)})`;
  }
}
