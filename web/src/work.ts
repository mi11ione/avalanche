export interface WorkRead {
  jobId: string;
  state: string;
  device: string | null;
  host: string;
  source: string;
  quote: string | null;
  checked: boolean;
}

export interface WorkPair {
  jobId: string;
  a: string;
  b: string;
  agree: boolean;
  single: boolean;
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

export interface WorkProof {
  quotesChecked: number;
  pages: number;
  gpuJobs: number;
  gpuCheckedOnTwo: number;
  nights: number;
  pixels: number;
}

export interface WorkView {
  taskId: string;
  state: string;
  reads: WorkRead[];
  sim: WorkSim | null;
  tilesDone: number;
  proof: WorkProof | null;
}

const activeStates = new Set(["planning", "running", "synthesizing"]);
const pollMs = 700;
const missingMs = 5000;
const finalTries = 3;

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function decodeSim(value: unknown): WorkSim | null {
  const sim = record(value);
  if (!sim) return null;
  const threshold = typeof sim.threshold === "number" && Number.isFinite(sim.threshold) ? sim.threshold : null;
  return {
    label: text(sim.label),
    nights: count(sim.nights),
    nightsPlanned: count(sim.nightsPlanned),
    shardsDone: count(sim.shardsDone),
    shardsTotal: count(sim.shardsTotal),
    bins: list(sim.bins).map(count),
    binMin: typeof sim.binMin === "number" && Number.isFinite(sim.binMin) ? sim.binMin : 0,
    binMax: typeof sim.binMax === "number" && Number.isFinite(sim.binMax) ? sim.binMax : 0,
    threshold,
    pairs: list(sim.pairs).flatMap((entry) => {
      const pair = record(entry);
      if (!pair) return [];
      return [{ jobId: text(pair.jobId), a: text(pair.a), b: text(pair.b), agree: pair.agree === true, single: pair.single === true }];
    }),
  };
}

export function decodeWork(value: unknown): WorkView | null {
  const work = record(value);
  if (!work) return null;
  const proof = record(work.proof);
  return {
    taskId: text(work.taskId),
    state: text(work.state),
    reads: list(work.reads).flatMap((entry) => {
      const read = record(entry);
      if (!read) return [];
      return [
        {
          jobId: text(read.jobId),
          state: text(read.state),
          device: text(read.device) || null,
          host: text(read.host),
          source: text(read.source),
          quote: text(read.quote) || null,
          checked: read.checked === true,
        },
      ];
    }),
    sim: decodeSim(work.sim),
    tilesDone: count(record(work.picture)?.done),
    proof: proof
      ? {
          quotesChecked: count(proof.quotesChecked),
          pages: count(proof.pages),
          gpuJobs: count(proof.gpuJobs),
          gpuCheckedOnTwo: count(proof.gpuCheckedOnTwo),
          nights: count(proof.nights),
          pixels: count(proof.pixels),
        }
      : null,
  };
}

export class WorkFeed {
  private taskId: string | null = null;
  private active = false;
  private visible = true;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  private finalLeft = 0;

  constructor(private readonly arrived: (work: WorkView) => void) {}

  setTask(taskId: string | null, state: string, recent: boolean): void {
    const active = taskId !== null && activeStates.has(state);
    if (taskId !== this.taskId) {
      this.taskId = taskId;
      this.finalLeft = taskId !== null && !active && recent ? finalTries : 0;
    } else if (this.active && !active) {
      this.finalLeft = finalTries;
    }
    this.active = active;
    if (active || this.finalLeft > 0) this.schedule(0, false);
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    if (!visible) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
    } else if (this.active || this.finalLeft > 0) {
      this.schedule(0, false);
    }
  }

  private schedule(delay: number, replace: boolean): void {
    if (this.timer) {
      if (!replace) return;
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.fetchOnce();
    }, delay);
  }

  private async fetchOnce(): Promise<void> {
    const taskId = this.taskId;
    if (this.busy || !this.visible || !taskId) return;
    const final = !this.active;
    if (final && this.finalLeft <= 0) return;
    this.busy = true;
    let next = pollMs;
    try {
      const response = await fetch(new URL(`api/tasks/${encodeURIComponent(taskId)}/work`, location.origin + "/"), { cache: "no-store" });
      if (response.ok) {
        const work = decodeWork(await response.json());
        if (work && taskId === this.taskId) {
          this.arrived(work);
          if (final) this.finalLeft = 0;
        }
      } else {
        next = missingMs;
        if (final) this.finalLeft = 0;
      }
    } catch {
      next = missingMs;
    } finally {
      this.busy = false;
      if (final && this.finalLeft > 0) this.finalLeft -= 1;
      if (this.visible && (this.active || this.finalLeft > 0)) this.schedule(next, true);
    }
  }
}
