#!/usr/bin/env bun
/**
 * 把 RunOS 和所有 Run 應用程式打包成一個執行檔
 *
 * 用法：bun build.ts                       mac、linux、windows 全部，輸出到 dist/<平台>/RunOS-<CPU>
 *       bun build.ts mac                   只打包 mac（可以寫多個平台）
 *       bun build.ts mac RunCode RunFM     只包這些應用程式（桌面也只會顯示這些）
 *       bun build.ts local                 只打包這台電腦用的，輸出到這個資料夾的 RunOS
 *
 * 應用程式是自動找的：RunXXX/ 資料夾裡有原始碼（package.json 的 start）就編譯進去，
 * 有 RunXXX.sh（Windows 用 RunXXX.cmd / .bat）就當作 Shell 應用程式包進去。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { parseAppFile, sourceEntry } from "./RunCode/apps";

const ROOT = import.meta.dir;
const PLATFORMS = {
  mac: { target: "darwin", ext: "", shell: [".sh"] },
  linux: { target: "linux", ext: "", shell: [".sh"] },
  windows: { target: "windows", ext: ".exe", shell: [".cmd", ".bat"] },
} as const;
type Platform = keyof typeof PLATFORMS;
const ARCHS = ["arm64", "x64"] as const;
const HOST: Platform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "mac" : "linux";

const args = process.argv.slice(2);
const local = args.includes("local");
const platforms = args.filter((a): a is Platform => a in PLATFORMS);
const only = args.filter((a) => a !== "local" && !(a in PLATFORMS));

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

// 找出所有應用程式資料夾
const apps = readdirSync(ROOT)
  .filter((d) => parseAppFile(d)?.name === d && statSync(join(ROOT, d)).isDirectory())
  .map((name) => {
    const dir = join(ROOT, name);
    const scripts = [".sh", ".cmd", ".bat"].filter((e) => existsSync(join(dir, name + e)));
    return { name, dir, entry: sourceEntry(dir), scripts };
  })
  .filter((a) => a.entry || a.scripts.length);

const unknown = only.filter((n) => !apps.some((a) => a.name === n));
if (unknown.length) fail(`找不到：${unknown.join("、")}（可用的應用程式：${apps.map((a) => a.name).join("、")}）`);
const chosen = only.length ? apps.filter((a) => only.includes(a.name)) : apps;

/**
 * 產生入口檔案（打包完就刪除）。
 * 用同步的 require：每個應用程式都會放進同一個檔案，但只有選到的那個會執行
 * （動態 import() 會被拆成多個檔案；--bytecode 也不支援 top-level await）
 */
function writeEntry(platform: Platform): string {
  const { shell } = PLATFORMS[platform];
  const js: string[] = [];
  const sh: string[] = [];
  for (const a of chosen) {
    const script = shell.find((e) => a.scripts.includes(e));
    if (a.entry) js.push(`${a.name}: () => void require(${JSON.stringify("./" + relative(ROOT, a.entry).split(sep).join("/"))}),`);
    else if (script) sh.push(`${a.name}: ${JSON.stringify({ file: a.name + script, text: readFileSync(join(a.dir, a.name + script), "utf8") })},`);
    else console.log(`  （略過 ${a.name}：沒有 ${shell.map((e) => a.name + e).join(" 或 ")}）`);
  }
  const file = join(ROOT, `.runos-entry-${platform}-${process.pid}.ts`);
  process.on("exit", () => rmSync(file, { force: true }));
  writeFileSync(file, `import { main } from "./runall";\nmain({ apps: {\n${js.join("\n")}\n}, shell: {\n${sh.join("\n")}\n} }, () => void require("./runos.ts"));\n`);
  return file;
}

function run(cmd: string[]) {
  const r = Bun.spawnSync(cmd, { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) fail(`失敗：${cmd.join(" ")}\n${r.stdout}${r.stderr}`);
}

function compile(entry: string, outfile: string, target?: string) {
  run([process.execPath, "build", entry, "--compile", "--minify", "--bytecode", ...(target ? [`--target=${target}`] : []), "--outfile", outfile]);
  console.log(`  ${relative(ROOT, outfile)}  ${Math.round(statSync(outfile).size / 1e6)} MB`);
}

console.log(`應用程式：${chosen.map((a) => a.name).join("、")}`);

if (local) compile(writeEntry(HOST), join(ROOT, "RunOS" + PLATFORMS[HOST].ext));

for (const platform of platforms.length || local ? platforms : (Object.keys(PLATFORMS) as Platform[])) {
  const { target, ext } = PLATFORMS[platform];
  const out = join(ROOT, "dist", platform);
  console.log(`${platform}：`);
  mkdirSync(out, { recursive: true });
  const entry = writeEntry(platform);
  for (const arch of ARCHS) {
    const outfile = join(out, `RunOS-${arch}${ext}`);
    compile(entry, outfile, `bun-${target}-${arch}`);
    // 跨架構編譯的 x64 執行檔要重新簽章，macOS 才肯執行
    if (platform === "mac" && arch === "x64" && process.platform === "darwin") {
      run(["codesign", "--remove-signature", outfile]);
      run(["codesign", "--force", "--sign", "-", outfile]);
    }
  }
}
