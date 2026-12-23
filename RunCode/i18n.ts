/**
 * 所有 Run 應用程式共用的語言設定
 *
 * 語言的來源（依序）：
 *   1. 環境變數 RUNOS_LANG（RunOS 開啟應用程式時會帶入）
 *   2. ~/.config/runos/settings.json 的 lang（在 RunOS 設定裡切換）
 *   3. 預設：繁體中文
 *
 * 用法：L("中文", "English")
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Lang = "zh" | "en";

export const SETTINGS_PATH = join(homedir(), ".config", "runos", "settings.json");

export function detectLang(): Lang {
  const env = (process.env.RUNOS_LANG ?? "").toLowerCase();
  if (env.startsWith("en")) return "en";
  if (env.startsWith("zh")) return "zh";
  try {
    const raw = JSON.parse(readFileSync(SETTINGS_PATH, "utf8")) as { lang?: string };
    if (raw.lang === "en" || raw.lang === "zh") return raw.lang;
  } catch {}
  return "zh";
}

export let lang: Lang = detectLang();

/** 依目前語言選字串 */
export const L = (zh: string, en: string) => (lang === "en" ? en : zh);

export const isEn = () => lang === "en";

/** 英文的單複數：plural(3, "file") → "3 files" */
export const plural = (n: number, word: string, many = word + "s") => `${n} ${n === 1 ? word : many}`;

export const WEEK_ZH = "日一二三四五六";
export const WEEK_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export const MONTH_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
