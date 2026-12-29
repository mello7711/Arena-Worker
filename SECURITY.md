# Security

- The bridge API and MCP gateway bind to 127.0.0.1 by default. Do not expose
  them to a LAN or the internet without understanding the authorization model:
  MCP tools can drive your browser, files and PowerShell within the scopes
  you grant in the app.
- Tunnels (Cloudflare quick tunnel / Tailscale / direct server) publish the
  MCP gateway under a token-protected URL. Anyone with the full URL + token
  can call tools within your granted scopes. Revoke tokens you no longer use.
- `.arena-gui\` holds account sessions, cookies, proxy subscriptions and
  tokens. Never share or upload that folder. This package ships without it.
- Report issues to the maintainer through the channel you got this build from.