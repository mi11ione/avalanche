import { PROTOCOL_VERSION } from "../../shared/protocol";
import type { Capabilities, DeviceStatus, ServerToWorker, WorkerToServer } from "../../shared/protocol";
import { probeGpu, runGpuJob } from "../gpu";
import { Acts } from "./acts";
import { Dots } from "./dots";
import { Face, Spark, credits } from "./face";
import { cleanOwner, describeDevice, hardware, loadDeviceId, loadOwner, saveDeviceId, saveOwner } from "./identity";
import { PoolLink, type LinkState } from "./link";
import { holdScreenAwake, isVisible, watchPower, watchVisibility, type Power } from "./presence";
import { Picture, tileGeometry } from "./picture";
import { Sky } from "./sky";
import { WorkFeed } from "./work";

type Assignment = Extract<ServerToWorker, { t: "assign" }>;

type WorkKind = "piece" | "simulation" | "shard";

interface Lease {
  leaseId: string;
  work: string;
  dropped: boolean;
}

const gpuProbeWaitMs = 5000;
const progressGapMs = 300;
const horizonFromBottom = 0.2;
const starFromTop = 0.25;

const lines = {
  joining: "joining the pool",
  reconnecting: "reconnecting to the pool",
  waiting: "in the pool, waiting for work",
  noGpu: "your phone is in the pool as a star; its browser cannot lend its GPU",
  checking: "checking its work against another phone",
  rest: "the pool is painting the rest of the sky",
  piece: "you made this piece of Saturday's sky",
  back: "back in the pool",
  disagreed: "another device disagreed: not paid",
  unpaid: "not accepted: not paid",
};

const counted = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const leaseKinds = new Map<string, WorkKind>();
const leaseJobs = new Map<string, string>();
const nightsPerInvocation = 64;
const auroraWords = 44;
const tally = { piece: 0, simulation: 0, shard: 0, matched: 0, accepted: 0, unpaid: 0 };

function plural(count: number, one: string, many: string): string {
  return `${counted.format(count)} ${count === 1 ? one : many}`;
}

function describeWork(job: Assignment, isTile: boolean): { kind: WorkKind; line: string } {
  const invocations = job.kind === "gpu" ? job.payload.n : 0;
  if (isTile) return { kind: "piece", line: `rendering ${counted.format(invocations)} pixels of Saturday's sky` };
  const night = job.title.match(/^(\w+) night\b/i);
  if (night) return { kind: "simulation", line: `running a simulation shard of ${night[1]} nights: ${counted.format(invocations)} invocations` };
  return { kind: "shard", line: `running a simulation shard: ${counted.format(invocations)} invocations` };
}

function tallyLine(): string {
  const parts: string[] = [];
  if (tally.piece) parts.push(plural(tally.piece, "piece", "pieces"));
  if (tally.simulation) parts.push(plural(tally.simulation, "simulation", "simulations"));
  if (tally.shard) parts.push(plural(tally.shard, "shard", "shards"));
  if (!parts.length && !tally.unpaid) return "";
  if (tally.accepted) parts.push(tally.matched === tally.accepted ? "all checked" : `${counted.format(tally.matched)} checked`);
  if (tally.unpaid) parts.push(`${counted.format(tally.unpaid)} not paid`);
  return parts.join(" · ");
}

const face = new Face();
const spark = new Spark();
const canvas = document.getElementById("sky") as HTMLCanvasElement;

function viewport(): { width: number; height: number } {
  return { width: document.documentElement.clientWidth, height: document.documentElement.clientHeight };
}

function starPoint(): { x: number; y: number } {
  const { width, height } = viewport();
  const header = document.querySelector("header")!.getBoundingClientRect().bottom;
  return { x: width / 2, y: Math.max(header + 70, height * starFromTop) };
}

let picture: Picture;
let deviceName = "Browser";

const dots = new Dots();
const acts = new Acts(dots, { star: starPoint, myName: () => deviceName, horizonFromBottom });
let tilesSeen = 0;
const feed = new WorkFeed((work) => {
  acts.absorb(work);
  picture.relaxed = true;
  if (work.tilesDone !== tilesSeen) {
    tilesSeen = work.tilesDone;
    picture.wake();
  }
});
const earnedBox = document.getElementById("earned")!;
const amountBox = document.getElementById("credits")!;
const headerBox = document.querySelector("header")!;

const sky = new Sky(canvas, () => {
  const star = starPoint();
  const fit = picture.fitRect();
  const height = Math.max(1, viewport().height);
  return {
    starX: star.x,
    starY: star.y,
    horizonFromBottom: fit ? Math.min(0.8, (height - fit.bottom + 3) / height) : horizonFromBottom,
    shade: fit ? 1 : 0,
    typeRight: viewport().width < 700 ? 100000 : earnedBox.getBoundingClientRect().left + 440,
    typeTop: (acts.topEdge() ?? earnedBox.getBoundingClientRect().top) - 14,
    headerBottom: acts.pagesBottom() ?? headerBox.getBoundingClientRect().bottom + 10,
  };
});

picture = new Picture(
  {
    task(taskId, state, recent) {
      acts.setTask(taskId);
      feed.setTask(taskId, state, recent);
    },
    shown(on) {
      document.body.classList.toggle("picture", on);
      sky.setStarHalo(!on);
      acts.setPainting(on);
    },
    finale(on, cover) {
      document.body.classList.toggle("finale", on);
      sky.paused = on && cover;
      acts.setFinale(on);
    },
    headline(text, delayMs) {
      face.setHeadline(text, delayMs);
    },
    piece() {
      face.flash(lines.piece, 4200, "proud");
    },
    changed() {
      refreshLine();
    },
  },
  () => {
    const header = document.querySelector("header")!.getBoundingClientRect();
    const main = document.querySelector("main")!.getBoundingClientRect();
    const earned = document.getElementById("earned")!.getBoundingClientRect();
    const top = Math.max(header.bottom + 18, viewport().height * 0.1);
    return {
      top,
      bottom: Math.min(earned.top, main.top) - 22,
    };
  },
);

let deviceId = loadDeviceId();
let owner = loadOwner();
let power: Power = { charging: null, battery: null };
let visible = isVisible();
let linkState: LinkState = "connecting";
let everJoined = false;
let verifying = false;
let gpuMissing = false;
let returning = false;
let current: Lease | null = null;
const queue: Assignment[] = [];
let lastStatusSent = "";

const caps: Capabilities = {
  kind: "web",
  name: "Browser",
  platform: "web",
  ...hardware(),
  llm: null,
  gpu: null,
};

const gpuProbe = probeGpu().catch(() => null);

const capsReady = (async () => {
  const [device, gpu] = await Promise.all([
    describeDevice().catch(() => ({ name: "Browser", platform: "web" })),
    Promise.race([gpuProbe, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), gpuProbeWaitMs))]),
  ]);
  caps.name = device.name;
  deviceName = device.name;
  caps.platform = device.platform;
  if (gpu === undefined) {
    markGpuMissing();
    gpuProbe.then((late) => {
      if (late) {
        caps.gpu = late;
        gpuMissing = false;
        refreshLine();
        link.restart();
      } else {
        markGpuMissing();
      }
    });
  } else if (gpu) {
    caps.gpu = gpu;
  } else {
    markGpuMissing();
  }
})();

function markGpuMissing(): void {
  gpuMissing = true;
  refreshLine();
}

function currentStatus(): DeviceStatus {
  return {
    state: !visible ? "away" : current ? "busy" : "idle",
    charging: power.charging,
    battery: power.battery,
  };
}

function reportStatus(): void {
  const status = currentStatus();
  const signature = JSON.stringify(status);
  if (signature === lastStatusSent) return;
  if (link.send({ t: "status", status })) lastStatusSent = signature;
}

function refreshLine(): void {
  const open = linkState === "open";
  document.body.classList.toggle("dim", !open && everJoined);
  sky.setDim(!open && everJoined);
  if (!open) {
    face.setLine(everJoined ? lines.reconnecting : lines.joining);
    return;
  }
  if (current && !current.dropped) face.setLine(current.work);
  else if (verifying) face.setLine(lines.checking);
  else if (picture.filling) face.setLine(lines.rest);
  else face.setLine(gpuMissing ? lines.noGpu : lines.waiting);
}

function setWorking(on: boolean): void {
  sky.setBusy(on);
  spark.setBusy(on);
}

function failJob(job: Assignment, error: string, startedAt: number): void {
  link.deliver({ t: "result", leaseId: job.leaseId, ok: false, error, metrics: { ms: Math.round(performance.now() - startedAt) } });
}

async function runNext(): Promise<void> {
  if (current) return;
  const job = queue.shift();
  if (!job) return;
  const startedAt = performance.now();
  if (job.kind !== "gpu") {
    failJob(job, "this web worker runs gpu jobs only", startedAt);
    void runNext();
    return;
  }
  if (!caps.gpu) {
    failJob(job, "WebGPU is not available in this browser", startedAt);
    void runNext();
    return;
  }
  const tile = tileGeometry(job.payload);
  const work = describeWork(job, tile !== null);
  leaseKinds.set(job.leaseId, work.kind);
  leaseJobs.set(job.leaseId, job.jobId);
  const streamKey = tile ? "tile" : "own";
  const simulated = !tile && job.payload.reduce === "sum" && job.payload.words === auroraWords;
  if (tile) {
    dots.stream(streamKey, 16, () => {
      const box = picture.tileRect(tile);
      const to = { x: box.left + Math.random() * box.width, y: box.top + Math.random() * box.height };
      return { group: "tile", from: starPoint(), to, tone: "snow", ms: 460 + Math.random() * 280, hold: false };
    });
  } else if (simulated) {
    acts.ownStart(job.jobId, job.payload.n * nightsPerInvocation, job.title);
    dots.stream(streamKey, 13, () => {
      const to = acts.hoverPoint();
      return to ? { group: "own", from: starPoint(), to, tone: "snow", ms: 820 + Math.random() * 360, hold: true } : null;
    });
  }
  let finished = false;
  const lease: Lease = { leaseId: job.leaseId, work: work.line, dropped: false };
  current = lease;
  setWorking(true);
  refreshLine();
  reportStatus();
  let lastProgressAt = 0;
  try {
    const result = await runGpuJob(
      job.payload,
      (note) => {
        const now = performance.now();
        if (lease.dropped || now - lastProgressAt < progressGapMs) return;
        lastProgressAt = now;
        dots.burst(streamKey, 4);
        link.send({ t: "progress", leaseId: lease.leaseId, note });
      },
      () => lease.dropped,
    );
    if (!lease.dropped) {
      link.deliver({ t: "result", leaseId: lease.leaseId, ok: true, result, metrics: { ms: Math.round(performance.now() - startedAt) } });
      verifying = true;
      finished = true;
    }
    if (tile) void picture.showPiece(job.jobId, tile, result);
  } catch (error) {
    if (!lease.dropped) failJob(job, error instanceof Error ? error.message : String(error), startedAt);
  } finally {
    dots.stop(streamKey);
    if (simulated) acts.ownEnd(job.jobId, finished);
    current = null;
    setWorking(queue.length > 0);
    refreshLine();
    reportStatus();
    void runNext();
  }
}

function handle(message: ServerToWorker): void {
  switch (message.t) {
    case "welcome":
      if (message.deviceId && message.deviceId !== deviceId) {
        deviceId = message.deviceId;
        saveDeviceId(deviceId);
      }
      face.setEarned(message.earnedMicros ?? 0, everJoined);
      if (!everJoined) {
        face.greet(owner);
        spark.hello();
      } else if (returning) {
        face.flash(lines.back, 2600);
      }
      returning = false;
      everJoined = true;
      lastStatusSent = JSON.stringify(currentStatus());
      refreshLine();
      reportStatus();
      return;
    case "assign":
      if (!visible) {
        failJob(message, "device went away", performance.now());
        return;
      }
      queue.push(message);
      picture.wake();
      void runNext();
      return;
    case "cancel": {
      if (current?.leaseId === message.leaseId) current.dropped = true;
      const queued = queue.findIndex((job) => job.leaseId === message.leaseId);
      if (queued >= 0) queue.splice(queued, 1);
      refreshLine();
      return;
    }
    case "settled": {
      verifying = false;
      const kind = leaseKinds.get(message.leaseId) ?? "shard";
      leaseKinds.delete(message.leaseId);
      const settledJob = leaseJobs.get(message.leaseId);
      leaseJobs.delete(message.leaseId);
      if (settledJob) acts.ownSettled(settledJob, message.accepted, /devices agree/i.test(message.detail));
      if (message.accepted && message.paidMicros > 0 && dots.ready && visible && !picture.finale) {
        const to = amountBox.getBoundingClientRect();
        const from = starPoint();
        for (let i = 0; i < 4; i++) dots.send("pay", from, { x: to.left + to.width * (0.3 + 0.4 * Math.random()), y: to.top + to.height * 0.5 }, "warm", 560, { delay: i * 55 });
        const earned = message.earnedMicros;
        setTimeout(() => face.setEarned(earned, true), 600);
      } else {
        face.setEarned(message.earnedMicros, true);
      }
      if (message.accepted) {
        const matched = /devices agree/i.test(message.detail);
        tally[kind] += 1;
        tally.accepted += 1;
        if (matched) tally.matched += 1;
        const paid = `+${credits(message.paidMicros)} credits to your Creem wallet`;
        face.flash(matched ? `your result matched another device's · ${paid}` : `accepted · ${paid}`, 3000, "paid");
        sky.flareUp();
        spark.earn();
      } else {
        tally.unpaid += 1;
        face.flash(/disagree/i.test(message.detail) ? lines.disagreed : lines.unpaid, 3600);
      }
      face.setTally(tallyLine());
      refreshLine();
      return;
    }
    default:
      return;
  }
}

function socketUrl(): string {
  const url = new URL("ws/worker", location.origin + "/");
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
}

const link = new PoolLink(socketUrl(), {
  async hello(): Promise<WorkerToServer> {
    await capsReady;
    return { t: "hello", v: PROTOCOL_VERSION, deviceId, owner, caps: { ...caps }, status: currentStatus(), kernelCache: true };
  },
  message: handle,
  state(state) {
    linkState = state;
    if (state !== "open") {
      lastStatusSent = "";
      if (current) current.dropped = true;
      queue.length = 0;
      verifying = false;
    }
    refreshLine();
  },
});

face.handle.value = owner;
face.handle.addEventListener("keydown", (event) => {
  if (event.key === "Enter") face.handle.blur();
});
face.handle.addEventListener("focus", () => face.handle.select());
face.handle.addEventListener("blur", () => {
  const next = cleanOwner(face.handle.value);
  if (!next || next === owner) {
    face.handle.value = owner;
    return;
  }
  owner = next;
  face.handle.value = owner;
  saveOwner(owner);
  if (!current) link.restart();
});

watchVisibility((nowVisible) => {
  if (nowVisible === visible) return;
  visible = nowVisible;
  if (!visible) {
    if (current) current.dropped = true;
    queue.length = 0;
    returning = true;
  } else {
    link.nudge();
    if (linkState === "open" && returning) {
      returning = false;
      face.flash(lines.back, 2600);
    }
  }
  picture.setVisible(visible);
  feed.setVisible(visible);
  refreshLine();
  reportStatus();
});

watchPower((next) => {
  power = next;
  reportStatus();
});

holdScreenAwake();

document.addEventListener("gesturestart", (event) => event.preventDefault());
document.addEventListener("dblclick", (event) => event.preventDefault());
document.addEventListener(
  "touchmove",
  (event) => {
    if (event.target !== face.handle) event.preventDefault();
  },
  { passive: false },
);

function frame(now: number): void {
  const star = starPoint();
  spark.place(star.x, star.y);
  face.tick(now);
  spark.tick(now);
  picture.tick(now);
  acts.tick(now);
  dots.tick(now, current !== null);
  sky.tick(now);
  requestAnimationFrame(frame);
}

face.greet(owner, 5000);
refreshLine();
link.start();
picture.start();
requestAnimationFrame(frame);
