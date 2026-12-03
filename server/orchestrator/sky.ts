import type { Finding, JobSpec, JobView, WebResult } from "../../shared/protocol";
import { USE_GATE_PROMPT, USE_GATE_PROPERTIES, type UseVerdict } from "./gate";

export const SKY_TASK = /\b(northern lights|aurora|auroras|aurora borealis|revontul\w*|night sky|sky tonight|what will the sky look like|see the stars|starry sky)\b/i;

export function isSkyTask(prompt: string): boolean {
  return SKY_TASK.test(prompt);
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const THREE_DAY_URL = "https://services.swpc.noaa.gov/text/3-day-forecast.txt";
export const OUTLOOK_URL = "https://services.swpc.noaa.gov/text/27-day-outlook.txt";
export const KP_PRIOR = 2.3;
export const KP_PRIOR_SD = 1.5;
export const CLOUD_PRIOR = 0.7;
export const OUTLOOK_DISCOUNT = 0.7;
const WINDOWS = 5;
const FIRST_LOCAL_HOUR = 17;
const CLOUD_GROUPS = [[20, 23], [2]];
const CLOUD_VARIABLES = ["cloud_cover", "cloud_cover_low", "cloud_cover_mid", "cloud_cover_high"];
const TOTAL_CLOUD_COLUMN = 1 + CLOUD_VARIABLES.indexOf("cloud_cover");
const ROWS_PER_READ = 2;
const LODGING = /\b(lodge|hotel|resort|cabins?|camp|inn|igloos?|hostel|cottages?|apartments?|villa|chalet|glamping|suites?|village)\b/i;
const NOT_PLACES = /^(Saturday|Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Tonight|I|We|My|Our|The)$/;

export function normalizeName(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function placePhrases(prompt: string): string[] {
  const phrases: string[] = [];
  const pattern = /\b(?:from|over|in|at|near|above|to)\s+((?:[A-ZÀ-Þ][\wÀ-ÿ'-]*)(?:\s+[A-ZÀ-Þ][\wÀ-ÿ'-]*)*)/g;
  for (const match of prompt.matchAll(pattern)) {
    const phrase = match[1]!.trim();
    if (!NOT_PLACES.test(phrase)) phrases.push(phrase);
  }
  return phrases;
}

export function townCandidates(prompt: string): string[] {
  return placePhrases(prompt)
    .filter((phrase) => !LODGING.test(phrase))
    .slice(0, 2);
}

export function coordinateQuery(name: string): string {
  return `${name} coordinates`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function num(text: string | undefined): number {
  return Number((text ?? "0").replace(",", "."));
}

export function coordinatesIn(text: string): { lat: number; lon: number }[] {
  const points: { lat: number; lon: number }[] = [];
  const dms = /(\d{1,2})\s*[°º]\s*(\d{1,2})\s*['′’]\s*(?:(\d{1,2}(?:[.,]\d+)?)\s*(?:["″”]|''))?\s*([NS])[^\d]{0,12}?(\d{1,3})\s*[°º]\s*(\d{1,2})\s*['′’]\s*(?:(\d{1,2}(?:[.,]\d+)?)\s*(?:["″”]|''))?\s*([EW])/g;
  for (const m of text.matchAll(dms)) {
    const lat = (num(m[1]) + num(m[2]) / 60 + num(m[3]) / 3600) * (m[4] === "S" ? -1 : 1);
    const lon = (num(m[5]) + num(m[6]) / 60 + num(m[7]) / 3600) * (m[8] === "W" ? -1 : 1);
    points.push({ lat, lon });
  }
  if (/coordinat|gps|latitude|lat\/long|°|maps\/place|@-?\d/i.test(text)) {
    const decimal = /(-?\d{1,2}\.\d{2,})\s*°?\s*([NS])?\s*[,;/]?\s*(-?\d{1,3}\.\d{2,})\s*°?\s*([EW])?/g;
    for (const m of text.matchAll(decimal)) {
      const lat = Number(m[1]) * (m[2] === "S" ? -1 : 1);
      const lon = Number(m[3]) * (m[4] === "W" ? -1 : 1);
      if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) points.push({ lat, lon });
    }
  }
  return points;
}

export interface SkyLocation {
  name: string;
  latitude: number;
  longitude: number;
  checked: boolean;
  hosts: string[];
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function locateFromResults(results: WebResult[], name: string): Omit<SkyLocation, "name"> | null {
  const key = normalizeName(name);
  if (!key) return null;
  const points: { lat: number; lon: number; host: string }[] = [];
  for (const result of results) {
    const text = `${result.title} ${result.snippet}`;
    if (!normalizeName(text).includes(key)) continue;
    for (const point of coordinatesIn(text)) points.push({ ...point, host: hostOf(result.url) });
  }
  const clusters = points.map((p) => {
    const members = points.filter((q) => Math.abs(q.lat - p.lat) < 0.1 && Math.abs(q.lon - p.lon) < 0.25);
    return { members, hosts: new Set(members.map((q) => q.host)) };
  });
  clusters.sort((a, b) => b.hosts.size - a.hosts.size);
  const best = clusters[0];
  if (!best || best.hosts.size < 2) return null;
  const rival = clusters.find((c) => !c.members.some((m) => best.members.includes(m)));
  if (rival && rival.hosts.size >= best.hosts.size) return null;
  return {
    latitude: median(best.members.map((m) => m.lat)),
    longitude: median(best.members.map((m) => m.lon)),
    checked: true,
    hosts: [...best.hosts],
  };
}

export interface SkyExtract extends UseVerdict {
  place: string;
  town: string;
  region: string;
  night_date: string;
  other_night_date: string;
  utc_offset_hours: number;
  latitude: number;
  longitude: number;
}

export const SKY_EXTRACT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["use_category", "use_activity", "place", "town", "region", "night_date", "other_night_date", "utc_offset_hours", "latitude", "longitude"],
  properties: {
    ...USE_GATE_PROPERTIES,
    place: { type: "string" },
    town: { type: "string" },
    region: { type: "string" },
    night_date: { type: "string" },
    other_night_date: { type: "string" },
    utc_offset_hours: { type: "number" },
    latitude: { type: "number" },
    longitude: { type: "number" },
  },
};

export function skyExtractSystem(now: Date): string {
  const today = now.toISOString().slice(0, 10);
  return `${USE_GATE_PROMPT}\nThen extract where and which night a sky-watching question is about. Today is ${WEEKDAYS[now.getUTCDay()]} ${today}. night_date is the local calendar date of the evening asked about (tonight = today; a weekday name = the next such day, today counts). other_night_date is a second night the question allows (another night named in it, or the adjacent night when it speaks of a trip, weekend or stay), else "". place is the viewing site exactly as named. town is the town or village the question itself names for the site (in "X Lodge in Y, Z" it is Y), else "": never infer or correct a town. region is the area and country. utc_offset_hours is the local offset on that date. latitude and longitude are your best estimate for the town if one is named, else the site. Answer only the JSON.`;
}

export interface SkyWindow {
  utDate: string;
  utStart: number;
  localStart: number;
  dark: boolean;
}

export interface SkyNight {
  date: string;
  weekday: string;
  windows: SkyWindow[];
  firstWindowUtc: number;
}

export interface SkyContext {
  place: string;
  region: string;
  location: SkyLocation;
  utcOffset: number;
  nights: SkyNight[];
  kpRows: number[];
  outlookDates: string[];
  cloudReads: CloudRead[];
}

function addDays(date: string, days: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function dayIndex(date: string, from: string): number {
  return Math.round((Date.parse(date + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000);
}

function noaaDay(date: string): string {
  const d = new Date(date + "T00:00:00Z");
  const month = MONTHS[d.getUTCMonth()]!;
  return `${month[0]!.toUpperCase()}${month.slice(1)} ${String(d.getUTCDate()).padStart(2, "0")}`;
}

function fieldDay(date: string): string {
  const d = new Date(date + "T00:00:00Z");
  return `${MONTHS[d.getUTCMonth()]}${String(d.getUTCDate()).padStart(2, "0")}`;
}

function two(hour: number): string {
  return String(hour).padStart(2, "0");
}

export function nightsNamedIn(prompt: string, now: Date): string[] {
  const today = now.toISOString().slice(0, 10);
  const text = prompt.toLowerCase();
  const found: { at: number; date: string }[] = [];
  WEEKDAYS.forEach((name, day) => {
    const at = text.search(new RegExp(`\\b${name.toLowerCase()}\\b`));
    if (at >= 0) found.push({ at, date: addDays(today, (day - now.getUTCDay() + 7) % 7) });
  });
  const tonight = text.search(/\btonight\b/);
  if (tonight >= 0) found.push({ at: tonight, date: today });
  const tomorrow = text.search(/\btomorrow\b/);
  if (tomorrow >= 0) found.push({ at: tomorrow, date: addDays(today, 1) });
  return [...new Set(found.sort((a, b) => a.at - b.at).map((entry) => entry.date))];
}

export function weekdayOf(date: string): string {
  return WEEKDAYS[new Date(date + "T12:00:00Z").getUTCDay()]!;
}

export function sunAltitude(lat: number, lon: number, at: Date): number {
  const rad = Math.PI / 180;
  const d = at.getTime() / 86400000 - 10957.5;
  const g = (357.529 + 0.98560028 * d) * rad;
  const q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.02 * Math.sin(2 * g)) * rad;
  const e = (23.439 - 0.00000036 * d) * rad;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L));
  const dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = (((18.697374558 + 24.06570982441908 * d) % 24) + 24) % 24;
  const ha = (gmst * 15 + lon) * rad - ra;
  return Math.asin(Math.sin(lat * rad) * Math.sin(dec) + Math.cos(lat * rad) * Math.cos(dec) * Math.cos(ha)) / rad;
}

export function kpNeededAt(latitude: number): number {
  return Math.round(Math.min(9, Math.max(1.5, 3 + (67 - latitude) * 0.45)) * 10) / 10;
}

function buildNight(date: string, utcOffset: number, latitude: number, longitude: number): SkyNight {
  let firstUt = Math.floor((FIRST_LOCAL_HOUR - utcOffset) / 3) * 3;
  let firstDate = date;
  if (firstUt < 0) {
    firstUt += 24;
    firstDate = addDays(date, -1);
  }
  const windows: SkyWindow[] = [];
  for (let w = 0; w < WINDOWS; w++) {
    const hours = firstUt + 3 * w;
    const utDate = addDays(firstDate, Math.floor(hours / 24));
    const utStart = hours % 24;
    const mid = new Date(Date.parse(utDate + "T00:00:00Z") + (utStart + 1.5) * 3600000);
    windows.push({ utDate, utStart, localStart: (((utStart + utcOffset) % 24) + 24) % 24, dark: sunAltitude(latitude, longitude, mid) < -6 });
  }
  return { date, weekday: weekdayOf(date), windows, firstWindowUtc: firstUt };
}

export interface CloudRead {
  night: string;
  url: string;
  times: string[];
}

export function cloudForecastUrl(location: SkyLocation, from: string, to: string): string {
  const params = new URLSearchParams({
    latitude: location.latitude.toFixed(3),
    longitude: location.longitude.toFixed(3),
    hourly: CLOUD_VARIABLES.join(","),
    timezone: "auto",
    start_hour: from,
    end_hour: to,
    format: "csv",
  });
  return `https://api.open-meteo.com/v1/forecast?${params.toString().replace(/%2C/g, ",").replace(/%3A/g, ":")}`;
}

function cloudReadsFor(location: SkyLocation, night: SkyNight): CloudRead[] {
  return CLOUD_GROUPS.map((hours) => {
    const times = hours.map((hour) => `${hour < 12 ? addDays(night.date, 1) : night.date}T${two(hour)}:00`);
    return { night: night.date, url: cloudForecastUrl(location, times[0]!, times.at(-1)!), times };
  });
}

export function buildSkyContext(extract: SkyExtract, now: Date, location: SkyLocation): SkyContext {
  const today = now.toISOString().slice(0, 10);
  const valid = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date) && dayIndex(date, today) >= 0 && dayIndex(date, today) <= 26;
  const nightDate = valid(extract.night_date) ? extract.night_date : today;
  const utcOffset = Number.isFinite(extract.utc_offset_hours) ? extract.utc_offset_hours : 2;
  const dates = [nightDate];
  if (valid(extract.other_night_date) && extract.other_night_date !== nightDate) dates.push(extract.other_night_date);
  const nights = dates.map((date) => buildNight(date, utcOffset, location.latitude, location.longitude));
  const rows = new Set<number>();
  const outlook = new Set<string>();
  for (const night of nights)
    for (const window of night.windows) {
      const index = dayIndex(window.utDate, today);
      if (index >= 0 && index <= 2) rows.add(window.utStart);
      else outlook.add(window.utDate);
    }
  const place = (extract.place || location.name || "the site").split(",")[0]!.trim();
  return {
    place,
    region: extract.region || "",
    location,
    utcOffset,
    nights,
    kpRows: [...rows].sort((a, b) => a - b),
    outlookDates: [...outlook].sort(),
    cloudReads: location.checked ? [...nights].sort((a, b) => a.date.localeCompare(b.date)).flatMap((night) => cloudReadsFor(location, night)) : [],
  };
}

export function rowField(start: number): string {
  return `kp_row_${two(start)}_${two((start + 3) % 24)}ut`;
}

export function cloudLineField(time: string): string {
  return `cloud_line_${time.replace(/[-:T]/g, "_")}`;
}

const TABLE_DATES_FIELD = "kp_table_dates";

function listed(items: string[]): string {
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items.at(-1)}` : items[0]!;
}

function threeDayRead(key: string, rows: number[]): JobSpec {
  const labels = rows.map((start) => `${two(start)}-${two((start + 3) % 24)}UT`);
  const wanted = rows.map((start, i) => `the whole row that starts with "${labels[i]}"${start === 0 ? " (the first row of the table)" : start === 21 ? " (the last row of the table)" : ""}`);
  return {
    key,
    title: `Kp ${labels.join(", ")} · NOAA 3-day`,
    kind: "read",
    payload: {
      url: THREE_DAY_URL,
      question: `NOAA 3-day forecast. Only the table "NOAA Kp index breakdown" matters: each row starts with a UT window and has three Kp values, one per day. Quote ${listed(wanted)}.`,
      fields: rows.map(rowField),
      maxChars: 6000,
    },
  };
}

function threeDayDatesRead(): JobSpec {
  return {
    key: "sky-kp-3day-dates",
    title: "Kp table dates · NOAA 3-day",
    kind: "read",
    payload: {
      url: THREE_DAY_URL,
      question: `NOAA 3-day forecast. Only the table "NOAA Kp index breakdown" matters. Quote the line that starts "NOAA Kp index breakdown".`,
      fields: [TABLE_DATES_FIELD],
      maxChars: 6000,
    },
  };
}

export function skyRoundZeroJobs(context: SkyContext): JobSpec[] {
  const jobs: JobSpec[] = [];
  const rows = context.kpRows;
  const groups: number[][] = [];
  for (let start = 0; start < rows.length; start += ROWS_PER_READ) groups.push(rows.slice(start, start + ROWS_PER_READ));
  groups.forEach((group, i) => jobs.push(threeDayRead(`sky-kp-3day-${i}`, group)));
  if (groups.length) jobs.push(threeDayDatesRead());
  for (let start = 0; start < context.outlookDates.length; start += ROWS_PER_READ) {
    const chunk = context.outlookDates.slice(start, start + ROWS_PER_READ);
    const named = chunk.map((d) => `${d.slice(0, 4)} ${noaaDay(d)}`);
    jobs.push({
      key: `sky-kp-outlook-${start}`,
      title: "Kp outlook · NOAA 27-day",
      kind: "read",
      payload: {
        url: OUTLOOK_URL,
        question: `NOAA 27-day outlook table: each row is a date like "${named[0]}", radio flux, planetary A index and largest Kp index. Quote the whole row for ${listed(named)}.`,
        fields: chunk.map((date) => `kp_outlook_row_${fieldDay(date)}`),
        maxChars: 6000,
      },
    });
  }
  context.cloudReads.forEach((read, i) => {
    jobs.push({
      key: `sky-cloud-${read.night}-${i}`,
      title: `Cloud ${weekdayOf(read.night)} night · ${context.location.name}`,
      kind: "read",
      payload: {
        url: read.url,
        question: `Hourly cloud forecast for ${context.location.name}, local time. Each line is: time, total cloud cover %, low, mid and high cloud %. Quote the whole line for ${listed(read.times)}.`,
        fields: read.times.map(cloudLineField),
        maxChars: 6000,
      },
    });
  });
  return jobs;
}

function findings(jobs: JobView[], prefix: string): Finding[] {
  return jobs.flatMap((job) =>
    job.key.startsWith(prefix) && job.state === "accepted" && job.result && typeof job.result === "object" && "fields" in (job.result as object) ? [job.result as Finding] : [],
  );
}

function quotesOf(list: Finding[]): string[] {
  return list.flatMap((finding) => (finding.evidence ?? []).map((evidence) => evidence.quote));
}

function monthIndex(name: string): number {
  return MONTHS.indexOf(name.slice(0, 3).toLowerCase());
}

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${two(month + 1)}-${two(day)}`;
}

export function threeDayFirstDate(texts: string[], near?: string): string | null {
  for (const text of texts) {
    const match = /breakdown\s+([A-Za-z]{3})\s+(\d{1,2})\s*-\s*[A-Za-z]{3}\s+\d{1,2}\s+(\d{4})/.exec(text);
    if (match && monthIndex(match[1]!) >= 0) return isoDate(Number(match[3]), monthIndex(match[1]!), Number(match[2]));
  }
  if (!near) return null;
  for (const text of texts) {
    const match = /\b([A-Z][a-z]{2})\s+(\d{2})\s+[A-Z][a-z]{2}\s+\d{2}\s+[A-Z][a-z]{2}\s+\d{2}\b/.exec(text);
    if (!match || monthIndex(match[1]!) < 0) continue;
    const year = Number(near.slice(0, 4));
    const candidates = [year - 1, year, year + 1].map((y) => isoDate(y, monthIndex(match[1]!), Number(match[2])));
    const best = candidates.sort((a, b) => Math.abs(dayIndex(a, near)) - Math.abs(dayIndex(b, near)))[0]!;
    if (Math.abs(dayIndex(best, near)) <= 1) return best;
  }
  return null;
}

export function threeDayRows(quotes: string[]): Map<number, number[]> {
  const rows = new Map<number, number[]>();
  const pattern = /\b(\d{2})-(\d{2})\s*UT\s+(\d\.\d{2})(?:\s*\(G\d\))?\s+(\d\.\d{2})(?:\s*\(G\d\))?\s+(\d\.\d{2})(?!\d)/g;
  for (const quote of quotes)
    for (const m of quote.matchAll(pattern)) {
      const start = Number(m[1]);
      if (!rows.has(start)) rows.set(start, [Number(m[3]), Number(m[4]), Number(m[5])]);
    }
  return rows;
}

export function outlookRows(quotes: string[]): Map<string, number> {
  const rows = new Map<string, number>();
  const pattern = /\b(\d{4})\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2,3})\s+(\d{1,3})\s+(\d)\b/g;
  for (const quote of quotes)
    for (const m of quote.matchAll(pattern)) {
      if (monthIndex(m[2]!) < 0) continue;
      const date = isoDate(Number(m[1]), monthIndex(m[2]!), Number(m[3]));
      if (!rows.has(date)) rows.set(date, Number(m[6]));
    }
  return rows;
}

export function cloudLines(quotes: string[]): { date: string; hour: number; cover: number }[] {
  const lines: { date: string; hour: number; cover: number }[] = [];
  for (const quote of quotes)
    for (const m of quote.matchAll(/(\d{4}-\d{2}-\d{2})T(\d{2}):\d{2}((?:\s*,\s*-?\d+(?:\.\d+)?)+)/g)) {
      const columns = m[3]!.split(",").slice(1).map((value) => Number(value.trim()));
      const cover = columns[TOTAL_CLOUD_COLUMN - 1];
      if (cover !== undefined && cover >= 0 && cover <= 100) lines.push({ date: m[1]!, hour: Number(m[2]), cover });
    }
  return lines;
}

export type KpSource = "3-day forecast" | "27-day outlook" | "typical value";

export interface NightInputs {
  kp: number[];
  kpSource: KpSource[];
  kpCheckedDark: number;
  darkCount: number;
  cloud: number[];
  cloudChecked: boolean;
  cloudHours: string[];
  kpSd: number;
  darkMask: number;
  bestWindow: number;
  peakKpWindow: number;
}

export interface SkyInputs {
  nights: NightInputs[];
  latitude: number;
  kpNeeded: number;
  assumptions: string[];
}

export function skyInputs(context: SkyContext, jobs: JobView[], now = new Date()): SkyInputs {
  const assumptions: string[] = [];
  const threeDay = findings(jobs, "sky-kp-3day");
  const threeDayQuotes = quotesOf(threeDay);
  const rows = threeDayRows(threeDayQuotes);
  let firstDate = threeDayFirstDate([...threeDayQuotes, ...threeDay.map((f) => String(f.fields[TABLE_DATES_FIELD] ?? ""))], now.toISOString().slice(0, 10));
  if (!firstDate && rows.size) {
    firstDate = now.toISOString().slice(0, 10);
    assumptions.push("the NOAA table's first column was taken as today (UTC) because its date line was not quoted");
  }
  const outlook = outlookRows(quotesOf(findings(jobs, "sky-kp-outlook")));
  const cloud = cloudLines(quotesOf(findings(jobs, "sky-cloud")));
  let outlookUsed = false;
  const nights: NightInputs[] = context.nights.map((night) => {
    const kp: number[] = [];
    const kpSource: KpSource[] = [];
    for (const window of night.windows) {
      const column = firstDate ? dayIndex(window.utDate, firstDate) : -1;
      const row = rows.get(window.utStart);
      const daily = outlook.get(window.utDate);
      if (row && column >= 0 && column <= 2) {
        kp.push(row[column]!);
        kpSource.push("3-day forecast");
      } else if (daily !== undefined) {
        kp.push(Math.max(0, daily - OUTLOOK_DISCOUNT));
        kpSource.push("27-day outlook");
        outlookUsed = true;
      } else {
        kp.push(KP_PRIOR);
        kpSource.push("typical value");
      }
    }
    const dark = night.windows.map((window) => window.dark);
    const darkCount = dark.filter(Boolean).length;
    const kpCheckedDark = night.windows.filter((window, w) => window.dark && kpSource[w] !== "typical value").length;
    const nextDate = addDays(night.date, 1);
    const readings = cloud
      .filter((line) => (line.date === night.date && line.hour >= 12) || (line.date === nextDate && line.hour < 12))
      .filter((line, i, all) => all.findIndex((other) => other.date === line.date && other.hour === line.hour) === i)
      .sort((a, b) => a.date.localeCompare(b.date) || a.hour - b.hour);
    const windowOf = (hour: number) => night.windows.findIndex((window) => (hour - window.localStart + 24) % 24 < 3);
    const nightCloud = readings.length ? median(readings.map((line) => line.cover)) / 100 : CLOUD_PRIOR;
    const cloudValues = night.windows.map((_, w) => {
      const own = readings.filter((line) => windowOf(line.hour) === w);
      return own.length ? median(own.map((line) => line.cover)) / 100 : nightCloud;
    });
    if (!readings.length) assumptions.push(`no dated cloud forecast line for ${night.weekday} night was quote checked: used a typical ${Math.round(CLOUD_PRIOR * 100)}% cloud`);
    const missing = night.windows.filter((window, w) => window.dark && kpSource[w] === "typical value").length;
    if (missing) assumptions.push(`${missing} of ${darkCount} dark ${night.weekday} windows had no checked Kp: used a typical Kp ${KP_PRIOR}`);
    const darkMask = dark.reduce((mask, isDark, w) => (isDark ? mask | (1 << w) : mask), 0) || 0b11111;
    let bestWindow = Math.max(0, dark.findIndex((d) => d));
    let peakKpWindow = bestWindow;
    dark.forEach((isDark, w) => {
      if (!isDark) return;
      if (kp[w]! * (1 - cloudValues[w]!) > kp[bestWindow]! * (1 - cloudValues[bestWindow]!)) bestWindow = w;
      if (kp[w]! > kp[peakKpWindow]!) peakKpWindow = w;
    });
    return {
      kp,
      kpSource,
      kpCheckedDark,
      darkCount,
      cloud: cloudValues,
      cloudChecked: readings.length > 0,
      cloudHours: readings.map((line) => `${two(line.hour)}:00 ${line.cover}%`),
      kpSd: missing ? KP_PRIOR_SD : kpSource.includes("27-day outlook") ? 1.2 : 0.9,
      darkMask,
      bestWindow,
      peakKpWindow,
    };
  });
  if (outlookUsed) assumptions.push(`windows past the 3-day forecast use the 27-day outlook's daily maximum minus ${OUTLOOK_DISCOUNT}, with wider error`);
  const latitude = context.location.latitude;
  if (!context.location.checked) assumptions.push(`the location of ${context.location.name} was not confirmed by a search result: latitude about ${latitude.toFixed(1)}°N is the model's estimate, so no cloud forecast was read`);
  return { nights, latitude, kpNeeded: kpNeededAt(latitude), assumptions };
}

export function windowLabel(night: SkyNight, w: number): string {
  const index = Number.isInteger(w) ? Math.min(Math.max(w, 0), night.windows.length - 1) : 0;
  const start = night.windows[index]!.localStart;
  return `${two(start)}:00-${two((start + 3) % 24)}:00`;
}
