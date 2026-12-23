#!/usr/bin/env bun
/**
 * RunTerm — 用 Bun 寫的終端機，可以管理 shell 腳本
 *
 * 用法：RunTerm [資料夾]      （省略時用目前資料夾）
 *
 * 左邊是腳本清單，分成「我的腳本」（~/.config/runos/scripts）和「目前資料夾」；右邊是多分頁終端機。
 *
 * 焦點   Ctrl-\ 在清單和終端機之間切換（清單裡也可以按 Tab）
 * 清單   Enter 執行  a 加參數執行  e 編輯（RunCode）  v 預覽  n 新增  r 改名  d 刪除（丟到垃圾桶）
 *        c 複製到另一區  x 切換執行權限（macOS / Linux）
 * 分頁   t 新的 shell  w 關閉分頁  ← → 或 1–9 切換
 * 其他   ? 說明  q / Ctrl-Q 離開   滑鼠：點選、雙擊執行、點分頁、點 ✕ 關閉、滾輪捲動
 *
 * 腳本   macOS / Linux：.sh .bash .zsh .fish .command，裝了 PowerShell 也能執行 .ps1
 *        Windows：.cmd .bat .ps1，裝了 Git for Windows 也能執行 .sh .bash
 */
import { accessSync, chmodSync, constants, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { allInOneCommand } from "../RunCode/allinone";
import { appsDir, findApps, parseMeta, readHead } from "../RunCode/apps";
import { IS_WIN, canTrash, moveToTrash } from "../RunCode/clipboard";
import { isEn, L as tr } from "../RunCode/i18n";
import { detectSyntax, highlightLine, hlColor } from "../RunCode/syntax";
import { TerminalPanel, renderCells } from "../RunCode/terminal";
import { BG, FG, THEMES, type Theme } from "../RunCode/themes";

const VERSION = "0.1.0";
const DOUBLE_CLICK_MS = 450;
const MESSAGE_MS = 5000;
const LIB = join(homedir(), ".config", "runos", "scripts");
const EXTS = IS_WIN ? [".cmd", ".bat", ".ps1", ".sh", ".bash"] : [".sh", ".bash", ".zsh", ".fish", ".command", ".ps1"];
const DEFAULT_EXT = IS_WIN ? ".cmd" : ".sh";

// ────────────────────────────── 佈景主題與文字工具 ──────────────────────────────

function readTheme(): Theme {
  try {
    const name = JSON.parse(readFileSync(join(homedir(), ".config", "runcode", "config.json"), "utf8")).theme;
    return THEMES.find((t) => t.name === name) ?? THEMES[0]!;
  } catch {
    return THEMES[0]!;
  }
}
let theme = readTheme();

const strW = (s: string) => Bun.stringWidth(s);
/** 檔名和腳本內容可能有控制字元，不能直接印到畫面上 */
const clean = (s: string) => s.replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f]/g, "·");

function cut(s: string, width: number) {
  if (strW(s) <= width) return s;
  let out = "";
  let w = 0;
  for (const ch of s) {
    w += strW(ch);
    if (w > width) break;
    out += ch;
  }
  return out;
}
const ell = (s: string, width: number) => (strW(s) <= width ? s : width <= 0 ? "" : cut(s, width - 1) + "…");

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
  pad(bg: string | number) {
    if (this.w < this.width) this.s += "\x1b[0m" + BG(bg) + " ".repeat(this.width - this.w);
    this.w = this.width;
    return this.s + "\x1b[0m";
  }
}

// ────────────────────────────── 腳本清單 ──────────────────────────────

interface Script {
  name: string;
  path: string;
  dir: string;
  size: number;
  mtime: Date;
  exec: boolean;
}
type Item = { kind: "head"; dir: string; count: number } | { kind: "script"; script: Script };

let cwd = process.cwd();
let items: Item[] = [];
let sel = 0;
let top = 0;

const dirLabel = (dir: string) => (dir === LIB ? tr("我的腳本", "My scripts") : tr("目前資料夾", "This folder"));
const keyOf = (it: Item | undefined) => (!it ? "" : it.kind === "head" ? it.dir : it.script.path);

function canExec(p: string) {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readScripts(dir: string): Script[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: Script[] = [];
  for (const name of names) {
    if (!EXTS.includes(extname(name).toLowerCase())) continue;
    const path = join(dir, name);
    try {
      const st = statSync(path);
      if (st.isFile()) out.push({ name, path, dir, size: st.size, mtime: st.mtime, exec: canExec(path) });
    } catch {}
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** 重新讀清單；盡量停在原本（或指定）的項目上 */
function refresh(select = keyOf(items[sel])) {
  items = [];
  for (const dir of new Set([LIB, cwd])) {
    const list = readScripts(dir);
    items.push({ kind: "head", dir, count: list.length }, ...list.map((script) => ({ kind: "script" as const, script })));
  }
  const i = items.findIndex((it) => keyOf(it) === select);
  sel = i >= 0 ? i : Math.max(0, Math.min(sel, items.length - 1));
}

const current = () => {
  const it = items[sel];
  return it?.kind === "script" ? it.script : null;
};
const currentDir = () => {
  const it = items[sel];
  return !it ? LIB : it.kind === "head" ? it.dir : it.script.dir;
};

// ────────────────────────────── 執行 ──────────────────────────────

const which = (...names: string[]) => {
  for (const n of names) {
    const p = Bun.which(n);
    if (p) return p;
  }
  return null;
};

/** Git for Windows 的 bash（不用 System32 的 bash.exe：那是 WSL，看不懂 C:\ 路徑） */
function gitBash(): string | null {
  const git = Bun.which("git");
  const roots = [git && join(dirname(git), ".."), process.env.ProgramFiles && join(process.env.ProgramFiles, "Git")];
  for (const r of roots) if (r && existsSync(join(r, "bin", "bash.exe"))) return join(r, "bin", "bash.exe");
  return null;
}

/** 執行腳本的指令；缺少直譯器時回傳它的名稱 */
function scriptCommand(path: string, args: string[]): string[] | string {
  const ext = extname(path).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") return [process.env.ComSpec ?? "cmd.exe", "/d", "/c", path, ...args];
  if (ext === ".ps1") {
    const ps = which("pwsh", ...(IS_WIN ? ["powershell"] : []));
    // Windows 預設禁止執行腳本；RemoteSigned 只放行本機的，從網路下載的仍會擋
    return ps ? [ps, "-NoLogo", ...(IS_WIN ? ["-ExecutionPolicy", "RemoteSigned"] : []), "-File", path, ...args] : "PowerShell (pwsh)";
  }
  if (IS_WIN) {
    const bash = gitBash();
    return bash ? [bash, path, ...args] : "Git for Windows (bash)";
  }
  if (canExec(path) && readHead(path).startsWith("#!")) return [path, ...args];
  const want = ext === ".zsh" ? "zsh" : ext === ".fish" ? "fish" : "bash";
  const sh = Bun.which(want) ?? (want === "bash" ? "/bin/sh" : null);
  return sh ? [sh, path, ...args] : want;
}

function shellCommand(): string[] {
  if (IS_WIN) return [which("pwsh", "powershell") ?? process.env.ComSpec ?? "cmd.exe"];
  return [process.env.SHELL || which("zsh", "bash") || "/bin/sh", "-l"];
}

interface Tab {
  id: number;
  title: string;
  script: string | null; // 腳本路徑；null 代表 shell
  panel: TerminalPanel;
}
let tabs: Tab[] = [];
let cur = 0;
let tabSeq = 0;
let focus: "list" | "term" = "list";
let preview = false;
let previewTop = 0;

const tab = () => tabs[cur];

function openTab(title: string, script: string | null, cmd: string[]) {
  const id = ++tabSeq;
  const panel = new TerminalPanel(
    cwd,
    () => {
      // shell 自己結束（exit）就關掉分頁；腳本結束後留著讓人看輸出
      if (script === null && panel.exited) closeTab(id);
      requestRender();
    },
    { cmd, program: "RunTerm" },
  );
  const g = layout();
  try {
    panel.start(g.tw, g.th);
  } catch (e) {
    panel.kill();
    // 舊版 Windows 沒有 ConPTY：改用整個畫面執行
    if (IS_WIN) return runForeground(cmd, true);
    return setMessage(tr(`無法執行：${(e as Error).message}`, `Can't run: ${(e as Error).message}`));
  }
  // 同一個腳本上次執行完的分頁不用留著
  if (script) tabs = tabs.filter((x) => x.script !== script || !x.panel.exited);
  tabs.push({ id, title, script, panel });
  cur = tabs.length - 1;
  preview = false;
  focus = "term";
}

function closeTab(id: number) {
  const i = tabs.findIndex((x) => x.id === id);
  if (i < 0) return;
  const [x] = tabs.splice(i, 1);
  x!.panel.kill();
  if (cur > i || cur >= tabs.length) cur = Math.max(0, cur - 1);
  if (!tabs.length) focus = "list";
}

/** 分頁裡有沒有執行中的程式（閒置的 shell 不算） */
function busy(x: Tab) {
  if (x.panel.exited) return false;
  if (x.script) return true;
  if (IS_WIN) return true; // 沒有便宜的方法可以查，一律詢問
  try {
    return Bun.spawnSync(["pgrep", "-P", String(x.panel.proc!.pid)], { stderr: "ignore" }).exitCode === 0;
  } catch {
    return true;
  }
}

function askCloseTab(x: Tab | undefined) {
  if (!x) return;
  if (!busy(x)) return closeTab(x.id);
  confirm = { text: tr(`「${x.title}」還在執行，確定要結束並關閉嗎？`, `"${x.title}" is still running. Stop it and close?`), yes: () => closeTab(x.id) };
}

function askQuit() {
  const n = tabs.filter(busy).length;
  if (!n) return quit();
  confirm = { text: tr(`還有 ${n} 個分頁在執行，確定要全部結束並離開嗎？`, `${n} tab(s) still running. Stop them and quit?`), yes: quit };
}

function run(s: Script, args: string[] = []) {
  const cmd = scriptCommand(s.path, args);
  if (typeof cmd === "string") return setMessage(tr(`無法執行 ${s.name}：找不到 ${cmd}`, `Can't run ${s.name}: ${cmd} not found`));
  openTab(s.name, s.path, cmd);
}

const newShell = () => {
  const cmd = shellCommand();
  openTab(basename(cmd[0]!).replace(/\.exe$/i, ""), null, cmd);
};

/** 拆開參數，支援單引號、雙引號；只在引號外和雙引號裡處理 \ 跳脫（Windows 的 \ 是路徑，不處理） */
function splitArgs(s: string): string[] {
  const out: string[] = [];
  let word: string | null = null;
  let q = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (!IS_WIN && c === "\\" && q !== "'" && i + 1 < s.length) word = (word ?? "") + s[++i]!;
    else if (q) {
      if (c === q) q = "";
      else word += c;
    } else if (c === '"' || (c === "'" && !IS_WIN)) {
      q = c;
      word ??= "";
    } else if (/\s/.test(c)) {
      if (word !== null) out.push(word);
      word = null;
    } else word = (word ?? "") + c;
  }
  if (word !== null) out.push(word);
  return out;
}

/** 暫時離開 RunTerm，用整個畫面執行另一個程式，結束後回來 */
function runForeground(cmd: string[], hold = false) {
  restoreTerminal();
  process.stdin.pause();
  try {
    Bun.spawnSync(cmd, { cwd, stdio: ["inherit", "inherit", "inherit"] });
    if (hold) Bun.spawnSync([process.env.ComSpec ?? "cmd.exe", "/d", "/c", "pause"], { stdio: ["inherit", "inherit", "inherit"] });
  } catch (e) {
    setMessage(tr(`無法執行：${(e as Error).message}`, `Can't run: ${(e as Error).message}`));
  }
  process.stdin.resume();
  setupTerminal();
  theme = readTheme();
  refresh();
}

function edit(path: string) {
  let cmd = allInOneCommand("RunCode");
  const here = appsDir(import.meta.dir);
  for (const d of [here, join(here, "..")]) cmd ??= findApps(d).find((a) => a.name === "RunCode")?.cmd ?? null;
  runForeground([...(cmd ?? [process.env.EDITOR || (IS_WIN ? "notepad.exe" : (which("nano") ?? "vi"))]), path]);
}

// ────────────────────────────── 管理腳本 ──────────────────────────────

interface Prompt {
  label: string;
  value: string;
  ok: (v: string) => void;
}
let prompt: Prompt | null = null;
let confirm: { text: string; yes: () => void } | null = null;
let helpOpen = false;
let message = "";
let messageTime = 0;

function setMessage(s: string) {
  message = s;
  messageTime = Date.now();
  setTimeout(requestRender, MESSAGE_MS + 50);
}

/** 檢查檔名並補上副檔名；有問題就顯示訊息並回傳 null */
function scriptName(v: string, ext: string): string | null {
  const name = v.trim();
  if (!name) return null;
  if (/[\\/:*?"<>|\x00-\x1f]/.test(name) || name.startsWith(".")) {
    setMessage(tr("檔名不能以 . 開頭，也不能有 \\ / : * ? \" < > |", 'Names can\'t start with . or contain \\ / : * ? " < > |'));
    return null;
  }
  return EXTS.includes(extname(name).toLowerCase()) ? name : name + ext;
}

const failed = (e: unknown) => setMessage(tr(`失敗：${(e as Error).message}`, `Failed: ${(e as Error).message}`));
const existsMsg = (name: string) => setMessage(tr(`已經有 ${name} 了`, `${name} already exists`));

function template(name: string) {
  const ext = extname(name).toLowerCase();
  const title = basename(name, extname(name));
  if (ext === ".cmd" || ext === ".bat") return `@echo off\r\n:: @desc ${title}\r\n\r\necho Hello from ${name}\r\n`;
  if (ext === ".ps1") return `# @desc ${title}\n\nWrite-Output "Hello from ${name}"\n`;
  const sh = ext === ".zsh" ? "zsh" : ext === ".fish" ? "fish" : "bash";
  return `#!/usr/bin/env ${sh}\n# @desc ${title}\n\necho "Hello from ${name.replace(/["$`\\]/g, "\\$&")}"\n`;
}

function createScript() {
  const dir = currentDir();
  prompt = {
    label: tr(`在「${dirLabel(dir)}」新增腳本：`, `New script in "${dirLabel(dir)}": `),
    value: "",
    ok: (v) => {
      const name = scriptName(v, DEFAULT_EXT);
      if (!name) return;
      const path = join(dir, name);
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(path, template(name), { flag: "wx", mode: 0o755 });
      } catch (e) {
        return (e as { code?: string }).code === "EEXIST" ? existsMsg(name) : failed(e);
      }
      edit(path);
      refresh(path);
    },
  };
}

function renameScript(s: Script) {
  prompt = {
    label: tr("新檔名：", "Rename to: "),
    value: s.name,
    ok: (v) => {
      const name = scriptName(v, extname(s.name));
      if (!name || name === s.name) return;
      const path = join(s.dir, name);
      // 只改大小寫時，不分大小寫的檔案系統會說檔案已經存在
      if (existsSync(path) && name.toLowerCase() !== s.name.toLowerCase()) return existsMsg(name);
      try {
        renameSync(s.path, path);
      } catch (e) {
        return failed(e);
      }
      refresh(path);
    },
  };
}

function deleteScript(s: Script) {
  const trash = canTrash();
  confirm = {
    text: trash ? tr(`把 ${s.name} 丟到垃圾桶？`, `Move ${s.name} to the trash?`) : tr(`永久刪除 ${s.name}？（這台電腦沒有垃圾桶）`, `Permanently delete ${s.name}? (no trash available)`),
    yes: () => {
      try {
        if (!trash) rmSync(s.path);
        else if (!moveToTrash(s.path)) return setMessage(tr("無法丟到垃圾桶，檔案沒有刪除", "Couldn't move it to the trash; nothing was deleted"));
      } catch (e) {
        return failed(e);
      }
      refresh();
      setMessage(tr(`已刪除 ${s.name}`, `Deleted ${s.name}`));
    },
  };
}

function copyScript(s: Script) {
  const dir = s.dir === LIB ? cwd : LIB;
  if (dir === s.dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    copyFileSync(s.path, join(dir, s.name), constants.COPYFILE_EXCL);
  } catch (e) {
    return (e as { code?: string }).code === "EEXIST" ? existsMsg(s.name) : failed(e);
  }
  refresh();
  setMessage(tr(`已複製到「${dirLabel(dir)}」`, `Copied to "${dirLabel(dir)}"`));
}

function toggleExec(s: Script) {
  if (IS_WIN) return setMessage(tr("Windows 沒有執行權限的設定", "Windows has no executable permission"));
  try {
    const mode = statSync(s.path).mode & 0o777;
    chmodSync(s.path, s.exec ? mode & ~0o111 : mode | 0o111);
  } catch (e) {
    return failed(e);
  }
  refresh();
  setMessage(s.exec ? tr("已拿掉執行權限（在這裡仍然可以執行）", "No longer executable (still runs from here)") : tr("已加上執行權限", "Now executable"));
}

// ────────────────────────────── 畫面 ──────────────────────────────

const INFO_H = 5;

function layout() {
  const W = Math.max(20, process.stdout.columns || 80);
  const H = Math.max(6, process.stdout.rows || 24);
  // 太窄時一次只顯示一邊
  const narrow = W < 56;
  const sw = narrow ? (focus === "list" && !preview ? W : 0) : Math.min(36, Math.max(24, Math.floor(W * 0.28)));
  const tx = sw ? sw + 1 : 0;
  const infoH = H >= 16 ? INFO_H : 0;
  return { W, H, sw, tx, tw: Math.max(10, narrow ? W : W - tx), th: H - 3, listH: H - 2 - infoH, infoH };
}

let tabHits: { x0: number; x1: number; close: number; i: number }[] = [];

function sideRows(g: ReturnType<typeof layout>, t: Theme): string[] {
  const rows: string[] = [];
  if (sel < top) top = sel;
  if (sel >= top + g.listH) top = sel - g.listH + 1;
  top = Math.max(0, Math.min(top, items.length - g.listH));
  for (let i = 0; i < g.listH; i++) {
    const it = items[top + i];
    const on = top + i === sel;
    const bg = on ? (focus === "list" ? t.sideSel : t.sideSelDim) : t.sideBg;
    const r = new Row(g.sw);
    if (it?.kind === "head") r.add(` ▾ ${dirLabel(it.dir)}`, t.sideTitle, bg, true).add(` ${it.count || tr("（空，按 n 新增）", "(empty, press n)")}`, t.hint, bg);
    else if (it) {
      const running = tabs.some((x) => x.script === it.script.path && !x.panel.exited);
      r.add(running ? "  ● " : "    ", t.ansi[2]!, bg).add(ell(clean(it.script.name), g.sw - 5), t.sideFg, bg, on);
    }
    rows.push(r.pad(bg));
  }
  if (g.infoH) {
    const s = current();
    const lines: [string, string][] = [];
    if (s) {
      const meta = parseMeta(readHead(s.path));
      const desc = isEn() ? meta["desc-en"] ?? meta.desc : meta.desc ?? meta["desc-en"];
      const two = (n: number) => String(n).padStart(2, "0");
      const d = s.mtime;
      lines.push(
        [desc ?? tr("（沒有說明：加上 # @desc）", "(no description: add # @desc)"), desc ? t.sideFg : t.hint],
        [`${s.size < 1024 ? s.size + " B" : (s.size / 1024).toFixed(1) + " KB"}${IS_WIN ? "" : s.exec ? tr("  可執行", "  executable") : tr("  無執行權限", "  not executable")}`, t.hint],
        [`${d.getFullYear()}/${two(d.getMonth() + 1)}/${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`, t.hint],
        [s.dir.replace(homedir(), "~"), t.hint],
      );
    } else lines.push([currentDir().replace(homedir(), "~"), t.hint], [tr("Enter / n 在這裡新增腳本", "Enter / n: new script here"), t.hint]);
    rows.push(new Row(g.sw).add("─".repeat(g.sw), t.border, t.sideBg).pad(t.sideBg));
    for (let i = 0; i < g.infoH - 1; i++) {
      const l = lines[i];
      rows.push((l ? new Row(g.sw).add(" " + ell(clean(l[0]), g.sw - 2), l[1], t.sideBg) : new Row(g.sw)).pad(t.sideBg));
    }
  }
  return rows;
}

function tabRow(g: ReturnType<typeof layout>, t: Theme): string {
  tabHits = [];
  const r = new Row(g.tw);
  const s = current();
  if (preview && s) return r.add(tr(" 預覽 ", " Preview "), t.accentFg, t.accent, true).add(` ${clean(s.name)}`, t.tabActiveFg, t.tabBg).pad(t.tabBg);
  // 從目前的分頁往左盡量多放，確保目前的分頁看得到
  const label = (x: Tab, i: number) => ` ${i + 1} ${ell(clean(x.title), 18)}${x.panel.exited ? " ■" : ""} `;
  let first = cur;
  let used = tabs[cur] ? strW(label(tabs[cur]!, cur)) + 2 : 0;
  while (first > 0 && used + strW(label(tabs[first - 1]!, first - 1)) + 2 <= g.tw) used += strW(label(tabs[--first]!, first)) + 2;
  for (let i = first; i < tabs.length && r.w < g.tw; i++) {
    const on = i === cur;
    const bg = on ? (focus === "term" ? t.accent : t.tabActiveBg) : t.tabBg;
    const fg = on ? (focus === "term" ? t.accentFg : t.tabActiveFg) : t.tabFg;
    const x0 = g.tx + r.w;
    r.add(label(tabs[i]!, i), fg, bg, on);
    const close = g.tx + r.w;
    r.add("✕ ", fg, bg);
    tabHits.push({ x0, x1: g.tx + r.w, close, i });
  }
  return r.pad(t.tabBg);
}

function previewRows(g: ReturnType<typeof layout>, t: Theme, s: Script): string[] {
  let text = "";
  try {
    text = s.size > 512 * 1024 ? tr("（檔案太大，無法預覽）", "(too large to preview)") : readFileSync(s.path, "utf8");
  } catch (e) {
    text = (e as Error).message;
  }
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  previewTop = Math.max(0, Math.min(previewTop, lines.length - g.th));
  const syn = detectSyntax(s.path, lines[0]);
  const numW = String(lines.length).length;
  const rows: string[] = [];
  let state = 0;
  for (let i = 0; i < lines.length && rows.length < g.th; i++) {
    const raw = clean(lines[i]!);
    const res = highlightLine(raw, syn, state);
    state = res.state;
    if (i < previewTop) continue;
    const r = new Row(g.tw).add(` ${String(i + 1).padStart(numW)} `, t.gutter, t.editorBg);
    for (let j = 0; j < raw.length && r.w < g.tw; ) {
      let k = j;
      while (k < raw.length && res.hl[k] === res.hl[j]) k++;
      r.add(raw.slice(j, k), hlColor(res.hl[j]!, t), t.editorBg);
      j = k;
    }
    rows.push(r.pad(t.editorBg));
  }
  while (rows.length < g.th) rows.push(new Row(g.tw).pad(t.editorBg));
  return rows;
}

const HELP: [string, string][] = [
  ["Ctrl-\\", tr("在清單和終端機之間切換焦點", "Switch between list and terminal")],
  ["Enter / a", tr("執行腳本／加參數執行", "Run script / run with arguments")],
  ["e / v", tr("用 RunCode 編輯／預覽內容", "Edit in RunCode / preview")],
  ["n", tr("新增腳本（在游標所在的區）", "New script (in the selected section)")],
  ["r / d", tr("改名／刪除（丟到垃圾桶）", "Rename / delete (to trash)")],
  ["c", tr("複製到另一區", "Copy to the other section")],
  ["x", tr("切換執行權限（macOS / Linux）", "Toggle executable (macOS / Linux)")],
  ["t / w", tr("開新的 shell／關閉分頁", "New shell / close tab")],
  ["← → 1–9", tr("切換分頁", "Switch tabs")],
  ["q / Ctrl-Q", tr("離開 RunTerm", "Quit RunTerm")],
];

function infoRows(g: ReturnType<typeof layout>, t: Theme): string[] {
  const head = helpOpen ? tr("快捷鍵（按任意鍵關閉）", "Shortcuts (any key closes)") : tr("還沒有開啟的終端機", "No terminal open");
  const pad = Math.max(0, Math.floor((g.th - HELP.length - 2) / 2));
  return Array.from({ length: g.th }, (_, i) => {
    const r = new Row(g.tw);
    const h = HELP[i - pad - 2];
    if (i === pad) r.add(`   RunTerm ${VERSION}  `, t.accent, t.termBg, true).add(head, t.hint, t.termBg);
    else if (h) r.add("   " + h[0].padEnd(12), t.accent, t.termBg).add(h[1], t.termFg, t.termBg);
    return r.pad(t.termBg);
  });
}

function bottomRow(g: ReturnType<typeof layout>, t: Theme): { s: string; cx: number | null } {
  const r = new Row(g.W);
  if (confirm) return { s: r.add(" " + clean(confirm.text), t.msgFg, t.msgBg, true).add(tr("  y 確定  n 取消", "  y yes  n no"), t.hint, t.msgBg).pad(t.msgBg), cx: null };
  if (prompt) {
    r.add(" " + clean(prompt.label), t.msgFg, t.msgBg, true);
    // 太長時顯示尾端
    let v = clean(prompt.value);
    while (v && strW(v) > g.W - r.w - 1) v = [...v].slice(1).join("");
    r.add(v, t.msgFg, t.msgBg);
    const cx = r.w;
    return { s: r.add(tr("   Enter 確定  Esc 取消", "   Enter OK  Esc cancel"), t.hint, t.msgBg).pad(t.msgBg), cx };
  }
  if (message && Date.now() - messageTime < MESSAGE_MS) return { s: r.add(" " + clean(message), t.msgFg, t.msgBg).pad(t.msgBg), cx: null };
  const x = tab();
  const hint =
    focus === "term"
      ? x?.panel.exited
        ? tr(" Enter 重新執行  Esc 關閉分頁  Ctrl-\\ 回到清單", " Enter run again  Esc close tab  Ctrl-\\ back to list")
        : tr(" Ctrl-\\ 回到清單  Ctrl-Q 離開  滑鼠滾輪捲動歷史", " Ctrl-\\ back to list  Ctrl-Q quit  wheel scrolls history")
      : tr(" Enter 執行  a 加參數  e 編輯  v 預覽  n 新增  r 改名  d 刪除  c 複製  t Shell  w 關分頁  ? 說明", " Enter run  a args  e edit  v preview  n new  r rename  d delete  c copy  t shell  w close  ? help");
  return { s: r.add(hint, t.hint, t.msgBg).pad(t.msgBg), cx: null };
}

function render() {
  const g = layout();
  const t = theme;
  const x = tab();
  if (g.W - g.tx >= 10) for (const y of tabs) y.panel.resize(g.tw, g.th);
  const s = current();
  const side = g.sw ? sideRows(g, t) : [];
  const showRight = g.tx < g.W;
  const showTerm = !helpOpen && !(preview && s) && !!x;
  const right = !showRight || showTerm ? null : helpOpen || !(preview && s) ? infoRows(g, t) : previewRows(g, t, s);

  let out = "\x1b[?25l\x1b[1;1H";
  out += new Row(g.W).add(" RunTerm ", t.accentFg, t.accent, true).add(`  ${clean(cwd.replace(homedir(), "~"))}`, t.statusFg, t.statusBg).pad(t.statusBg);
  const tabLine = showRight ? tabRow(g, t) : "";
  for (let i = 0; i < g.H - 2; i++) {
    out += `\x1b[${i + 2};1H`;
    if (g.sw) out += side[i] ?? "";
    if (!showRight) continue;
    if (g.sw) out += BG(t.sideBg) + FG(t.border) + "│";
    if (i === 0) out += tabLine;
    else out += right ? right[i - 1]! : renderCells(x!.panel.rowAt(i - 1), g.tw, t);
  }
  const b = bottomRow(g, t);
  out += `\x1b[${g.H};1H${b.s}`;
  if (b.cx !== null) out += `\x1b[${g.H};${b.cx + 1}H\x1b[6 q\x1b[?25h`;
  else if (!confirm && focus === "term" && showTerm && !x.panel.exited && x.panel.scroll === 0 && x.panel.vt!.cursorVisible)
    out += `\x1b[${3 + x.panel.vt!.cy};${g.tx + x.panel.vt!.cx + 1}H\x1b[2 q\x1b[?25h`;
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

// ────────────────────────────── 輸入 ──────────────────────────────

interface Mouse {
  b: number;
  x: number;
  y: number;
  release: boolean;
}

/** 從 s 開頭取出一個按鍵 */
function nextKey(s: string): { name: string; len: number; mouse?: Mouse } {
  if (s[0] === "\x1b") {
    let m = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(s);
    if (m) return { name: "mouse", len: m[0].length, mouse: { b: +m[1]!, x: +m[2]! - 1, y: +m[3]! - 1, release: m[4] === "m" } };
    m = /^\x1b\[(\d*)(?:;\d+)*([A-Za-z~])/.exec(s) ?? /^\x1bO()([A-Za-z])/.exec(s);
    if (m) {
      const tilde: Record<string, string> = { "1": "home", "3": "delete", "4": "end", "5": "pageup", "6": "pagedown", "7": "home", "8": "end" };
      const letter: Record<string, string> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };
      return { name: (m[2] === "~" ? tilde[m[1]!] : letter[m[2]!]) ?? "unknown", len: m[0].length };
    }
    return { name: "esc", len: 1 };
  }
  const ch = String.fromCodePoint(s.codePointAt(0)!);
  const named: Record<string, string> = { "\r": "enter", "\n": "enter", "\t": "tab", "\x7f": "backspace", "\b": "backspace", "\x1c": "ctrl-\\" };
  return { name: named[ch] ?? (ch < " " ? "ctrl-" + String.fromCharCode(ch.charCodeAt(0) + 96) : ch), len: ch.length };
}

/** 終端機有焦點時按鍵原樣送進去，只攔截 Ctrl-\、Ctrl-Q 和滑鼠；其他時候逐鍵處理 */
function processInput(s: string) {
  while (s) {
    const x = tab();
    if (focus === "term" && x && !prompt && !confirm && !helpOpen) {
      const m = /\x1c|\x11|\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(s);
      const raw = m ? s.slice(0, m.index) : s;
      if (raw) {
        if (x.panel.exited && raw === "\x1b") closeTab(x.id);
        else
          try {
            x.panel.input(raw);
          } catch (e) {
            failed(e); // 例如腳本已經刪掉，不能重新執行
          }
      }
      if (!m) return;
      s = s.slice(m.index + m[0].length);
      if (m[0] === "\x1c") focus = "list";
      else if (m[0] === "\x11") askQuit();
      else handleMouse({ b: +m[1]!, x: +m[2]! - 1, y: +m[3]! - 1, release: m[4] === "m" });
      continue;
    }
    const paste = /^\x1b\[20[01]~/.exec(s);
    if (paste) {
      s = s.slice(paste[0].length);
      continue;
    }
    const k = nextKey(s);
    s = s.slice(k.len);
    if (k.mouse) handleMouse(k.mouse);
    else handleKey(k.name);
  }
}

function handleKey(k: string) {
  if (confirm) {
    const c = confirm;
    if (k === "y" || k === "Y") {
      confirm = null;
      c.yes();
    } else if (k === "n" || k === "N" || k === "esc" || k === "ctrl-c") confirm = null;
    return;
  }
  if (prompt) {
    const p = prompt;
    if (k === "enter") {
      prompt = null;
      p.ok(p.value);
    } else if (k === "esc" || k === "ctrl-c") prompt = null;
    else if (k === "backspace") p.value = [...p.value].slice(0, -1).join("");
    else if (k === "ctrl-u") p.value = "";
    else if ([...k].length === 1) p.value += k;
    return;
  }
  if (helpOpen) return void (helpOpen = false);
  const s = current();
  const g = layout();
  const move = (d: number) => {
    sel = Math.max(0, Math.min(items.length - 1, sel + d));
    previewTop = 0;
  };
  switch (k) {
    case "up":
    case "k": return move(-1);
    case "down":
    case "j": return move(1);
    case "pageup": return preview ? void (previewTop -= g.th - 1) : move(-g.listH);
    case "pagedown": return preview ? void (previewTop += g.th - 1) : move(g.listH);
    case "home": return move(-items.length);
    case "end": return move(items.length);
    case "enter": return s ? run(s) : createScript();
    case "left": if (tabs.length) cur = (cur - 1 + tabs.length) % tabs.length; preview = false; return;
    case "right": if (tabs.length) cur = (cur + 1) % tabs.length; preview = false; return;
    case "tab":
    case "ctrl-\\":
      if (!tabs.length) return newShell();
      preview = false;
      focus = "term";
      return;
    case "t": return newShell();
    case "w": return askCloseTab(tab());
    case "n": return createScript();
    case "?": helpOpen = true; return;
    case "esc": preview = false; return;
    case "q":
    case "ctrl-q": return askQuit();
  }
  if (/^[1-9]$/.test(k) && tabs[+k - 1]) {
    cur = +k - 1;
    preview = false;
    return;
  }
  if (!s) return;
  switch (k) {
    case "a":
      prompt = { label: tr(`${s.name} 的參數：`, `Arguments for ${s.name}: `), value: "", ok: (v) => run(s, splitArgs(v)) };
      return;
    case "e": return edit(s.path);
    case "v": preview = !preview; previewTop = 0; return;
    case "r": return renameScript(s);
    case "d":
    case "delete": return deleteScript(s);
    case "c": return copyScript(s);
    case "x": return toggleExec(s);
  }
}

let lastClick = { t: 0, key: "" };
let dragging = false; // 在終端機裡按下的滑鼠，放開前都交給裡面的程式

function handleMouse(m: Mouse) {
  if (confirm || prompt) return;
  if (helpOpen) return void (m.release || (helpOpen = false));
  const g = layout();
  const x = tab();
  const wheel = m.b & 64 ? (m.b & 1 ? 1 : -1) : 0;
  const inTerm = m.x >= g.tx && m.y >= 2 && m.y < g.H - 1 && g.tx < g.W;
  const vt = x?.panel.vt;

  if (vt && !preview && (dragging || inTerm)) {
    if (vt.mouseMode && !x.panel.exited && !(m.b & 32 && vt.mouseMode < 1002)) {
      if (!wheel && !(m.b & 32)) dragging = !m.release;
      if (!m.release && !wheel) focus = "term";
      const cx = Math.max(0, Math.min(g.tw - 1, m.x - g.tx)) + 1;
      const cy = Math.max(0, Math.min(g.th - 1, m.y - 2)) + 1;
      x.panel.send(vt.mouseSgr ? `\x1b[<${m.b};${cx};${cy}${m.release ? "m" : "M"}` : "\x1b[M" + String.fromCharCode(32 + (m.release ? 3 : m.b), 32 + Math.min(cx, 222), 32 + Math.min(cy, 222)));
      return;
    }
    dragging = false;
  }
  if (m.release || m.b & 32) return;
  if (wheel) {
    if (m.x < g.sw) sel = Math.max(0, Math.min(items.length - 1, sel + wheel));
    else if (preview) previewTop += wheel * 3;
    else x?.panel.scrollBy(-wheel * 3);
    return;
  }
  if ((m.b & 3) !== 0) return;
  if (m.y === 1) {
    const h = tabHits.find((h) => m.x >= h.x0 && m.x < h.x1);
    if (h) {
      if (m.x >= h.close) return askCloseTab(tabs[h.i]);
      cur = h.i;
      focus = "term";
      return;
    }
  }
  if (inTerm) {
    if (x && !preview) focus = "term";
    return;
  }
  if (m.x < g.sw && m.y >= 1 && m.y <= g.listH) {
    focus = "list";
    const it = items[top + m.y - 1];
    if (!it) return;
    sel = top + m.y - 1;
    previewTop = 0;
    const now = Date.now();
    const again = lastClick.key === keyOf(it) && now - lastClick.t < DOUBLE_CLICK_MS;
    lastClick = { t: again ? 0 : now, key: keyOf(it) };
    if (again && it.kind === "script") run(it.script);
  }
}

// ────────────────────────────── 啟動與結束 ──────────────────────────────

function setupTerminal() {
  process.stdout.write("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?25l\x1b]0;" + tr("終端機", "Terminal") + "\x07");
  process.stdin.setRawMode(true);
}

function restoreTerminal() {
  process.stdout.write("\x1b[?1000l\x1b[?1002l\x1b[?1006l\x1b[?2004l\x1b[0 q\x1b[0m\x1b[?1049l\x1b[?25h");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
}

function quit(): never {
  for (const x of tabs) x.panel.kill();
  restoreTerminal();
  process.exit(0);
}

const arg = process.argv[2];
if (arg === "--help" || arg === "-h") {
  console.log(tr("用法：RunTerm [資料夾]　終端機與 shell 腳本管理", "Usage: RunTerm [folder]   terminal and shell script manager"));
  process.exit(0);
}
if (arg === "--version" || arg === "-v") {
  console.log(`RunTerm ${VERSION}`);
  process.exit(0);
}
if (arg) {
  try {
    process.chdir(resolve(arg));
    cwd = process.cwd();
  } catch {
    console.error(tr(`無法開啟資料夾：${arg}`, `Can't open folder: ${arg}`));
    process.exit(1);
  }
}
if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(tr("RunTerm 需要在終端機中執行", "RunTerm must be run in a terminal"));
  process.exit(1);
}

process.on("uncaughtException", (e) => {
  for (const x of tabs) x.panel.kill();
  restoreTerminal();
  console.error(e);
  process.exit(1);
});
process.on("SIGTERM", quit);
process.on("SIGHUP", quit);

setupTerminal();
process.stdin.resume();
const decoder = new TextDecoder();
process.stdin.on("data", (buf: Buffer) => {
  processInput(decoder.decode(buf, { stream: true }));
  render();
});
process.stdout.on("resize", render);

refresh();
sel = Math.max(0, items.findIndex((it) => it.kind === "script")); // 沒有腳本時停在「我的腳本」標題
render();
setInterval(() => {
  // 檔案或佈景主題在外面改了也會跟著更新
  theme = readTheme();
  refresh();
  requestRender();
}, 3000);
