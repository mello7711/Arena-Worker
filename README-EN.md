# Arena Worker

Windows desktop workspace: embedded Arena web UI, local bridge API, local MCP
gateway (browser / Windows / PowerShell tools), proxy pool and tunnels.

## Connection experience in 3.0

The local MCP status page guides you through authorization, connection and the cold-start package. Expand the connection checks to inspect each component and copy a diagnostic snapshot without accounts, tokens, private paths, server addresses or raw logs. Component readiness still requires a real tool call from your conversation to confirm end-to-end operation.

Desktop activity shows the capsule and blue glow. Ordinary browser activity shows the blue glow. Approval prompts remain available for high-risk tools according to your authorization settings.


## ✨ Coming up

- **🔁 Reverse proxy support** — bring your own reverse-proxy lines; the workbench keeps full functionality, and you decide which line to use.
- **📬 Mailbox: many accounts × many environments × many proxies** — bulk-import accounts, bind a dedicated proxy to each account environment, switch in one click, no cross-talk.
- **🖥 Self-hosted server relay** — tunnel through your own server, no third-party dependency. Still in development, stay tuned.

> All three are under development and will ship with upcoming releases.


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
## Version 2.0.0

See [release preparation and verification status](RELEASE-2.0.0.md). See the release notes for verified behavior and remaining limitations.

- Account quotas are controlled by the platform; changing a proxy does not restore quota. Bulk mailbox import and account/environment/proxy binding remain in development.
- Persistent Cloudflare 429 responses require a pause and network checks. A different proxy exit is not a guaranteed fix.
- Fingerprints suggest candidates, not verified model identities. Compare pelican results and your own tasks; model routing can change.
- The workbench includes Chromium. External Chrome/Edge control requires Arena Bridge; incognito access requires its separate extension permission.
- Release staging excludes personal accounts, sessions, subscriptions, server credentials, tokens and logs. Local configuration remains separate.
