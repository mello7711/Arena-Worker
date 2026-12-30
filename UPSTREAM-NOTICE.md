# 上游参考库归属声明

Arena Worker 参考或使用了以下上游开源组件。每个组件保留其原始许可证，Arena Worker 本身基于 MIT 许可证。

## 运行依赖（package.json）

| 组件 | 许可证 | 项目地址 | 用途 |
|------|--------|----------|------|
| Electron | MIT | https://github.com/electron/electron | 桌面应用框架（开发依赖） |
| js-yaml | MIT | https://github.com/nodeca/js-yaml | YAML 解析 |
| lmfpd-sdk | 见各自 LICENSE | 见 package.json | 指纹模型更新库 |
| playwright | Apache-2.0 | https://github.com/microsoft/playwright | 浏览器自动化 |

## 随包或运行时获取的组件

| 组件 | 许可证 | 项目地址 | 用途 |
|------|--------|----------|------|
| Node.js | MIT | https://github.com/nodejs/node | 运行时（runtime\node.exe） |
| cloudflared | Apache-2.0 | https://github.com/cloudflare/cloudflared | Cloudflare Tunnel 客户端 |
| uv | MIT OR Apache-2.0 | https://github.com/astral-sh/uv | Python 包管理 |
| CPython | PSF License | https://github.com/python/cpython | Python 运行时 |
| Mihomo | GPL-3.0 | https://github.com/MetaCubeX/mihomo | 代理核心 |
| Windows MCP | 见上游 LICENSE | 由 uv 在首次使用时下载 | Windows 系统 MCP 工具 |

## 基准 / 参考素材

| 组件 | 许可证 | 说明 |
|------|--------|------|
| 鹈鹕参考图与基准（`鹈鹕测试/参考/`：index.html、images/、images-zoo/ 等） | **MIT + NO CLAUDE License (MITNC-1.0)**，SPDX `LicenseRef-MITNC-1.0` —— **不是普通 MIT** | Copyright (c) 2026 JoJohanse。含附加排除条款：对 Anthropic 及其关联方等 Excluded Party 不授予任何权利，再分发须随附许可证与第 2 节。全文见 `鹈鹕测试/参考/LICENSE-pelican-bicycle-benchmark`。 |

## 版权

- Arena Worker：MIT License（见 LICENSE）
- 第三方组件的版权归各自作者所有，详见其 LICENSE 文件
- 鹈鹕参考素材：见 `鹈鹕测试/参考/LICENSE-pelican-bicycle-benchmark`（MITNC-1.0）
