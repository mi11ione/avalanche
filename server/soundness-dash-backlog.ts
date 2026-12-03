import { rmSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "../shared/protocol";
import { startCoordinator } from "./coordinator";

const SCRATCH = process.env.SOUNDNESS_DIR || "/private/tmp";
const path = join(SCRATCH, `ns-dash-backlog-${process.pid}.sqlite`);
const BIG_ANSWER = "x".repeat(400_000);

const coord = startCoordinator({
  port: 0,
  hostname: "127.0.0.1",
  dbPath: path,
  publicUrl: "http://soundness.local",
  webDist: "/nonexistent",
  web: { async search() { return []; }, async fetchPage(url) { return { url, title: "", text: "" }; } },
  toolchain: { async check() { return { ok: true, msl: "" }; } },
  createOrchestrator: () => ({ async step() { return { done: true, answer: BIG_ANSWER }; } }),
  createBilling: () => ({ async handle() { return null; }, onCharge() {} }),
  seedWalletMicros: 5_000_000,
  log: () => {},
});

for (let i = 0; i < 3; i++) {
  await fetch(`${coord.url}/api/tasks`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: `big answer ${i}` }) });
  await Bun.sleep(150);
}
const snapshotBytes = JSON.stringify(coord.snapshot()).length;

function stalledDashboard(): Promise<net.Socket> {
  return new Promise((resolve) => {
    const socket = net.connect(coord.port, "127.0.0.1", () => {
      socket.write(`GET /ws/dash HTTP/1.1\r\nHost: 127.0.0.1:${coord.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    socket.once("data", () => {
      socket.pause();
      resolve(socket);
    });
  });
}

const stalled = await Promise.all(Array.from({ length: 4 }, stalledDashboard));

let healthyMessages = 0;
let lastHealthyAt = 0;
const healthy = new WebSocket(`${coord.url.replace("http", "ws")}/ws/dash`);
healthy.onmessage = () => {
  healthyMessages++;
  lastHealthyAt = Date.now();
};

const worker = new WebSocket(`${coord.url.replace("http", "ws")}/ws/worker`);
await new Promise((resolve) => (worker.onopen = resolve));
worker.send(JSON.stringify({ t: "hello", v: PROTOCOL_VERSION, deviceId: "snd-toggle", owner: "soundness", caps: { kind: "web", name: "toggle", platform: "x", cores: 1, ramGb: 1, llm: null, gpu: { name: "g", score: 1 } }, status: { state: "idle", charging: true, battery: null } }));
worker.onmessage = (event) => {
  if (String(event.data).includes('"ping"')) worker.send(JSON.stringify({ t: "pong" }));
};

Bun.gc(true);
const before = process.memoryUsage().rss;
const SECONDS = 12;
for (let i = 0; i < SECONDS * 10; i++) {
  worker.send(JSON.stringify({ t: "status", status: { state: i % 2 ? "idle" : "busy", charging: true, battery: null } }));
  await Bun.sleep(100);
}
await Bun.sleep(400);
Bun.gc(true);
const grownMb = (process.memoryUsage().rss - before) / 1_048_576;
const sentMb = (snapshotBytes * SECONDS * 5 * stalled.length) / 1_048_576;
console.log(`     snapshot ${(snapshotBytes / 1024).toFixed(0)} KB; ${stalled.length} dashboards that stopped reading for ${SECONDS}s would be sent ${sentMb.toFixed(0)} MB in all`);
console.log(`     coordinator memory grew by ${grownMb.toFixed(0)} MB; the healthy dashboard received ${healthyMessages} messages, the last ${Date.now() - lastHealthyAt}ms ago`);
const ok = grownMb < 40 && healthyMessages > SECONDS * 3 && Date.now() - lastHealthyAt < 1500;
console.log(`${grownMb < 40 ? "PASS" : "FAIL"} dashboards that stop reading do not make the coordinator queue snapshots without limit (${grownMb.toFixed(0)} MB)`);
console.log(`${healthyMessages > SECONDS * 3 && Date.now() - lastHealthyAt < 1500 ? "PASS" : "FAIL"} a healthy dashboard keeps receiving snapshots meanwhile (${healthyMessages})`);

stalled[0]!.resume();
let resumedBytes = 0;
stalled[0]!.on("data", (chunk) => (resumedBytes += chunk.length));
await Bun.sleep(1500);
console.log(`${resumedBytes > snapshotBytes ? "PASS" : "FAIL"} a dashboard that starts reading again is brought up to date (${(resumedBytes / 1024).toFixed(0)} KB received)`);

for (const socket of stalled) socket.destroy();
healthy.close();
worker.close();
coord.stop();
for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
process.exit(ok && resumedBytes > snapshotBytes ? 0 : 1);
