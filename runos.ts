#!/usr/bin/env bun
/**
 * RunOS — 用 Bun 打造的終端機桌面環境
 *
 * 用法：RunOS            （在目前資料夾啟動，RunCode / RunFM 會以這裡當工作資料夾）
 *       RunOS --no-splash（不顯示開機畫面；也可以設定環境變數 RUNOS_NO_SPLASH=1）
 *
 * 開機     顯示 RunOS 標誌與載入進度（讀取設定、確認各應用程式），按任意鍵略過
 * 設定     開始選單「⚙ RunOS 設定」或桌面的「Settings」圖示：語言（繁體中文 / English）、佈景主題、開機畫面、
 *          時鐘格式、雙擊速度、桌布……，改了馬上生效並存到 ~/.config/runos/settings.json
 *
 * 桌面     雙擊圖示開啟應用程式（或用方向鍵選取後按 Enter）
 * 應用程式 打包時合併在 RunOS 裡；啟動時也會讀取放在旁邊的 RunXXX 執行檔與 RunXXX.sh（規則見 RunCode/apps.ts），有幾個就顯示幾個
 * 視窗     拖曳標題列移動、拖曳右下角 ◢ 調整大小、雙擊標題列最大化
 *          標題列右側：─ 最小化  □ 最大化 / 還原  ✕ 關閉（會請應用程式自己結束，例如 RunCode 會先確認存檔）
 * 工作列   點「◆ RunOS」開始選單；點視窗按鈕切換 / 最小化
 * 鍵盤     Ctrl-] 開始選單（任何時候都可以用）
 *          在桌面上（沒有視窗有焦點時）：↑↓ 選圖示、Enter 開啟、Tab 切換視窗、Ctrl-Q 結束 RunOS
 */

import type { Subprocess } from "bun";
import { existsSync, mkdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { appsDir, findApps } from "./RunCode/apps";
import { F_BOLD, F_DIM, F_ITALIC, F_STRIKE, F_UNDER, VTerm, cellColors } from "./RunCode/terminal";
import { allInOneCommand, bundledApps, bundledShell, bundledShellNames } from "./RunCode/allinone";
import { THEMES, type Theme } from "./RunCode/themes";

const VERSION = "0.1.0";
const MIN_W = 24;
const MIN_H = 8;
const DOUBLE_CLICK_MS = 450;

// ────────────────────────────── 設定（和 RunCode 共用佈景主題） ──────────────────────────────

const CONFIG_PATH = join(homedir(), ".config", "runcode", "config.json");

function readConfig(): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

// ────────────────────────────── RunOS 設定（~/.config/runos/settings.json） ──────────────────────────────

type Lang = "zh" | "en";
interface Settings {
  lang: Lang;
  splash: boolean; // 開機畫面
  clock24: boolean;
  showSeconds: boolean;
  showDate: boolean;
  dblClick: number; // 雙擊間隔（毫秒）
  wallpaper: boolean; // 顯示 RunAscii 桌布
}

const SETTINGS_PATH = join(homedir(), ".config", "runos", "settings.json");
const DEFAULT_SETTINGS: Settings = { lang: "zh", splash: true, clock24: true, showSeconds: false, showDate: true, dblClick: DOUBLE_CLICK_MS, wallpaper: true };
const DBL_CHOICES = [300, 450, 650];

function loadSettings(): Settings {
  const st = { ...DEFAULT_SETTINGS };
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_PATH, "utf8")) as Partial<Settings>;
    if (raw.lang === "en" || raw.lang === "zh") st.lang = raw.lang;
    for (const k of ["splash", "clock24", "showSeconds", "showDate", "wallpaper"] as const) if (typeof raw[k] === "boolean") st[k] = raw[k];
    if (typeof raw.dblClick === "number" && DBL_CHOICES.includes(raw.dblClick)) st.dblClick = raw.dblClick;
  } catch {}
  // 環境變數 RUNOS_LANG 優先（例如 RUNOS_LANG=en RunOS），和其他應用程式一致
  const envLang = process.env.RUNOS_LANG?.toLowerCase();
  if (envLang === "en" || envLang === "zh") st.lang = envLang;
  return st;
}

let settings = loadSettings();

function saveSettings() {
  try {
    mkdirSync(dirname(SETTINGS_PATH), { recursive: true });
    const tmp = SETTINGS_PATH + ".tmp";
    writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n");
    renameSync(tmp, SETTINGS_PATH);
  } catch {}
}

/** 依目前語言選字串：L("中文", "English") */
const L = (zh: string, en: string) => (settings.lang === "en" ? en : zh);

let themeIdx = Math.max(0, THEMES.findIndex((t) => t.name === readConfig().theme));
const theme = (): Theme => THEMES[themeIdx]!;

function cycleTheme(d = 1) {
  themeIdx = (themeIdx + d + THEMES.length) % THEMES.length;
  try {
    mkdirSync(dirname(CONFIG_PATH), { recursive: true });
    writeFileSync(CONFIG_PATH, JSON.stringify({ ...readConfig(), theme: theme().name }, null, 2) + "\n");
  } catch {}
}

// ────────────────────────────── 顏色工具 ──────────────────────────────

const hx = (c: string | number) => (typeof c === "number" ? c : parseInt(c.slice(1), 16));

function mix(a: string | number, b: string | number, t: number) {
  const x = hx(a);
  const y = hx(b);
  const ch = (s: number) => Math.round(((x >> s) & 255) * (1 - t) + ((y >> s) & 255) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

const darken = (c: number, f: number) =>
  (Math.round(((c >> 16) & 255) * f) << 16) | (Math.round(((c >> 8) & 255) * f) << 8) | Math.round((c & 255) * f);

const fgSeq = (c: number) => `\x1b[38;2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}m`;
const bgSeq = (c: number) => `\x1b[48;2;${(c >> 16) & 255};${(c >> 8) & 255};${c & 255}m`;

function charW(ch: string) {
  const c = ch.charCodeAt(0);
  return c < 0x1100 ? 1 : Bun.stringWidth(ch);
}

const strW = (s: string) => Bun.stringWidth(s);

function fit(s: string, width: number) {
  if (width <= 0) return "";
  if (strW(s) <= width) return s;
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = charW(ch);
    if (w + cw > width - 1) break;
    out += ch;
    w += cw;
  }
  return out + "…";
}

// ────────────────────────────── 畫面合成器 ──────────────────────────────

/** 整個畫面的字元格；重疊的視窗依序畫上去，最後轉成 ANSI 輸出 */
class Screen {
  ch: string[];
  fg: Int32Array;
  bg: Int32Array;
  fl: Uint8Array;
  clip = { x0: 0, y0: 0, x1: 0, y1: 0 };

  constructor(
    public w: number,
    public h: number,
  ) {
    const n = w * h;
    this.ch = new Array(n).fill(" ");
    this.fg = new Int32Array(n);
    this.bg = new Int32Array(n);
    this.fl = new Uint8Array(n);
    this.resetClip();
  }

  resetClip() {
    this.clip = { x0: 0, y0: 0, x1: this.w, y1: this.h };
  }

  setClip(x0: number, y0: number, x1: number, y1: number) {
    this.clip = { x0: Math.max(0, x0), y0: Math.max(0, y0), x1: Math.min(this.w, x1), y1: Math.min(this.h, y1) };
  }

  private inClip(x: number, y: number) {
    const c = this.clip;
    return x >= c.x0 && x < c.x1 && y >= c.y0 && y < c.y1;
  }

  /** 覆寫到全形字的一半時，把另一半變成空白 */
  private fixWide(x: number, y: number) {
    const i = y * this.w + x;
    if (this.ch[i] === "" && x > 0) this.ch[i - 1] = " ";
    if (x + 1 < this.w && this.ch[i + 1] === "") this.ch[i + 1] = " ";
  }

  put(x: number, y: number, ch: string, fg: number, bg: number, fl = 0) {
    if (!this.inClip(x, y)) return;
    let wide = ch !== "" && charW(ch) === 2;
    if (wide && x + 1 >= this.clip.x1) {
      ch = " ";
      wide = false;
    }
    this.fixWide(x, y);
    if (wide) this.fixWide(x + 1, y);
    const i = y * this.w + x;
    this.ch[i] = ch;
    this.fg[i] = fg;
    this.bg[i] = bg;
    this.fl[i] = fl;
    if (wide) {
      this.ch[i + 1] = "";
      this.fg[i + 1] = fg;
      this.bg[i + 1] = bg;
      this.fl[i + 1] = fl;
    }
  }

  /** 寫一段文字，回傳結束的 x */
  text(x: number, y: number, s: string, fg: number, bg: number, fl = 0, maxX = Infinity) {
    for (const ch of s) {
      const w = charW(ch);
      if (w === 0) continue;
      if (x + w > maxX) break;
      this.put(x, y, ch, fg, bg, fl);
      x += w;
    }
    return x;
  }

  fill(x: number, y: number, w: number, h: number, fg: number, bg: number, ch = " ") {
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) this.put(xx, yy, ch, fg, bg);
  }

  /** 陰影：把範圍內現有的顏色變暗 */
  shade(x: number, y: number, w: number, h: number, f: number) {
    for (let yy = y; yy < y + h; yy++) {
      for (let xx = x; xx < x + w; xx++) {
        if (!this.inClip(xx, yy)) continue;
        const i = yy * this.w + xx;
        this.fg[i] = darken(this.fg[i]!, f);
        this.bg[i] = darken(this.bg[i]!, f);
      }
    }
  }

  serializeRow(y: number) {
    let s = "";
    let key = -1;
    let keyFg = -1;
    let keyFl = -1;
    for (let x = 0; x < this.w; x++) {
      const i = y * this.w + x;
      const ch = this.ch[i]!;
      if (ch === "" && x > 0 && this.ch[i - 1] !== "" && charW(this.ch[i - 1]!) === 2) continue;
      const fg = this.fg[i]!;
      const bg = this.bg[i]!;
      const fl = this.fl[i]!;
      if (bg !== key || fg !== keyFg || fl !== keyFl) {
        s += "\x1b[0m";
        if (fl & F_BOLD) s += "\x1b[1m";
        if (fl & F_DIM) s += "\x1b[2m";
        if (fl & F_ITALIC) s += "\x1b[3m";
        if (fl & F_UNDER) s += "\x1b[4m";
        if (fl & F_STRIKE) s += "\x1b[9m";
        s += fgSeq(fg) + bgSeq(bg);
        key = bg;
        keyFg = fg;
        keyFl = fl;
      }
      s += ch === "" ? " " : ch;
    }
    return s + "\x1b[0m";
  }
}

// ────────────────────────────── 應用程式（RunCode、RunFM） ──────────────────────────────

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

interface App {
  name: string;
  desc: string;
  descEn: string;
  path: string;
  cmd: string[];
  shell: boolean; // Shell 應用程式：不認得 Ctrl-Q，關閉前由 RunOS 詢問
  hold: boolean; // 結束後先停住，讓人看完輸出
  art: [string, string]; // 圖示中間兩列（各 6 欄）
}

/** 內建應用程式的說明與圖示（也決定桌面上的順序）；其他 RunXXX 用通用圖示排在後面 */
const KNOWN: Record<string, Pick<App, "desc" | "descEn" | "art">> = {
  RunCode: { desc: "程式編輯器", descEn: "Code editor", art: [" </>  ", " code "] },
  RunFM: { desc: "檔案管理器", descEn: "File manager", art: [" ▤ ▤  ", " files"] },
  RunTerm: { desc: "終端機與腳本管理", descEn: "Terminal & scripts", art: [" >_   ", " term "] },
  RunSysMn: { desc: "系統監視器", descEn: "System monitor", art: [" ▁▃▆█ ", " stats"] },
  RunCalnd: { desc: "日曆與世界時鐘", descEn: "Calendar & world clock", art: [" ▦ 21 ", " cal  "] },
  RunAscii: { desc: "字元畫產生器", descEn: "ASCII art maker", art: [" ▓▒░  ", " ascii"] },
};

/** 圖示的一列：前面空一欄，截斷或補滿到 6 欄 */
function artRow(s: string) {
  const t = fit(s, 5);
  return " " + t + " ".repeat(5 - strW(t));
}

function loadApps(): App[] {
  const apps = new Map<string, App>();
  const generic = (name: string, shell: boolean, icon?: string): App["art"] => [artRow(icon ?? (shell ? "$_" : "▣")), artRow(name.slice(3).toLowerCase())];
  // 打包成單一執行檔時，應用程式都在自己裡面
  for (const name of bundledApps()) {
    const k = KNOWN[name] ?? { desc: "應用程式", descEn: "App", art: generic(name, false) };
    apps.set(name, { name, ...k, path: process.execPath, cmd: allInOneCommand(name)!, shell: false, hold: false });
  }
  const bundled = bundledShellNames().flatMap((n) => bundledShell(n) ?? []);
  // 和 RunOS 放在一起的應用程式；同名時以包在裡面的為準
  for (const f of [...bundled, ...findApps(appsDir(import.meta.dir))]) {
    if (apps.has(f.name)) continue;
    const shell = f.kind === "shell";
    const known = KNOWN[f.name];
    const desc = f.meta.desc ?? f.meta["desc-en"] ?? known?.desc ?? (shell ? "Shell 應用程式" : "應用程式");
    const descEn = f.meta["desc-en"] ?? f.meta.desc ?? known?.descEn ?? (shell ? "Shell app" : "App");
    const art = f.meta.icon || !known ? generic(f.name, shell, f.meta.icon) : known.art;
    apps.set(f.name, { name: f.name, desc, descEn, art, path: f.path, cmd: f.cmd, shell, hold: shell && f.meta.hold?.toLowerCase() !== "no" });
  }
  const order = Object.keys(KNOWN);
  const rank = (a: App) => (order.includes(a.name) ? order.indexOf(a.name) : order.length);
  return [...apps.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

const APPS = loadApps();

const appDesc = (app: App) => L(app.desc, app.descEn);

/** 桌面圖示：各應用程式，加上內建的「設定」 */
interface DeskIcon {
  label: () => string;
  art: [string, string];
  open: () => void;
}
const DESK: DeskIcon[] = [
  ...APPS.map((app) => ({ label: () => app.name, art: app.art, open: () => launchApp(app) })),
  { label: () => "Settings", art: [" ⚙ ⚙  ", " prefs"], open: () => openSettings() },
];

/** 開啟應用程式的指令；檔案在 RunOS 啟動後被移走就回傳 null */
const appCommand = (app: App): string[] | null => (isFile(app.path) ? app.cmd : null);

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

class AppWindow {
  static seq = 0;
  id = ++AppWindow.seq;
  x: number;
  y: number;
  w: number;
  h: number;
  prev: Rect | null = null; // 最大化前的位置
  maximized = false;
  minimized = false;
  exited = false;
  vt: VTerm;
  proc: Subprocess;

  constructor(
    public app: App,
    cmd: string[],
    cwd: string,
    r: Rect,
  ) {
    ({ x: this.x, y: this.y, w: this.w, h: this.h } = r);
    this.vt = new VTerm(this.cw, this.ch, (s) => this.send(s));
    const decoder = new TextDecoder();
    this.proc = Bun.spawn(cmd, {
      cwd,
      env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "RunOS", RUNOS_LANG: settings.lang },
      terminal: {
        cols: this.cw,
        rows: this.ch,
        name: "xterm-256color",
        data: (_t, data) => {
          this.vt.write(decoder.decode(data, { stream: true }));
          requestRender();
        },
      },
    });
    this.proc.exited.then((code) => {
      this.exited = true;
      if (!app.hold || !windows.includes(this)) return closeWindow(this);
      // 停住讓人看完輸出；稍等一下，讓最後的輸出先進來
      setTimeout(() => {
        this.vt.write(`\x1b[0m\r\n\x1b[2m${L(`[程式已結束（代碼 ${code}），按任意鍵關閉]`, `[program exited (code ${code}); press any key to close]`)}\x1b[0m`);
        requestRender();
      }, 50);
    });
  }

  get cw() {
    return Math.max(1, this.w - 2);
  }
  get ch() {
    return Math.max(1, this.h - 2);
  }
  get title() {
    return `${this.app.name} ${this.id}${this.vt.title ? " — " + this.vt.title : ""}`;
  }

  send(s: string) {
    if (!this.exited) this.proc.terminal?.write(s);
  }

  /** 鍵盤輸入（原始位元組）送進應用程式 */
  input(s: string) {
    let out = s;
    if (!this.vt.bracketedPaste) out = out.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "");
    if (this.vt.appCursor) out = out.replace(/\x1b\[([ABCDHF])/g, "\x1bO$1");
    this.send(out);
  }

  applySize() {
    if (this.vt.cols === this.cw && this.vt.rows === this.ch) return;
    this.vt.resize(this.cw, this.ch);
    try {
      if (!this.exited) this.proc.terminal?.resize(this.cw, this.ch);
    } catch {}
  }

  kill() {
    try {
      this.proc.kill("SIGHUP");
    } catch {}
    try {
      this.proc.terminal?.close();
    } catch {}
  }
}

// ────────────────────────────── 桌面狀態 ──────────────────────────────

interface MenuItem {
  label: string;
  action?: () => void;
  sep?: boolean;
}

interface DialogButton {
  label: string;
  key: string;
  action: () => void;
}

interface Dialog {
  title: string;
  lines: string[];
  buttons: DialogButton[];
  sel: number;
}

interface Mouse {
  b: number;
  x: number;
  y: number;
  release: boolean;
}

let cols = 80;
let rows = 24;
let scr = new Screen(cols, rows);
let lastRows: string[] = [];

let windows: AppWindow[] = []; // 由下到上的堆疊順序
let active: AppWindow | null = null; // 有焦點的視窗；null 代表桌面
let iconSel = -1; // 選到的桌面圖示（APPS 的索引），-1 代表沒有
let menuOpen = false;
let menuSel = 0;
let dialog: Dialog | null = null;
const launchDir = process.cwd();

// 拖曳狀態
let drag: { kind: "move" | "resize" | "app"; win: AppWindow; dx: number; dy: number } | null = null;
let lastClick = { t: 0, x: -1, y: -1 };

// 點擊範圍（每次繪製時更新）
let taskHits: { x0: number; x1: number; act: () => void }[] = [];
let menuRect: Rect = { x: 0, y: 0, w: 0, h: 0 };
let menuRowItems: (MenuItem | null)[] = [];
let dialogHits: { x0: number; x1: number; y: number; i: number }[] = [];

const ICON = { x: 3, y: 1, w: 11, h: 5, gap: 1 };
/** 圖示由上往下排，放不下時換到右邊一欄 */
const iconsPerCol = () => Math.max(1, Math.floor((deskH() - ICON.y + ICON.gap) / (ICON.h + ICON.gap)));
const iconY = (i: number) => ICON.y + (i % iconsPerCol()) * (ICON.h + ICON.gap);
const iconX = (i: number) => ICON.x + Math.floor(i / iconsPerCol()) * (ICON.w + 2);

// ────────────────────────────── 視窗管理 ──────────────────────────────

const deskH = () => rows - 1; // 最下面一列是工作列

/** Bun 在 Windows 不支援虛擬終端機（pty），應用程式改成全螢幕開啟，離開後回到桌面 */
const NO_PTY = process.platform === "win32" || process.env.RUNOS_NO_PTY === "1"; // RUNOS_NO_PTY=1：在 macOS / Linux 測試 Windows 的全螢幕模式

function runFullScreen(app: App, cmd: string[]) {
  restoreTerminal();
  process.stdin.pause();
  let error = "";
  try {
    Bun.spawnSync(cmd, {
      cwd: launchDir,
      env: { ...process.env, TERM_PROGRAM: "RunOS", RUNOS_LANG: settings.lang },
      stdio: ["inherit", "inherit", "inherit"],
    });
    if (app.hold) {
      process.stdout.write(L("\n[程式已結束，按 Enter 回到 RunOS]", "\n[program exited; press Enter to return to RunOS]"));
      try {
        readSync(0, Buffer.alloc(256));
      } catch {} // 讀不到就直接回桌面
    }
  } catch (e) {
    error = (e as Error).message;
  }
  setupTerminal();
  process.stdin.resume();
  // 應用程式裡可能換了佈景主題或桌布
  const i = THEMES.findIndex((t) => t.name === readConfig().theme);
  if (i >= 0) themeIdx = i;
  loadWallpaper();
  lastRows = [];
  if (error) showDialog(L(`無法開啟 ${app.name}`, `Can't open ${app.name}`), [error], [{ label: L("確定", "OK"), key: "enter", action: closeDialog }]);
  render();
}

function launchApp(app: App) {
  const cmd = appCommand(app);
  if (cmd && NO_PTY) return runFullScreen(app, cmd);
  if (!cmd) {
    return showDialog(L(`找不到 ${app.name}`, `${app.name} not found`), [L("檔案已經被移走或刪除：", "The file has been moved or deleted:"), `  ${app.path.replace(homedir(), "~")}`], [
      { label: L("確定", "OK"), key: "enter", action: closeDialog },
    ]);
  }
  const n = windows.length % 6;
  const x = 4 + n * 3;
  const y = 1 + n;
  const w = Math.min(cols - x - 2, 120);
  const h = Math.min(deskH() - y - 1, 36);
  const win = new AppWindow(app, cmd, launchDir, { x, y, w: Math.max(MIN_W, w), h: Math.max(MIN_H, h) });
  windows.push(win);
  if (w < MIN_W || h < MIN_H) toggleMax(win);
  focusWindow(win);
}

function focusWindow(win: AppWindow | null) {
  if (win) {
    win.minimized = false;
    windows = windows.filter((w) => w !== win);
    windows.push(win);
  }
  active = win;
  if (win) iconSel = -1;
}

/** 焦點交給最上面一個沒有最小化的視窗 */
function focusTop() {
  const top = [...windows].reverse().find((w) => !w.minimized) ?? null;
  active = top;
}

function closeWindow(win: AppWindow) {
  win.kill();
  windows = windows.filter((w) => w !== win);
  if (drag?.win === win) drag = null;
  if (active === win) focusTop();
  requestRender();
}

function minimize(win: AppWindow) {
  win.minimized = true;
  if (active === win) focusTop();
}

function toggleMax(win: AppWindow) {
  if (win.maximized) {
    if (win.prev) ({ x: win.x, y: win.y, w: win.w, h: win.h } = win.prev);
    win.maximized = false;
  } else {
    win.prev = { x: win.x, y: win.y, w: win.w, h: win.h };
    win.maximized = true;
    fitMaximized(win);
  }
  win.applySize();
}

function fitMaximized(win: AppWindow) {
  win.x = 0;
  win.y = 0;
  win.w = cols;
  win.h = deskH();
}

/** 終端機大小改變後，讓視窗留在畫面內 */
function fitWindows() {
  for (const w of windows) {
    if (w.maximized) fitMaximized(w);
    else {
      w.w = Math.max(MIN_W, Math.min(w.w, cols));
      w.h = Math.max(MIN_H, Math.min(w.h, deskH()));
      w.x = Math.max(-(w.w - 8), Math.min(w.x, cols - 8));
      w.y = Math.max(0, Math.min(w.y, deskH() - 1));
    }
    w.applySize();
  }
}

function topWindowAt(x: number, y: number) {
  for (let i = windows.length - 1; i >= 0; i--) {
    const w = windows[i]!;
    if (!w.minimized && x >= w.x && x < w.x + w.w && y >= w.y && y < w.y + w.h) return w;
  }
  return null;
}

/** 請應用程式自己結束（RunCode 會詢問是否存檔） */
function askClose(win: AppWindow) {
  if (win.exited) return closeWindow(win);
  if (!win.app.shell) return win.send("\x11");
  // Shell 應用程式不一定認得 Ctrl-Q，由 RunOS 詢問後直接結束
  showDialog(L(`關閉 ${win.app.name}`, `Close ${win.app.name}`), [L("裡面執行中的程式會一起結束，確定要關閉嗎？", "Programs running inside will be terminated. Close it?")], [
    {
      label: L("關閉", "Close"),
      key: "y",
      action: () => {
        closeDialog();
        closeWindow(win);
      },
    },
    { label: L("取消", "Cancel"), key: "n", action: closeDialog },
  ]);
}

// ────────────────────────────── 開始選單與對話框 ──────────────────────────────

function menuItems(): MenuItem[] {
  const items: MenuItem[] = [...APPS.map((app) => ({ label: `◆ ${app.name} ${appDesc(app)}`, action: () => launchApp(app) })), { label: "", sep: true }];
  if (windows.length) {
    for (const w of [...windows].reverse()) {
      const mark = w === active ? "●" : "○";
      items.push({ label: `${mark} ${w.title}${w.minimized ? L("（最小化）", " (minimized)") : ""}`, action: () => focusWindow(w) });
    }
    items.push({ label: "", sep: true });
  }
  const a = active;
  if (a) {
    items.push(
      { label: a.maximized ? L("▭ 還原視窗大小", "▭ Restore window") : L("▣ 最大化視窗", "▣ Maximize window"), action: () => toggleMax(a) },
      { label: L("▁ 最小化視窗", "▁ Minimize window"), action: () => minimize(a) },
      { label: L("✕ 關閉視窗", "✕ Close window"), action: () => askClose(a) },
      { label: L("⚠ 強制結束視窗", "⚠ Force quit window"), action: () => closeWindow(a) },
      { label: "", sep: true },
    );
  }
  items.push(
    { label: L(`◐ 佈景主題：${theme().name}`, `◐ Theme: ${theme().name}`), action: cycleTheme },
    { label: L("⚙ RunOS 設定", "⚙ RunOS Settings"), action: openSettings },
    { label: L("ⓘ 關於 RunOS", "ⓘ About RunOS"), action: showAbout },
    { label: L("⏻ 結束 RunOS", "⏻ Quit RunOS"), action: confirmQuit },
  );
  return items;
}

function openMenu() {
  menuOpen = true;
  menuSel = 0;
}

function activateMenu(item: MenuItem | undefined) {
  if (!item || item.sep) return;
  const keepOpen = item.action === (cycleTheme as () => void); // 換主題時選單留著，可以連續切換
  if (!keepOpen) menuOpen = false;
  item.action?.();
}

function showDialog(title: string, lines: string[], buttons: DialogButton[]) {
  dialog = { title, lines, buttons, sel: 0 };
  menuOpen = false;
}

function closeDialog() {
  dialog = null;
}

function showAbout() {
  const where = (app: App) => {
    const cmd = appCommand(app);
    return `${app.name} (${cmd ? app.path.replace(homedir(), "~") : L("找不到", "not found")})`;
  };
  const head = L("應用程式：", "Apps:      ");
  const pad = " ".repeat(strW(head));
  showDialog(
    L("關於 RunOS", "About RunOS"),
    [
      `RunOS ${VERSION}`,
      L("用 Bun 打造的終端機桌面環境", "A terminal desktop environment built with Bun"),
      "",
      ...APPS.map((app, i) => `${i ? pad : head}${where(app)}`),
      L(`佈景主題：${theme().name}（和所有 Run 應用程式共用）`, `Theme:     ${theme().name} (shared by all Run apps)`),
      L(`語言：　　繁體中文`, `Language:  English`),
      L(`工作資料夾：${launchDir.replace(homedir(), "~")}`, `Folder:    ${launchDir.replace(homedir(), "~")}`),
    ],
    [{ label: L("確定", "OK"), key: "enter", action: closeDialog }],
  );
}

function confirmQuit() {
  if (!windows.length) {
    return showDialog(L("結束 RunOS", "Quit RunOS"), [L("確定要結束 RunOS 嗎？", "Are you sure you want to quit RunOS?")], [
      { label: L("結束", "Quit"), key: "y", action: quit },
      { label: L("取消", "Cancel"), key: "n", action: closeDialog },
    ]);
  }
  showDialog(
    L("結束 RunOS", "Quit RunOS"),
    [
      L(`還有 ${windows.length} 個視窗開著。`, `${windows.length} window${windows.length > 1 ? "s are" : " is"} still open.`),
      L("強制結束會關閉所有視窗，未儲存的修改會遺失。", "Force quitting closes all windows; unsaved changes will be lost."),
      L("建議先在各視窗按 Ctrl-Q 存檔離開。", "Tip: press Ctrl-Q in each window to save and exit first."),
    ],
    [
      { label: L("取消", "Cancel"), key: "n", action: closeDialog },
      { label: L("強制結束", "Force quit"), key: "y", action: quit },
    ],
  );
}

// ────────────────────────────── 設定面板 ──────────────────────────────

interface SettingRow {
  label: () => string;
  value: () => string;
  help: () => string;
  change?: (d: number) => void; // ← → 切換
  action?: () => void; // Enter 執行
  dim?: () => boolean;
}

let settingsOpen = false;
let setSel = 0;
let settingsHits: { y: number; i: number; vx: number }[] = [];
let settingsClose = { x: -1, y: -1 };

const onOff = (v: boolean) => (v ? L("開", "On") : L("關", "Off"));

function setting<K extends keyof Settings>(k: K, v: Settings[K]) {
  settings[k] = v;
  saveSettings();
}

const SETTING_ROWS: SettingRow[] = [
  {
    label: () => L("語言(Lang)", "Language"),
    value: () => (settings.lang === "en" ? "English" : "繁體中文"),
    help: () => L("RunOS 的介面語言（Language）。新開的應用程式會收到 RUNOS_LANG。", "Interface language for RunOS (語言). New apps receive RUNOS_LANG."),
    change: () => setting("lang", settings.lang === "en" ? "zh" : "en"),
  },
  {
    label: () => L("佈景主題", "Theme"),
    value: () => theme().name,
    help: () => L("和 RunCode、RunFM 等所有 Run 應用程式共用；應用程式重開後套用。", "Shared by all Run apps; apps pick it up the next time they start."),
    change: (d) => cycleTheme(d),
  },
  {
    label: () => L("開機畫面", "Boot screen"),
    value: () => (settings.splash ? L("顯示", "Show") : L("不顯示", "Skip")),
    help: () => L("啟動 RunOS 時顯示標誌和載入進度。", "Show the logo and loading progress when RunOS starts."),
    change: () => setting("splash", !settings.splash),
  },
  {
    label: () => L("時鐘", "Clock"),
    value: () => (settings.clock24 ? L("24 小時制", "24-hour") : L("12 小時制", "12-hour")),
    help: () => L("工作列右下角的時間格式。", "Time format of the taskbar clock."),
    change: () => setting("clock24", !settings.clock24),
  },
  {
    label: () => L("顯示秒數", "Show seconds"),
    value: () => onOff(settings.showSeconds),
    help: () => L("工作列時鐘顯示秒數。", "Show seconds on the taskbar clock."),
    change: () => setting("showSeconds", !settings.showSeconds),
  },
  {
    label: () => L("顯示日期", "Show date"),
    value: () => onOff(settings.showDate),
    help: () => L("工作列時鐘前面顯示日期和星期。", "Show the date and weekday before the clock."),
    change: () => setting("showDate", !settings.showDate),
  },
  {
    label: () => L("雙擊速度", "Double-click"),
    value: () => {
      const i = DBL_CHOICES.indexOf(settings.dblClick);
      return [L("快", "Fast"), L("一般", "Normal"), L("慢", "Slow")][i] + ` (${settings.dblClick} ms)`;
    },
    help: () => L("兩次點擊要在多短的時間內才算雙擊（開啟圖示、最大化視窗）。", "How quickly two clicks must follow to count as a double-click."),
    change: (d) => {
      const i = DBL_CHOICES.indexOf(settings.dblClick);
      setting("dblClick", DBL_CHOICES[Math.max(0, Math.min(DBL_CHOICES.length - 1, i + d))]!);
    },
  },
  {
    label: () => L("桌布", "Wallpaper"),
    value: () => (!wallpaper ? L("未設定", "None") : settings.wallpaper ? L("顯示", "Show") : L("隱藏", "Hide")),
    help: () => (wallpaper ? L("顯示或隱藏 RunAscii 做的桌布（隱藏時顯示 RunOS 標誌）。", "Show or hide the RunAscii wallpaper (the RunOS logo shows when hidden).") : L("用 RunAscii 做字元畫，按 w 設為桌布。", "Make ASCII art in RunAscii and press w to set it as wallpaper.")),
    change: () => wallpaper && setting("wallpaper", !settings.wallpaper),
    dim: () => !wallpaper,
  },
  {
    label: () => L("清除桌布", "Remove wallpaper"),
    value: () => "Enter",
    help: () => L("刪除目前的桌布檔，恢復 RunOS 標誌。", "Delete the current wallpaper file and bring back the RunOS logo."),
    action: () => {
      if (!wallpaper) return;
      showDialog(L("清除桌布", "Remove wallpaper"), [L("刪除 RunAscii 做的桌布，恢復 RunOS 標誌？", "Delete the RunAscii wallpaper and restore the RunOS logo?")], [
        { label: L("取消", "Cancel"), key: "n", action: closeDialog },
        {
          label: L("清除", "Remove"),
          key: "y",
          action: () => {
            rmSync(WALLPAPER_PATH, { force: true });
            loadWallpaper();
            closeDialog();
          },
        },
      ]);
    },
    dim: () => !wallpaper,
  },
  {
    label: () => L("還原預設值", "Reset to defaults"),
    value: () => "Enter",
    help: () => L("所有 RunOS 設定回到預設值（佈景主題和桌布不變）。", "Reset all RunOS settings (theme and wallpaper are kept)."),
    action: () =>
      showDialog(L("還原預設值", "Reset to defaults"), [L("所有 RunOS 設定都回到預設值？", "Reset all RunOS settings to their defaults?")], [
        { label: L("取消", "Cancel"), key: "n", action: closeDialog },
        {
          label: L("還原", "Reset"),
          key: "y",
          action: () => {
            settings = { ...DEFAULT_SETTINGS };
            saveSettings();
            closeDialog();
          },
        },
      ]),
  },
];

function openSettings() {
  settingsOpen = true;
  menuOpen = false;
}

function settingsKeys(s: string) {
  const n = SETTING_ROWS.length;
  for (const k of keysOf(s)) {
    const row = SETTING_ROWS[setSel]!;
    if (k === "up" || k === "k" || k === "backtab") setSel = (setSel - 1 + n) % n;
    else if (k === "down" || k === "j" || k === "tab") setSel = (setSel + 1) % n;
    else if (k === "left" || k === "h") row.change?.(-1);
    else if (k === "right" || k === "l" || k === " ") row.change?.(1);
    else if (k === "enter") row.action ? row.action() : row.change?.(1);
    else if (k === "esc" || k === "q" || k === "ctrl-c" || k === "ctrl-q") settingsOpen = false;
    if (dialog) return;
  }
}

function settingsMouse(m: Mouse) {
  if ((m.b & 64) !== 0) {
    setSel = Math.max(0, Math.min(SETTING_ROWS.length - 1, setSel + (m.b & 1 ? 1 : -1)));
    return;
  }
  if ((m.b & 3) !== 0) return;
  if (m.y === settingsClose.y && m.x >= settingsClose.x && m.x < settingsClose.x + 3) {
    settingsOpen = false;
    return;
  }
  const hit = settingsHits.find((h) => h.y === m.y);
  if (!hit) return;
  const row = SETTING_ROWS[hit.i]!;
  if (hit.i === setSel || m.x >= hit.vx) row.action ? row.action() : row.change?.(1);
  setSel = hit.i;
}

function drawSettings(t: Theme) {
  settingsHits = [];
  if (!settingsOpen) return;
  const labelW = Math.max(...SETTING_ROWS.map((r) => strW(r.label()))) + 2;
  const valueW = 22;
  const width = Math.min(cols - 2, Math.max(62, labelW + valueW + 12));
  const helpLines = 2;
  const height = Math.min(deskH(), SETTING_ROWS.length + helpLines + 7);
  const x = Math.floor((cols - width) / 2);
  const y = Math.max(0, Math.floor((deskH() - height) / 2));
  const bg = hx(t.editorBg);
  const fg = hx(t.editorFg);

  scr.shade(0, 0, cols, deskH(), 0.7);
  scr.shade(x + 2, y + height, width - 1, 1, 0.5);
  scr.shade(x + width, y + 1, 2, height, 0.5);
  scr.fill(x, y, width, height, fg, bg);
  scr.fill(x, y, width, 1, hx(t.accentFg), hx(t.accent));
  scr.text(x + 2, y, L("⚙ RunOS 設定", "⚙ RunOS Settings"), hx(t.accentFg), hx(t.accent), F_BOLD);
  settingsClose = { x: x + width - 4, y };
  scr.text(settingsClose.x, y, " ✕ ", 0xffffff, mix(t.accent, "#e5484d", 0.85), F_BOLD);

  const rowsAvail = height - helpLines - 6;
  const first = Math.max(0, Math.min(setSel - rowsAvail + 1, SETTING_ROWS.length - rowsAvail));
  for (let i = 0; i < Math.min(rowsAvail, SETTING_ROWS.length); i++) {
    const idx = first + i;
    const row = SETTING_ROWS[idx]!;
    const yy = y + 2 + i;
    const sel = idx === setSel;
    const rbg = sel ? hx(t.selection) : bg;
    const dim = row.dim?.() ?? false;
    scr.fill(x + 2, yy, width - 4, 1, fg, rbg);
    scr.text(x + 3, yy, row.label(), dim ? hx(t.hint) : fg, rbg, sel ? F_BOLD : 0);
    const vx = x + 3 + labelW + 2;
    const val = row.change ? `‹ ${row.value()} ›` : `[ ${row.value()} ]`;
    scr.text(vx, yy, fit(val, x + width - 3 - vx), dim ? hx(t.hint) : sel ? hx(t.accent) : fg, rbg, sel && !dim ? F_BOLD : 0);
    settingsHits.push({ y: yy, i: idx, vx });
  }

  // 目前選項的說明
  const helpY = y + height - helpLines - 4;
  for (let xx = x + 2; xx < x + width - 2; xx++) scr.put(xx, helpY, "─", hx(t.border), bg);
  const help = SETTING_ROWS[setSel]!.help();
  // 依寬度斷成兩行
  // 英文以單字為單位、中文以字為單位斷行
  const lines: string[] = [];
  let cur = "";
  for (const tok of help.match(/[A-Za-z0-9_.,()'’:;!?/-]+\s*|\s+|./gu) ?? []) {
    if (cur && strW((cur + tok).trimEnd()) > width - 6) {
      lines.push(cur.trimEnd());
      cur = tok.trimStart();
    } else cur += tok;
  }
  lines.push(cur);
  lines.slice(0, helpLines).forEach((l, i) => scr.text(x + 3, helpY + 1 + i, l, mix(bg, fg, 0.7), bg));
  // 製作者標示
  const credit = "powered by Bun x Claude x William77";
  const cy = y + height - 2;
  let cx = x + Math.max(3, Math.floor((width - strW(credit)) / 2));
  for (const [part, color, fl] of [
    ["powered by ", mix(bg, fg, 0.45), 0],
    ["Bun", hx(t.accent), F_BOLD],
    [" x ", mix(bg, fg, 0.45), 0],
    ["Claude", hx(t.accent), F_BOLD],
    [" x ", mix(bg, fg, 0.45), 0],
    ["William77", hx(t.accent), F_BOLD],
  ] as const)
    cx = scr.text(cx, cy, part, color, bg, fl, x + width - 2);
  const keys = L("↑↓ 選擇　← → 變更　Enter 執行　Esc 關閉　（自動儲存）", "↑↓ Select  ←→ Change  Enter Run  Esc Close  · auto-saved");
  scr.text(x + 3, y + height - 1, fit(keys, width - 6), hx(t.hint), bg);
}

// ────────────────────────────── 桌布（RunAscii 產生） ──────────────────────────────

const WALLPAPER_PATH = join(homedir(), ".config", "runos", "wallpaper.json");

interface WallSeg {
  t: string;
  f: string | null;
  b: string | null;
}
interface Wallpaper {
  width: number;
  rows: { t: string; f: number | null; b: number | null }[][];
}

let wallpaper: Wallpaper | null = null;
let wallpaperStamp = "";

/** 檔案有變才重新讀；回傳是否有變化 */
function loadWallpaper(): boolean {
  let stamp = "";
  try {
    const st = statSync(WALLPAPER_PATH);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {}
  if (stamp === wallpaperStamp) return false;
  wallpaperStamp = stamp;
  wallpaper = null;
  if (!stamp) return true;
  try {
    const data = JSON.parse(readFileSync(WALLPAPER_PATH, "utf8")) as { rows?: WallSeg[][] };
    if (!Array.isArray(data.rows)) return true;
    const col = (c: unknown) => (typeof c === "string" && /^#[0-9a-f]{6}$/i.test(c) ? parseInt(c.slice(1), 16) : null);
    const rows = data.rows.slice(0, 500).map((r) => (Array.isArray(r) ? r : []).map((g) => ({ t: String(g?.t ?? "").replace(/[\x00-\x1f\x7f]/g, " "), f: col(g?.f), b: col(g?.b) })));
    const width = Math.max(0, ...rows.map((r) => r.reduce((n, g) => n + strW(g.t), 0)));
    wallpaper = { width, rows };
  } catch {}
  return true;
}

// ────────────────────────────── 繪製 ──────────────────────────────

const LOGO = [
  ["╭─╮", "╷ ╷", "╭╮╷", "  ", "╭─╮", "╭─╴"],
  ["├┬╯", "│ │", "│││", "  ", "│ │", "╰─╮"],
  ["╵╰╴", "╰─╯", "╵╰╯", "  ", "╰─╯", "╶─╯"],
].map((r) => r.join(" "));

function drawDesktop(t: Theme) {
  const top = mix(t.editorBg, t.accent, 0.22);
  const bottom = hx(t.sideBg);
  const H = deskH();
  for (let y = 0; y < H; y++) {
    const bg = mix(top, bottom, H > 1 ? y / (H - 1) : 0);
    scr.fill(0, y, cols, 1, bg, bg);
  }
  const bgAt = (y: number) => mix(top, bottom, H > 1 ? y / (H - 1) : 0);

  // 桌布：放在圖示右邊的空白區置中；放不下就對整個畫面置中，太大就裁切（保留中間）
  const wp = settings.wallpaper ? wallpaper : null;
  if (wp && wp.rows.length) {
    const left = iconX(DESK.length - 1) + ICON.w + 1;
    const wx = wp.width <= cols - left ? left + Math.floor((cols - left - wp.width) / 2) : Math.floor((cols - wp.width) / 2);
    const wy = Math.max(0, Math.floor((H - wp.rows.length) / 2));
    const skip = Math.max(0, Math.floor((wp.rows.length - H) / 2));
    for (let i = 0; i + skip < wp.rows.length && wy + i < H; i++) {
      const y = wy + i;
      let x = wx;
      for (const g of wp.rows[i + skip]!) {
        const w = strW(g.t);
        if (x + w > 0 && x < cols) {
          let text = g.t;
          let tx = x;
          if (tx < 0) {
            // 左邊超出畫面：一個字一個字跳過
            let cut = 0;
            for (const ch of text) {
              if (tx >= 0) break;
              tx += strW(ch);
              cut += ch.length;
            }
            text = text.slice(cut);
          }
          const bg = g.b ?? bgAt(y);
          scr.text(tx, y, text, g.f ?? mix(bgAt(y), t.editorFg, 0.75), bg);
        }
        x += w;
      }
    }
    if (!windows.length && cols >= 40 && H >= 6) {
      const tag = L(" 雙擊圖示開啟應用程式　·　Ctrl-] 開始選單 ", " Double-click an icon to open  ·  Ctrl-] Start menu ");
      scr.text(cols - strW(tag) - 1, H - 1, tag, mix(bgAt(H - 1), t.editorFg, 0.45), bgAt(H - 1));
    }
  }

  // 中央的 RunOS 標誌
  const ly = Math.floor(H / 2) - 2;
  if (!wp && cols >= 40 && H >= 12) {
    for (let i = 0; i < LOGO.length; i++) {
      const s = LOGO[i]!;
      scr.text(Math.floor((cols - strW(s)) / 2), ly + i, s, mix(bgAt(ly + i), t.accent, 0.55), bgAt(ly + i), F_BOLD);
    }
    const tag = windows.length ? L("Ctrl-] 開始選單", "Ctrl-] Start menu") : L("雙擊圖示開啟應用程式　·　Ctrl-] 開始選單", "Double-click an icon to open  ·  Ctrl-] Start menu");
    scr.text(Math.floor((cols - strW(tag)) / 2), ly + 4, tag, mix(bgAt(ly + 4), t.editorFg, 0.45), bgAt(ly + 4));
  }

  // 應用程式圖示
  DESK.forEach((app, i) => {
    const x = iconX(i);
    const y = iconY(i);
    if (y + ICON.h > H) return;
    const sel = iconSel === i;
    const selBg = hx(t.selection);
    const boxFg = hx(t.accent);
    const boxBg = sel ? selBg : mix(bgAt(y + 1), t.editorBg, 0.6);
    const rowBg = (yy: number) => (sel ? selBg : bgAt(yy));
    if (sel) scr.fill(x - 1, y, ICON.w, ICON.h, boxFg, selBg);
    else if (wp) for (let r = 0; r < ICON.h; r++) scr.fill(x - 1, y + r, ICON.w, 1, bgAt(y + r), bgAt(y + r)); // 蓋在桌布上要有乾淨的底
    scr.text(x + 1, y, "╭──────╮", boxFg, rowBg(y));
    for (let r = 0; r < 2; r++) {
      scr.text(x + 1, y + 1 + r, "│", boxFg, rowBg(y + 1 + r));
      scr.text(x + 2, y + 1 + r, app.art[r]!, r ? mix(boxBg, t.editorFg, 0.6) : boxFg, boxBg, r ? 0 : F_BOLD);
      scr.text(x + 8, y + 1 + r, "│", boxFg, rowBg(y + 1 + r));
    }
    scr.text(x + 1, y + 3, "╰──────╯", boxFg, rowBg(y + 3));
    const label = fit(app.label(), 9);
    scr.text(x + 4 - Math.floor((strW(label) - 1) / 2) + (label.length > 6 ? 1 : 0), y + 4, label, hx(t.editorFg), rowBg(y + 4), sel ? F_BOLD : 0);
  });
}

function drawWindow(win: AppWindow, t: Theme) {
  const focused = win === active && !menuOpen && !dialog && !settingsOpen;
  const { x, y, w, h } = win;
  scr.setClip(0, 0, cols, deskH());

  // 陰影
  scr.shade(x + 2, y + h, w - 1, 1, 0.55);
  scr.shade(x + w, y + 1, 2, h, 0.55);

  const border = focused ? hx(t.accent) : hx(t.border);
  const bodyBg = hx(t.termBg);

  // 標題列
  const titleBg = focused ? hx(t.accent) : hx(t.tabBg);
  const titleFg = focused ? hx(t.accentFg) : hx(t.tabFg);
  scr.fill(x, y, w, 1, titleFg, titleBg);
  scr.text(x + 1, y, fit(` ◆ ${win.title} `, Math.max(0, w - 12)), titleFg, titleBg, F_BOLD);
  const btnX = x + w - 10;
  scr.text(btnX, y, " ─ ", titleFg, titleBg);
  scr.text(btnX + 3, y, win.maximized ? " ❐ " : " □ ", titleFg, titleBg);
  const closeBg = focused ? mix(titleBg, "#e5484d", 0.85) : titleBg;
  scr.text(btnX + 6, y, " ✕ ", focused ? 0xffffff : titleFg, closeBg, F_BOLD);
  scr.put(x + w - 1, y, " ", titleFg, titleBg);

  // 邊框
  for (let yy = y + 1; yy < y + h - 1; yy++) {
    scr.put(x, yy, "│", border, bodyBg);
    scr.put(x + w - 1, yy, "│", border, bodyBg);
  }
  scr.put(x, y + h - 1, "╰", border, bodyBg);
  for (let xx = x + 1; xx < x + w - 1; xx++) scr.put(xx, y + h - 1, "─", border, bodyBg);
  scr.put(x + w - 1, y + h - 1, win.maximized ? "╯" : "◢", border, bodyBg);

  // 內容：應用程式的終端機畫面
  scr.setClip(Math.max(0, x + 1), y + 1, Math.min(cols, x + w - 1), Math.min(deskH(), y + h - 1));
  const vt = win.vt;
  for (let cy = 0; cy < win.ch; cy++) {
    const row = vt.grid[cy];
    const sy = y + 1 + cy;
    if (!row) {
      scr.fill(x + 1, sy, win.cw, 1, hx(t.termFg), bodyBg);
      continue;
    }
    let sx = x + 1;
    for (let cx = 0; cx < win.cw; cx++) {
      const c = row[cx];
      if (!c) {
        scr.put(sx, sy, " ", hx(t.termFg), bodyBg);
        sx++;
        continue;
      }
      if (c.ch === "") {
        if (cx > 0 && row[cx - 1]?.ch !== "") continue; // 全形字的右半，已經畫過了
        scr.put(sx, sy, " ", hx(t.termFg), bodyBg);
        sx++;
        continue;
      }
      const [f, b] = cellColors(c, t);
      const wide = row[cx + 1]?.ch === "";
      scr.put(sx, sy, c.ch, hx(f), hx(b), c.fl);
      sx += wide ? 2 : 1;
    }
  }
  scr.resetClip();
}

function clockText(now = new Date()) {
  const p2 = (n: number) => String(n).padStart(2, "0");
  const h = now.getHours();
  const sec = settings.showSeconds ? `:${p2(now.getSeconds())}` : "";
  let time: string;
  if (settings.clock24) time = `${p2(h)}:${p2(now.getMinutes())}${sec}`;
  else {
    const h12 = h % 12 || 12;
    time = L(`${h < 12 ? "上午" : "下午"} ${h12}:${p2(now.getMinutes())}${sec}`, `${h12}:${p2(now.getMinutes())}${sec} ${h < 12 ? "AM" : "PM"}`);
  }
  const date = settings.showDate ? L(`${now.getMonth() + 1}/${now.getDate()} 週${"日一二三四五六"[now.getDay()]}  `, `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][now.getDay()]} ${now.getMonth() + 1}/${now.getDate()}  `) : "";
  return ` ${date}${time} `;
}

function drawTaskbar(t: Theme) {
  const y = rows - 1;
  const bg = mix(t.statusBg, "#000000", 0.15);
  const fg = hx(t.statusFg);
  scr.fill(0, y, cols, 1, fg, bg);
  taskHits = [];

  // 開始按鈕
  const start = " ◆ RunOS ";
  const startBg = menuOpen ? mix(t.accent, "#ffffff", 0.2) : hx(t.accent);
  let x = scr.text(0, y, start, hx(t.accentFg), startBg, F_BOLD);
  taskHits.push({ x0: 0, x1: x, act: () => (menuOpen ? (menuOpen = false) : openMenu()) });
  x += 1;

  // 時鐘
  const clock = clockText();
  const clockX = cols - strW(clock);
  scr.text(clockX, y, clock, fg, bg);

  // 視窗按鈕
  for (const w of windows) {
    const isActive = w === active && !w.minimized;
    const label = ` ${w.minimized ? "▫" : "▣"} ${fit(w.title, 22)} `;
    const lw = strW(label);
    if (x + lw > clockX - 1) break;
    const bbg = isActive ? hx(t.tabActiveBg) : bg;
    const bfg = isActive ? hx(t.tabActiveFg) : w.minimized ? hx(t.hint) : fg;
    const x0 = x;
    x = scr.text(x, y, label, bfg, bbg, isActive ? F_BOLD : 0);
    if (isActive) for (let xx = x0; xx < x; xx++) scr.fl[y * scr.w + xx]! |= F_UNDER;
    taskHits.push({
      x0,
      x1: x,
      act: () => {
        if (w === active && !w.minimized) minimize(w);
        else focusWindow(w);
      },
    });
    x += 1;
  }
}

function drawMenu(t: Theme) {
  if (!menuOpen) return;
  const items = menuItems();
  menuSel = Math.max(0, Math.min(menuSel, items.length - 1));
  if (items[menuSel]?.sep) menuSel = items.findIndex((i) => !i.sep);
  const hint = L(" ↑↓ 選擇  Enter 執行  Esc 關閉 ", " ↑↓ Select  Enter Open  Esc Close ");
  const width = Math.min(cols, Math.max(strW(hint) + 4, ...items.map((i) => strW(i.label) + 4)));
  const height = items.length + 2;
  const x = 0;
  const y = Math.max(0, rows - 1 - height);
  menuRect = { x, y, w: width, h: height };
  menuRowItems = [];

  const bg = hx(t.sideBg);
  const border = hx(t.accent);
  scr.shade(x + width, y + 1, 2, height, 0.55);
  scr.fill(x, y, width, height, hx(t.sideFg), bg);
  // 上框（標題）
  scr.put(x, y, "╭", border, bg);
  for (let xx = x + 1; xx < x + width - 1; xx++) scr.put(xx, y, "─", border, bg);
  scr.put(x + width - 1, y, "╮", border, bg);
  scr.text(x + 2, y, ` RunOS ${VERSION} `, hx(t.accent), bg, F_BOLD);
  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const yy = y + 1 + i;
    scr.put(x, yy, "│", border, bg);
    scr.put(x + width - 1, yy, "│", border, bg);
    menuRowItems[yy] = it;
    if (it.sep) {
      for (let xx = x + 1; xx < x + width - 1; xx++) scr.put(xx, yy, "─", hx(t.border), bg);
      continue;
    }
    const selBg = i === menuSel ? hx(t.sideSel) : bg;
    scr.fill(x + 1, yy, width - 2, 1, hx(t.sideFg), selBg);
    scr.text(x + 2, yy, fit(it.label, width - 4), i === menuSel ? hx(t.tabActiveFg) : hx(t.sideFg), selBg, i === menuSel ? F_BOLD : 0);
  }
  const by = y + height - 1;
  scr.put(x, by, "╰", border, bg);
  for (let xx = x + 1; xx < x + width - 1; xx++) scr.put(xx, by, "─", border, bg);
  scr.put(x + width - 1, by, "╯", border, bg);
  scr.text(x + 2, by, hint, hx(t.hint), bg, 0, x + width - 1);
}

function drawDialog(t: Theme) {
  if (!dialog) return;
  const dlg = dialog;
  const btnLabels = dlg.buttons.map((b) => `  ${b.label}  `);
  const btnRowW = btnLabels.reduce((a, b) => a + strW(b) + 2, 0);
  const width = Math.min(cols - 2, Math.max(36, strW(dlg.title) + 8, btnRowW + 4, ...dlg.lines.map((l) => strW(l) + 6)));
  const height = dlg.lines.length + 5;
  const x = Math.floor((cols - width) / 2);
  const y = Math.max(0, Math.floor((deskH() - height) / 2));
  const bg = hx(t.editorBg);
  const fg = hx(t.editorFg);

  scr.shade(0, 0, cols, deskH(), 0.7); // 背景變暗，表示對話框擋住其他操作
  scr.shade(x + 2, y + height, width - 1, 1, 0.5);
  scr.shade(x + width, y + 1, 2, height, 0.5);
  scr.fill(x, y, width, height, fg, bg);
  scr.fill(x, y, width, 1, hx(t.accentFg), hx(t.accent));
  scr.text(x + 2, y, fit(dlg.title, width - 4), hx(t.accentFg), hx(t.accent), F_BOLD);
  dlg.lines.forEach((l, i) => scr.text(x + 3, y + 2 + i, fit(l, width - 6), fg, bg));

  dialogHits = [];
  let bx = x + width - 2 - btnRowW + 2;
  const byy = y + height - 2;
  btnLabels.forEach((label, i) => {
    const selected = i === dlg.sel;
    const bbg = selected ? hx(t.accent) : hx(t.curLine);
    const bfg = selected ? hx(t.accentFg) : fg;
    const end = scr.text(bx, byy, label, bfg, bbg, selected ? F_BOLD : 0);
    dialogHits.push({ x0: bx, x1: end, y: byy, i });
    bx = end + 2;
  });
}

function render() {
  const t = theme();
  const c = Math.max(20, process.stdout.columns || 80);
  const r = Math.max(8, process.stdout.rows || 24);
  if (c !== cols || r !== rows) {
    cols = c;
    rows = r;
    scr = new Screen(cols, rows);
    lastRows = [];
    fitWindows();
  }
  scr.resetClip();
  if (splash) {
    drawSplash(t);
    return present("");
  }
  drawDesktop(t);
  for (const w of windows) if (!w.minimized) drawWindow(w, t);
  drawTaskbar(t);
  drawSettings(t);
  drawMenu(t);
  drawDialog(t);

  // 游標：交給有焦點的應用程式
  let cursor = "";
  const a = active;
  if (a && !a.minimized && !menuOpen && !dialog && !settingsOpen && a.vt.cursorVisible) {
    const sx = a.x + 1 + a.vt.cx;
    const sy = a.y + 1 + a.vt.cy;
    if (sx >= 0 && sx < cols && sy >= 0 && sy < deskH() && a.vt.cx < a.cw && a.vt.cy < a.ch) {
      cursor = `\x1b[${sy + 1};${sx + 1}H\x1b[${a.vt.cursorStyle} q\x1b[?25h`;
    }
  }
  present(cursor);
}

/** 只輸出和上一個畫面不同的列 */
function present(cursor: string) {
  let out = "\x1b[?25l";
  for (let y = 0; y < rows; y++) {
    const row = scr.serializeRow(y);
    if (row !== lastRows[y]) {
      out += `\x1b[${y + 1};1H` + row;
      lastRows[y] = row;
    }
  }
  process.stdout.write(out + cursor);
}

// ────────────────────────────── 開機畫面 ──────────────────────────────

/** 5×5 點陣字，每個點畫成 2 欄寬的方塊 */
const SPLASH_FONT: Record<string, string[]> = {
  R: ["####.", "#...#", "####.", "#..#.", "#...#"],
  U: ["#...#", "#...#", "#...#", "#...#", ".###."],
  N: ["#...#", "##..#", "#.#.#", "#..##", "#...#"],
  O: [".###.", "#...#", "#...#", "#...#", ".###."],
  S: [".####", "#....", ".###.", "....#", "####."],
  " ": [".", ".", ".", ".", "."],
};
const SPLASH_TEXT = "RUN OS";
const SPLASH_MS = 1600; // 載入動畫的長度
const SPLASH_HOLD_MS = 350; // 100% 之後停留一下
const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

interface Splash {
  start: number;
  step: number;
  label: string;
  appOk: (boolean | null)[]; // null = 還沒檢查
  done: number | null;
}

let splash: Splash | null = null;

/** 每個載入步驟都真的做事：讀設定、確認應用程式找得到 */
const splashSteps: { label: string; run: () => void }[] = [
  {
    label: L("載入設定與佈景主題", "Loading settings and theme"),
    run: () => {
      const i = THEMES.findIndex((t) => t.name === readConfig().theme);
      if (i >= 0) themeIdx = i;
    },
  },
  ...APPS.map((app, i) => ({ label: L(`尋找 ${app.name} ${app.desc}`, `Finding ${app.name} (${app.descEn})`), run: () => void (splash!.appOk[i] = appCommand(app) !== null) })),
  { label: L("準備桌面", "Preparing desktop"), run: () => fitWindows() },
];

function runSplashSteps(upTo: number) {
  const s = splash!;
  while (s.step < upTo) {
    const st = splashSteps[s.step]!;
    s.label = st.label;
    st.run();
    s.step++;
  }
}

function startSplash() {
  splash = { start: Date.now(), step: 0, label: L("啟動中", "Starting"), appOk: APPS.map(() => null), done: null };
  tickSplash();
}

function tickSplash() {
  const s = splash;
  if (!s) return;
  const el = Date.now() - s.start;
  runSplashSteps(Math.min(splashSteps.length, Math.floor(el / (SPLASH_MS / splashSteps.length)) + 1));
  if (el >= SPLASH_MS && s.done === null) {
    s.done = Date.now();
    const missing = APPS.filter((_, i) => !s.appOk[i]).map((a) => a.name);
    s.label = missing.length ? L(`準備就緒（找不到 ${missing.join("、")}）`, `Ready (missing: ${missing.join(", ")})`) : L("準備就緒", "Ready");
  }
  if (s.done !== null && Date.now() - s.done >= SPLASH_HOLD_MS) return endSplash();
  render();
  setTimeout(tickSplash, 33);
}

/** 按任意鍵：把剩下的步驟做完，直接進桌面 */
function skipSplash() {
  if (!splash) return;
  runSplashSteps(splashSteps.length);
  endSplash();
}

function endSplash() {
  splash = null;
  lastRows = [];
  render();
}

const easeInOut = (x: number) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);

function drawSplash(t: Theme) {
  const s = splash!;
  const el = Date.now() - s.start;
  const top = mix(t.editorBg, "#000000", 0.35);
  const bottom = mix(t.editorBg, t.accent, 0.14);
  const bgAt = (y: number) => mix(top, bottom, rows > 1 ? y / (rows - 1) : 0);
  for (let y = 0; y < rows; y++) scr.fill(0, y, cols, 1, bgAt(y), bgAt(y));

  const fade = Math.min(1, el / 450);
  const fg = hx(t.editorFg);

  // 版面：標誌、副標題、進度條、目前步驟、應用程式清單
  const px = cols >= 76 ? 2 : 1; // 每個點的寬度
  const big = cols >= 40 && rows >= 16;
  const logoH = big ? 5 : 1;
  const totalH = logoH + 9;
  const ly = Math.max(0, Math.floor((rows - totalH) / 2) - 1);
  const subY = ly + logoH + 1;
  const barY = subY + 3;
  const labelY = barY + 2;
  const appsY = labelY + 1;

  if (big) {
    const glyphs = [...SPLASH_TEXT].map((c) => SPLASH_FONT[c]!);
    const logoW = glyphs.reduce((a, g) => a + (g[0]!.length + 1) * px, -px);
    const lx = Math.floor((cols - logoW) / 2);
    const sweep = ((el % 1800) / 1800) * (logoW + 40) - 20; // 掃過標誌的光
    // 先畫陰影，再畫字
    for (const pass of [0, 1]) {
      let x = lx;
      for (const g of glyphs) {
        for (let r = 0; r < 5; r++) {
          for (let c = 0; c < g[r]!.length; c++) {
            if (g[r]![c] !== "#") continue;
            const sx = x + c * px;
            const sy = ly + r;
            if (pass === 0) {
              for (let k = 0; k < px; k++) {
                const shadow = mix(bgAt(sy + 1), mix(bgAt(sy + 1), "#000000", 0.5), fade);
                scr.put(sx + k + 1, sy + 1, " ", shadow, shadow);
              }
              continue;
            }
            const base = mix(t.accent, t.ansi[5]!, (sx - lx) / Math.max(1, logoW));
            const shine = Math.max(0, 1 - Math.abs(sx - lx - sweep) / 9);
            const color = mix(bgAt(sy), mix(base, "#ffffff", shine * 0.6), fade);
            for (let k = 0; k < px; k++) scr.put(sx + k, sy, " ", color, color);
          }
        }
        x += (g[0]!.length + 1) * px;
      }
    }
  } else {
    const name = "RunOS";
    scr.text(Math.floor((cols - strW(name)) / 2), ly, name, mix(bgAt(ly), t.accent, fade), bgAt(ly), F_BOLD);
  }

  const center = (y: number, text: string, color: number, fl = 0) => {
    if (y >= 0 && y < rows) scr.text(Math.max(0, Math.floor((cols - strW(text)) / 2)), y, text, color, bgAt(y), fl);
  };
  center(subY, L(`v${VERSION}　·　用 Bun 打造的終端機桌面環境`, `v${VERSION}  ·  A terminal desktop environment built with Bun`), mix(bgAt(subY), fg, 0.6 * fade));

  // 進度條（用 ▏▎▍▌▋▊▉ 讓前緣平滑移動）
  const prog = s.done !== null ? 1 : easeInOut(Math.min(1, el / SPLASH_MS));
  const bw = Math.max(10, Math.min(48, cols - 16));
  const bx = Math.floor((cols - bw) / 2);
  const track = mix(bgAt(barY), fg, 0.12);
  const eighths = Math.round(prog * bw * 8);
  for (let i = 0; i < bw; i++) {
    const color = mix(t.accent, t.ansi[6]!, i / Math.max(1, bw - 1));
    const e = eighths - i * 8;
    if (e >= 8) scr.put(bx + i, barY, " ", color, color);
    else if (e > 0) scr.put(bx + i, barY, " ▏▎▍▌▋▊▉"[e]!, color, track);
    else scr.put(bx + i, barY, " ", track, track);
  }
  const pct = `${Math.round(prog * 100)}%`;
  scr.text(bx + bw + 2, barY, pct, mix(bgAt(barY), fg, 0.75), bgAt(barY));

  // 目前步驟
  const spin = s.done !== null ? "✓" : SPINNER[Math.floor(el / 80) % SPINNER.length]!;
  center(labelY, `${spin} ${s.label}`, mix(bgAt(labelY), s.done !== null ? hx(t.ansi[2]!) : fg, 0.8));

  // 應用程式檢查結果
  if (appsY < rows - 1) {
    const parts = APPS.map((a, i) => ({ mark: s.appOk[i] === null ? "○" : s.appOk[i] ? "✓" : "✗", name: a.name, ok: s.appOk[i] }));
    const text = parts.map((p) => `${p.mark} ${p.name}`).join("　");
    let x = Math.max(0, Math.floor((cols - strW(text)) / 2));
    const bg = bgAt(appsY);
    for (const p of parts) {
      const color = p.ok === null ? mix(bg, fg, 0.35) : p.ok ? hx(t.ansi[2]!) : hx(t.ansi[1]!);
      x = scr.text(x, appsY, p.mark + " ", color, bg, F_BOLD);
      x = scr.text(x, appsY, p.name, p.ok === null ? mix(bg, fg, 0.35) : mix(bg, fg, 0.8), bg);
      x = scr.text(x, appsY, "　", fg, bg);
    }
  }

  if (s.done === null && rows >= 12) center(rows - 2, L("按任意鍵略過", "Press any key to skip"), mix(bgAt(rows - 2), fg, 0.35));
}

let renderQueued = false;
function requestRender() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    render();
  }, 12);
}

// ────────────────────────────── 輸入：鍵盤 ──────────────────────────────

/** 給選單、對話框、桌面用的簡單按鍵解析 */
function keysOf(s: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < s.length) {
    const m = /^\x1b\[(\d*)(?:;\d+)?([A-Za-z~])|^\x1bO([A-Za-z])/.exec(s.slice(i, i + 12));
    if (m) {
      const f = m[2] ?? m[3];
      const name = { A: "up", B: "down", C: "right", D: "left", Z: "backtab" }[f!] ?? "other";
      keys.push(name);
      i += m[0].length;
      continue;
    }
    const c = s[i]!;
    if (c === "\x1b") keys.push("esc");
    else if (c === "\r" || c === "\n") keys.push("enter");
    else if (c === "\t") keys.push("tab");
    else if (c === "\x11") keys.push("ctrl-q");
    else if (c === "\x03") keys.push("ctrl-c");
    else if (c.charCodeAt(0) >= 32) keys.push(c.toLowerCase());
    i++;
  }
  return keys;
}

function handleText(s: string) {
  if (dialog) return dialogKeys(s);
  if (settingsOpen) return settingsKeys(s);
  if (menuOpen) return menuKeys(s);
  if (active && !active.minimized) return active.exited ? closeWindow(active) : active.input(s);
  desktopKeys(s);
}

function dialogKeys(s: string) {
  const dlg = dialog!;
  for (const k of keysOf(s)) {
    if (k === "left" || k === "backtab") dlg.sel = (dlg.sel - 1 + dlg.buttons.length) % dlg.buttons.length;
    else if (k === "right" || k === "tab") dlg.sel = (dlg.sel + 1) % dlg.buttons.length;
    else if (k === "enter") return dlg.buttons[dlg.sel]!.action();
    else if (k === "esc" || k === "ctrl-c") return closeDialog();
    else {
      const b = dlg.buttons.find((b) => b.key === k);
      if (b) return b.action();
    }
  }
}

function menuKeys(s: string) {
  const items = menuItems();
  const step = (d: number) => {
    let i = menuSel;
    do i = (i + d + items.length) % items.length;
    while (items[i]?.sep);
    menuSel = i;
  };
  for (const k of keysOf(s)) {
    if (k === "up" || k === "backtab") step(-1);
    else if (k === "down" || k === "tab") step(1);
    else if (k === "enter") return activateMenu(items[menuSel]);
    else if (k === "esc" || k === "ctrl-c") {
      menuOpen = false;
      return;
    }
  }
}

function desktopKeys(s: string) {
  for (const k of keysOf(s)) {
    if (k === "enter") return DESK[Math.max(0, iconSel)]!.open();
    if (k === "tab" && windows.length) return focusWindow(windows[0]!);
    if (k === "ctrl-q") return confirmQuit();
    if (k === "up" || k === "left") iconSel = iconSel < 0 ? 0 : (iconSel - 1 + DESK.length) % DESK.length;
    if (k === "down" || k === "right") iconSel = iconSel < 0 ? 0 : (iconSel + 1) % DESK.length;
    if (k === ",") return openSettings();
  }
}

// ────────────────────────────── 輸入：滑鼠 ──────────────────────────────

/** 把滑鼠事件轉成視窗內座標，送給有開滑鼠模式的應用程式 */
function forwardMouse(win: AppWindow, m: Mouse) {
  const vt = win.vt;
  if (!vt.mouseMode) return;
  if (m.b & 32 && vt.mouseMode < 1002) return;
  const lx = Math.max(0, Math.min(win.cw - 1, m.x - win.x - 1));
  const ly = Math.max(0, Math.min(win.ch - 1, m.y - win.y - 1));
  if (vt.mouseSgr) win.send(`\x1b[<${m.b};${lx + 1};${ly + 1}${m.release ? "m" : "M"}`);
  else if (lx < 222 && ly < 222) win.send("\x1b[M" + String.fromCharCode(32 + (m.release ? 3 : m.b), 33 + lx, 33 + ly));
}

function isDoubleClick(x: number, y: number) {
  const now = Date.now();
  const dbl = now - lastClick.t < settings.dblClick && Math.abs(x - lastClick.x) <= 1 && y === lastClick.y;
  lastClick = dbl ? { t: 0, x: -1, y: -1 } : { t: now, x, y };
  return dbl;
}

function dragMove(m: Mouse) {
  const d = drag!;
  const win = d.win;
  if (d.kind === "app") return forwardMouse(win, m);
  if (d.kind === "move") {
    if (win.maximized) {
      // 拖曳最大化的視窗：先還原大小，標題列跟著滑鼠
      toggleMax(win);
      d.dx = Math.min(d.dx, win.w - 12);
    }
    win.x = Math.max(-(win.w - 8), Math.min(cols - 8, m.x - d.dx));
    win.y = Math.max(0, Math.min(deskH() - 1, m.y - d.dy));
  } else {
    win.w = Math.max(MIN_W, Math.min(cols - win.x, m.x - win.x + 1));
    win.h = Math.max(MIN_H, Math.min(deskH() - win.y, m.y - win.y + 1));
    win.applySize();
  }
}

function handleMouse(m: Mouse) {
  const { x, y } = m;
  const wheel = (m.b & 64) !== 0;
  const motion = (m.b & 32) !== 0;
  const button = m.b & 3;

  if (motion) {
    if (drag) dragMove(m);
    return;
  }
  if (m.release) {
    if (drag?.kind === "app") forwardMouse(drag.win, m);
    drag = null;
    return;
  }

  if (dialog) {
    const hit = dialogHits.find((h) => h.y === y && x >= h.x0 && x < h.x1);
    if (hit && !wheel) dialog.buttons[hit.i]!.action();
    return;
  }
  if (settingsOpen) return settingsMouse(m);
  if (menuOpen && !wheel) {
    const inMenu = x >= menuRect.x && x < menuRect.x + menuRect.w && y >= menuRect.y && y < menuRect.y + menuRect.h;
    if (inMenu) {
      const it = menuRowItems[y];
      if (it && !it.sep) activateMenu(it);
      return;
    }
    if (y === rows - 1) {
      const hit = taskHits.find((h) => x >= h.x0 && x < h.x1);
      if (hit === taskHits[0]) {
        menuOpen = false;
        return;
      }
    }
    menuOpen = false;
  }
  if (y === rows - 1) {
    if (wheel || button !== 0) return;
    taskHits.find((h) => x >= h.x0 && x < h.x1)?.act();
    return;
  }

  const win = topWindowAt(x, y);
  if (!win) {
    if (wheel || button !== 0) return;
    focusWindow(null);
    const hit = DESK.findIndex((_, i) => x >= iconX(i) - 1 && x < iconX(i) - 1 + ICON.w && y >= iconY(i) && y < iconY(i) + ICON.h);
    iconSel = hit;
    if (hit >= 0 && isDoubleClick(x, y)) DESK[hit]!.open();
    return;
  }

  const lx = x - win.x;
  const ly = y - win.y;
  const inContent = lx >= 1 && lx < win.w - 1 && ly >= 1 && ly < win.h - 1;
  if (wheel) {
    if (inContent) forwardMouse(win, m);
    return;
  }
  focusWindow(win);

  if (ly === 0 && button === 0) {
    const bx = lx - (win.w - 10);
    if (bx >= 0 && bx < 3) return minimize(win);
    if (bx >= 3 && bx < 6) return toggleMax(win);
    if (bx >= 6 && bx < 9) return askClose(win);
    if (isDoubleClick(x, y)) return toggleMax(win);
    drag = { kind: "move", win, dx: lx, dy: 0 };
    return;
  }
  if (button === 0 && !win.maximized && ly === win.h - 1 && lx >= win.w - 2) {
    drag = { kind: "resize", win, dx: 0, dy: 0 };
    return;
  }
  if (inContent) {
    forwardMouse(win, m);
    if (win.vt.mouseMode) drag = { kind: "app", win, dx: 0, dy: 0 };
  }
}

/** 處理一段輸入：滑鼠和 Ctrl-] 由桌面處理，其他按鍵交給有焦點的視窗 */
function processInput(s: string) {
  const re = /\x1b\[<(\d+);(\d+);(\d+)([Mm])|\x1d/g;
  let m: RegExpExecArray | null;
  let last = 0;
  while ((m = re.exec(s))) {
    if (m.index > last) handleText(s.slice(last, m.index));
    last = re.lastIndex;
    if (m[0] === "\x1d") {
      if (dialog) continue;
      settingsOpen = false;
      if (menuOpen) menuOpen = false;
      else openMenu();
    } else handleMouse({ b: Number(m[1]), x: Number(m[2]) - 1, y: Number(m[3]) - 1, release: m[4] === "m" });
  }
  if (last < s.length) handleText(s.slice(last));
}

// ────────────────────────────── 啟動與結束 ──────────────────────────────

function restoreTerminal() {
  process.stdout.write("\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[0 q\x1b[0m\x1b[?1049l\x1b[?25h");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
}

function quit(): never {
  for (const w of windows) w.kill();
  restoreTerminal();
  process.exit(0);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(L("RunOS 需要在終端機中執行", "RunOS must be run in a terminal"));
  process.exit(1);
}

process.on("uncaughtException", (e) => {
  for (const w of windows) w.kill();
  restoreTerminal();
  console.error(e);
  process.exit(1);
});
process.on("SIGTERM", quit);
process.on("SIGHUP", quit);

// 替代畫面 + bracketed paste + 滑鼠（點擊、拖曳、SGR 編碼）
function setupTerminal() {
  process.stdout.write("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[2J");
  process.stdin.setRawMode(true);
}
setupTerminal();
process.stdin.resume();

const decoder = new TextDecoder();
process.stdin.on("data", (buf: Buffer) => {
  const text = decoder.decode(buf, { stream: true });
  if (splash) return skipSplash(); // 開機畫面：任何按鍵或點擊都直接進桌面
  processInput(text);
  render();
});
process.stdout.on("resize", () => {
  lastRows = [];
  render();
});
let lastClock = "";
setInterval(() => {
  // 時鐘文字變了才重畫（顯示秒數時每秒一次）
  const c = clockText();
  if (c !== lastClock) {
    lastClock = c;
    requestRender();
  }
}, 1000);
loadWallpaper();
setInterval(() => {
  if (loadWallpaper()) requestRender(); // RunAscii 換了桌布就馬上更新
}, 1000);

iconSel = 0;
const noSplash = process.argv.includes("--no-splash") || process.env.RUNOS_NO_SPLASH === "1" || !settings.splash;
if (noSplash) render();
else startSplash();
