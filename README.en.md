<div align="center">
  <img src="assets/relay.png" width="76" alt="Codex Relay">
  <h1>Codex Relay</h1>
  <p><a href="README.md">简体中文</a> · <strong>English</strong></p>
  <p>Codex is still working, but you only have 5% of your subscription quota left. Do you have to stay at your desk to switch to an API?</p>
  <p><strong>Stay signed in to ChatGPT. A third-party API takes over automatically, and Relay switches back when your subscription quota recovers.</strong></p>
  <p>
    <a href="https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe"><strong>Download the Windows x64 installer</strong></a> ·
    <a href="https://github.com/dawn2766/codex-relay/releases/latest">Releases and checksums</a> ·
    <a href="docs/guide.en.md">User guide</a>
  </p>
</div>

Relay forwards only model requests from local conversations to the third-party API. You can keep working in the same conversation and continue using **cloud sync, cross-device collaboration, Dot, and plugins exclusive to Codex subscribers**. **GPT web search** also remains available if the third-party API and model support it.

## Why use Codex Relay instead of CC Switch?

Both tools can [keep you signed in to ChatGPT](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/guides/codex-official-auth-preservation-guide-zh.md). If you want to **use your subscription first and pay per request only when quota runs low**, Relay saves you two manual switches.

| Tool and mode | When five-hour quota drops to 5% | After quota recovers |
| --- | --- | --- |
| **Codex Relay** · Automatic | **Switches to a third-party API automatically** | **Switches back to the subscription automatically** |
| [CC Switch v4.0.62](https://github.com/farion1231/cc-switch/blob/v4.0.62/README_ZH.md) · Official account routing | [Pauses official requests](https://github.com/farion1231/cc-switch/blob/v4.0.62/src-tauri/src/proxy/codex_quota_protection.rs#L50) by default; you switch to an API manually | If you switched to an API, you must switch back manually |

CC Switch is a better fit for managing several tools together, such as Claude Code, Codex, and Gemini CLI. It supports [provider failover](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/user-manual/zh/4-proxy/4.3-failover.md#L14-L22), but official accounts do not take part in that rotation.

## Quick start

1. Sign in to Codex for Windows with ChatGPT and choose **OpenAI** as the default model provider.
2. Run the installer, leave **Automatic** (自动选择) selected, and click **Install and connect** (安装并接入). In Relay, add a provider endpoint that supports the Responses API and your current model. Enter a separate API key for that endpoint.
3. Start a new local conversation and send a message. Click the tray icon and check **Latest inference** (最近推理) to see whether the request used your subscription or the API.

By default, Relay [switches early](docs/guide.en.md#automatic-switching) when **5% of five-hour quota** or **2% of weekly quota** remains. It also tries to switch when OpenAI confirms that quota is exhausted. If Codex has already disabled the Send button, Relay cannot re-enable it.

> **Third-party API usage is billed separately.** The provider may receive the full conversation, code, attachments, and tool results. Relay does not redact this content. Add only providers you trust. Select **Official only** (仅官方) when working on sensitive projects. [Read about data and privacy](docs/guide.en.md#data-and-privacy).

<p align="center">
  <img src="assets/dashboard.png" width="480" alt="Relay dashboard showing both subscription quota windows, the inference mode, fallback endpoints, and the destination of the latest request">
</p>

<sub>The current installer is unsigned. Codex Relay is an independent community project and is not affiliated with OpenAI.</sub>
