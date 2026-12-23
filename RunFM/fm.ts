#!/usr/bin/env bun
/**
 * RunFM — 用 Bun 寫的終端機檔案管理器
 *
 * 用法：RunFM [資料夾或檔案]
 *
 * 移動   ↑↓ / j k 移動  → / l / Enter 進入資料夾或開啟檔案  ← / h / Backspace 上一層
 *        PgUp / PgDn 翻頁  Home / End / g / G 第一個 / 最後一個  ~ 家目錄
 *        0–9 輸入編號直接跳過去（0 是上一層 ..）
 * 開啟   Enter 文字檔用 RunCode 開啟、其他用系統預設程式  e 一律用 RunCode  o 一律用系統程式
 * 選取   空白鍵 標記 / 取消標記（可以標記多個一起處理）
 * 檔案   c 複製  x 剪下  p 貼上（同名自動改名，不會覆蓋）  d 刪除（移到垃圾桶，會先確認）
 *        r 重新命名  n 新增檔案  m 新增資料夾  y 複製完整路徑
 * 壓縮   z 壓縮選取的項目（.zip / .tar.gz / .tar.bz2 / .tar.xz，Tab 切換格式）
 *        Enter 進入壓縮檔檢視內容（可以預覽、開啟裡面的檔案）  u 解壓縮（在壓縮檔裡只解出選取的項目）
 *        壓縮 / 解壓縮在背景執行，Esc 取消；已存在的檔案不會被覆蓋
 * 下載   w 輸入網址下載到目前的資料夾（http / https；顯示進度、速度、剩餘時間，Esc 取消）
 * 檢視   / 搜尋（即時篩選）  . 顯示 / 隱藏隱藏檔  s 切換排序（名稱 / 大小 / 時間）  i 預覽窗格
 *        刪除預設移到系統垃圾桶；可用環境變數 RUNFM_TRASH 指定垃圾桶資料夾
 * 其他   ? 說明  q / Ctrl-Q 離開   滑鼠：點選、雙擊開啟、滾輪捲動、點路徑跳轉、點欄位標題排序
 */

import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { detectSyntax, highlightLine, hlColor } from "../RunCode/syntax";
import { allInOneCommand } from "../RunCode/allinone";
import { appsDir, findApps } from "../RunCode/apps";
import { canTrash as systemCanTrash, copyToClipboard, moveToTrash as systemTrash, openWithDefaultApp } from "../RunCode/clipboard";
import { L as tr, plural } from "../RunCode/i18n";
import { BG, FG, THEMES, type Theme } from "../RunCode/themes";
import type { Subprocess } from "bun";
import {
  ARC_EXTS,
  archiveKind,
  canStrip,
  compressCommand,
  extractCommand,
  firstLine,
  listArchive,
  readArchiveFile,
  stripArchiveExt,
  type ArcEntry,
  type ArcKind,
} from "./archive";

const VERSION = "0.1.0";
const DOUBLE_CLICK_MS = 450;
const NUMBER_TIMEOUT_MS = 1000;
const MESSAGE_MS = 5000;
const PREVIEW_BYTES = 64 * 1024;

// ────────────────────────────── 佈景主題（和 RunCode / RunOS 共用設定） ──────────────────────────────

const CONFIG_PATH = join(homedir(), ".config", "runcode", "config.json");

function readTheme(): Theme {
  try {
    const name = JSON.parse(readFileSync(CONFIG_PATH, "utf8")).theme;
    return THEMES.find((t) => t.name === name) ?? THEMES[0]!;
  } catch {
    return THEMES[0]!;
  }
}

let theme = readTheme();

// ────────────────────────────── 文字寬度工具 ──────────────────────────────

const strW = (s: string) => Bun.stringWidth(s);

/** 截斷到 width 欄（不加省略號） */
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

/** 截斷到 width 欄，太長時結尾加「…」 */
function ell(s: string, width: number) {
  if (strW(s) <= width) return s;
  return cut(s, width - 1) + "…";
}

const padR = (s: string, width: number) => s + " ".repeat(Math.max(0, width - strW(s)));
const padL = (s: string, width: number) => " ".repeat(Math.max(0, width - strW(s))) + s;

const tildify = (p: string) => (p === homedir() || p.startsWith(homedir() + sep) ? "~" + p.slice(homedir().length) : p);

/** 一列畫面：依序加上有顏色的文字，最後補滿背景色 */
class Row {
  s = "";
  w = 0;
  constructor(private width: number) {}
  add(text: string, fg: string | number, bg: string | number, bold = false) {
    const t = cut(text, this.width - this.w);
    if (!t) return this;
    this.s += "\x1b[0m" + (bold ? "\x1b[1m" : "") + FG(fg) + BG(bg) + t;
    this.w += strW(t);
    return this;
  }
  pad(bg: string | number) {
    if (this.w < this.width) this.s += "\x1b[0m" + BG(bg) + " ".repeat(this.width - this.w);
    this.w = this.width;
    return this.s + "\x1b[0m";
  }
}

// ────────────────────────────── 檔案資料 ──────────────────────────────

interface Entry {
  name: string;
  path: string;
  isDir: boolean;
  isLink: boolean;
  target?: string;
  size: number;
  mtime: number;
  mode: number;
  hidden: boolean;
  exec: boolean;
  parent?: boolean; // 「..」上一層
  broken?: boolean;
  inner?: string; // 壓縮檔裡的路徑（瀏覽壓縮檔時）
}

function readEntries(dir: string): Entry[] {
  const out: Entry[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const hidden = name.startsWith(".");
    try {
      const ls = lstatSync(p);
      const isLink = ls.isSymbolicLink();
      let st = ls;
      let target: string | undefined;
      let broken = false;
      if (isLink) {
        try {
          target = readlinkSync(p);
        } catch {}
        try {
          st = statSync(p);
        } catch {
          broken = true;
        }
      }
      const isDir = st.isDirectory();
      out.push({ name, path: p, isDir, isLink, target, size: st.size, mtime: st.mtimeMs, mode: st.mode, hidden, exec: !isDir && (st.mode & 0o111) !== 0, broken });
    } catch {
      out.push({ name, path: p, isDir: false, isLink: false, size: 0, mtime: 0, mode: 0, hidden, exec: false, broken: true });
    }
  }
  return out;
}

function humanSize(n: number) {
  if (n < 1024) return `${n} B`;
  const units = ["K", "M", "G", "T"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) (v /= 1024), i++;
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function shortTime(ms: number) {
  if (!ms) return "";
  const d = new Date(ms);
  const p2 = (n: number) => String(n).padStart(2, "0");
  if (d.getFullYear() === new Date().getFullYear()) return `${p2(d.getMonth() + 1)}/${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  return `${d.getFullYear()}/${p2(d.getMonth() + 1)}/${p2(d.getDate())}`;
}

function permString(e: Entry) {
  const m = e.mode;
  const r = (b: number, c: string) => (m & b ? c : "-");
  return (
    (e.isDir ? "d" : e.isLink ? "l" : "-") +
    r(0o400, "r") + r(0o200, "w") + r(0o100, "x") +
    r(0o040, "r") + r(0o020, "w") + r(0o010, "x") +
    r(0o004, "r") + r(0o002, "w") + r(0o001, "x")
  );
}

/** 同名時自動改名：a.txt → a 2.txt → a 3.txt */
function uniqueName(dir: string, name: string, isDir: boolean) {
  if (!existsSync(join(dir, name))) return join(dir, name);
  const ext = isDir || name.startsWith(".") && name.indexOf(".", 1) < 0 ? "" : extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  for (let i = 2; ; i++) {
    const p = join(dir, `${base} ${i}${ext}`);
    if (!existsSync(p)) return p;
  }
}

/** 讀前面一段判斷是不是文字檔 */
function sniff(path: string, bytes = PREVIEW_BYTES): { text: string | null; binary: boolean } {
  try {
    const fd = openSync(path, "r");
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    closeSync(fd);
    return sniffBuffer(buf.subarray(0, n));
  } catch {
    return { text: null, binary: false };
  }
}

function sniffBuffer(data: Uint8Array): { text: string | null; binary: boolean } {
  if (data.includes(0)) return { text: null, binary: true };
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(data), binary: false };
}

// ────────────────────────────── 狀態 ──────────────────────────────

type SortKey = "name" | "size" | "time";

let cwd = homedir();
let entries: Entry[] = [];
let view: Entry[] = [];
let sel = 0;
let top = 0;
let showHidden = false;
let sortKey: SortKey = "name";
let showPreview = true;
let query = "";
let searching = false;
let marked = new Set<string>();
let clip: { mode: "copy" | "cut"; paths: string[] } | null = null;
let message = "";
let messageTime = 0;
let helpOpen = false;
let numBuf = "";
let numTime = 0;
const lastSelected = new Map<string, string>(); // 每個資料夾上次選到哪個項目

/** 正在瀏覽的壓縮檔（null = 一般資料夾） */
interface ArcView {
  path: string;
  kind: ArcKind;
  entries: ArcEntry[];
  inner: string; // 壓縮檔裡目前的資料夾，"" 是最上層
}
let arc: ArcView | null = null;
const vpath = (a: ArcView, inner: string) => `${a.path}//${inner}`; // 壓縮檔裡項目的虛擬路徑

/** 背景工作（壓縮 / 解壓縮 / 下載） */
interface Job {
  label: string;
  start: number;
  cancel: () => void;
  output?: string; // 寫出中的檔案，用來顯示進度、取消時刪掉
  progress?: () => string; // 自訂的進度文字（下載用）
  cancelled: boolean;
}
let job: Job | null = null;

interface Prompt {
  label: string;
  value: string;
  pos: number; // 游標位置（字串索引）
  hint: string;
  raw?: boolean; // y/n 確認：按鍵直接交給 onKey
  onKey?: (key: Key) => void;
  onTab?: (p: Prompt) => void;
  onDone: (v: string | null) => void;
}
let prompt: Prompt | null = null;

// 滑鼠點擊範圍
let crumbHits: { x0: number; x1: number; path: string; inner?: string }[] = [];
let headerHits: { x0: number; x1: number; key: SortKey }[] = [];
let lastClick = { t: 0, idx: -1 };

function setMessage(m: string) {
  message = m;
  messageTime = Date.now();
}

// ────────────────────────────── 瀏覽 ──────────────────────────────

function sortEntries(list: Entry[]) {
  const byName = (a: Entry, b: Entry) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  return list.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (sortKey === "size" && !a.isDir) return b.size - a.size || byName(a, b);
    if (sortKey === "time") return b.mtime - a.mtime || byName(a, b);
    return byName(a, b);
  });
}

/** 依隱藏檔、搜尋、排序重建清單，盡量保留目前的選取 */
function rebuild(selectPath?: string) {
  const keep = selectPath ?? view[sel]?.path;
  const q = query.toLowerCase();
  let list = entries.filter((e) => (showHidden || !e.hidden) && (!q || e.name.toLowerCase().includes(q)));
  list = sortEntries(list);
  const parentDir = arc ? vpath(arc, parentInner(arc.inner)) : dirname(cwd);
  const hasUp = arc ? true : parentDir !== cwd;
  view = hasUp && !q ? [{ name: "..", path: parentDir, isDir: true, isLink: false, size: 0, mtime: 0, mode: 0, hidden: false, exec: false, parent: true }, ...list] : list;
  const i = keep ? view.findIndex((e) => e.path === keep) : -1;
  sel = i >= 0 ? i : Math.max(0, Math.min(sel, view.length - 1));
}

function refresh(selectPath?: string) {
  if (arc) {
    entries = arcEntries(arc);
    return rebuild(selectPath);
  }
  try {
    entries = readEntries(cwd);
  } catch (e) {
    setMessage(tr(`無法讀取：${(e as Error).message}`, `Can't read: ${(e as Error).message}`));
    entries = [];
  }
  for (const p of [...marked]) if (!existsSync(p)) marked.delete(p);
  rebuild(selectPath);
}

const parentInner = (inner: string) => (inner.includes("/") ? inner.slice(0, inner.lastIndexOf("/")) : "");

/** 壓縮檔裡某個資料夾的內容，轉成和一般檔案一樣的 Entry */
function arcEntries(a: ArcView): Entry[] {
  return a.entries
    .filter((e) => parentInner(e.path) === a.inner && e.path !== a.inner)
    .map((e) => {
      const name = e.path.slice(a.inner ? a.inner.length + 1 : 0);
      return {
        name,
        path: vpath(a, e.path),
        inner: e.path,
        isDir: e.isDir,
        isLink: !!e.link,
        target: e.link,
        size: e.size,
        mtime: e.mtime,
        mode: e.mode,
        hidden: name.startsWith("."),
        exec: !e.isDir && (e.mode & 0o111) !== 0,
      };
    });
}

function setTitle() {
  const where = arc ? `${tildify(arc.path)}${arc.inner ? "/" + arc.inner : ""}` : tildify(cwd);
  process.stdout.write(`\x1b]0;${where}\x07`); // 視窗標題（在 RunOS 裡會顯示在標題列）
}

/** 進入壓縮檔，像資料夾一樣瀏覽 */
function enterArchive(path: string) {
  const kind = archiveKind(path);
  if (!kind) return;
  let list: ArcEntry[];
  try {
    list = listArchive(path, kind);
  } catch (e) {
    return setMessage(tr(`無法讀取壓縮檔：${(e as Error).message}`, `Can't read archive: ${(e as Error).message}`));
  }
  lastSelected.set(cwd, path);
  arc = { path, kind, entries: list, inner: "" };
  query = "";
  searching = false;
  marked.clear();
  top = 0;
  sel = 0;
  refresh();
  const files = list.filter((e) => !e.isDir);
  setMessage(tr(`壓縮檔 ${basename(path)}（${kind}）：${files.length} 個檔案，解壓縮後 ${humanSize(files.reduce((a, e) => a + e.size, 0))}　按 u 解壓縮、← 離開`, `Archive ${basename(path)} (${kind}): ${plural(files.length, "file")}, ${humanSize(files.reduce((a, e) => a + e.size, 0))} unpacked   u extract, ← leave`));
  setTitle();
}

function arcCd(inner: string, selectPath?: string) {
  if (!arc) return;
  const cur = view[sel];
  if (cur && !cur.parent) lastSelected.set(vpath(arc, arc.inner), cur.path);
  arc.inner = inner;
  query = "";
  searching = false;
  marked.clear();
  top = 0;
  sel = 0;
  refresh(selectPath ?? lastSelected.get(vpath(arc, inner)));
  setTitle();
}

function leaveArchive() {
  if (!arc) return;
  const p = arc.path;
  arc = null;
  query = "";
  marked.clear();
  refresh(p);
  setTitle();
}

function cd(dir: string, selectPath?: string) {
  dir = resolve(dir);
  try {
    readdirSync(dir);
  } catch (e) {
    return setMessage(tr(`無法開啟資料夾：${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`, `Can't open folder: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`));
  }
  if (arc) leaveArchive();
  const cur = view[sel];
  if (cur && !cur.parent) lastSelected.set(cwd, cur.path);
  const from = cwd;
  cwd = dir;
  query = "";
  searching = false;
  marked.clear();
  top = 0;
  sel = 0;
  entries = [];
  view = [];
  // 回到上一層時，選到剛剛離開的資料夾
  const back = from.startsWith(dir + sep) || dir === sep ? join(dir, from.slice(dir.length).split(sep).filter(Boolean)[0] ?? "") : undefined;
  refresh(selectPath ?? (back && back !== dir ? back : lastSelected.get(dir)));
  setTitle();
}

function goParent() {
  if (arc) {
    if (!arc.inner) return leaveArchive();
    return arcCd(parentInner(arc.inner), vpath(arc, arc.inner));
  }
  if (dirname(cwd) !== cwd) cd(dirname(cwd));
}

function listHeight() {
  return Math.max(1, (process.stdout.rows || 24) - 4);
}

function moveSel(delta: number) {
  sel = Math.max(0, Math.min(view.length - 1, sel + delta));
}

function jumpToNumber(digit: string) {
  const now = Date.now();
  numBuf = now - numTime < NUMBER_TIMEOUT_MS ? numBuf + digit : digit;
  numTime = now;
  const n = Number(numBuf);
  const hasParent = view[0]?.parent;
  const idx = hasParent ? n : n - 1;
  if (idx >= 0 && idx < view.length) {
    sel = idx;
    setMessage(tr(`跳到 ${numBuf}：${view[idx]!.name}`, `Jumped to ${numBuf}: ${view[idx]!.name}`));
  } else setMessage(tr(`沒有編號 ${numBuf}`, `No item ${numBuf}`));
}

// ────────────────────────────── 開啟檔案 ──────────────────────────────

/** 找 RunCode：和 RunFM 放在一起（dist），或在上一層的 RunCode 資料夾 */
function runCodeCommand(): string[] | null {
  const one = allInOneCommand("RunCode"); // 單一執行檔：用自己加子指令
  if (one) return one;
  const here = appsDir(import.meta.dir);
  for (const d of [here, join(here, "..")]) {
    const app = findApps(d).find((a) => a.name === "RunCode");
    if (app) return app.cmd;
  }
  return null;
}

function setupTerminal() {
  process.stdout.write("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?25l");
  process.stdin.setRawMode(true);
}

function restoreTerminal() {
  process.stdout.write("\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[0m\x1b[?1049l\x1b[?25h");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
}

/** 暫時離開 RunFM，在同一個終端機執行另一個程式，結束後回來 */
function runForeground(cmd: string[]) {
  restoreTerminal();
  process.stdin.pause();
  try {
    Bun.spawnSync(cmd, { cwd, stdio: ["inherit", "inherit", "inherit"] });
  } catch (e) {
    setMessage(tr(`無法執行：${(e as Error).message}`, `Can't run: ${(e as Error).message}`));
  }
  process.stdin.resume();
  setupTerminal();
  theme = readTheme(); // RunCode 裡可能換了主題
  refresh();
}

function openInEditor(path: string) {
  const cmd = runCodeCommand();
  if (cmd) return runForeground([...cmd, path]);
  const editor = process.env.EDITOR || Bun.which("nano") || "vi";
  runForeground([editor, path]);
}

function openWithSystem(path: string) {
  try {
    openWithDefaultApp(path);
    setMessage(tr(`已用系統預設程式開啟：${basename(path)}`, `Opened with the default app: ${basename(path)}`));
  } catch (e) {
    setMessage(tr(`無法開啟：${(e as Error).message}`, `Can't open: ${(e as Error).message}`));
  }
}

/** 把壓縮檔裡的一個檔案解到暫存資料夾，回傳路徑 */
const TMP_ROOT = join(tmpdir(), `runfm-${process.pid}`);
function extractToTemp(e: Entry): string | null {
  if (!arc || e.inner === undefined) return null;
  const dest = join(TMP_ROOT, String(Date.now()));
  try {
    mkdirSync(dest, { recursive: true });
    const r = Bun.spawnSync(extractCommand(arc.path, arc.kind, dest, [e.inner], 0), { stdout: "ignore", stderr: "pipe" });
    const out = join(dest, e.inner);
    if (!existsSync(out)) throw new Error(firstLine(r.stderr.toString()) || tr("解壓縮失敗", "Extraction failed"));
    return out;
  } catch (err) {
    setMessage(tr(`無法開啟：${(err as Error).message}`, `Can't open: ${(err as Error).message}`));
    return null;
  }
}

/** 開啟壓縮檔裡的檔案：先解到暫存資料夾（修改不會存回壓縮檔） */
function openFromArchive(e: Entry, how: "auto" | "editor" | "system") {
  const p = extractToTemp(e);
  if (!p) return;
  const binary = how === "auto" && e.size > 0 && sniff(p, 8192).binary;
  if (how === "system" || binary) openWithSystem(p);
  else openInEditor(p);
  setMessage(tr(`開啟的是暫存複本：${e.name}（修改不會存回壓縮檔）`, `Opened a temporary copy of ${e.name} (changes are not saved back to the archive)`));
}

function openEntry(e: Entry | undefined) {
  if (!e) return;
  if (arc) {
    if (e.parent) return goParent();
    if (e.isDir) return arcCd(e.inner!);
    return openFromArchive(e, "auto");
  }
  if (e.isDir) return cd(e.path);
  if (archiveKind(e.name) && !e.broken) return enterArchive(e.path);
  if (e.broken) return setMessage(tr(`無法開啟：${e.name}（連結已失效或沒有權限）`, `Can't open ${e.name} (broken link or no permission)`));
  const s = e.size === 0 ? { binary: false } : sniff(e.path, 8192);
  if (s.binary) openWithSystem(e.path);
  else openInEditor(e.path);
}

// ────────────────────────────── 檔案操作 ──────────────────────────────

/** 要處理的項目：有標記就用標記的，否則用游標所在的項目 */
function targets(): Entry[] {
  const m = view.filter((e) => marked.has(e.path));
  if (m.length) return m;
  const e = view[sel];
  return e && !e.parent ? [e] : [];
}

const describe = (list: Entry[]) =>
  list.length === 1 ? tr(`「${list[0]!.name}」`, `"${list[0]!.name}"`) : tr(`${list.length} 個項目（${list.slice(0, 3).map((e) => e.name).join("、")}${list.length > 3 ? "…" : ""}）`, `${list.length} items (${list.slice(0, 3).map((e) => e.name).join(", ")}${list.length > 3 ? "…" : ""})`);

function copyOrCut(mode: "copy" | "cut") {
  const list = targets();
  if (!list.length) return setMessage(tr("沒有選取任何項目", "Nothing selected"));
  clip = { mode, paths: list.map((e) => e.path) };
  marked.clear();
  setMessage(tr(`已${mode === "copy" ? "複製" : "剪下"} ${describe(list)}，到目的資料夾按 p 貼上`, `${mode === "copy" ? "Copied" : "Cut"} ${describe(list)}; press p in the destination folder to paste`));
}

function paste() {
  if (!clip) return setMessage(tr("剪貼簿是空的（先用 c 複製或 x 剪下）", "The clipboard is empty (copy with c or cut with x first)"));
  const { mode, paths } = clip;
  let done = 0;
  let lastPath = "";
  const errors: string[] = [];
  for (const src of paths) {
    const name = basename(src);
    try {
      if (!existsSync(src)) throw new Error(tr("來源已經不存在", "the source no longer exists"));
      const isDir = statSync(src).isDirectory();
      if (isDir && (cwd === src || cwd.startsWith(src + sep))) throw new Error(tr("不能貼到自己裡面", "can't paste a folder into itself"));
      if (mode === "cut" && dirname(src) === cwd) continue; // 原地剪下貼上：不用動
      const dest = uniqueName(cwd, name, isDir);
      if (mode === "copy") cpSync(src, dest, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
      else {
        try {
          renameSync(src, dest);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
          cpSync(src, dest, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true }); // 跨磁碟：先複製再刪除
          rmSync(src, { recursive: true });
        }
      }
      done++;
      lastPath = dest;
    } catch (e) {
      errors.push(`${name}：${(e as Error).message}`);
    }
  }
  if (mode === "cut") clip = null;
  refresh(lastPath || undefined);
  const verb = mode === "copy" ? tr("貼上", "Pasted") : tr("移動", "Moved");
  setMessage(errors.length ? tr(`已${verb} ${done} 個，${errors.length} 個失敗：${errors[0]}`, `${verb} ${done}, ${errors.length} failed: ${errors[0]}`) : tr(`已${verb} ${done} 個項目`, `${verb} ${plural(done, "item")}`));
}

/** 可以用環境變數 RUNFM_TRASH 指定垃圾桶資料夾，否則用系統的垃圾桶 */
const TRASH_DIR = process.env.RUNFM_TRASH ? resolve(process.env.RUNFM_TRASH) : null;
const canTrash = () => !!TRASH_DIR || systemCanTrash();

function moveToTrash(p: string) {
  if (TRASH_DIR) {
    mkdirSync(TRASH_DIR, { recursive: true });
    const dest = uniqueName(TRASH_DIR, basename(p), statSync(p).isDirectory());
    try {
      renameSync(p, dest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
      cpSync(p, dest, { recursive: true });
      rmSync(p, { recursive: true });
    }
    return true;
  }
  return systemTrash(p);
}

function confirm(label: string, onYes: () => void) {
  openPrompt({
    label,
    hint: tr("  (y) 確定  (n / Esc) 取消", "  (y) Yes  (n / Esc) Cancel"),
    raw: true,
    onKey: (key) => {
      const k = key.name === "text" ? key.text![0]! : key.name;
      if (k === "y" || k === "Y") {
        prompt = null;
        onYes();
      } else if (["n", "N", "esc", "enter", "ctrl-c", "q"].includes(k)) {
        prompt = null;
        setMessage(tr("已取消", "Cancelled"));
      }
    },
    onDone: () => {},
  });
}

function deleteTargets() {
  const list = targets();
  if (!list.length) return setMessage(tr("沒有選取任何項目", "Nothing selected"));
  const trash = canTrash();
  confirm(tr(`刪除 ${describe(list)}？${trash ? "（會移到垃圾桶）" : "（⚠ 會永久刪除，無法復原）"}`, `Delete ${describe(list)}?${trash ? " (moves to the Trash)" : " (⚠ permanent; can't be undone)"}`), () => {
    let done = 0;
    const errors: string[] = [];
    for (const e of list) {
      try {
        if (trash) {
          if (!moveToTrash(e.path)) throw new Error(tr("移到垃圾桶失敗", "couldn't move to the Trash"));
        } else rmSync(e.path, { recursive: true });
        done++;
      } catch (err) {
        errors.push(`${e.name}：${(err as Error).message}`);
      }
    }
    marked.clear();
    if (clip) clip.paths = clip.paths.filter((p) => existsSync(p));
    refresh();
    setMessage(errors.length ? tr(`已刪除 ${done} 個，${errors.length} 個失敗：${errors[0]}`, `Deleted ${done}, ${errors.length} failed: ${errors[0]}`) : tr(`已${trash ? "移到垃圾桶" : "刪除"} ${done} 個項目`, `${trash ? "Moved to the Trash" : "Deleted"}: ${plural(done, "item")}`));
  });
}

function rename() {
  const e = view[sel];
  if (!e || e.parent) return;
  const dot = e.isDir ? -1 : e.name.lastIndexOf(".");
  openPrompt({
    label: tr("重新命名：", "Rename: "),
    value: e.name,
    pos: dot > 0 ? dot : e.name.length, // 游標停在副檔名前面
    hint: tr("（←→ 移動游標，Enter 確定，Esc 取消）", "  (←→ move cursor, Enter apply, Esc cancel)"),
    onDone: (v) => {
      if (!v || v === e.name) return;
      if (v.includes("/")) return setMessage(tr("名稱不能包含 /", "A name can't contain /"));
      const dest = join(cwd, v);
      if (existsSync(dest)) return setMessage(tr(`已經有同名的項目：${v}`, `Something named ${v} already exists`));
      try {
        renameSync(e.path, dest);
        if (marked.delete(e.path)) marked.add(dest);
        refresh(dest);
        setMessage(tr(`已重新命名為「${v}」`, `Renamed to "${v}"`));
      } catch (err) {
        setMessage(tr(`重新命名失敗：${(err as Error).message}`, `Rename failed: ${(err as Error).message}`));
      }
    },
  });
}

function createEntry(isDir: boolean) {
  openPrompt({
    label: isDir ? tr("新資料夾名稱：", "New folder name: ") : tr("新檔案名稱：", "New file name: "),
    hint: isDir ? tr("（Enter 建立，Esc 取消）", "  (Enter create, Esc cancel)") : tr("（Enter 建立並用 RunCode 開啟，Esc 取消）", "  (Enter create and open in RunCode, Esc cancel)"),
    onDone: (v) => {
      if (!v) return;
      const p = resolve(cwd, v);
      if (existsSync(p)) return setMessage(tr(`已經存在：${v}`, `Already exists: ${v}`));
      try {
        if (isDir) mkdirSync(p, { recursive: true });
        else {
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, "", { flag: "wx" });
        }
      } catch (e) {
        return setMessage(tr(`建立失敗：${(e as Error).message}`, `Couldn't create it: ${(e as Error).message}`));
      }
      // 建立的是 a/b/c 這種多層路徑時，選到目前資料夾裡的第一層
      const rel = p.startsWith(cwd + sep) ? p.slice(cwd.length + 1).split(sep)[0]! : "";
      refresh(rel ? join(cwd, rel) : undefined);
      setMessage(tr(`已建立「${v}」`, `Created "${v}"`));
      if (!isDir) openInEditor(p);
    },
  });
}

function copyPath() {
  const e = view[sel];
  if (!e) return;
  const text = e.path;
  copyToClipboard(text);
  setMessage(tr(`已複製路徑：${tildify(text)}`, `Copied path: ${tildify(text)}`));
}

// ────────────────────────────── 壓縮與解壓縮 ──────────────────────────────

const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
let jobTimer: ReturnType<typeof setInterval> | null = null;

/** 在背景執行壓縮 / 解壓縮，畫面可以繼續操作；Esc 取消 */
function runJob(label: string, cmd: string[], opts: { cwd: string; output?: string; onSuccess: () => void }) {
  if (job) return setMessage(tr("還有工作在進行中，請稍候（Esc 取消）", "Another job is running; please wait (Esc cancels)"));
  if (!Bun.which(cmd[0]!)) return setMessage(tr(`找不到 ${cmd[0]} 指令，請先安裝`, `The ${cmd[0]} command was not found; please install it`));
  let proc: Subprocess<"ignore", "ignore", "pipe">;
  try {
    proc = Bun.spawn(cmd, { cwd: opts.cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe", env: { ...process.env, COPYFILE_DISABLE: "1" } });
  } catch (e) {
    return setMessage(tr(`無法執行 ${cmd[0]}：${(e as Error).message}`, `Can't run ${cmd[0]}: ${(e as Error).message}`));
  }
  const errText = new Response(proc.stderr).text(); // 同時讀，避免輸出太多卡住
  const j: Job = { label, start: Date.now(), cancel: () => proc.kill(), output: opts.output, cancelled: false };
  job = j;
  jobTimer = setInterval(render, 120);
  proc.exited.then(async (code) => {
    const err = await errText.catch(() => "");
    if (jobTimer) clearInterval(jobTimer);
    jobTimer = null;
    job = null;
    const removeOutput = () => {
      if (j.output) rmSync(j.output, { force: true });
    };
    if (j.cancelled) {
      removeOutput();
      refresh();
      setMessage(tr(`已取消：${label}${j.output ? "" : "（已經解出的檔案會保留）"}`, `Cancelled: ${label}${j.output ? "" : " (files already extracted are kept)"}`));
    } else if (code === 0) {
      opts.onSuccess();
    } else {
      removeOutput();
      refresh();
      setMessage(tr(`失敗：${firstLine(err) || `${cmd[0]} 結束代碼 ${code}`}`, `Failed: ${firstLine(err) || `${cmd[0]} exited with code ${code}`}`));
    }
    render();
  });
}

function cancelJob() {
  if (!job) return;
  job.cancelled = true;
  try {
    job.cancel();
  } catch {}
}

function jobStatus() {
  if (!job) return "";
  const spin = SPINNER[Math.floor(Date.now() / 100) % SPINNER.length];
  if (job.progress) return `${spin} ${job.progress()}${tr("　（Esc 取消）", "   (Esc to cancel)")}`;
  const sec = Math.floor((Date.now() - job.start) / 1000);
  let size = "";
  if (job.output) {
    try {
      size = tr(` · 已寫入 ${humanSize(statSync(job.output).size)}`, ` · ${humanSize(statSync(job.output).size)} written`);
    } catch {}
  }
  return `${SPINNER[Math.floor(Date.now() / 100) % SPINNER.length]} ${job.label}… ${sec}${tr(" 秒", "s")}${size}${tr("　（Esc 取消）", "   (Esc to cancel)")}`;
}

/** 換到下一種格式：a.zip → a.tar.gz → a.tar.bz2 → a.tar.xz → a.tar → a.zip；名字已經被用掉時自動加編號 */
function cycleFormat(p: Prompt, base: string) {
  const kind = archiveKind(p.value) ?? "tar";
  const order = ARC_EXTS.map(([k]) => k);
  const next = ARC_EXTS[(order.indexOf(kind) + 1) % order.length]!;
  // 使用者改過名字就沿用，否則回到原本的名字再找沒被用掉的
  const typed = archiveKind(p.value) ? stripArchiveExt(p.value) : p.value;
  const auto = typed === base || new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\d+$`).test(typed);
  const ext = next[1][0]!;
  const name = auto ? basename(uniqueName(cwd, base + ext, false)) : typed + ext;
  p.value = name;
  p.pos = name.length - ext.length;
  setMessage(tr(`格式：${next[0]}`, `Format: ${next[0]}`));
}

function compressTargets() {
  if (arc) return setMessage(tr("在壓縮檔裡不能再壓縮；請先按 u 解壓縮出來", "Can't compress inside an archive; extract with u first"));
  const list = targets();
  if (!list.length) return setMessage(tr("沒有選取任何項目", "Nothing selected"));
  const base = list.length === 1 ? (list[0]!.isDir ? list[0]!.name : list[0]!.name.replace(/\.[^.]+$/, "") || list[0]!.name) : basename(cwd) || "archive";
  const name = basename(uniqueName(cwd, base + ".zip", false));
  openPrompt({
    label: tr(`壓縮 ${describe(list)} 成：`, `Compress ${describe(list)} to: `),
    value: name,
    pos: name.length - 4,
    hint: tr("  副檔名決定格式：.zip .tar.gz .tar.bz2 .tar.xz（Tab 切換）", "  the extension sets the format: .zip .tar.gz .tar.bz2 .tar.xz (Tab cycles)"),
    onTab: (p) => cycleFormat(p, base),
    onDone: (v) => {
      if (!v) return;
      const kind = archiveKind(v);
      if (!kind) return setMessage(tr("請用 .zip、.tar.gz、.tgz、.tar.bz2、.tar.xz 或 .tar 結尾", "The name must end in .zip, .tar.gz, .tgz, .tar.bz2, .tar.xz or .tar"));
      const out = resolve(cwd, v);
      if (existsSync(out)) return setMessage(tr(`已經存在：${v}（不會覆蓋，請換個名字）`, `Already exists: ${v} (won't overwrite; choose another name)`));
      if (list.some((e) => out.startsWith(e.path + sep))) return setMessage(tr("不能把壓縮檔放進要壓縮的資料夾裡", "The archive can't go inside a folder being compressed"));
      mkdirSync(dirname(out), { recursive: true });
      const names = list.map((e) => e.name);
      runJob(tr(`壓縮 ${list.length} 個項目成 ${basename(out)}`, `Compressing ${plural(list.length, "item")} to ${basename(out)}`), compressCommand(out, kind, names), {
        cwd,
        output: out,
        onSuccess: () => {
          marked.clear();
          refresh(dirname(out) === cwd ? out : undefined);
          setMessage(tr(`已壓縮成 ${basename(out)}（${humanSize(statSync(out).size)}）`, `Compressed to ${basename(out)} (${humanSize(statSync(out).size)})`));
        },
      });
    },
  });
}

const expandTilde = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

/** 解壓縮：在資料夾裡 = 游標所在的壓縮檔全部；在壓縮檔裡 = 選取的項目（沒選就是全部） */
function extractTargets() {
  let path: string;
  let kind: ArcKind;
  let members: string[] = [];
  let strip = 0;
  let topNames: string[];
  if (arc) {
    path = arc.path;
    kind = arc.kind;
    const list = targets();
    if (list.length) {
      members = list.map((e) => e.inner!);
      strip = canStrip(kind) && arc.inner ? arc.inner.split("/").length : 0;
      topNames = strip ? list.map((e) => e.name) : [...new Set(members.map((m) => m.split("/")[0]!))];
    } else topNames = [...new Set(arc.entries.map((e) => e.path.split("/")[0]!))];
  } else {
    const list = targets().filter((e) => !e.isDir && archiveKind(e.name));
    if (!list.length) return setMessage(tr("游標要在壓縮檔上（.zip、.tar.gz、.tar.bz2、.tar.xz、.tar）", "Put the cursor on an archive (.zip, .tar.gz, .tar.bz2, .tar.xz, .tar)"));
    if (list.length > 1) return setMessage(tr("一次解壓縮一個壓縮檔", "Extract one archive at a time"));
    path = list[0]!.path;
    kind = archiveKind(path)!;
    try {
      topNames = [...new Set(listArchive(path, kind).map((e) => e.path.split("/")[0]!))];
    } catch (e) {
      return setMessage(tr(`無法讀取壓縮檔：${(e as Error).message}`, `Can't read archive: ${(e as Error).message}`));
    }
  }
  // 預設位置：解出來的東西不會和現有的撞名就放在壓縮檔旁邊，否則放進同名的新資料夾
  const dir = dirname(path);
  const clash = topNames.length > 1 && !members.length ? true : topNames.some((n) => existsSync(join(dir, n)));
  const dest = clash ? uniqueName(dir, stripArchiveExt(basename(path)), true) : dir;
  const rel = (p: string) => (p === cwd ? "." : p.startsWith(cwd + sep) ? p.slice(cwd.length + 1) : tildify(p));
  const what = members.length ? tr(`${members.length} 個項目`, plural(members.length, "item")) : basename(path);
  openPrompt({
    label: tr(`解壓縮 ${what} 到：`, `Extract ${what} to: `),
    value: rel(dest),
    hint: tr("  （. 是目前的資料夾；已存在的檔案不會被覆蓋）", "  (. is the current folder; existing files are never overwritten)"),
    onDone: (v) => {
      if (!v) return;
      const target = resolve(cwd, expandTilde(v.trim()));
      try {
        mkdirSync(target, { recursive: true });
      } catch (e) {
        return setMessage(tr(`無法建立資料夾：${(e as Error).message}`, `Can't create the folder: ${(e as Error).message}`));
      }
      runJob(tr(`解壓縮 ${what}`, `Extracting ${what}`), extractCommand(path, kind, target, members, strip), {
        cwd: dir,
        onSuccess: () => {
          marked.clear();
          if (!arc) refresh(target === cwd ? join(cwd, topNames[0] ?? "") : target.startsWith(cwd + sep) ? join(cwd, target.slice(cwd.length + 1).split(sep)[0]!) : undefined);
          const note = members.length && !canStrip(kind) && arc?.inner ? tr("（保留了壓縮檔裡的資料夾結構）", " (folder structure from the archive kept)") : "";
          setMessage(tr(`已解壓縮 ${what} 到 ${tildify(target)}${note}`, `Extracted ${what} to ${tildify(target)}${note}`));
        },
      });
    },
  });
}

// ────────────────────────────── 下載 ──────────────────────────────

/** 從回應決定檔名：Content-Disposition → 網址最後一段 → download */
function downloadName(res: Response, url: URL) {
  const cd = res.headers.get("content-disposition") ?? "";
  let name = "";
  const star = cd.match(/filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i);
  const plain = cd.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i);
  try {
    if (star) name = decodeURIComponent(star[2]!.trim());
    else if (plain) name = (plain[1] ?? plain[2] ?? "").trim();
  } catch {}
  if (!name) {
    const last = new URL(res.url || url.href).pathname.split("/").filter(Boolean).pop() ?? "";
    try {
      name = decodeURIComponent(last);
    } catch {
      name = last;
    }
  }
  const type = res.headers.get("content-type") ?? "";
  if (!name) name = type.includes("html") ? "index.html" : "download";
  // 不能有路徑或控制字元，也不能是隱藏檔或 . / ..
  name = name.replace(/[\/\\\x00-\x1f\x7f]/g, "_").replace(/^\.+/, "").trim().slice(0, 200) || "download";
  if (!name.includes(".") && type.includes("html")) name += ".html";
  return name;
}

/** 常見的連線錯誤翻成中文 */
function netError(e: Error) {
  const code = (e as NodeJS.ErrnoException).code ?? "";
  const msg = e.message ?? "";
  const known: [RegExp, string][] = [
    [/ECONNREFUSED|ConnectionRefused/i, tr("連線被拒絕（伺服器沒有回應這個連接埠）", "connection refused (nothing is listening on that port)")],
    [/ENOTFOUND|EAI_|DNS|getaddrinfo/i, tr("找不到這個網站（網址打錯或沒有網路）", "site not found (typo in the address, or no network)")],
    [/ETIMEDOUT|timed? ?out/i, tr("連線逾時", "connection timed out")],
    [/ECONNRESET|socket.*closed|ConnectionClosed/i, tr("連線被中斷", "connection was interrupted")],
    [/CERT|certificate|SSL|TLS/i, tr("網站的安全憑證有問題", "the site's security certificate has a problem")],
    [/ENETUNREACH|EHOSTUNREACH/i, tr("無法連到網路", "network unreachable")],
  ];
  for (const [re, text] of known) if (re.test(code) || re.test(msg)) return text;
  return msg.replace(/^fetch failed:?\s*/i, "") || tr("無法連線", "can't connect");
}

function rate(n: number) {
  return `${humanSize(Math.round(n))}/s`;
}

function eta(sec: number) {
  if (!isFinite(sec) || sec < 0) return "";
  sec = Math.ceil(sec);
  if (sec < 60) return tr(`剩 ${sec} 秒`, `${sec}s left`);
  if (sec < 3600) return tr(`剩 ${Math.floor(sec / 60)} 分 ${sec % 60} 秒`, `${Math.floor(sec / 60)}m ${sec % 60}s left`);
  return tr(`剩 ${Math.floor(sec / 3600)} 小時 ${Math.floor((sec % 3600) / 60)} 分`, `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m left`);
}

function downloadPrompt() {
  if (arc) return notInArchive(tr("下載", "download"));
  if (job) return setMessage(tr("還有工作在進行中，請稍候（Esc 取消）", "Another job is running; please wait (Esc cancels)"));
  openPrompt({
    label: tr("下載網址：", "Download URL: "),
    hint: tr("  （http / https，下載到目前的資料夾；可以直接貼上）", "  (http / https, saved to the current folder; paste works)"),
    onDone: (v) => {
      if (!v?.trim()) return;
      let text = v.trim();
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = "https://" + text; // 沒寫 https:// 就幫忙補上（localhost:8080 也算）
      let url: URL;
      try {
        url = new URL(text);
      } catch {
        return setMessage(tr(`看不懂的網址：${v.trim()}`, `Can't understand the URL: ${v.trim()}`));
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") return setMessage(tr(`只支援 http 和 https 網址（不支援 ${url.protocol}）`, `Only http and https URLs are supported (not ${url.protocol})`));
      startDownload(url, cwd);
    },
  });
}

function startDownload(url: URL, dir: string) {
  const ctrl = new AbortController();
  let name = "";
  let received = 0;
  let total = 0;
  let part = "";
  const samples: { t: number; n: number }[] = []; // 最近幾秒的進度，算速度用
  const j: Job = {
    label: tr(`下載 ${url.host}`, `Downloading from ${url.host}`),
    start: Date.now(),
    cancel: () => ctrl.abort(),
    cancelled: false,
    progress: () => {
      if (!name) return tr(`連線到 ${url.host}…`, `Connecting to ${url.host}…`);
      const now = Date.now();
      while (samples.length > 1 && now - samples[0]!.t > 3000) samples.shift();
      const first = samples[0];
      const speed = first && now > first.t ? ((received - first.n) / (now - first.t)) * 1000 : 0;
      const pct = total ? Math.min(100, Math.floor((received / total) * 100)) : null;
      const parts = [tr(`下載 ${ell(name, 30)}`, `Downloading ${ell(name, 30)}`), pct !== null ? `${pct}%` : "", total ? `${humanSize(received)} / ${humanSize(total)}` : humanSize(received), speed > 0 ? rate(speed) : "", total && speed > 0 ? eta((total - received) / speed) : ""];
      return parts.filter(Boolean).join("　");
    },
  };
  job = j;
  jobTimer = setInterval(render, 150);

  const finish = (msg: string, selectPath?: string) => {
    if (jobTimer) clearInterval(jobTimer);
    jobTimer = null;
    if (job === j) job = null;
    if (!arc && cwd === dir) refresh(selectPath);
    setMessage(msg);
    render();
  };

  (async () => {
    let writer: ReturnType<ReturnType<typeof Bun.file>["writer"]> | null = null;
    try {
      const res = await fetch(url.href, { signal: ctrl.signal, redirect: "follow", headers: { "User-Agent": `RunFM/${VERSION}` } });
      if (!res.ok) throw new Error(tr(`伺服器回應 ${res.status} ${res.statusText}`, `server replied ${res.status} ${res.statusText}`).trim());
      name = downloadName(res, url);
      const enc = res.headers.get("content-encoding");
      total = enc && enc !== "identity" ? 0 : Number(res.headers.get("content-length")) || 0; // 壓縮傳輸時長度不準，不顯示百分比
      part = uniqueName(dir, name, false) + ".part";
      j.output = part;
      writer = Bun.file(part).writer();
      samples.push({ t: Date.now(), n: 0 });
      if (res.body) {
        for await (const chunk of res.body) {
          writer.write(chunk);
          received += chunk.byteLength;
          if (Date.now() - samples[samples.length - 1]!.t > 200) samples.push({ t: Date.now(), n: received });
        }
      }
      await writer.end();
      writer = null;
      if (total && received < total) throw new Error(tr(`連線中斷（只收到 ${humanSize(received)} / ${humanSize(total)}）`, `connection dropped (got only ${humanSize(received)} of ${humanSize(total)})`));
      const final = uniqueName(dir, name, false); // 下載期間可能有同名檔案出現
      renameSync(part, final);
      const sec = (Date.now() - j.start) / 1000;
      finish(tr(`已下載 ${basename(final)}（${humanSize(received)}${sec >= 1 ? `，平均 ${rate(received / sec)}` : ""}）`, `Downloaded ${basename(final)} (${humanSize(received)}${sec >= 1 ? `, avg ${rate(received / sec)}` : ""})`), final);
    } catch (e) {
      try {
        await writer?.end();
      } catch {}
      if (part) rmSync(part, { force: true });
      const err = e as Error;
      if (j.cancelled || err.name === "AbortError") finish(tr(`已取消下載${name ? "：" + name : ""}`, `Download cancelled${name ? ": " + name : ""}`));
      else finish(tr(`下載失敗：${netError(err)}`, `Download failed: ${netError(err)}`));
    }
  })();
}

const notInArchive = (what: string) => setMessage(tr(`在壓縮檔裡不能${what}；可以按 u 把需要的項目解壓縮出來`, `Can't ${what} inside an archive; press u to extract what you need`));

// ────────────────────────────── 提示列 ──────────────────────────────

function openPrompt(p: Omit<Prompt, "value" | "pos"> & { value?: string; pos?: number }) {
  const value = p.value ?? "";
  prompt = { ...p, value, pos: p.pos ?? value.length };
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

function handlePromptKey(key: Key) {
  const p = prompt!;
  if (p.raw) return p.onKey?.(key);
  switch (key.name) {
    case "esc":
    case "ctrl-c":
      prompt = null;
      return p.onDone(null);
    case "enter":
      prompt = null;
      return p.onDone(p.value.trim() ? p.value : "");
    case "tab":
      p.onTab?.(p);
      return;
    case "backspace":
      if (p.pos > 0) {
        const i = prevIdx(p.value, p.pos);
        p.value = p.value.slice(0, i) + p.value.slice(p.pos);
        p.pos = i;
      }
      break;
    case "delete":
      if (p.pos < p.value.length) p.value = p.value.slice(0, p.pos) + p.value.slice(nextIdx(p.value, p.pos));
      break;
    case "left":
      p.pos = prevIdx(p.value, p.pos);
      break;
    case "right":
      if (p.pos < p.value.length) p.pos = nextIdx(p.value, p.pos);
      break;
    case "home":
    case "ctrl-a":
      p.pos = 0;
      break;
    case "end":
    case "ctrl-e":
      p.pos = p.value.length;
      break;
    case "ctrl-u":
      p.value = p.value.slice(p.pos);
      p.pos = 0;
      break;
    case "text":
    case "paste": {
      const t = key.text!.split("\n")[0]!;
      p.value = p.value.slice(0, p.pos) + t + p.value.slice(p.pos);
      p.pos += t.length;
      break;
    }
  }
  p.onKey?.(key);
}

// ────────────────────────────── 鍵盤與滑鼠解析 ──────────────────────────────

interface Mouse {
  b: number;
  x: number;
  y: number;
  release: boolean;
}

interface Key {
  name: string;
  text?: string;
  mouse?: Mouse;
}

let pasting = false;
let pasteBuf = "";

function parseKeys(s: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  while (i < s.length) {
    if (pasting) {
      const end = s.indexOf("\x1b[201~", i);
      if (end < 0) {
        pasteBuf += s.slice(i);
        break;
      }
      keys.push({ name: "paste", text: (pasteBuf + s.slice(i, end)).replace(/\r\n?/g, "\n") });
      pasteBuf = "";
      pasting = false;
      i = end + 6;
      continue;
    }
    const c = s[i]!;
    if (c === "\x1b") {
      if (s.startsWith("\x1b[200~", i)) {
        pasting = true;
        i += 6;
        continue;
      }
      const rest = s.slice(i, i + 24);
      let m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest);
      if (m) {
        keys.push({ name: "mouse", mouse: { b: Number(m[1]), x: Number(m[2]) - 1, y: Number(m[3]) - 1, release: m[4] === "m" } });
        i += m[0].length;
        continue;
      }
      m = /^\x1b\[(\d*)(?:;\d+)?([A-Za-z~])/.exec(rest) ?? /^\x1bO()([A-Za-z])/.exec(rest);
      if (m) {
        const f = m[2]!;
        const tilde: Record<string, string> = { "1": "home", "7": "home", "4": "end", "8": "end", "3": "delete", "5": "pageup", "6": "pagedown" };
        const name = f === "~" ? tilde[m[1]!] ?? "unknown" : ({ A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" } as Record<string, string>)[f] ?? "unknown";
        keys.push({ name });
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
      let j = i;
      while (j < s.length && s.charCodeAt(j) >= 32 && s[j] !== "\x7f" && s[j] !== "\x1b") j++;
      // 一般模式下每個字元都是一個指令；提示列裡則是一整段文字
      if (prompt || searching) keys.push({ name: "text", text: s.slice(i, j) });
      else for (const ch of s.slice(i, j)) keys.push({ name: "text", text: ch });
      i = j;
      continue;
    }
    i++;
  }
  return keys;
}

function handleKey(key: Key) {
  if (key.name === "mouse") return handleMouse(key.mouse!);
  if (helpOpen) {
    helpOpen = false;
    return;
  }
  if (prompt) return handlePromptKey(key);
  if (searching) return searchKey(key);
  if (job && (key.name === "esc" || key.name === "ctrl-c")) return cancelJob();

  const h = listHeight();
  const e = view[sel];
  switch (key.name) {
    case "up": return moveSel(-1);
    case "down": return moveSel(1);
    case "pageup": return moveSel(-h);
    case "pagedown": return moveSel(h);
    case "home": return void (sel = 0);
    case "end": return void (sel = view.length - 1);
    case "right": return e?.isDir || (!arc && e && archiveKind(e.name)) ? openEntry(e) : undefined;
    case "enter": return openEntry(e);
    case "left":
    case "backspace": return goParent();
    case "esc":
      if (query) {
        query = "";
        rebuild();
      } else if (marked.size) marked.clear();
      else if (clip) {
        clip = null;
        setMessage(tr("已清空剪貼簿", "Clipboard cleared"));
      }
      return;
    case "ctrl-q":
    case "ctrl-c": return quitAsk();
    case "ctrl-r": return arc ? undefined : refresh();
  }
  if (key.name !== "text") return;
  const c = key.text!;
  if (/^[0-9]$/.test(c)) return jumpToNumber(c);
  switch (c) {
    case "k": return moveSel(-1);
    case "j": return moveSel(1);
    case "l": return openEntry(e);
    case "h": return goParent();
    case "g": return void (sel = 0);
    case "G": return void (sel = view.length - 1);
    case "~": return cd(homedir());
    case "e":
      if (!e || e.isDir) return;
      return arc ? openFromArchive(e, "editor") : openInEditor(e.path);
    case "o":
      if (!e || e.parent) return;
      if (arc) return e.isDir ? setMessage(tr("資料夾要先解壓縮才能用系統程式開啟", "Extract the folder first to open it with a system app")) : openFromArchive(e, "system");
      return openWithSystem(e.path);
    case "z": return compressTargets();
    case "w": return downloadPrompt();
    case "u": return extractTargets();
    case " ":
      if (e && !e.parent) {
        if (!marked.delete(e.path)) marked.add(e.path);
        moveSel(1);
      }
      return;
    case "c": return arc ? notInArchive(tr("複製", "copy")) : copyOrCut("copy");
    case "x": return arc ? notInArchive(tr("剪下", "cut")) : copyOrCut("cut");
    case "p": return arc ? notInArchive(tr("貼上", "paste")) : paste();
    case "d": return arc ? notInArchive(tr("刪除", "delete")) : deleteTargets();
    case "r": return arc ? notInArchive(tr("重新命名", "rename")) : rename();
    case "n": return arc ? notInArchive(tr("新增檔案", "create files")) : createEntry(false);
    case "m": return arc ? notInArchive(tr("新增資料夾", "create folders")) : createEntry(true);
    case "y": return copyPath();
    case ".":
      showHidden = !showHidden;
      rebuild();
      return setMessage(showHidden ? tr("顯示隱藏檔", "Showing hidden files") : tr("不顯示隱藏檔", "Hiding hidden files"));
    case "s": {
      const order: SortKey[] = ["name", "size", "time"];
      sortKey = order[(order.indexOf(sortKey) + 1) % order.length]!;
      rebuild();
      return setMessage(tr(`排序：${SORT_NAMES[sortKey]}`, `Sort: ${SORT_NAMES[sortKey]}`));
    }
    case "i":
      showPreview = !showPreview;
      return;
    case "/":
      searching = true;
      return;
    case "?":
      helpOpen = true;
      return;
    case "q": return quitAsk();
  }
}

/** 搜尋模式：輸入的文字即時篩選清單 */
function searchKey(key: Key) {
  switch (key.name) {
    case "esc":
      searching = false;
      query = "";
      break;
    case "enter":
    case "down":
    case "up":
      searching = false;
      if (key.name === "down") moveSel(1);
      if (key.name === "up") moveSel(-1);
      return;
    case "backspace":
      query = query.slice(0, prevIdx(query, query.length));
      break;
    case "text":
    case "paste":
      query += key.text!.split("\n")[0];
      break;
    default:
      return;
  }
  sel = 0;
  rebuild();
  const first = view.findIndex((e) => !e.parent);
  if (first >= 0) sel = first;
}

function handleMouse(m: Mouse) {
  if (helpOpen) {
    if (!m.release && !(m.b & 32)) helpOpen = false;
    return;
  }
  if (m.release || m.b & 32 || prompt) return;
  const wheel = m.b & 64 ? (m.b & 1 ? 1 : -1) : 0;
  if (wheel) return moveSel(wheel * 3);
  if ((m.b & 3) !== 0) return;

  if (m.y === 0) {
    const hit = crumbHits.find((h) => m.x >= h.x0 && m.x < h.x1);
    if (hit?.inner !== undefined) arcCd(hit.inner);
    else if (hit) cd(hit.path);
    return;
  }
  if (m.y === 1) {
    const hit = headerHits.find((h) => m.x >= h.x0 && m.x < h.x1);
    if (hit) {
      sortKey = hit.key;
      rebuild();
      setMessage(tr(`排序：${SORT_NAMES[sortKey]}`, `Sort: ${SORT_NAMES[sortKey]}`));
    }
    return;
  }
  const L = layout();
  if (m.y >= 2 && m.y < 2 + L.listH && m.x < L.listW) {
    const idx = top + m.y - 2;
    if (idx >= view.length) return;
    const now = Date.now();
    if (idx === sel && lastClick.idx === idx && now - lastClick.t < DOUBLE_CLICK_MS) {
      lastClick = { t: 0, idx: -1 };
      return openEntry(view[idx]);
    }
    sel = idx;
    lastClick = { t: now, idx };
  }
}

// ────────────────────────────── 繪製 ──────────────────────────────

const SORT_NAMES: Record<SortKey, string> = { name: tr("名稱", "name"), size: tr("大小", "size"), time: tr("修改時間", "modified") };

function layout() {
  const rows = process.stdout.rows || 24;
  const cols = process.stdout.columns || 80;
  const listH = Math.max(1, rows - 4);
  const preview = showPreview && cols >= 90;
  const listW = preview ? Math.max(44, Math.floor(cols * 0.56)) : cols;
  return { rows, cols, listH, listW, preview, previewX: listW + 1, previewW: cols - listW - 1 };
}

let previewCache: { key: string; lines: string[]; binary: boolean; error?: string; list?: boolean } | null = null;
const PREVIEW_ARC_MAX = 4 * 1024 * 1024; // 壓縮檔裡超過這個大小的檔案不預覽

function previewOf(e: Entry) {
  const key = `${e.path}|${e.mtime}|${e.size}|${showHidden}`;
  if (previewCache?.key === key) return previewCache;
  let lines: string[] = [];
  let binary = false;
  let error: string | undefined;
  let list = false;
  const kind = !arc && !e.isDir ? archiveKind(e.name) : null;
  if (arc && e.inner !== undefined) {
    // 壓縮檔裡的項目
    if (e.isDir) {
      list = true;
      const kids = sortEntries(arcEntries({ ...arc, inner: e.inner }).filter((k) => showHidden || !k.hidden));
      lines = kids.map((k) => (k.isDir ? "▸ " : "· ") + k.name);
      if (!lines.length) lines = [tr("（空資料夾）", "(empty folder)")];
    } else if (e.size > PREVIEW_ARC_MAX) error = tr(`檔案太大（${humanSize(e.size)}），不預覽`, `Too large to preview (${humanSize(e.size)})`);
    else {
      try {
        const s = sniffBuffer(readArchiveFile(arc.path, arc.kind, e.inner).subarray(0, PREVIEW_BYTES));
        binary = s.binary;
        if (s.text !== null) lines = s.text.split(/\r?\n/);
      } catch (err) {
        error = (err as Error).message;
      }
    }
  } else if (kind && !e.broken) {
    // 壓縮檔：列出最上層的內容
    list = true;
    try {
      const all = listArchive(e.path, kind);
      const files = all.filter((x) => !x.isDir);
      const topLevel = sortEntries(arcEntries({ path: e.path, kind, entries: all, inner: "" }));
      lines = [
        tr(`◆ ${kind} 壓縮檔 · ${files.length} 個檔案 · 解壓縮後 ${humanSize(files.reduce((a, x) => a + x.size, 0))}`, `◆ ${kind} archive · ${plural(files.length, "file")} · ${humanSize(files.reduce((a, x) => a + x.size, 0))} unpacked`),
        tr("  Enter 檢視內容　u 解壓縮", "  Enter browse   u extract"),
        "",
        ...topLevel.map((k) => (k.isDir ? "▸ " : "· ") + k.name),
      ];
    } catch (err) {
      error = (err as Error).message;
    }
  } else if (e.isDir) {
    try {
      const kids = readEntries(e.path).filter((k) => showHidden || !k.hidden);
      lines = sortEntries(kids).map((k) => (k.isDir ? "▸ " : "· ") + k.name);
      if (!lines.length) lines = [tr("（空資料夾）", "(empty folder)")];
    } catch (err) {
      error = (err as NodeJS.ErrnoException).code ?? tr("無法讀取", "can't read");
    }
  } else if (!e.broken) {
    const s = sniff(e.path);
    binary = s.binary;
    if (s.text !== null) lines = s.text.split(/\r?\n/);
  }
  previewCache = { key, lines, binary, error, list: list || e.isDir };
  return previewCache;
}

function renderPreview(e: Entry | undefined, L: ReturnType<typeof layout>, t: Theme): string[] {
  const W = L.previewW;
  const H = L.listH + 1;
  const bg = t.editorBg;
  const rows: string[] = [];
  const blank = () => new Row(W).pad(bg);
  if (!e) {
    while (rows.length < H) rows.push(blank());
    return rows;
  }
  const info = e.parent ? (arc && !arc.inner ? tr("離開壓縮檔", "Leave the archive") : tr("上一層資料夾", "Parent folder")) : `${e.isDir ? tr("資料夾", "folder") : humanSize(e.size)}  ${permString(e)}  ${shortTime(e.mtime)}`;
  rows.push(new Row(W).add(" " + ell(e.name, W - 2), e.isDir ? t.folder : t.editorFg, t.curLine, true).pad(t.curLine));
  rows.push(new Row(W).add(" " + info, t.hint, t.curLine).pad(t.curLine));
  if (e.isLink) rows.push(new Row(W).add(` ↪ ${e.target ?? "?"}${e.broken ? tr("（已失效）", " (broken)") : ""}`, t.type, bg).pad(bg));

  const p = e.parent ? null : previewOf(e);
  if (p?.error) rows.push(new Row(W).add(tr(` 無法讀取：${p.error}`, ` Can't read: ${p.error}`), t.hint, bg).pad(bg));
  else if (p?.binary) rows.push(new Row(W).add(tr(" 二進位檔案，無法預覽（o 用系統程式開啟）", " Binary file; no preview (o opens it with a system app)"), t.hint, bg).pad(bg));
  else if (p?.list) {
    for (const l of p.lines) {
      if (rows.length >= H) break;
      const fg = l.startsWith("▸") ? t.folder : l.startsWith("◆") ? t.accent : l.startsWith("  ") ? t.hint : t.editorFg;
      rows.push(new Row(W).add(" " + l, fg, bg, l.startsWith("◆")).pad(bg));
    }
  } else if (p) {
    // 文字檔：用 RunCode 的語法高亮
    const syn = detectSyntax(e.path, p.lines[0] ?? "");
    let state = 0;
    const numW = String(Math.min(p.lines.length, H)).length;
    for (let i = 0; i < p.lines.length && rows.length < H; i++) {
      const raw = p.lines[i]!.replace(/\t/g, "    ");
      const res = highlightLine(raw, syn, state);
      state = res.state;
      const row = new Row(W).add(" " + padL(String(i + 1), numW) + " ", t.gutter, bg);
      let j = 0;
      while (j < raw.length && row.w < W) {
        let k = j;
        while (k < raw.length && res.hl[k] === res.hl[j]) k++;
        row.add(raw.slice(j, k), hlColor(res.hl[j]!, t), bg);
        j = k;
      }
      rows.push(row.pad(bg));
    }
  }
  while (rows.length < H) rows.push(blank());
  return rows;
}

function render() {
  theme = theme ?? readTheme();
  const t = theme;
  const L = layout();
  const { cols, rows } = L;
  let out = "\x1b[?25l\x1b[H";

  if (cols < 40 || rows < 10) {
    out += "\x1b[2J\x1b[H" + new Row(cols).add(tr("視窗太小，請放大終端機（至少 40 × 10）", "Window too small; please enlarge it (at least 40 × 10)"), t.editorFg, t.editorBg).pad(t.editorBg);
    process.stdout.write(out);
    return;
  }

  // ── 第 0 列：標題 + 路徑麵包屑
  const head = new Row(cols).add(" RunFM ", t.accentFg, t.accent, true).add(" ", t.statusFg, t.tabBg);
  crumbHits = [];
  const parts = tildify(cwd).split("/").filter((x, i) => x || i === 0);
  let acc = cwd.startsWith(homedir()) ? homedir() : "/";
  const segs: { label: string; path: string; inner?: string }[] = [];
  if (tildify(cwd).startsWith("~")) {
    segs.push({ label: "~", path: homedir() });
    for (const p of parts.slice(1)) segs.push({ label: p, path: (acc = join(acc, p)) });
  } else {
    segs.push({ label: "/", path: "/" });
    for (const p of parts) if (p) segs.push({ label: p, path: (acc = join(acc, p)) });
  }
  if (arc) {
    segs.push({ label: "◆ " + basename(arc.path), path: arc.path, inner: "" } as never);
    let accI = "";
    for (const part of arc.inner ? arc.inner.split("/") : []) {
      accI = accI ? accI + "/" + part : part;
      segs.push({ label: part, path: arc.path, inner: accI } as never);
    }
  }
  // 路徑太長時，從前面省略
  const status = tr(`${showHidden ? "隱藏檔：顯示" : "隱藏檔：隱藏"}  排序：${SORT_NAMES[sortKey]} `, `hidden: ${showHidden ? "shown" : "hidden"}  sort: ${SORT_NAMES[sortKey]} `);
  const avail = cols - head.w - strW(status) - 2;
  let start = 0;
  const segWidth = (from: number) => segs.slice(from).reduce((a, s) => a + strW(s.label) + 3, 0);
  while (start < segs.length - 1 && segWidth(start) > avail) start++;
  if (start > 0) head.add("… › ", t.hint, t.tabBg);
  segs.slice(start).forEach((s, i, arr) => {
    const last = i === arr.length - 1;
    const x0 = head.w;
    head.add(s.label, last ? t.tabActiveFg : s.inner !== undefined ? t.accent : t.folder, t.tabBg, last);
    crumbHits.push({ x0, x1: head.w, path: s.path, inner: s.inner });
    if (!last) head.add(" › ", t.hint, t.tabBg);
  });
  const gap = cols - head.w - strW(status);
  if (gap > 0) head.add(" ".repeat(gap), t.hint, t.tabBg);
  head.add(status, t.hint, t.tabBg);
  out += head.pad(t.tabBg);

  // ── 欄位寬度
  const numW = Math.max(2, String(view.length).length);
  const showDate = L.listW >= 56;
  const showSize = L.listW >= 40;
  const dateW = showDate ? 12 : 0;
  const sizeW = showSize ? 8 : 0;
  const nameW = Math.max(8, L.listW - numW - 5 - sizeW - dateW - 2);

  // ── 第 1 列：欄位標題
  const hdrBg = t.sideBg;
  const hdr = new Row(cols);
  const arrow = (k: SortKey) => (sortKey === k ? " ▾" : "");
  hdr.add(" " + padL("#", numW) + "   ", t.hint, hdrBg);
  headerHits = [];
  let x0 = hdr.w;
  hdr.add(padR(tr("名稱", "Name") + arrow("name"), nameW + 1), sortKey === "name" ? t.accent : t.hint, hdrBg, sortKey === "name");
  headerHits.push({ x0, x1: hdr.w, key: "name" });
  if (showSize) {
    x0 = hdr.w;
    hdr.add(padL(tr("大小", "Size") + arrow("size"), sizeW), sortKey === "size" ? t.accent : t.hint, hdrBg, sortKey === "size");
    headerHits.push({ x0, x1: hdr.w, key: "size" });
  }
  if (showDate) {
    x0 = hdr.w;
    hdr.add("  " + padR(tr("修改時間", "Modified") + arrow("time"), dateW - 2), sortKey === "time" ? t.accent : t.hint, hdrBg, sortKey === "time");
    headerHits.push({ x0, x1: hdr.w, key: "time" });
  }
  if (L.preview) {
    hdr.add(" ".repeat(Math.max(0, L.listW - hdr.w)), t.hint, hdrBg).add("│", t.border, hdrBg).add(tr(" 預覽", " Preview"), t.hint, hdrBg);
  }
  out += "\r\n" + hdr.pad(hdrBg);

  // ── 清單
  if (sel < top) top = sel;
  if (sel >= top + L.listH) top = sel - L.listH + 1;
  top = Math.max(0, Math.min(top, Math.max(0, view.length - L.listH)));
  const preview = L.preview ? renderPreview(view[sel], L, t) : [];
  const hasParent = !!view[0]?.parent;
  const q = query.toLowerCase();

  for (let i = 0; i < L.listH; i++) {
    const idx = top + i;
    const e = view[idx];
    const row = new Row(L.listW);
    if (!e) {
      if (idx === 0 && !view.length) row.add(query ? tr(`  沒有符合「${query}」的項目`, `  Nothing matches "${query}"`) : tr("  （空資料夾）", "  (empty folder)"), t.hint, t.editorBg);
      out += "\r\n" + row.pad(t.editorBg);
    } else {
      const cursor = idx === sel;
      const isMarked = marked.has(e.path);
      const inClip = clip?.paths.includes(e.path);
      const bg = cursor ? t.selection : isMarked ? t.curLine : t.editorBg;
      const num = String(hasParent ? idx : idx + 1);
      const isArc = !arc && !e.isDir && !!archiveKind(e.name);
      const icon = e.parent ? "↰" : e.isLink ? "↪" : e.isDir ? "▸" : isArc ? "◆" : e.exec ? "▪" : "·";
      const fg = e.broken ? t.hint : e.isDir ? t.folder : isArc ? t.accent : e.isLink ? t.type : e.exec ? t.string : e.hidden ? t.hint : t.editorFg;
      row.add(" " + padL(num, numW) + " ", cursor ? t.gutterActive : t.gutter, bg);
      row.add(isMarked ? "●" : inClip ? (clip!.mode === "cut" ? "✂" : "⧉") : " ", isMarked ? t.accent : t.modified, bg, true);
      row.add(icon + " ", fg, bg);

      // 名稱（搜尋到的部分反白）
      const name = ell(e.name + (e.isDir && !e.parent ? "/" : ""), nameW);
      const mi = q ? name.toLowerCase().indexOf(q) : -1;
      if (mi >= 0) {
        row.add(name.slice(0, mi), fg, bg, e.isDir);
        row.add(name.slice(mi, mi + q.length), t.matchFg, t.matchBg, true);
        row.add(name.slice(mi + q.length), fg, bg, e.isDir);
      } else row.add(name, fg, bg, e.isDir);
      row.add(" ".repeat(Math.max(0, nameW + 1 - strW(name))), fg, bg);
      if (showSize) row.add(padL(e.isDir ? "" : humanSize(e.size), sizeW), t.hint, bg);
      if (showDate) row.add("  " + padR(shortTime(e.mtime), dateW - 2), t.hint, bg);
      out += "\r\n" + row.pad(bg);
    }
    if (L.preview) out += FG(t.border) + BG(t.editorBg) + "│" + (preview[i] ?? "");
  }
  if (L.preview) {
    // 預覽比清單多一列（欄位標題那列給預覽標題用），最後一列補在狀態列之前不需要；保持版面一致
  }

  // ── 狀態列
  const dirs = view.filter((e) => e.isDir && !e.parent).length;
  const files = view.filter((e) => !e.isDir).length;
  const e = view[sel];
  const leftParts = [tr(`${arc ? `壓縮檔 ${basename(arc.path)}（${arc.kind}）· ` : ""}${dirs} 個資料夾、${files} 個檔案`, `${arc ? `archive ${basename(arc.path)} (${arc.kind}) · ` : ""}${plural(dirs, "folder")}, ${plural(files, "file")}`)];
  if (query) leftParts.push(tr(`篩選：「${query}」`, `filter: "${query}"`));
  if (marked.size) leftParts.push(tr(`已標記 ${marked.size} 個`, `${marked.size} marked`));
  if (clip) leftParts.push(tr(`剪貼簿：${clip.mode === "copy" ? "複製" : "剪下"} ${clip.paths.length} 個`, `clipboard: ${clip.mode === "copy" ? "copy" : "cut"} ${clip.paths.length}`));
  const left = " " + leftParts.join("　·　");
  const right = e && !e.parent ? `${e.isDir ? tr("資料夾", "folder") : humanSize(e.size)}  ${permString(e)} ` : "";
  const st = new Row(cols).add(left, t.statusFg, t.statusBg);
  st.add(" ".repeat(Math.max(1, cols - st.w - strW(right))), t.statusFg, t.statusBg).add(right, t.statusFg, t.statusBg);
  out += "\r\n" + st.pad(t.statusBg);

  // ── 訊息列 / 提示列 / 搜尋列
  const msg = new Row(cols);
  let cursorPos: number | null = null;
  if (prompt) {
    msg.add(prompt.label, t.msgFg, t.msgBg, true);
    const before = prompt.raw ? "" : prompt.value.slice(0, prompt.pos);
    if (!prompt.raw) {
      msg.add(before, t.msgFg, t.msgBg);
      cursorPos = msg.w;
      msg.add(prompt.value.slice(prompt.pos), t.msgFg, t.msgBg);
    }
    msg.add(prompt.hint, t.hint, t.msgBg);
  } else if (searching) {
    msg.add(tr("搜尋：", "Search: "), t.msgFg, t.msgBg, true).add(query, t.msgFg, t.msgBg);
    cursorPos = msg.w;
    msg.add(tr("（即時篩選，Enter 完成，Esc 清除）", "  (filters as you type; Enter done, Esc clear)"), t.hint, t.msgBg);
  } else if (job) {
    msg.add(" " + jobStatus(), t.modified, t.msgBg);
  } else if (message && Date.now() - messageTime < MESSAGE_MS) {
    msg.add(" " + message, t.msgFg, t.msgBg);
  } else if (arc) {
    msg.add(tr(" Enter 開啟 / 進入  ← 上一層（最上層時離開壓縮檔）  空白 標記  u 解壓縮  o 用系統程式開啟  / 搜尋  ? 說明  q 離開", " Enter open  ← up (leaves the archive at the top)  Space mark  u extract  o system app  / search  ? help  q quit"), t.hint, t.msgBg);
  } else {
    msg.add(tr(" Enter 開啟  ← 上一層  空白 標記  c 複製  x 剪下  p 貼上  d 刪除  r 改名  z 壓縮  u 解壓縮  w 下載  n 新檔  m 新資料夾  / 搜尋  ? 說明  q 離開", " Enter open  ← up  Space mark  c copy  x cut  p paste  d delete  r rename  z zip  u extract  w download  n file  m folder  / search  ? help  q quit"), t.hint, t.msgBg);
  }
  out += "\r\n" + msg.pad(t.msgBg);

  if (helpOpen) out += renderHelp(L, t);
  if (cursorPos !== null) out += `\x1b[${rows};${cursorPos + 1}H\x1b[6 q\x1b[?25h`;
  process.stdout.write(out);
}

const HELP: [string, string][] = [
  ["↑↓ / j k", tr("上下移動", "Move up / down")],
  ["→ / l / Enter", tr("進入資料夾 / 開啟檔案", "Enter folder / open file")],
  ["← / h / Backspace", tr("回到上一層", "Go to the parent folder")],
  ["PgUp / PgDn", tr("翻頁", "Page up / down")],
  ["Home End / g G", tr("第一個 / 最後一個", "First / last")],
  ["0–9", tr("輸入編號跳過去（0 是上一層）", "Type a number to jump (0 is the parent)")],
  ["~", tr("回到家目錄", "Home folder")],
  ["", ""],
  ["Enter", tr("文字檔用 RunCode，其他用系統程式", "Text files in RunCode, others in a system app")],
  ["e / o", tr("一律用 RunCode / 系統預設程式開啟", "Always open in RunCode / the default app")],
  [tr("空白鍵", "Space"), tr("標記 / 取消標記（可多選）", "Mark / unmark (multi-select)")],
  ["c / x / p", tr("複製 / 剪下 / 貼上（同名自動改名）", "Copy / cut / paste (renames on name clashes)")],
  ["d", tr("刪除（移到垃圾桶，會先確認）", "Delete (to the Trash, asks first)")],
  ["r / n / m", tr("重新命名 / 新增檔案 / 新增資料夾", "Rename / new file / new folder")],
  ["y", tr("複製完整路徑到剪貼簿", "Copy the full path to the clipboard")],
  ["", ""],
  ["z", tr("壓縮（.zip .tar.gz .tar.bz2 .tar.xz，Tab 換格式）", "Compress (.zip .tar.gz .tar.bz2 .tar.xz; Tab cycles)")],
  [tr("Enter（壓縮檔）", "Enter (archive)"), tr("進入壓縮檔檢視、預覽、開啟裡面的檔案", "Browse, preview and open files in an archive")],
  ["u", tr("解壓縮（在壓縮檔裡只解出選取的項目）", "Extract (inside an archive: only the selection)")],
  ["w", tr("輸入網址下載到目前的資料夾", "Download a URL into the current folder")],
  [tr("Esc（工作中）", "Esc (job running)"), tr("取消正在進行的壓縮 / 解壓縮 / 下載", "Cancel the running compress / extract / download")],
  ["", ""],
  ["/", tr("搜尋（即時篩選），Esc 清除", "Search (live filter), Esc clears")],
  [". / s / i", tr("隱藏檔 / 切換排序 / 預覽窗格", "Hidden files / sort / preview pane")],
  ["Esc", tr("清除篩選 → 清除標記 → 清空剪貼簿", "Clear filter → marks → clipboard")],
  ["q / Ctrl-Q", tr("離開", "Quit")],
];

function renderHelp(L: ReturnType<typeof layout>, t: Theme) {
  // 分成幾段（空白列分隔）；畫面太矮時改成兩欄
  const groups: [string, string][][] = [[]];
  for (const item of HELP) {
    if (item[0] === "") groups.push([]);
    else groups[groups.length - 1]!.push(item);
  }
  const keyW = Math.max(...HELP.map(([k]) => strW(k)));
  const itemW = Math.max(...HELP.map(([, v]) => keyW + strW(v) + 7));
  const oneColH = HELP.length + 4;
  const twoCol = oneColH > L.rows && L.cols >= 80; // 太窄時每欄會截斷
  let columns: [string, string][][];
  if (twoCol) {
    // 在段落之間切開，讓比較高的那一欄越矮越好
    const join2 = (gs: [string, string][][]) => gs.flatMap((g, i) => (i ? [["", ""] as [string, string], ...g] : g));
    let best = 1;
    for (let k = 1; k < groups.length; k++) {
      const hk = Math.max(join2(groups.slice(0, k)).length, join2(groups.slice(k)).length);
      const hb = Math.max(join2(groups.slice(0, best)).length, join2(groups.slice(best)).length);
      if (hk < hb) best = k;
    }
    const left = join2(groups.slice(0, best));
    const right = join2(groups.slice(best));
    columns = [left, right];
  } else columns = [HELP];
  const colH = Math.max(...columns.map((c) => c.length));
  const w = Math.min(L.cols, itemW * columns.length);
  const h = Math.min(L.rows, colH + 4);
  const x = Math.max(0, Math.floor((L.cols - w) / 2));
  const y = Math.max(0, Math.floor((L.rows - h) / 2));
  const cw = Math.floor(w / columns.length);
  let out = "";
  const line = (i: number, s: string) => (out += `\x1b[${y + i + 1};${x + 1}H` + s);
  line(0, new Row(w).add(tr(` RunFM ${VERSION} 快捷鍵`, ` RunFM ${VERSION} shortcuts`), t.accentFg, t.accent, true).pad(t.accent));
  line(1, new Row(w).pad(t.sideBg));
  for (let i = 0; i < Math.min(colH, h - 4); i++) {
    const row = new Row(w);
    columns.forEach((c, ci) => {
      const [k, v] = c[i] ?? ["", ""];
      const cell = new Row(ci === columns.length - 1 ? w - cw * ci : cw);
      if (k) cell.add("  " + padR(k, keyW) + "   ", t.accent, t.sideBg, true).add(v, t.sideFg, t.sideBg);
      row.s += cell.pad(t.sideBg);
    });
    line(i + 2, row.s);
  }
  line(h - 2, new Row(w).pad(t.sideBg));
  line(h - 1, new Row(w).add(tr("  按任意鍵關閉", "  Press any key to close"), t.hint, t.sideBg).pad(t.sideBg));
  return out;
}

// ────────────────────────────── 啟動與結束 ──────────────────────────────

function quit(): never {
  if (job) cancelJob();
  try {
    rmSync(TMP_ROOT, { recursive: true, force: true });
  } catch {}
  restoreTerminal();
  process.exit(0);
}

/** 有工作在進行時先確認 */
function quitAsk() {
  if (!job) return quit();
  confirm(tr(`「${job.label}」還沒完成，要取消並離開嗎？`, `"${job.label}" isn't finished. Cancel it and quit?`), () => {
    const out = job?.output;
    cancelJob();
    if (out) rmSync(out, { force: true });
    quit();
  });
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(tr("RunFM 需要在終端機中執行", "RunFM must be run in a terminal"));
  process.exit(1);
}

// 參數：資料夾就開這個資料夾；檔案就開它所在的資料夾並選取它
{
  const arg = process.argv[2] ? resolve(process.argv[2]) : process.cwd();
  let selectPath: string | undefined;
  let dir = arg;
  try {
    if (!statSync(arg).isDirectory()) {
      dir = dirname(arg);
      selectPath = arg;
    }
  } catch {
    console.error(tr(`RunFM：找不到 ${process.argv[2]}`, `RunFM: ${process.argv[2]} not found`));
    process.exit(1);
  }
  cwd = dir;
  refresh(selectPath);
  setTitle();
}

process.on("uncaughtException", (e) => {
  restoreTerminal();
  console.error(e);
  process.exit(1);
});

setupTerminal();
process.stdin.resume();

const decoder = new TextDecoder();
process.stdin.on("data", (buf: Buffer) => {
  for (const k of parseKeys(decoder.decode(buf, { stream: true }))) handleKey(k);
  render();
});
process.stdout.on("resize", render);
render();
