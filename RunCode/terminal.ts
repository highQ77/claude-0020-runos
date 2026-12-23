/**
 * RunCode 內嵌終端機
 *
 * VTerm：一個精簡的 VT100 / xterm 終端機模擬器，把 shell 的輸出轉成字元格。
 * TerminalPanel：用 Bun 內建的 PTY 啟動 shell，並提供捲動歷史。
 */

import type { Subprocess } from "bun";
import { L } from "./i18n";
import { BG, FG, xterm256, type Theme } from "./themes";

export interface Cell {
  ch: string; // "" 代表全形字的右半格
  fg: number; // -1 預設色；0–255 調色盤；TRUECOLOR | 0xrrggbb
  bg: number;
  fl: number; // 樣式旗標
}

export const F_BOLD = 1;
export const F_DIM = 2;
export const F_ITALIC = 4;
export const F_UNDER = 8;
export const F_INVERSE = 16;
export const F_STRIKE = 32;
const TRUECOLOR = 0x1000000;

const enum St {
  Ground,
  Escape,
  Csi,
  Str, // OSC / DCS 等字串，直到 BEL 或 ESC \
  Skip, // 略過一個字元（字元集指定）
}

export class VTerm {
  cols: number;
  rows: number;
  main: Cell[][];
  alt: Cell[][] | null = null;
  grid: Cell[][];
  scrollback: Cell[][] = [];
  maxScrollback = 3000;

  cx = 0;
  cy = 0;
  wrapPending = false;
  fg = -1;
  bg = -1;
  fl = 0;
  top = 0;
  bottom: number;
  saved = { cx: 0, cy: 0, fg: -1, bg: -1, fl: 0 };

  cursorVisible = true;
  appCursor = false;
  bracketedPaste = false;
  autowrap = true;
  title = "";
  mouseMode = 0; // 0 關閉；1000 點擊；1002 點擊 + 拖曳；1003 所有移動
  mouseSgr = false; // 1006 SGR 滑鼠編碼
  cursorStyle = 0; // DECSCUSR：0 預設、2 方塊、4 底線、6 直線

  private st = St.Ground;
  private buf = "";
  private strIsOsc = false;
  private strEsc = false;

  constructor(cols: number, rows: number, private respond: (s: string) => void) {
    this.cols = cols;
    this.rows = rows;
    this.bottom = rows - 1;
    this.main = this.makeGrid();
    this.grid = this.main;
  }

  private blank(): Cell {
    return { ch: " ", fg: -1, bg: this.bg, fl: 0 };
  }
  private blankRow(): Cell[] {
    return Array.from({ length: this.cols }, () => this.blank());
  }
  private makeGrid(): Cell[][] {
    return Array.from({ length: this.rows }, () => this.blankRow());
  }

  write(s: string) {
    for (const ch of s) {
      const c = ch.codePointAt(0)!;
      switch (this.st) {
        case St.Ground:
          if (c >= 0x20 && c !== 0x7f) this.print(ch);
          else this.control(c);
          break;
        case St.Escape:
          this.escape(ch);
          break;
        case St.Csi:
          if (c >= 0x40 && c <= 0x7e) {
            this.st = St.Ground;
            this.csi(ch);
          } else if (c < 0x20) this.control(c);
          else if ((this.buf += ch).length > 64) this.st = St.Ground;
          break;
        case St.Str:
          if (c === 0x07) this.endStr();
          else if (this.strEsc) {
            this.strEsc = false;
            if (ch === "\\") this.endStr();
          } else if (c === 0x1b) this.strEsc = true;
          else if (this.buf.length < 4096) this.buf += ch;
          break;
        case St.Skip:
          this.st = St.Ground;
          break;
      }
    }
  }

  private control(c: number) {
    switch (c) {
      case 0x08:
        if (this.cx > 0) this.cx--;
        this.wrapPending = false;
        break;
      case 0x09:
        this.cx = Math.min(this.cols - 1, (Math.floor(this.cx / 8) + 1) * 8);
        break;
      case 0x0a:
      case 0x0b:
      case 0x0c:
        this.lineFeed();
        break;
      case 0x0d:
        this.cx = 0;
        this.wrapPending = false;
        break;
      case 0x1b:
        this.st = St.Escape;
        break;
    }
  }

  private escape(ch: string) {
    this.st = St.Ground;
    switch (ch) {
      case "[":
        this.st = St.Csi;
        this.buf = "";
        break;
      case "]":
      case "P":
      case "X":
      case "^":
      case "_":
        this.st = St.Str;
        this.strIsOsc = ch === "]";
        this.strEsc = false;
        this.buf = "";
        break;
      case "(": case ")": case "*": case "+": case "-": case ".": case "/": case "#": case "%":
        this.st = St.Skip;
        break;
      case "7":
        this.saveCursor();
        break;
      case "8":
        this.restoreCursor();
        break;
      case "D":
        this.lineFeed();
        break;
      case "E":
        this.cx = 0;
        this.lineFeed();
        break;
      case "M":
        this.reverseIndex();
        break;
      case "c":
        this.reset();
        break;
    }
  }

  private endStr() {
    this.st = St.Ground;
    if (!this.strIsOsc) return;
    const m = /^([012]);(.*)$/s.exec(this.buf);
    if (m) this.title = m[2]!;
  }

  private print(ch: string) {
    const w = ch.charCodeAt(0) < 0x7f ? 1 : Bun.stringWidth(ch);
    if (w === 0) {
      // 組合字元：附加到前一格
      let x = this.wrapPending ? this.cx : this.cx - 1;
      const row = this.grid[this.cy]!;
      if (x >= 0 && row[x]!.ch === "" && x > 0) x--;
      if (x >= 0) row[x]!.ch += ch;
      return;
    }
    if (this.wrapPending) {
      this.wrapPending = false;
      if (this.autowrap) {
        this.cx = 0;
        this.lineFeed();
      }
    }
    if (this.cx + w > this.cols) {
      if (this.autowrap) {
        this.cx = 0;
        this.lineFeed();
      } else this.cx = this.cols - w;
    }
    const row = this.grid[this.cy]!;
    this.clearWide(row, this.cx);
    if (w === 2) this.clearWide(row, this.cx + 1);
    row[this.cx] = { ch, fg: this.fg, bg: this.bg, fl: this.fl };
    if (w === 2) row[this.cx + 1] = { ch: "", fg: this.fg, bg: this.bg, fl: this.fl };
    this.cx += w;
    if (this.cx >= this.cols) {
      this.cx = this.cols - 1;
      this.wrapPending = true;
    }
  }

  /** 覆寫到全形字的一半時，把另一半清掉 */
  private clearWide(row: Cell[], x: number) {
    const c = row[x];
    if (!c) return;
    if (c.ch === "" && x > 0) row[x - 1] = this.blank();
    if (row[x + 1]?.ch === "") row[x + 1] = this.blank();
  }

  private lineFeed() {
    this.wrapPending = false;
    if (this.cy === this.bottom) this.scrollUp(1);
    else if (this.cy < this.rows - 1) this.cy++;
  }

  private reverseIndex() {
    this.wrapPending = false;
    if (this.cy === this.top) this.scrollDown(1);
    else if (this.cy > 0) this.cy--;
  }

  private scrollUp(n: number) {
    for (let i = 0; i < n; i++) {
      const [line] = this.grid.splice(this.top, 1);
      if (this.grid === this.main && this.top === 0 && line) {
        this.scrollback.push(line);
        if (this.scrollback.length > this.maxScrollback) this.scrollback.shift();
      }
      this.grid.splice(this.bottom, 0, this.blankRow());
    }
  }

  private scrollDown(n: number) {
    for (let i = 0; i < n; i++) {
      this.grid.splice(this.bottom, 1);
      this.grid.splice(this.top, 0, this.blankRow());
    }
  }

  private erase(row: Cell[], from: number, to: number) {
    for (let x = Math.max(0, from); x < Math.min(this.cols, to); x++) row[x] = this.blank();
  }

  private saveCursor() {
    this.saved = { cx: this.cx, cy: this.cy, fg: this.fg, bg: this.bg, fl: this.fl };
  }

  private restoreCursor() {
    ({ cx: this.cx, cy: this.cy, fg: this.fg, bg: this.bg, fl: this.fl } = this.saved);
    this.cx = Math.min(this.cx, this.cols - 1);
    this.cy = Math.min(this.cy, this.rows - 1);
    this.wrapPending = false;
  }

  reset() {
    this.fg = -1;
    this.bg = -1;
    this.fl = 0;
    this.main = this.makeGrid();
    this.alt = null;
    this.grid = this.main;
    this.cx = this.cy = 0;
    this.top = 0;
    this.bottom = this.rows - 1;
    this.wrapPending = false;
    this.cursorVisible = true;
    this.appCursor = false;
    this.bracketedPaste = false;
    this.autowrap = true;
    this.mouseMode = 0;
    this.mouseSgr = false;
    this.cursorStyle = 0;
  }

  private csi(final: string) {
    let b = this.buf;
    let priv = "";
    if (/^[?>=<]/.test(b)) {
      priv = b[0]!;
      b = b.slice(1);
    }
    const inter = /[ -/]+$/.exec(b)?.[0] ?? "";
    if (inter) {
      b = b.slice(0, -inter.length);
      if (inter === "!" && final === "p") this.reset(); // 軟重設
      else if (inter === " " && final === "q") this.cursorStyle = parseInt(b, 10) || 0; // 游標形狀
      return;
    }
    const ps = b.split(";");
    const num = (i: number, def: number) => {
      const v = parseInt(ps[i] ?? "", 10);
      return isNaN(v) ? def : v;
    };
    const n1 = () => Math.max(1, num(0, 1));
    const clampX = (x: number) => Math.max(0, Math.min(this.cols - 1, x));
    const clampY = (y: number) => Math.max(0, Math.min(this.rows - 1, y));
    const row = this.grid[this.cy]!;
    if (final !== "m") this.wrapPending = false;

    switch (final) {
      case "A":
        this.cy = Math.max(this.cy < this.top ? 0 : this.top, this.cy - n1());
        break;
      case "B":
      case "e":
        this.cy = Math.min(this.cy > this.bottom ? this.rows - 1 : this.bottom, this.cy + n1());
        break;
      case "C":
      case "a":
        this.cx = clampX(this.cx + n1());
        break;
      case "D":
        this.cx = clampX(this.cx - n1());
        break;
      case "E":
        this.cx = 0;
        this.cy = clampY(this.cy + n1());
        break;
      case "F":
        this.cx = 0;
        this.cy = clampY(this.cy - n1());
        break;
      case "G":
      case "`":
        this.cx = clampX(num(0, 1) - 1);
        break;
      case "d":
        this.cy = clampY(num(0, 1) - 1);
        break;
      case "H":
      case "f":
        this.cy = clampY(num(0, 1) - 1);
        this.cx = clampX(num(1, 1) - 1);
        break;
      case "J": {
        const m = num(0, 0);
        if (m === 0) {
          this.erase(row, this.cx, this.cols);
          for (let y = this.cy + 1; y < this.rows; y++) this.erase(this.grid[y]!, 0, this.cols);
        } else if (m === 1) {
          this.erase(row, 0, this.cx + 1);
          for (let y = 0; y < this.cy; y++) this.erase(this.grid[y]!, 0, this.cols);
        } else {
          for (let y = 0; y < this.rows; y++) this.erase(this.grid[y]!, 0, this.cols);
          if (m === 3) this.scrollback = [];
        }
        break;
      }
      case "K": {
        const m = num(0, 0);
        if (m === 0) this.erase(row, this.cx, this.cols);
        else if (m === 1) this.erase(row, 0, this.cx + 1);
        else this.erase(row, 0, this.cols);
        break;
      }
      case "L":
        if (this.cy >= this.top && this.cy <= this.bottom) {
          for (let i = 0; i < n1(); i++) {
            this.grid.splice(this.bottom, 1);
            this.grid.splice(this.cy, 0, this.blankRow());
          }
          this.cx = 0;
        }
        break;
      case "M":
        if (this.cy >= this.top && this.cy <= this.bottom) {
          for (let i = 0; i < n1(); i++) {
            this.grid.splice(this.cy, 1);
            this.grid.splice(this.bottom, 0, this.blankRow());
          }
          this.cx = 0;
        }
        break;
      case "@": {
        const k = Math.min(n1(), this.cols - this.cx);
        row.splice(this.cx, 0, ...Array.from({ length: k }, () => this.blank()));
        row.length = this.cols;
        break;
      }
      case "P":
        row.splice(this.cx, Math.min(n1(), this.cols - this.cx));
        while (row.length < this.cols) row.push(this.blank());
        break;
      case "X":
        this.erase(row, this.cx, this.cx + n1());
        break;
      case "S":
        if (!priv) this.scrollUp(n1());
        break;
      case "T":
        if (!priv && ps.length <= 1) this.scrollDown(n1());
        break;
      case "m":
        if (!priv) this.sgr(ps);
        break;
      case "r":
        if (!priv) {
          const t = num(0, 1) - 1;
          const bt = num(1, this.rows) - 1;
          if (t < bt && bt < this.rows) (this.top = Math.max(0, t)), (this.bottom = bt);
          else (this.top = 0), (this.bottom = this.rows - 1);
          this.cx = this.cy = 0;
        }
        break;
      case "h":
      case "l":
        if (priv === "?") for (const p of ps) this.setMode(parseInt(p, 10), final === "h");
        break;
      case "s":
        if (!priv) this.saveCursor();
        break;
      case "u":
        if (!priv) this.restoreCursor();
        break;
      case "n":
        if (!priv && num(0, 0) === 6) this.respond(`\x1b[${this.cy + 1};${this.cx + 1}R`);
        else if (!priv && num(0, 0) === 5) this.respond("\x1b[0n");
        break;
      case "c":
        if (!priv && num(0, 0) === 0) this.respond("\x1b[?62;22c");
        else if (priv === ">") this.respond("\x1b[>0;10;1c");
        break;
    }
  }

  private setMode(p: number, on: boolean) {
    switch (p) {
      case 1:
        this.appCursor = on;
        break;
      case 7:
        this.autowrap = on;
        break;
      case 25:
        this.cursorVisible = on;
        break;
      case 2004:
        this.bracketedPaste = on;
        break;
      case 1000:
      case 1002:
      case 1003:
        this.mouseMode = on ? p : 0;
        break;
      case 1006:
        this.mouseSgr = on;
        break;
      case 1048:
        if (on) this.saveCursor();
        else this.restoreCursor();
        break;
      case 47:
      case 1047:
      case 1049:
        if (on) {
          if (p === 1049) this.saveCursor();
          if (!this.alt) {
            this.alt = this.makeGrid();
            this.grid = this.alt;
          }
        } else {
          if (this.alt) {
            this.grid = this.main;
            this.alt = null;
          }
          if (p === 1049) this.restoreCursor();
        }
        this.top = 0;
        this.bottom = this.rows - 1;
        break;
    }
  }

  private sgr(ps: string[]) {
    for (let i = 0; i < ps.length; i++) {
      const t = ps[i]!;
      if (t.includes(":")) {
        // 冒號格式：38:2::r:g:b、38:5:n、4:3 等
        const sub = t.split(":").map((x) => parseInt(x, 10) || 0);
        const kind = sub[0];
        if (kind === 38 || kind === 48) {
          let col = -1;
          if (sub[1] === 5) col = sub[2] ?? -1;
          else if (sub[1] === 2) {
            const [r = 0, g = 0, bl = 0] = sub.slice(-3);
            col = TRUECOLOR | (r << 16) | (g << 8) | bl;
          }
          if (kind === 38) this.fg = col;
          else this.bg = col;
        } else if (kind === 4) this.fl = sub[1] ? this.fl | F_UNDER : this.fl & ~F_UNDER;
        continue;
      }
      const v = t === "" ? 0 : parseInt(t, 10);
      if (v === 0) (this.fg = -1), (this.bg = -1), (this.fl = 0);
      else if (v === 1) this.fl |= F_BOLD;
      else if (v === 2) this.fl |= F_DIM;
      else if (v === 3) this.fl |= F_ITALIC;
      else if (v === 4) this.fl |= F_UNDER;
      else if (v === 7) this.fl |= F_INVERSE;
      else if (v === 9) this.fl |= F_STRIKE;
      else if (v === 21 || v === 22) this.fl &= ~(F_BOLD | F_DIM);
      else if (v === 23) this.fl &= ~F_ITALIC;
      else if (v === 24) this.fl &= ~F_UNDER;
      else if (v === 27) this.fl &= ~F_INVERSE;
      else if (v === 29) this.fl &= ~F_STRIKE;
      else if (v >= 30 && v <= 37) this.fg = v - 30;
      else if (v === 39) this.fg = -1;
      else if (v >= 40 && v <= 47) this.bg = v - 40;
      else if (v === 49) this.bg = -1;
      else if (v >= 90 && v <= 97) this.fg = v - 90 + 8;
      else if (v >= 100 && v <= 107) this.bg = v - 100 + 8;
      else if (v === 38 || v === 48) {
        const mode = parseInt(ps[i + 1] ?? "", 10);
        let col = -1;
        if (mode === 5) {
          col = parseInt(ps[i + 2] ?? "", 10) || 0;
          i += 2;
        } else if (mode === 2) {
          const r = parseInt(ps[i + 2] ?? "", 10) || 0;
          const g = parseInt(ps[i + 3] ?? "", 10) || 0;
          const bl = parseInt(ps[i + 4] ?? "", 10) || 0;
          col = TRUECOLOR | (r << 16) | (g << 8) | bl;
          i += 4;
        }
        if (v === 38) this.fg = col;
        else this.bg = col;
      }
    }
  }

  resize(cols: number, rows: number) {
    if (cols === this.cols && rows === this.rows) return;
    this.cols = cols;
    this.rows = rows;
    const fix = (g: Cell[][], active: boolean) => {
      for (const row of g) {
        if (row.length > cols) {
          row.length = cols;
          const last = row[cols - 1]!;
          if (last.ch !== "" && Bun.stringWidth(last.ch) === 2) row[cols - 1] = { ch: " ", fg: -1, bg: -1, fl: 0 };
        } else while (row.length < cols) row.push({ ch: " ", fg: -1, bg: -1, fl: 0 });
      }
      if (g.length > rows) {
        // 優先把上面的行推進捲動歷史，讓游標留在畫面內
        const fromTop = active ? Math.min(g.length - rows, Math.max(0, this.cy - rows + 1)) : 0;
        const removed = g.splice(0, fromTop);
        if (g === this.main) this.scrollback.push(...removed);
        if (active) this.cy -= fromTop;
        g.length = rows;
      } else while (g.length < rows) g.push(Array.from({ length: cols }, () => ({ ch: " ", fg: -1, bg: -1, fl: 0 })));
    };
    fix(this.main, this.grid === this.main);
    if (this.alt) fix(this.alt, this.grid === this.alt);
    this.top = 0;
    this.bottom = rows - 1;
    this.cx = Math.min(this.cx, cols - 1);
    this.cy = Math.max(0, Math.min(this.cy, rows - 1));
    this.wrapPending = false;
  }
}

// ────────────────────────────── 繪製一列字元格 ──────────────────────────────

function colorOf(c: number, t: Theme, def: string): string | number {
  if (c < 0) return def;
  if (c >= TRUECOLOR) return c & 0xffffff;
  if (c < 16) return t.ansi[c]!;
  return xterm256(c);
}

/** 字元格的實際前景 / 背景色（已套用佈景主題與反白） */
export function cellColors(c: Cell, t: Theme): [string | number, string | number] {
  let f = colorOf(c.fg, t, t.termFg);
  let b = colorOf(c.bg, t, t.termBg);
  if (c.fl & F_INVERSE) [f, b] = [b, f];
  return [f, b];
}

/** 把一列字元格轉成剛好 width 欄寬的 ANSI 字串 */
export function renderCells(row: Cell[] | undefined, width: number, t: Theme): string {
  let s = "";
  let key = "";
  let col = 0;
  let skipNext = false;
  if (row) {
    for (let x = 0; x < row.length && col < width; x++) {
      const c = row[x]!;
      if (skipNext) {
        skipNext = false;
        continue;
      }
      let f = colorOf(c.fg, t, t.termFg);
      let b = colorOf(c.bg, t, t.termBg);
      if (c.fl & F_INVERSE) [f, b] = [b, f];
      const k = `${f}|${b}|${c.fl}`;
      if (k !== key) {
        key = k;
        s += "\x1b[0m";
        if (c.fl & F_BOLD) s += "\x1b[1m";
        if (c.fl & F_DIM) s += "\x1b[2m";
        if (c.fl & F_ITALIC) s += "\x1b[3m";
        if (c.fl & F_UNDER) s += "\x1b[4m";
        if (c.fl & F_STRIKE) s += "\x1b[9m";
        s += FG(f) + BG(b);
      }
      const wide = row[x + 1]?.ch === "";
      if (c.ch === "") {
        s += " "; // 沒有左半邊的右半格
        col++;
      } else if (wide) {
        if (col + 2 > width) {
          s += " ";
          col++;
        } else {
          s += c.ch;
          col += 2;
          skipNext = true;
        }
      } else {
        s += c.ch;
        col++;
      }
    }
  }
  return s + "\x1b[0m" + BG(t.termBg) + " ".repeat(Math.max(0, width - col));
}

// ────────────────────────────── 終端機面板（PTY + shell） ──────────────────────────────

export class TerminalPanel {
  vt: VTerm | null = null;
  proc: Subprocess | null = null;
  exited = false;
  scroll = 0; // 往上捲了幾行

  constructor(
    private cwd: string,
    private onUpdate: () => void,
    private opts: { cmd?: string[]; program?: string } = {}, // 預設執行使用者的 shell
  ) {}

  get started() {
    return this.vt !== null;
  }

  get shellName() {
    return (process.env.SHELL || "/bin/zsh").split("/").pop()!;
  }

  start(cols: number, rows: number) {
    if (!this.vt) this.vt = new VTerm(cols, rows, (s) => this.send(s));
    else this.vt.resize(cols, rows);
    const vt = this.vt;
    if (this.exited) vt.write("\r\n"); // 重新啟動：不要接在上次的結束訊息後面
    this.exited = false;
    this.scroll = 0;
    const decoder = new TextDecoder();
    const shell = process.env.SHELL || "/bin/zsh";
    const proc = Bun.spawn(this.opts.cmd ?? [shell, "-l"], {
      cwd: this.cwd,
      env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: this.opts.program ?? "RunCode" },
      terminal: {
        cols,
        rows,
        name: "xterm-256color",
        data: (_t, data) => {
          vt.write(decoder.decode(data, { stream: true }));
          this.onUpdate();
        },
      },
    });
    this.proc = proc;
    proc.exited.then((code) => {
      if (this.proc !== proc) return;
      this.exited = true;
      vt.write(`\x1b[0m\r\n\x1b[2m${L(`[程序已結束（代碼 ${code}），按 Enter 重新啟動]`, `[process exited (code ${code}); press Enter to restart]`)}\x1b[0m`);
      this.onUpdate();
    });
  }

  send(s: string) {
    if (this.exited || !this.proc) return;
    this.proc.terminal?.write(s);
  }

  /** 使用者的按鍵（原始位元組）送進 shell */
  input(s: string) {
    const vt = this.vt;
    if (!vt) return;
    if (this.exited) {
      if (s.includes("\r")) this.start(vt.cols, vt.rows);
      return;
    }
    this.scroll = 0;
    let out = s;
    if (!vt.bracketedPaste) out = out.replaceAll("\x1b[200~", "").replaceAll("\x1b[201~", "");
    if (vt.appCursor) out = out.replace(/\x1b\[([ABCDHF])/g, "\x1bO$1");
    this.send(out);
  }

  resize(cols: number, rows: number) {
    if (!this.vt || (this.vt.cols === cols && this.vt.rows === rows)) return;
    this.vt.resize(cols, rows);
    try {
      if (!this.exited) this.proc?.terminal?.resize(cols, rows);
    } catch {}
  }

  scrollBy(delta: number) {
    const vt = this.vt;
    if (!vt || vt.alt) return;
    this.scroll = Math.max(0, Math.min(vt.scrollback.length, this.scroll + delta));
  }

  /** 畫面上第 i 列要顯示的內容（考慮捲動歷史） */
  rowAt(i: number): Cell[] | undefined {
    const vt = this.vt;
    if (!vt) return undefined;
    if (vt.grid !== vt.main) return vt.grid[i];
    const sb = vt.scrollback;
    const idx = sb.length - this.scroll + i;
    return idx < sb.length ? sb[idx] : vt.grid[idx - sb.length];
  }

  kill() {
    try {
      this.proc?.kill("SIGHUP");
    } catch {}
    try {
      this.proc?.terminal?.close();
    } catch {}
  }
}
