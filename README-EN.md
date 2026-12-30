# Arena Worker

Windows desktop workspace: embedded Arena web UI, local bridge API, local MCP
gateway (browser / Windows / PowerShell tools), proxy pool and tunnels.

## In development

Reverse proxy support, bulk mailbox/account imports with a dedicated environment and proxy per account, and self-hosted server connectivity are still in development. Please stay tuned. Existing manual account switching and the proxy pool remain separate features.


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
- Chromium is built into Electron. Desktop login and web access need no separate browser.
- Controlling an external browser through Arena Bridge requires Chrome or Edge and the extension.
- Network access on first MCP use: uv downloads MCP tool packages into
  `desktop\mcp-runtime\cache` (not shipped, rebuilt locally).
- The pelican reference images/benchmark under `鹈鹕测试\参考\` are **not** MIT:
  they are licensed under MITNC-1.0 (MIT + NO CLAUDE exclusion, SPDX
  `LicenseRef-MITNC-1.0`), Copyright (c) 2026 JoJohanse — see
  `鹈鹕测试\参考\LICENSE-pelican-bicycle-benchmark`. See `UPSTREAM-NOTICE.md` and `NOTICE.md`.

## Layout

- `desktop\` Electron app + MCP runtime (extension, uv, Python, cloudflared)
- `src\` local bridge backend, started by the desktop app on 127.0.0.1:20140
- `runtime\node.exe` bundled Node.js; `bundled\mihomo.exe` proxy core seed
- `MANIFEST.sha256` SHA-256 + size for every shipped file