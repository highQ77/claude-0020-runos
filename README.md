# RunOS

**English** | [繁體中文](README.zh-TW.md)

## screenshot
![demo 1](./demo/1.png)
![demo 2](./demo/2.png)
![demo 3](./demo/3.png)
![demo 4](./demo/4.png)

A terminal desktop environment built with [Bun](https://bun.com): windows, desktop icons, a taskbar and a start menu, all inside your terminal, with a code editor, file manager and other apps included. Everything can be packed into **a single executable** for macOS, Linux and Windows. The interface is available in Traditional Chinese and English.

> The interface defaults to Traditional Chinese. For English, start it with `RUNOS_LANG=en`, or switch the language in RunOS Settings.

## Built-in apps

| App      | Subcommand | Description                                            |
| -------- | ---------- | ------------------------------------------------------ |
| RunCode  | `code`     | Code editor (project tree, tabs, built-in terminal)    |
| RunFM    | `fm`       | File manager (preview, compress / extract, download)   |
| RunTerm  | `term`     | Multi-tab terminal and script manager                  |
| RunSysMn | `sysmon`   | System monitor (CPU, memory, disk, network, processes) |
| RunCalnd | `cal`      | Calendar, to-do list and world clock                   |
| RunAscii | `ascii`    | ASCII art maker; its output can be the RunOS wallpaper |
| RunShell | `shell`    | Your system's default shell                            |

## Installing Bun

You only need Bun to run from source or to build RunOS yourself. **The compiled executables don't need it.** This project is developed and tested with Bun 1.5.0.

### macOS

Official install script:

```bash
curl -fsSL https://bun.com/install | bash
```

Or with Homebrew:

```bash
brew install oven-sh/bun/bun
```

### Linux

The install script needs `unzip` (Ubuntu / Debian shown here):

```bash
sudo apt install unzip
curl -fsSL https://bun.com/install | bash
```

### Windows

Requires Windows 10 version 1809 or later. Run in PowerShell:

```powershell
powershell -c "irm bun.sh/install.ps1|iex"
```

### Verify and update

Open a new terminal window after installing:

```bash
bun --version    # prints a version number if the install worked
bun upgrade      # update (if installed with Homebrew, use brew upgrade bun)
```

If macOS / Linux says `command not found: bun`, add these two lines to `~/.zshrc` (`~/.bashrc` for bash), then reopen the terminal:

```bash
export BUN_INSTALL="$HOME/.bun"
export PATH="$BUN_INSTALL/bin:$PATH"
```

For other ways to install, see the [Bun documentation](https://bun.com/docs/installation).

## Running from source

```bash
cd RunOS
bun install                # only installs type definitions for development; optional for running
bun run start              # start the desktop
bun RunCode/editor.ts      # run a single app
```

## Building

| Command                 | Output                                           |
| ----------------------- | ------------------------------------------------ |
| `bun run build`         | `RunOS` for this computer, in the project folder |
| `bun run build:mac`     | `dist/mac/RunOS-arm64`, `RunOS-x64`              |
| `bun run build:linux`   | `dist/linux/RunOS-arm64`, `RunOS-x64`            |
| `bun run build:windows` | `dist/windows/RunOS-arm64.exe`, `RunOS-x64.exe`  |
| `bun run build:dist`    | All three platforms above                        |

To include only some of the apps:

```bash
bun build.ts mac RunCode RunFM
```

When building for another platform or CPU, Bun may need to download the matching runtime.

## Using the executable

| Computer               | File                   |
| ---------------------- | ---------------------- |
| Mac with Apple silicon | `dist/mac/RunOS-arm64` |
| Intel Mac              | `dist/mac/RunOS-x64`   |

```bash
./dist/mac/RunOS-arm64                    # start the desktop
RUNOS_LANG=en ./dist/mac/RunOS-arm64      # start it in English
./dist/mac/RunOS-arm64 --no-splash        # skip the boot screen
./dist/mac/RunOS-arm64 code app.ts        # open a file directly in the editor
./dist/mac/RunOS-arm64 fm ~/Desktop       # open the file manager directly
./dist/mac/RunOS-arm64 --help             # list all subcommands
```

### Desktop basics

| Action                                                                 | Result                                      |
| ---------------------------------------------------------------------- | ------------------------------------------- |
| Double-click an icon, or select it with the arrow keys and press Enter | Open an app                                 |
| `Ctrl-]`                                                               | Start menu (works at any time)              |
| `Tab`                                                                  | Switch windows (when the desktop has focus) |
| Drag the title bar / the `◢` in the bottom-right corner                | Move / resize a window                      |
| `Ctrl-Q`                                                               | Quit RunOS (when the desktop has focus)     |

In most apps, press `?` for help and `Ctrl-Q` to quit.

## Settings

Language, theme, wallpaper and more can be changed in RunOS Settings, in the start menu.

| File                             | Contents                   |
| -------------------------------- | -------------------------- |
| `~/.config/runos/settings.json`  | RunOS settings             |
| `~/.config/runos/wallpaper.json` | Wallpaper                  |
| `~/.config/runos/scripts/`       | "My scripts" in RunTerm    |
| `~/.config/runcode/config.json`  | Theme shared by the apps   |
| `~/.config/runcalnd/`            | To-do items and time zones |

| Environment variable | Purpose                          |
| -------------------- | -------------------------------- |
| `RUNOS_LANG`         | Interface language, `zh` or `en` |
| `RUNOS_NO_SPLASH=1`  | Skip the boot screen             |
| `RUNFM_TRASH`        | Trash folder for RunFM to use    |

### Optional tools on Linux

| Feature                | Requires                          |
| ---------------------- | --------------------------------- |
| Clipboard              | `wl-clipboard`, `xclip` or `xsel` |
| Move to trash          | `gio`                             |
| Zip archives           | `zip`, `unzip`                    |
| Image mode in RunAscii | ImageMagick                       |

## Adding an app

Create a `RunXXX/` folder in the project (XXX can be letters, digits or underscores). The build finds and includes it automatically.

**TypeScript app**: needs a `package.json` whose `start` script names the entry file:

```json
{
  "name": "runxxx",
  "type": "module",
  "scripts": { "start": "bun main.ts" }
}
```

**Shell app**: add a `RunXXX.sh` (`RunXXX.cmd` or `.bat` on Windows). See `RunShell/` for an example.

## Troubleshooting

**The build succeeds, but an app is missing**
Check that its folder has a `package.json` and that `start` points to an existing file. Otherwise `build.ts` skips the app without an error. The first line of the build output (`應用程式：…`, meaning "Apps: …") lists the apps it found.

**macOS says it can't open the file or can't verify the developer**
The executables aren't notarized by Apple, so they may be blocked after being downloaded or sent with AirDrop. If you trust where the file came from, run:

```bash
xattr -d com.apple.quarantine RunOS-arm64
```

**`Permission denied`**

```bash
chmod +x RunOS-arm64
```
