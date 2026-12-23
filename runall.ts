/**
 * Run 全家桶：RunOS 和所有 Run 應用程式打包成一個執行檔
 *
 * 用法：RunOS                    啟動 RunOS 桌面
 *       RunOS code [檔案...]     直接開啟某個應用程式（RunOS --help 會列出全部）
 *       RunOS --help / --version
 *
 * build.ts 會產生入口檔案，把找到的應用程式交給這裡的 main()。
 * 不打包、直接用原始碼執行請用 bun runos.ts。
 */

import { bundledShell, setBundle, type Bundle } from "./RunCode/allinone";
import { L } from "./RunCode/i18n";

const VERSION = "0.1.0";

/** 內建應用程式的子指令（第一個會顯示在說明裡）；其他 RunXXX 用 xxx */
const KNOWN: Record<string, { sub: string[]; args: [string, string]; desc: [string, string] }> = {
  RunCode: { sub: ["code", "editor"], args: ["[檔案...]", "[files...]"], desc: ["程式編輯器", "code editor"] },
  RunFM: { sub: ["fm", "files"], args: ["[資料夾]", "[folder]"], desc: ["檔案管理器", "file manager"] },
  RunTerm: { sub: ["term", "terminal"], args: ["[資料夾]", "[folder]"], desc: ["終端機與腳本管理", "terminal & script manager"] },
  RunSysMn: { sub: ["sysmon", "stats"], args: ["", ""], desc: ["系統監視器", "system monitor"] },
  RunCalnd: { sub: ["cal", "calendar"], args: ["[日期]", "[date]"], desc: ["日曆與世界時鐘", "calendar & world clock"] },
  RunAscii: { sub: ["ascii"], args: ["[文字|圖片]", "[text|image]"], desc: ["字元畫產生器", "ASCII art maker"] },
};
const subs = (name: string) => KNOWN[name]?.sub ?? [name.slice(3).toLowerCase()];

function help(names: string[]) {
  const row = (cmd: string, desc: string) => `  RunOS ${cmd}${" ".repeat(Math.max(1, 22 - Bun.stringWidth(cmd)))}${desc}`;
  return [
    L(`Run 全家桶 ${VERSION}（RunOS 與所有 Run 應用程式）`, `Run suite ${VERSION} (RunOS and all Run apps)`),
    "",
    L("用法：", "Usage:"),
    row("", L("啟動 RunOS 桌面（--no-splash 不顯示開機畫面）", "start the RunOS desktop (--no-splash skips the boot screen)")),
    ...names.map((n) => {
      const k = KNOWN[n];
      return row(`${subs(n)[0]} ${k ? L(...k.args) : ""}`.trim(), `${n} ${k ? L(...k.desc) : ""}`.trim());
    }),
    "",
    L("語言：RUNOS_LANG=en RunOS（或在 RunOS 設定裡切換）", "Language: RUNOS_LANG=zh RunOS (or switch it in RunOS Settings)"),
  ].join("\n");
}

export function main(bundle: Bundle, desktop: () => void) {
  setBundle(bundle); // 讓 RunOS / RunFM / RunTerm 開啟其他應用程式時，改用這個執行檔
  const names = [...Object.keys(bundle.apps), ...Object.keys(bundle.shell)];
  const arg = process.argv[2]?.toLowerCase();
  if (arg === "--help" || arg === "-h" || arg === "help") return console.log(help(names));
  if (arg === "--version" || arg === "-v") return console.log(`RunOS ${VERSION}`);

  // 子指令不分大小寫，也接受應用程式全名
  const name = arg && names.find((n) => n.toLowerCase() === arg || subs(n).includes(arg));
  if (!name) return desktop();
  if (bundle.apps[name]) {
    process.argv.splice(2, 1); // 拿掉子指令，讓應用程式看到自己的參數
    return bundle.apps[name]();
  }
  const sh = bundledShell(name);
  if (!sh) {
    console.error(L(`無法寫入 ~/.cache/runos/apps，不能執行 ${name}`, `Can't write to ~/.cache/runos/apps to run ${name}`));
    process.exit(1);
  }
  process.exit(Bun.spawnSync([...sh.cmd, ...process.argv.slice(3)], { stdio: ["inherit", "inherit", "inherit"] }).exitCode ?? 1);
}
