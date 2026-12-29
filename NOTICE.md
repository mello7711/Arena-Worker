# Notices

Arena Worker itself is MIT licensed (see LICENSE). Bundled third-party
components keep their own licenses:

- Electron / Chromium: MIT / BSD-style, see
  `node_modules\electron\dist\LICENSE` and `LICENSES.chromium.html`.
- Node.js: MIT, https://github.com/nodejs/node/blob/main/LICENSE
- cloudflared: Apache-2.0, https://github.com/cloudflare/cloudflared
- uv: MIT OR Apache-2.0, https://github.com/astral-sh/uv
- CPython: PSF License, https://docs.python.org/3/license.html
- Mihomo: GPL-3.0, https://github.com/MetaCubeX/mihomo (binary in `bundled\`,
  copied to `.arena-gui\tools\` on first run; source at the link above)
- js-yaml, argparse, playwright, playwright-core, lmfpd-sdk: see each
  package's LICENSE under `node_modules\`.