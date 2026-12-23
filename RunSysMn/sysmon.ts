#!/usr/bin/env bun
/**
 * RunSysMn — 用 Bun 寫的終端機系統監視器
 *
 * 用法：RunSysMn
 *
 * 顯示 CPU（歷史曲線、每個核心）、記憶體、交換空間、磁碟、網路、電池，以及程序清單。
 *
 * 程序   ↑↓ / j k 選取  PgUp / PgDn 翻頁  Home / End / g / G 第一個 / 最後一個
 *        Enter 程序詳細資料  x / Delete 結束程序（會先確認，可選擇強制結束）
 * 排序   c CPU  m 記憶體  p PID  n 名稱  u 使用者  r 反向排序（也可以點欄位標題）
 * 檢視   t 樹狀檢視（顯示父子關係）  / 搜尋（名稱、使用者、PID、PPID；Tab 切換是否區分大小寫）
 * 更新   空白鍵 暫停 / 繼續  + / - 調整更新間隔（1–10 秒）
 * 其他   ? 說明  q / Ctrl-Q 離開   滑鼠：點選、雙擊看詳細資料、滾輪捲動、點欄位標題排序
 *
 * 支援 macOS（vm_stat、sysctl、netstat、pmset、df、ps）與 Linux（/proc、/sys、df、ps）。
 */

import { existsSync, readFileSync, readdirSync, statfsSync } from "node:fs";
import os from "node:os";
import { basename, join } from "node:path";
import { isEn, L as tr } from "../RunCode/i18n";
import { BG, FG, THEMES, type Theme } from "../RunCode/themes";

const VERSION = "0.1.0";
const HISTORY = 240;
const DOUBLE_CLICK_MS = 450;
const MESSAGE_MS = 5000;
const SLOW_EVERY_MS = 10_000; // 磁碟、電池變化慢，10 秒更新一次
const IS_MAC = process.platform === "darwin";
const IS_WIN = process.platform === "win32";

/** Windows：執行一段 PowerShell，輸出用 UTF-8（處理程序名稱可能有中文） */
const ps1 = (script: string) =>
  sh(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`]);

// ────────────────────────────── 佈景主題（和 RunCode / RunOS 共用設定） ──────────────────────────────

const CONFIG_PATH = join(os.homedir(), ".config", "runcode", "config.json");

function readTheme(): Theme {
  try {
    const name = JSON.parse(readFileSync(CONFIG_PATH, "utf8")).theme;
    return THEMES.find((t) => t.name === name) ?? THEMES[0]!;
  } catch {
    return THEMES[0]!;
  }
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

const hx = (c: string | number) => (typeof c === "number" ? c : parseInt(c.slice(1), 16));

function mix(a: string | number, b: string | number, t: number) {
  const x = hx(a);
  const y = hx(b);
  const ch = (s: number) => Math.round(((x >> s) & 255) * (1 - t) + ((y >> s) & 255) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

/** 依百分比由綠 → 黃 → 紅 */
function heat(pct: number, t: Theme) {
  const g = t.ansi[2]!;
  const y = t.ansi[3]!;
  const r = t.ansi[1]!;
  const p = Math.max(0, Math.min(100, pct));
  return p < 50 ? mix(g, y, p / 50) : mix(y, r, (p - 50) / 50);
}

/** 一列畫面：依序加上有顏色的文字，最後補滿背景色 */
class Row {
  s = "";
  w = 0;
  constructor(public width: number) {}
  add(text: string, fg: string | number, bg: string | number, bold = false) {
    const t = cut(text, this.width - this.w);
    if (!t) return this;
    this.s += "\x1b[0m" + (bold ? "\x1b[1m" : "") + FG(fg) + BG(bg) + t;
    this.w += strW(t);
    return this;
  }
  /** 跳到第 x 欄（補空白） */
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

const EIGHTHS = " ▏▎▍▌▋▊▉█";

/** 水平長條：主要部分（例如已使用）＋次要部分（例如快取） */
function bar(row: Row, width: number, frac: number, color: number, track: number, frac2 = 0, color2 = track) {
  frac = Math.max(0, Math.min(1, frac));
  frac2 = Math.max(0, Math.min(1 - frac, frac2));
  const cells = width * 8;
  const a = Math.round(frac * cells);
  const b = Math.round((frac + frac2) * cells);
  for (let i = 0; i < width; i++) {
    const lo = i * 8;
    if (a >= lo + 8) row.add("█", color, track);
    else if (a > lo) row.add(EIGHTHS[a - lo]!, color, b >= lo + 8 ? color2 : track);
    else if (b >= lo + 8) row.add(" ", color2, color2);
    else if (b > lo) row.add(EIGHTHS[b - lo]!, color2, track);
    else row.add(" ", track, track);
  }
}

const SPARK = " ▁▂▃▄▅▆▇█";

/** 一列的迷你曲線（最新的在右邊） */
function sparkline(row: Row, width: number, values: number[], max: number, color: (v: number) => number, bg: string | number) {
  const vals = values.slice(-width);
  row.add(" ".repeat(width - vals.length), 0, bg);
  for (const v of vals) {
    const lvl = max > 0 ? Math.round((Math.min(v, max) / max) * 8) : 0;
    row.add(SPARK[v > 0 && lvl === 0 ? 1 : lvl]!, color(v), bg);
  }
}

function humanBytes(n: number, digits = 1) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) (n /= 1024), i++;
  return `${i === 0 ? Math.round(n) : n.toFixed(n >= 100 ? 0 : digits)} ${units[i]}`;
}

function duration(sec: number) {
  sec = Math.floor(sec);
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const hm = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  return d ? tr(`${d} 天 ${hm}`, `${d}d ${hm}`) : hm;
}

// ────────────────────────────── 收集系統資料 ──────────────────────────────

interface Proc {
  pid: number;
  ppid: number;
  user: string;
  cpu: number;
  mem: number;
  rss: number; // bytes
  state: string;
  time: number; // 累計 CPU 秒數
  etime: string;
  comm: string;
  name: string;
}

interface Disk {
  label: string;
  mount: string;
  used: number;
  total: number;
}

interface Battery {
  pct: number;
  state: string;
  remain: string;
}

const sys = {
  cores: [] as number[],
  cpu: 0,
  cpuHist: [] as number[],
  memUsed: 0,
  memCached: 0,
  memTotal: os.totalmem(),
  memHist: [] as number[],
  swapUsed: 0,
  swapTotal: 0,
  disks: [] as Disk[],
  rx: 0,
  tx: 0,
  rxHist: [] as number[],
  txHist: [] as number[],
  battery: null as Battery | null,
  procs: [] as Proc[],
  updated: 0,
};

// ARM 的 Linux 讀不到 CPU 型號（"unknown"），改顯示架構名稱
const CPU_MODEL = ((m) => (!m || m === "unknown" ? `${os.machine()} CPU` : m))((os.cpus()[0]?.model ?? "").trim());
const OS_NAME = (() => {
  try {
    if (IS_MAC) return "macOS " + Bun.spawnSync(["sw_vers", "-productVersion"]).stdout.toString().trim();
    const rel = readFileSync("/etc/os-release", "utf8").match(/^PRETTY_NAME="?([^"\n]+)/m);
    return rel?.[1] ?? `Linux ${os.release()}`;
  } catch {
    return `${os.type()} ${os.release()}`;
  }
})();

async function sh(cmd: string[]): Promise<string> {
  try {
    const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out;
  } catch {
    return "";
  }
}

const pushHist = (arr: number[], v: number) => {
  arr.push(v);
  if (arr.length > HISTORY) arr.shift();
};

let prevCpu: { idle: number; total: number }[] | null = null;

function sampleCpu() {
  const now = os.cpus().map((c) => {
    const t = c.times;
    return { idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq };
  });
  if (prevCpu) {
    sys.cores = now.map((c, i) => {
      const p = prevCpu![i];
      const dt = p ? c.total - p.total : 0;
      return dt > 0 ? Math.max(0, Math.min(100, (1 - (c.idle - p!.idle) / dt) * 100)) : 0;
    });
    sys.cpu = sys.cores.reduce((a, b) => a + b, 0) / Math.max(1, sys.cores.length);
    pushHist(sys.cpuHist, sys.cpu);
  }
  prevCpu = now;
}

async function sampleMemory() {
  if (IS_MAC) {
    const [vm, swap] = await Promise.all([sh(["vm_stat"]), sh(["sysctl", "-n", "vm.swapusage"])]);
    const page = Number(vm.match(/page size of (\d+)/)?.[1] ?? 4096);
    const get = (label: string) => Number(vm.match(new RegExp(`${label}:\\s+(\\d+)`))?.[1] ?? 0) * page;
    // 和「活動監視器」相同：已使用 = App 記憶體（匿名 − 可清除）+ 固定 + 壓縮
    const anon = get("Anonymous pages");
    const app = anon ? anon - get("Pages purgeable") : get("Pages active");
    sys.memUsed = app + get("Pages wired down") + get("Pages occupied by compressor");
    sys.memCached = get("File-backed pages") + get("Pages purgeable");
    const m = (k: string) => Number(swap.match(new RegExp(`${k} = ([\\d.]+)M`))?.[1] ?? 0) * 1024 * 1024;
    sys.swapTotal = m("total");
    sys.swapUsed = m("used");
  } else if (IS_WIN) {
    sys.memTotal = os.totalmem();
    sys.memUsed = os.totalmem() - os.freemem();
    sys.memCached = 0;
  } else {
    try {
      const info = readFileSync("/proc/meminfo", "utf8");
      const kb = (k: string) => Number(info.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1] ?? 0) * 1024;
      sys.memTotal = kb("MemTotal");
      sys.memUsed = kb("MemTotal") - kb("MemAvailable");
      sys.memCached = kb("Cached") + kb("Buffers");
      sys.swapTotal = kb("SwapTotal");
      sys.swapUsed = kb("SwapTotal") - kb("SwapFree");
    } catch {}
  }
  sys.memCached = Math.max(0, Math.min(sys.memCached, sys.memTotal - sys.memUsed));
  pushHist(sys.memHist, (sys.memUsed / Math.max(1, sys.memTotal)) * 100);
}

let prevNet: { rx: number; tx: number; t: number } | null = null;

async function sampleNetwork() {
  let rx = 0;
  let tx = 0;
  if (IS_MAC) {
    for (const line of (await sh(["netstat", "-ibn"])).split("\n")) {
      const p = line.trim().split(/\s+/);
      if (p.length < 10 || !p[2]?.startsWith("<Link") || p[0]!.startsWith("lo")) continue;
      // 從右邊數：Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll（Address 欄可能是空的）
      rx += Number(p[p.length - 5]) || 0;
      tx += Number(p[p.length - 2]) || 0;
    }
  } else if (IS_WIN) {
    // netstat -e 的第一列數字就是「位元組 / Bytes」（各語系的標題不同，所以只看數字）
    const m = (await sh(["netstat", "-e"])).match(/^\S.*?\s(\d+)\s+(\d+)\s*$/m);
    rx = Number(m?.[1] ?? 0);
    tx = Number(m?.[2] ?? 0);
  } else {
    try {
      for (const line of readFileSync("/proc/net/dev", "utf8").split("\n").slice(2)) {
        const [name, rest] = line.split(":");
        if (!rest || name!.trim() === "lo") continue;
        const f = rest.trim().split(/\s+/).map(Number);
        rx += f[0] ?? 0;
        tx += f[8] ?? 0;
      }
    } catch {}
  }
  const now = Date.now();
  if (prevNet && now > prevNet.t) {
    const dt = (now - prevNet.t) / 1000;
    sys.rx = Math.max(0, (rx - prevNet.rx) / dt);
    sys.tx = Math.max(0, (tx - prevNet.tx) / dt);
    pushHist(sys.rxHist, sys.rx);
    pushHist(sys.txHist, sys.tx);
  }
  prevNet = { rx, tx, t: now };
}

async function sampleDisks() {
  if (IS_WIN) {
    // 每個磁碟機代號 C:\ D:\ …
    const disks: Disk[] = [];
    for (const l of "CDEFGHIJKLMNOPQRSTUVWXYZ") {
      try {
        const f = statfsSync(`${l}:\\`);
        const total = f.blocks * f.bsize;
        if (total > 0) disks.push({ label: l === "C" ? tr("系統磁碟", "System") : `${l}:`, mount: `${l}:\\`, used: total - f.bavail * f.bsize, total });
      } catch {}
    }
    sys.disks = disks;
    return;
  }
  const out = await sh(["df", "-kP"]);
  const disks: Disk[] = [];
  for (const line of out.split("\n").slice(1)) {
    const m = line.match(/^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/);
    if (!m) continue;
    const [, dev, blocks, used, avail, mount] = m;
    if (!dev!.startsWith("/dev/")) continue;
    const total = Number(blocks) * 1024;
    if (IS_MAC) {
      // APFS 的多個卷宗共用空間：用「總量 − 可用」才是真正用掉的量
      if (mount === "/") disks.push({ label: tr("系統磁碟", "System"), mount, used: total - Number(avail) * 1024, total });
      else if (mount!.startsWith("/Volumes/") && mount !== "/Volumes/Recovery")
        disks.push({ label: basename(mount!), mount: mount!, used: total - Number(avail) * 1024, total });
    } else {
      if (/^\/(boot|snap)|^\/(run|etc)\//.test(mount!) || dev!.startsWith("/dev/loop")) continue;
      disks.push({ label: mount === "/" ? tr("系統磁碟", "System") : basename(mount!), mount: mount!, used: Number(used) * 1024, total });
    }
  }
  sys.disks = disks;
}

async function sampleBattery() {
  if (IS_WIN) {
    const m = (await ps1('Get-CimInstance Win32_Battery | % { "$($_.EstimatedChargeRemaining) $($_.BatteryStatus)" }')).trim().match(/^(\d+)\s+(\d+)/);
    if (!m) return void (sys.battery = null);
    const code = Number(m[2]);
    const state = code === 1 ? tr("使用電池", "battery") : code === 3 ? tr("已充飽", "charged") : code >= 6 && code <= 9 ? tr("充電中", "charging") : tr("接上電源", "on AC");
    sys.battery = { pct: Number(m[1]), state, remain: "" };
    return;
  }
  if (IS_MAC) {
    const out = await sh(["pmset", "-g", "batt"]);
    const m = out.match(/(\d+)%;\s*([^;]+);\s*([^\n]*)/);
    if (!m) return void (sys.battery = null);
    const states: Record<string, string> = isEn() ? { charging: "charging", discharging: "battery", charged: "charged", finishing: "finishing", "AC attached": "on AC" } : { charging: "充電中", discharging: "使用電池", charged: "已充飽", finishing: "即將充飽", "AC attached": "接上電源" };
    const remain = m[3]!.match(/(\d+:\d+) remaining/)?.[1];
    sys.battery = { pct: Number(m[1]), state: states[m[2]!.trim()] ?? m[2]!.trim(), remain: remain && remain !== "0:00" ? tr(`剩 ${remain}`, `${remain} left`) : "" };
  } else {
    try {
      const dir = "/sys/class/power_supply";
      const bat = readdirSync(dir).find((d) => d.startsWith("BAT"));
      if (!bat) return void (sys.battery = null);
      const read = (f: string) => readFileSync(join(dir, bat, f), "utf8").trim();
      const st: Record<string, string> = isEn() ? { Charging: "charging", Discharging: "battery", Full: "charged", "Not charging": "on AC" } : { Charging: "充電中", Discharging: "使用電池", Full: "已充飽", "Not charging": "接上電源" };
      sys.battery = { pct: Number(read("capacity")), state: st[read("status")] ?? read("status"), remain: "" };
    } catch {
      sys.battery = null;
    }
  }
}

/** 「[dd-]hh:mm:ss.cc」或「mm:ss.cc」轉成秒 */
function parseTime(s: string) {
  let days = 0;
  if (s.includes("-")) {
    const [d, rest] = s.split("-");
    days = Number(d);
    s = rest!;
  }
  return days * 86400 + s.split(":").reduce((a, p) => a * 60 + Number(p), 0);
}

let prevTimes = new Map<number, number>();
let prevProcT = 0;

/** DMTF 時間（20261222084512.123456+480）到現在的經過時間，格式和 ps 的 etime 相同：[dd-]hh:mm:ss */
function etimeSince(dmtf: string) {
  const m = dmtf.match(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.\d+([+-]\d+)/);
  if (!m) return "0:00";
  const utc = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) - Number(m[7]) * 60000;
  let sec = Math.max(0, Math.floor((Date.now() - utc) / 1000));
  const d = Math.floor(sec / 86400);
  sec %= 86400;
  const hh = Math.floor(sec / 3600);
  const mm = Math.floor((sec % 3600) / 60);
  const ss = String(sec % 60).padStart(2, "0");
  const hms = hh ? `${hh}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
  return d ? `${d}-${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:${ss}` : hms;
}

async function sampleProcsWindows() {
  // 一次取得所有處理程序：PID、父 PID、名稱、記憶體、CPU 時間（100ns 為單位）、建立時間
  const out = await ps1(
    'Get-CimInstance Win32_Process | % { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.WorkingSetSize)`t$($_.KernelModeTime + $_.UserModeTime)`t$($_.CreationDate.ToUniversalTime().ToString(\'yyyyMMddHHmmss\')).0+0`t$($_.Name)`t$($_.ExecutablePath)" }',
  );
  const now = Date.now();
  const dt = prevProcT ? (now - prevProcT) / 1000 : 0;
  const times = new Map<number, number>();
  const procs: Proc[] = [];
  const total = os.totalmem();
  for (const line of out.split(/\r?\n/)) {
    const f = line.split("\t");
    if (f.length < 6 || !/^\d+$/.test(f[0]!)) continue;
    const pid = Number(f[0]);
    if (pid === 0) continue; // System Idle Process
    const time = Number(f[3]) / 1e7;
    times.set(pid, time);
    const prev = prevTimes.get(pid);
    const rss = Number(f[2]) || 0;
    const name = f[5]!.replace(/\.exe$/i, "");
    procs.push({
      pid,
      ppid: Number(f[1]),
      user: "",
      cpu: dt > 0 && prev !== undefined ? Math.max(0, ((time - prev) / dt) * 100) : 0,
      mem: total ? (rss / total) * 100 : 0,
      rss,
      state: "",
      time,
      etime: etimeSince(f[4]!),
      comm: f[6] || f[5]!,
      name,
    });
  }
  prevTimes = times;
  prevProcT = now;
  sys.procs = procs;
}

async function sampleProcs() {
  if (IS_WIN) return sampleProcsWindows();
  const out = await sh(["ps", IS_MAC ? "-axww" : "axww", "-o", "pid=,ppid=,user=,pcpu=,pmem=,rss=,state=,time=,etime=,comm="]);
  const now = Date.now();
  const dt = prevProcT ? (now - prevProcT) / 1000 : 0;
  const times = new Map<number, number>();
  const procs: Proc[] = [];
  for (const line of out.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const time = parseTime(m[8]!);
    times.set(pid, time);
    // CPU%：用兩次取樣之間的 CPU 時間差，和 top 一樣準確（多核心可以超過 100%）
    const prev = prevTimes.get(pid);
    const cpu = dt > 0 && prev !== undefined ? Math.max(0, ((time - prev) / dt) * 100) : Number(m[4]);
    const comm = m[10]!.trim();
    procs.push({
      pid,
      ppid: Number(m[2]),
      user: m[3]!,
      cpu,
      mem: Number(m[5]),
      rss: Number(m[6]) * 1024,
      state: m[7]!,
      time,
      etime: m[9]!,
      comm,
      name: comm.startsWith("(") ? comm : basename(comm) || comm,
    });
  }
  prevTimes = times;
  prevProcT = now;
  sys.procs = procs;
}

let lastSlow = 0;
let collecting = false;

async function collect() {
  if (collecting) return;
  collecting = true;
  try {
    sampleCpu();
    const tasks = [sampleMemory(), sampleNetwork(), sampleProcs()];
    if (Date.now() - lastSlow > SLOW_EVERY_MS) {
      lastSlow = Date.now();
      tasks.push(sampleDisks(), sampleBattery());
    }
    await Promise.all(tasks);
    sys.updated = Date.now();
    rebuild();
  } finally {
    collecting = false;
  }
}

// ────────────────────────────── 狀態 ──────────────────────────────

type SortKey = "cpu" | "mem" | "pid" | "name" | "user";
const SORT_NAMES: Record<SortKey, string> = { cpu: "CPU", mem: tr("記憶體", "Memory"), pid: "PID", name: tr("名稱", "Name"), user: tr("使用者", "User") };
const SORT_DESC_DEFAULT: Record<SortKey, boolean> = { cpu: true, mem: true, pid: false, name: false, user: false };

interface ViewRow {
  p: Proc;
  prefix: string; // 樹狀檢視的線條
  match: boolean;
}

let sortKey: SortKey = "cpu";
let sortDesc = true;
let tree = false;
let query = "";
let searching = false;
let caseSensitive = false;
let view: ViewRow[] = [];
let sel = 0;
let selPid: number | null = null; // 使用者選過的程序：更新後繼續選著它（沒選過就停在第一列）
let top = 0;
let paused = false;
let interval = 2000;
let message = "";
let messageTime = 0;
let helpOpen = false;
let detailPid: number | null = null;
let detailArgs = "";
let confirmKill: Proc | null = null;
let headerHits: { x0: number; x1: number; key: SortKey }[] = [];
let lastClick = { t: 0, idx: -1 };

function setMessage(m: string) {
  message = m;
  messageTime = Date.now();
}

function compare(a: Proc, b: Proc) {
  let r = 0;
  if (sortKey === "cpu") r = a.cpu - b.cpu || a.rss - b.rss;
  else if (sortKey === "mem") r = a.rss - b.rss;
  else if (sortKey === "pid") r = a.pid - b.pid;
  else if (sortKey === "name") r = a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  else r = a.user.localeCompare(b.user) || a.pid - b.pid;
  if (r === 0) r = a.pid - b.pid;
  return sortDesc ? -r : r;
}

function matches(p: Proc) {
  if (!query) return true;
  const q = caseSensitive ? query : query.toLowerCase();
  const norm = (s: string) => (caseSensitive ? s : s.toLowerCase());
  return norm(p.name).includes(q) || norm(p.user).includes(q) || String(p.pid) === query || String(p.ppid) === query || norm(p.comm).includes(q);
}

/** 依排序、搜尋、樹狀檢視重建清單，保留選取的程序 */
function rebuild() {
  const keepPid = selPid;
  const procs = sys.procs;
  if (!tree) {
    view = procs.filter(matches).sort(compare).map((p) => ({ p, prefix: "", match: !!query }));
  } else {
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const kids = new Map<number, Proc[]>();
    const roots: Proc[] = [];
    for (const p of procs) {
      if (p.pid !== p.ppid && byPid.has(p.ppid)) {
        if (!kids.has(p.ppid)) kids.set(p.ppid, []);
        kids.get(p.ppid)!.push(p);
      } else roots.push(p);
    }
    // 搜尋時只顯示符合的程序和它們的上層程序
    let include: Set<number> | null = null;
    const hit = new Set<number>();
    if (query) {
      include = new Set();
      for (const p of procs) {
        if (!matches(p)) continue;
        hit.add(p.pid);
        let cur: Proc | undefined = p;
        while (cur && !include.has(cur.pid)) {
          include.add(cur.pid);
          cur = cur.pid !== cur.ppid ? byPid.get(cur.ppid) : undefined;
        }
      }
    }
    view = [];
    const walk = (p: Proc, prefix: string, last: boolean, depth: number) => {
      view.push({ p, prefix: depth === 0 ? "" : prefix + (last ? "└─ " : "├─ "), match: hit.has(p.pid) });
      const children = (kids.get(p.pid) ?? []).filter((c) => !include || include.has(c.pid)).sort(compare);
      const next = depth === 0 ? "" : prefix + (last ? "   " : "│  ");
      children.forEach((c, i) => walk(c, next, i === children.length - 1, depth + 1));
    };
    const rs = roots.filter((r) => !include || include.has(r.pid)).sort(compare);
    rs.forEach((r, i) => walk(r, "", i === rs.length - 1, 0));
  }
  const i = keepPid !== null ? view.findIndex((v) => v.p.pid === keepPid) : -1;
  sel = i >= 0 ? i : Math.max(0, Math.min(sel, view.length - 1));
  if (keepPid !== null && i < 0) selPid = null; // 程序已經結束
}

function moveSel(d: number) {
  sel = Math.max(0, Math.min(view.length - 1, sel + d));
  selPid = view[sel]?.p.pid ?? null;
}

function setSort(k: SortKey) {
  if (sortKey === k) sortDesc = !sortDesc;
  else {
    sortKey = k;
    sortDesc = SORT_DESC_DEFAULT[k];
  }
  rebuild();
  setMessage(tr(`排序：${SORT_NAMES[sortKey]}${sortDesc ? "（由大到小）" : "（由小到大）"}`, `Sort: ${SORT_NAMES[sortKey]} ${sortDesc ? "(descending)" : "(ascending)"}`));
}

// ────────────────────────────── 程序操作 ──────────────────────────────

function askKill(p: Proc | undefined) {
  if (!p) return;
  if (p.pid === process.pid) return setMessage(tr("這是 RunSysMn 自己，要離開請按 q", "That's RunSysMn itself; press q to quit"));
  if (p.pid <= 1) return setMessage(tr("不能結束系統核心程序", "Can't end a kernel process"));
  confirmKill = p;
}

function doKill(p: Proc, force: boolean) {
  confirmKill = null;
  try {
    process.kill(p.pid, force ? "SIGKILL" : "SIGTERM");
    setMessage(tr(`已送出${force ? "強制結束（SIGKILL）" : "結束（SIGTERM）"}給 ${p.name}（PID ${p.pid}）`, `Sent ${force ? "SIGKILL (force quit)" : "SIGTERM (quit)"} to ${p.name} (PID ${p.pid})`));
    if (detailPid === p.pid) detailPid = null;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    setMessage(code === "EPERM" ? tr(`沒有權限結束 ${p.name}（屬於 ${p.user}，需要 sudo）`, `No permission to end ${p.name} (owned by ${p.user}; needs sudo)`) : code === "ESRCH" ? tr(`${p.name} 已經結束了`, `${p.name} has already exited`) : tr(`無法結束：${(e as Error).message}`, `Can't end it: ${(e as Error).message}`));
  }
  setTimeout(() => collect().then(render), 400);
}

function openDetail(p: Proc | undefined) {
  if (!p) return;
  detailPid = p.pid;
  try {
    detailArgs = Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", String(p.pid)]).stdout.toString().trim();
  } catch {
    detailArgs = "";
  }
}

// ────────────────────────────── 繪製 ──────────────────────────────

function layout() {
  const rows = process.stdout.rows || 24;
  const cols = process.stdout.columns || 80;
  const wide = cols >= 100;
  // 上方資訊區的高度
  let th = rows >= 34 ? 12 : rows >= 26 ? 9 : rows >= 18 ? 6 : 0;
  if (!wide && th) th = Math.min(th, 7);
  const listH = Math.max(1, rows - 1 - th - 1 - 2);
  return { rows, cols, wide, th, listH };
}

/** 標籤 + 長條 + 文字 的一列 */
function meterRow(W: number, label: string, frac: number, text: string, color: number, t: Theme, frac2 = 0, color2?: number) {
  const bg = t.editorBg;
  const row = new Row(W).add(" " + padR(label, 8) + " ", t.hint, bg);
  const textW = Math.min(24, Math.max(14, strW(text) + 1));
  const bw = Math.max(4, W - row.w - textW - 1);
  bar(row, bw, frac, color, mix(bg, t.editorFg, 0.1), frac2, color2 ?? mix(bg, color, 0.4));
  row.add(" " + text, t.editorFg, bg);
  return row.pad(bg);
}

function sparkRow(W: number, label: string, values: number[], text: string, color: number, t: Theme) {
  const bg = t.editorBg;
  const row = new Row(W).add(" " + padR(label, 8) + " ", t.hint, bg);
  const textW = Math.min(24, Math.max(14, strW(text) + 1));
  const sw = Math.max(4, W - row.w - textW - 1);
  const max = Math.max(1, ...values.slice(-sw));
  sparkline(row, sw, values, max, () => color, bg);
  row.add(" " + text, t.editorFg, bg);
  return row.pad(bg);
}

const pctText = (p: number) => `${p.toFixed(0).padStart(3)}%`;

function summaryLines(W: number, withCpu: boolean, t: Theme): string[] {
  const lines: string[] = [];
  if (withCpu) {
    const bg = t.editorBg;
    const row = new Row(W).add(" " + padR("CPU", 8) + " ", t.hint, bg);
    const text = `${pctText(sys.cpu)}  ${os.cpus().length} ${tr("核心", "cores")}`;
    const sw = Math.max(4, W - row.w - strW(text) - 2);
    sparkline(row, sw, sys.cpuHist, 100, (v) => heat(v, t), bg);
    lines.push(row.add(" " + text, t.editorFg, bg).pad(bg));
  }
  const memPct = (sys.memUsed / Math.max(1, sys.memTotal)) * 100;
  lines.push(meterRow(W, tr("記憶體", "Memory"), sys.memUsed / Math.max(1, sys.memTotal), `${humanBytes(sys.memUsed)} / ${humanBytes(sys.memTotal, 0)} ${pctText(memPct)}`, heat(memPct, t), t, sys.memCached / Math.max(1, sys.memTotal)));
  if (sys.swapTotal > 0) lines.push(meterRow(W, tr("交換", "Swap"), sys.swapUsed / sys.swapTotal, `${humanBytes(sys.swapUsed)} / ${humanBytes(sys.swapTotal, 0)}`, hx(t.ansi[5]!), t));
  for (const d of sys.disks.slice(0, 3)) {
    const pct = (d.used / Math.max(1, d.total)) * 100;
    lines.push(meterRow(W, ell(d.label, 8), d.used / Math.max(1, d.total), `${humanBytes(d.used, 0)} / ${humanBytes(d.total, 0)} ${pctText(pct)}`, heat(pct, t), t));
  }
  lines.push(sparkRow(W, tr("下載 ↓", "Down ↓"), sys.rxHist, `${humanBytes(sys.rx)}/s`, hx(t.ansi[6]!), t));
  lines.push(sparkRow(W, tr("上傳 ↑", "Up ↑"), sys.txHist, `${humanBytes(sys.tx)}/s`, hx(t.ansi[4]!), t));
  if (sys.battery) {
    const b = sys.battery;
    const color = b.pct <= 20 ? hx(t.ansi[1]!) : heat(100 - b.pct, t);
    lines.push(meterRow(W, tr("電池", "Battery"), b.pct / 100, `${b.pct}% ${b.state}${b.remain ? " " + b.remain : ""}`, color, t));
  }
  return lines;
}

function cpuPanel(W: number, H: number, t: Theme): string[] {
  const bg = t.editorBg;
  const lines: string[] = [];
  const n = sys.cores.length || os.cpus().length;
  const la = os.loadavg().map((x) => x.toFixed(2)).join(" ");
  lines.push(
    new Row(W)
      .add(" CPU ", t.accent, bg, true)
      .add(pctText(sys.cpu).trim(), heat(sys.cpu, t), bg, true)
      .add(tr(`  ${CPU_MODEL} · ${n} 核心 · 負載 ${la}`, `  ${CPU_MODEL} · ${n} cores · load ${la}`), t.hint, bg)
      .pad(bg),
  );
  // 每個核心的長條
  const cellW = 18;
  const perRow = Math.max(1, Math.floor((W - 1) / cellW));
  const coreRows = Math.ceil(n / perRow);
  const graphH = H - 1 - coreRows;
  if (graphH >= 2) {
    // 歷史曲線：每欄一個取樣，用 ▁▂▃▄▅▆▇█ 疊出高度
    const gw = W - 7;
    const vals = sys.cpuHist.slice(-gw);
    for (let r = 0; r < graphH; r++) {
      const label = r === 0 ? "100%" : r === graphH - 1 ? "  0%" : r === Math.floor((graphH - 1) / 2) ? " 50%" : "";
      const row = new Row(W).add(" " + padL(label, 4) + " ", t.hint, bg);
      const grid = r === 0 || r === Math.floor((graphH - 1) / 2) ? mix(bg, t.editorFg, 0.06) : bg;
      row.add(" ".repeat(gw - vals.length), 0, grid);
      const level = graphH - 1 - r;
      for (const v of vals) {
        const e = Math.round((v / 100) * graphH * 8) - level * 8;
        const ch = e >= 8 ? "█" : e > 0 ? SPARK[e]! : " ";
        row.add(ch, heat(v, t), e >= 8 ? heat(v, t) : grid);
      }
      lines.push(row.pad(bg));
    }
  }
  for (let r = 0; r < coreRows && lines.length < H; r++) {
    const row = new Row(W).add(" ", 0, bg);
    for (let c = 0; c < perRow; c++) {
      const i = r * perRow + c;
      if (i >= n) break;
      const v = sys.cores[i] ?? 0;
      row.add(padL(String(i + 1), 2) + " ", t.hint, bg);
      bar(row, cellW - 9, v / 100, heat(v, t), mix(bg, t.editorFg, 0.1));
      row.add(padL(v.toFixed(0) + "%", 5) + " ", t.editorFg, bg);
    }
    lines.push(row.pad(bg));
  }
  while (lines.length < H) lines.push(new Row(W).pad(bg));
  return lines.slice(0, H);
}

function sidePanel(W: number, H: number, t: Theme): string[] {
  const bg = t.editorBg;
  const running = sys.procs.filter((p) => p.state.startsWith("R")).length;
  const lines = [
    new Row(W)
      .add(tr(" 系統 ", " System "), t.accent, bg, true)
      .add(`${os.hostname().split(".")[0]} · ${OS_NAME}`, t.editorFg, bg)
      .add(tr(` · 程序 ${sys.procs.length}（執行中 ${running}）`, ` · ${sys.procs.length} processes (${running} running)`), t.hint, bg)
      .pad(bg),
    ...summaryLines(W, false, t),
  ];
  while (lines.length < H) lines.push(new Row(W).pad(bg));
  return lines.slice(0, H);
}

interface Col {
  key: string;
  title: string;
  w: number;
  sort?: SortKey;
  right?: boolean;
}

function columns(cols: number): Col[] {
  const all: Col[] = [
    { key: "pid", title: "PID", w: 7, sort: "pid", right: true },
    { key: "ppid", title: "PPID", w: 7, right: true },
    { key: "user", title: tr("使用者", "User"), w: 12, sort: "user" },
    { key: "cpu", title: "CPU%", w: 7, sort: "cpu", right: true },
    { key: "mem", title: tr("記憶體", "Memory"), w: 9, sort: "mem", right: true },
    { key: "pmem", title: "MEM%", w: 6, sort: "mem", right: true },
    { key: "state", title: tr("狀態", "State"), w: 5 },
    { key: "etime", title: tr("執行時間", "Elapsed"), w: 12, right: true },
  ];
  // 太窄時依序拿掉比較不重要的欄位
  const drop = ["etime", "state", "pmem", "ppid", "user"];
  let list = all;
  for (const k of drop) {
    if (list.reduce((a, c) => a + c.w + 1, 0) + 28 <= cols) break;
    list = list.filter((c) => c.key !== k);
  }
  return list;
}

function etimeText(s: string) {
  // ps 的 etime：[[dd-]hh:]mm:ss
  const [d, rest] = s.includes("-") ? s.split("-") : [null, s];
  const parts = rest!.split(":");
  if (d) return tr(`${Number(d)} 天 ${parts[0]}:${parts[1]}`, `${Number(d)}d ${parts[0]}:${parts[1]}`);
  return parts.length === 3 ? `${parts[0]}:${parts[1]}:${parts[2]}` : `${parts[0]}:${parts[1]}`;
}

function cellText(c: Col, p: Proc) {
  switch (c.key) {
    case "pid": return String(p.pid);
    case "ppid": return String(p.ppid);
    case "user": return p.user;
    case "cpu": return p.cpu.toFixed(1);
    case "mem": return humanBytes(p.rss);
    case "pmem": return p.mem.toFixed(1);
    case "state": return p.state;
    case "etime": return etimeText(p.etime);
  }
  return "";
}

function render() {
  const t = theme;
  const L = layout();
  const { rows, cols } = L;
  const bg = t.editorBg;
  let out = "\x1b[?25l\x1b[H";

  if (cols < 50 || rows < 12) {
    out += "\x1b[2J\x1b[H" + new Row(cols).add(tr("視窗太小，請放大終端機（至少 50 × 12）", "Window too small; please enlarge it (at least 50 × 12)"), t.editorFg, bg).pad(bg);
    process.stdout.write(out);
    return;
  }
  const lines: string[] = [];

  // ── 標題列
  const now = new Date();
  const clock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
  const right = `${paused ? tr("⏸ 已暫停", "⏸ Paused") : tr(`每 ${interval / 1000} 秒更新`, `every ${interval / 1000}s`)}  ${clock} `;
  const head = new Row(cols).add(" RunSysMn ", t.accentFg, t.accent, true).add(tr(` 開機 ${duration(os.uptime())}`, ` up ${duration(os.uptime())}`), t.statusFg, t.tabBg);
  if (!L.wide) head.add(tr(` · 負載 ${os.loadavg().map((x) => x.toFixed(2)).join(" ")}`, ` · load ${os.loadavg().map((x) => x.toFixed(2)).join(" ")}`), t.hint, t.tabBg);
  head.to(cols - strW(right), t.tabBg).add(right, paused ? t.modified : t.hint, t.tabBg, paused);
  lines.push(head.pad(t.tabBg));

  // ── 上方資訊區
  if (L.th) {
    if (L.wide) {
      const lw = Math.floor(cols * 0.55);
      const left = cpuPanel(lw, L.th, t);
      const rightP = sidePanel(cols - lw - 1, L.th, t);
      for (let i = 0; i < L.th; i++) lines.push(left[i]! + FG(t.border) + BG(bg) + "│" + rightP[i]!);
    } else {
      const s = summaryLines(cols, true, t);
      for (let i = 0; i < L.th; i++) lines.push(s[i] ?? new Row(cols).pad(bg));
    }
  }

  // ── 程序清單標題
  const cs = columns(cols);
  const fixedW = cs.reduce((a, c) => a + c.w + 1, 0);
  const nameW = Math.max(8, cols - fixedW - 2);
  const hdrBg = t.sideBg;
  const hdr = new Row(cols).add(" ", t.hint, hdrBg);
  headerHits = [];
  const arrow = sortDesc ? "▾" : "▴";
  for (const c of cs) {
    const active = c.sort === sortKey && (c.key !== "pmem" || !cs.some((x) => x.key === "mem"));
    const title = c.title + (active ? arrow : "");
    const x0 = hdr.w;
    hdr.add((c.right ? padL(title, c.w) : padR(title, c.w)) + " ", active ? t.accent : t.hint, hdrBg, active);
    if (c.sort) headerHits.push({ x0, x1: hdr.w, key: c.sort });
  }
  const x0 = hdr.w;
  const nameActive = sortKey === "name";
  hdr.add((tree ? tr("名稱（樹狀）", "Name (tree)") : tr("名稱", "Name")) + (nameActive ? arrow : ""), nameActive ? t.accent : t.hint, hdrBg, nameActive);
  headerHits.push({ x0, x1: x0 + nameW, key: "name" });
  lines.push(hdr.pad(hdrBg));

  // ── 程序清單
  if (sel < top) top = sel;
  if (sel >= top + L.listH) top = sel - L.listH + 1;
  top = Math.max(0, Math.min(top, Math.max(0, view.length - L.listH)));
  const me = os.userInfo().username;
  const q = caseSensitive ? query : query.toLowerCase();
  for (let i = 0; i < L.listH; i++) {
    const v = view[top + i];
    const row = new Row(cols);
    if (!v) {
      if (i === 0 && !view.length) row.add(sys.updated ? tr(`  沒有符合「${query}」的程序`, `  No processes match "${query}"`) : tr("  讀取中…", "  Loading…"), t.hint, bg);
      lines.push(row.pad(bg));
      continue;
    }
    const p = v.p;
    const cur = top + i === sel;
    const rbg = cur ? t.selection : bg;
    const dim = query && !v.match; // 樹狀搜尋時，只是上層程序（不符合）的列變暗
    row.add(" ", 0, rbg);
    for (const c of cs) {
      const text = cut(cellText(c, p), c.w);
      let fg: string | number = t.hint;
      if (c.key === "cpu") fg = p.cpu >= 1 ? heat(Math.min(100, p.cpu), t) : t.hint;
      else if (c.key === "mem" || c.key === "pmem") fg = p.mem >= 5 ? heat(Math.min(100, p.mem * 4), t) : t.hint;
      else if (c.key === "pid") fg = cur ? t.gutterActive : t.gutter;
      else if (c.key === "user") fg = p.user === me ? t.editorFg : t.hint;
      else if (c.key === "state" && p.state.startsWith("R")) fg = t.string;
      row.add((c.right ? padL(text, c.w) : padR(text, c.w)) + " ", dim ? t.hint : fg, rbg);
    }
    if (v.prefix) row.add(v.prefix, t.border, rbg);
    const nm = ell(p.name, Math.max(4, nameW - strW(v.prefix)));
    const nfg = dim ? t.hint : p.pid === process.pid ? t.accent : t.editorFg;
    const mi = q && v.match ? (caseSensitive ? nm : nm.toLowerCase()).indexOf(q) : -1;
    if (mi >= 0) {
      row.add(nm.slice(0, mi), nfg, rbg).add(nm.slice(mi, mi + q.length), t.matchFg, t.matchBg, true).add(nm.slice(mi + q.length), nfg, rbg);
    } else row.add(nm, nfg, rbg, cur);
    lines.push(row.pad(rbg));
  }

  // ── 狀態列
  const parts = [tr(`程序 ${sys.procs.length} 個`, `${sys.procs.length} processes`)];
  if (query) parts.push(tr(`篩選「${query}」符合 ${view.filter((v) => v.match).length} 個${caseSensitive ? "（區分大小寫）" : ""}`, `filter "${query}": ${view.filter((v) => v.match).length} match${caseSensitive ? " (case-sensitive)" : ""}`));
  parts.push(tr(`排序：${SORT_NAMES[sortKey]} ${arrow}`, `sort: ${SORT_NAMES[sortKey]} ${arrow}`));
  if (tree) parts.push(tr("樹狀檢視", "tree view"));
  const sp = view[sel]?.p;
  const st = new Row(cols).add(" " + parts.join("　·　"), t.statusFg, t.statusBg);
  const stRight = sp ? ell(`PID ${sp.pid} · ${sp.name}`, Math.max(0, cols - st.w - 3)) + " " : "";
  st.to(Math.max(st.w + 1, cols - strW(stRight)), t.statusBg).add(stRight, t.statusFg, t.statusBg);
  lines.push(st.pad(t.statusBg));

  // ── 訊息列
  const msg = new Row(cols);
  let cursorX: number | null = null;
  if (confirmKill) {
    const p = confirmKill;
    msg.add(tr(`結束 ${p.name}（PID ${p.pid}）？`, `End ${p.name} (PID ${p.pid})?`), t.msgFg, t.msgBg, true).add(tr("  (y) 結束  (f) 強制結束  (n / Esc) 取消", "  (y) End  (f) Force quit  (n / Esc) Cancel"), t.hint, t.msgBg);
  } else if (searching) {
    msg.add(tr("搜尋：", "Search: "), t.msgFg, t.msgBg, true).add(query, t.msgFg, t.msgBg);
    cursorX = msg.w;
    msg.add(tr(`（${caseSensitive ? "區分" : "不區分"}大小寫，Tab 切換；Enter 完成，Esc 清除）`, `  (${caseSensitive ? "case-sensitive" : "ignore case"}, Tab toggles; Enter done, Esc clear)`), t.hint, t.msgBg);
  } else if (message && Date.now() - messageTime < MESSAGE_MS) {
    msg.add(" " + message, t.msgFg, t.msgBg);
  } else {
    msg.add(tr(" ↑↓ 選取  Enter 詳細  x 結束程序  c/m/p/n/u 排序  r 反向  t 樹狀  / 搜尋  空白 暫停  +/- 間隔  ? 說明  q 離開", " ↑↓ select  Enter details  x end  c/m/p/n/u sort  r reverse  t tree  / search  Space pause  +/- interval  ? help  q quit"), t.hint, t.msgBg);
  }
  lines.push(msg.pad(t.msgBg));

  out += lines.slice(0, rows).join("\r\n");
  if (detailPid !== null) out += renderDetail(L, t);
  if (helpOpen) out += renderHelp(L, t);
  if (cursorX !== null) out += `\x1b[${rows};${cursorX + 1}H\x1b[6 q\x1b[?25h`;
  process.stdout.write(out);
}

/** 浮動視窗：置中的方框，每列是預先排好的 Row */
function popup(L: ReturnType<typeof layout>, t: Theme, title: string, body: { text: string; fg?: string | number; bold?: boolean }[], footer: string, wantW: number) {
  const w = Math.min(L.cols - 4, wantW);
  const h = Math.min(L.rows - 2, body.length + 4);
  const x = Math.floor((L.cols - w) / 2);
  const y = Math.max(0, Math.floor((L.rows - h) / 2));
  const pbg = t.sideBg;
  let out = "";
  const line = (i: number, s: string) => (out += `\x1b[${y + i + 1};${x + 1}H` + s);
  line(0, new Row(w).add(" " + title, t.accentFg, t.accent, true).pad(t.accent));
  line(1, new Row(w).pad(pbg));
  for (let i = 0; i < h - 4; i++) {
    const b = body[i]!;
    line(i + 2, new Row(w).add("  " + b.text, b.fg ?? t.sideFg, pbg, b.bold).pad(pbg));
  }
  line(h - 2, new Row(w).pad(pbg));
  line(h - 1, new Row(w).add("  " + footer, t.hint, pbg).pad(pbg));
  return out;
}

/** 把長字串依寬度切成多列 */
function wrapText(s: string, width: number): string[] {
  const out: string[] = [];
  let cur = "";
  for (const ch of s) {
    if (strW(cur + ch) > width) {
      out.push(cur);
      cur = "";
    }
    cur += ch;
  }
  if (cur || !out.length) out.push(cur);
  return out;
}

function renderDetail(L: ReturnType<typeof layout>, t: Theme) {
  const p = sys.procs.find((x) => x.pid === detailPid);
  const w = Math.min(L.cols - 4, 90);
  if (!p) return popup(L, t, tr("程序詳細資料", "Process details"), [{ text: tr(`PID ${detailPid} 已經結束了`, `PID ${detailPid} has exited`), fg: t.hint }], tr("Esc 關閉", "Esc close"), w);
  const parent = sys.procs.find((x) => x.pid === p.ppid);
  const children = sys.procs.filter((x) => x.ppid === p.pid && x.pid !== p.pid).length;
  const kv = (k: string, v: string) => padR(k, isEn() ? 12 : 10) + v;
  const body: { text: string; fg?: string | number; bold?: boolean }[] = [
    { text: p.name, fg: t.accent, bold: true },
    { text: "" },
    { text: kv("PID", String(p.pid)) },
    { text: kv(tr("上層程序", "Parent"), `${p.ppid}${parent ? tr(`（${parent.name}）`, ` (${parent.name})`) : ""}`) },
    { text: kv(tr("子程序", "Children"), tr(`${children} 個`, String(children))) },
    { text: kv(tr("使用者", "User"), p.user) },
    { text: kv(tr("狀態", "State"), `${p.state}  ${stateText(p.state)}`) },
    { text: kv("CPU", tr(`${p.cpu.toFixed(1)}%　累計 CPU 時間 ${duration(p.time)}（${p.time.toFixed(1)} 秒）`, `${p.cpu.toFixed(1)}%   total CPU time ${duration(p.time)} (${p.time.toFixed(1)}s)`)) },
    { text: kv(tr("記憶體", "Memory"), tr(`${humanBytes(p.rss)}（${p.mem.toFixed(1)}%）`, `${humanBytes(p.rss)} (${p.mem.toFixed(1)}%)`)) },
    { text: kv(tr("執行時間", "Elapsed"), etimeText(p.etime)) },
    { text: kv(tr("執行檔", "Executable"), "") },
  ];
  for (const l of wrapText(p.comm, w - 6)) body.push({ text: "  " + l, fg: t.string });
  body.push({ text: kv(tr("完整指令", "Command"), "") });
  const args = wrapText(detailArgs || p.comm, w - 6);
  const room = Math.max(1, L.rows - 6 - body.length);
  for (const l of args.slice(0, room)) body.push({ text: "  " + l, fg: t.string });
  if (args.length > room) body[body.length - 1]!.text += "…";
  return popup(L, t, tr(`程序詳細資料 — PID ${p.pid}`, `Process details — PID ${p.pid}`), body, tr("x 結束這個程序　Esc / Enter 關閉", "x end this process   Esc / Enter close"), w);
}

function stateText(s: string) {
  const m: Record<string, string> = isEn() ? { R: "running", S: "sleeping", I: "idle", T: "stopped", U: "waiting", Z: "zombie", D: "waiting for I/O" } : { R: "執行中", S: "睡眠", I: "閒置", T: "已停止", U: "等待中", Z: "殭屍程序", D: "等待 I/O" };
  return m[s[0]!] ?? "";
}

const HELP: [string, string][] = [
  ["↑↓ / j k", tr("選取程序", "Select a process")],
  ["PgUp / PgDn", tr("翻頁", "Page up / down")],
  ["Home End / g G", tr("第一個 / 最後一個", "First / last")],
  ["Enter", tr("程序詳細資料（完整指令、上層程序…）", "Process details (full command, parent…)")],
  ["x / Delete", tr("結束程序（會先確認，f 強制結束）", "End process (asks first; f to force)")],
  ["c m p n u", tr("依 CPU / 記憶體 / PID / 名稱 / 使用者排序", "Sort by CPU / memory / PID / name / user")],
  ["r", tr("反向排序（再按一次同一個排序鍵也可以）", "Reverse sort (or press the same sort key again)")],
  ["t", tr("樹狀檢視（父子關係）", "Tree view (parent / child)")],
  ["/", tr("搜尋：名稱、使用者、PID、PPID", "Search: name, user, PID, PPID")],
  [tr("Tab（搜尋時）", "Tab (searching)"), tr("切換是否區分大小寫", "Toggle case sensitivity")],
  [tr("空白鍵", "Space"), tr("暫停 / 繼續更新", "Pause / resume updates")],
  ["+ / -", tr("調整更新間隔（1–10 秒）", "Update interval (1–10 s)")],
  ["q / Ctrl-Q", tr("離開", "Quit")],
];

function renderHelp(L: ReturnType<typeof layout>, t: Theme) {
  const keyW = Math.max(...HELP.map(([k]) => strW(k)));
  const body = HELP.map(([k, v]) => ({ text: padR(k, keyW) + "   " + v }));
  body.push({ text: "" }, { text: tr("滑鼠：點選、雙擊看詳細資料、滾輪捲動、點欄位標題排序", "Mouse: click to select, double-click for details, wheel to scroll, click a header to sort"), fg: t.hint } as never);
  return popup(L, t, tr(`RunSysMn ${VERSION} 快捷鍵`, `RunSysMn ${VERSION} shortcuts`), body, tr("按任意鍵關閉", "Press any key to close"), keyW + 50);
}

// ────────────────────────────── 輸入 ──────────────────────────────

interface Key {
  name: string;
  text?: string;
  mouse?: { b: number; x: number; y: number; release: boolean };
}

function parseKeys(s: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  s = s.replace(/\x1b\[20[01]~/g, "");
  while (i < s.length) {
    const c = s[i]!;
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
      const cp = s.codePointAt(i)!;
      const ch = String.fromCodePoint(cp);
      keys.push({ name: "text", text: ch });
      i += ch.length;
      continue;
    }
    i++;
  }
  return keys;
}

function handleKey(k: Key) {
  if (k.name === "mouse") return handleMouse(k.mouse!);
  if (k.name === "ctrl-q" || (k.name === "ctrl-c" && !searching && !confirmKill)) return quit();
  if (helpOpen) {
    helpOpen = false;
    return;
  }
  if (confirmKill) {
    const p = confirmKill;
    const c = k.name === "text" ? k.text! : k.name;
    if (c === "y" || c === "Y" || c === "enter") doKill(p, false);
    else if (c === "f" || c === "F") doKill(p, true);
    else if (["n", "N", "esc", "q", "ctrl-c"].includes(c)) {
      confirmKill = null;
      setMessage(tr("已取消", "Cancelled"));
    }
    return;
  }
  if (detailPid !== null) {
    if (k.name === "text" && k.text === "x") askKill(sys.procs.find((p) => p.pid === detailPid));
    else if (["esc", "enter", "backspace"].includes(k.name) || k.text === "q") detailPid = null;
    return;
  }
  if (searching) return searchKey(k);

  const h = layout().listH;
  switch (k.name) {
    case "up": return moveSel(-1);
    case "down": return moveSel(1);
    case "pageup": return moveSel(-h);
    case "pagedown": return moveSel(h);
    case "home": return moveSel(-Infinity);
    case "end": return moveSel(Infinity);
    case "enter": return openDetail(view[sel]?.p);
    case "delete": return askKill(view[sel]?.p);
    case "esc":
      if (query) {
        query = "";
        rebuild();
      }
      return;
  }
  if (k.name !== "text") return;
  switch (k.text) {
    case "k": return moveSel(-1);
    case "j": return moveSel(1);
    case "g": return moveSel(-Infinity);
    case "G": return moveSel(Infinity);
    case "x": return askKill(view[sel]?.p);
    case "c": return setSort("cpu");
    case "m": return setSort("mem");
    case "p": return setSort("pid");
    case "n": return setSort("name");
    case "u": return setSort("user");
    case "r":
      sortDesc = !sortDesc;
      rebuild();
      return setMessage(tr(`排序：${SORT_NAMES[sortKey]}${sortDesc ? "（由大到小）" : "（由小到大）"}`, `Sort: ${SORT_NAMES[sortKey]} ${sortDesc ? "(descending)" : "(ascending)"}`));
    case "t":
      tree = !tree;
      rebuild();
      return setMessage(tree ? tr("樹狀檢視：子程序縮排在上層程序下面", "Tree view: children are indented under their parent") : tr("一般檢視", "Flat view"));
    case "/":
      searching = true;
      return;
    case " ":
      paused = !paused;
      return setMessage(paused ? tr("已暫停更新（空白鍵繼續）", "Updates paused (Space to resume)") : tr("繼續更新", "Updates resumed"));
    case "+":
    case "=":
      interval = Math.min(10_000, interval + 1000);
      return setMessage(tr(`每 ${interval / 1000} 秒更新`, `Updating every ${interval / 1000}s`));
    case "-":
      interval = Math.max(1000, interval - 1000);
      return setMessage(tr(`每 ${interval / 1000} 秒更新`, `Updating every ${interval / 1000}s`));
    case "?":
      helpOpen = true;
      return;
    case "q": return quit();
  }
}

function searchKey(k: Key) {
  switch (k.name) {
    case "esc":
    case "ctrl-c":
      searching = false;
      query = "";
      break;
    case "enter":
      searching = false;
      return;
    case "up":
    case "down":
      searching = false;
      return moveSel(k.name === "up" ? -1 : 1);
    case "tab":
      caseSensitive = !caseSensitive;
      break;
    case "backspace":
      query = [...query].slice(0, -1).join("");
      break;
    case "text":
      query += k.text;
      break;
    default:
      return;
  }
  selPid = null;
  sel = 0;
  rebuild();
  const first = view.findIndex((v) => v.match);
  if (first >= 0) {
    sel = first;
    selPid = view[first]!.p.pid;
  }
}

function handleMouse(m: { b: number; x: number; y: number; release: boolean }) {
  if (m.release || m.b & 32) return;
  if (helpOpen) return void (helpOpen = false);
  if (detailPid !== null) return void (detailPid = null);
  if (confirmKill) return;
  if (m.b & 64) return moveSel(m.b & 1 ? 3 : -3);
  if ((m.b & 3) !== 0) return;
  const L = layout();
  const hdrY = 1 + L.th;
  if (m.y === hdrY) {
    const hit = headerHits.find((h) => m.x >= h.x0 && m.x < h.x1);
    if (hit) setSort(hit.key);
    return;
  }
  if (m.y > hdrY && m.y <= hdrY + L.listH) {
    const idx = top + m.y - hdrY - 1;
    if (idx >= view.length) return;
    const now = Date.now();
    if (idx === sel && lastClick.idx === idx && now - lastClick.t < DOUBLE_CLICK_MS) {
      lastClick = { t: 0, idx: -1 };
      return openDetail(view[idx]!.p);
    }
    sel = idx;
    selPid = view[idx]!.p.pid;
    lastClick = { t: now, idx };
  }
}

// ────────────────────────────── 啟動與結束 ──────────────────────────────

function restoreTerminal() {
  process.stdout.write("\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[0 q\x1b[0m\x1b[?1049l\x1b[?25h");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
}

function quit(): never {
  restoreTerminal();
  process.exit(0);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(tr("RunSysMn 需要在終端機中執行", "RunSysMn must be run in a terminal"));
  process.exit(1);
}

process.on("uncaughtException", (e) => {
  restoreTerminal();
  console.error(e);
  process.exit(1);
});
process.on("SIGTERM", quit);
process.on("SIGHUP", quit);

process.stdout.write("\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?25l\x1b]0;" + tr("系統監視器", "System Monitor") + "\x07");
process.stdin.setRawMode(true);
process.stdin.resume();

const decoder = new TextDecoder();
process.stdin.on("data", (buf: Buffer) => {
  for (const k of parseKeys(decoder.decode(buf, { stream: true }))) handleKey(k);
  render();
});
process.stdout.on("resize", render);

// 第一次取樣後，很快再取一次，讓 CPU% 和網路速度馬上有數字
sampleCpu();
render();
async function tick() {
  if (!paused) {
    await collect();
    theme = readTheme();
  }
  render();
  setTimeout(tick, interval);
}
setTimeout(async () => {
  await collect();
  render();
  setTimeout(tick, 700);
}, 300);
