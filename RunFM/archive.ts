/**
 * RunFM 的壓縮檔工具：zip / tar / tar.gz / tar.bz2 / tar.xz
 *
 * 讀取（列出內容、預覽、解壓縮）優先用 bsdtar（macOS 內建的 tar），它能讀所有格式，而且中文檔名正確；
 * 只有 GNU tar 時，zip 改用 unzip。建立 zip 用 zip，其他用 tar。
 */

import { basename } from "node:path";
import { L } from "../RunCode/i18n";

export type ArcKind = "zip" | "tar" | "tar.gz" | "tar.bz2" | "tar.xz";

/** 每種格式的副檔名；第一個是建立新壓縮檔時預設的 */
export const ARC_EXTS: [ArcKind, string[]][] = [
  ["zip", [".zip"]],
  ["tar.gz", [".tar.gz", ".tgz"]],
  ["tar.bz2", [".tar.bz2", ".tbz2", ".tbz"]],
  ["tar.xz", [".tar.xz", ".txz"]],
  ["tar", [".tar"]],
];

export function archiveKind(name: string): ArcKind | null {
  const n = name.toLowerCase();
  for (const [kind, exts] of ARC_EXTS) if (exts.some((e) => n.endsWith(e) && n.length > e.length)) return kind;
  return null;
}

/** 去掉壓縮檔副檔名：photos.tar.gz → photos */
export function stripArchiveExt(name: string) {
  const n = name.toLowerCase();
  for (const [, exts] of ARC_EXTS) for (const e of exts) if (n.endsWith(e) && n.length > e.length) return name.slice(0, -e.length);
  return name;
}

export interface ArcEntry {
  path: string; // 不含結尾的 /
  isDir: boolean;
  size: number;
  mtime: number;
  mode: number;
  link?: string;
}

const IS_BSDTAR = (() => {
  try {
    return Bun.spawnSync(["tar", "--version"]).stdout.toString().includes("bsdtar");
  } catch {
    return false;
  }
})();

/** 讀 zip 時要不要改用 unzip（只有 GNU tar 時） */
const zipViaUnzip = (kind: ArcKind) => kind === "zip" && !IS_BSDTAR;

const UTF8_ENV = { ...process.env, LC_ALL: process.env.LC_ALL || "en_US.UTF-8" };

function run(cmd: string[]) {
  if (!Bun.which(cmd[0]!)) throw new Error(L(`找不到 ${cmd[0]} 指令，請先安裝`, `The ${cmd[0]} command was not found; please install it`));
  const r = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe", env: UTF8_ENV });
  if (r.exitCode !== 0) throw new Error(firstLine(r.stderr.toString()) || L(`${cmd[0]} 失敗（代碼 ${r.exitCode}）`, `${cmd[0]} failed (code ${r.exitCode})`));
  return r.stdout;
}

export function firstLine(s: string) {
  return (
    s
      .split("\n")
      .map((l) => l.replace(/^(tar|bsdtar|zip|unzip):\s*/, "").trim())
      .find((l) => l) ?? ""
  );
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function modeOf(perms: string) {
  let m = 0;
  const bits = [0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001];
  for (let i = 0; i < 9; i++) {
    const c = perms[i + 1]!;
    if (c !== "-" && c !== "S" && c !== "T") m |= bits[i]!;
  }
  return m;
}

/** bsdtar 的日期：「Dec 21 20:23」（今年）或「Dec 21  2025」 */
function bsdDate(s: string) {
  const p = s.trim().split(/\s+/);
  const mon = MONTHS.indexOf(p[0]!.toLowerCase());
  const day = Number(p[1]);
  if (mon < 0 || !day) return 0;
  if (p[2]!.includes(":")) {
    const [h, mi] = p[2]!.split(":").map(Number);
    const now = new Date();
    let d = new Date(now.getFullYear(), mon, day, h, mi);
    if (d.getTime() > now.getTime() + 86_400_000) d = new Date(now.getFullYear() - 1, mon, day, h, mi);
    return d.getTime();
  }
  return new Date(Number(p[2]), mon, day).getTime();
}

function cleanPath(p: string) {
  p = p.replace(/^\.\//, "");
  const isDir = p.endsWith("/");
  return { path: p.replace(/\/+$/, ""), isDir };
}

/** 列出壓縮檔內容（含沒有明確列出的上層資料夾） */
export function listArchive(path: string, kind: ArcKind): ArcEntry[] {
  const out: ArcEntry[] = [];
  if (zipViaUnzip(kind)) {
    // unzip -l：「  Length  Date  Time  Name」
    for (const line of run(["unzip", "-l", path]).toString().split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+)\s+(\d\d)-(\d\d)-(\d{4})\s+(\d\d):(\d\d)\s+(.+)$/);
      if (!m) continue;
      const { path: p, isDir } = cleanPath(m[7]!);
      if (!p) continue;
      out.push({ path: p, isDir, size: Number(m[1]), mtime: new Date(Number(m[4]), Number(m[2]) - 1, Number(m[3]), Number(m[5]), Number(m[6])).getTime(), mode: isDir ? 0o755 : 0o644 });
    }
  } else {
    const bsd = /^([-dlbcphs][-rwxsStT]{9})\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\w{3}\s+\d{1,2}\s+(?:\d{1,2}:\d{2}|\d{4}))\s(.*)$/;
    const gnu = /^([-dlbcphs][-rwxsStT]{9})\S*\s+\S+\s+(\d+)\s+(\d{4})-(\d\d)-(\d\d)\s+(\d\d):(\d\d)(?::\d\d)?\s(.*)$/;
    for (const line of run(["tar", "-tvf", path]).toString().split(/\r?\n/)) {
      let perms: string;
      let size: number;
      let mtime: number;
      let name: string;
      let m = line.match(bsd);
      if (m) {
        perms = m[1]!;
        size = Number(m[2]);
        mtime = bsdDate(m[3]!);
        name = m[4]!;
      } else if ((m = line.match(gnu))) {
        perms = m[1]!;
        size = Number(m[2]);
        mtime = new Date(Number(m[3]), Number(m[4]) - 1, Number(m[5]), Number(m[6]), Number(m[7])).getTime();
        name = m[8]!;
      } else continue;
      let link: string | undefined;
      if (perms[0] === "l") [name, link] = name.split(" -> ") as [string, string];
      if (perms[0] === "h") name = name.replace(/ link to .*$/, "");
      const { path: p, isDir } = cleanPath(name);
      if (!p || p === ".") continue;
      out.push({ path: p, isDir: isDir || perms[0] === "d", size, mtime, mode: modeOf(perms), link });
    }
  }
  // 補上沒有單獨列出的上層資料夾
  const seen = new Set(out.map((e) => e.path));
  for (const e of [...out]) {
    const parts = e.path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      if (!seen.has(dir)) {
        seen.add(dir);
        out.push({ path: dir, isDir: true, size: 0, mtime: 0, mode: 0o755 });
      }
    }
  }
  return out;
}

/** 讀出壓縮檔裡的一個檔案（預覽用） */
export function readArchiveFile(path: string, kind: ArcKind, inner: string): Buffer {
  const cmd = zipViaUnzip(kind) ? ["unzip", "-p", path, inner] : ["tar", "-xOf", path, inner];
  return run(cmd);
}

/**
 * 解壓縮的指令。members 空的 = 全部；strip = 去掉幾層上層資料夾（只解出某個子資料夾裡的項目時）。
 * 已經存在的檔案不會被覆蓋（tar -k、unzip -n）。
 */
export function extractCommand(path: string, kind: ArcKind, dest: string, members: string[], strip: number): string[] {
  if (zipViaUnzip(kind)) {
    // unzip 不能去掉上層資料夾；資料夾要用「dir/*」
    return ["unzip", "-n", "-q", path, ...members.flatMap((m) => [m, `${m}/*`]), "-d", dest];
  }
  return ["tar", "-x", "-k", "-f", path, "-C", dest, ...(strip ? ["--strip-components", String(strip)] : []), ...members];
}

/** 解壓縮能不能去掉上層資料夾 */
export const canStrip = (kind: ArcKind) => !zipViaUnzip(kind);

/** 建立壓縮檔的指令（在 names 所在的資料夾執行） */
export function compressCommand(out: string, kind: ArcKind, names: string[]): string[] {
  const safe = names.map((n) => (n.startsWith("-") ? "./" + n : n));
  if (kind === "zip") {
    // 沒有 zip 指令（例如 Windows）但有 bsdtar（Windows 10 以上內建 tar.exe）：用 bsdtar 建立 zip
    if (!Bun.which("zip") && IS_BSDTAR) return ["tar", "--format", "zip", "-cf", out, ...safe];
    return ["zip", "-r", "-q", "-y", out, ...safe, "-x", "*.DS_Store", "-x", ".DS_Store"];
  }
  const flag = { tar: "-cf", "tar.gz": "-czf", "tar.bz2": "-cjf", "tar.xz": "-cJf" }[kind];
  return ["tar", flag, out, ...safe];
}

export const archiveLabel = (path: string, kind: ArcKind) => `${basename(path)}（${kind}）`;
