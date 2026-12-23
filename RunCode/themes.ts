/**
 * RunCode 佈景主題（全部使用 24-bit 真彩色）
 */

export interface Theme {
  name: string;
  // 編輯器
  editorBg: string;
  editorFg: string;
  curLine: string;
  selection: string;
  matchBg: string;
  matchFg: string;
  gutter: string;
  gutterActive: string;
  // 側邊欄（專案樹）
  sideBg: string;
  sideFg: string;
  sideSel: string;
  sideSelDim: string;
  sideTitle: string;
  folder: string;
  // 分頁列
  tabBg: string;
  tabActiveBg: string;
  tabActiveFg: string;
  tabFg: string;
  modified: string;
  // 框線、強調色、狀態列、訊息列
  border: string;
  accent: string;
  accentFg: string;
  statusBg: string;
  statusFg: string;
  msgBg: string;
  msgFg: string;
  hint: string;
  // 終端機
  termBg: string;
  termFg: string;
  ansi: string[]; // 16 色 ANSI 調色盤
  // 語法高亮
  comment: string;
  keyword: string;
  type: string;
  string: string;
  number: string;
}

export const THEMES: Theme[] = [
  {
    name: "Midnight",
    editorBg: "#1a1e29", editorFg: "#cdd3de", curLine: "#222736", selection: "#2d4570",
    matchBg: "#e5c07b", matchFg: "#1a1e29", gutter: "#4b5366", gutterActive: "#d7dce6",
    sideBg: "#151923", sideFg: "#aeb6c4", sideSel: "#2a3a5c", sideSelDim: "#212838", sideTitle: "#7f8aa3", folder: "#82aaff",
    tabBg: "#131720", tabActiveBg: "#1a1e29", tabActiveFg: "#ffffff", tabFg: "#6c7589", modified: "#e5c07b",
    border: "#262c3b", accent: "#82aaff", accentFg: "#10131a",
    statusBg: "#20263a", statusFg: "#c3cad8", msgBg: "#151923", msgFg: "#cdd3de", hint: "#6c7589",
    termBg: "#141821", termFg: "#cdd3de",
    ansi: ["#1f2430", "#f07178", "#c3e88d", "#ffcb6b", "#82aaff", "#c792ea", "#89ddff", "#d0d6e0",
           "#545c70", "#ff8b92", "#ddffa7", "#ffe585", "#9cc4ff", "#e1acff", "#a3f7ff", "#ffffff"],
    comment: "#697289", keyword: "#c792ea", type: "#7fdbca", string: "#c3e88d", number: "#f78c6c",
  },
  {
    name: "Dracula",
    editorBg: "#282a36", editorFg: "#f8f8f2", curLine: "#31333f", selection: "#44475a",
    matchBg: "#f1fa8c", matchFg: "#282a36", gutter: "#6272a4", gutterActive: "#f8f8f2",
    sideBg: "#21222c", sideFg: "#e2e2dc", sideSel: "#44475a", sideSelDim: "#343746", sideTitle: "#6272a4", folder: "#bd93f9",
    tabBg: "#191a21", tabActiveBg: "#282a36", tabActiveFg: "#f8f8f2", tabFg: "#6272a4", modified: "#ffb86c",
    border: "#191a21", accent: "#bd93f9", accentFg: "#21222c",
    statusBg: "#191a21", statusFg: "#f8f8f2", msgBg: "#21222c", msgFg: "#f8f8f2", hint: "#6272a4",
    termBg: "#21222c", termFg: "#f8f8f2",
    ansi: ["#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2",
           "#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff"],
    comment: "#6272a4", keyword: "#ff79c6", type: "#8be9fd", string: "#f1fa8c", number: "#bd93f9",
  },
  {
    name: "Solarized Dark",
    editorBg: "#002b36", editorFg: "#839496", curLine: "#073642", selection: "#1c4c58",
    matchBg: "#b58900", matchFg: "#002b36", gutter: "#586e75", gutterActive: "#93a1a1",
    sideBg: "#00212b", sideFg: "#93a1a1", sideSel: "#0d4a5a", sideSelDim: "#073642", sideTitle: "#586e75", folder: "#268bd2",
    tabBg: "#00212b", tabActiveBg: "#002b36", tabActiveFg: "#eee8d5", tabFg: "#586e75", modified: "#cb4b16",
    border: "#073642", accent: "#2aa198", accentFg: "#002b36",
    statusBg: "#073642", statusFg: "#93a1a1", msgBg: "#00212b", msgFg: "#93a1a1", hint: "#586e75",
    termBg: "#002b36", termFg: "#839496",
    ansi: ["#073642", "#dc322f", "#859900", "#b58900", "#268bd2", "#d33682", "#2aa198", "#eee8d5",
           "#586e75", "#cb4b16", "#a4b81c", "#d1a51a", "#4aa3e3", "#6c71c4", "#3cc0b4", "#fdf6e3"],
    comment: "#586e75", keyword: "#859900", type: "#b58900", string: "#2aa198", number: "#d33682",
  },
  {
    name: "Gruvbox Dark",
    editorBg: "#282828", editorFg: "#ebdbb2", curLine: "#32302f", selection: "#504945",
    matchBg: "#fabd2f", matchFg: "#282828", gutter: "#7c6f64", gutterActive: "#fabd2f",
    sideBg: "#1d2021", sideFg: "#d5c4a1", sideSel: "#504945", sideSelDim: "#3c3836", sideTitle: "#928374", folder: "#83a598",
    tabBg: "#1d2021", tabActiveBg: "#282828", tabActiveFg: "#fbf1c7", tabFg: "#928374", modified: "#fe8019",
    border: "#3c3836", accent: "#fabd2f", accentFg: "#282828",
    statusBg: "#3c3836", statusFg: "#ebdbb2", msgBg: "#1d2021", msgFg: "#ebdbb2", hint: "#928374",
    termBg: "#1d2021", termFg: "#ebdbb2",
    ansi: ["#282828", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#a89984",
           "#928374", "#fb4934", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c", "#ebdbb2"],
    comment: "#928374", keyword: "#fb4934", type: "#fabd2f", string: "#b8bb26", number: "#d3869b",
  },
  {
    name: "Daylight",
    editorBg: "#fbfbf9", editorFg: "#2f3440", curLine: "#f1f1ec", selection: "#cde0fb",
    matchBg: "#ffd54f", matchFg: "#2f3440", gutter: "#a8abb2", gutterActive: "#2f3440",
    sideBg: "#f1f1ed", sideFg: "#3b4150", sideSel: "#d3e2fa", sideSelDim: "#e4e5e0", sideTitle: "#7b808c", folder: "#3a6fd8",
    tabBg: "#e9e9e4", tabActiveBg: "#fbfbf9", tabActiveFg: "#1f2330", tabFg: "#7b808c", modified: "#d9822b",
    border: "#dcdcd5", accent: "#3a6fd8", accentFg: "#ffffff",
    statusBg: "#3a6fd8", statusFg: "#ffffff", msgBg: "#f1f1ed", msgFg: "#2f3440", hint: "#8a8f98",
    termBg: "#f6f6f3", termFg: "#2f3440",
    ansi: ["#2f3440", "#d0453b", "#3f8f2f", "#b5830b", "#3a6fd8", "#9b4dca", "#1f8a9e", "#8a8f98",
           "#6b7080", "#e8645a", "#55a845", "#c9971c", "#5a8ef0", "#b46ae0", "#2fa3b8", "#1f2330"],
    comment: "#9a9fa8", keyword: "#a626a4", type: "#0e7c99", string: "#50a14f", number: "#c18401",
  },
];

// ────────────────────────────── 24-bit 色碼轉 ANSI ──────────────────────────────

type Color = string | number; // "#rrggbb" 或 0xrrggbb

const fgCache = new Map<Color, string>();
const bgCache = new Map<Color, string>();

function rgb(c: Color): [number, number, number] {
  const n = typeof c === "number" ? c : parseInt(c.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** 前景色（24-bit 真彩） */
export function FG(c: Color): string {
  let s = fgCache.get(c);
  if (!s) {
    const [r, g, b] = rgb(c);
    s = `\x1b[38;2;${r};${g};${b}m`;
    fgCache.set(c, s);
  }
  return s;
}

/** 背景色（24-bit 真彩） */
export function BG(c: Color): string {
  let s = bgCache.get(c);
  if (!s) {
    const [r, g, b] = rgb(c);
    s = `\x1b[48;2;${r};${g};${b}m`;
    bgCache.set(c, s);
  }
  return s;
}

/** xterm 256 色（16–255）轉成 0xrrggbb */
export function xterm256(n: number): number {
  if (n < 232) {
    const i = n - 16;
    const lv = [0, 95, 135, 175, 215, 255];
    return (lv[Math.floor(i / 36)]! << 16) | (lv[Math.floor(i / 6) % 6]! << 8) | lv[i % 6]!;
  }
  const v = 8 + (n - 232) * 10;
  return (v << 16) | (v << 8) | v;
}
