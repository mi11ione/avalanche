process.env.ANTHROPIC_BASE_URL = "http://127.0.0.1:9";
process.env.ANTHROPIC_API_KEY = "unreachable-on-purpose";
process.env.ORCH_WARM = "0";
process.env.TIME_MACHINE = "0";

const { createOrchestrator } = await import("./orchestrator/index");
const { weekdayOf } = await import("./orchestrator/sky");

const failures: string[] = [];
function check(cond: unknown, label: string) {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}`);
  if (!cond) failures.push(label);
}

const notes: string[] = [];
const orchestrator = createOrchestrator({
  async search() {
    return [
      { url: "https://geo.example/aavasaksa", title: "Aavasaksa coordinates", snippet: "Aavasaksa, Lapland. GPS coordinates: 66.3975, 23.7256" },
      { url: "https://maps.example/aavasaksa", title: "Aavasaksa latitude and longitude", snippet: "Aavasaksa latitude 66.3980, 23.7250 longitude" },
    ];
  },
  note: (_taskId, text) => notes.push(text),
  spent() {},
  async checkKernel() {
    return { ok: true };
  },
});

const prompt = "Will we see the northern lights from Kaamos Lodge in Aavasaksa, Lapland, this Saturday night? We are there Friday and Saturday.";
const today = new Date().toISOString().slice(0, 10);
const nextOf = (weekday: string) => {
  for (let i = 0; i < 7; i++) {
    const date = new Date(Date.parse(today + "T00:00:00Z") + i * 86400000).toISOString().slice(0, 10);
    if (weekdayOf(date) === weekday) return date;
  }
  return "";
};
const started = Date.now();
const out = await orchestrator.step({ taskId: "t_fallback", prompt, round: 0, pool: { llmMedium: 1, llmSmall: 2, gpu: 4 }, jobs: [] });
console.log(`     step answered in ${Date.now() - started}ms`);
for (const text of notes) console.log(`     note: ${text.slice(0, 160)}`);
check(notes.some((text) => /place lookup failed/.test(text)), "the model call fails and the step carries on without it");
check(!out.done && out.jobs.length >= 5, `the reads are still planned (${out.done ? "done" : out.jobs.length} jobs)`);
const placed = notes.find((text) => /Aavasaksa/.test(text) && /\d{4}-\d{2}-\d{2}/.test(text)) ?? "";
check(placed.includes(`Saturday ${nextOf("Saturday")}`), `without the model the night is still the Saturday the question names, not tonight (${placed.slice(0, 140)})`);
check(placed.includes(`Friday ${nextOf("Friday")}`), "and Friday is the comparison night");
check(!out.done && out.jobs.some((job) => job.key.startsWith("sky-cloud-")), "the cloud forecast is still read for the town the question names");

if (failures.length) {
  console.log(`${failures.length} FAILED`);
  process.exit(1);
}
console.log("soundness-sky-fallback: all checks passed");
process.exit(0);
