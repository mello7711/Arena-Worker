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
- Pelican reference benchmark (`鹈鹕测试\参考\`, incl. index.html, images/,
  images-zoo/): **MIT + NO CLAUDE License (MITNC-1.0)**, SPDX
  `LicenseRef-MITNC-1.0` — **not plain MIT**. Copyright (c) 2026 JoJohanse.
  It carries a NO CLAUDE exclusion: no rights are granted to Anthropic, PBC,
  its affiliates, or their agents/systems. Full text:
  `鹈鹕测试\参考\LICENSE-pelican-bicycle-benchmark`.