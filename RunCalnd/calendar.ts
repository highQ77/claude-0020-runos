#!/usr/bin/env bun
/**
 * RunCalnd — 用 Bun 寫的終端機日曆：月曆、待辦事項、大字時鐘、世界時鐘
 *
 * 用法：RunCalnd [YYYY-MM-DD | YYYY-MM]
 *
 * 畫面有三個區塊，Tab / Shift-Tab 切換焦點：
 *   月曆      ← → ↑ ↓ / h l k j 前後一天 / 一週   PgUp PgDn / [ ] 上下個月   { } 前後一年
 *             Enter 到這天的待辦   a 在這天新增待辦
 *   待辦事項  ↑↓ 選取  空白 / Enter 完成 / 取消完成  a 新增  e 編輯  d 刪除  K J 上下移動
 *             （← → 仍然可以換日期）
 *   世界時鐘  ↑↓ 選取：大字時鐘會顯示指標所在地點的時間
 *             Enter 設為指標地點（固定顯示；再按一次取消）  a 新增時區（Tab 補全）  d 移除  K J 上下移動
 * 全域      t 回到今天  g 跳至日期  ? 說明  q / Ctrl-Q 離開
 * 滑鼠      點日期選取、雙擊新增待辦、點 ☐ 勾選、滑過世界時鐘的城市就顯示那裡的時間、滾輪換月份
 *
 * 待辦事項存在 ~/.config/runcalnd/todos.json，時區設定存在 ~/.config/runcalnd/config.json。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { isEn, L as tr, MONTH_EN, plural, WEEK_EN, WEEK_ZH } from "../RunCode/i18n";
import { BG, FG, THEMES, type Theme } from "../RunCode/themes";

const VERSION = "0.1.0";
const MESSAGE_MS = 5000;
const DOUBLE_CLICK_MS = 450;

// ────────────────────────────── 設定與資料檔 ──────────────────────────────

const THEME_PATH = join(homedir(), ".config", "runcode", "config.json"); // 和 RunCode / RunOS 共用佈景主題
const DATA_DIR = join(homedir(), ".config", "runcalnd");
const TODO_PATH = join(DATA_DIR, "todos.json");
const CONFIG_PATH = join(DATA_DIR, "config.json");

function readJSON<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

/** 先寫到暫存檔再改名，避免寫到一半當掉時資料毀損 */
function writeJSON(path: string, data: unknown) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = path + ".tmp";
    writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
    renameSync(tmp, path);
  } catch (e) {
    setMessage(tr(`無法儲存：${(e as Error).message}`, `Couldn't save: ${(e as Error).message}`));
  }
}

function readTheme(): Theme {
  const name = readJSON<{ theme?: string }>(THEME_PATH, {}).theme;
  return THEMES.find((t) => t.name === name) ?? THEMES[0]!;
}

let theme = readTheme();

// ────────────────────────────── 文字與顏色工具 ──────────────────────────────

const strW = (s: string) => Bun.stringWidth(s);

function cut(s: string, width: number) {
  if (width <= 0) return "";
  if (strW(s) <= width) return s;
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = strW(ch);
    if (w + cw > width) break;
    out += ch;
    w += cw;
  }
  return out;
}

const ell = (s: string, width: number) => (strW(s) <= width ? s : cut(s, width - 1) + "…");
const padR = (s: string, width: number) => s + " ".repeat(Math.max(0, width - strW(s)));
const padL = (s: string, width: number) => " ".repeat(Math.max(0, width - strW(s))) + s;
const center = (s: string, width: number) => {
  const gap = Math.max(0, width - strW(s));
  return " ".repeat(Math.floor(gap / 2)) + s + " ".repeat(Math.ceil(gap / 2));
};
const pad2 = (n: number) => String(n).padStart(2, "0");

const hx = (c: string | number) => (typeof c === "number" ? c : parseInt(c.slice(1), 16));

function mix(a: string | number, b: string | number, t: number) {
  const x = hx(a);
  const y = hx(b);
  const ch = (s: number) => Math.round(((x >> s) & 255) * (1 - t) + ((y >> s) & 255) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/** 一列畫面：依序加上有顏色的文字，最後補滿背景色 */
class Row {
  s = "";
  w = 0;
  constructor(public width: number) {}
  add(text: string, fg: string | number, bg: string | number, bold = false, under = false) {
    const t = cut(text, this.width - this.w);
    if (!t) return this;
    this.s += "\x1b[0m" + (bold ? "\x1b[1m" : "") + (under ? "\x1b[4m" : "") + FG(fg) + BG(bg) + t;
    this.w += strW(t);
    return this;
  }
  to(x: number, bg: string | number) {
    if (x > this.w) this.add(" ".repeat(x - this.w), 0, bg);
    return this;
  }
  pad(bg: string | number) {
    if (this.w < this.width) this.s += "\x1b[0m" + BG(bg) + " ".repeat(this.width - this.w);
    this.w = this.width;
    return this.s + "\x1b[0m";
  }
}

// ────────────────────────────── 日期工具 ──────────────────────────────

interface YMD {
  y: number;
  m: number; // 1–12
  d: number;
}

const WEEK = isEn() ? WEEK_EN : [...WEEK_ZH];
const WEEK_FULL = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_FULL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const dateKey = (a: YMD) => `${a.y}-${pad2(a.m)}-${pad2(a.d)}`;
const sameDay = (a: YMD, b: YMD) => a.y === b.y && a.m === b.m && a.d === b.d;
const daysIn = (y: number, m: number) => new Date(y, m, 0).getDate();
const toDate = (a: YMD) => new Date(a.y, a.m - 1, a.d, 12); // 用中午，避開日光節約時間切換
const fromDate = (dt: Date): YMD => ({ y: dt.getFullYear(), m: dt.getMonth() + 1, d: dt.getDate() });
const addDays = (a: YMD, n: number) => fromDate(new Date(a.y, a.m - 1, a.d + n, 12));
const weekday = (a: YMD) => toDate(a).getDay();
const today = () => fromDate(new Date());
const dayDiff = (a: YMD, b: YMD) => Math.round((toDate(b).getTime() - toDate(a).getTime()) / 86_400_000);

function addMonths(a: YMD, n: number): YMD {
  const t = a.y * 12 + (a.m - 1) + n;
  const y = Math.floor(t / 12);
  const m = (t % 12) + 1;
  return { y, m, d: Math.min(a.d, daysIn(y, m)) };
}

/** 解析使用者輸入的日期：YYYY-MM-DD、YYYY-MM、MM-DD、今天 / 明天 / 昨天、+3 / -7（幾天後 / 前） */
function parseDate(s: string, base: YMD): YMD | null {
  s = s.trim().replace(/[/.年月]/g, "-").replace(/日$/, "");
  const rel: Record<string, number> = { 今天: 0, 明天: 1, 後天: 2, 昨天: -1, 前天: -2, today: 0, tomorrow: 1, yesterday: -1 };
  if (s.toLowerCase() in rel) return addDays(today(), rel[s.toLowerCase()]!);
  let m = s.match(/^([+-]\d+)$/);
  if (m) return addDays(base, Number(m[1]));
  m = s.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = m[3] ? Number(m[3]) : 1;
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn(y, mo)) return { y, m: mo, d };
    return null;
  }
  m = s.match(/^(\d{1,2})-(\d{1,2})$/);
  if (m) {
    const mo = Number(m[1]);
    const d = Number(m[2]);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= daysIn(base.y, mo)) return { y: base.y, m: mo, d };
  }
  return null;
}

/** 短的日期標籤：12/21（一）今天；不是今年時加上年份 */
const shortLabel = (a: YMD) => {
  const diff = dayDiff(today(), a);
  const rel = ((isEn() ? { 0: " today", 1: " tomorrow", [-1]: " yesterday" } : { 0: " 今天", 1: " 明天", [-1]: " 昨天" }) as Record<number, string>)[diff] ?? "";
  return tr(`${a.y === today().y ? "" : a.y + "/"}${a.m}/${a.d}（${WEEK[weekday(a)]}）${rel}`, `${WEEK[weekday(a)]} ${a.m}/${a.d}${a.y === today().y ? "" : "/" + a.y}${rel}`);
};

const dayLabel = (a: YMD) => {
  const diff = dayDiff(today(), a);
  const rel = ((isEn() ? { 0: "today", 1: "tomorrow", [-1]: "yesterday" } : { 0: "今天", 1: "明天", 2: "後天", [-1]: "昨天", [-2]: "前天" }) as Record<number, string>)[diff];
  return tr(`${a.m}月${a.d}日（週${WEEK[weekday(a)]}）${rel ? " · " + rel : ""}`, `${WEEK[weekday(a)]}, ${MONTH_EN[a.m - 1]} ${a.d}${rel ? " · " + rel : ""}`);
};

// ────────────────────────────── 時區 ──────────────────────────────

interface Zone {
  name: string;
  zone: string;
}

const CITIES: (Zone & { en: string })[] = [
  { name: "台北", en: "Taipei", zone: "Asia/Taipei" },
  { name: "東京", en: "Tokyo", zone: "Asia/Tokyo" },
  { name: "首爾", en: "Seoul", zone: "Asia/Seoul" },
  { name: "上海", en: "Shanghai", zone: "Asia/Shanghai" },
  { name: "北京", en: "Beijing", zone: "Asia/Shanghai" },
  { name: "香港", en: "Hong Kong", zone: "Asia/Hong_Kong" },
  { name: "新加坡", en: "Singapore", zone: "Asia/Singapore" },
  { name: "曼谷", en: "Bangkok", zone: "Asia/Bangkok" },
  { name: "胡志明市", en: "Ho Chi Minh", zone: "Asia/Ho_Chi_Minh" },
  { name: "雅加達", en: "Jakarta", zone: "Asia/Jakarta" },
  { name: "馬尼拉", en: "Manila", zone: "Asia/Manila" },
  { name: "吉隆坡", en: "Kuala Lumpur", zone: "Asia/Kuala_Lumpur" },
  { name: "新德里", en: "New Delhi", zone: "Asia/Kolkata" },
  { name: "杜拜", en: "Dubai", zone: "Asia/Dubai" },
  { name: "莫斯科", en: "Moscow", zone: "Europe/Moscow" },
  { name: "伊斯坦堡", en: "Istanbul", zone: "Europe/Istanbul" },
  { name: "開羅", en: "Cairo", zone: "Africa/Cairo" },
  { name: "約翰尼斯堡", en: "Johannesburg", zone: "Africa/Johannesburg" },
  { name: "倫敦", en: "London", zone: "Europe/London" },
  { name: "巴黎", en: "Paris", zone: "Europe/Paris" },
  { name: "柏林", en: "Berlin", zone: "Europe/Berlin" },
  { name: "羅馬", en: "Rome", zone: "Europe/Rome" },
  { name: "馬德里", en: "Madrid", zone: "Europe/Madrid" },
  { name: "阿姆斯特丹", en: "Amsterdam", zone: "Europe/Amsterdam" },
  { name: "紐約", en: "New York", zone: "America/New_York" },
  { name: "多倫多", en: "Toronto", zone: "America/Toronto" },
  { name: "芝加哥", en: "Chicago", zone: "America/Chicago" },
  { name: "丹佛", en: "Denver", zone: "America/Denver" },
  { name: "洛杉磯", en: "Los Angeles", zone: "America/Los_Angeles" },
  { name: "舊金山", en: "San Francisco", zone: "America/Los_Angeles" },
  { name: "西雅圖", en: "Seattle", zone: "America/Los_Angeles" },
  { name: "溫哥華", en: "Vancouver", zone: "America/Vancouver" },
  { name: "安克拉治", en: "Anchorage", zone: "America/Anchorage" },
  { name: "檀香山", en: "Honolulu", zone: "Pacific/Honolulu" },
  { name: "墨西哥城", en: "Mexico City", zone: "America/Mexico_City" },
  { name: "聖保羅", en: "Sao Paulo", zone: "America/Sao_Paulo" },
  { name: "布宜諾斯艾利斯", en: "Buenos Aires", zone: "America/Argentina/Buenos_Aires" },
  { name: "雪梨", en: "Sydney", zone: "Australia/Sydney" },
  { name: "墨爾本", en: "Melbourne", zone: "Australia/Melbourne" },
  { name: "伯斯", en: "Perth", zone: "Australia/Perth" },
  { name: "奧克蘭", en: "Auckland", zone: "Pacific/Auckland" },
  { name: "UTC", en: "UTC", zone: "UTC" },
];

const LOCAL_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const LOCAL_NAME = CITIES.find((c) => c.zone === LOCAL_ZONE)?.name ?? zoneShortName(LOCAL_ZONE);

/** 城市的顯示名稱：英文介面用英文名 */
function zn(z: Zone) {
  if (!isEn()) return z.name;
  return CITIES.find((c) => c.name === z.name)?.en ?? z.name;
}

const WHY_EN: Record<string, string> = { 本地: "local", 滑鼠指標: "under the pointer", 指標地點: "pinned", 游標所在: "selected" };

function zoneShortName(zone: string) {
  return zone.split("/").pop()!.replace(/_/g, " ");
}

function validZone(zone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

const ALL_ZONES: string[] = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return [...new Set(CITIES.map((c) => c.zone))];
  }
})();

interface ZoneTime {
  y: number;
  m: number;
  d: number;
  h: number;
  mi: number;
  s: number;
  wd: number;
  offset: number; // 相對 UTC 的分鐘數
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
const WD_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function zoneTime(zone: string, now: Date): ZoneTime {
  let f = fmtCache.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      weekday: "short",
      timeZoneName: "shortOffset",
    });
    fmtCache.set(zone, f);
  }
  const p: Record<string, string> = {};
  for (const part of f.formatToParts(now)) p[part.type] = part.value;
  const om = (p.timeZoneName ?? "GMT").match(/GMT([+-])(\d+)(?::(\d+))?/);
  const offset = om ? (om[1] === "-" ? -1 : 1) * (Number(om[2]) * 60 + Number(om[3] ?? 0)) : 0;
  return {
    y: Number(p.year),
    m: Number(p.month),
    d: Number(p.day),
    h: Number(p.hour) % 24,
    mi: Number(p.minute),
    s: Number(p.second),
    wd: WD_EN.indexOf(p.weekday ?? "Sun"),
    offset,
  };
}

/** 「台北 UTC+8」；時區本身就是 UTC 時只顯示一次，不會變成「UTC UTC」 */
const zoneLabel = (name: string, offset: number) => (name === utcText(offset) ? name : `${name} ${utcText(offset)}`);

const utcText = (offset: number) => {
  if (offset === 0) return "UTC";
  const a = Math.abs(offset);
  return `UTC${offset < 0 ? "−" : "+"}${Math.floor(a / 60)}${a % 60 ? ":" + pad2(a % 60) : ""}`;
};

function diffText(offset: number, localOffset: number) {
  const d = offset - localOffset;
  if (d === 0) return tr("和本地相同", "same as local");
  const a = Math.abs(d);
  const h = Math.floor(a / 60);
  const m = a % 60;
  return tr(`比本地${d > 0 ? "快" : "慢"} ${h ? h + " 小時" : ""}${m ? (h ? " " : "") + m + " 分" : ""}`, `${h ? h + "h" : ""}${m ? (h ? " " : "") + m + "m" : ""} ${d > 0 ? "ahead of" : "behind"} local`);
}

function relDay(zt: ZoneTime, lt: ZoneTime) {
  const diff = dayDiff({ y: lt.y, m: lt.m, d: lt.d }, { y: zt.y, m: zt.m, d: zt.d });
  return diff === 0 ? tr("今天", "today") : diff === 1 ? tr("明天", "tmrw") : diff === -1 ? tr("昨天", "yest.") : diff > 0 ? tr(`+${diff} 天`, `+${diff}d`) : tr(`${diff} 天`, `${diff}d`);
}

/** 找城市或時區：完全相同的名稱優先，否則唯一的部分符合 */
function zoneCandidates(input: string): Zone[] {
  const q = input.trim().toLowerCase();
  if (!q) return CITIES.map(({ name, zone }) => ({ name, zone }));
  const out: Zone[] = [];
  const seen = new Set<string>();
  const push = (z: Zone) => {
    const k = z.name + "|" + z.zone;
    if (!seen.has(k)) seen.add(k), out.push(z);
  };
  for (const c of CITIES) if (c.name.toLowerCase().includes(q) || c.en.toLowerCase().includes(q)) push({ name: c.name, zone: c.zone });
  for (const z of ALL_ZONES) if (z.toLowerCase().includes(q.replace(/ /g, "_"))) push({ name: CITIES.find((c) => c.zone === z)?.name ?? zoneShortName(z), zone: z });
  return out;
}

function resolveZone(input: string): Zone | null {
  const q = input.trim();
  if (!q) return null;
  const lq = q.toLowerCase();
  const exact = CITIES.find((c) => c.name === q || c.en.toLowerCase() === lq);
  if (exact) return { name: exact.name, zone: exact.zone };
  const z = ALL_ZONES.find((z) => z.toLowerCase() === lq) ?? (validZone(q) ? q : null);
  if (z) return { name: CITIES.find((c) => c.zone === z)?.name ?? zoneShortName(z), zone: z };
  const c = zoneCandidates(q);
  return c.length === 1 ? c[0]! : null;
}

// ────────────────────────────── 狀態 ──────────────────────────────

interface Todo {
  text: string;
  done: boolean;
}

interface Config {
  zones: Zone[];
  pinned: Zone | null; // 指標地點：大字時鐘固定顯示這裡的時間（null = 本地）
}

const DEFAULT_ZONES = ["東京", "倫敦", "巴黎", "紐約", "洛杉磯", "雪梨"]
  .filter((n) => n !== LOCAL_NAME)
  .map((n) => CITIES.find((c) => c.name === n)!)
  .map(({ name, zone }) => ({ name, zone }));

const cfg: Config = (() => {
  const raw = readJSON<Partial<Config>>(CONFIG_PATH, {});
  const zones = Array.isArray(raw.zones) ? raw.zones.filter((z) => z && typeof z.name === "string" && validZone(z.zone)) : DEFAULT_ZONES;
  const pinned = raw.pinned && validZone(raw.pinned.zone) ? raw.pinned : null;
  return { zones, pinned };
})();

let todos: Record<string, Todo[]> = readJSON(TODO_PATH, {});

type Focus = "cal" | "todo" | "zones";
const FOCUS_ORDER: Focus[] = ["cal", "todo", "zones"];
const FOCUS_NAMES: Record<Focus, string> = { cal: tr("月曆", "Calendar"), todo: tr("待辦事項", "To-dos"), zones: tr("世界時鐘", "World clock") };

let sel: YMD = today();
let focus: Focus = "cal";
let todoSel = 0;
let zoneSel = 0;
let hoverZone: number | null = null; // 滑鼠指標所在的城市
let message = "";
let messageTime = 0;
let helpOpen = false;

interface Prompt {
  label: string;
  value: string;
  pos: number;
  hint: string;
  raw?: boolean; // y/n 確認
  onKey?: (k: Key) => void;
  onTab?: (p: Prompt) => void;
  onDone: (v: string | null) => void;
}
let prompt: Prompt | null = null;

// 滑鼠點擊範圍（每次繪製時更新）
let calHits: { x0: number; x1: number; y: number; day: YMD }[] = [];
let navHits: { x0: number; x1: number; y: number; delta: number }[] = [];
let todoHits: { y: number; x0: number; idx: number; boxX1: number }[] = [];
let zoneHits: { y: number; x0: number; x1: number; idx: number }[] = [];
let panelHits: { x0: number; x1: number; y0: number; y1: number; focus: Focus }[] = [];
let lastClick = { t: 0, key: "" };

function setMessage(m: string) {
  message = m;
  messageTime = Date.now();
}

const todosOf = (a: YMD) => todos[dateKey(a)] ?? [];

function saveTodos() {
  for (const k of Object.keys(todos)) if (!todos[k]!.length) delete todos[k];
  writeJSON(TODO_PATH, todos);
}

const saveConfig = () => writeJSON(CONFIG_PATH, cfg);

function selectDate(a: YMD) {
  if (!sameDay(a, sel)) todoSel = 0;
  sel = a;
}

// ────────────────────────────── 操作 ──────────────────────────────

function openPrompt(p: Omit<Prompt, "value" | "pos"> & { value?: string }) {
  const value = p.value ?? "";
  prompt = { ...p, value, pos: value.length };
}

function confirm(label: string, onYes: () => void) {
  openPrompt({
    label,
    hint: tr("  (y) 確定  (n / Esc) 取消", "  (y) Yes  (n / Esc) Cancel"),
    raw: true,
    onKey: (k) => {
      const c = k.name === "text" ? k.text! : k.name;
      if (c === "y" || c === "Y") {
        prompt = null;
        onYes();
      } else if (["n", "N", "esc", "ctrl-c", "q", "enter"].includes(c)) {
        prompt = null;
        setMessage(tr("已取消", "Cancelled"));
      }
    },
    onDone: () => {},
  });
}

function addTodo(day: YMD = sel) {
  openPrompt({
    label: tr(`新增待辦（${dayLabel(day)}）：`, `New to-do (${dayLabel(day)}): `),
    hint: tr("  Enter 新增　Esc 取消", "  Enter add   Esc cancel"),
    onDone: (v) => {
      if (!v?.trim()) return;
      const list = (todos[dateKey(day)] ??= []);
      list.push({ text: v.trim(), done: false });
      saveTodos();
      selectDate(day);
      todoSel = list.length - 1;
      setMessage(tr(`已新增待辦到 ${dayLabel(day)}`, `Added a to-do on ${dayLabel(day)}`));
    },
  });
}

function editTodo() {
  const list = todosOf(sel);
  const it = list[todoSel];
  if (!it) return;
  openPrompt({
    label: tr("編輯待辦：", "Edit to-do: "),
    value: it.text,
    hint: tr("  Enter 確定　Esc 取消", "  Enter save   Esc cancel"),
    onDone: (v) => {
      if (!v?.trim() || v.trim() === it.text) return;
      it.text = v.trim();
      saveTodos();
      setMessage(tr("已更新待辦", "To-do updated"));
    },
  });
}

function toggleTodo(idx = todoSel) {
  const it = todosOf(sel)[idx];
  if (!it) return;
  it.done = !it.done;
  saveTodos();
  setMessage(it.done ? tr(`完成：${it.text}`, `Done: ${it.text}`) : tr(`取消完成：${it.text}`, `Not done: ${it.text}`));
}

function deleteTodo() {
  const list = todosOf(sel);
  const it = list[todoSel];
  if (!it) return;
  confirm(tr(`刪除待辦「${ell(it.text, 30)}」？`, `Delete to-do "${ell(it.text, 30)}"?`), () => {
    list.splice(todoSel, 1);
    todos[dateKey(sel)] = list;
    saveTodos();
    todoSel = Math.max(0, Math.min(todoSel, list.length - 1));
    setMessage(tr("已刪除待辦", "To-do deleted"));
  });
}

function moveTodo(d: number) {
  const list = todosOf(sel);
  const j = todoSel + d;
  if (!list[todoSel] || j < 0 || j >= list.length) return;
  [list[todoSel], list[j]] = [list[j]!, list[todoSel]!];
  todoSel = j;
  saveTodos();
}

function gotoPrompt() {
  openPrompt({
    label: tr("跳至日期：", "Go to date: "),
    hint: tr("  YYYY-MM-DD、YYYY-MM、MM-DD、今天、明天、+7、-30", "  YYYY-MM-DD, YYYY-MM, MM-DD, today, tomorrow, +7, -30"),
    onDone: (v) => {
      if (!v) return;
      const d = parseDate(v, sel);
      if (!d) return setMessage(tr(`看不懂的日期：${v}`, `Can't understand the date: ${v}`));
      selectDate(d);
      setMessage(tr(`跳到 ${d.y} 年 ${dayLabel(d)}`, `Went to ${dayLabel(d)}, ${d.y}`));
    },
  });
}

function addZone() {
  let cycle: { base: string; list: Zone[]; i: number } | null = null;
  openPrompt({
    label: tr("新增時區：", "Add time zone: "),
    hint: tr("  城市（台北、Tokyo）或時區（Europe/Paris），Tab 補全", "  city (Tokyo, 台北) or zone (Europe/Paris), Tab completes"),
    onTab: (p) => {
      // 第一次按 Tab 列出符合的，再按就輪流換下一個
      if (!cycle || zn(cycle.list[cycle.i] ?? { name: "", zone: "" }) !== p.value) {
        const list = zoneCandidates(p.value);
        if (!list.length) return setMessage(tr(`沒有符合「${p.value}」的城市或時區`, `No city or time zone matches "${p.value}"`));
        cycle = { base: p.value, list, i: -1 };
      }
      cycle.i = (cycle.i + 1) % cycle.list.length;
      const z = cycle.list[cycle.i]!;
      p.value = zn(z);
      p.pos = p.value.length;
      const others = cycle.list.slice(0, 6).map((x) => zn(x) + (zn(x) === zoneShortName(x.zone) ? "" : `(${x.zone})`));
      setMessage(tr(`${cycle.i + 1}/${cycle.list.length}：${z.name} ${z.zone}　${cycle.list.length > 1 ? "其他：" + others.join("、") : ""}`, `${cycle.i + 1}/${cycle.list.length}: ${zn(z)} ${z.zone}   ${cycle.list.length > 1 ? "others: " + others.join(", ") : ""}`));
    },
    onDone: (v) => {
      if (!v) return;
      const z = cycle?.list.find((x) => zn(x) === v) ?? resolveZone(v);
      if (!z) {
        const c = zoneCandidates(v);
        return setMessage(c.length ? tr(`「${v}」符合 ${c.length} 個，請按 Tab 選一個`, `"${v}" matches ${c.length}; press Tab to pick one`) : tr(`找不到「${v}」這個城市或時區`, `No city or time zone called "${v}"`));
      }
      if (cfg.zones.some((x) => x.name === z.name && x.zone === z.zone)) return setMessage(tr(`${z.name} 已經在清單裡了`, `${zn(z)} is already in the list`));
      cfg.zones.push(z);
      zoneSel = cfg.zones.length - 1;
      saveConfig();
      setMessage(tr(`已新增 ${z.name}（${z.zone}）`, `Added ${zn(z)} (${z.zone})`));
    },
  });
}

function removeZone() {
  const z = cfg.zones[zoneSel];
  if (!z) return;
  confirm(tr(`移除時區「${z.name}」？`, `Remove time zone "${zn(z)}"?`), () => {
    cfg.zones.splice(zoneSel, 1);
    if (cfg.pinned && cfg.pinned.name === z.name && cfg.pinned.zone === z.zone) cfg.pinned = null;
    zoneSel = Math.max(0, Math.min(zoneSel, cfg.zones.length - 1));
    saveConfig();
    setMessage(tr(`已移除 ${z.name}`, `Removed ${zn(z)}`));
  });
}

function moveZone(d: number) {
  const j = zoneSel + d;
  if (!cfg.zones[zoneSel] || j < 0 || j >= cfg.zones.length) return;
  [cfg.zones[zoneSel], cfg.zones[j]] = [cfg.zones[j]!, cfg.zones[zoneSel]!];
  zoneSel = j;
  saveConfig();
}

const isPinned = (z: Zone) => !!cfg.pinned && cfg.pinned.name === z.name && cfg.pinned.zone === z.zone;

function togglePin(idx = zoneSel) {
  const z = cfg.zones[idx];
  if (!z) return;
  if (isPinned(z)) {
    cfg.pinned = null;
    setMessage(tr("取消指標地點：大字時鐘顯示本地時間", "Unpinned: the big clock shows local time"));
  } else {
    cfg.pinned = { ...z };
    setMessage(tr(`指標地點設為 ${z.name}：大字時鐘固定顯示這裡的時間`, `Pinned ${zn(z)}: the big clock now shows its time`));
  }
  saveConfig();
}

/** 大字時鐘要顯示的地點：滑鼠指標 → 世界時鐘的游標 → 固定的指標地點 → 本地 */
function clockZone(): { z: Zone; why: string } {
  if (hoverZone !== null && cfg.zones[hoverZone]) return { z: cfg.zones[hoverZone]!, why: "滑鼠指標" };
  if (focus === "zones" && cfg.zones[zoneSel]) return { z: cfg.zones[zoneSel]!, why: isPinned(cfg.zones[zoneSel]!) ? "指標地點" : "游標所在" };
  if (cfg.pinned) return { z: cfg.pinned, why: "指標地點" };
  return { z: { name: LOCAL_NAME, zone: LOCAL_ZONE }, why: "本地" };
}

// ────────────────────────────── 繪製 ──────────────────────────────

/** 3×5 點陣數字，大字時鐘用 */
const DIGITS: Record<string, string[]> = {
  "0": ["###", "#.#", "#.#", "#.#", "###"],
  "1": [".#.", "##.", ".#.", ".#.", "###"],
  "2": ["###", "..#", "###", "#..", "###"],
  "3": ["###", "..#", "###", "..#", "###"],
  "4": ["#.#", "#.#", "###", "..#", "..#"],
  "5": ["###", "#..", "###", "..#", "###"],
  "6": ["###", "#..", "###", "#.#", "###"],
  "7": ["###", "..#", "..#", "..#", "..#"],
  "8": ["###", "#.#", "###", "#.#", "###"],
  "9": ["###", "#.#", "###", "..#", "###"],
  ":": [".", "#", ".", "#", "."],
  " ": [".", ".", ".", ".", "."],
};

function bigText(text: string, px: number) {
  const glyphs = [...text].map((c) => DIGITS[c] ?? DIGITS[" "]!);
  const width = glyphs.reduce((a, g) => a + (g[0]!.length + 1) * px, -px);
  return { glyphs, width };
}

function layout() {
  const rows = process.stdout.rows || 24;
  const cols = process.stdout.columns || 80;
  const wide = cols >= 96 && rows >= 22;
  const leftW = wide ? 40 : cols;
  return { rows, cols, wide, leftW, rightW: wide ? cols - leftW - 1 : cols, bodyH: rows - 3 };
}

type L = ReturnType<typeof layout>;

function panelTitle(W: number, title: string, f: Focus | null, t: Theme, extra = "") {
  const on = f !== null && focus === f && !prompt;
  const bg = t.editorBg;
  return new Row(W)
    .add(on ? " ▍" : "  ", t.accent, bg)
    .add(title, on ? t.accent : t.editorFg, bg, true)
    .add(extra ? "  " + extra : "", t.hint, bg)
    .pad(bg);
}

/** 月曆：回傳各列；x0 / y0 是畫面位置，用來記錄滑鼠點擊範圍 */
function calendarLines(W: number, x0: number, y0: number, t: Theme, spacious: boolean): string[] {
  const bg = t.editorBg;
  const lines: string[] = [];
  const now = today();
  const first: YMD = { y: sel.y, m: sel.m, d: 1 };
  const start = addDays(first, -weekday(first));
  const cw = 5;
  const gridW = cw * 7;
  const gx = Math.max(1, Math.floor((W - gridW) / 2));

  // 標題列：‹ 2026 年 12 月 ›
  const title = tr(`${sel.y} 年 ${sel.m} 月`, `${MONTH_FULL[sel.m - 1]} ${sel.y}`);
  const head = new Row(W).to(gx, bg).add(" ‹ ", t.hint, bg, true);
  const prevX = x0 + gx;
  head.add(center(title, gridW - 6), focus === "cal" && !prompt ? t.accent : t.editorFg, bg, true);
  const nextX = x0 + head.w;
  head.add(" › ", t.hint, bg, true);
  navHits.push({ x0: prevX, x1: prevX + 3, y: y0, delta: -1 }, { x0: nextX, x1: nextX + 3, y: y0, delta: 1 });
  lines.push(head.pad(bg));

  // 星期
  const wk = new Row(W).to(gx, bg);
  for (let i = 0; i < 7; i++) {
    const c = i === 0 ? t.ansi[1]! : i === 6 ? t.ansi[6]! : t.hint;
    wk.add(center(WEEK[i]!, cw), c, bg, true);
  }
  lines.push(wk.pad(bg));
  if (spacious) lines.push(new Row(W).pad(bg));

  for (let w = 0; w < 6; w++) {
    const row = new Row(W).to(gx, bg);
    for (let i = 0; i < 7; i++) {
      const day = addDays(start, w * 7 + i);
      const inMonth = day.m === sel.m;
      const isToday = sameDay(day, now);
      const isSel = sameDay(day, sel);
      const list = todosOf(day);
      const open = list.filter((x) => !x.done).length;
      let fg: string | number = i === 0 ? t.ansi[1]! : i === 6 ? t.ansi[6]! : t.editorFg;
      if (!inMonth) fg = mix(bg, fg, 0.35);
      let cbg: string | number = bg;
      if (isSel) cbg = focus === "cal" ? t.selection : mix(bg, t.selection, 0.6);
      if (isToday) {
        cbg = isSel ? mix(t.accent, "#ffffff", 0.15) : t.accent;
        fg = t.accentFg;
      }
      const mark = list.length ? (open ? "•" : "✓") : " ";
      const markFg = isToday ? t.accentFg : open ? t.modified : t.hint;
      const sx = x0 + row.w;
      row.add(" " + padL(String(day.d), 2), fg, cbg, isToday || isSel).add(mark, markFg, cbg, true).add(" ", fg, cbg);
      calHits.push({ x0: sx, x1: sx + cw, y: y0 + lines.length, day });
    }
    lines.push(row.pad(bg));
    if (spacious && w < 5) lines.push(new Row(W).pad(bg));
  }
  return lines;
}

function todoLines(W: number, H: number, x0: number, y0: number, t: Theme): string[] {
  const bg = t.editorBg;
  const list = todosOf(sel);
  const open = list.filter((x) => !x.done).length;
  const lines = [panelTitle(W, tr("待辦事項", "To-dos"), "todo", t, `${shortLabel(sel)}${list.length ? ` · ${open ? tr(open + " 項待辦", plural(open, "open", "open")) : tr("全部完成", "all done")}` : ""}`)];
  todoSel = Math.max(0, Math.min(todoSel, list.length - 1));
  if (!list.length) {
    lines.push(new Row(W).add(tr("    這天沒有待辦事項，按 a 新增", "    No to-dos on this day; press a to add one"), t.hint, bg).pad(bg));
  }
  // 太多時捲動，讓選取的那一個看得到
  const room = Math.max(1, H - 1 - 4);
  const topIdx = Math.max(0, Math.min(todoSel - room + 1, list.length - room));
  list.slice(topIdx, topIdx + room).forEach((it, k) => {
    const i = topIdx + k;
    const cur = focus === "todo" && i === todoSel && !prompt;
    const rbg = cur ? t.selection : bg;
    const row = new Row(W).add("  ", t.hint, bg);
    const boxX = x0 + row.w;
    row.add(it.done ? "☑" : "☐", it.done ? t.ansi[2]! : t.modified, rbg, true).add(" ", 0, rbg);
    row.add(ell(it.text, W - row.w - 2), it.done ? t.hint : t.editorFg, rbg, cur);
    todoHits.push({ y: y0 + lines.length, x0: x0, idx: i, boxX1: boxX + 2 });
    lines.push(row.pad(rbg));
  });
  if (list.length > room) lines.push(new Row(W).add(tr(`    …共 ${list.length} 項`, `    …${list.length} in total`), t.hint, bg).pad(bg));

  // 接下來的待辦（不含選取的日期）
  const upcoming: { day: YMD; text: string }[] = [];
  const base = today();
  for (let i = 0; i <= 30 && upcoming.length < 20; i++) {
    const day = addDays(base, i);
    if (sameDay(day, sel)) continue;
    for (const it of todosOf(day)) if (!it.done) upcoming.push({ day, text: it.text });
  }
  const left = H - lines.length;
  if (upcoming.length && left >= 3) {
    lines.push(new Row(W).pad(bg));
    lines.push(new Row(W).add(tr("  接下來 30 天", "  Next 30 days"), t.hint, bg, true).pad(bg));
    for (const u of upcoming.slice(0, H - lines.length)) {
      const diff = dayDiff(base, u.day);
      const when = diff === 0 ? tr("今天", "today") : diff === 1 ? tr("明天", "tmrw") : `${u.day.m}/${u.day.d}`;
      lines.push(new Row(W).add("  " + padR(when, 6), diff <= 1 ? t.modified : t.hint, bg).add(ell(u.text, W - 9), t.editorFg, bg).pad(bg));
    }
  }
  return lines.slice(0, H);
}

function clockLines(W: number, t: Theme, now: Date): string[] {
  const bg = t.editorBg;
  const { z, why } = clockZone();
  const zt = zoneTime(z.zone, now);
  const lt = zoneTime(LOCAL_ZONE, now);
  const lines: string[] = [];
  const blink = zt.s % 2 === 0 ? ":" : " ";
  const text = `${pad2(zt.h)}${blink}${pad2(zt.mi)}${blink}${pad2(zt.s)}`;
  const px = W >= 64 ? 2 : 1;
  const { glyphs, width } = bigText(text, px);
  lines.push(new Row(W).pad(bg));
  if (width + 2 <= W) {
    const lx = Math.floor((W - width) / 2);
    const day = zt.h >= 6 && zt.h < 18;
    const c1 = day ? t.accent : t.ansi[5]!;
    const c2 = day ? t.ansi[6]! : t.ansi[4]!;
    for (let r = 0; r < 5; r++) {
      const row = new Row(W).to(lx, bg);
      for (const g of glyphs) {
        for (const ch of g[r]!) {
          const color = mix(c1, c2, (row.w - lx) / Math.max(1, width));
          if (ch === "#") row.add(" ".repeat(px), color, color);
          else row.add(" ".repeat(px), 0, bg);
        }
        row.add(" ".repeat(px), 0, bg);
      }
      lines.push(row.pad(bg));
    }
  } else {
    lines.push(new Row(W).add(center(`${pad2(zt.h)}:${pad2(zt.mi)}:${pad2(zt.s)}`, W), t.accent, bg, true).pad(bg));
  }
  lines.push(new Row(W).pad(bg));
  const date = tr(`${zt.y} 年 ${zt.m} 月 ${zt.d} 日　星期${WEEK[zt.wd]}`, `${WEEK_FULL[zt.wd]}, ${MONTH_FULL[zt.m - 1]} ${zt.d}, ${zt.y}`);
  lines.push(new Row(W).add(center(date, W), t.editorFg, bg, true).pad(bg));
  const where =
    why === "本地"
      ? tr(`◉ ${z.name}（本地時間）· ${utcText(zt.offset)}`, `◉ ${zn(z)} (local time) · ${utcText(zt.offset)}`)
      : tr(`◉ ${z.name}（${why}）· ${utcText(zt.offset)} · ${diffText(zt.offset, lt.offset)}${relDay(zt, lt) !== "今天" ? " · 本地的" + relDay(zt, lt) : ""}`, `◉ ${zn(z)} (${WHY_EN[why] ?? why}) · ${utcText(zt.offset)} · ${diffText(zt.offset, lt.offset)}${relDay(zt, lt) !== "today" ? " · local " + relDay(zt, lt) : ""}`);
  lines.push(new Row(W).add(center(where, W), why === "本地" ? t.hint : t.modified, bg).pad(bg));
  return lines;
}

function period(h: number) {
  if (isEn()) return h < 5 ? "late night" : h < 8 ? "early morning" : h < 12 ? "morning" : h < 13 ? "noon" : h < 17 ? "afternoon" : h < 19 ? "evening" : h < 23 ? "night" : "late night";
  return h < 5 ? "深夜" : h < 8 ? "清晨" : h < 11 ? "上午" : h < 13 ? "中午" : h < 17 ? "下午" : h < 19 ? "傍晚" : h < 23 ? "晚上" : "深夜";
}

/** 世界時鐘：每個城市一列，寬的時候加上 24 小時時間軸（以本地的今天為準） */
function zoneLines(W: number, H: number, x0: number, y0: number, t: Theme, now: Date): string[] {
  const bg = t.editorBg;
  const lt = zoneTime(LOCAL_ZONE, now);
  const pinnedName = cfg.pinned ? tr(`指標地點：${cfg.pinned.name}`, `pinned: ${zn(cfg.pinned)}`) : tr("指標地點：本地", "pinned: local");
  const lines = [panelTitle(W, tr("世界時鐘", "World clock"), "zones", t, pinnedName)];
  const nameW = Math.min(12, Math.max(6, ...cfg.zones.map((z) => strW(zn(z)))) + 1);
  const baseW = 2 + 2 + nameW + 6 + 6 + 9 + 14;
  const strip = W - baseW >= 26 ? 24 : 0;
  if (strip) {
    // 時間軸的刻度（本地時間）
    const scale = new Row(W).to(baseW, bg);
    for (let h = 0; h < 24; h += 6) scale.add(padR(String(h), 6), t.hint, bg);
    lines.push(scale.add(tr(" 本地", " local"), t.hint, bg).pad(bg));
  }
  if (!cfg.zones.length) lines.push(new Row(W).add(tr("    沒有時區，按 a 新增", "    No time zones; press a to add one"), t.hint, bg).pad(bg));
  // 空間夠時每個城市兩列：第二列是當地日期和時段
  const twoLine = H - lines.length - 3 >= cfg.zones.length * 2;
  const room = Math.floor((H - lines.length) / (twoLine ? 2 : 1));
  const topIdx = Math.max(0, Math.min(zoneSel - room + 1, cfg.zones.length - room));
  cfg.zones.slice(topIdx, topIdx + room).forEach((z, k) => {
    const i = topIdx + k;
    const zt = zoneTime(z.zone, now);
    const cur = focus === "zones" && i === zoneSel && !prompt;
    const hov = hoverZone === i;
    const rbg = cur ? t.selection : hov ? mix(bg, t.selection, 0.5) : bg;
    const day = zt.h >= 6 && zt.h < 18;
    const row = new Row(W).add(isPinned(z) ? " ◉" : "  ", t.modified, rbg, true);
    row.add(day ? "☀ " : "☾ ", day ? t.ansi[3]! : t.ansi[4]!, rbg);
    row.add(padR(ell(zn(z), nameW - 1), nameW), t.editorFg, rbg, cur || hov);
    row.add(`${pad2(zt.h)}:${pad2(zt.mi)} `, cur || hov ? t.accent : t.editorFg, rbg, true);
    const rd = relDay(zt, lt);
    row.add(padR(rd === tr("今天", "today") ? "" : rd, 6), rd === tr("明天", "tmrw") ? t.modified : t.hint, rbg);
    row.add(padR(utcText(zt.offset), 9), t.hint, rbg);
    const d = zt.offset - lt.offset;
    const dh = d / 60;
    row.add(padR(d === 0 ? tr("同本地", "local") : `${d > 0 ? "+" : "−"}${Math.abs(dh) % 1 ? Math.abs(dh).toFixed(1) : Math.abs(dh)}${tr(" 小時", "h")}`, 14), t.hint, rbg);
    if (strip) {
      row.to(baseW, rbg);
      for (let h = 0; h < 24; h++) {
        // 本地今天 h 點時，那裡是幾點
        const zh = (((h * 60 + d) % 1440) + 1440) % 1440 / 60;
        const work = zh >= 9 && zh < 18;
        const awake = zh >= 7 && zh < 22;
        const c = work ? mix(bg, t.ansi[2]!, 0.55) : awake ? mix(bg, t.ansi[3]!, 0.3) : mix(bg, "#000000", 0.25);
        const nowCell = h === lt.h;
        row.add(nowCell ? "┃" : " ", nowCell ? t.editorFg : c, c, true);
      }
    }
    zoneHits.push({ y: y0 + lines.length, x0, x1: x0 + W, idx: i });
    lines.push(row.pad(rbg));
    if (twoLine) {
      const sub = new Row(W).add("      " + tr(`${zt.m}月${zt.d}日 週${WEEK[zt.wd]} · ${period(zt.h)}${z.zone !== z.name ? " · " + z.zone : ""}`, `${WEEK[zt.wd]} ${MONTH_EN[zt.m - 1]} ${zt.d} · ${period(zt.h)}${z.zone !== zn(z) ? " · " + z.zone : ""}`), t.hint, rbg);
      zoneHits.push({ y: y0 + lines.length, x0, x1: x0 + W, idx: i });
      lines.push(sub.pad(rbg));
    }
  });
  if (strip && lines.length < H) {
    const legend = new Row(W).to(baseW, bg);
    legend.add("  ", 0, mix(bg, t.ansi[2]!, 0.55)).add(tr(" 上班 ", " work "), t.hint, bg);
    legend.add("  ", 0, mix(bg, t.ansi[3]!, 0.3)).add(tr(" 醒著 ", " awake "), t.hint, bg);
    legend.add("  ", 0, mix(bg, "#000000", 0.25)).add(tr(" 睡覺", " asleep"), t.hint, bg);
    lines.push(new Row(W).pad(bg), legend.pad(bg));
  }
  return lines.slice(0, H);
}

function fillTo(lines: string[], W: number, H: number, bg: string | number) {
  while (lines.length < H) lines.push(new Row(W).pad(bg));
  return lines.slice(0, H);
}

function render() {
  theme = readThemeCached();
  const t = theme;
  const Lo = layout();
  const { rows, cols } = Lo;
  const bg = t.editorBg;
  const now = new Date();
  calHits = [];
  navHits = [];
  todoHits = [];
  zoneHits = [];
  panelHits = [];

  if (cols < 50 || rows < 18) {
    process.stdout.write("\x1b[?25l\x1b[2J\x1b[H" + new Row(cols).add(tr("視窗太小，請放大終端機（至少 50 × 18）", "Window too small; please enlarge it (at least 50 × 18)"), t.editorFg, bg).pad(bg));
    return;
  }

  const out: string[] = [];
  // ── 標題列
  const lt = zoneTime(LOCAL_ZONE, now);
  const head = new Row(cols)
    .add(" RunCalnd ", t.accentFg, t.accent, true)
    .add(tr(` ${lt.y} 年 ${lt.m} 月 ${lt.d} 日 星期${WEEK[lt.wd]}  ${pad2(lt.h)}:${pad2(lt.mi)}:${pad2(lt.s)}  ${zoneLabel(LOCAL_NAME, lt.offset)}`, ` ${WEEK[lt.wd]}, ${MONTH_EN[lt.m - 1]} ${lt.d}, ${lt.y}  ${pad2(lt.h)}:${pad2(lt.mi)}:${pad2(lt.s)}  ${zoneLabel(zn({ name: LOCAL_NAME, zone: LOCAL_ZONE }), lt.offset)}`), t.statusFg, t.tabBg);
  const openToday = todosOf(today()).filter((x) => !x.done).length;
  const right = openToday ? tr(`今天還有 ${openToday} 項待辦 `, `${plural(openToday, "to-do")} left today `) : tr("今天沒有待辦 ", "Nothing to do today ");
  head.to(cols - strW(right), t.tabBg).add(right, openToday ? t.modified : t.hint, t.tabBg);
  out.push(head.pad(t.tabBg));

  const H = Lo.bodyH;
  if (Lo.wide) {
    const LW = Lo.leftW;
    const RW = Lo.rightW;
    const spacious = H >= 30;
    const cal = calendarLines(LW, 0, 1, t, spacious);
    cal.push(new Row(LW).pad(bg));
    const todo = todoLines(LW, H - cal.length, 0, 1 + cal.length, t);
    const left = fillTo([...cal, ...todo], LW, H, bg);
    panelHits.push({ x0: 0, x1: LW, y0: 1, y1: 1 + cal.length, focus: "cal" }, { x0: 0, x1: LW, y0: 1 + cal.length, y1: 1 + H, focus: "todo" });

    const clock = clockLines(RW, t, now);
    clock.push(new Row(RW).pad(bg));
    const zones = zoneLines(RW, H - clock.length, LW + 1, 1 + clock.length, t, now);
    const rightL = fillTo([...clock, ...zones], RW, H, bg);
    panelHits.push({ x0: LW + 1, x1: cols, y0: 1 + clock.length, y1: 1 + H, focus: "zones" });
    for (let i = 0; i < H; i++) out.push(left[i]! + FG(t.border) + BG(bg) + "│" + rightL[i]!);
  } else {
    // 窄視窗：月曆和待辦並排（夠寬時），下面是世界時鐘；時鐘只在標題列
    const calW = 40;
    const sideBySide = cols >= 80;
    const cal = calendarLines(sideBySide ? calW : cols, 0, 1, t, false);
    let top: string[];
    if (sideBySide) {
      const todo = fillTo(todoLines(cols - calW - 1, cal.length, calW + 1, 1, t), cols - calW - 1, cal.length, bg);
      top = cal.map((l, i) => l + FG(t.border) + BG(bg) + "│" + todo[i]!);
      panelHits.push({ x0: 0, x1: calW, y0: 1, y1: 1 + cal.length, focus: "cal" }, { x0: calW + 1, x1: cols, y0: 1, y1: 1 + cal.length, focus: "todo" });
    } else {
      const todo = todoLines(cols, Math.min(6, H - cal.length - 6), 0, 1 + cal.length, t);
      panelHits.push({ x0: 0, x1: cols, y0: 1, y1: 1 + cal.length, focus: "cal" }, { x0: 0, x1: cols, y0: 1 + cal.length, y1: 1 + cal.length + todo.length, focus: "todo" });
      top = [...cal, ...todo];
    }
    top.push(new Row(cols).pad(bg));
    const zy = 1 + top.length;
    const zones = zoneLines(cols, H - top.length, 0, zy, t, now);
    panelHits.push({ x0: 0, x1: cols, y0: zy, y1: 1 + H, focus: "zones" });
    out.push(...fillTo([...top, ...zones], cols, H, bg));
  }

  // ── 狀態列
  const hints: Record<Focus, string> = {
    cal: tr("←→↑↓ 換日期  PgUp/PgDn 月  { } 年  Enter 待辦  a 新增待辦", "←→↑↓ day  PgUp/PgDn month  { } year  Enter to-dos  a add"),
    todo: tr("↑↓ 選取  空白 完成  a 新增  e 編輯  d 刪除  K/J 移動", "↑↓ select  Space done  a add  e edit  d delete  K/J move"),
    zones: tr("↑↓ 選城市  Enter 設為指標地點  a 新增時區  d 移除  K/J 移動", "↑↓ city  Enter pin  a add zone  d remove  K/J move"),
  };
  const st = new Row(cols).add(` ${FOCUS_NAMES[focus]} `, t.accentFg, t.accent, true).add("  " + hints[focus], t.statusFg, t.statusBg);
  const stR = tr("Tab 切換  t 今天  g 跳至  ? 說明  q 離開 ", "Tab focus  t today  g go to  ? help  q quit ");
  if (cols - st.w > strW(stR) + 2) st.to(cols - strW(stR), t.statusBg).add(stR, t.hint, t.statusBg);
  out.push(st.pad(t.statusBg));

  // ── 訊息 / 提示列
  const msg = new Row(cols);
  let cursorX: number | null = null;
  if (prompt) {
    msg.add(prompt.label, t.msgFg, t.msgBg, true);
    if (!prompt.raw) {
      msg.add(prompt.value.slice(0, prompt.pos), t.msgFg, t.msgBg);
      cursorX = msg.w;
      msg.add(prompt.value.slice(prompt.pos), t.msgFg, t.msgBg);
    }
    msg.add(prompt.hint, t.hint, t.msgBg);
    if (message && Date.now() - messageTime < MESSAGE_MS && !prompt.raw && msg.w < cols - 10) msg.add("　" + message, t.modified, t.msgBg);
  } else if (message && Date.now() - messageTime < MESSAGE_MS) msg.add(" " + message, t.msgFg, t.msgBg);
  else msg.add(tr(" 滑鼠：點日期選取、雙擊新增待辦、點 ☐ 勾選、滑過城市看當地時間、滾輪換月份", " Mouse: click a date, double-click to add a to-do, click ☐ to check, hover a city for its time, wheel for months"), t.hint, t.msgBg);
  out.push(msg.pad(t.msgBg));

  let s = "\x1b[?25l\x1b[H" + out.slice(0, rows).join("\r\n");
  if (helpOpen) s += renderHelp(Lo, t);
  if (cursorX !== null) s += `\x1b[${rows};${cursorX + 1}H\x1b[6 q\x1b[?25h`;
  process.stdout.write(s);
}

let themeCheck = 0;
function readThemeCached() {
  // 每 5 秒重新讀一次佈景主題，在 RunCode / RunOS 換主題後跟著變
  if (Date.now() - themeCheck > 5000) {
    themeCheck = Date.now();
    return readTheme();
  }
  return theme;
}

const HELP: [string, string][] = [
  ["Tab / Shift-Tab", tr("切換焦點：月曆 → 待辦事項 → 世界時鐘", "Move focus: calendar → to-dos → world clock")],
  ["t", tr("回到今天", "Back to today")],
  ["g", tr("跳至日期（2027-01-01、3-15、明天、+7…）", "Go to a date (2027-01-01, 3-15, tomorrow, +7…)")],
  ["", ""],
  ["← → ↑ ↓", tr("月曆：前後一天 / 一週", "Calendar: previous / next day or week")],
  ["PgUp PgDn / [ ]", tr("上個月 / 下個月", "Previous / next month")],
  ["{ }", tr("去年 / 明年", "Previous / next year")],
  ["a", tr("在選取的日期新增待辦", "Add a to-do on the selected date")],
  ["", ""],
  [tr("空白 / Enter", "Space / Enter"), tr("待辦：完成 / 取消完成", "To-do: mark done / not done")],
  ["e / d", tr("編輯 / 刪除待辦", "Edit / delete a to-do")],
  ["K / J", tr("把待辦或時區往上 / 往下移", "Move a to-do or zone up / down")],
  ["", ""],
  [tr("↑↓（世界時鐘）", "↑↓ (world clock)"), tr("大字時鐘顯示游標所在城市的時間", "The big clock shows the selected city")],
  [tr("Enter（世界時鐘）", "Enter (world clock)"), tr("設為指標地點（固定顯示），再按一次取消", "Pin the city to the big clock (again to unpin)")],
  [tr("a / d（世界時鐘）", "a / d (world clock)"), tr("新增時區（Tab 補全）/ 移除時區", "Add a time zone (Tab completes) / remove it")],
  ["", ""],
  ["q / Ctrl-Q", tr("離開", "Quit")],
];

function renderHelp(Lo: L, t: Theme) {
  const keyW = Math.max(...HELP.map(([k]) => strW(k)));
  const w = Math.min(Lo.cols - 2, keyW + 48);
  const h = Math.min(Lo.rows - 1, HELP.length + 5);
  const x = Math.floor((Lo.cols - w) / 2);
  const y = Math.max(0, Math.floor((Lo.rows - h) / 2));
  const pbg = t.sideBg;
  let s = "";
  const line = (i: number, text: string) => (s += `\x1b[${y + i + 1};${x + 1}H` + text);
  line(0, new Row(w).add(tr(` RunCalnd ${VERSION} 快捷鍵`, ` RunCalnd ${VERSION} shortcuts`), t.accentFg, t.accent, true).pad(t.accent));
  line(1, new Row(w).pad(pbg));
  for (let i = 0; i < h - 4; i++) {
    const [k, v] = HELP[i] ?? ["", ""];
    line(i + 2, new Row(w).add("  " + padR(k, keyW) + "   ", t.accent, pbg, true).add(v, t.sideFg, pbg).pad(pbg));
  }
  line(h - 2, new Row(w).pad(pbg));
  line(h - 1, new Row(w).add(tr("  按任意鍵關閉", "  Press any key to close"), t.hint, pbg).pad(pbg));
  return s;
}

// ────────────────────────────── 輸入 ──────────────────────────────

interface Key {
  name: string;
  text?: string;
  mouse?: { b: number; x: number; y: number; release: boolean };
}

let pasting = false;

function parseKeys(s: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  while (i < s.length) {
    if (s.startsWith("\x1b[200~", i)) {
      pasting = true;
      i += 6;
      continue;
    }
    if (s.startsWith("\x1b[201~", i)) {
      pasting = false;
      i += 6;
      continue;
    }
    const c = s[i]!;
    if (pasting) {
      let j = i;
      while (j < s.length && !s.startsWith("\x1b[201~", j)) j++;
      keys.push({ name: "text", text: s.slice(i, j).replace(/[\r\n]+/g, " ") });
      i = j;
      continue;
    }
    if (c === "\x1b") {
      const rest = s.slice(i, i + 24);
      let m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest);
      if (m) {
        keys.push({ name: "mouse", mouse: { b: Number(m[1]), x: Number(m[2]) - 1, y: Number(m[3]) - 1, release: m[4] === "m" } });
        i += m[0].length;
        continue;
      }
      m = /^\x1b\[(\d*)(?:;\d+)?([A-Za-z~])/.exec(rest) ?? /^\x1bO()([A-Za-z])/.exec(rest);
      if (m) {
        const tilde: Record<string, string> = { "1": "home", "7": "home", "4": "end", "8": "end", "3": "delete", "5": "pageup", "6": "pagedown" };
        const f = m[2]!;
        keys.push({ name: f === "~" ? tilde[m[1]!] ?? "unknown" : ({ A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", Z: "backtab" } as Record<string, string>)[f] ?? "unknown" });
        i += m[0].length;
        continue;
      }
      keys.push({ name: "esc" });
      i++;
      continue;
    }
    if (c === "\r" || c === "\n") keys.push({ name: "enter" });
    else if (c === "\x7f" || c === "\x08") keys.push({ name: "backspace" });
    else if (c === "\t") keys.push({ name: "tab" });
    else if (c.charCodeAt(0) < 32) keys.push({ name: "ctrl-" + String.fromCharCode(c.charCodeAt(0) + 96) });
    else {
      // 提示列裡一次收一整段文字（輸入法送來的中文）；一般模式每個字元一個指令
      let j = i;
      while (j < s.length && s.charCodeAt(j) >= 32 && s[j] !== "\x7f" && s[j] !== "\x1b") j++;
      if (prompt) keys.push({ name: "text", text: s.slice(i, j) });
      else for (const ch of s.slice(i, j)) keys.push({ name: "text", text: ch });
      i = j;
      continue;
    }
    i++;
  }
  return keys;
}

function prevIdx(s: string, i: number) {
  if (i <= 0) return 0;
  const lo = s.charCodeAt(i - 1);
  return lo >= 0xdc00 && lo <= 0xdfff && i >= 2 ? i - 2 : i - 1;
}

function nextIdx(s: string, i: number) {
  const c = s.codePointAt(i);
  return i + (c !== undefined && c > 0xffff ? 2 : 1);
}

function promptKey(k: Key) {
  const p = prompt!;
  if (p.raw) return p.onKey?.(k);
  switch (k.name) {
    case "esc":
    case "ctrl-c":
      prompt = null;
      return p.onDone(null);
    case "enter":
      prompt = null;
      return p.onDone(p.value);
    case "tab":
      return p.onTab?.(p);
    case "backspace":
      if (p.pos > 0) {
        const i = prevIdx(p.value, p.pos);
        p.value = p.value.slice(0, i) + p.value.slice(p.pos);
        p.pos = i;
      }
      return;
    case "delete":
      if (p.pos < p.value.length) p.value = p.value.slice(0, p.pos) + p.value.slice(nextIdx(p.value, p.pos));
      return;
    case "left":
      p.pos = prevIdx(p.value, p.pos);
      return;
    case "right":
      if (p.pos < p.value.length) p.pos = nextIdx(p.value, p.pos);
      return;
    case "home":
    case "ctrl-a":
      p.pos = 0;
      return;
    case "end":
    case "ctrl-e":
      p.pos = p.value.length;
      return;
    case "ctrl-u":
      p.value = p.value.slice(p.pos);
      p.pos = 0;
      return;
    case "text":
      p.value = p.value.slice(0, p.pos) + k.text! + p.value.slice(p.pos);
      p.pos += k.text!.length;
      return;
  }
}

function cycleFocus(d: number) {
  focus = FOCUS_ORDER[(FOCUS_ORDER.indexOf(focus) + d + FOCUS_ORDER.length) % FOCUS_ORDER.length]!;
  hoverZone = null;
}

function handleKey(k: Key) {
  if (k.name === "mouse") return handleMouse(k.mouse!);
  if (k.name === "ctrl-q") return quit();
  if (helpOpen) {
    helpOpen = false;
    return;
  }
  if (prompt) return promptKey(k);

  // 全域按鍵
  switch (k.name) {
    case "tab": return cycleFocus(1);
    case "backtab": return cycleFocus(-1);
    case "pageup": return selectDate(addMonths(sel, -1));
    case "pagedown": return selectDate(addMonths(sel, 1));
    case "ctrl-c": return quit();
  }
  const c = k.name === "text" ? k.text! : "";
  switch (c) {
    case "q": return quit();
    case "?": return void (helpOpen = true);
    case "t":
      selectDate(today());
      return setMessage(tr(`回到今天：${dayLabel(today())}`, `Back to today: ${dayLabel(today())}`));
    case "g": return gotoPrompt();
    case "[": return selectDate(addMonths(sel, -1));
    case "]": return selectDate(addMonths(sel, 1));
    case "{": return selectDate(addMonths(sel, -12));
    case "}": return selectDate(addMonths(sel, 12));
  }

  if (focus === "cal") {
    switch (k.name === "text" ? c : k.name) {
      case "left":
      case "h": return selectDate(addDays(sel, -1));
      case "right":
      case "l": return selectDate(addDays(sel, 1));
      case "up":
      case "k": return selectDate(addDays(sel, -7));
      case "down":
      case "j": return selectDate(addDays(sel, 7));
      case "home": return selectDate({ ...sel, d: 1 });
      case "end": return selectDate({ ...sel, d: daysIn(sel.y, sel.m) });
      case "enter":
        focus = "todo";
        return;
      case "a": return addTodo();
    }
    return;
  }

  if (focus === "todo") {
    const n = todosOf(sel).length;
    switch (k.name === "text" ? c : k.name) {
      case "up":
      case "k": return void (todoSel = Math.max(0, todoSel - 1));
      case "down":
      case "j": return void (todoSel = Math.min(n - 1, todoSel + 1));
      case "left":
      case "h": return selectDate(addDays(sel, -1));
      case "right":
      case "l": return selectDate(addDays(sel, 1));
      case " ":
      case "enter":
      case "x": return toggleTodo();
      case "a": return addTodo();
      case "e": return editTodo();
      case "d":
      case "delete": return deleteTodo();
      case "K": return moveTodo(-1);
      case "J": return moveTodo(1);
      case "esc":
        focus = "cal";
        return;
    }
    return;
  }

  // 世界時鐘
  switch (k.name === "text" ? c : k.name) {
    case "up":
    case "k":
      hoverZone = null;
      return void (zoneSel = Math.max(0, zoneSel - 1));
    case "down":
    case "j":
      hoverZone = null;
      return void (zoneSel = Math.min(cfg.zones.length - 1, zoneSel + 1));
    case "enter":
    case " ": return togglePin();
    case "a": return addZone();
    case "d":
    case "delete": return removeZone();
    case "K": return moveZone(-1);
    case "J": return moveZone(1);
    case "esc":
      focus = "cal";
      return;
  }
}

function handleMouse(m: { b: number; x: number; y: number; release: boolean }) {
  const motion = (m.b & 32) !== 0;
  if (motion) {
    // 滑鼠指標滑過世界時鐘的城市：大字時鐘顯示那裡的時間
    const z = zoneHits.find((h) => h.y === m.y && m.x >= h.x0 && m.x < h.x1);
    const nz = z ? z.idx : null;
    if (nz === hoverZone) return false;
    hoverZone = nz;
    return true;
  }
  if (m.release) return false;
  if (helpOpen) return void (helpOpen = false);
  if (prompt) return false;
  if (m.b & 64) {
    // 滾輪：月曆換月份、清單捲動
    const d = m.b & 1 ? 1 : -1;
    const p = panelHits.find((h) => m.x >= h.x0 && m.x < h.x1 && m.y >= h.y0 && m.y < h.y1);
    if (p?.focus === "zones") zoneSel = Math.max(0, Math.min(cfg.zones.length - 1, zoneSel + d));
    else if (p?.focus === "todo") todoSel = Math.max(0, Math.min(todosOf(sel).length - 1, todoSel + d));
    else selectDate(addMonths(sel, d));
    return;
  }
  if ((m.b & 3) !== 0) return;
  const p = panelHits.find((h) => m.x >= h.x0 && m.x < h.x1 && m.y >= h.y0 && m.y < h.y1);
  if (p) focus = p.focus;

  const nav = navHits.find((h) => h.y === m.y && m.x >= h.x0 && m.x < h.x1);
  if (nav) return selectDate(addMonths(sel, nav.delta));
  const day = calHits.find((h) => h.y === m.y && m.x >= h.x0 && m.x < h.x1);
  if (day) {
    focus = "cal";
    const key = "d" + dateKey(day.day);
    const dbl = lastClick.key === key && Date.now() - lastClick.t < DOUBLE_CLICK_MS;
    lastClick = dbl ? { t: 0, key: "" } : { t: Date.now(), key };
    selectDate(day.day);
    if (dbl) addTodo(day.day);
    return;
  }
  const td = todoHits.find((h) => h.y === m.y);
  if (td && m.x >= td.x0) {
    focus = "todo";
    todoSel = td.idx;
    if (m.x < td.boxX1) toggleTodo(td.idx);
    else {
      const key = "t" + td.idx;
      const dbl = lastClick.key === key && Date.now() - lastClick.t < DOUBLE_CLICK_MS;
      lastClick = dbl ? { t: 0, key: "" } : { t: Date.now(), key };
      if (dbl) editTodo();
    }
    return;
  }
  const z = zoneHits.find((h) => h.y === m.y && m.x >= h.x0 && m.x < h.x1);
  if (z) {
    focus = "zones";
    const key = "z" + z.idx;
    const dbl = lastClick.key === key && Date.now() - lastClick.t < DOUBLE_CLICK_MS;
    lastClick = dbl ? { t: 0, key: "" } : { t: Date.now(), key };
    zoneSel = z.idx;
    if (dbl) togglePin(z.idx);
  }
}

// ────────────────────────────── 啟動與結束 ──────────────────────────────

function restoreTerminal() {
  process.stdout.write("\x1b[?1003l\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[0 q\x1b[0m\x1b[?1049l\x1b[?25h");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
}

function quit(): never {
  restoreTerminal();
  process.exit(0);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(tr("RunCalnd 需要在終端機中執行", "RunCalnd must be run in a terminal"));
  process.exit(1);
}

if (process.argv[2]) {
  const d = parseDate(process.argv[2], today());
  if (!d) {
    console.error(tr(`RunCalnd：看不懂的日期「${process.argv[2]}」（請用 YYYY-MM-DD 或 YYYY-MM）`, `RunCalnd: can't understand the date "${process.argv[2]}" (use YYYY-MM-DD or YYYY-MM)`));
    process.exit(1);
  }
  sel = d;
}
if (!existsSync(CONFIG_PATH)) saveConfig();

process.on("uncaughtException", (e) => {
  restoreTerminal();
  console.error(e);
  process.exit(1);
});
process.on("SIGTERM", quit);
process.on("SIGHUP", quit);

// 替代畫面 + 滑鼠（點擊、拖曳、移動：用來偵測指標滑過城市）+ bracketed paste
process.stdout.write("\x1b[?1049h\x1b[?1000h\x1b[?1003h\x1b[?1006h\x1b[?2004h\x1b[?25l\x1b]0;" + tr("日曆", "Calendar") + "\x07");
process.stdin.setRawMode(true);
process.stdin.resume();

const decoder = new TextDecoder();
process.stdin.on("data", (buf: Buffer) => {
  let dirty = false;
  for (const k of parseKeys(decoder.decode(buf, { stream: true }))) {
    // 只是滑鼠移動、而且沒有改變什麼時，不重畫
    if (handleKey(k) !== false) dirty = true;
  }
  if (dirty) render();
});
process.stdout.on("resize", render);

/** 每秒整點更新時鐘 */
function tick() {
  render();
  setTimeout(tick, 1000 - (Date.now() % 1000) + 5);
}
tick();
