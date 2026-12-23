/**
 * 「單一執行檔」模式：build.ts 把 RunOS 和所有 Run 應用程式打包成一個執行檔（入口是 runall.ts 的 main）。
 * 這時要開啟其他應用程式，就用同一個執行檔加上子指令（例如 RunOS code）；
 * Shell 應用程式則先把內容寫到 ~/.cache/runos/apps 再執行。
 */
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { parseMeta, shellCommand, type FoundApp } from "./apps";

/** 包在執行檔裡的東西 */
export interface Bundle {
  apps: Record<string, () => void>; // 名稱 → 執行該應用程式
  shell: Record<string, { file: string; text: string }>; // 名稱 → 腳本檔名與內容
}

const holder = globalThis as { __RUN_ALL_IN_ONE__?: Bundle };
export const setBundle = (b: Bundle) => void (holder.__RUN_ALL_IN_ONE__ = b);

/** 包在執行檔裡的應用程式名稱（不含 Shell 應用程式） */
export const bundledApps = () => Object.keys(holder.__RUN_ALL_IN_ONE__?.apps ?? {});
export const bundledShellNames = () => Object.keys(holder.__RUN_ALL_IN_ONE__?.shell ?? {});

/** 應用程式包在這個執行檔裡時，回傳開啟它的指令；否則回傳 null */
export function allInOneCommand(app: string): string[] | null {
  if (!bundledApps().includes(app)) return null;
  // 用原始碼執行時，execPath 是 bun 本身，要帶上入口檔案
  const fromSource = /^bun(\.exe)?$/i.test(basename(process.execPath));
  return fromSource ? [process.execPath, Bun.main, app] : [process.execPath, app];
}

/** 取出包在執行檔裡的 Shell 應用程式；寫不進快取資料夾就回傳 null */
export function bundledShell(name: string): FoundApp | null {
  const s = holder.__RUN_ALL_IN_ONE__?.shell[name];
  if (!s) return null;
  const dir = join(homedir(), ".cache", "runos", "apps");
  const path = join(dir, s.file);
  let old: string | null = null;
  try {
    old = readFileSync(path, "utf8");
  } catch {}
  try {
    if (old !== s.text) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(path, s.text);
    }
    chmodSync(path, 0o755);
  } catch {
    return null;
  }
  return { name, kind: "shell", path, cmd: shellCommand(path, extname(path), 0o755, s.text), meta: parseMeta(s.text) };
}
