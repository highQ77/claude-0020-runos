/**
 * 尋找 Run 應用程式（RunOS 桌面、RunFM、打包腳本 build.ts 共用）
 *
 * 在一個資料夾裡認得這些放法（XXX 是英文、數字或底線）：
 *   RunXXX-arm64 / RunXXX-x64 / RunXXX      執行檔（Windows 要有 .exe），只會選符合目前 CPU 的
 *   RunXXX.sh（Windows：RunXXX.cmd / .bat）  Shell 應用程式
 *   RunXXX/                                 資料夾，裡面放同名的執行檔、Shell 腳本，或原始碼（package.json 的 start）
 *
 * Shell 應用程式可以在開頭的註解寫說明（全部可省略；.cmd / .bat 用 rem 或 ::）：
 *   # @desc 說明文字
 *   # @desc-en English description
 *   # @icon >_          桌面圖示（最多 5 欄）
 *   # @hold no          結束後直接關閉視窗（預設會停住，讓人看完輸出）
 */
import { closeSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const WIN = process.platform === "win32";

export interface FoundApp {
  name: string; // RunXXX
  kind: "exe" | "shell" | "src";
  path: string;
  cmd: string[];
  meta: Record<string, string>; // Shell 應用程式開頭註解裡的 @key
}

const stat = (p: string) => {
  try {
    return statSync(p);
  } catch {
    return null;
  }
};

export function readHead(path: string): string {
  try {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(4096);
      return buf.toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0));
    } finally {
      closeSync(fd);
    }
  } catch {
    return "";
  }
}

export function parseMeta(head: string) {
  const meta: Record<string, string> = {};
  for (const line of head.split(/\r?\n/).slice(0, 30)) {
    const m = /^\s*(?:#|::|rem\s)\s*@([\w-]+)\s+(.+?)\s*$/i.exec(line);
    if (m) meta[m[1]!.toLowerCase()] = m[2]!.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
  }
  return meta;
}

/** 資料夾的原始碼進入點：package.json 的 "start": "bun xxx.ts" */
export function sourceEntry(dir: string): string | null {
  try {
    const start = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts?.start;
    const file = /^bun\s+(?:run\s+)?(\S+\.[jt]sx?)/.exec(start ?? "")?.[1];
    return file && stat(join(dir, file))?.isFile() ? join(dir, file) : null;
  } catch {
    return null;
  }
}

/** 解析檔名；不是 Run 應用程式就回傳 null（RunOS 自己不算） */
export function parseAppFile(file: string) {
  const m = /^(Run\w+?)(?:-(arm64|x64))?(\.exe|\.sh|\.cmd|\.bat)?$/.exec(file);
  if (!m || m[1]!.toLowerCase() === "runos") return null;
  return { name: m[1]!, arch: m[2], ext: m[3] ?? "" };
}

export function shellCommand(path: string, ext: string, mode: number, head: string): string[] {
  if (ext === ".cmd" || ext === ".bat") return [process.env.ComSpec ?? "cmd.exe", "/d", "/c", path];
  // 有執行權限和 #! 就直接執行，否則交給 bash / sh（例如解壓縮後權限不見了）
  return mode & 0o111 && head.startsWith("#!") ? [path] : [Bun.which("bash") ?? "/bin/sh", path];
}

/** 找出資料夾裡的所有 Run 應用程式，每個名稱只留一個（執行檔 > Shell > 原始碼） */
export function findApps(base: string): FoundApp[] {
  const best = new Map<string, FoundApp & { rank: number }>();
  const add = (rank: number, app: FoundApp) => {
    const old = best.get(app.name);
    if (!old || rank < old.rank) best.set(app.name, { ...app, rank });
  };

  const addFile = (dir: string, file: string, extra: number, only?: string) => {
    const p = parseAppFile(file);
    if (!p || (only && p.name !== only) || (p.arch && p.arch !== process.arch)) return;
    const path = join(dir, file);
    const st = stat(path);
    if (!st?.isFile()) return;
    if (p.ext === (WIN ? ".exe" : "")) {
      if (!WIN && !(st.mode & 0o111)) return;
      const head = WIN ? "" : readHead(path);
      const shell = head.startsWith("#!"); // 沒有副檔名的腳本
      add((shell ? 2 : p.arch ? 0 : 1) + extra, { name: p.name, kind: shell ? "shell" : "exe", path, cmd: [path], meta: shell ? parseMeta(head) : {} });
    } else if (WIN ? p.ext === ".cmd" || p.ext === ".bat" : p.ext === ".sh") {
      const head = readHead(path);
      add(2 + extra, { name: p.name, kind: "shell", path, cmd: shellCommand(path, p.ext, st.mode, head), meta: parseMeta(head) });
    }
  };

  const list = (dir: string) => {
    try {
      return readdirSync(dir).sort();
    } catch {
      return [];
    }
  };
  for (const file of list(base)) {
    const path = join(base, file);
    if (!stat(path)?.isDirectory()) {
      addFile(base, file, 0);
      continue;
    }
    if (parseAppFile(file)?.name !== file) continue;
    for (const f of list(path)) addFile(path, f, 0.5, file);
    const src = sourceEntry(path);
    const bun = isBun() ? process.execPath : Bun.which("bun");
    if (src && bun) add(3, { name: file, kind: "src", path: src, cmd: [bun, src], meta: {} });
  }
  return [...best.values()].map(({ rank: _, ...app }) => app);
}

/** 目前是用 bun 執行原始碼（不是編譯好的執行檔） */
export const isBun = () => /^bun(\.exe)?$/i.test(basename(process.execPath));

/** 應用程式要從哪裡找：編譯後是執行檔所在的資料夾，用原始碼執行時是 sourceDir */
export const appsDir = (sourceDir: string) => (isBun() ? sourceDir : dirname(process.execPath));
