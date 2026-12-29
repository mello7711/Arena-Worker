# Arena Worker — Windows 桌面工作台

[English](./README-EN.md) | **中文**

Arena Worker 是一个 Windows 桌面工作台（Electron），内嵌 Arena Web UI、本地桥接 API、本地 MCP 网关（浏览器 / Windows / PowerShell 工具）、代理池与隧道支持。适用于模型指纹测试、鹈鹕筛选基准、会话整理与本地 MCP 自动化。

## 📺 宣传片

| 视频 | 说明 |
|------|------|
| [Arena-Worker-GitHub.mp4](assets/videos/Arena-Worker-GitHub.mp4) | GitHub 发布宣传片（含仓库地址尾帧） |

## 🖼️ 界面预览

![Arena Worker 主界面](assets/images/Arena-Worker.png)

![Arena Worker GitHub 宣传图](assets/images/Arena-Worker-GitHub.png)

![Arena Preview](assets/images/Arena-Preview.jpg)

## 🚀 快速开始

### 便携版（免安装）

1. 解压 `Arena-Worker-1.1.1-win-x64.zip` 到任意目录（支持中文路径和空格）
2. 运行 `Arena Worker.bat`
3. 首次运行会从 `bundled/` 种子化 `mihomo.exe`，并在 `desktop\mcp-runtime\python\` 创建 Python junction

### 安装版

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
```

可选参数 `-InstallDir <path>` 指定安装目录，默认 `%LOCALAPPDATA%\Programs\Arena Worker`。安装器会说明：
- 自动安装 Cloudflare Tunnel 客户端（cloudflared）
- 不会注册系统服务
- 需公网访问时，请在「本地 MCP」中开启

卸载：`uninstall.ps1`（默认保留 `.arena-gui` 数据，传 `-RemoveData` 可删除）

## 📋 系统要求

- Windows 10 / 11 x64
- 无需系统 Node.js（已内置 `runtime\node.exe`）
- 需已安装 Chromium 浏览器（Chrome 或 Edge），用于登录流程
- 首次 MCP 使用需联网：`uv` 会将 MCP 工具包下载到 `desktop\mcp-runtime\cache`（本地重建，不随包附带）

## 📁 目录结构

```
Arena-Worker/
├── assets/
│   ├── images/          # 宣传图片与截图
│   └── videos/          # 宣传视频
├── bin/                 # 安装器与打包脚本
├── desktop/             # Electron 主进程 + MCP 运行时
├── launcher/            # 启动器桥接
├── prompts/             # 提示词模板
├── src/                 # 本地桥接后端（127.0.0.1:20140）
├── test/                # 测试用例
├── upstream-docs/       # 上游参考库文档
├── 鹈鹕测试/             # 鹈鹕筛选基准（参考图 27 张 + 索引页）
├── .env.example         # 环境变量示例
├── install.ps1          # 安装脚本
├── launch.ps1           # 启动脚本
├── uninstall.ps1        # 卸载脚本
├── LICENSE              # MIT 许可证
├── NOTICE.md            # 第三方组件归属声明
├── SECURITY.md          # 安全说明
└── UPSTREAM-NOTICE.md   # 上游参考库归属说明
```

## 🔒 脱敏声明

本发布版本已彻底脱敏：
- 账号库、代理订阅、自建服务器 Token 均已剥离
- `.arena-gui\` 私有数据目录（`credentials.json`, `proxies.dpapi`, `auth-token.txt`, `mcp-token.json` 等）不随包附带，也不入库
- 安装包内 `.env` 为全新随机生成的密钥，非本机数据

## 📚 第三方参考库归属

Arena Worker 本身基于 **MIT 许可证** 开源。以下第三方组件保留各自原始许可证：

| 组件 | 许可证 | 来源 |
|------|--------|------|
| Electron / Chromium | MIT / BSD-style | `node_modules\electron\dist\LICENSE` |
| Node.js | MIT | https://github.com/nodejs/node |
| cloudflared | Apache-2.0 | https://github.com/cloudflare/cloudflared |
| uv | MIT OR Apache-2.0 | https://github.com/astral-sh/uv |
| CPython | PSF License | https://docs.python.org/3/license |
| Mihomo | GPL-3.0 | https://github.com/MetaCubeX/mihomo |
| js-yaml | MIT | `node_modules\js-yaml\LICENSE` |
| playwright | Apache-2.0 | `node_modules\playwright\LICENSE` |
| lmfpd-sdk (指纹模型更新库) | 见各自 LICENSE | `node_modules\lmfpd-sdk\LICENSE` |
| Windows MCP (本地 MCP 网关) | 见上游 LICENSE | `desktop\mcp-runtime\` |

更多详情请参阅：
- [NOTICE.md](NOTICE.md) — 第三方组件归属声明
- [UPSTREAM-NOTICE.md](UPSTREAM-NOTICE.md) — 上游参考库详细归属
- [SECURITY.md](SECURITY.md) — 安全使用说明

## 🐛 反馈

通过您获取此构建版本的渠道向维护者报告问题，或在 GitHub 提交 Issue：  
https://github.com/mello7711/Arena-Worker/issues
