# Arena Worker — Windows 桌面工作台

[English](./README-EN.md) | **中文**

Arena Worker 是一个 Windows 桌面工作台（Electron），内嵌 Arena 网页界面、本地桥接 API、本地 MCP 网关（浏览器 / Windows / PowerShell 工具），并支持代理池与隧道。适用于模型指纹测试、鹈鹕筛选基准、会话整理和本地 MCP 自动化。

## 从这里开始

![工作台离线使用指南](使用说明/图片/离线指南-实拍.png)

[完整图文使用指南](使用说明/使用指南.md) · 工作台内也可从「本地 MCP → 使用指南」离线阅读。

教程包含安装登录、网络与代理、账号与模型池、鹈鹕和指纹抽取、进度接力、授权与高危审批、浏览器扩展、公网隧道和冷启动包。每个章节说明操作步骤、原理与常见问题。

## 📺 宣传片

[宣传片](assets/videos/Arena-Worker-GitHub.mp4)

<p>
  <img src="assets/images/promo/01.png" width="49%" alt="">
  <img src="assets/images/promo/02.png" width="49%" alt="">
</p>

<p>
  <img src="assets/images/promo/03.png" width="49%" alt="">
  <img src="assets/images/promo/04.png" width="49%" alt="">
</p>

<p>
  <img src="assets/images/promo/05.png" width="49%" alt="">
  <img src="assets/images/promo/06.png" width="49%" alt="">
</p>

<p>
  <img src="assets/images/promo/07.png" width="49%" alt="">
  <img src="assets/images/promo/08.png" width="49%" alt="">
</p>

## 🚀 安装与运行

### 安装版（推荐）

运行 `Arena-Worker-<版本>-Setup.exe`，安装界面中可以：
- 选择安装路径，默认为 `%LOCALAPPDATA%\Programs\Arena Worker`
- 了解安装器会自动安装 Cloudflare Tunnel 客户端（cloudflared）
- 了解不会注册系统服务；需要公网访问时，在「本地 MCP」中手动开启

### 便携版（免安装）

解压 `Arena-Worker-<版本>-win-x64.zip` 到任意目录（支持中文路径和空格），双击 `Arena Worker.bat`。首次运行会从 `bundled\` 中准备 `mihomo.exe`，并在 `desktop\mcp-runtime\python\` 下创建 Python 连接点。

### 源码运行（开发者）

```bat
start-gui.bat
```

脚本会在缺少 `ArenaLocalBridge.exe` 时自动调用 `bin\build-launcher.ps1` 构建。

## 📋 系统要求

- Windows 10 / 11 x64
- 无需系统 Node.js（已内置 `runtime\node.exe`）
- 已内置 Chromium 内核（Electron），工作台登录和网页使用无需另装浏览器。
- 使用 Arena Bridge 操作外部浏览器时，需要安装 Chrome 或 Edge 及对应扩展。
- 首次使用 MCP 需要联网：`uv` 会把 MCP 工具包下载到 `desktop\mcp-runtime\cache`，该目录不随包附带，由本地重建

## 📁 仓库结构

```
Arena-Worker/
├── assets/
│   ├── images/          # 宣传图与界面截图
│   └── videos/          # 宣传视频
├── bin/                 # 构建、打包与安装器脚本（Setup.cs 等）
├── desktop/             # Electron 主进程与 MCP 运行时
├── launcher/            # 本地桥接启动器（ArenaLocalBridge.cs）
├── prompts/             # 提示词模板
├── src/                 # 本地桥接后端（默认 127.0.0.1:20140）
├── test/                # 测试
├── upstream-docs/       # 上游参考文档
├── 鹈鹕测试/             # 鹈鹕筛选基准（索引页 index.html 与参考图）
├── .env.example         # 环境变量示例
├── install.sh           # 安装辅助脚本
├── start-gui.bat       # 源码启动入口
├── stop-gui.bat        # 停止入口
├── LICENSE              # MIT 许可证
├── NOTICE.md            # 第三方组件声明
├── SECURITY.md          # 安全说明
├── UPSTREAM-NOTICE.md   # 上游参考库归属
├── README-EN.md         # 英文版说明
└── README.md            # 本文件（中文）
```

## 🔒 脱敏声明

- 账号库、代理订阅和自建服务器令牌均已从发布内容中剥离
- `.arena-gui\` 私有数据目录（如 `credentials.json`、`proxies.dpapi`、`auth-token.txt`、`mcp-token.json`）不随包附带，也不入库
- 仓库中的 `.env.example` 只是示例，不含真实密钥

## 📚 第三方组件归属

Arena Worker 本身基于 **MIT 许可证**。第三方组件保留各自的许可证，详见 [UPSTREAM-NOTICE.md](UPSTREAM-NOTICE.md) 与 [NOTICE.md](NOTICE.md)。

| 组件 | 许可证 | 说明 |
|------|--------|------|
| Electron | MIT | 桌面应用框架 |
| Node.js | MIT | 运行时 |
| js-yaml | MIT | YAML 解析 |
| playwright / playwright-core | Apache-2.0 | 浏览器自动化 |
| lmfpd-sdk | 见各自 LICENSE | 指纹模型更新库 |
| cloudflared | Apache-2.0 | 隧道客户端 |
| uv | MIT OR Apache-2.0 | Python 包管理，用于下载 MCP 工具 |
| CPython | PSF License | Python 运行时 |
| Mihomo | GPL-3.0 | 代理核心 |
| Windows MCP | 见上游 LICENSE | 首次使用时由 uv 下载，不随包附带 |

## 🐛 反馈

请通过获取本构建版本的渠道反馈，或在 GitHub 提交 Issue：
https://github.com/mello7711/Arena-Worker/issues

## 📖 使用指南

- [使用指南（网络与代理、鹈鹕与指纹测试、授权与高危审批、公网隧道）](使用说明/使用指南.md)
