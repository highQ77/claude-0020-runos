# RunOS

[English](README.md) | **繁體中文**

## 畫面截圖
![demo 1](./demo/1.png)
![demo 2](./demo/2.png)
![demo 3](./demo/3.png)
![demo 4](./demo/4.png)

用 [Bun](https://bun.com) 打造的終端機桌面環境：在終端機裡就有視窗、桌面圖示、工作列和開始選單，並內建編輯器、檔案管理器等應用程式。全部可以打包成**一個執行檔**，支援 macOS、Linux、Windows，介面有繁體中文和英文。

## 內建應用程式

| 應用程式 | 子指令   | 說明                                        |
| -------- | -------- | ------------------------------------------- |
| RunCode  | `code`   | 程式編輯器（專案樹、分頁、內建終端機）      |
| RunFM    | `fm`     | 檔案管理器（預覽、壓縮 / 解壓縮、下載）     |
| RunTerm  | `term`   | 多分頁終端機與腳本管理                      |
| RunSysMn | `sysmon` | 系統監視器（CPU、記憶體、磁碟、網路、程序） |
| RunCalnd | `cal`    | 月曆、待辦事項、世界時鐘                    |
| RunAscii | `ascii`  | 字元畫產生器，可設為 RunOS 桌布             |
| RunShell | `shell`  | 系統預設的 Shell                            |

## 安裝 Bun

從原始碼執行或自行編譯才需要 Bun。**只使用編譯好的執行檔不必安裝。** 本專案以 Bun 1.5.0 開發與測試。

### macOS

官方安裝腳本：

```bash
curl -fsSL https://bun.com/install | bash
```

或使用 Homebrew：

```bash
brew install oven-sh/bun/bun
```

### Linux

安裝腳本需要 `unzip`（以下以 Ubuntu / Debian 為例）：

```bash
sudo apt install unzip
curl -fsSL https://bun.com/install | bash
```

### Windows

需要 Windows 10 1809 或更新版本，在 PowerShell 執行：

```powershell
powershell -c "irm bun.sh/install.ps1|iex"
```

### 確認與更新

安裝後開一個新的終端機視窗：

```bash
bun --version    # 顯示版本就代表安裝成功
bun upgrade      # 更新（用 Homebrew 安裝的請改用 brew upgrade bun）
```

如果 macOS / Linux 出現 `command not found: bun`，把下面兩行加到 `~/.zshrc`（bash 是 `~/.bashrc`），再重新開啟終端機：

```bash
export BUN_INSTALL="$HOME/.bun"
export PATH="$BUN_INSTALL/bin:$PATH"
```

其他安裝方式請看 [Bun 官方文件](https://bun.com/docs/installation)。

## 從原始碼執行

```bash
cd RunOS
bun install                # 只安裝開發用的型別定義，單純執行可以省略
bun run start              # 啟動桌面
bun RunCode/editor.ts      # 單獨執行某個應用程式
```

## 編譯

| 指令                    | 輸出                                            |
| ----------------------- | ----------------------------------------------- |
| `bun run build`         | 這台電腦用的 `RunOS`，放在專案資料夾            |
| `bun run build:mac`     | `dist/mac/RunOS-arm64`、`RunOS-x64`             |
| `bun run build:linux`   | `dist/linux/RunOS-arm64`、`RunOS-x64`           |
| `bun run build:windows` | `dist/windows/RunOS-arm64.exe`、`RunOS-x64.exe` |
| `bun run build:dist`    | 以上三個平台全部                                |

只打包部分應用程式：

```bash
bun build.ts mac RunCode RunFM
```

編譯其他平台或 CPU 的版本時，Bun 可能需要連線下載對應的執行環境。

## 使用執行檔

| 電腦           | 檔案                   |
| -------------- | ---------------------- |
| Apple 晶片 Mac | `dist/mac/RunOS-arm64` |
| Intel Mac      | `dist/mac/RunOS-x64`   |

```bash
./dist/mac/RunOS-arm64                # 啟動桌面
./dist/mac/RunOS-arm64 --no-splash    # 不顯示開機畫面
./dist/mac/RunOS-arm64 code app.ts    # 直接用編輯器開啟檔案
./dist/mac/RunOS-arm64 fm ~/Desktop   # 直接開啟檔案管理器
./dist/mac/RunOS-arm64 --help         # 列出所有子指令
```

### 桌面基本操作

| 操作                             | 功能                       |
| -------------------------------- | -------------------------- |
| 雙擊圖示，或方向鍵選取後按 Enter | 開啟應用程式               |
| `Ctrl-]`                         | 開始選單（隨時可用）       |
| `Tab`                            | 切換視窗（焦點在桌面時）   |
| 拖曳標題列 / 右下角 `◢`          | 移動 / 調整視窗大小        |
| `Ctrl-Q`                         | 結束 RunOS（焦點在桌面時） |

在各應用程式中，多數可以按 `?` 看說明、按 `Ctrl-Q` 離開。

## 設定

語言、佈景主題、桌布等可以在開始選單的「RunOS 設定」裡調整。

| 檔案                             | 內容                   |
| -------------------------------- | ---------------------- |
| `~/.config/runos/settings.json`  | RunOS 設定             |
| `~/.config/runos/wallpaper.json` | 桌布                   |
| `~/.config/runos/scripts/`       | RunTerm 的「我的腳本」 |
| `~/.config/runcode/config.json`  | 共用的佈景主題         |
| `~/.config/runcalnd/`            | 待辦事項與時區         |

| 環境變數            | 用途                      |
| ------------------- | ------------------------- |
| `RUNOS_LANG`        | 介面語言，`zh` 或 `en`    |
| `RUNOS_NO_SPLASH=1` | 不顯示開機畫面            |
| `RUNFM_TRASH`       | 指定 RunFM 的垃圾桶資料夾 |

### Linux 選用工具

| 功能              | 需要                              |
| ----------------- | --------------------------------- |
| 剪貼簿            | `wl-clipboard`、`xclip` 或 `xsel` |
| 移到垃圾桶        | `gio`                             |
| zip 壓縮檔        | `zip`、`unzip`                    |
| RunAscii 圖片模式 | ImageMagick                       |

## 新增應用程式

在專案資料夾建立 `RunXXX/`（XXX 是英文、數字或底線），編譯時會自動找到並包進去。

**TypeScript 應用程式**：需要 `package.json`，並在 `start` 指定入口檔案：

```json
{
  "name": "runxxx",
  "type": "module",
  "scripts": { "start": "bun main.ts" }
}
```

**Shell 應用程式**：放一個 `RunXXX.sh`（Windows 用 `RunXXX.cmd` 或 `.bat`），可參考 `RunShell/`。

## 常見問題

**編譯成功，但少了某個應用程式**
確認該資料夾有 `package.json`，而且 `start` 指向存在的檔案；缺少時 `build.ts` 會直接略過，不會顯示錯誤。編譯時第一行「應用程式：…」會列出找到的項目。

**macOS 顯示無法打開或無法驗證開發者**
執行檔沒有經過 Apple 公證，從網路下載或用 AirDrop 傳送後可能被擋下。確認檔案來源可信後執行：

```bash
xattr -d com.apple.quarantine RunOS-arm64
```

**出現 `Permission denied`**

```bash
chmod +x RunOS-arm64
```
