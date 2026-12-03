import type { Finding, JobView } from "../shared/protocol";
import { buildSkyContext, cloudLines, outlookRows, skyInputs, skyRoundZeroJobs, threeDayRows, type SkyExtract, type SkyLocation } from "./orchestrator/sky";
import { verifyFinding } from "./verify";

const failures: string[] = [];
function check(cond: unknown, label: string) {
  console.log(`${cond ? "PASS" : "FAIL"} ${label}`);
  if (!cond) failures.push(label);
}

const THREE_DAY = [
  "NOAA Kp index breakdown Dec 03-Dec 05 2026",
  "",
  "             Dec 03       Dec 04       Dec 05",
  "00-03UT       1.00         4.67 (G1)    4.67 (G1)    ",
  "03-06UT       1.33         5.00 (G1)    3.33         ",
  "06-09UT       1.00         3.67         3.33         ",
  "09-12UT       2.00         3.33         3.33         ",
  "12-15UT       1.67         3.00         3.33         ",
  "15-18UT       2.00         3.00         3.33         ",
  "18-21UT       1.67         3.33         3.67         ",
  "21-00UT       3.33         3.67         3.67         ",
].join("\n");
const OUTLOOK = ["2026 Dec 05     110          20          4", "2026 Dec 06     110          15          4", "2026 Dec 07     110          10          3"].join("\n");
const URL3 = "https://services.swpc.noaa.gov/text/3-day-forecast.txt";

const location: SkyLocation = { name: "Aavasaksa", latitude: 66.4, longitude: 23.73, checked: true, hosts: ["a", "b"] };
const extract = (night: string, other: string): SkyExtract => ({
  use_category: "allowed",
  use_activity: "",
  place: "Kaamos Lodge",
  town: "Aavasaksa",
  region: "Lapland, Finland",
  night_date: night,
  other_night_date: other,
  utc_offset_hours: 2,
  latitude: 66.4,
  longitude: 23.73,
});

function accepted(key: string, fields: Record<string, string | null>, quotes: string[], url = URL3): JobView {
  const result: Finding = { fields, summary: "", evidence: quotes.map((quote) => ({ url, quote })) };
  return { id: `j_${key}`, taskId: "t", key, kind: "read", title: key, round: 0, state: "accepted", requires: { llm: "small" }, priceMicros: 200, attempts: [], result };
}

const row = (label: string) => THREE_DAY.split("\n").find((line) => line.startsWith(label))!;

{
  const whole = row("18-21UT").trim();
  const cut = "18-21UT 1.67 3.33 3.";
  const served = new Map([["services.swpc.noaa.gov/text/3-day-forecast.txt", [THREE_DAY]]]);
  const verdict = verifyFinding({ fields: { kp_row_18_21ut: cut }, summary: "", evidence: [{ url: URL3, quote: cut }] }, ["kp_row_18_21ut"], served);
  check(verdict.ok, `a row quote cut short after "3." still passes the quote check (${verdict.detail})`);
  const parsed = threeDayRows([cut]).get(18);
  check(!parsed || parsed[2] === 3.67, `a cut-short row never yields a wrong Saturday Kp (third column read as ${parsed ? parsed[2] : "nothing"}, the page says 3.67)`);
  const full = threeDayRows([whole, row("00-03UT"), row("03-06UT")]);
  check(full.get(18)?.join() === "1.67,3.33,3.67" && full.get(0)?.join() === "1,4.67,4.67" && full.get(3)?.join() === "1.33,5,3.33", `whole rows, with and without (G1), parse by column (${[...full.entries()].join(" | ")})`);
  check(threeDayRows(["18-21UT 1.67 3.33 3.67 21-00UT 3.33 3.67 3.67"]).size === 2, "two rows in one quote both parse");
  check(outlookRows(["2026 Dec 06 110 15 4"]).get("2026-12-06") === 4 && outlookRows(["2026 Dec 06 110 15"]).size === 0, "outlook rows: whole row parses, cut-short row yields nothing");
  const cl = cloudLines(["2026-12-05T20:00,100,100,34,0", "2026-12-05T23:00,87", "2026-12-06T02:00,,,,", "2026-12-06T02:00,140,0,0,0"]);
  check(cl.length === 2 && cl[0]!.cover === 100 && cl[1]!.cover === 87, `cloud lines: total cover by column, empty and out-of-range values dropped (${JSON.stringify(cl)})`);
}

function scenario(label: string, nowIso: string, tableQuotes: string[], withOutlook: boolean) {
  const now = new Date(nowIso);
  const context = buildSkyContext(extract("2026-12-05", "2026-12-04"), now, location);
  const reads = skyRoundZeroJobs(context);
  const jobs: JobView[] = [
    accepted("sky-kp-3day-0", {}, tableQuotes),
    accepted("sky-kp-3day-dates", {}, [THREE_DAY.split("\n")[0]!]),
    ...(withOutlook ? [accepted("sky-kp-outlook-0", {}, OUTLOOK.split("\n"))] : []),
  ];
  const inputs = skyInputs(context, jobs, now);
  const saturday = inputs.nights[0]!;
  console.log(`     ${label}: nights ${context.nights.map((n) => `${n.weekday} ${n.date}`).join(", ")}; 3-day rows ${context.kpRows.join(",")}; outlook dates ${context.outlookDates.join(",") || "none"}; ${reads.length} reads`);
  console.log(`     Saturday Kp ${saturday.kp.map((v, i) => `${v.toFixed(2)} (${saturday.kpSource[i]})`).join(", ")}`);
  for (const a of inputs.assumptions) console.log(`     assumed: ${a}`);
  return { context, inputs, saturday };
}

const allRows = THREE_DAY.split("\n").filter((line) => /UT/.test(line));
{
  const s = scenario("pitch, Thu 16:15 UTC", "2026-12-03T16:15:00Z", allRows, true);
  check(s.context.nights[0]!.date === "2026-12-05" && s.context.nights[0]!.weekday === "Saturday" && s.context.nights[1]?.weekday === "Friday", "Saturday is the main night and Friday the other");
  check(s.context.outlookDates.join() === "2026-12-06", "Saturday's windows after midnight UTC (Dec 06) are read from the 27-day outlook");
  check(s.saturday.kp.map((v) => v.toFixed(2)).join() === "3.33,3.67,3.67,3.30,3.30", `Saturday Kp per window comes from the Dec 05 column then the outlook (${s.saturday.kp.join()})`);
  check(s.saturday.kpCheckedDark === s.saturday.darkCount && s.saturday.darkCount === 5, "all five Saturday windows are dark and checked");
}
{
  const next = THREE_DAY.replace("Dec 03-Dec 05", "Dec 04-Dec 06").split("\n");
  const now = new Date("2026-12-04T18:00:00Z");
  const context = buildSkyContext(extract("2026-12-05", "2026-12-04"), now, location);
  const jobs = [accepted("sky-kp-3day-0", {}, next.filter((line) => /UT/.test(line))), accepted("sky-kp-3day-dates", {}, [next[0]!])];
  const inputs = skyInputs(context, jobs, now);
  check(context.outlookDates.length === 0 && inputs.nights[0]!.kpSource.every((source) => source === "3-day forecast"), `train, Fri 18:00 UTC: every Saturday window is in the 3-day table (${inputs.nights[0]!.kpSource.join(", ")})`);
  check(inputs.nights[0]!.kp.map((v) => v.toFixed(2)).join() === "3.00,3.33,3.67,4.67,3.33", `train: Saturday uses column Dec 05 then Dec 06 (${inputs.nights[0]!.kp.join()})`);
  check(context.nights[1]?.date === "2026-12-04" && inputs.nights[1]!.kpSource.every((source) => source === "3-day forecast"), "train: Friday is today and still fully covered");
}
{
  const s = scenario("past midnight UTC, table not yet re-issued", "2026-12-04T00:10:00Z", allRows, false);
  const typical = s.saturday.kpSource.filter((source) => source === "typical value").length;
  check(typical === 0 || s.inputs.assumptions.some((a) => /Saturday windows had no checked Kp/.test(a)), `00:00-00:30 UTC: ${typical} Saturday windows fall back to a typical Kp, and the answer says so`);
  check(s.saturday.kp.slice(0, 3).map((v) => v.toFixed(2)).join() === "3.33,3.67,3.67", "00:00-00:30 UTC: the columns still follow the table's own date line, not the clock");
}

if (failures.length) {
  console.log(`${failures.length} FAILED`);
  process.exit(1);
}
console.log("soundness-sky: all checks passed");
