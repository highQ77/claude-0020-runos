/**
 * 各平台的系統功能：剪貼簿、垃圾桶（資源回收筒）、用預設程式開啟。
 *   macOS    pbcopy / pbpaste、/usr/bin/trash、open
 *   Linux    wl-copy / xclip / xsel、gio trash、xdg-open
 *   Windows  clip.exe / PowerShell Get-Clipboard、PowerShell 資源回收筒、start
 */
import { existsSync, statSync } from "node:fs";

export const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

/** 執行一段 PowerShell（輸出用 UTF-8） */
function powershell(script: string) {
  return Bun.spawnSync(
    ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `[Console]::OutputEncoding=[Text.Encoding]::UTF8; ${script}`],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
}

/** 複製到系統剪貼簿；都沒有（例如透過 SSH）就用 OSC 52 交給終端機處理 */
export function copyToClipboard(text: string) {
  if (IS_WIN) {
    // clip.exe 讀 UTF-16LE（加 BOM）才不會把中文變亂碼
    try {
      const data = Buffer.from("\ufeff" + text.replace(/\r?\n/g, "\r\n"), "utf16le");
      if (Bun.spawnSync(["clip.exe"], { stdin: data, stderr: "ignore" }).exitCode === 0) return;
    } catch {}
  } else {
    const cmds = IS_MAC ? [["pbcopy"]] : [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "-bi"]];
    for (const cmd of cmds) {
      if (!Bun.which(cmd[0]!)) continue;
      try {
        if (Bun.spawnSync(cmd, { stdin: Buffer.from(text), stderr: "ignore" }).exitCode === 0) return;
      } catch {}
    }
  }
  process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
}

/** 讀系統剪貼簿；讀不到回傳 null（換行一律轉成 \n） */
export function readClipboard(): string | null {
  if (IS_WIN) {
    try {
      const r = powershell("Get-Clipboard -Raw");
      if (r.exitCode === 0) return r.stdout.toString().replace(/\r\n?/g, "\n");
    } catch {}
    return null;
  }
  const cmds = IS_MAC ? [["pbpaste"]] : [["wl-paste", "-n"], ["xclip", "-selection", "clipboard", "-o"], ["xsel", "-bo"]];
  for (const cmd of cmds) {
    if (!Bun.which(cmd[0]!)) continue;
    try {
      const r = Bun.spawnSync(cmd, { stderr: "ignore" });
      if (r.exitCode === 0) return r.stdout.toString().replace(/\r\n?/g, "\n");
    } catch {}
  }
  return null;
}

/** 能不能丟到垃圾桶（資源回收筒） */
export function canTrash(): boolean {
  if (IS_WIN) return true;
  return IS_MAC ? existsSync("/usr/bin/trash") : !!Bun.which("gio");
}

/** 丟到垃圾桶（資源回收筒）；成功回傳 true */
export function moveToTrash(path: string): boolean {
  try {
    if (IS_WIN) {
      // PowerShell 單引號字串：' 要寫成 ''
      const p = path.replace(/'/g, "''");
      const isDir = statSync(path).isDirectory();
      const r = powershell(
        `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::${isDir ? "DeleteDirectory" : "DeleteFile"}('${p}', 'OnlyErrorDialogs', 'SendToRecycleBin')`,
      );
      return r.exitCode === 0 && !existsSync(path);
    }
    const cmd = IS_MAC ? ["/usr/bin/trash", path] : ["gio", "trash", path];
    return Bun.spawnSync(cmd, { stdout: "ignore", stderr: "ignore" }).exitCode === 0 && !existsSync(path);
  } catch {
    return false;
  }
}

/** 用系統預設程式開啟檔案 */
export function openWithDefaultApp(path: string) {
  const cmd = IS_WIN ? ["cmd.exe", "/c", "start", '""', path] : [IS_MAC ? "open" : "xdg-open", path];
  Bun.spawn(cmd, { stdio: ["ignore", "ignore", "ignore"] }).unref();
}
