#!/usr/bin/env bun
/**
 * RunAscii — 用 Bun 寫的 ASCII Art 字元畫產生器，可以設為 RunOS 的桌布
 *
 * 用法：RunAscii [文字...]      把文字做成大字標題
 *       RunAscii 圖片檔         把圖片轉成字元畫（png、jpg、heic、gif、webp…）
 *
 * 文字模式  6 種字型（方塊、陰影、小型、井字、星號、字母），7 種配色，字距可調，太長自動換行
 * 圖片模式  寬度、字元組（標準 / 細緻 / 方塊 / 半格彩色 / 點字）、彩色或單色、反轉明暗、自動對比
 *
 * 操作  Tab 切換文字 / 圖片模式   ↑↓ 選擇選項   ← → 切換選項的值   Enter 修改文字 / 選擇圖片
 *       PgUp PgDn 捲動預覽
 *       w 設為 RunOS 桌布（RunOS 會自動更新）   x 清除桌布（恢復 RunOS 標誌）
 *       s 存成純文字（.txt）  S 存成彩色（.ans，可以用 cat 顯示）  y 複製純文字到剪貼簿
 *       ? 說明  q / Ctrl-Q 離開
 *
 * 圖片在 macOS 用內建的 sips 轉檔，Linux 用 ImageMagick（magick / convert）。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { copyToClipboard } from "../RunCode/clipboard";
import { isEn, L, plural } from "../RunCode/i18n";
import { BG, FG, THEMES, type Theme } from "../RunCode/themes";

const VERSION = "0.1.0";
const MESSAGE_MS = 5000;
const WALLPAPER_PATH = join(homedir(), ".config", "runos", "wallpaper.json");
const THEME_PATH = join(homedir(), ".config", "runcode", "config.json");

function readTheme(): Theme {
  try {
    const name = JSON.parse(readFileSync(THEME_PATH, "utf8")).theme;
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
const tildify = (p: string) => (p === homedir() || p.startsWith(homedir() + sep) ? "~" + p.slice(homedir().length) : p);
const hx = (c: string | number) => (typeof c === "number" ? c : parseInt(c.slice(1), 16));
const hex = (c: number) => "#" + c.toString(16).padStart(6, "0");
const rgb = (r: number, g: number, b: number) => (clamp8(r) << 16) | (clamp8(g) << 8) | clamp8(b);
const clamp8 = (v: number) => Math.max(0, Math.min(255, Math.round(v)));

function mix(a: string | number, b: string | number, t: number) {
  const x = hx(a);
  const y = hx(b);
  const ch = (s: number) => Math.round(((x >> s) & 255) * (1 - t) + ((y >> s) & 255) * t);
  return (ch(16) << 16) | (ch(8) << 8) | ch(0);
}

function hsl(h: number, s: number, l: number) {
  const k = (n: number) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n: number) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return rgb(f(0) * 255, f(8) * 255, f(4) * 255);
}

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

// ────────────────────────────── 字元畫的資料結構 ──────────────────────────────

/** 一格：字元 + 前景 / 背景色（null = 不指定，用終端機或桌面的顏色） */
interface Cell {
  ch: string;
  fg: number | null;
  bg: number | null;
}
type Art = Cell[][];

const blank = (): Cell => ({ ch: " ", fg: null, bg: null });

function artWidth(art: Art) {
  return Math.max(0, ...art.map((r) => r.length));
}

/** 去掉右邊多餘的空白，上下的空白列 */
function trimArt(art: Art): Art {
  const isBlank = (c: Cell) => c.ch === " " && c.bg === null;
  const rows = art.map((r) => {
    let n = r.length;
    while (n > 0 && isBlank(r[n - 1]!)) n--;
    return r.slice(0, n);
  });
  while (rows.length && !rows[0]!.length) rows.shift();
  while (rows.length && !rows[rows.length - 1]!.length) rows.pop();
  return rows;
}

const toPlain = (art: Art) => art.map((r) => r.map((c) => c.ch).join("").trimEnd()).join("\n") + "\n";

function toAnsi(art: Art) {
  let out = "";
  for (const r of art) {
    let fg: number | null = null;
    let bg: number | null = null;
    for (const c of r) {
      if (c.fg !== fg || c.bg !== bg) {
        out += "\x1b[0m";
        if (c.fg !== null) out += `\x1b[38;2;${(c.fg >> 16) & 255};${(c.fg >> 8) & 255};${c.fg & 255}m`;
        if (c.bg !== null) out += `\x1b[48;2;${(c.bg >> 16) & 255};${(c.bg >> 8) & 255};${c.bg & 255}m`;
        fg = c.fg;
        bg = c.bg;
      }
      out += c.ch;
    }
    out += "\x1b[0m\n";
  }
  return out;
}

/** 桌布格式：每列是一段段同色的文字 */
function toWallpaper(art: Art, source: string) {
  const rows = art.map((r) => {
    const segs: { t: string; f: string | null; b: string | null }[] = [];
    for (const c of r) {
      const f = c.fg === null ? null : hex(c.fg);
      const b = c.bg === null ? null : hex(c.bg);
      const last = segs[segs.length - 1];
      if (last && last.f === f && last.b === b) last.t += c.ch;
      else segs.push({ t: c.ch, f, b });
    }
    return segs;
  });
  return { version: 1, app: "RunAscii", source, created: new Date().toISOString(), width: artWidth(art), height: art.length, rows };
}

// ────────────────────────────── 文字：5×7 點陣字 ──────────────────────────────

const FONT: Record<string, string[]> = {
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
  C: [".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."],
  D: ["####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
  G: [".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".####"],
  H: ["#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  I: [".###.", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."],
  J: ["..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."],
  K: ["#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"],
  L: ["#....", "#....", "#....", "#....", "#....", "#....", "#####"],
  M: ["#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"],
  N: ["#...#", "#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#"],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  P: ["####.", "#...#", "#...#", "####.", "#....", "#....", "#...."],
  Q: [".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"],
  R: ["####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"],
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  U: ["#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  V: ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
  W: ["#...#", "#...#", "#...#", "#.#.#", "#.#.#", "#.#.#", ".#.#."],
  X: ["#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"],
  Y: ["#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."],
  Z: ["#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"],
  "0": [".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."],
  "1": ["..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."],
  "2": [".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"],
  "3": ["#####", "...#.", "..#..", "...#.", "....#", "#...#", ".###."],
  "4": ["...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."],
  "5": ["#####", "#....", "####.", "....#", "....#", "#...#", ".###."],
  "6": ["..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."],
  "7": ["#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."],
  "8": [".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."],
  "9": [".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."],
  " ": ["...", "...", "...", "...", "...", "...", "..."],
  "!": ["#", "#", "#", "#", "#", ".", "#"],
  "?": [".###.", "#...#", "....#", "...#.", "..#..", ".....", "..#.."],
  ".": [".", ".", ".", ".", ".", ".", "#"],
  ",": ["..", "..", "..", "..", "..", ".#", "#."],
  ":": [".", ".", "#", ".", ".", "#", "."],
  ";": ["..", "..", ".#", "..", "..", ".#", "#."],
  "'": ["#", "#", ".", ".", ".", ".", "."],
  '"': ["#.#", "#.#", "...", "...", "...", "...", "..."],
  "-": ["....", "....", "....", "####", "....", "....", "...."],
  _: [".....", ".....", ".....", ".....", ".....", ".....", "#####"],
  "+": [".....", "..#..", "..#..", "#####", "..#..", "..#..", "....."],
  "=": [".....", ".....", "#####", ".....", "#####", ".....", "....."],
  "*": [".....", "#.#.#", ".###.", "#####", ".###.", "#.#.#", "....."],
  "/": ["....#", "...#.", "...#.", "..#..", ".#...", ".#...", "#...."],
  "\\": ["#....", ".#...", ".#...", "..#..", "...#.", "...#.", "....#"],
  "(": ["..#", ".#.", "#..", "#..", "#..", ".#.", "..#"],
  ")": ["#..", ".#.", "..#", "..#", "..#", ".#.", "#.."],
  "[": ["###", "#..", "#..", "#..", "#..", "#..", "###"],
  "]": ["###", "..#", "..#", "..#", "..#", "..#", "###"],
  "<": ["...#", "..#.", ".#..", "#...", ".#..", "..#.", "...#"],
  ">": ["#...", ".#..", "..#.", "...#", "..#.", ".#..", "#..."],
  "#": [".#.#.", ".#.#.", "#####", ".#.#.", "#####", ".#.#.", ".#.#."],
  "@": [".###.", "#...#", "#.###", "#.#.#", "#.###", "#....", ".####"],
  "&": [".##..", "#..#.", "#.#..", ".#...", "#.#.#", "#..#.", ".##.#"],
  "%": ["##..#", "##.#.", "...#.", "..#..", ".#...", ".#.##", "#..##"],
  $: ["..#..", ".####", "#.#..", ".###.", "..#.#", "####.", "..#.."],
  "^": ["..#..", ".#.#.", "#...#", ".....", ".....", ".....", "....."],
  "~": [".....", ".....", ".#...", "#.#.#", "...#.", ".....", "....."],
  "♥": [".#.#.", "#####", "#####", "#####", ".###.", "..#..", "....."],
};

const FONT_NAMES = isEn() ? ["Block", "Shadow", "Small", "Hash", "Star", "Letters"] : ["方塊", "陰影", "小型", "井字", "星號", "字母"] as const;
const COLOR_NAMES = isEn() ? ["Mono", "Accent", "Rainbow", "Fire", "Ocean", "Gradient", "Per letter"] : ["單色", "強調色", "彩虹", "火焰", "海洋", "漸層", "彩色字母"] as const;

interface TextOpts {
  text: string;
  font: number;
  color: number;
  gap: number;
}

/** 把一行文字排成點陣：回傳每個點屬於哪個字（-1 = 空白） */
function rasterize(text: string, gap: number) {
  const grid: number[][] = Array.from({ length: 7 }, () => []);
  let unknown = 0;
  [...text.toUpperCase()].forEach((ch, idx) => {
    let g = FONT[ch];
    if (!g) {
      unknown++;
      g = FONT["?"]!;
    }
    if (idx > 0) for (const r of grid) r.push(...Array(gap).fill(-1));
    for (let y = 0; y < 7; y++) for (const p of g[y]!) grid[y]!.push(p === "#" ? idx : -1);
  });
  return { grid, unknown };
}

/** 依可用寬度把文字斷行（每個點 pxW 欄） */
function wrapWords(text: string, maxPx: number, gap: number) {
  const words = text.split(/(\s+)/).filter((w) => w.length);
  const lines: string[] = [];
  let cur = "";
  const widthOf = (s: string) => rasterize(s, gap).grid[0]!.length;
  for (const w of words) {
    const next = cur + w;
    if (cur.trim() && widthOf(next.trimEnd()) > maxPx) {
      lines.push(cur.trimEnd());
      cur = w.trimStart();
    } else cur = next;
  }
  if (cur.trim() || !lines.length) lines.push(cur.trimEnd());
  return lines;
}

function colorAt(o: TextOpts, t: Theme, x: number, y: number, w: number, h: number, letter: number): number | null {
  switch (o.color) {
    case 0: return null;
    case 1: return hx(t.accent);
    case 2: return hsl((x / Math.max(1, w)) * 300, 0.85, 0.62);
    case 3: return mix("#ff3b1f", "#ffd34d", y / Math.max(1, h - 1));
    case 4: return mix("#1e6fff", "#5cf2e3", (x / Math.max(1, w)) * 0.6 + (y / Math.max(1, h - 1)) * 0.4);
    case 5: return mix(t.accent, t.ansi[5]!, x / Math.max(1, w));
    default: return hsl((letter * 47) % 360, 0.8, 0.62);
  }
}

function textArt(o: TextOpts, t: Theme, maxCols: number): { art: Art; unknown: number } {
  const style = o.font;
  const pxW = style === 2 ? 1 : 2; // 每個點幾欄寬
  const lines = wrapWords(o.text || " ", Math.max(5, Math.floor((maxCols - (style === 1 ? 2 : 0)) / pxW)), o.gap);
  const art: Art = [];
  let unknown = 0;
  lines.forEach((line, li) => {
    const r = rasterize(line, o.gap);
    unknown += r.unknown;
    const grid = r.grid;
    const W = grid[0]!.length;
    const block: Art = [];
    const put = (y: number, x: number, c: Cell) => {
      while (block.length <= y) block.push([]);
      const row = block[y]!;
      while (row.length <= x) row.push(blank());
      row[x] = c;
    };
    if (style === 2) {
      // 小型：上下兩個點合成一格（▀ ▄ █）
      for (let y = 0; y < 7; y += 2) {
        for (let x = 0; x < W; x++) {
          const top = grid[y]![x]!;
          const bot = y + 1 < 7 ? grid[y + 1]![x]! : -1;
          const ch = top >= 0 && bot >= 0 ? "█" : top >= 0 ? "▀" : bot >= 0 ? "▄" : " ";
          put(y / 2, x, { ch, fg: ch === " " ? null : colorAt(o, t, x, y, W, 7, Math.max(top, bot)), bg: null });
        }
      }
    } else {
      const glyph = (letter: number) => (style === 3 ? "##" : style === 4 ? "**" : style === 5 ? (line.toUpperCase()[letter] ?? "#").repeat(2) : "██");
      if (style === 1) {
        // 陰影：先畫往右下偏移的陰影
        for (let y = 0; y < 7; y++)
          for (let x = 0; x < W; x++)
            if (grid[y]![x]! >= 0) for (let k = 0; k < 2; k++) put(y + 1, x * 2 + 2 + k, { ch: "░", fg: mix(t.editorBg, t.editorFg, 0.35), bg: null });
      }
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < W; x++) {
          const letter = grid[y]![x]!;
          if (letter < 0) continue;
          const g = glyph(letter);
          const fg = colorAt(o, t, x, y, W, 7, letter);
          for (let k = 0; k < 2; k++) put(y, x * 2 + k, { ch: g[k] ?? g[0]!, fg, bg: null });
        }
      }
    }
    if (li > 0) art.push([]);
    art.push(...block);
  });
  return { art: trimArt(art), unknown };
}

// ────────────────────────────── 圖片 ──────────────────────────────

interface Img {
  w: number;
  h: number;
  px: Uint8Array; // RGB
}

const CHARSET_NAMES = isEn() ? ["Standard", "Detailed", "Blocks", "Half-block", "Braille"] : ["標準", "細緻", "方塊", "半格彩色", "點字"] as const;
const RAMPS = [" .:-=+*#%@", " .'`^\",:;Il!i><~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$", " ░▒▓█"];

interface ImgOpts {
  path: string;
  width: number; // 0 = 自動（符合預覽寬度）
  charset: number;
  color: boolean;
  invert: boolean;
  contrast: boolean;
}

/** 讀取 BMP（24 / 32 位元，sips 和 ImageMagick 產生的都可以） */
function parseBmp(buf: Buffer): Img {
  if (buf.toString("ascii", 0, 2) !== "BM") throw new Error(L("不是 BMP 檔", "Not a BMP file"));
  const off = buf.readUInt32LE(10);
  const dib = buf.readUInt32LE(14);
  const w = buf.readInt32LE(18);
  const hRaw = buf.readInt32LE(22);
  const bpp = buf.readUInt16LE(28);
  const comp = buf.readUInt32LE(30);
  const h = Math.abs(hRaw);
  if (bpp !== 24 && bpp !== 32) throw new Error(L(`不支援 ${bpp} 位元的 BMP`, `${bpp}-bit BMP is not supported`));
  let masks = [0x00ff0000, 0x0000ff00, 0x000000ff];
  if (comp === 3 && dib >= 52) masks = [buf.readUInt32LE(54), buf.readUInt32LE(58), buf.readUInt32LE(62)];
  const shift = (m: number) => {
    let s = 0;
    while (m && !(m & 1)) (m >>>= 1), s++;
    return s;
  };
  const shifts = masks.map(shift);
  const stride = Math.ceil((w * bpp) / 32) * 4;
  const px = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) {
    const sy = hRaw > 0 ? h - 1 - y : y; // 正的高度代表由下往上存
    for (let x = 0; x < w; x++) {
      const p = off + sy * stride + (x * bpp) / 8;
      let r: number;
      let g: number;
      let b: number;
      if (bpp === 24) {
        b = buf[p]!;
        g = buf[p + 1]!;
        r = buf[p + 2]!;
      } else {
        const v = buf.readUInt32LE(p);
        r = ((v & masks[0]!) >>> shifts[0]!) & 255;
        g = ((v & masks[1]!) >>> shifts[1]!) & 255;
        b = ((v & masks[2]!) >>> shifts[2]!) & 255;
      }
      px.set([r, g, b], (y * w + x) * 3);
    }
  }
  return { w, h, px };
}

const TMP = join(tmpdir(), `runascii-${process.pid}`);
const sizeCache = new Map<string, { w: number; h: number }>();
const IS_WIN = process.platform === "win32";

/** Windows：用內建的 PowerShell + System.Drawing 處理圖片（不需要 ImageMagick；
 *  而且 Windows 的 convert.exe 是磁碟轉換工具，絕對不能呼叫） */
function winImage(script: string) {
  const r = Bun.spawnSync(
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `Add-Type -AssemblyName System.Drawing; ${script}`],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  return { out: r.stdout.toString(), err: r.stderr.toString().trim().split(/\r?\n/)[0] ?? "" };
}
const psQuote = (p: string) => "'" + p.replace(/'/g, "''") + "'";

/** 圖片原始大小 */
function imageSize(path: string) {
  const key = path + "|" + statSync(path).mtimeMs;
  const hit = sizeCache.get(key);
  if (hit) return hit;
  let out = "";
  if (IS_WIN) {
    out = winImage(`$i = [Drawing.Image]::FromFile(${psQuote(path)}); "$($i.Width) $($i.Height)"; $i.Dispose()`).out;
    const [w, h] = out.trim().split(/\s+/).map(Number);
    if (!w || !h) throw new Error(L("無法讀取這個圖片（格式不支援？）", "Can't read this image (unsupported format?)"));
    sizeCache.set(key, { w, h });
    return { w, h };
  }
  if (process.platform === "darwin") {
    out = Bun.spawnSync(["sips", "-g", "pixelWidth", "-g", "pixelHeight", path], { stderr: "ignore" }).stdout.toString();
    const w = Number(out.match(/pixelWidth:\s*(\d+)/)?.[1]);
    const h = Number(out.match(/pixelHeight:\s*(\d+)/)?.[1]);
    if (!w || !h) throw new Error(L("無法讀取這個圖片（格式不支援？）", "Can't read this image (unsupported format?)"));
    sizeCache.set(key, { w, h });
    return { w, h };
  }
  const tool = Bun.which("magick") ? ["magick", "identify"] : Bun.which("identify") ? ["identify"] : null;
  if (!tool) throw new Error(L("需要 ImageMagick（magick 或 identify）", "ImageMagick is required (magick or identify)"));
  out = Bun.spawnSync([...tool, "-format", "%w %h", path + "[0]"], { stderr: "ignore" }).stdout.toString();
  const [w, h] = out.trim().split(" ").map(Number);
  if (!w || !h) throw new Error(L("無法讀取這個圖片（格式不支援？）", "Can't read this image (unsupported format?)"));
  sizeCache.set(key, { w, h });
  return { w, h };
}

/** 把圖片縮放成 w × h 像素並讀出 RGB */
function loadImage(path: string, w: number, h: number): Img {
  mkdirSync(TMP, { recursive: true });
  const out = join(TMP, `img-${w}x${h}.bmp`);
  rmSync(out, { force: true });
  if (IS_WIN) {
    // 縮放到 w × h，透明的地方鋪黑色，存成 24 位元 BMP
    const r = winImage(
      `$i = [Drawing.Image]::FromFile(${psQuote(path)}); $b = New-Object Drawing.Bitmap ${w}, ${h}, ([Drawing.Imaging.PixelFormat]::Format24bppRgb); ` +
        `$g = [Drawing.Graphics]::FromImage($b); $g.Clear([Drawing.Color]::Black); $g.InterpolationMode = 'HighQualityBicubic'; ` +
        `$g.DrawImage($i, 0, 0, ${w}, ${h}); $b.Save(${psQuote(out)}, [Drawing.Imaging.ImageFormat]::Bmp); $g.Dispose(); $b.Dispose(); $i.Dispose()`,
    );
    if (!existsSync(out)) throw new Error(r.err || L("圖片轉檔失敗", "Image conversion failed"));
    return parseBmp(readFileSync(out));
  }
  let cmd: string[];
  if (process.platform === "darwin") cmd = ["sips", "-s", "format", "bmp", "--resampleHeightWidth", String(h), String(w), path, "--out", out];
  else {
    const tool = Bun.which("magick") ? ["magick"] : Bun.which("convert") ? ["convert"] : null;
    if (!tool) throw new Error(L("需要 ImageMagick（magick 或 convert）", "ImageMagick is required (magick or convert)"));
    cmd = [...tool, path + "[0]", "-background", "black", "-flatten", "-resize", `${w}x${h}!`, "-type", "TrueColor", `BMP3:${out}`];
  }
  const r = Bun.spawnSync(cmd, { stdout: "ignore", stderr: "pipe" });
  if (!existsSync(out)) throw new Error(r.stderr.toString().trim().split("\n")[0] || L("圖片轉檔失敗", "Image conversion failed"));
  return parseBmp(readFileSync(out));
}

const lum = (r: number, g: number, b: number) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

function imageArt(o: ImgOpts, autoW: number): Art {
  const size = imageSize(o.path);
  const cols = o.width || Math.max(16, autoW);
  // 終端機的一格大約是 1:2（寬:高），依字元組決定每格幾個像素
  let pw = cols;
  let ph: number;
  if (o.charset === 3) ph = Math.max(2, Math.round((cols * size.h) / size.w / 2) * 2); // 半格：每格上下兩個像素
  else if (o.charset === 4) {
    pw = cols * 2; // 點字：每格 2×4 個點
    ph = Math.max(4, Math.round((pw * size.h) / size.w / 4) * 4);
  } else ph = Math.max(1, Math.round((cols * size.h) / size.w / 2));
  const img = loadImage(o.path, pw, ph);
  const n = img.w * img.h;
  const L = new Float32Array(n);
  for (let i = 0; i < n; i++) L[i] = lum(img.px[i * 3]!, img.px[i * 3 + 1]!, img.px[i * 3 + 2]!);
  // 自動對比：把最暗到最亮拉開到 0–255（忽略最極端的 1%）
  let lo = 0;
  let hi = 255;
  if (o.contrast) {
    const sorted = Array.from(L).sort((a, b) => a - b);
    lo = sorted[Math.floor(n * 0.01)] ?? 0;
    hi = sorted[Math.floor(n * 0.99)] ?? 255;
    if (hi - lo < 16) (lo = 0), (hi = 255);
  }
  const level = (v: number) => {
    const x = Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
    return o.invert ? 1 - x : x;
  };
  const colorOf = (i: number) => {
    const r = img.px[i * 3]!;
    const g = img.px[i * 3 + 1]!;
    const b = img.px[i * 3 + 2]!;
    return o.invert ? rgb(255 - r, 255 - g, 255 - b) : rgb(r, g, b);
  };
  const gray = (v: number) => rgb(v * 255, v * 255, v * 255);
  const art: Art = [];

  if (o.charset === 3) {
    for (let y = 0; y < img.h; y += 2) {
      const row: Cell[] = [];
      for (let x = 0; x < img.w; x++) {
        const a = y * img.w + x;
        const b = Math.min(img.h - 1, y + 1) * img.w + x;
        row.push({ ch: "▀", fg: o.color ? colorOf(a) : gray(level(L[a]!)), bg: o.color ? colorOf(b) : gray(level(L[b]!)) });
      }
      art.push(row);
    }
    return art;
  }

  if (o.charset === 4) {
    // 點字：Floyd–Steinberg 抖色後，每 2×4 個點組成一個點字字元
    const v = new Float32Array(n);
    for (let i = 0; i < n; i++) v[i] = level(L[i]!);
    const on = new Uint8Array(n);
    for (let y = 0; y < img.h; y++) {
      for (let x = 0; x < img.w; x++) {
        const i = y * img.w + x;
        const old = v[i]!;
        const nv = old >= 0.5 ? 1 : 0;
        on[i] = nv;
        const err = old - nv;
        if (x + 1 < img.w) v[i + 1]! += (err * 7) / 16;
        if (y + 1 < img.h) {
          if (x > 0) v[i + img.w - 1]! += (err * 3) / 16;
          v[i + img.w]! += (err * 5) / 16;
          if (x + 1 < img.w) v[i + img.w + 1]! += err / 16;
        }
      }
    }
    const DOT = [
      [0x01, 0x08],
      [0x02, 0x10],
      [0x04, 0x20],
      [0x40, 0x80],
    ];
    for (let cy = 0; cy < img.h / 4; cy++) {
      const row: Cell[] = [];
      for (let cx = 0; cx < img.w / 2; cx++) {
        let bits = 0;
        let r = 0;
        let g = 0;
        let b = 0;
        let cnt = 0;
        for (let dy = 0; dy < 4; dy++)
          for (let dx = 0; dx < 2; dx++) {
            const i = (cy * 4 + dy) * img.w + cx * 2 + dx;
            if (on[i]) {
              bits |= DOT[dy]![dx]!;
              const c = colorOf(i);
              r += (c >> 16) & 255;
              g += (c >> 8) & 255;
              b += c & 255;
              cnt++;
            }
          }
        row.push({ ch: String.fromCharCode(0x2800 + bits), fg: o.color && cnt ? rgb(r / cnt, g / cnt, b / cnt) : null, bg: null });
      }
      art.push(row);
    }
    return art;
  }

  const ramp = RAMPS[o.charset]!;
  for (let y = 0; y < img.h; y++) {
    const row: Cell[] = [];
    for (let x = 0; x < img.w; x++) {
      const i = y * img.w + x;
      const lv = level(L[i]!);
      const ch = ramp[Math.min(ramp.length - 1, Math.floor(lv * ramp.length))]!;
      row.push({ ch, fg: o.color && ch !== " " ? colorOf(i) : null, bg: null });
    }
    art.push(row);
  }
  return art;
}

// ────────────────────────────── 狀態 ──────────────────────────────

type Mode = "text" | "image";
let mode: Mode = "text";
const textOpts: TextOpts = { text: "RunOS", font: 0, color: 2, gap: 1 };
const imgOpts: ImgOpts = { path: "", width: 0, charset: 3, color: true, invert: false, contrast: true };
let optSel = 0;
let scroll = 0;
let message = "";
let messageTime = 0;
let helpOpen = false;
let art: Art = [];
let artError = "";
let artKey = "";

interface Prompt {
  label: string;
  value: string;
  pos: number;
  hint: string;
  raw?: boolean;
  onKey?: (k: Key) => void;
  onTab?: (p: Prompt) => void;
  onDone: (v: string | null) => void;
}
let prompt: Prompt | null = null;
let optHits: { y: number; idx: number }[] = [];
let tabHits: { x0: number; x1: number; m: Mode }[] = [];

function setMessage(m: string) {
  message = m;
  messageTime = Date.now();
}

interface Opt {
  label: string;
  value: () => string;
  change?: (d: number) => void;
  edit?: () => void;
}

const onOff = (v: boolean) => (v ? L("開", "On") : L("關", "Off"));
const cycle = (v: number, d: number, n: number) => (((v + d) % n) + n) % n;

function options(): Opt[] {
  if (mode === "text")
    return [
      { label: L("文字", "Text"), value: () => textOpts.text || L("（空白）", "(empty)"), edit: editText },
      { label: L("字型", "Font"), value: () => FONT_NAMES[textOpts.font]!, change: (d) => (textOpts.font = cycle(textOpts.font, d, FONT_NAMES.length)) },
      { label: L("配色", "Colors"), value: () => COLOR_NAMES[textOpts.color]!, change: (d) => (textOpts.color = cycle(textOpts.color, d, COLOR_NAMES.length)) },
      { label: L("字距", "Spacing"), value: () => String(textOpts.gap), change: (d) => (textOpts.gap = Math.max(0, Math.min(4, textOpts.gap + d))) },
    ];
  return [
    { label: L("圖片", "Image"), value: () => (imgOpts.path ? basename(imgOpts.path) : L("（按 Enter 選擇）", "(press Enter)")), edit: chooseImage },
    {
      label: L("寬度", "Width"),
      value: () => (imgOpts.width ? L(`${imgOpts.width} 欄`, `${imgOpts.width} cols`) : L(`自動（${artWidth(art) || "–"} 欄）`, `Auto (${artWidth(art) || "–"})`)),
      change: (d) => {
        const cur = imgOpts.width || artWidth(art) || 80;
        imgOpts.width = Math.max(16, Math.min(400, Math.round(cur / 4) * 4 + d * 4));
      },
    },
    { label: L("字元組", "Charset"), value: () => CHARSET_NAMES[imgOpts.charset]!, change: (d) => (imgOpts.charset = cycle(imgOpts.charset, d, CHARSET_NAMES.length)) },
    { label: L("色彩", "Color"), value: () => (imgOpts.color ? L("彩色", "Color") : L("單色", "Mono")), change: () => (imgOpts.color = !imgOpts.color) },
    { label: L("反轉明暗", "Invert"), value: () => onOff(imgOpts.invert), change: () => (imgOpts.invert = !imgOpts.invert) },
    { label: L("自動對比", "Contrast"), value: () => onOff(imgOpts.contrast), change: () => (imgOpts.contrast = !imgOpts.contrast) },
  ];
}

/** 依目前選項重新產生字元畫（選項沒變就沿用） */
function refreshArt(previewW: number) {
  const key = JSON.stringify(mode === "text" ? [mode, textOpts, previewW, theme.name] : [mode, imgOpts, imgOpts.width ? 0 : previewW]);
  if (key === artKey) return;
  artKey = key;
  artError = "";
  scroll = 0;
  try {
    if (mode === "text") {
      const r = textArt(textOpts, theme, previewW);
      art = r.art;
      if (r.unknown) setMessage(L(`有 ${r.unknown} 個字沒有點陣字型（只支援英文、數字和常見符號），用 ? 代替`, `${plural(r.unknown, "character")} not in the font (letters, digits and common symbols only) shown as ?`));
    } else if (!imgOpts.path) {
      art = [];
      artError = L("按 Enter 選擇一張圖片（png、jpg、heic、gif、webp…），也可以把圖片檔拖進終端機", "Press Enter to choose an image (png, jpg, heic, gif, webp…), or drag an image file into the terminal");
    } else art = imageArt(imgOpts, previewW);
  } catch (e) {
    art = [];
    artError = (e as Error).message;
  }
}

// ────────────────────────────── 操作 ──────────────────────────────

function openPrompt(p: Omit<Prompt, "value" | "pos"> & { value?: string }) {
  const value = p.value ?? "";
  prompt = { ...p, value, pos: value.length };
}

function confirm(label: string, onYes: () => void) {
  openPrompt({
    label,
    hint: L("  (y) 確定  (n / Esc) 取消", "  (y) Yes  (n / Esc) Cancel"),
    raw: true,
    onKey: (k) => {
      const c = k.name === "text" ? k.text! : k.name;
      if (c === "y" || c === "Y") {
        prompt = null;
        onYes();
      } else if (["n", "N", "esc", "ctrl-c", "q", "enter"].includes(c)) {
        prompt = null;
        setMessage(L("已取消", "Cancelled"));
      }
    },
    onDone: () => {},
  });
}

function editText() {
  openPrompt({
    label: L("文字：", "Text: "),
    value: textOpts.text,
    hint: L("  （英文、數字和常見符號；Enter 確定）", "  (letters, digits and common symbols; Enter to apply)"),
    onDone: (v) => {
      if (v !== null) textOpts.text = v;
    },
  });
}

/** 終端機拖進來的路徑可能有引號或跳脫的空白 */
function cleanPath(v: string) {
  let s = v.trim();
  if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) s = s.slice(1, -1);
  s = s.replace(/\\(.)/g, "$1");
  if (s.startsWith("file://")) s = decodeURIComponent(s.slice(7));
  if (s === "~" || s.startsWith("~/")) s = join(homedir(), s.slice(1));
  return resolve(s);
}

/** Tab 補全檔案路徑 */
function completePath(p: Prompt) {
  const raw = p.value;
  const abs = raw.endsWith("/") ? cleanPath(raw) + "/" : cleanPath(raw || ".");
  const dir = raw.endsWith("/") || !raw ? abs.replace(/\/?$/, "/") : dirname(abs) + "/";
  const prefix = raw.endsWith("/") || !raw ? "" : basename(abs);
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.startsWith(prefix) && !n.startsWith("."));
  } catch {
    return setMessage(L("找不到這個資料夾", "Folder not found"));
  }
  if (!names.length) return setMessage(L("沒有符合的檔案", "No matching files"));
  let common = names[0]!;
  for (const n of names) while (!n.startsWith(common)) common = common.slice(0, -1);
  let out = tildify(dir) + common;
  if (names.length === 1) {
    try {
      if (statSync(join(dir, common)).isDirectory()) out += "/";
    } catch {}
  } else setMessage(L(`符合 ${names.length} 個：${names.slice(0, 8).join("、")}${names.length > 8 ? "…" : ""}`, `${names.length} matches: ${names.slice(0, 8).join(", ")}${names.length > 8 ? "…" : ""}`));
  p.value = out;
  p.pos = out.length;
}

function chooseImage() {
  openPrompt({
    label: L("圖片：", "Image: "),
    value: imgOpts.path ? tildify(dirname(imgOpts.path)) + "/" : "",
    hint: L("  （輸入路徑，Tab 補全；也可以把檔案拖進來）", "  (type a path, Tab completes; or drag a file in)"),
    onTab: completePath,
    onDone: (v) => {
      if (!v?.trim()) return;
      const p = cleanPath(v);
      try {
        if (!statSync(p).isFile()) return setMessage(L("這是資料夾，請選一個圖片檔", "That's a folder; please choose an image file"));
        imageSize(p);
      } catch (e) {
        return setMessage(L(`無法讀取圖片：${(e as Error).message.replace(/^ENOENT.*/, "找不到檔案")}`, `Can't read image: ${(e as Error).message.replace(/^ENOENT.*/, "file not found")}`));
      }
      imgOpts.path = p;
      mode = "image";
      setMessage(L(`已載入 ${basename(p)}`, `Loaded ${basename(p)}`));
    },
  });
}

function suggestName(ext: string) {
  const base = mode === "text" ? (textOpts.text.replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "ascii-art") : basename(imgOpts.path).replace(/\.[^.]+$/, "") || "ascii-art";
  let name = base + ext;
  for (let i = 2; existsSync(resolve(name)); i++) name = `${base}-${i}${ext}`;
  return name;
}

function saveArt(ansi: boolean) {
  if (!art.length) return setMessage(L("沒有可以存的內容", "Nothing to save"));
  const ext = ansi ? ".ans" : ".txt";
  openPrompt({
    label: ansi ? L("存成彩色檔：", "Save as color: ") : L("存成純文字：", "Save as text: "),
    value: suggestName(ext),
    hint: ansi ? L("  （.ans 含終端機色碼，可以用 cat 顯示）", "  (.ans keeps terminal colors; view it with cat)") : "",
    onDone: (v) => {
      if (!v?.trim()) return;
      const p = cleanPath(v);
      const write = () => {
        try {
          mkdirSync(dirname(p), { recursive: true });
          writeFileSync(p, ansi ? toAnsi(art) : toPlain(art));
          setMessage(L(`已存到 ${tildify(p)}`, `Saved to ${tildify(p)}`));
        } catch (e) {
          setMessage(L(`存檔失敗：${(e as Error).message}`, `Save failed: ${(e as Error).message}`));
        }
      };
      if (existsSync(p)) confirm(L(`${basename(p)} 已經存在，要覆蓋嗎？`, `${basename(p)} already exists. Overwrite?`), write);
      else write();
    },
  });
}

function copyArt() {
  if (!art.length) return setMessage(L("沒有可以複製的內容", "Nothing to copy"));
  const text = toPlain(art);
  copyToClipboard(text);
  setMessage(L(`已複製 ${art.length} 行到剪貼簿`, `Copied ${plural(art.length, "line")} to the clipboard`));
}

function setWallpaper() {
  if (!art.length) return setMessage(L("沒有可以設為桌布的內容", "Nothing to use as wallpaper"));
  const w = artWidth(art);
  const source = mode === "text" ? L(`文字：${textOpts.text}（${FONT_NAMES[textOpts.font]}、${COLOR_NAMES[textOpts.color]}）`, `Text: ${textOpts.text} (${FONT_NAMES[textOpts.font]}, ${COLOR_NAMES[textOpts.color]})`) : L(`圖片：${basename(imgOpts.path)}（${CHARSET_NAMES[imgOpts.charset]}）`, `Image: ${basename(imgOpts.path)} (${CHARSET_NAMES[imgOpts.charset]})`);
  try {
    mkdirSync(dirname(WALLPAPER_PATH), { recursive: true });
    const tmp = WALLPAPER_PATH + ".tmp";
    writeFileSync(tmp, JSON.stringify(toWallpaper(art, source)));
    renameSync(tmp, WALLPAPER_PATH);
    setMessage(L(`已設為 RunOS 桌布（${w} × ${art.length}）${w > 160 ? "，比較寬，小視窗會被裁切" : ""}　RunOS 會自動更新`, `Set as RunOS wallpaper (${w} × ${art.length})${w > 160 ? "; it's wide and will be cropped in small windows" : ""}. RunOS updates automatically`));
  } catch (e) {
    setMessage(L(`設定桌布失敗：${(e as Error).message}`, `Couldn't set wallpaper: ${(e as Error).message}`));
  }
}

function clearWallpaper() {
  if (!existsSync(WALLPAPER_PATH)) return setMessage(L("目前沒有設定桌布", "No wallpaper is set"));
  confirm(L("清除 RunOS 桌布，恢復原本的 RunOS 標誌？", "Remove the RunOS wallpaper and restore the RunOS logo?"), () => {
    rmSync(WALLPAPER_PATH, { force: true });
    setMessage(L("已清除桌布", "Wallpaper removed"));
  });
}

// ────────────────────────────── 繪製 ──────────────────────────────

function layout() {
  const rows = process.stdout.rows || 24;
  const cols = process.stdout.columns || 80;
  const side = cols >= 80;
  const optW = side ? 30 : cols;
  const optH = side ? rows - 3 : options().length + 3;
  const pvX = side ? optW + 1 : 0;
  const pvY = side ? 1 : 1 + optH;
  const pvW = side ? cols - optW - 1 : cols;
  const pvH = side ? rows - 3 : Math.max(3, rows - 3 - optH);
  return { rows, cols, side, optW, optH, pvX, pvY, pvW, pvH };
}

function render() {
  const t = theme;
  const lay = layout();
  const { rows, cols } = lay;
  const bg = t.editorBg;
  if (cols < 40 || rows < 12) {
    process.stdout.write("\x1b[?25l\x1b[2J\x1b[H" + new Row(cols).add(L("視窗太小，請放大終端機（至少 40 × 12）", "Window too small; please enlarge it (at least 40 × 12)"), t.editorFg, bg).pad(bg));
    return;
  }
  refreshArt(lay.pvW - 2);
  const lines: string[] = [];

  // 標題列：模式分頁
  const head = new Row(cols).add(" RunAscii ", t.accentFg, t.accent, true).add(" ", 0, t.tabBg);
  tabHits = [];
  for (const [m, label] of [["text", L(" 文字 ", " Text ")], ["image", L(" 圖片 ", " Image ")]] as const) {
    const on = mode === m;
    tabHits.push({ x0: head.w, x1: head.w + strW(label), m });
    head.add(label, on ? t.tabActiveFg : t.tabFg, on ? t.tabActiveBg : t.tabBg, on).add(" ", 0, t.tabBg);
  }
  head.add(L(" Tab 切換", " Tab switch"), t.hint, t.tabBg);
  const wp = existsSync(WALLPAPER_PATH) ? L("桌布：已設定 ", "Wallpaper: set ") : L("桌布：RunOS 標誌 ", "Wallpaper: RunOS logo ");
  if (cols - head.w > strW(wp)) head.add(" ".repeat(cols - head.w - strW(wp)), 0, t.tabBg).add(wp, t.hint, t.tabBg);
  lines.push(head.pad(t.tabBg));

  // 選項
  const opts = options();
  optSel = Math.max(0, Math.min(optSel, opts.length - 1));
  const optLines: string[] = [];
  optHits = [];
  const ow = lay.optW;
  optLines.push(new Row(ow).add(L(" 選項", " Options"), t.accent, t.sideBg, true).pad(t.sideBg));
  opts.forEach((o, i) => {
    const cur = i === optSel && !prompt;
    const rbg = cur ? t.sideSel : t.sideBg;
    const val = o.value();
    const arrows = o.change ? ["‹ ", " ›"] : ["", ""];
    optHits.push({ y: 1 + optLines.length, idx: i });
    optLines.push(
      new Row(ow)
        .add(" " + padR(o.label, 9), t.hint, rbg)
        .add(arrows[0]!, cur ? t.accent : t.hint, rbg)
        .add(ell(val, ow - 15), cur ? t.tabActiveFg : t.sideFg, rbg, cur)
        .add(arrows[1]!, cur ? t.accent : t.hint, rbg)
        .pad(rbg),
    );
  });
  if (lay.side) {
    const acts: [string, string][] = [
      ["", ""],
      ["↑↓", L("選擇選項", "Select option")],
      ["← →", L("切換值", "Change value")],
      ["Enter", mode === "text" ? L("修改文字", "Edit text") : L("選擇圖片", "Choose image")],
      ["", ""],
      ["w", L("設為 RunOS 桌布", "Set as wallpaper")],
      ["x", L("清除桌布", "Remove wallpaper")],
      ["s / S", L("存成 .txt / .ans", "Save .txt / .ans")],
      ["y", L("複製到剪貼簿", "Copy to clipboard")],
      ["PgUp/Dn", L("捲動預覽", "Scroll preview")],
      ["?", L("說明　q 離開", "Help   q Quit")],
    ];
    for (const [k, v] of acts) optLines.push(new Row(ow).add(" " + padR(k, 9), t.accent, t.sideBg, true).add(v, t.sideFg, t.sideBg).pad(t.sideBg));
  }
  while (optLines.length < lay.optH) optLines.push(new Row(ow).pad(t.sideBg));

  // 預覽
  const aw = artWidth(art);
  const pvLines: string[] = [];
  const pw = lay.pvW;
  const sizeInfo = art.length ? `${aw} × ${art.length}` : "";
  pvLines.push(new Row(pw).add(L(" 預覽", " Preview"), t.accent, bg, true).add(sizeInfo ? "  " + sizeInfo : "", t.hint, bg).add(aw > pw - 2 ? L("（比視窗寬，右邊被裁切）", " (wider than the window; right side cropped)") : "", t.modified, bg).pad(bg));
  const room = lay.pvH - 1;
  scroll = Math.max(0, Math.min(scroll, Math.max(0, art.length - room)));
  if (artError) pvLines.push(new Row(pw).pad(bg), new Row(pw).add("  " + artError, t.hint, bg).pad(bg));
  for (let i = 0; i < room && !artError; i++) {
    const r = art[scroll + i];
    const row = new Row(pw).add(" ", 0, bg);
    if (r) {
      for (const c of r) {
        if (row.w >= pw) break;
        row.add(c.ch, c.fg ?? t.editorFg, c.bg ?? bg);
      }
    }
    pvLines.push(row.pad(bg));
  }
  while (pvLines.length < lay.pvH) pvLines.push(new Row(pw).pad(bg));

  if (lay.side) for (let i = 0; i < rows - 3; i++) lines.push(optLines[i]! + FG(t.border) + BG(bg) + "│" + pvLines[i]!);
  else lines.push(...optLines.slice(0, lay.optH), ...pvLines.slice(0, lay.pvH));

  // 狀態列
  const more = art.length > room ? L(`　第 ${scroll + 1}–${Math.min(art.length, scroll + room)} 行，共 ${art.length} 行`, `  ·  lines ${scroll + 1}–${Math.min(art.length, scroll + room)} of ${art.length}`) : "";
  lines.push(new Row(cols).add(` ${mode === "text" ? L("文字模式", "Text mode") : L("圖片模式", "Image mode")}${more}`, t.statusFg, t.statusBg).pad(t.statusBg));

  // 訊息 / 提示列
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
  } else if (message && Date.now() - messageTime < MESSAGE_MS) msg.add(" " + message, t.msgFg, t.msgBg);
  else msg.add(L(" Tab 文字/圖片  ↑↓ 選項  ←→ 切換  Enter 修改  w 設為桌布  s/S 存檔  y 複製  ? 說明  q 離開", " Tab text/image  ↑↓ option  ←→ change  Enter edit  w wallpaper  s/S save  y copy  ? help  q quit"), t.hint, t.msgBg);
  lines.push(msg.pad(t.msgBg));

  let out = "\x1b[?25l\x1b[H" + lines.slice(0, rows).join("\r\n");
  if (helpOpen) out += renderHelp(cols, rows, t);
  if (cursorX !== null) out += `\x1b[${rows};${cursorX + 1}H\x1b[6 q\x1b[?25h`;
  process.stdout.write(out);
}

const HELP: [string, string][] = [
  ["Tab", L("切換文字 / 圖片模式", "Switch text / image mode")],
  ["↑↓ / k j", L("選擇選項", "Select an option")],
  ["← → / h l", L("切換選項的值（也可以點選項）", "Change the value (or click the option)")],
  ["Enter", L("修改文字 / 選擇圖片（Tab 補全路徑）", "Edit text / choose image (Tab completes paths)")],
  ["PgUp PgDn", L("捲動預覽（也可以用滾輪）", "Scroll the preview (or use the wheel)")],
  ["0", L("圖片寬度改回自動（符合視窗）", "Image width back to auto (fit window)")],
  ["", ""],
  ["w", L("設為 RunOS 桌布，RunOS 會自動更新", "Set as RunOS wallpaper (updates live)")],
  ["x", L("清除桌布，恢復 RunOS 標誌", "Remove wallpaper, restore RunOS logo")],
  ["s / S", L("存成純文字 .txt / 彩色 .ans", "Save as plain .txt / color .ans")],
  ["y", L("複製純文字到剪貼簿", "Copy plain text to the clipboard")],
  ["", ""],
  ["q / Ctrl-Q", L("離開", "Quit")],
];

function renderHelp(cols: number, rows: number, t: Theme) {
  const keyW = Math.max(...HELP.map(([k]) => strW(k)));
  const w = Math.min(cols - 2, keyW + 44);
  const h = Math.min(rows, HELP.length + 4);
  const x = Math.floor((cols - w) / 2);
  const y = Math.max(0, Math.floor((rows - h) / 2));
  const pbg = t.sideBg;
  let s = "";
  const line = (i: number, text: string) => (s += `\x1b[${y + i + 1};${x + 1}H` + text);
  line(0, new Row(w).add(L(` RunAscii ${VERSION} 快捷鍵`, ` RunAscii ${VERSION} shortcuts`), t.accentFg, t.accent, true).pad(t.accent));
  line(1, new Row(w).pad(pbg));
  for (let i = 0; i < h - 4; i++) {
    const [k, v] = HELP[i] ?? ["", ""];
    line(i + 2, new Row(w).add("  " + padR(k, keyW) + "   ", t.accent, pbg, true).add(v, t.sideFg, pbg).pad(pbg));
  }
  line(h - 2, new Row(w).pad(pbg));
  line(h - 1, new Row(w).add(L("  按任意鍵關閉", "  Press any key to close"), t.hint, pbg).pad(pbg));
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
    if (pasting) {
      let j = i;
      while (j < s.length && !s.startsWith("\x1b[201~", j)) j++;
      keys.push({ name: "text", text: s.slice(i, j).replace(/[\r\n]+/g, " ") });
      i = j;
      continue;
    }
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

function handleKey(k: Key) {
  if (k.name === "mouse") return handleMouse(k.mouse!);
  if (k.name === "ctrl-q") return quit();
  if (helpOpen) {
    helpOpen = false;
    return;
  }
  if (prompt) return promptKey(k);
  const opts = options();
  const o = opts[optSel];
  const room = layout().pvH - 2;
  switch (k.name) {
    case "tab":
    case "backtab":
      mode = mode === "text" ? "image" : "text";
      optSel = 0;
      return;
    case "up": return void (optSel = Math.max(0, optSel - 1));
    case "down": return void (optSel = Math.min(opts.length - 1, optSel + 1));
    case "left": return o?.change?.(-1);
    case "right": return o?.change?.(1);
    case "enter": return o?.edit ? o.edit() : o?.change?.(1);
    case "pageup": return void (scroll = Math.max(0, scroll - room));
    case "pagedown": return void (scroll += room);
    case "home": return void (scroll = 0);
    case "end": return void (scroll = art.length);
    case "ctrl-c": return quit();
  }
  if (k.name !== "text") return;
  switch (k.text) {
    case "k": return void (optSel = Math.max(0, optSel - 1));
    case "j": return void (optSel = Math.min(opts.length - 1, optSel + 1));
    case "h": return o?.change?.(-1);
    case "l": return o?.change?.(1);
    case "w":
    case "W": return setWallpaper();
    case "x":
    case "X": return clearWallpaper();
    case "s": return saveArt(false);
    case "S": return saveArt(true);
    case "y": return copyArt();
    case "0":
      if (mode === "image") imgOpts.width = 0;
      return;
    case "?": return void (helpOpen = true);
    case "q": return quit();
  }
}

function handleMouse(m: { b: number; x: number; y: number; release: boolean }) {
  if (m.release || m.b & 32) return;
  if (helpOpen) return void (helpOpen = false);
  if (prompt) return;
  if (m.b & 64) return void (scroll = Math.max(0, scroll + (m.b & 1 ? 3 : -3)));
  if ((m.b & 3) !== 0) return;
  if (m.y === 0) {
    const tab = tabHits.find((h) => m.x >= h.x0 && m.x < h.x1);
    if (tab) mode = tab.m;
    return;
  }
  const hit = optHits.find((h) => h.y === m.y);
  if (hit && m.x < layout().optW) {
    const o = options()[hit.idx];
    if (hit.idx === optSel) o?.edit ? o.edit() : o?.change?.(1);
    optSel = hit.idx;
  }
}

// ────────────────────────────── 啟動與結束 ──────────────────────────────

function restoreTerminal() {
  process.stdout.write("\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[0 q\x1b[0m\x1b[?1049l\x1b[?25h");
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
}

function quit(): never {
  try {
    rmSync(TMP, { recursive: true, force: true });
  } catch {}
  restoreTerminal();
  process.exit(0);
}

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error(L("RunAscii 需要在終端機中執行", "RunAscii must be run in a terminal"));
  process.exit(1);
}

// 參數：圖片檔就進圖片模式，否則當成文字
{
  const args = process.argv.slice(2);
  if (args.length === 1 && existsSync(args[0]!) && statSync(args[0]!).isFile()) {
    imgOpts.path = resolve(args[0]!);
    mode = "image";
  } else if (args.length) textOpts.text = args.join(" ");
}

process.on("uncaughtException", (e) => {
  restoreTerminal();
  console.error(e);
  process.exit(1);
});
process.on("SIGTERM", quit);
process.on("SIGHUP", quit);

process.stdout.write("\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?2004h\x1b[?25l\x1b]0;" + L("字元畫", "ASCII Art") + "\x07");
process.stdin.setRawMode(true);
process.stdin.resume();

const decoder = new TextDecoder();
process.stdin.on("data", (buf: Buffer) => {
  for (const k of parseKeys(decoder.decode(buf, { stream: true }))) handleKey(k);
  render();
});
process.stdout.on("resize", () => {
  artKey = ""; // 文字模式依寬度換行
  render();
});
render();
