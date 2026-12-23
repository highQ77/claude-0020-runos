#!/usr/bin/env bun
/**
 * RunCode — 用 Bun 寫的終端機程式編輯器
 *
 * 用法：RunCode [資料夾 或 檔案...]
 *
 * 版面：左側專案樹 ｜ 右側分頁 + 編輯器 ｜ 下方終端機
 *
 * 專案   Ctrl-G 切換專案資料夾（Tab 補完、↑↓ 最近的專案）
 * 面板   Ctrl-E 專案樹  Ctrl-T 顯示/隱藏終端機  Ctrl-\ 在編輯器與終端機之間切換
 *        Ctrl-B 顯示/隱藏側邊欄  Ctrl-K 佈景主題  滑鼠可點選、拖曳選取、滾輪捲動
 * 檔案   Ctrl-S 存檔  Ctrl-O 開檔  Ctrl-W 關閉  Ctrl-N / Ctrl-P 下一個 / 上一個檔案  Ctrl-Q 離開
 * 編輯   Ctrl-C / Ctrl-X / Ctrl-V 複製 / 剪下 / 貼上   Ctrl-Z / Ctrl-Y 復原 / 重做
 *        Tab / Shift-Tab 縮排   Shift + 方向鍵 選取   Ctrl-A 全選
 * 選取   滑鼠拖曳選取、雙擊選字、三擊選整行、Shift + 點擊延伸選取
 *        Ctrl-C 拷貝選取  Delete / Backspace 刪除選取  滑鼠右鍵：拷貝 / 剪下 / 貼上 / 刪除 / 全選 選單
 * 搜尋   Ctrl-F 搜尋  Ctrl-R 取代      顯示   Ctrl-L 切換自動換行
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { TerminalPanel, renderCells } from "./terminal";
import { IS_WIN, canTrash, copyToClipboard, moveToTrash, readClipboard } from "./clipboard";
import { L as tr, plural } from "./i18n";
import { BG, FG, THEMES, type Theme } from "./themes";
import { HL, detectSyntax, highlightLine, hlColor, type Syntax } from "./syntax";
import { FileTree } from "./tree";

const TAB_STOP = 4;
const UNDO_LIMIT = 1000;
const UNDO_MERGE_MS = 1000;
const MESSAGE_MS = 5000;

const HELP_EDITOR =
  tr("^S 存檔 ^O 開檔 ^W 關閉 ^N/^P 切換檔案 ^F 搜尋 ^R 取代 ^E 專案樹 ^G 換專案 ^T 終端機 ^K 主題 ^B 側邊欄 ^L 換行 ^Q 離開", "^S save ^O open ^W close ^N/^P switch file ^F find ^R replace ^E tree ^G project ^T terminal ^K theme ^B sidebar ^L wrap ^Q quit");
const HELP_SELECTION = tr(
  "已選取文字：Ctrl-C 拷貝  Ctrl-X 剪下  Delete / Backspace 刪除  直接打字取代  右鍵 選單  Esc 取消選取",
  "Text selected: Ctrl-C copy  Ctrl-X cut  Delete / Backspace delete  type to replace  right-click menu  Esc deselect",
);
const HELP_TREE = tr("↑↓ 移動  → 展開  ← 收合  Enter 開啟  n 新檔案  N 新資料夾  d 刪除  r 重新整理  ^G 換專案  Esc 回到編輯器", "↑↓ move  → expand  ← collapse  Enter open  n new file  N new folder  d delete  r refresh  ^G project  Esc back to editor");
const HELP_TERM = tr("Ctrl-\\ 回到編輯器  Ctrl-T 隱藏終端機  Ctrl-Q 離開 RunCode  滑鼠滾輪捲動歷史", "Ctrl-\\ back to editor  Ctrl-T hide terminal  Ctrl-Q quit RunCode  wheel scrolls history");

// ────────────────────────────── 設定檔與佈景主題 ──────────────────────────────

const CONFIG_PATH = join(homedir(), ".config", "runcode", "config.json");

interface Config {
  theme?: string;
  recent?: string[]; // 最近開啟的專案資料夾
}

function loadConfig(): Config {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveConfig(patch: Config = {}) {
  try {
    const cfg: Config = { ...loadConfig(), theme: theme().name, ...patch };
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n");
  } catch {}
}

function addRecentProject(dir: string) {
  const recent = [dir, ...(loadConfig().recent ?? []).filter((x) => x !== dir)].slice(0, 10);
  saveConfig({ recent });
}

let themeIdx = Math.max(0, THEMES.findIndex((t) => t.name === loadConfig().theme));
const theme = (): Theme => THEMES[themeIdx]!;

// ────────────────────────────── 字元寬度工具（支援中文全形字） ──────────────────────────────

function charWidth(ch: string, col: number): number {
  if (ch === "\t") return TAB_STOP - (col % TAB_STOP);
  const cp = ch.codePointAt(0)!;
  if (cp < 32 || cp === 127) return 2; // 顯示成 ^X
  return Bun.stringWidth(ch);
}

function nextIdx(s: string, i: number) {
  const cp = s.codePointAt(i);
  return i + (cp !== undefined && cp > 0xffff ? 2 : 1);
}

function prevIdx(s: string, i: number) {
  if (i <= 0) return 0;
  const lo = s.charCodeAt(i - 1);
  if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
    const hi = s.charCodeAt(i - 2);
    if (hi >= 0xd800 && hi <= 0xdbff) return i - 2;
  }
  return i - 1;
}

/** 字串索引 → 螢幕欄位 */
function colOf(line: string, idx: number) {
  let col = 0;
  for (let i = 0; i < idx && i < line.length; ) {
    const n = nextIdx(line, i);
    col += charWidth(line.slice(i, n), col);
    i = n;
  }
  return col;
}

/** 螢幕欄位 → 字串索引 */
function idxOfCol(line: string, target: number) {
  let col = 0;
  let i = 0;
  while (i < line.length) {
    const n = nextIdx(line, i);
    const w = charWidth(line.slice(i, n), col);
    if (col + w > target) break;
    col += w;
    i = n;
  }
  return i;
}

function fitWidth(s: string, width: number) {
  if (width <= 0) return "";
  if (Bun.stringWidth(s) <= width) return s;
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = Bun.stringWidth(ch);
    if (w + cw > width) break;
    out += ch;
    w += cw;
  }
  return out;
}

/** 截斷或補空白到剛好 width 欄 */
function padTo(s: string, width: number) {
  const f = fitWidth(s, width);
  return f + " ".repeat(Math.max(0, width - Bun.stringWidth(f)));
}

/**
 * 自動換行：回傳每個畫面列在這一行裡的起始索引。
 * 英文盡量在空白處斷行，中文可以在任何字之間斷。
 * 如果最後一段剛好塞滿，多加一個空段，讓行尾的游標有地方放。
 */
function wrapSegments(line: string, width: number): number[] {
  const starts = [0];
  let segStart = 0;
  let col = 0;
  let lastBreak = -1;
  let i = 0;
  while (i < line.length) {
    const n = nextIdx(line, i);
    const ch = line.slice(i, n);
    const w = charWidth(ch, col);
    if (col + w > width && col > 0) {
      const brk = lastBreak > segStart ? lastBreak : i;
      starts.push(brk);
      segStart = brk;
      i = brk;
      col = 0;
      lastBreak = -1;
      continue;
    }
    if (ch === " ") lastBreak = n;
    col += w;
    i = n;
  }
  if (col >= width) starts.push(line.length);
  return starts;
}

// ────────────────────────────── 文件（每個開啟的檔案一份） ──────────────────────────────

interface Pos {
  y: number;
  x: number;
}
interface Range {
  sy: number;
  sx: number;
  ey: number;
  ex: number;
}
interface Snapshot {
  lines: string[];
  cx: number;
  cy: number;
  id: number;
}

class Doc {
  filename: string | null; // 絕對路徑
  syntax: Syntax | null;
  lines: string[] = [""];
  eol = "\n";
  bom = false;
  indentWithTabs = false;

  cx = 0; // 游標在該行的字串索引
  cy = 0; // 游標所在行
  wantCol = 0; // 上下移動時想保持的畫面欄位（自動換行時是段內欄位）
  rowoff = 0; // 畫面最上面是哪一行
  suboff = 0; // ……的第幾個換行段
  coloff = 0; // 不換行時的水平捲動
  viewLocked = false; // 用滑鼠滾輪捲動時，畫面不要跟著游標跳回去
  anchor: Pos | null = null; // 選取的起點

  undoStack: Snapshot[] = [];
  redoStack: Snapshot[] = [];
  lastEditKind = "";
  lastEditTime = 0;
  docId = 0;
  nextDocId = 1;
  savedId = 0;

  constructor(filename: string | null) {
    this.filename = filename;
    this.syntax = detectSyntax(filename);
  }
  get dirty() {
    return this.docId !== this.savedId;
  }
  get title() {
    return this.filename ? basename(this.filename) : tr("[未命名]", "[untitled]");
  }
}

// ────────────────────────────── 全域狀態 ──────────────────────────────

type Focus = "tree" | "editor" | "term";

let rootPath = process.cwd();
let docs: Doc[] = [];
let cur = 0;
let d: Doc = new Doc(null); // 目前的文件
let tree: FileTree;
let term: TerminalPanel;

let focus: Focus = "editor";
let sidebarVisible = true;
let termVisible = false;

let wrap = true;
let message = "";
let messageTime = 0;
let prompt: Prompt | null = null;
let match: { row: number; col: number; len: number } | null = null;
let lastQuery = "";
let confirmPending: string | null = null; // 等待再按一次確認的動作
let clip = { text: "", line: false };

// 滑鼠用：上一次繪製時的位置資訊
let tabHits: { x0: number; x1: number; i: number }[] = [];
let editorRowMap: ({ r: number; seg: number } | null)[] = [];
let dragging = false;

function setMessage(msg: string) {
  message = msg;
  messageTime = Date.now();
}

/** 專案內的檔案顯示相對路徑 */
function disp(p: string) {
  const r = relative(rootPath, p);
  return r && !r.startsWith("..") ? r : p;
}

// ────────────────────────────── 檔案讀寫 ──────────────────────────────

function loadDoc(file: string): Doc {
  const abs = resolve(file);
  const doc = new Doc(abs);
  if (!existsSync(abs)) {
    setMessage(tr(`新檔案：${disp(abs)}`, `New file: ${disp(abs)}`));
    return doc;
  }
  if (statSync(abs).isDirectory()) throw new Error(tr(`${file} 是資料夾`, `${file} is a folder`));
  let raw = readFileSync(abs, "utf8");
  doc.bom = raw.startsWith("\uFEFF");
  if (doc.bom) raw = raw.slice(1);
  doc.eol = raw.includes("\r\n") ? "\r\n" : "\n";
  doc.lines = raw.split(/\r?\n/);
  doc.indentWithTabs = doc.lines.some((l) => l.startsWith("\t"));
  doc.syntax = detectSyntax(abs, doc.lines[0]);
  return doc;
}

function switchTo(i: number) {
  cur = (i + docs.length) % docs.length;
  d = docs[cur]!;
  match = null;
  if (d.filename) tree?.reveal(d.filename);
}

function openFile(path: string) {
  const abs = resolve(path);
  const existing = docs.findIndex((x) => x.filename === abs);
  if (existing >= 0) return switchTo(existing);
  let doc: Doc;
  try {
    doc = loadDoc(abs);
  } catch (e) {
    return setMessage(tr(`無法開啟：${(e as Error).message}`, `Can't open: ${(e as Error).message}`));
  }
  // 目前是空白未命名檔案就直接取代它
  if (!d.filename && !d.dirty && d.lines.length === 1 && d.lines[0] === "") docs[cur] = doc;
  else docs.splice(cur + 1, 0, doc), cur++;
  switchTo(cur);
}

function closeDoc() {
  if (d.dirty && confirmPending !== "close") {
    confirmPending = "close";
    return setMessage(tr(`⚠ ${d.title} 尚未儲存！再按一次 Ctrl-W 放棄修改並關閉`, `⚠ ${d.title} has unsaved changes! Press Ctrl-W again to discard them and close`));
  }
  docs.splice(cur, 1);
  if (docs.length === 0) docs.push(new Doc(null));
  switchTo(Math.min(cur, docs.length - 1));
}

function save() {
  if (!d.filename) return saveAs();
  try {
    const isNew = !existsSync(d.filename);
    const text = (d.bom ? "\uFEFF" : "") + d.lines.join(d.eol);
    mkdirSync(dirname(d.filename), { recursive: true });
    writeFileSync(d.filename, text);
    d.savedId = d.docId;
    d.lastEditKind = ""; // 存檔後的編輯一定開新的復原群組
    setMessage(tr(`已儲存 ${disp(d.filename)}（${Buffer.byteLength(text)} 位元組）`, `Saved ${disp(d.filename)} (${Buffer.byteLength(text)} bytes)`));
    if (isNew) {
      tree.refresh();
      tree.reveal(d.filename);
    }
  } catch (e) {
    setMessage(tr(`儲存失敗：${(e as Error).message}`, `Save failed: ${(e as Error).message}`));
  }
}

function saveAs() {
  openPrompt({
    label: tr("另存為：", "Save as: "),
    hint: tr("（Enter 確定 / Esc 取消）", "  (Enter save / Esc cancel)"),
    onDone: (v) => {
      if (!v) return setMessage(tr("已取消儲存", "Save cancelled"));
      d.filename = resolve(v);
      d.syntax = detectSyntax(v, d.lines[0]);
      save();
    },
  });
}

// ────────────────────────────── 剪貼簿 ──────────────────────────────

// 各平台的剪貼簿（macOS / Linux / Windows）在 clipboard.ts
const systemCopy = copyToClipboard;
const systemPaste = readClipboard;

function setClipboard(text: string, line: boolean) {
  clip = { text, line };
  systemCopy(text);
}

// ────────────────────────────── 復原 / 重做 ──────────────────────────────

/** 每次修改文件前呼叫；連續的同類輸入會合併成一個復原步驟。 */
function beginEdit(kind: string) {
  const now = Date.now();
  const mergeable = kind === "insert" || kind === "backspace" || kind === "delete";
  if (!mergeable || kind !== d.lastEditKind || now - d.lastEditTime > UNDO_MERGE_MS) {
    d.undoStack.push({ lines: d.lines.slice(), cx: d.cx, cy: d.cy, id: d.docId });
    if (d.undoStack.length > UNDO_LIMIT) d.undoStack.shift();
    d.docId = d.nextDocId++;
  }
  d.lastEditKind = kind;
  d.lastEditTime = now;
  d.redoStack = [];
}

function restore(s: Snapshot) {
  d.lines = s.lines;
  d.cy = Math.min(s.cy, d.lines.length - 1);
  d.cx = Math.min(s.cx, d.lines[d.cy]!.length);
  d.docId = s.id;
  d.anchor = null;
  d.lastEditKind = "";
  updateWant();
}

function undo() {
  const s = d.undoStack.pop();
  if (!s) return setMessage(tr("沒有可以復原的動作", "Nothing to undo"));
  d.redoStack.push({ lines: d.lines.slice(), cx: d.cx, cy: d.cy, id: d.docId });
  restore(s);
}

function redo() {
  const s = d.redoStack.pop();
  if (!s) return setMessage(tr("沒有可以重做的動作", "Nothing to redo"));
  d.undoStack.push({ lines: d.lines.slice(), cx: d.cx, cy: d.cy, id: d.docId });
  restore(s);
}

// ────────────────────────────── 選取 ──────────────────────────────

function selRange(): Range | null {
  const a = d.anchor;
  if (!a || (a.y === d.cy && a.x === d.cx)) return null;
  return a.y < d.cy || (a.y === d.cy && a.x < d.cx)
    ? { sy: a.y, sx: a.x, ey: d.cy, ex: d.cx }
    : { sy: d.cy, sx: d.cx, ey: a.y, ex: a.x };
}

function getText(r: Range) {
  if (r.sy === r.ey) return d.lines[r.sy]!.slice(r.sx, r.ex);
  return [d.lines[r.sy]!.slice(r.sx), ...d.lines.slice(r.sy + 1, r.ey), d.lines[r.ey]!.slice(0, r.ex)].join("\n");
}

const inRange = (r: Range, y: number, x: number) =>
  (y > r.sy || (y === r.sy && x >= r.sx)) && (y < r.ey || (y === r.ey && x < r.ex));

function selectAll() {
  d.anchor = { y: 0, x: 0 };
  d.cy = d.lines.length - 1;
  d.cx = d.lines[d.cy]!.length;
  updateWant();
}

// ────────────────────────────── 編輯動作 ──────────────────────────────

/** 直接刪除範圍（不記錄復原），游標移到範圍開頭 */
function rawDelete(r: Range) {
  const head = d.lines[r.sy]!.slice(0, r.sx);
  const tail = d.lines[r.ey]!.slice(r.ex);
  if (r.sy === r.ey) d.lines[r.sy] = head + tail;
  else d.lines = [...d.lines.slice(0, r.sy), head + tail, ...d.lines.slice(r.ey + 1)];
  d.cy = r.sy;
  d.cx = r.sx;
  d.anchor = null;
}

/** 直接在游標處插入文字（不記錄復原） */
function rawInsert(text: string) {
  const line = d.lines[d.cy]!;
  const before = line.slice(0, d.cx);
  const after = line.slice(d.cx);
  const parts = text.split("\n");
  if (parts.length === 1) {
    d.lines[d.cy] = before + text + after;
    d.cx += text.length;
  } else {
    const last = parts[parts.length - 1]!;
    const middle = [before + parts[0], ...parts.slice(1, -1), last + after];
    d.lines = [...d.lines.slice(0, d.cy), ...middle, ...d.lines.slice(d.cy + 1)];
    d.cy += parts.length - 1;
    d.cx = last.length;
  }
}

function insertText(text: string, kind: string) {
  const r = selRange();
  if (!text && !r) return;
  beginEdit(r ? "replace-selection" : kind);
  if (r) rawDelete(r);
  d.anchor = null;
  rawInsert(text);
  updateWant();
}

function newline() {
  const r = selRange();
  beginEdit("newline");
  if (r) rawDelete(r);
  d.anchor = null;
  const indent = /^[ \t]*/.exec(d.lines[d.cy]!)![0].slice(0, d.cx);
  rawInsert("\n" + indent);
  updateWant();
}

function tab() {
  const r = selRange();
  if (r && r.sy !== r.ey) return indentLines(false);
  if (d.indentWithTabs) return insertText("\t", "insert");
  const col = colOf(d.lines[d.cy]!, r ? r.sx : d.cx);
  insertText(" ".repeat(TAB_STOP - (col % TAB_STOP)), "insert");
}

/** 對目前行或選取的所有行縮排 / 取消縮排 */
function indentLines(outdent: boolean) {
  const r = selRange();
  const sy = r ? r.sy : d.cy;
  const ey = r ? (r.ex === 0 && r.ey > r.sy ? r.ey - 1 : r.ey) : d.cy;
  const unit = d.indentWithTabs ? "\t" : " ".repeat(TAB_STOP);
  beginEdit("indent");
  for (let y = sy; y <= ey; y++) {
    const line = d.lines[y]!;
    let delta: number;
    if (outdent) {
      const m = /^(\t| {1,4})/.exec(line);
      if (!m) continue;
      d.lines[y] = line.slice(m[0].length);
      delta = -m[0].length;
    } else {
      if (line === "") continue;
      d.lines[y] = unit + line;
      delta = unit.length;
    }
    if (d.cy === y) d.cx = Math.max(0, d.cx + delta);
    if (d.anchor && d.anchor.y === y) d.anchor.x = Math.max(0, d.anchor.x + delta);
  }
  updateWant();
}

function backspace() {
  if (deleteSelection()) return;
  d.anchor = null;
  if (d.cx === 0 && d.cy === 0) return;
  beginEdit("backspace");
  if (d.cx > 0) {
    const line = d.lines[d.cy]!;
    const p = prevIdx(line, d.cx);
    d.lines[d.cy] = line.slice(0, p) + line.slice(d.cx);
    d.cx = p;
  } else {
    const prev = d.lines[d.cy - 1]!;
    d.cx = prev.length;
    d.lines[d.cy - 1] = prev + d.lines[d.cy];
    d.lines.splice(d.cy, 1);
    d.cy--;
  }
  updateWant();
}

function del() {
  if (deleteSelection()) return;
  d.anchor = null;
  const line = d.lines[d.cy]!;
  if (d.cx >= line.length && d.cy >= d.lines.length - 1) return;
  beginEdit("delete");
  if (d.cx < line.length) d.lines[d.cy] = line.slice(0, d.cx) + line.slice(nextIdx(line, d.cx));
  else {
    d.lines[d.cy] = line + d.lines[d.cy + 1];
    d.lines.splice(d.cy + 1, 1);
  }
}

/** 訊息裡顯示的文字片段：第一行的開頭，換行以 ⏎ 表示 */
function snippet(text: string) {
  const first = text.split("\n")[0]!;
  const more = text.includes("\n") ? ` ⏎ …（${text.split("\n").length} ${tr("行", "lines")}）` : "";
  const short = [...first].length > 24 ? [...first].slice(0, 24).join("") + "…" : first;
  return `「${short}」${more}`;
}

/** 刪除選取的文字（Delete / Backspace / 右鍵選單） */
function deleteSelection(): boolean {
  const r = selRange();
  if (!r) return false;
  const n = [...getText(r)].length;
  beginEdit("delete-selection");
  rawDelete(r);
  updateWant();
  setMessage(tr(`已刪除選取的 ${n} 個字（Ctrl-Z 復原）`, `Deleted ${plural(n, "selected character")} (Ctrl-Z to undo)`));
  return true;
}

function copy() {
  const r = selRange();
  if (r) {
    const text = getText(r);
    setClipboard(text, false);
    setMessage(tr(`已拷貝 ${[...text].length} 個字：${snippet(text)}`, `Copied ${plural([...text].length, "character")}: ${snippet(text)}`));
  } else {
    setClipboard(d.lines[d.cy]! + "\n", true);
    setMessage(tr("已複製整行", "Copied the line"));
  }
}

function cut() {
  const r = selRange();
  if (r) {
    const text = getText(r);
    setClipboard(text, false);
    beginEdit("cut");
    rawDelete(r);
    setMessage(tr(`已剪下 ${[...text].length} 個字`, `Cut ${plural([...text].length, "character")}`));
  } else {
    setClipboard(d.lines[d.cy]! + "\n", true);
    beginEdit("cut");
    if (d.lines.length === 1) d.lines[0] = "";
    else d.lines.splice(d.cy, 1);
    d.cy = Math.min(d.cy, d.lines.length - 1);
    d.cx = 0;
    setMessage(tr("已剪下整行", "Cut the line"));
  }
  updateWant();
}

function paste() {
  const text = systemPaste() ?? clip.text;
  if (!text) return setMessage(tr("剪貼簿是空的", "The clipboard is empty"));
  // 整行複製的內容，沒選取時貼在目前這行的上面
  if (clip.line && text === clip.text && !selRange()) {
    beginEdit("paste");
    d.anchor = null;
    const x = d.cx;
    d.cx = 0;
    rawInsert(text);
    d.cx = Math.min(x, d.lines[d.cy]!.length);
    return updateWant();
  }
  insertText(text, "paste");
}

// ────────────────────────────── 版面 ──────────────────────────────

function layout() {
  const rows = Math.max(6, process.stdout.rows || 24);
  const cols = Math.max(20, process.stdout.columns || 80);
  const mainH = rows - 2; // 狀態列 + 訊息列
  const sw = sidebarVisible && cols >= 50 ? Math.min(40, Math.max(18, Math.floor(cols * 0.22))) : 0;
  const ex = sw ? sw + 1 : 0; // 編輯區從第幾欄開始（側邊欄 + 分隔線）
  const ew = cols - ex;
  const th = termVisible ? Math.max(3, Math.floor((mainH - 1) * 0.35)) : 0; // 終端機內容列數
  const nRows = Math.max(1, mainH - 1 - (termVisible ? th + 1 : 0)); // 編輯器文字列數
  const gutter = ew > 20 ? Math.max(3, String(d.lines.length).length) + 1 : 0;
  const textCols = Math.max(4, ew - gutter);
  return { rows, cols, mainH, sw, ex, ew, th, nRows, gutter, textCols };
}
type Layout = ReturnType<typeof layout>;

// ────────────────────────────── 游標（含自動換行） ──────────────────────────────

function segs(row: number, width = layout().textCols): number[] {
  return wrap ? wrapSegments(d.lines[row]!, width) : [0];
}

/** 游標在畫面上的位置：第幾個換行段、段內第幾欄 */
function cursorVisual(width = layout().textCols) {
  const st = segs(d.cy, width);
  let seg = 0;
  while (seg + 1 < st.length && st[seg + 1]! <= d.cx) seg++;
  const s = st[seg]!;
  return { seg, col: colOf(d.lines[d.cy]!.slice(s), d.cx - s) };
}

function setVisual(seg: number, col: number) {
  const line = d.lines[d.cy]!;
  const st = segs(d.cy);
  seg = Math.min(seg, st.length - 1);
  const s = st[seg]!;
  const e = seg + 1 < st.length ? st[seg + 1]! : line.length;
  let idx = s + idxOfCol(line.slice(s, e), col);
  if (seg + 1 < st.length && idx >= e && e > s) idx = prevIdx(line, e); // 不要跳到下一段
  d.cx = idx;
}

function updateWant() {
  d.wantCol = cursorVisual().col;
}

function moveVisual(delta: number) {
  let { seg } = cursorVisual();
  for (let k = 0; k < Math.abs(delta); k++) {
    if (delta < 0) {
      if (seg > 0) seg--;
      else if (d.cy > 0) seg = segs(--d.cy).length - 1;
      else break;
    } else {
      if (seg < segs(d.cy).length - 1) seg++;
      else if (d.cy < d.lines.length - 1) (d.cy++, (seg = 0));
      else break;
    }
  }
  setVisual(seg, d.wantCol);
}

const isWordChar = (c: string) => /[\p{L}\p{N}_]/u.test(c);

function move(name: string) {
  const line = d.lines[d.cy]!;
  switch (name) {
    case "left":
      if (d.cx > 0) d.cx = prevIdx(line, d.cx);
      else if (d.cy > 0) d.cx = d.lines[--d.cy]!.length;
      break;
    case "right":
      if (d.cx < line.length) d.cx = nextIdx(line, d.cx);
      else if (d.cy < d.lines.length - 1) (d.cy++, (d.cx = 0));
      break;
    case "up":
      return moveVisual(-1);
    case "down":
      return moveVisual(1);
    case "pageup":
      return moveVisual(-layout().nRows);
    case "pagedown":
      return moveVisual(layout().nRows);
    case "home": {
      const first = /^[ \t]*/.exec(line)![0].length;
      d.cx = d.cx === first ? 0 : first; // 智慧 Home：先跳到縮排後，再按一次跳到行首
      break;
    }
    case "end":
      d.cx = line.length;
      break;
    case "wordleft":
      if (d.cx === 0) {
        if (d.cy > 0) d.cx = d.lines[--d.cy]!.length;
        break;
      }
      while (d.cx > 0 && !isWordChar(line.slice(prevIdx(line, d.cx), d.cx))) d.cx = prevIdx(line, d.cx);
      while (d.cx > 0 && isWordChar(line.slice(prevIdx(line, d.cx), d.cx))) d.cx = prevIdx(line, d.cx);
      break;
    case "wordright":
      if (d.cx >= line.length) {
        if (d.cy < d.lines.length - 1) (d.cy++, (d.cx = 0));
        break;
      }
      while (d.cx < line.length && !isWordChar(line.slice(d.cx, nextIdx(line, d.cx)))) d.cx = nextIdx(line, d.cx);
      while (d.cx < line.length && isWordChar(line.slice(d.cx, nextIdx(line, d.cx)))) d.cx = nextIdx(line, d.cx);
      break;
  }
  updateWant();
}

/** 調整捲動，讓游標留在畫面內（滑鼠滾輪捲動時除外） */
function scroll(L: Layout) {
  const n = d.lines.length;
  if (d.rowoff >= n) (d.rowoff = n - 1), (d.suboff = 0);
  d.suboff = Math.min(d.suboff, segs(d.rowoff, L.textCols).length - 1);
  const cv = cursorVisual(L.textCols);
  if (d.viewLocked) return cv;

  if (d.cy < d.rowoff || (d.cy === d.rowoff && cv.seg < d.suboff)) {
    d.rowoff = d.cy;
    d.suboff = cv.seg;
  } else {
    if (d.cy - d.rowoff >= L.nRows) (d.rowoff = d.cy - L.nRows + 1), (d.suboff = 0);
    let count: number;
    if (d.rowoff === d.cy) count = cv.seg - d.suboff + 1;
    else {
      count = segs(d.rowoff, L.textCols).length - d.suboff;
      for (let r = d.rowoff + 1; r < d.cy; r++) count += segs(r, L.textCols).length;
      count += cv.seg + 1;
    }
    while (count > L.nRows) {
      if (d.suboff < segs(d.rowoff, L.textCols).length - 1) d.suboff++;
      else (d.rowoff++, (d.suboff = 0));
      count--;
    }
  }

  if (wrap) d.coloff = 0;
  else {
    if (cv.col < d.coloff) d.coloff = cv.col;
    if (cv.col >= d.coloff + L.textCols) d.coloff = cv.col - L.textCols + 1;
  }
  return cv;
}

/** 滑鼠滾輪：只捲動畫面，不移動游標 */
function scrollView(delta: number) {
  d.viewLocked = true;
  for (let k = 0; k < Math.abs(delta); k++) {
    if (delta > 0) {
      if (d.suboff < segs(d.rowoff).length - 1) d.suboff++;
      else if (d.rowoff < d.lines.length - 1) (d.rowoff++, (d.suboff = 0));
    } else {
      if (d.suboff > 0) d.suboff--;
      else if (d.rowoff > 0) d.suboff = segs(--d.rowoff).length - 1;
    }
  }
}

function centerOn(row: number) {
  const { nRows } = layout();
  d.viewLocked = false;
  if (row < d.rowoff || row >= d.rowoff + nRows) {
    d.rowoff = Math.max(0, row - Math.floor(nRows / 2));
    d.suboff = 0;
  }
}

// ────────────────────────────── 搜尋與取代 ──────────────────────────────

/** 從 (row, col) 往前或往後找，會繞回檔案開頭 / 結尾。查詢全小寫時不分大小寫。 */
function searchFrom(q: string, row: number, col: number, dir: 1 | -1) {
  const n = d.lines.length;
  const ignoreCase = q === q.toLowerCase();
  for (let k = 0; k <= n; k++) {
    const r = (((row + dir * k) % n) + n) % n;
    let hay = d.lines[r]!;
    if (ignoreCase) {
      const lower = hay.toLowerCase();
      if (lower.length === hay.length) hay = lower;
    }
    let idx: number;
    if (dir === 1) idx = hay.indexOf(q, k === 0 ? col : 0);
    else {
      const from = k === 0 ? col : hay.length;
      idx = from < 0 ? -1 : hay.lastIndexOf(q, from);
    }
    if (idx >= 0) return { row: r, col: idx };
  }
  return null;
}

/** 選取的文字（只有一行時）當作搜尋的預設值 */
function selectionQuery() {
  const r = selRange();
  return r && r.sy === r.ey ? getText(r) : "";
}

function find() {
  const initial = selectionQuery();
  if (initial) {
    const r = selRange()!;
    d.cy = r.sy;
    d.cx = r.sx;
  }
  d.anchor = null;
  const saved = { cx: d.cx, cy: d.cy, rowoff: d.rowoff, suboff: d.suboff, coloff: d.coloff };
  let found: { row: number; col: number } | null = null;
  const HINT = tr("（↑↓ 上/下一個，Enter 確定並選取，Esc 取消）", "  (↑↓ prev / next, Enter select, Esc cancel)");

  const p = openPrompt({
    label: tr("搜尋：", "Find: "),
    value: initial,
    hint: lastQuery && !initial ? tr(`（上次：${lastQuery}）${HINT}`, `  (last: ${lastQuery})${HINT}`) : HINT,
    onKey: (p, key) => {
      const q = p.value;
      if (!q) {
        found = null;
        match = null;
        Object.assign(d, saved);
        p.hint = HINT;
        return;
      }
      let res: { row: number; col: number } | null;
      if (found && ["down", "right", "ctrl-f"].includes(key.name)) res = searchFrom(q, found.row, found.col + 1, 1);
      else if (found && ["up", "left"].includes(key.name)) res = searchFrom(q, found.row, found.col - 1, -1);
      else if (["text", "paste", "backspace"].includes(key.name)) res = searchFrom(q, saved.cy, saved.cx, 1);
      else return;

      if (res) {
        found = res;
        d.cy = res.row;
        d.cx = res.col;
        match = { ...res, len: q.length };
        centerOn(res.row);
        p.hint = "  " + HINT;
      } else {
        match = null;
        p.hint = tr("（找不到）", "  (not found)");
      }
    },
    onDone: (v) => {
      match = null;
      if (v === null || !found) Object.assign(d, saved);
      else {
        lastQuery = v;
        d.anchor = { y: found.row, x: found.col }; // 選取找到的文字，方便直接打字取代或 Ctrl-X
        d.cy = found.row;
        d.cx = found.col + v.length;
      }
      updateWant();
    },
  });
  if (initial) p.onKey!(p, { name: "text" });
}

function replace() {
  const initial = selectionQuery() || lastQuery;
  openPrompt({
    label: tr("取代－尋找：", "Replace — find: "),
    value: initial,
    hint: tr("（Enter 下一步 / Esc 取消）", "  (Enter next / Esc cancel)"),
    onDone: (q) => {
      if (!q) return;
      lastQuery = q;
      openPrompt({
        label: tr(`把「${q}」取代為：`, `Replace "${q}" with: `),
        hint: tr("（Enter 開始 / Esc 取消）", "  (Enter start / Esc cancel)"),
        onDone: (rep) => {
          if (rep !== null) startReplace(q, rep);
        },
      });
    },
  });
}

function startReplace(q: string, rep: string) {
  const r = selRange();
  if (r) (d.cy = r.sy), (d.cx = r.sx); // 有選取時從選取開頭開始找
  d.anchor = null;
  const ignoreCase = q === q.toLowerCase();
  const start = { row: d.cy, col: d.cx };
  let pos = { row: d.cy, col: d.cx };
  let wrapped = false;
  let count = 0;
  let began = false;

  const begin = () => {
    if (!began) beginEdit("replace"); // 整個取代過程只算一個復原步驟
    began = true;
  };
  const replaceAt = (row: number, col: number) => {
    begin();
    const line = d.lines[row]!;
    d.lines[row] = line.slice(0, col) + rep + line.slice(col + q.length);
    if (row === start.row && col < start.col) start.col += rep.length - q.length;
    count++;
  };
  const finish = () => {
    match = null;
    prompt = null;
    d.lastEditKind = "";
    setMessage(count ? tr(`已取代 ${count} 處`, `Replaced ${plural(count, "occurrence")}`) : tr(`找不到「${q}」`, `"${q}" not found`));
    updateWant();
  };
  const replaceAll = () => {
    begin();
    const needle = ignoreCase ? q.toLowerCase() : q;
    for (let y = 0; y < d.lines.length; y++) {
      const line = d.lines[y]!;
      let hay = line;
      if (ignoreCase && line.toLowerCase().length === line.length) hay = line.toLowerCase();
      let out = "";
      let last = 0;
      let idx: number;
      while ((idx = hay.indexOf(needle, last)) >= 0) {
        out += line.slice(last, idx) + rep;
        last = idx + needle.length;
        count++;
      }
      if (last > 0) d.lines[y] = out + line.slice(last);
    }
    d.cx = Math.min(d.cx, d.lines[d.cy]!.length);
    finish();
  };
  const next = () => {
    const res = searchFrom(q, pos.row, pos.col, 1);
    if (!res) return finish();
    if (res.row < pos.row || (res.row === pos.row && res.col < pos.col)) wrapped = true;
    if (wrapped && (res.row > start.row || (res.row === start.row && res.col >= start.col))) return finish();
    d.cy = res.row;
    d.cx = res.col;
    match = { ...res, len: q.length };
    centerOn(res.row);
    openPrompt({
      label: tr("取代這一處？", "Replace this one?"),
      hint: tr(" (y) 是  (n) 略過  (a) 全部取代  (Esc) 結束", " (y) yes  (n) skip  (a) all  (Esc) stop"),
      raw: true,
      onKey: (_p, key) => {
        const k = key.name === "text" ? key.text![0]!.toLowerCase() : key.name;
        if (k === "y" || k === "enter") {
          replaceAt(res.row, res.col);
          pos = { row: res.row, col: res.col + rep.length };
          d.cx = pos.col;
          next();
        } else if (k === "n") {
          pos = { row: res.row, col: res.col + q.length };
          next();
        } else if (k === "a") replaceAll();
        else if (k === "esc" || k === "ctrl-c" || k === "ctrl-q") finish();
      },
      onDone: () => {},
    });
  };
  next();
}

// ────────────────────────────── 佈景主題選擇 ──────────────────────────────

function pickTheme() {
  const original = themeIdx;
  const label = () =>
    tr("佈景主題： ", "Theme: ") + THEMES.map((t, i) => (i === themeIdx ? `[${t.name}]` : ` ${t.name} `)).join(" ");
  openPrompt({
    label: label(),
    hint: tr("  （←→ 預覽，Enter 套用，Esc 取消）", "  (←→ preview, Enter apply, Esc cancel)"),
    raw: true,
    onKey: (p, key) => {
      if (["left", "up", "backtab"].includes(key.name)) themeIdx = (themeIdx - 1 + THEMES.length) % THEMES.length;
      else if (["right", "down", "tab", "ctrl-k"].includes(key.name)) themeIdx = (themeIdx + 1) % THEMES.length;
      else if (key.name === "enter") {
        prompt = null;
        saveConfig();
        return setMessage(tr(`已套用佈景主題：${theme().name}`, `Theme applied: ${theme().name}`));
      } else if (key.name === "esc" || key.name === "ctrl-c" || key.name === "ctrl-q") {
        themeIdx = original;
        prompt = null;
        return;
      }
      p.label = label();
    },
    onDone: () => {},
  });
}

// ────────────────────────────── 提示列 ──────────────────────────────

interface Prompt {
  label: string;
  value: string;
  hint: string;
  raw?: boolean; // true：按鍵全部交給 onKey，不當成文字輸入
  onKey?: (p: Prompt, key: Key) => void;
  onDone: (value: string | null) => void;
}

function openPrompt(p: Omit<Prompt, "value"> & { value?: string }): Prompt {
  prompt = { value: "", ...p };
  return prompt;
}

function handlePromptKey(key: Key) {
  const p = prompt!;
  if (p.raw) return p.onKey?.(p, key);
  switch (key.name) {
    case "esc":
    case "ctrl-q":
    case "ctrl-c":
      prompt = null;
      return p.onDone(null);
    case "enter":
      prompt = null;
      return p.onDone(p.value);
    case "backspace":
      p.value = p.value.slice(0, prevIdx(p.value, p.value.length));
      break;
    case "text":
    case "paste":
      p.value += key.text!.split("\n")[0];
      break;
    case "ctrl-v":
      p.value += (systemPaste() ?? clip.text).split("\n")[0];
      key = { name: "paste" };
      break;
  }
  p.onKey?.(p, key);
}

// ────────────────────────────── 鍵盤與滑鼠輸入解析 ──────────────────────────────

interface Mouse {
  b: number; // 按鍵代碼（含修飾鍵、拖曳、滾輪旗標）
  x: number; // 0 起算
  y: number;
  release: boolean;
}

interface Key {
  name: string;
  text?: string;
  shift?: boolean;
  mouse?: Mouse;
  end?: number; // 這個按鍵在輸入字串中的結束位置
}

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const MOUSE_RE = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
let pasting = false;
let pasteBuf = "";

const mouseOf = (m: RegExpExecArray): Mouse => ({
  b: Number(m[1]),
  x: Number(m[2]) - 1,
  y: Number(m[3]) - 1,
  release: m[4] === "m",
});

/** 解析 CSI 序列，例如 ESC[1;2A（Shift+↑）、ESC[5~（PageUp） */
function csiKey(p1: string, mod: string | undefined, final: string): Key {
  const bits = Number(mod || 1) - 1; // 1 = Shift, 2 = Alt, 4 = Ctrl
  const shift = (bits & 1) !== 0;
  const wordMod = (bits & 6) !== 0;
  let name = "unknown";
  switch (final) {
    case "A": name = "up"; break;
    case "B": name = "down"; break;
    case "C": name = wordMod ? "wordright" : "right"; break;
    case "D": name = wordMod ? "wordleft" : "left"; break;
    case "H": name = "home"; break;
    case "F": name = "end"; break;
    case "Z": name = "backtab"; break;
    case "~":
      name = ({ "1": "home", "7": "home", "4": "end", "8": "end", "3": "delete", "5": "pageup", "6": "pagedown" } as Record<string, string>)[p1] ?? "unknown";
      if ((bits & 4) && name === "pageup") return { name: "prevdoc" };
      if ((bits & 4) && name === "pagedown") return { name: "nextdoc" };
      break;
  }
  return { name, shift };
}

function parseKeys(s: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  const push = (k: Key, end: number) => {
    k.end = end;
    keys.push(k);
    i = end;
  };
  while (i < s.length) {
    if (pasting) {
      const end = s.indexOf(PASTE_END, i);
      if (end < 0) {
        pasteBuf += s.slice(i);
        break;
      }
      pasteBuf += s.slice(i, end);
      const text = pasteBuf.replace(/\r\n?/g, "\n");
      pasteBuf = "";
      pasting = false;
      push({ name: "paste", text }, end + PASTE_END.length);
      continue;
    }

    const c = s[i]!;
    if (c === "\x1b") {
      if (s.startsWith(PASTE_START, i)) {
        pasting = true;
        i += PASTE_START.length;
        continue;
      }
      const rest = s.slice(i, i + 24);
      let m = MOUSE_RE.exec(rest);
      if (m) {
        push({ name: "mouse", mouse: mouseOf(m) }, i + m[0].length);
        continue;
      }
      m = /^\x1b\[(\d*)(?:;(\d+))?([A-Za-z~])/.exec(rest);
      if (m) {
        push(csiKey(m[1]!, m[2], m[3]!), i + m[0].length);
        continue;
      }
      m = /^\x1bO([A-Za-z])/.exec(rest);
      if (m) {
        push(csiKey("", undefined, m[1]!), i + m[0].length);
        continue;
      }
      const next = s[i + 1];
      const alt: Record<string, Key> = {
        b: { name: "wordleft" }, // macOS Option+←
        f: { name: "wordright" }, // macOS Option+→
        B: { name: "wordleft", shift: true },
        F: { name: "wordright", shift: true },
        z: { name: "ctrl-l" }, // Option+Z 也能切換換行
      };
      if (next && alt[next]) {
        push({ ...alt[next]! }, i + 2);
        continue;
      }
      push({ name: "esc" }, i + 1);
      continue;
    }
    if (c === "\r" || c === "\n") {
      push({ name: "enter" }, i + (c === "\r" && s[i + 1] === "\n" ? 2 : 1));
      continue;
    }
    if (c === "\x7f" || c === "\x08") {
      push({ name: "backspace" }, i + 1);
      continue;
    }
    if (c === "\t") {
      push({ name: "tab" }, i + 1);
      continue;
    }
    const code = c.charCodeAt(0);
    if (code === 0x1c) {
      push({ name: "ctrl-\\" }, i + 1);
      continue;
    }
    if (code < 32) {
      push({ name: "ctrl-" + String.fromCharCode(code + 96) }, i + 1);
      continue;
    }
    // 一般文字（包含中文輸入法送來的整串字）
    let j = i;
    while (j < s.length && s.charCodeAt(j) >= 32 && s[j] !== "\x7f" && s[j] !== "\x1b") j++;
    push({ name: "text", text: s.slice(i, j) }, j);
  }
  return keys;
}

/**
 * 處理一段輸入。終端機有焦點時，原始位元組直接送進 shell，
 * 只攔截 Ctrl-\（回到編輯器）、Ctrl-T（隱藏終端機）、Ctrl-Q（離開 RunCode）和滑鼠事件。
 */
function processInput(s: string) {
  while (s.length) {
    if (focus === "term" && !prompt && !pasting) {
      const re = /\x1c|\x14|\x11|\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
      let m: RegExpExecArray | null;
      let last = 0;
      let left = false;
      while ((m = re.exec(s))) {
        if (m.index > last) term.input(s.slice(last, m.index));
        last = re.lastIndex;
        if (m[0] === "\x1c") focus = "editor";
        else if (m[0] === "\x14") toggleTerminal();
        else if (m[0] === "\x11") confirmQuit();
        else handleMouse(mouseOf(m));
        if (focus !== "term" || prompt) {
          left = true;
          break;
        }
      }
      if (!left) {
        if (last < s.length) term.input(s.slice(last));
        return;
      }
      s = s.slice(last);
    } else {
      let handedOff = -1;
      for (const k of parseKeys(s)) {
        handleKey(k);
        if (focus === "term" && !prompt) {
          handedOff = k.end ?? s.length;
          break;
        }
      }
      if (handedOff < 0) return;
      s = s.slice(handedOff);
    }
  }
}

// ────────────────────────────── 焦點與面板 ──────────────────────────────

function startTerminalIfNeeded() {
  if (term.started) return;
  const L = layout();
  term.start(L.ew, L.th);
}

/** Bun 在 Windows 不支援虛擬終端機（pty），所以 Windows 版沒有內建終端機 */
function noTerminalOnWindows() {
  if (!IS_WIN) return false;
  setMessage(tr("Windows 版不支援內建終端機，請另外開一個 Windows Terminal 分頁", "The built-in terminal isn't available on Windows; open another Windows Terminal tab instead"));
  return true;
}

function toggleTerminal() {
  if (noTerminalOnWindows()) return;
  termVisible = !termVisible;
  if (termVisible) {
    focus = "term";
    startTerminalIfNeeded();
  } else if (focus === "term") focus = "editor";
}

function focusTerminal() {
  if (noTerminalOnWindows()) return;
  if (!termVisible) return toggleTerminal();
  focus = "term";
  startTerminalIfNeeded();
}

function focusTree() {
  sidebarVisible = true;
  focus = "tree";
  tree.refresh();
  if (d.filename) tree.reveal(d.filename);
  tree.ensureVisible(layout().mainH - 1);
}

function newEntry(isDir: boolean) {
  const node = tree.current;
  const base = node ? (node.dir ? node.path : dirname(node.path)) : rootPath;
  openPrompt({
    label: tr(`新${isDir ? "資料夾" : "檔案"}（${disp(base) || "."}/）：`, `New ${isDir ? "folder" : "file"} (${disp(base) || "."}/): `),
    hint: tr("（Enter 建立 / Esc 取消）", "  (Enter create / Esc cancel)"),
    onDone: (v) => {
      if (!v) return;
      const p = resolve(base, v);
      if (existsSync(p)) return setMessage(tr(`已經存在：${disp(p)}`, `Already exists: ${disp(p)}`));
      try {
        if (isDir) mkdirSync(p, { recursive: true });
        else {
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, "");
        }
      } catch (e) {
        return setMessage(tr(`建立失敗：${(e as Error).message}`, `Couldn't create it: ${(e as Error).message}`));
      }
      tree.refresh();
      tree.reveal(p);
      if (!isDir) {
        openFile(p);
        focus = "editor";
      }
      setMessage(tr(`已建立 ${disp(p)}`, `Created ${disp(p)}`));
    },
  });
}

// canTrash / moveToTrash：macOS 垃圾桶、Linux gio trash、Windows 資源回收筒（clipboard.ts）

/** 專案樹按 d / Delete：詢問後刪除選取的檔案或資料夾 */
function deleteEntry() {
  const node = tree.current;
  if (!node) return;
  const p = node.path;
  const inside = (f: string | null) => !!f && (f === p || f.startsWith(p + sep));
  const openDocs = docs.filter((x) => inside(x.filename));
  const dirtyDocs = openDocs.filter((x) => x.dirty);

  let what = node.dir ? tr(`資料夾「${disp(p)}」`, ` folder "${disp(p)}"`) : tr(`「${disp(p)}」`, ` "${disp(p)}"`);
  if (node.dir) {
    let n = 0;
    try {
      n = readdirSync(p, { recursive: true }).length;
    } catch {}
    if (n) what += tr(`及裡面 ${n} 個項目`, ` and the ${plural(n, "item")} in it`);
  }
  const trash = canTrash();
  const notes = [trash ? tr("會移到垃圾桶", "moves to the Trash") : tr("⚠ 會永久刪除，無法復原", "⚠ permanent; can't be undone")];
  if (dirtyDocs.length) notes.push(tr(`${dirtyDocs.map((x) => x.title).join("、")} 未儲存的修改會一併捨棄`, `unsaved changes in ${dirtyDocs.map((x) => x.title).join(", ")} will be discarded`));

  openPrompt({
    label: tr(`刪除${what}？（${notes.join("；")}）`, `Delete${what}? (${notes.join("; ")})`),
    hint: tr("  (y) 刪除  (n / Esc) 取消", "  (y) Delete  (n / Esc) Cancel"),
    raw: true,
    onKey: (_p, key) => {
      const k = key.name === "text" ? key.text![0]! : key.name;
      if (k === "y" || k === "Y") {
        prompt = null;
        if (trash) {
          if (!moveToTrash(p)) return setMessage(tr(`刪除失敗：${disp(p)}`, `Delete failed: ${disp(p)}`));
        } else {
          try {
            rmSync(p, { recursive: true });
          } catch (e) {
            return setMessage(tr(`刪除失敗：${(e as Error).message}`, `Delete failed: ${(e as Error).message}`));
          }
        }
        // 關掉被刪除的檔案的分頁
        for (const doc of openDocs) docs.splice(docs.indexOf(doc), 1);
        if (!docs.length) docs.push(new Doc(null));
        if (docs.includes(d)) cur = docs.indexOf(d);
        else switchTo(Math.min(cur, docs.length - 1));
        tree.refresh();
        tree.ensureVisible(layout().mainH - 1);
        setMessage(tr(`已${trash ? "移到垃圾桶" : "刪除"}：${disp(p)}`, `${trash ? "Moved to the Trash" : "Deleted"}: ${disp(p)}`));
      } else if (["n", "N", "esc", "enter", "ctrl-c"].includes(k)) {
        prompt = null;
        setMessage(tr("已取消刪除", "Delete cancelled"));
      }
    },
    onDone: () => {},
  });
}

/** 專案樹有焦點時的按鍵；回傳 false 代表交給一般快捷鍵處理 */
function handleTreeKey(key: Key): boolean {
  const h = layout().mainH - 1;
  const node = tree.current;
  switch (key.name) {
    case "up": tree.move(-1); break;
    case "down": tree.move(1); break;
    case "pageup": tree.move(-h); break;
    case "pagedown": tree.move(h); break;
    case "home": tree.sel = 0; break;
    case "end": tree.sel = Math.max(0, tree.items.length - 1); break;
    case "right": tree.expand(); break;
    case "left": tree.collapse(); break;
    case "enter":
      if (!node) break;
      if (node.dir) tree.toggle(node);
      else {
        openFile(node.path);
        focus = "editor";
      }
      break;
    case "text": {
      const c = key.text![0];
      if (c === " " && node && !node.dir) openFile(node.path); // 空白鍵：預覽，焦點留在樹
      else if (c === " " && node) tree.toggle(node);
      else if (c === "n") newEntry(false);
      else if (c === "N") newEntry(true);
      else if (c === "d") deleteEntry();
      else if (c === "r") {
        tree.refresh();
        setMessage(tr("已重新整理專案樹", "Project tree refreshed"));
      }
      break;
    }
    case "delete":
      deleteEntry();
      break;
    case "esc":
      focus = "editor";
      break;
    case "ctrl-s": case "ctrl-q": case "ctrl-o": case "ctrl-n": case "ctrl-p":
    case "ctrl-w": case "ctrl-l": case "nextdoc": case "prevdoc":
      return false;
  }
  tree.ensureVisible(h);
  return true;
}

// ────────────────────────────── 右鍵選單 ──────────────────────────────

interface CtxItem {
  label: string;
  key: string;
  enabled: () => boolean;
  run: () => void;
}

let ctxMenu: { x: number; y: number; sel: number; rect: { x: number; y: number; w: number; h: number } | null } | null = null;

function ctxItems(): (CtxItem | null)[] {
  const has = () => !!selRange();
  return [
    { label: tr("拷貝", "Copy"), key: "Ctrl-C", enabled: has, run: copy },
    { label: tr("剪下", "Cut"), key: "Ctrl-X", enabled: has, run: cut },
    { label: tr("貼上", "Paste"), key: "Ctrl-V", enabled: () => true, run: paste },
    { label: tr("刪除選取", "Delete selection"), key: "Del", enabled: has, run: () => void deleteSelection() },
    null,
    { label: tr("全選", "Select all"), key: "Ctrl-A", enabled: () => true, run: selectAll },
    { label: tr("拷貝整行", "Copy line"), key: "", enabled: () => !has(), run: copy },
  ];
}

function openCtxMenu(x: number, y: number) {
  const items = ctxItems();
  const first = items.findIndex((i) => i && i.enabled());
  ctxMenu = { x, y, sel: Math.max(0, first), rect: null };
}

function runCtx(i: number) {
  const it = ctxItems()[i];
  if (!it || !it.enabled()) return;
  ctxMenu = null;
  it.run();
}

function ctxKey(key: Key) {
  const items = ctxItems();
  const step = (dlt: number) => {
    let i = ctxMenu!.sel;
    for (let n = 0; n < items.length; n++) {
      i = (i + dlt + items.length) % items.length;
      if (items[i]?.enabled()) break;
    }
    ctxMenu!.sel = i;
  };
  if (key.name === "up") step(-1);
  else if (key.name === "down" || key.name === "tab") step(1);
  else if (key.name === "enter") runCtx(ctxMenu!.sel);
  else ctxMenu = null; // 其他按鍵：關閉選單
}

function ctxMouse(m: Mouse) {
  const r = ctxMenu!.rect;
  if (m.release || m.b & 32) return;
  if (r && (m.b & 3) === 0 && m.x > r.x && m.x < r.x + r.w - 1 && m.y > r.y && m.y < r.y + r.h - 1) return runCtx(m.y - r.y - 1);
  ctxMenu = null; // 點選單外面：關閉
}

function renderCtxMenu(L: Layout, t: Theme): string {
  const cm = ctxMenu!;
  const items = ctxItems();
  const labelW = Math.max(...items.map((i) => (i ? Bun.stringWidth(i.label) : 0)));
  const keyW = Math.max(...items.map((i) => (i ? Bun.stringWidth(i.key) : 0)));
  const w = labelW + keyW + 7;
  const h = items.length + 2;
  const x = Math.max(0, Math.min(cm.x, L.cols - w));
  const y = cm.y + h <= L.rows - 1 ? cm.y : Math.max(0, cm.y - h + 1);
  cm.rect = { x, y, w, h };
  const bg = t.sideBg;
  let out = "";
  const at = (row: number) => `\x1b[${y + row + 1};${x + 1}H`;
  out += at(0) + RESET + BG(bg) + FG(t.accent) + "╭" + "─".repeat(w - 2) + "╮";
  items.forEach((it, i) => {
    out += at(i + 1) + RESET + BG(bg) + FG(t.accent) + "│";
    if (!it) out += FG(t.border) + "─".repeat(w - 2);
    else {
      const cur = i === cm.sel;
      const on = it.enabled();
      const rowBg = cur && on ? t.selection : bg;
      const label = it.label + " ".repeat(labelW - Bun.stringWidth(it.label));
      const keyTxt = " ".repeat(keyW - Bun.stringWidth(it.key)) + it.key;
      out += BG(rowBg) + FG(on ? t.sideFg : t.hint) + (cur && on ? "\x1b[1m" : "") + " " + label + "\x1b[22m" + "   " + FG(t.hint) + keyTxt + " ";
    }
    out += BG(bg) + FG(t.accent) + "│";
  });
  out += at(h - 1) + RESET + BG(bg) + FG(t.accent) + "╰" + "─".repeat(w - 2) + "╯";
  return out + RESET;
}

// ────────────────────────────── 滑鼠 ──────────────────────────────

let lastClick = { t: 0, x: -1, y: -1, n: 0 };

/** 連續點擊次數（1 = 單擊、2 = 雙擊、3 = 三擊） */
function clickCount(x: number, y: number) {
  const now = Date.now();
  const same = now - lastClick.t < 450 && Math.abs(x - lastClick.x) <= 1 && y === lastClick.y;
  lastClick = { t: now, x, y, n: same ? (lastClick.n % 3) + 1 : 1 };
  return lastClick.n;
}

/** 雙擊：選取游標所在的字（英數字、中文詞或一串符號） */
function selectWordAt() {
  const line = d.lines[d.cy]!;
  if (!line) return;
  let a = Math.min(d.cx, line.length);
  if (a === line.length && a > 0) a = prevIdx(line, a);
  const ch = line.slice(a, nextIdx(line, a));
  const kind = (c: string) => (isWordChar(c) ? 1 : /\s/.test(c) ? 2 : 3);
  const k = kind(ch);
  let st = a;
  let en = nextIdx(line, a);
  while (st > 0 && kind(line.slice(prevIdx(line, st), st)) === k) st = prevIdx(line, st);
  while (en < line.length && kind(line.slice(en, nextIdx(line, en))) === k) en = nextIdx(line, en);
  d.anchor = { y: d.cy, x: st };
  d.cx = en;
  updateWant();
}

/** 三擊：選取整行（含換行） */
function selectLine() {
  d.anchor = { y: d.cy, x: 0 };
  if (d.cy < d.lines.length - 1) {
    d.cy++;
    d.cx = 0;
  } else d.cx = d.lines[d.cy]!.length;
  updateWant();
}

function placeCursorAt(x: number, y: number, L: Layout) {
  const m = editorRowMap[Math.max(0, Math.min(L.nRows - 1, y - 1))];
  if (!m) {
    d.cy = d.lines.length - 1;
    d.cx = d.lines[d.cy]!.length;
  } else {
    d.cy = m.r;
    setVisual(m.seg, Math.max(0, x - L.ex - L.gutter + (wrap ? 0 : d.coloff)));
  }
  updateWant();
}

function handleMouse(m: Mouse) {
  if (ctxMenu) return ctxMouse(m);
  const L = layout();
  const { x, y } = m;
  const wheel = m.b & 64 ? (m.b & 1 ? 1 : -1) : 0;
  const motion = (m.b & 32) !== 0;
  const button = m.b & 3;
  const inSidebar = L.sw > 0 && x < L.sw && y < L.mainH;
  const inRight = x >= L.ex && y < L.mainH;
  const termHeaderY = 1 + L.nRows;

  if (motion) {
    if (dragging && button === 0) {
      if (y < 1) scrollView(-1);
      else if (y > L.nRows) scrollView(1);
      placeCursorAt(x, Math.max(1, Math.min(L.nRows, y)), L);
    }
    return;
  }
  if (m.release) {
    dragging = false;
    if (!selRange()) d.anchor = null;
    return;
  }
  if (wheel) {
    if (inSidebar) {
      tree.top += wheel * 3;
      tree.clampTop(L.mainH - 1);
    } else if (inRight && L.th && y > termHeaderY) term.scrollBy(-wheel * 3);
    else if (inRight && y >= 1 && y <= L.nRows) scrollView(wheel * 3);
    return;
  }
  // 右鍵：在選取範圍裡點就保留選取，否則先把游標移過去，再開選單
  if (button === 2 && !prompt && inRight && y >= 1 && y <= L.nRows) {
    focus = "editor";
    const r = selRange();
    const keep = { cy: d.cy, cx: d.cx, anchor: d.anchor };
    placeCursorAt(x, y, L);
    if (r && inRange(r, d.cy, d.cx)) ({ cy: d.cy, cx: d.cx, anchor: d.anchor } = keep);
    else d.anchor = null;
    openCtxMenu(x, y);
    return;
  }
  if (button !== 0 || prompt) return;

  if (inSidebar) {
    focus = "tree";
    if (y === 0) return;
    const idx = tree.top + y - 1;
    const node = tree.items[idx];
    if (!node) return;
    tree.sel = idx;
    if (node.dir) tree.toggle(node);
    else {
      openFile(node.path);
      focus = "editor";
    }
    return;
  }
  if (!inRight) return;
  if (y === 0) {
    const hit = tabHits.find((h) => x >= h.x0 && x < h.x1);
    if (hit) switchTo(hit.i);
    focus = "editor";
    return;
  }
  if (y <= L.nRows) {
    focus = "editor";
    d.viewLocked = false;
    d.lastEditKind = "";
    const n = clickCount(x, y);
    if (m.b & 4) {
      // Shift + 點擊：從原本的游標（或選取起點）延伸到這裡
      if (!d.anchor) d.anchor = { y: d.cy, x: d.cx };
      placeCursorAt(x, y, L);
      dragging = true;
      return;
    }
    placeCursorAt(x, y, L);
    if (n === 2) return selectWordAt();
    if (n === 3) return selectLine();
    d.anchor = { y: d.cy, x: d.cx };
    dragging = true;
    return;
  }
  if (L.th) focusTerminal();
}

// ────────────────────────────── 按鍵分派 ──────────────────────────────

const MOVES = new Set(["up", "down", "left", "right", "home", "end", "pageup", "pagedown", "wordleft", "wordright"]);

function handleKey(key: Key) {
  if (key.name === "mouse") return handleMouse(key.mouse!);
  if (ctxMenu) return ctxKey(key);
  if (prompt) return handlePromptKey(key);

  // 全域快捷鍵：面板與主題
  switch (key.name) {
    case "ctrl-b":
      sidebarVisible = !sidebarVisible;
      if (!sidebarVisible && focus === "tree") focus = "editor";
      return;
    case "ctrl-e":
      if (focus === "tree") focus = "editor";
      else focusTree();
      return;
    case "ctrl-t":
      return toggleTerminal();
    case "ctrl-\\":
      return focusTerminal();
    case "ctrl-k":
      return pickTheme();
    case "ctrl-g":
      return openProjectPrompt();
  }

  if (focus === "tree" && handleTreeKey(key)) return;
  editorKey(key);
}

function editorKey(key: Key) {
  const pending = confirmPending;
  confirmPending = null;
  d.viewLocked = false;

  if (MOVES.has(key.name)) {
    d.lastEditKind = ""; // 移動游標後的輸入開新的復原群組
    if (key.shift) {
      if (!d.anchor) d.anchor = { y: d.cy, x: d.cx };
      return move(key.name);
    }
    const r = selRange();
    d.anchor = null;
    if (r && (key.name === "left" || key.name === "right")) {
      // 有選取時按 ←/→：游標跳到選取的開頭 / 結尾
      [d.cy, d.cx] = key.name === "left" ? [r.sy, r.sx] : [r.ey, r.ex];
      return updateWant();
    }
    return move(key.name);
  }

  switch (key.name) {
    case "text":
      return insertText(key.text!, "insert");
    case "paste":
      return insertText(key.text!, "paste");
    case "enter":
      return newline();
    case "tab":
      return tab();
    case "backtab":
      return indentLines(true);
    case "backspace":
      return backspace();
    case "delete":
      return del();
    case "esc":
      d.anchor = null;
      return;
    case "ctrl-a":
      return selectAll();
    case "ctrl-c":
      return copy();
    case "ctrl-x":
      return cut();
    case "ctrl-v":
      return paste();
    case "ctrl-s":
      return save();
    case "ctrl-o":
      openPrompt({
        label: tr("開啟檔案：", "Open file: "),
        hint: tr("（Enter 確定 / Esc 取消；檔案不存在會建立新檔）", "  (Enter open / Esc cancel; a missing file is created)"),
        onDone: (v) => {
          if (v) {
            openFile(v);
            focus = "editor";
          }
        },
      });
      return;
    case "ctrl-w":
      confirmPending = pending;
      return closeDoc();
    case "ctrl-n":
    case "nextdoc":
      if (docs.length === 1) return setMessage(tr("只開了一個檔案（Ctrl-O 或從專案樹開啟其他檔案）", "Only one file is open (open more with Ctrl-O or the project tree)"));
      return switchTo(cur + 1);
    case "ctrl-p":
    case "prevdoc":
      if (docs.length === 1) return setMessage(tr("只開了一個檔案（Ctrl-O 或從專案樹開啟其他檔案）", "Only one file is open (open more with Ctrl-O or the project tree)"));
      return switchTo(cur - 1);
    case "ctrl-f":
      return find();
    case "ctrl-r":
      return replace();
    case "ctrl-z":
      return undo();
    case "ctrl-y":
      return redo();
    case "ctrl-l":
      wrap = !wrap;
      for (const doc of docs) (doc.suboff = 0), (doc.coloff = 0);
      updateWant();
      return setMessage(wrap ? tr("自動換行：開", "Word wrap: on") : tr("自動換行：關", "Word wrap: off"));
    case "ctrl-q":
      return confirmQuit();
  }
}

/**
 * 有未儲存的檔案時詢問：(s) 全部儲存後繼續、(d) 不儲存直接繼續、(n) 取消。
 * verb 是動作名稱（例如「離開」「切換專案」）。
 */
function confirmUnsaved(unsaved: Doc[], verb: string, note: string, action: () => void) {
  const names = unsaved.map((x) => x.title).join("、");
  openPrompt({
    label: tr(`⚠ ${unsaved.length} 個檔案尚未儲存：${names}${note}`, `⚠ ${plural(unsaved.length, "file")} not saved: ${names}${note}`),
    hint: tr(`  (s) 全部儲存並${verb}  (d) 不儲存直接${verb}  (n / Esc) 取消`, `  (s) save all and ${verb}  (d) ${verb} without saving  (n / Esc) cancel`),
    raw: true,
    onKey: (_p, key) => {
      const k = key.name === "text" ? key.text![0]! : key.name;
      if (k === "d" || k === "D") {
        prompt = null;
        return action();
      }
      if (k === "n" || k === "N" || k === "esc" || k === "ctrl-c") {
        prompt = null;
        return;
      }
      if (k !== "s" && k !== "S") return;
      prompt = null;
      const untitled = unsaved.find((x) => !x.filename);
      if (untitled) {
        switchTo(docs.indexOf(untitled));
        focus = "editor";
        return setMessage(tr(`有未命名的檔案，請先按 Ctrl-S 另存新檔，再重新${verb}`, `There are untitled files; save them with Ctrl-S first, then ${verb} again`));
      }
      const prev = d;
      for (const doc of unsaved) {
        d = doc;
        save();
      }
      d = prev;
      const failed = unsaved.filter((x) => x.dirty);
      if (failed.length) {
        switchTo(docs.indexOf(failed[0]!));
        return setMessage(tr(`${failed.map((x) => x.title).join("、")} 儲存失敗，沒有${verb}`, `Couldn't save ${failed.map((x) => x.title).join(", ")}; did not ${verb}`));
      }
      action();
    },
    onDone: () => {},
  });
}

/** 離開前一定先詢問；有未儲存的檔案時可以選擇全部儲存再離開 */
function confirmQuit() {
  const unsaved = docs.filter((x) => x.dirty);
  const shellNote = term.started && !term.exited ? tr("（終端機也會一併關閉）", " (the terminal will close too)") : "";
  if (unsaved.length) return confirmUnsaved(unsaved, tr("離開", "quit"), shellNote, quit);
  openPrompt({
    label: tr(`確定要離開 RunCode 嗎？${shellNote}`, `Quit RunCode?${shellNote}`),
    hint: tr("  (y) 離開  (n / Esc) 取消", "  (y) Quit  (n / Esc) Cancel"),
    raw: true,
    onKey: (_p, key) => {
      const k = key.name === "text" ? key.text![0]!.toLowerCase() : key.name;
      if (k === "y" || k === "enter" || k === "ctrl-q") quit();
      else if (k === "n" || k === "esc" || k === "ctrl-c") prompt = null;
    },
    onDone: () => {},
  });
}

// ────────────────────────────── 切換專案資料夾 ──────────────────────────────

const expandHome = (v: string) => (v === "~" ? homedir() : v.startsWith("~/") ? join(homedir(), v.slice(2)) : v);
const tildify = (p: string) => (p === homedir() || p.startsWith(homedir() + sep) ? "~" + p.slice(homedir().length) : p);

function isDirectory(p: string) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 提示列按 Tab：補完資料夾名稱，多個候選時列出來 */
function completeDir(p: Prompt, defaultHint: string) {
  const raw = p.value;
  if (raw === "~") {
    p.value = "~/";
    return;
  }
  const abs = resolve(rootPath, expandHome(raw) || ".");
  const endsSlash = raw === "" || raw.endsWith("/");
  const dir = endsSlash ? abs : dirname(abs);
  const prefix = endsSlash ? "" : basename(abs);
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.name.startsWith(prefix) && (prefix.startsWith(".") || !e.name.startsWith(".")))
      .filter((e) => e.isDirectory() || (e.isSymbolicLink() && isDirectory(join(dir, e.name))))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b));
  } catch {
    p.hint = tr("（找不到這個路徑）", "  (path not found)");
    return;
  }
  if (!names.length) {
    p.hint = tr("（沒有符合的資料夾）", "  (no matching folder)");
    return;
  }
  const common = names.reduce((a, b) => {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return a.slice(0, i);
  });
  const head = endsSlash ? raw : raw.slice(0, raw.length - prefix.length);
  p.value = head + common + (names.length === 1 ? "/" : "");
  p.hint = names.length > 1 ? "  " + names.slice(0, 30).join("  ") : defaultHint;
}

function openProjectPrompt() {
  const recent = (loadConfig().recent ?? []).filter((x) => x !== rootPath && isDirectory(x));
  const HINT = recent.length
    ? tr("（Tab 補完，↑↓ 最近的專案，Enter 開啟，Esc 取消）", "  (Tab completes, ↑↓ recent projects, Enter open, Esc cancel)")
    : tr("（Tab 補完路徑，Enter 開啟，Esc 取消）", "  (Tab completes, Enter open, Esc cancel)");
  let ri = -1;
  openPrompt({
    label: tr("開啟專案資料夾：", "Open project folder: "),
    hint: HINT,
    onKey: (p, key) => {
      if ((key.name === "up" || key.name === "down") && recent.length) {
        ri = key.name === "up" ? Math.min(recent.length - 1, ri + 1) : Math.max(0, ri - 1);
        p.value = tildify(recent[ri]!);
        p.hint = tr(`  最近 ${ri + 1}/${recent.length}  ${HINT}`, `  recent ${ri + 1}/${recent.length}  ${HINT}`);
      } else if (key.name === "tab") completeDir(p, HINT);
      else if (key.name === "text" || key.name === "backspace") p.hint = HINT;
    },
    onDone: (v) => {
      if (!v) return;
      const dir = resolve(rootPath, expandHome(v));
      if (!isDirectory(dir)) return setMessage(tr(`不是資料夾：${v}`, `Not a folder: ${v}`));
      switchProject(dir);
    },
  });
}

function switchProject(dir: string) {
  if (dir === rootPath) return setMessage(tr(`已經是目前的專案：${tildify(dir)}`, `Already the current project: ${tildify(dir)}`));
  const doSwitch = () => {
    rootPath = dir;
    process.chdir(dir);
    const showTerm = termVisible && term.started;
    term.kill();
    term = new TerminalPanel(dir, requestRender);
    tree = new FileTree(dir);
    docs = [new Doc(null)];
    switchTo(0);
    if (showTerm) startTerminalIfNeeded();
    else if (focus === "term") focus = "editor";
    sidebarVisible = true;
    if (focus !== "term") focus = "tree";
    addRecentProject(dir);
    setMessage(tr(`已切換專案：${tildify(dir)}`, `Switched project: ${tildify(dir)}`));
  };
  const unsaved = docs.filter((x) => x.dirty);
  const note = term.started && !term.exited ? tr("（終端機會在新資料夾重新啟動）", " (the terminal restarts in the new folder)") : "";
  if (unsaved.length) return confirmUnsaved(unsaved, tr("切換專案", "switch project"), note, doSwitch);
  doSwitch();
}

// ────────────────────────────── 畫面繪製 ──────────────────────────────

const RESET = "\x1b[0m";

function renderSidebar(L: Layout, t: Theme): string[] {
  const rows: string[] = [];
  const title = tr(` 專案：${tree.root.name}`, ` Project: ${tree.root.name}`);
  rows.push(RESET + BG(t.sideBg) + FG(focus === "tree" ? t.accent : t.sideTitle) + "\x1b[1m" + padTo(title, L.sw) + "\x1b[22m");
  const h = L.mainH - 1;
  tree.clampTop(h);
  for (let i = 0; i < h; i++) {
    const idx = tree.top + i;
    const node = tree.items[idx];
    if (!node) {
      rows.push(RESET + BG(t.sideBg) + " ".repeat(L.sw));
      continue;
    }
    const selected = idx === tree.sel;
    const active = node.path === d.filename;
    const bg = selected ? (focus === "tree" ? t.sideSel : t.sideSelDim) : t.sideBg;
    const icon = node.dir ? (node.expanded ? "▾ " : "▸ ") : "· ";
    const fg = node.dir ? t.folder : active ? t.accent : t.sideFg;
    const text = " " + "  ".repeat(node.depth) + icon + node.name;
    rows.push(RESET + BG(bg) + FG(fg) + (active ? "\x1b[1m" : "") + padTo(text, L.sw) + "\x1b[22m");
  }
  return rows;
}

function renderTabs(L: Layout, t: Theme): string {
  const titles = docs.map((doc) => fitWidth(doc.title, Math.max(4, L.ew - 8)));
  const widths = titles.map((title) => Bun.stringWidth(title) + 4 + 1); // " 名稱 ● " + 分隔線
  let first = 0;
  const sum = (a: number, b: number) => widths.slice(a, b + 1).reduce((x, y) => x + y, 0);
  while (first < cur && sum(first, cur) > L.ew) first++;

  let out = RESET;
  let used = 0;
  tabHits = [];
  for (let i = first; i < docs.length; i++) {
    const w = widths[i]!;
    if (used + w > L.ew) break;
    const doc = docs[i]!;
    const active = i === cur;
    const bg = active ? t.tabActiveBg : t.tabBg;
    out +=
      BG(bg) + FG(active ? t.tabActiveFg : t.tabFg) + (active ? "\x1b[1m" : "") + " " + titles[i] + "\x1b[22m" +
      (doc.dirty ? FG(t.modified) + " ● " : "   ") + BG(t.tabBg) + FG(t.border) + "│";
    tabHits.push({ x0: L.ex + used, x1: L.ex + used + w - 1, i });
    used += w;
  }
  return out + BG(t.tabBg) + " ".repeat(Math.max(0, L.ew - used));
}

function renderSegment(
  line: string, hl: Uint8Array, row: number, start: number, end: number,
  width: number, coloff: number, sel: Range | null, eolSelected: boolean, baseBg: string, t: Theme,
) {
  let s = "";
  let col = 0;
  let vis = 0; // 實際輸出的欄數
  let cur = "";
  const m = match && match.row === row ? match : null;
  for (let i = start; i < end; ) {
    const n = nextIdx(line, i);
    const ch = line.slice(i, n);
    const w = charWidth(ch, col);
    if (col + w > coloff + width) break;
    if (col >= coloff) {
      let style: string;
      if (m && i >= m.col && i < m.col + m.len) style = "\x1b[23m" + FG(t.matchFg) + BG(t.matchBg);
      else {
        const cls = hl[i]!;
        style =
          (cls === HL.Comment ? "\x1b[3m" : "\x1b[23m") + FG(hlColor(cls, t)) +
          BG(sel && inRange(sel, row, i) ? t.selection : baseBg);
      }
      if (style !== cur) {
        s += style;
        cur = style;
      }
      const cp = ch.codePointAt(0)!;
      if (ch === "\t") s += " ".repeat(w);
      else if (cp < 32 || cp === 127) s += "\x1b[7m^" + (cp === 127 ? "?" : String.fromCharCode(cp + 64)) + "\x1b[27m";
      else s += ch;
      vis += w;
    } else if (col + w > coloff) {
      s += BG(baseBg) + " ".repeat(col + w - coloff); // 左邊被切掉一半的全形字或 Tab
      cur = "";
      vis += col + w - coloff;
    }
    col += w;
    i = n;
  }
  if (eolSelected && vis < width) {
    s += BG(t.selection) + " "; // 選取範圍包含換行
    vis++;
  }
  return s + "\x1b[23m" + BG(baseBg) + " ".repeat(Math.max(0, width - vis));
}

function renderEditor(L: Layout, cv: { seg: number; col: number }, sel: Range | null, t: Theme) {
  const rows: string[] = [];
  const n = d.lines.length;
  let cursor: { row: number; col: number } | null = null;
  editorRowMap = [];

  // 多行狀態（註解、樣板字串、HTML 標籤、<script> 區塊等）：從頭掃到可見區域
  let state = 0;
  if (d.syntax) {
    for (let r = 0; r < d.rowoff; r++) state = highlightLine(d.lines[r]!, d.syntax, state).state;
  }

  const isWelcome = n === 1 && d.lines[0] === "" && !d.filename;
  const welcome = [
    "RunCode",
    "",
    tr("用 Bun 寫的程式編輯器", "A code editor written with Bun"),
    "",
    tr("Ctrl-E 專案樹      Ctrl-T 終端機", "Ctrl-E project tree   Ctrl-T terminal"),
    tr("Ctrl-O 開啟檔案    Ctrl-K 佈景主題", "Ctrl-O open file      Ctrl-K theme   "),
    tr("Ctrl-G 切換專案    Ctrl-B 側邊欄", "Ctrl-G project        Ctrl-B sidebar "),
    tr("Ctrl-S 存檔        Ctrl-Q 離開", "Ctrl-S save           Ctrl-Q quit    "),
  ];
  const welcomeTop = Math.max(1, Math.floor((L.nRows - welcome.length) / 3));

  let r = d.rowoff;
  let s = d.suboff;
  let st = r < n ? segs(r, L.textCols) : [0];
  let res = r < n ? highlightLine(d.lines[r]!, d.syntax, state) : null;

  for (let y = 0; y < L.nRows; y++) {
    if (r >= n) {
      editorRowMap.push(null);
      let text = "";
      const wi = y - welcomeTop;
      if (isWelcome && wi >= 0 && wi < welcome.length) {
        const w = welcome[wi]!;
        const pad = Math.max(0, Math.floor((L.ew - Bun.stringWidth(w)) / 2));
        text = (wi === 0 ? FG(t.accent) + "\x1b[1m" : FG(t.hint)) + " ".repeat(pad) + w + "\x1b[22m";
        text += " ".repeat(Math.max(0, L.ew - pad - Bun.stringWidth(w)));
      } else text = " ".repeat(L.ew);
      rows.push(RESET + BG(t.editorBg) + text);
      continue;
    }
    const line = d.lines[r]!;
    const isCurLine = r === d.cy && focus === "editor" && !sel;
    const lineBg = isCurLine ? t.curLine : t.editorBg;
    let out = RESET;
    if (L.gutter) {
      const label = s === 0 ? String(r + 1).padStart(L.gutter - 1) : " ".repeat(L.gutter - 1);
      out += BG(lineBg) + FG(r === d.cy ? t.gutterActive : t.gutter) + label + " ";
    }
    const start = st[s]!;
    const end = s + 1 < st.length ? st[s + 1]! : line.length;
    const eolSel = !!sel && s === st.length - 1 && r >= sel.sy && r < sel.ey;
    out += renderSegment(line, res!.hl, r, start, end, L.textCols, wrap ? 0 : d.coloff, sel, eolSel, lineBg, t);
    rows.push(out);
    editorRowMap.push({ r, seg: s });

    if (r === d.cy && s === cv.seg) cursor = { row: y, col: L.gutter + cv.col - (wrap ? 0 : d.coloff) };
    if (++s >= st.length) {
      state = res!.state;
      r++;
      s = 0;
      if (r < n) {
        st = segs(r, L.textCols);
        res = highlightLine(d.lines[r]!, d.syntax, state);
      }
    }
  }
  return { rows, cursor };
}

function renderTermHeader(L: Layout, t: Theme): string {
  const focused = focus === "term";
  const title = tr(` 終端機 `, ` Terminal `);
  const info = term.started ? ` ${term.vt!.title || term.shellName}${term.scroll ? tr(`（往上捲動 ${term.scroll} 行）`, ` (scrolled up ${term.scroll} lines)`) : ""}` : "";
  const hint = focused ? tr("Ctrl-\\ 回到編輯器  Ctrl-T 隱藏 ", "Ctrl-\\ back to editor  Ctrl-T hide ") : tr("Ctrl-\\ 切換到終端機 ", "Ctrl-\\ go to terminal ");
  const left = fitWidth(info, Math.max(0, L.ew - Bun.stringWidth(title) - Bun.stringWidth(hint) - 1));
  const gap = Math.max(0, L.ew - Bun.stringWidth(title) - Bun.stringWidth(left) - Bun.stringWidth(hint));
  return (
    RESET + BG(focused ? t.accent : t.tabBg) + FG(focused ? t.accentFg : t.tabFg) + "\x1b[1m" + title + "\x1b[22m" +
    BG(t.tabBg) + FG(t.tabFg) + left + " ".repeat(gap) + FG(t.hint) + fitWidth(hint, L.ew - Bun.stringWidth(title))
  );
}

function render() {
  const t = theme();
  const L = layout();
  if (termVisible && term.started) term.resize(L.ew, L.th);
  const cv = scroll(L);
  const sel = selRange();

  const side = L.sw ? renderSidebar(L, t) : [];
  const ed = renderEditor(L, cv, sel, t);
  const tabs = renderTabs(L, t);

  let out = "\x1b[?25l";
  for (let y = 0; y < L.mainH; y++) {
    out += `\x1b[${y + 1};1H`;
    if (L.sw) out += side[y] + RESET + BG(t.sideBg) + FG(t.border) + "│";
    if (y === 0) out += tabs;
    else if (y <= L.nRows) out += ed.rows[y - 1];
    else if (y === L.nRows + 1) out += renderTermHeader(L, t);
    else out += renderCells(term.rowAt(y - L.nRows - 2), L.ew, t);
  }

  // 狀態列
  const focusName = { tree: tr("專案樹", "Tree"), editor: tr("編輯器", "Editor"), term: tr("終端機", "Terminal") }[focus];
  const badge = ` ${focusName} `;
  const selInfo = sel ? tr(`  已選取 ${[...getText(sel)].length} 字`, `  ${[...getText(sel)].length} selected`) : "";
  const left = ` ${d.filename ? disp(d.filename) : tr("[未命名]", "[untitled]")}${d.dirty ? " ●" : ""}  ${tr(`${d.lines.length} 行`, plural(d.lines.length, "line"))}${selInfo}`;
  const right = `${d.syntax?.name ?? tr("純文字", "Plain text")} │ ${d.eol === "\r\n" ? "CRLF" : "LF"} │ ${wrap ? tr("換行", "Wrap") : tr("不換行", "No wrap")} │ ${d.cy + 1}:${colOf(d.lines[d.cy]!, d.cx) + 1} │ ${t.name} `;
  const avail = L.cols - Bun.stringWidth(badge);
  const rightFit = fitWidth(right, avail);
  const leftFit = fitWidth(left, Math.max(0, avail - Bun.stringWidth(rightFit) - 1));
  const gap = Math.max(0, avail - Bun.stringWidth(leftFit) - Bun.stringWidth(rightFit));
  out +=
    `\x1b[${L.rows - 1};1H` + RESET + BG(t.accent) + FG(t.accentFg) + "\x1b[1m" + badge + "\x1b[22m" +
    BG(t.statusBg) + FG(t.statusFg) + leftFit + " ".repeat(gap) + rightFit;

  // 訊息列 / 提示列
  out += `\x1b[${L.rows};1H` + RESET + BG(t.msgBg);
  let cursorPos: { row: number; col: number } | null = null;
  let cursorShape = "\x1b[6 q"; // 編輯器：直線游標
  if (prompt) {
    const head = prompt.label + (prompt.raw ? "" : prompt.value);
    const headFit = fitWidth(head, L.cols);
    const hintFit = fitWidth(prompt.hint, L.cols - Bun.stringWidth(headFit));
    out += FG(t.msgFg) + "\x1b[1m" + headFit + "\x1b[22m" + FG(t.hint) + hintFit;
    out += " ".repeat(Math.max(0, L.cols - Bun.stringWidth(headFit) - Bun.stringWidth(hintFit)));
    if (!prompt.raw) cursorPos = { row: L.rows, col: Math.min(L.cols, Bun.stringWidth(headFit) + 1) };
  } else {
    const showMsg = message && Date.now() - messageTime < MESSAGE_MS;
    const help = focus === "tree" ? HELP_TREE : focus === "term" ? HELP_TERM : sel ? HELP_SELECTION : HELP_EDITOR;
    out += (showMsg ? FG(t.msgFg) + padTo(message, L.cols) : FG(t.hint) + padTo(help, L.cols));
    if (focus === "editor" && ed.cursor) cursorPos = { row: ed.cursor.row + 2, col: L.ex + ed.cursor.col + 1 };
    if (focus === "term" && term.started && !term.exited && term.scroll === 0 && term.vt!.cursorVisible) {
      cursorPos = { row: L.nRows + 3 + term.vt!.cy, col: L.ex + term.vt!.cx + 1 };
      cursorShape = "\x1b[2 q"; // 終端機：方塊游標
    }
  }
  out += RESET;
  if (ctxMenu) {
    out += renderCtxMenu(L, t);
    cursorPos = null; // 選單開著時不顯示游標
  }
  if (cursorPos) out += `\x1b[${cursorPos.row};${cursorPos.col}H${cursorShape}\x1b[?25h`;
  process.stdout.write(out);
}

let renderQueued = false;
function requestRender() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    render();
  }, 10);
}

// ────────────────────────────── 啟動與結束 ──────────────────────────────

function restoreTerminal() {
  process.stdout.write("\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[0 q\x1b[0m\x1b[?1049l\x1b[?25h");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
}

function quit(): never {
  term?.kill();
  restoreTerminal();
  process.exit(0);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(tr("RunCode 需要在終端機中執行", "RunCode must be run in a terminal"));
  process.exit(1);
}

// 參數：可以是一個資料夾（當成專案根目錄）和 / 或多個檔案
try {
  const args = process.argv.slice(2).map((a) => resolve(a));
  const dir = args.find((a) => existsSync(a) && statSync(a).isDirectory());
  rootPath = dir ?? process.cwd();
  process.chdir(rootPath);
  const files = args.filter((a) => a !== dir);
  docs = files.length ? files.map(loadDoc) : [new Doc(null)];
} catch (e) {
  console.error(`RunCode：${(e as Error).message}`);
  process.exit(1);
}
tree = new FileTree(rootPath);
term = new TerminalPanel(rootPath, requestRender);
switchTo(0);
addRecentProject(rootPath);
if (!d.filename) focus = "tree";

process.on("uncaughtException", (e) => {
  term?.kill();
  restoreTerminal();
  console.error(e);
  process.exit(1);
});

// 替代畫面 + bracketed paste + 滑鼠（SGR 模式）
process.stdout.write("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1002h\x1b[?1006h");
process.stdin.setRawMode(true);
process.stdin.resume();

const decoder = new TextDecoder();
process.stdin.on("data", (buf: Buffer) => {
  processInput(decoder.decode(buf, { stream: true }));
  render();
});
process.stdout.on("resize", render);

if (!message) setMessage(tr(`RunCode — 專案：${rootPath}　（Ctrl-K 換佈景主題）`, `RunCode — project: ${rootPath}   (Ctrl-K changes the theme)`));
render();
