import { createKeenable } from "./keenable";

const failures: string[] = [];
function check(cond: unknown, label: string) {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}`);
  if (!cond) failures.push(label);
}

const realNow = Date.now;
let skew = 0;
Date.now = () => realNow() + skew;

type Mode = "ok" | "429" | "stall";
let mode: Mode = "ok";
let version = 1;
let upstreamCalls = 0;
const upstreamPaths: string[] = [];
const upstreamBodies: string[] = [];
let searchHits: { url: string; title: string; snippet: string }[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: { signal?: AbortSignal }) => {
  upstreamCalls++;
  upstreamPaths.push(String(input));
  upstreamBodies.push(String((init as { body?: unknown } | undefined)?.body ?? ""));
  if (mode === "429") return new Response(JSON.stringify({ code: "rate_limited", message: "too many requests" }), { status: 429 });
  if (mode === "stall") {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 12_000);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      });
    });
  }
  if (String(input).endsWith("/search")) return new Response(JSON.stringify({ results: searchHits }), { status: 200 });
  return new Response(JSON.stringify({ results: [{ url: "https://services.swpc.noaa.gov/text/3-day-forecast.txt", title: "3-day", content: `forecast text version ${version}` }] }), { status: 200 });
}) as typeof fetch;

const URL3 = "https://services.swpc.noaa.gov/text/3-day-forecast.txt";
const lines: string[] = [];
const web = createKeenable({ apiKey: "test-key", warm: false, log: (line) => lines.push(line) });

async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; value?: T; error?: string }> {
  const started = realNow();
  try {
    const value = await run();
    return { ms: realNow() - started, value };
  } catch (e) {
    return { ms: realNow() - started, error: (e as Error).message };
  }
}

const first = await timed(() => web.fetchPage(URL3));
check(first.value?.text === "forecast text version 1" && upstreamCalls === 1, "a first read fetches the page");
skew = 5 * 60_000;
await web.fetchPage(URL3);
check(upstreamCalls === 1, "a read five minutes later is served from the cache");

skew = 12 * 60_000;
mode = "429";
const limited = await timed(() => web.fetchPage(URL3));
check(limited.value?.text === "forecast text version 1", `Keenable answers 429 twelve minutes after the last good copy: the read still gets that copy (${limited.error ?? "served"})`);

mode = "stall";
await Bun.sleep(50);
const stalled = await timed(() => web.fetchPage(URL3));
check(stalled.value?.text === "forecast text version 1" && stalled.ms < 500, `Keenable takes 12 s: the read is served at once from the last good copy (${stalled.ms}ms, ${stalled.error ?? "served"})`);
const before = upstreamCalls;
await Promise.all([web.fetchPage(URL3), web.fetchPage(URL3), web.fetchPage(URL3)]);
check(upstreamCalls - before <= 1, `several reads of an ageing copy start at most one refresh (${upstreamCalls - before} upstream calls)`);

mode = "ok";
version = 2;
skew = 13 * 60_000;
await Bun.sleep(12_200);
await web.fetchPage(URL3);
await Bun.sleep(100);
const refreshed = await timed(() => web.fetchPage(URL3));
check(refreshed.value?.text === "forecast text version 2", `once Keenable answers again the next read gets the new text (${refreshed.value?.text})`);

skew = 50 * 60_000;
mode = "429";
const old = await timed(() => web.fetchPage(URL3));
check(!!old.error, `a copy older than half an hour is not served: the read fails instead (${old.error ?? "served stale"})`);

mode = "ok";
const before2 = upstreamBodies.length;
await timed(() => web.fetchPage(`${URL3}?__as_of=2026-12-02T13:00:00Z`));
const sent = upstreamBodies.slice(before2).join(" ");
check(!upstreamPaths.some((path) => path.includes("time-machine")) && !sent.includes('"as_of"'), "a url that carries __as_of is fetched as an ordinary page: no Time Machine call is left");

skew = 0;
mode = "ok";
searchHits = [{ url: "https://example.org/aavasaksa", title: "Aavasaksa", snippet: "Aavasaksa coordinates 66.3975 N 23.7256 E" }];
const found = await timed(() => web.search("Aavasaksa coordinates", 8));
skew = 14 * 60_000;
mode = "429";
const again = await timed(() => web.search("Aavasaksa coordinates", 8));
check(found.value?.length === 1 && again.value?.length === 1, `a search repeated fourteen minutes later during a 429 still returns the earlier results (${again.error ?? "served"})`);
await Bun.sleep(50);
check(lines.some((line) => /could not be refreshed/.test(line)), "and the log says the refresh failed");
const fresh = await timed(() => web.search("a query never seen before", 8));
check(!!fresh.error, "a search with no earlier results fails during a 429, as before");

globalThis.fetch = realFetch;
Date.now = realNow;
if (failures.length) {
  console.log(`${failures.length} FAILED`);
  process.exit(1);
}
console.log("soundness-keenable: all checks passed");
process.exit(0);
