<div align="center">
  <h1><img src="assets/relay.png" width="48" align="absmiddle" alt=""> Codex Relay</h1>
  <p>
    <strong>使用第三方 API，保留 ChatGPT 订阅功能</strong><br>
    订阅额度不足时自动切到 API，恢复后自动切回。
  </p>
  <p>
    <a href="https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe"><strong>下载 Windows x64 安装包</strong></a> ·
    <a href="docs/guide.md">使用指南</a> ·
    <a href="https://github.com/dawn2766/codex-relay/releases">更新日志</a> ·
    <a href="https://github.com/dawn2766/codex-relay/issues">反馈问题</a> ·
    <a href="README.en.md">English</a>
  </p>
  <p>
    <a href="https://github.com/dawn2766/codex-relay/releases/latest"><img src="https://img.shields.io/github/v/release/dawn2766/codex-relay?label=Release&amp;logo=github&amp;labelColor=15273B&amp;color=007B70" alt="最新正式版"></a>
    <a href="#快速开始"><img src="https://img.shields.io/badge/Windows-x64-1675B9?labelColor=15273B" alt="Windows x64"></a>
    <a href="docs/guide.md#下载与安装"><img src="https://img.shields.io/badge/API-Responses-B65A20?labelColor=15273B" alt="Responses API"></a>
  </p>
  <img src="assets/overview.png" alt="Codex Relay 保留 ChatGPT 登录和跨设备协同、Dot、插件、站点等账号功能。第三方 API 处理的模型请求单独计费，不占订阅额度。">
  <p>
    <a href="#为什么使用-codex-relay">简介</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="#按对话选择模型">按对话选模型</a> ·
    <a href="#自动切换">自动切换</a> ·
    <a href="#三种推理模式">推理模式</a> ·
    <a href="#常见问题">FAQ</a>
  </p>
</div>

## 为什么使用 Codex Relay

订阅额度用完后，改用 API Key 登录 Codex 可以继续写代码，但无法使用[手机远程控制、ChatGPT 站点（Sites）和部分插件](https://learn.chatgpt.com/docs/pricing#feature-availability)。

Codex Relay 在 Windows 系统托盘中运行。订阅额度降到预留值时，它会把本地对话的模型请求转给备用 API。**这部分推理按 API 用量单独计费，不消耗 Codex 订阅额度。**

Codex 始终保持 ChatGPT 登录，切换前后可以继续同一段对话。例如，电脑上的 Codex 用第三方 API 分析测试日志时，你仍可通过[已配对的手机](https://learn.chatgpt.com/docs/remote-connections)查看进度、批准操作。电脑需要保持在线且不休眠。

跨设备协同、云端同步、Dot、订阅专属插件和 ChatGPT 站点都沿用原账号的权限。联网搜索还需要第三方 API 和模型支持。[哪些操作仍会消耗订阅额度？](#常见问题)

## 快速开始

[Windows x64 安装包](https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe)自带运行时，无需另装 Node.js。当前版本未签名，可在[发布页](https://github.com/dawn2766/codex-relay/releases/latest)下载 SHA-256 校验文件。

> [!IMPORTANT]
> **只启用你信任的站点。** 第三方 API 可能收到完整对话、代码、附件和工具结果，Relay 不会对这些内容脱敏。自动换站时，多家服务商可能收到相同内容。处理敏感项目时，请在 Relay 选择「仅官方」，并在 Codex 全程使用不带站点名的普通模型。[了解数据与隐私](docs/guide.md#数据与隐私)

1. 在 Windows 版 Codex 中用 ChatGPT 登录，在「设置 → 模型服务商」中选择 **OpenAI**。
2. 运行安装包，保留「自动选择」和「跟随 Codex」，点击「安装并接入」。
3. 从托盘打开 Relay，点击「添加」，填入站点 ID、HTTPS 根地址和独立 API Key 或环境变量名。备用站点须支持 **Responses API** 和当前模型。已有配置可直接「从 Codex 导入」。
4. 新建一段 Codex 本地对话并发送消息。在 Relay 面板底部查看「最近推理」。订阅额度充足时，站点应显示「官方」。

建议在订阅额度耗尽前接入。如果 Codex 已禁用发送，Relay 收不到请求，也无法解锁输入框。

**使用 [Codex IM](https://github.com/dawn2766/codex-im)？** 在「推理设置」中勾选「让 Codex IM 使用面板所选的推理方式」，保存后选择「自动选择」。如需在桌面端退出后继续切站，请关闭「跟随 Codex」，让网关常驻。[查看 IM 设置和数据范围](docs/guide.md#codex-im)

<details>
<summary>备用站点配置示例</summary>

以下示例用 Windows 用户环境变量 `NORTH_API_KEY` 保存密钥。请将 `https://north.example.com/v1` 换成服务商提供的根地址，末尾无需添加 `/responses`。环境变量名和独立 API Key 只填一项。[查看配置与导入步骤](docs/guide.md#下载与安装)

<p align="center">
  <img src="assets/endpoint.png" width="500" alt="示例站点 North 使用 HTTPS 根地址和名为 NORTH_API_KEY 的环境变量，独立 API Key 一栏留空。">
</p>

</details>

## 按对话选择模型

在「ChatGPT 订阅额度」卡片中点击 **官方模型**，或在备用站点右侧点击 **模型**。点击「获取列表」后勾选，或输入完整模型 ID 并按 Enter 添加。保存后，Codex 下次刷新模型列表时就能看到新选项。

| 在 Codex 中选择 | 这段对话的推理和上下文压缩 |
| --- | --- |
| **官方 · gpt-6.3-astra** | 只走 ChatGPT 订阅。即使面板固定了站点或订阅额度用尽，也不切到付费 API |
| **North · gpt-6.3-astra** | 只走 North，按该站计费，即使面板选了「仅官方」 |
| **North · gpt-6.3-astra（委托压缩）** | 仅在压缩时按「自动选择」发送历史，压缩后继续用 North |
| **North · gpt-6.3-astra（压缩后自动）** | 适合无法读取外站摘要的站点。压缩及携带压缩项的后续请求按「自动选择」发送 |
| **gpt-6.3-astra** | 普通模型，按 Relay 面板的原有规则处理 |

切换模型不会修改面板设置，也不会改变其他对话的选择。[查看设置和刷新方法](docs/guide.md#按对话选择模型)

**带来源的模型仅在 Relay 接入时可用。** 点击「退出 Relay」后，Codex 恢复直连。Relay 会保存模型选择，下次接入后可继续使用。[退出与恢复直连](docs/guide.md#退出与恢复直连)

**默认使用 HTTP 流式传输。** 要优先使用 WebSocket，官方订阅请打开「推理设置」，备用站点请点击站点右侧的铅笔。勾选对应选项并保存，同一来源的所有模型共用这项设置。需要验证时可「展开测试」，实际使用的协议见「最近推理」。[测试结果与回退规则](docs/guide.md#websocket-与-http)

**长对话默认由本站压缩。** 如需更改，点击站点右侧的铅笔，展开「上下文压缩」。本站要求单独调用压缩接口时，选「本站独立压缩接口」。本站无法压缩但能读取外站摘要时，选「委托压缩，回本站续聊」。若连外站摘要也无法读取，选「委托压缩，后续自动选择」。委托会将完整历史发给其他渠道，消耗订阅额度或按站点计费。[四种方式的区别](docs/guide.md#长对话与上下文压缩)

## 自动切换

想把某个 API 留给指定任务？添加、导入或编辑站点时，勾选 **不参与自动选择**。自动切站会跳过标为「仅手动」的站点。你仍可固定该站点，或在 Codex 中选择该站模型。[查看设置与示例](docs/guide.md#仅手动使用某个站点)

下图中，5 小时额度从 **8%** 降到 **5%** 后，下一次请求改由备用站点 North 处理。面板底部的「最近推理」会显示实际使用的站点。

![同一段对话切换前后的 Relay 面板。左侧使用订阅，右侧由 North 处理，两次请求均返回 HTTP 200。](assets/switching.png)

| 订阅状态（默认预留值） | 「自动选择」下的下一次请求 |
| --- | --- |
| 5 小时和每周额度都高于预留值，订阅可用 | 优先使用 ChatGPT 订阅 |
| 5 小时剩余 **≤ 5%** 或每周剩余 **≤ 2%** | 按优先级尝试可用的备用站点 |
| 5 小时额度已重置，每周仍只剩 **2%** | 继续使用备用 API，直到两项都高于预留值 |

在「推理设置」中可分别调整两项预留值。设为 **0** 可关闭该项的提前切换。若 OpenAI 明确返回额度耗尽，Relay 仍会尝试备用 API。普通限流或网络故障不会触发付费切换，已开始输出的回复也不会中途换站。[完整切换规则](docs/guide.md#自动切换规则)

## 三种推理模式

以下模式适用于普通模型。在托盘中切换模式，下一次请求生效。模型名保持不变。可拖动站点左侧的六点手柄调整优先级。

| 你想做什么 | 选择模式 | 请求去向 |
| --- | --- | --- |
| 平时用订阅，额度紧张时再付费 | **自动选择** | 在订阅和备用 API 之间自动切换 |
| 处理不能发给第三方的代码 | **仅官方** | 只发给 OpenAI，即使订阅额度耗尽也不会换站 |
| 给其他任务留出订阅额度 | **固定站点** | 默认只发给指定 API。若压缩也要留在本站，选本站压缩或本站独立压缩接口 |

## 常见问题

<details>
<summary><strong>哪些操作仍会消耗订阅额度？</strong></summary>

由备用 API 处理的本地推理和上下文压缩按服务商的费率计费。切换前已发出的请求、其他设备上的任务和部分官方功能仍可能消耗订阅额度。例如，[创建或编辑站点](https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites)会计入 Codex 用量。

Dot、语音和远程连接继续使用官方服务，具体可用性取决于订阅方案和工作区设置。CLI、IDE 和 Codex Cloud 托管任务不会使用 Relay 的备用密钥。

</details>

<details>
<summary><strong>为什么原对话没有切到备用 API？</strong></summary>

先核对「最近推理」的时间。接入前已打开的对话可能仍在直连，请在 Relay 就绪后新建本地对话验证。如果请求只带原站的文件或会话 ID，Relay 无法自动换站，请选择保存原数据的站点。

没有可自动选择的站点时，默认继续使用订阅，也可以在「推理设置」里选择暂停推理。[排查连接和额度问题](docs/guide.md#使用边界与排查)

</details>

<details>
<summary><strong>与 CC Switch 有什么区别？</strong></summary>

[CC Switch v4.0.62](https://github.com/farion1231/cc-switch/blob/v4.0.62/README_ZH.md) 可以统一管理多个编程工具，也能[保留 ChatGPT 登录](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/guides/codex-official-auth-preservation-guide-zh.md)。它的[官方额度保护](https://github.com/farion1231/cc-switch/blob/v4.0.62/src-tauri/src/proxy/codex_quota_protection.rs#L50)会暂停新的官方请求，官方账号不参与[供应商故障转移](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/user-manual/zh/4-proxy/4.3-failover.md#L14-L22)。

如果希望按订阅余量自动切到 API、恢复后再切回，选择 Relay 的「自动选择」。接入前请先关闭其他工具的 Codex 路由，避免同时修改模型入口。

</details>

<details>
<summary><strong>怎么更新或恢复 Codex 直连？</strong></summary>

在面板点击「检查更新」，确认下载后，Relay 会等连接空闲再安装。要长期恢复直连，重新运行安装包并选择「移除本机入口」，站点和密钥会保留。[更新与卸载](docs/guide.md#更新与卸载)

</details>

## 反馈与贡献

- [提交问题或建议](https://github.com/dawn2766/codex-relay/issues)时，请附上 Relay 和 Codex 版本、推理模式及复现步骤。请隐去密钥、账号标识和私有代码。
- [从源码构建与验证](docs/guide.md#从源码构建与验证)涵盖 Windows 安装包、界面和客户端测试。可以从[额度判断](src/quota.mjs)、[请求路由](src/relay.mjs)或[托盘面板](windows/Dashboard.cs)开始阅读代码。

<sub>Codex Relay 是独立社区项目，与 OpenAI 无隶属关系。</sub>
