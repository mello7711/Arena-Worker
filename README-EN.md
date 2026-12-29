# Arena Worker

Windows desktop workspace: embedded Arena web UI, local bridge API, local MCP
gateway (browser / Windows / PowerShell tools), proxy pool and tunnels.

## Video and promotional images

[Watch the new promotional video](assets/videos/Arena-Worker-GitHub.mp4)

45 seconds, portrait format, background music, no voice-over. Some feature visuals are animated illustrations.

[View all eight promotional images](assets/images/promo)

![Arena Worker](assets/images/promo/01.png)

## Run (portable)

Unzip anywhere (Chinese characters and spaces in the path are OK), then run
`Arena Worker.bat`. First run seeds `.arena-gui\tools\mihomo.exe` from
`bundled\` and creates the Python junction under `desktop\mcp-runtime\python\`.
All account data, cookies, tokens and logs live in `.arena-gui\` next to the
program; nothing private is shipped in this package.

## Install

Run `powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1`
(optionally `-InstallDir <path>`). It copies the program, seeds first-run
files, and creates Desktop + Start Menu shortcuts. `uninstall.ps1` removes
the program and shortcuts; your `.arena-gui` data is kept unless you pass
`-RemoveData`.

## Requirements

- Windows 10/11 x64. No system Node.js needed (bundled `runtime\node.exe`).
- A Chromium browser (Chrome or Edge) already installed, for login flows.
- Network access on first MCP use: uv downloads MCP tool packages into
  `desktop\mcp-runtime\cache` (not shipped, rebuilt locally).

## Layout

- `desktop\` Electron app + MCP runtime (extension, uv, Python, cloudflared)
- `src\` local bridge backend, started by the desktop app on 127.0.0.1:20140
- `runtime\node.exe` bundled Node.js; `bundled\mihomo.exe` proxy core seed
- `MANIFEST.sha256` SHA-256 + size for every shipped file