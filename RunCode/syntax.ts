/**
 * RunCode 語法高亮
 *
 * 每一行高亮時會帶入「上一行結束時的狀態」（例如是否還在多行註解、HTML 標籤、
 * <script> 區塊裡），回傳這一行的顏色分類和結束狀態。
 */

import { basename, extname } from "node:path";
import type { Theme } from "./themes";

export const HL = { Normal: 0, Comment: 1, Keyword: 2, Type: 3, String: 4, Number: 5, Punct: 6 } as const;

export function hlColor(cls: number, t: Theme) {
  return [t.editorFg, t.comment, t.keyword, t.type, t.string, t.number, t.comment][cls] ?? t.editorFg;
}

/** 多行區塊：開頭、結尾、顏色、是否處理反斜線跳脫 */
type Block = [open: string, close: string, cls: number, escapes?: boolean];

export interface Syntax {
  name: string;
  kind: "generic" | "html" | "css";
  exts: string[];
  filenames?: string[]; // 沒有副檔名的特殊檔名，例如 .zshrc
  shebang?: RegExp; // 第一行 #! 的直譯器
  keywords: Set<string>;
  types: Set<string>;
  lineComment?: string;
  blocks?: Block[];
  strings: string;
  numbers: boolean;
  markdown?: boolean;
  shell?: boolean; // $變數、# 前面要有空白才是註解
  decorators?: boolean; // Python @decorator
  stringPrefixes?: boolean; // Python f"..." r"..." b"..."
}

const words = (s: string) => new Set(s.split(/\s+/).filter(Boolean));

const JS: Syntax = {
  name: "TypeScript/JavaScript",
  kind: "generic",
  exts: [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"],
  shebang: /\b(node|bun|deno)\b/,
  keywords: words(`break case catch class const continue debugger default delete do else
    export extends finally for function if import in instanceof let new return super switch
    this throw try typeof var void while with yield async await of static get set from as
    implements interface private protected public enum type namespace declare abstract
    readonly keyof infer is satisfies`),
  types: words(`true false null undefined NaN Infinity string number boolean any unknown never
    object symbol bigint Array Object String Number Boolean Promise Map Set Date RegExp Error
    JSON Math console Bun process window document`),
  lineComment: "//",
  blocks: [
    ["/*", "*/", HL.Comment],
    ["`", "`", HL.String, true], // 樣板字串可以跨行
  ],
  strings: `"'`,
  numbers: true,
};

const CSS: Syntax = {
  name: "CSS",
  kind: "css",
  exts: [".css"],
  keywords: words(""),
  types: words(""),
  strings: `"'`,
  numbers: true,
};

const SCSS: Syntax = { ...CSS, name: "SCSS/Less", exts: [".scss", ".less"], lineComment: "//" };

const HTML: Syntax = {
  name: "HTML",
  kind: "html",
  exts: [".html", ".htm", ".xhtml", ".vue", ".svelte", ".xml", ".svg"],
  keywords: words(""),
  types: words(""),
  strings: `"'`,
  numbers: false,
};

const PYTHON: Syntax = {
  name: "Python",
  kind: "generic",
  exts: [".py", ".pyw", ".pyi"],
  shebang: /\bpython/,
  keywords: words(`and as assert async await break class continue def del elif else except
    finally for from global if import in is lambda nonlocal not or pass raise return try while
    with yield match case`),
  types: words(`True False None self cls int str float complex list dict set frozenset tuple
    bool bytes bytearray object type super print len range open input isinstance issubclass
    enumerate zip map filter sorted reversed sum min max abs any all iter next repr hash id
    getattr setattr hasattr Exception ValueError TypeError KeyError IndexError RuntimeError`),
  lineComment: "#",
  blocks: [
    [`"""`, `"""`, HL.String, true], // 三引號字串 / docstring
    [`'''`, `'''`, HL.String, true],
  ],
  strings: `"'`,
  numbers: true,
  decorators: true,
  stringPrefixes: true,
};

const SHELL: Syntax = {
  name: "Shell",
  kind: "generic",
  exts: [".sh", ".bash", ".zsh", ".command"],
  filenames: [".bashrc", ".bash_profile", ".zshrc", ".zprofile", ".zshenv", ".profile", ".envrc"],
  shebang: /\b(sh|bash|zsh|dash|ksh)\b/,
  keywords: words(`if then else elif fi for while until do done case esac function in select
    return local export readonly declare typeset source exit break continue time`),
  types: words(`echo printf cd pwd test true false set unset shift read alias unalias eval exec
    trap wait kill exit source command builtin type which sudo`),
  lineComment: "#",
  strings: `"'`,
  numbers: true,
  shell: true,
};

const JSON_: Syntax = {
  name: "JSON",
  kind: "generic",
  exts: [".json", ".jsonc", ".json5", ".lock"],
  keywords: words(""),
  types: words("true false null"),
  lineComment: "//",
  blocks: [["/*", "*/", HL.Comment]],
  strings: `"`,
  numbers: true,
};

const MARKDOWN: Syntax = {
  name: "Markdown",
  kind: "generic",
  exts: [".md", ".markdown"],
  keywords: words(""),
  types: words(""),
  blocks: [["```", "```", HL.Comment]],
  strings: "`",
  numbers: false,
  markdown: true,
};

export const SYNTAXES: Syntax[] = [JS, JSON_, PYTHON, SHELL, HTML, CSS, SCSS, MARKDOWN];

/** 依副檔名、特殊檔名或第一行的 #! 判斷語言 */
export function detectSyntax(file: string | null, firstLine = ""): Syntax | null {
  if (!file) return null;
  const ext = extname(file).toLowerCase();
  const name = basename(file);
  const byName = SYNTAXES.find((s) => s.exts.includes(ext) || s.filenames?.includes(name));
  if (byName) return byName;
  if (firstLine.startsWith("#!")) return SYNTAXES.find((s) => s.shebang?.test(firstLine)) ?? null;
  return null;
}

// ────────────────────────────── 共用小工具 ──────────────────────────────

const isIdentStart = (c: string | undefined) => !!c && /[A-Za-z_$]/.test(c);
const isIdent = (c: string | undefined) => !!c && /[\w$]/.test(c);

function scanString(line: string, i: number, to: number, q: string) {
  let j = i + 1;
  while (j < to && line[j] !== q) j += line[j] === "\\" ? 2 : 1;
  return Math.min(j + 1, to);
}

function findClose(line: string, from: number, to: number, close: string, escapes: boolean) {
  for (let k = from; k < to; k++) {
    if (escapes && line[k] === "\\") {
      k++;
      continue;
    }
    if (line.startsWith(close, k)) return k;
  }
  return -1;
}

// ────────────────────────────── 一般程式語言 ──────────────────────────────

/** 狀態：0 一般；n > 0 在第 n 個多行區塊裡 */
function hlGeneric(line: string, syn: Syntax, hl: Uint8Array, state: number, from: number, to: number): number {
  const blocks = syn.blocks ?? [];
  if (syn.markdown && state === 0 && from === 0 && /^#{1,6}\s/.test(line)) {
    hl.fill(HL.Keyword, from, to);
    return 0;
  }
  let i = from;
  while (i < to) {
    if (state > 0) {
      const [, close, cls, esc] = blocks[state - 1]!;
      const end = findClose(line, i, to, close, !!esc);
      if (end < 0) {
        hl.fill(cls, i, to);
        return state;
      }
      hl.fill(cls, i, end + close.length);
      i = end + close.length;
      state = 0;
      continue;
    }
    const c = line[i]!;

    // Shell 變數：$HOME ${name} $1 $@ $?
    if (syn.shell && c === "$") {
      let j = i + 1;
      if (line[j] === "{") {
        const end = line.indexOf("}", j);
        j = end < 0 || end >= to ? to : end + 1;
      } else if (line[j] === "(") {
        j++; // $( 指令替換，只標 $(
      } else if (isIdentStart(line[j])) {
        while (j < to && /\w/.test(line[j]!)) j++;
      } else if (line[j] && /[0-9@#?$!*-]/.test(line[j]!)) j++;
      hl.fill(HL.Type, i, j);
      i = j;
      continue;
    }
    // 行註解（Shell 的 # 要在行首或空白後面）
    if (syn.lineComment && line.startsWith(syn.lineComment, i) && !(syn.shell && i > 0 && !/\s/.test(line[i - 1]!))) {
      hl.fill(HL.Comment, i, to);
      return 0;
    }
    const bi = blocks.findIndex((b) => line.startsWith(b[0], i));
    if (bi >= 0) {
      const len = blocks[bi]![0].length;
      hl.fill(blocks[bi]![2], i, i + len);
      i += len;
      state = bi + 1;
      continue;
    }
    if (syn.strings.includes(c)) {
      const j = scanString(line, i, to, c);
      hl.fill(HL.String, i, j);
      i = j;
      continue;
    }
    if (syn.decorators && c === "@" && isIdentStart(line[i + 1])) {
      let j = i + 1;
      while (j < to && /[\w.]/.test(line[j]!)) j++;
      hl.fill(HL.Type, i, j);
      i = j;
      continue;
    }
    if (syn.numbers && /[0-9]/.test(c)) {
      let j = i;
      while (j < to && /[0-9a-fA-FxXoObBn._]/.test(line[j]!)) j++;
      hl.fill(HL.Number, i, j);
      i = j;
      continue;
    }
    if (isIdentStart(c)) {
      let j = i;
      while (j < to && isIdent(line[j]) && !(syn.shell && line[j] === "$")) j++;
      const w = line.slice(i, j);
      // Python 字串前綴：f"..."、rb'...'
      if (syn.stringPrefixes && /^[rRbBfFuU]{1,2}$/.test(w) && syn.strings.includes(line[j] ?? "")) {
        const tripleIdx = blocks.findIndex((b) => line.startsWith(b[0], j));
        if (tripleIdx >= 0) {
          hl.fill(HL.String, i, j);
          i = j; // 交給三引號區塊處理
          continue;
        }
        const k = scanString(line, j, to, line[j]!);
        hl.fill(HL.String, i, k);
        i = k;
        continue;
      }
      if (syn.keywords.has(w)) hl.fill(HL.Keyword, i, j);
      else if (syn.types.has(w)) hl.fill(HL.Type, i, j);
      i = j;
      continue;
    }
    i++;
  }
  return state;
}

// ────────────────────────────── CSS / SCSS ──────────────────────────────

/**
 * 狀態 = 大括號深度 × 2 + (在註解裡 ? 1 : 0)
 * 選擇器（標籤、.class、#id）→ 關鍵字色；屬性名稱 → 型別色；數字、單位、色碼 → 數字色
 */
function hlCss(line: string, syn: Syntax, hl: Uint8Array, state: number, from: number, to: number): number {
  let depth = state >> 1;
  let inComment = (state & 1) === 1;
  let i = from;
  let atPrelude = false; // @media (...) 這種 @ 規則的條件部分，用宣告的方式高亮
  const fill = (cls: number, a: number, b: number) => hl.fill(cls, a, Math.min(b, to));

  while (i < to) {
    if (inComment) {
      const end = line.indexOf("*/", i);
      if (end < 0 || end >= to) {
        fill(HL.Comment, i, to);
        return depth * 2 + 1;
      }
      fill(HL.Comment, i, end + 2);
      i = end + 2;
      inComment = false;
      continue;
    }
    if (line.startsWith("/*", i)) {
      fill(HL.Comment, i, i + 2);
      i += 2;
      inComment = true;
      continue;
    }
    if (syn.lineComment && line.startsWith(syn.lineComment, i) && line[i - 1] !== ":") {
      fill(HL.Comment, i, to);
      break;
    }
    const c = line[i]!;
    if (c === "{") {
      depth = Math.min(depth + 1, 50);
      atPrelude = false;
      i++;
      continue;
    }
    if (c === ";") atPrelude = false;
    if (c === "}") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      const j = scanString(line, i, to, c);
      fill(HL.String, i, j);
      i = j;
      continue;
    }
    if (c === "@") {
      let j = i + 1;
      while (j < to && /[\w-]/.test(line[j]!)) j++;
      fill(HL.Keyword, i, j);
      i = j;
      atPrelude = true;
      continue;
    }
    if (line.startsWith("!important", i)) {
      fill(HL.Keyword, i, i + 10);
      i += 10;
      continue;
    }

    // 這一段是選擇器還是宣告？後面先遇到 { 就是選擇器
    const semi = line.indexOf(";", i);
    const brace = line.indexOf("{", i);
    const selector = !atPrelude && (depth === 0 || (brace >= 0 && brace < to && (semi < 0 || brace < semi)));

    if (selector) {
      if ((c === "." || c === "#") && /[\w-]/.test(line[i + 1] ?? "")) {
        let j = i + 1;
        while (j < to && /[\w-]/.test(line[j]!)) j++;
        fill(HL.Keyword, i, j);
        i = j;
      } else if (c === ":") {
        let j = i;
        while (j < to && /[:\w-]/.test(line[j]!)) j++;
        fill(HL.Type, i, j);
        i = j;
      } else if (c === "[") {
        const end = line.indexOf("]", i);
        const j = end < 0 || end >= to ? to : end + 1;
        fill(HL.Type, i, j);
        i = j;
      } else if (/[a-zA-Z*&]/.test(c)) {
        let j = i + 1;
        while (j < to && /[\w-]/.test(line[j]!)) j++;
        fill(HL.Keyword, i, j);
        i = j;
      } else i++;
      continue;
    }

    // 宣告：屬性: 值;
    if (/[a-zA-Z-]/.test(c)) {
      let j = i;
      while (j < to && /[\w-]/.test(line[j]!)) j++;
      const before = line.slice(from, i).trimEnd();
      const isProp = /^\s*:/.test(line.slice(j, to)) && (before === "" || /[;{(]$/.test(before));
      if (isProp) fill(HL.Type, i, j);
      else if (line[j] === "(") fill(HL.Keyword, i, j); // rgb( var( calc(
      i = j;
      continue;
    }
    if (c === "#" && /[0-9a-fA-F]/.test(line[i + 1] ?? "")) {
      let j = i + 1;
      while (j < to && /[0-9a-fA-F]/.test(line[j]!)) j++;
      fill(HL.Number, i, j);
      i = j;
      continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(line[i + 1] ?? ""))) {
      let j = i;
      while (j < to && /[0-9.]/.test(line[j]!)) j++;
      while (j < to && /[a-zA-Z%]/.test(line[j]!)) j++; // 單位：px em rem % vh s
      fill(HL.Number, i, j);
      i = j;
      continue;
    }
    i++;
  }
  return depth * 2 + (inComment ? 1 : 0);
}

// ────────────────────────────── HTML ──────────────────────────────

const H_TEXT = 0;
const H_COMMENT = 1;
const H_TAG = 2;
const H_SCRIPT_TAG = 3; // <script ...> 的屬性區
const H_STYLE_TAG = 4; // <style ...> 的屬性區
const H_SCRIPT = 100; // 100 + JS 狀態
const H_STYLE = 200; // 200 + CSS 狀態

/** 標籤名稱 → 關鍵字色；屬性 → 型別色；屬性值 → 字串色；<script>/<style> 裡面用 JS/CSS 高亮 */
function hlHtml(line: string, hl: Uint8Array, state: number): number {
  const to = line.length;
  let i = 0;
  while (i < to) {
    if (state >= H_SCRIPT) {
      const isScript = state < H_STYLE;
      const end = line.toLowerCase().indexOf(isScript ? "</script" : "</style", i);
      const stop = end < 0 ? to : end;
      const base = isScript ? H_SCRIPT : H_STYLE;
      const inner = isScript ? hlGeneric(line, JS, hl, state - base, i, stop) : hlCss(line, CSS, hl, state - base, i, stop);
      if (end < 0) return base + inner;
      state = H_TEXT;
      i = end;
      continue;
    }
    if (state === H_COMMENT) {
      const end = line.indexOf("-->", i);
      if (end < 0) {
        hl.fill(HL.Comment, i);
        return H_COMMENT;
      }
      hl.fill(HL.Comment, i, end + 3);
      i = end + 3;
      state = H_TEXT;
      continue;
    }
    if (state === H_TAG || state === H_SCRIPT_TAG || state === H_STYLE_TAG) {
      const c = line[i]!;
      if (c === ">") {
        hl[i] = HL.Punct;
        i++;
        state = state === H_SCRIPT_TAG ? H_SCRIPT : state === H_STYLE_TAG ? H_STYLE : H_TEXT;
        continue;
      }
      if (c === "/" && line[i + 1] === ">") {
        hl.fill(HL.Punct, i, i + 2);
        i += 2;
        state = H_TEXT;
        continue;
      }
      if (c === '"' || c === "'") {
        const j = scanString(line, i, to, c);
        hl.fill(HL.String, i, j);
        i = j;
        continue;
      }
      if (c === "=" || /\s/.test(c)) {
        i++;
        continue;
      }
      let j = i;
      while (j < to && !/[\s=>"'/]/.test(line[j]!)) j++;
      if (j === i) j++;
      hl.fill(HL.Type, i, j); // 屬性名稱
      i = j;
      continue;
    }

    // 一般文字
    if (line.startsWith("<!--", i)) {
      hl.fill(HL.Comment, i, i + 4);
      i += 4;
      state = H_COMMENT;
      continue;
    }
    if (line[i] === "<") {
      const m = /^<(\/?)([A-Za-z][\w:.-]*)/.exec(line.slice(i, i + 80)) ?? /^<(!)([A-Za-z]+)/.exec(line.slice(i, i + 40));
      if (m) {
        const prefix = 1 + m[1]!.length;
        hl.fill(HL.Punct, i, i + prefix);
        hl.fill(HL.Keyword, i + prefix, i + m[0].length);
        i += m[0].length;
        const name = m[2]!.toLowerCase();
        state = m[1] === "" && name === "script" ? H_SCRIPT_TAG : m[1] === "" && name === "style" ? H_STYLE_TAG : H_TAG;
        continue;
      }
    }
    if (line[i] === "&") {
      const m = /^&(#x?[0-9a-fA-F]+|\w+);/.exec(line.slice(i, i + 12));
      if (m) {
        hl.fill(HL.Number, i, i + m[0].length);
        i += m[0].length;
        continue;
      }
    }
    i++;
  }
  return state;
}

// ────────────────────────────── 入口 ──────────────────────────────

/** 計算一行的高亮。state 是上一行結束時的狀態（第一行為 0）。 */
export function highlightLine(line: string, syn: Syntax | null, state: number) {
  const hl = new Uint8Array(line.length);
  if (!syn) return { hl, state: 0 };
  let next: number;
  if (syn.kind === "html") next = hlHtml(line, hl, state);
  else if (syn.kind === "css") next = hlCss(line, syn, hl, state, 0, line.length);
  else next = hlGeneric(line, syn, hl, state, 0, line.length);
  return { hl, state: next };
}
