<div align="center">
  <img src="assets/relay.png" width="76" alt="Codex Relay">
  <h1>Codex Relay</h1>
  <p><strong>简体中文</strong> · <a href="README.en.md">English</a></p>
  <p>Codex 还在跑任务，订阅额度只剩 5%。要守着电脑切 API 吗？</p>
  <p><strong>不用退出 ChatGPT 订阅账号。第三方 API 自动接手，额度恢复后自动切回订阅。</strong></p>
  <p>
    <a href="https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe"><strong>下载 Windows x64 安装包</strong></a> ·
    <a href="https://github.com/dawn2766/codex-relay/releases/latest">版本与校验文件</a> ·
    <a href="docs/guide.md">使用指南</a>
  </p>
</div>

Relay 只把本地对话的模型请求交给第三方 API。你可以在原对话里继续工作，照常使用**云端同步、跨设备协同、Dot 和 Codex 订阅专属插件**。第三方 API 和模型支持时，**GPT 联网搜索**也能继续用。

## 有了 CC Switch，为什么还选 Codex Relay？

两者都能[保留 ChatGPT 登录](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/guides/codex-official-auth-preservation-guide-zh.md)。如果你想**优先用订阅，只在额度不足时按量付费**，Relay 能帮你省掉两次手动切换。

| 工具与模式 | 5 小时额度降到 5% | 额度恢复后 |
| --- | --- | --- |
| **Codex Relay** · 自动选择 | **自动切到第三方 API** | **自动切回订阅** |
| [CC Switch v4.0.62](https://github.com/farion1231/cc-switch/blob/v4.0.62/README_ZH.md) · 官方账号路由 | 默认[暂停官方请求](https://github.com/farion1231/cc-switch/blob/v4.0.62/src-tauri/src/proxy/codex_quota_protection.rs#L50)，需手动切到 API | 若已切到 API，需手动切回订阅 |

CC Switch 更适合统一管理 Claude Code、Codex、Gemini CLI 等工具。它支持[供应商故障转移](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/user-manual/zh/4-proxy/4.3-failover.md#L14-L22)，但官方账号不参与轮换。

## 快速开始

1. 在 Windows 版 Codex 中用 ChatGPT 登录，默认模型服务商选 **OpenAI**。
2. 运行安装包，保留「自动选择」，点击「安装并接入」。在 Relay 中添加支持 Responses API 和当前模型的站点，填入独立 API Key。
3. 新建本地对话，发一条消息。点击托盘图标，在「最近推理」里查看用的是订阅还是 API。

Relay 默认在 **5 小时额度剩 5%** 或 **每周额度剩 2%** 时[提前切换](docs/guide.md#自动切换规则)。官方确认额度耗尽时也会尝试切换。如果 Codex 已禁用发送，Relay 无法解锁输入框。

> **第三方 API 单独计费。** 站点可能收到完整对话、代码、附件和工具结果。Relay 不对这些内容脱敏。请只添加可信站点，处理敏感项目时选「仅官方」。[了解数据与隐私](docs/guide.md#数据与隐私)

<p align="center">
  <img src="assets/dashboard.png" width="480" alt="Relay 面板显示两档订阅额度、推理方式、备用站点和最近一次推理的去向">
</p>

<sub>当前安装包未签名。Codex Relay 是独立社区项目，与 OpenAI 无隶属关系。</sub>
