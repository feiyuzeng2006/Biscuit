# Biscuit

English | [简体中文](README.zh.md)

Open a project, follow imports to the affected code and tests, and send a few selected lines to Biscuit. Review proposed edits before writing and inspect the checks afterwards.

Biscuit was previously named Feiyu. The commands and existing data locations stay the same.

**Source preview** — The project map, line references, task record and subscription controls are available in builds from this working tree. Public release 0.96.0 still uses the previous interface. [Workbench guide and reproducible checks (Chinese)](docs/studio.md)

**Team acceptance preview** — Open a Git project on the Linux desktop and press `Ctrl Shift Y`. Confirm expected behavior, run the same examples or pinned tests against a baseline and the working tree, and export an offline report. This local preview has no billing. [Examples and runtime requirements (Chinese)](docs/delivery.md)

Press `Ctrl P` to search for files or symbols, or paste a stack trace to locate the relevant lines in your project. Press `Shift Enter` on a stack frame to reference just that line. Try `Feiyu.use_model` to open a class method or `feiyu/agent.py:100` to jump to a line. Use the task editor to adjust reasoning effort where the model supports it.

## Install on Linux

**Recommended: one command installs both the desktop app and CLI.** Requires Linux x86_64 and an internet connection.

```bash
curl -fsSL https://raw.githubusercontent.com/feiyuzeng2006/Biscuit/main/get.sh | bash
```

No Python, Node.js, or sudo required. The installer uses your user directory and adds the command directory to your Bash or Zsh configuration when needed.

Once installed, open **Biscuit** (previous releases: **Feiyu**) from your application menu. Or open a new terminal and run:

```bash
feiyu-desktop  # Desktop app
feiyu          # CLI
```

To update, run the same installation command again.

### Download an installer

Visit the [download page](https://github.com/feiyuzeng2006/Biscuit/releases/latest) and choose a format:

- **deb**: for distributions using apt. In the download directory, run `sudo apt install ./feiyu-desktop_0.96.0_amd64.deb`.
- **AppImage**: run `chmod +x Biscuit-0.96.0.AppImage`, then double-click the file. If FUSE is missing, use the one-command installer above.

Packages are unsigned. See the download page for tested systems and known limitations.

### Download mirrors

For in-app updates the preview offers an optional free mirror at gh-proxy.com. The installer in this tree also accepts `BISCUIT_UPDATE_MIRROR=gh-proxy bash get.sh`. This third-party mirror is off by default. Verification still uses the digest from GitHub.

Set `BISCUIT_UPDATE_MIRROR` to one or more HTTPS download bases separated by commas or spaces. For a CNB release mirror, use `https://cnb.cool/<org>/<repo>/-/releases/download`. Run the Linux installer or start Biscuit from the shell with that variable set. Each client tries the mirrors in order and falls back to GitHub Releases.

On Windows, set `$env:BISCUIT_UPDATE_MIRROR = '<HTTPS download base>'` in PowerShell, then launch the installed `feiyu-desktop.exe` from that window.

GitHub supplies the official SHA256 used to verify each download. When GitHub metadata is unreachable, you can transfer the installer and its official checksum from another device. On Linux, run `bash get.sh Biscuit-0.96.0.AppImage <official-sha256>`. The [mirror release guide](docs/release-mirrors.md) describes how to publish a mirror.

## Update notifications

The app checks at startup and every six hours. You can also check manually or dismiss a version.

From 0.93.0, choose Update now (立即更新) in the desktop sidebar to download and verify a new release, then Restart and update (重启并更新). AppImage updates preserve the launcher path. Debian installations may ask for administrator authorization. Users of 0.92.0 or earlier must install the first upgrade using their existing method.

## First launch

In the desktop preview you can explore a local project before connecting a model. Open **模型与订阅** to sign in with ChatGPT, enter a coding-plan key or add a separate API model. Some subscriptions run in their installed official terminal clients, which manage their own sign-in, permissions and usage.

In the CLI, run `feiyu` and enter `/connect` for subscriptions or `/key add` for a separate API. Older desktop versions offer API setup via “Connect model.” Check your provider’s region, key type and billing settings before sending a task.

## Install the CLI from source

Requires Git, Python 3.10+, and an internet connection. Run in a Linux terminal:

```bash
git clone https://github.com/feiyuzeng2006/Biscuit.git
cd Biscuit
./install.sh --cli-only
~/.local/bin/feiyu
```

If venv is missing on Debian/Ubuntu, run `sudo apt install python3-venv` first. Keep the source directory; after updating the code, run the installer again.

## Windows

On the [download page](https://github.com/feiyuzeng2006/Biscuit/releases/latest), download **Biscuit.Setup.0.96.0.exe** for Windows 10 or later on x64. Double-click it to install offline. The installer includes Python and Git Bash and keeps existing Feiyu settings and conversations. Connecting to a hosted model still requires internet access.

The installer is unsigned, so Windows may show a security warning. Run `Get-FileHash .\Biscuit.Setup.0.96.0.exe -Algorithm SHA256` in PowerShell and compare the result with the official `SHA256SUMS` on the release page before installing.

A macOS installer is not available yet.
