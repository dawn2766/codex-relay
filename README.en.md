<div align="center">
  <h1><img src="assets/relay.png" width="48" align="absmiddle" alt=""> Codex Relay</h1>
  <p>
    <strong>Use a third-party API in Codex and keep your ChatGPT subscription features.</strong><br>
    Relay switches to your API when quota runs low and back to your subscription when it recovers.
  </p>
  <p>
    <a href="https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe"><strong>Download for Windows x64</strong></a> ·
    <a href="docs/guide.en.md">User&nbsp;guide</a> ·
    <a href="https://github.com/dawn2766/codex-relay/releases">Releases</a> ·
    <a href="https://github.com/dawn2766/codex-relay/issues">Issues</a> ·
    <a href="README.md">简体中文</a>
  </p>
  <p>
    <a href="https://github.com/dawn2766/codex-relay/releases/latest"><img src="https://img.shields.io/github/v/release/dawn2766/codex-relay?label=Release&amp;logo=github&amp;labelColor=15273B&amp;color=007B70" alt="Latest stable release"></a>
    <a href="#quick-start"><img src="https://img.shields.io/badge/Windows-x64-1675B9?labelColor=15273B" alt="Windows x64"></a>
    <a href="docs/guide.en.md#download-and-install"><img src="https://img.shields.io/badge/API-Responses-B65A20?labelColor=15273B" alt="Responses API"></a>
  </p>
  <img src="assets/overview.en.png" alt="Codex stays signed in to ChatGPT for cross-device access, Dot, plugins, and Sites. Your API provider bills inference separately from your Codex quota.">
  <p>
    <a href="#why-codex-relay">Overview</a> ·
    <a href="#quick-start">Quick&nbsp;start</a> ·
    <a href="#choose-a-model-per-conversation">Model picker</a> ·
    <a href="#automatic-switching">Switching</a> ·
    <a href="#inference-modes">Modes</a> ·
    <a href="#faq">FAQ</a>
  </p>
</div>

## Why Codex Relay?

When you run out of subscription quota, you can sign in to Codex with an API key and keep coding. But [mobile remote control, ChatGPT Sites, and some plugins](https://learn.chatgpt.com/docs/pricing#feature-availability) are unavailable with API key sign-in alone.

Codex Relay runs in the Windows system tray. It keeps Codex signed in to ChatGPT and sends model requests from your local chat to a fallback API when needed. You can continue in the same conversation. **Your API provider bills the inference it handles. Those requests don't count against your Codex subscription quota.**

For example, Codex can use your API to diagnose a failing test while you check progress and approve actions from a [paired phone](https://learn.chatgpt.com/docs/remote-connections). Your computer needs to stay awake and online.

Cross-device access, cloud sync, Dot, subscription-only plugins, and ChatGPT Sites retain your account permissions. Web search also requires support from your provider and model. [What still counts toward my quota?](#faq)

## Quick start

Download the [Windows x64 installer](https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe). It includes Node.js and is currently unsigned. You can find the SHA-256 checksum on the [release page](https://github.com/dawn2766/codex-relay/releases/latest).

> [!IMPORTANT]
> **Enable only providers you trust.** A third-party API may receive your full conversation, code, attachments, and tool results without redaction. Automatic switching can send the same content to multiple providers. For sensitive work, select **Official only** (仅官方) in Relay and use a model without an endpoint label in Codex throughout the conversation. [Data and privacy](docs/guide.en.md#data-and-privacy)

1. **Sign in to Codex.** Choose **Sign in with ChatGPT** in Codex for Windows. Set **Settings → Model provider** to **OpenAI**.
2. **Connect Relay.** Run the installer, leave **Automatic** (自动选择) and **Follow Codex** (跟随 Codex) enabled, and click **Install and connect** (安装并接入).
3. **Add a fallback API.** Open Relay from the system tray and click **Add** (添加). Enter an endpoint ID, an HTTPS base URL, and either a separate API key or the name of the environment variable that holds it. The provider must support the **Responses API** and your current model. To link an existing configuration, choose **Import from Codex** (从 Codex 导入).
4. **Verify your first message.** Start a new local chat in Codex and send a message. Check the time and destination under **Latest inference** (最近推理). With plenty of quota left, you should see **Official** (官方).

Connect before you run out of quota. If Codex has disabled the Send button, Relay receives no request and cannot re-enable it.

**Using [Codex IM](https://github.com/dawn2766/codex-im)?** In **Reserves and alerts** (预留与提醒), enable **让 Codex IM 使用面板所选的推理方式**, save, and select **Automatic**. Turn off **Follow Codex** to keep Relay running after you quit the desktop app. [IM setup and data sharing](docs/guide.en.md#codex-im)

<details>
<summary>Example fallback endpoint</summary>

This example stores the key in a Windows user environment variable named `NORTH_API_KEY`. Replace `https://north.example.com/v1` with your provider's base URL. Leave off `/responses`. Enter either the environment variable name or the key itself. [Import and configuration examples](docs/guide.en.md#download-and-install)

<p align="center">
  <img src="assets/endpoint.png" width="500" alt="Example endpoint North with an HTTPS base URL. The key comes from NORTH_API_KEY, so the API key field is empty.">
</p>

</details>

## Choose a model per conversation

Click **Official models** (官方模型) on the ChatGPT quota card or **Models** (模型) next to an endpoint. Click **Fetch list** (获取列表) and check the models you want, or enter a full model ID and press Enter. Save to add the entries the next time Codex refreshes its model picker.

| Choice in Codex | Inference and context compaction for this conversation |
| --- | --- |
| **官方 · gpt-6.3-astra** | Uses your ChatGPT subscription only, even with a fixed endpoint. Running out of quota never sends this request to a paid API. |
| **North · gpt-6.3-astra** | Uses North only, at its own rates, even in **Official only** mode. |
| **North · gpt-6.3-astra（压缩后自动）** | Uses North until compaction. Compaction and requests containing compacted history follow Automatic routing and billing. |
| **North · gpt-6.3-astra（仅本站）** | Returns to North for all requests, including compaction. Continuation depends on whether North can read the current summary. |
| **gpt-6.3-astra** | A regular model follows the rules on the Relay panel. |

Switching models leaves the panel settings and other conversations unchanged. [Setup and refresh instructions](docs/guide.en.md#choose-a-model-per-conversation)

**Labeled models work only while Relay is connected.** Click **Exit Relay** (退出 Relay) to restore direct access. Relay saves your selections for the next time you connect. [Exit and restore direct access](docs/guide.en.md#exit-and-restore-direct-access)

**HTTP streaming is the default.** You can enable WebSocket separately for your subscription and each endpoint. Open **Official models** or an endpoint's **Models** dialog and click **Test connection** (测试连接). If supported, check **Prefer WebSocket** (优先使用 WebSocket) and save. **Latest inference** shows the actual transport. [Test results and fallback rules](docs/guide.en.md#websocket-and-http)

**Switching providers in a long conversation** can expose incompatible tool IDs. Relay repairs copied IDs and preserves tool results and compaction items. In the endpoint's **Models** dialog, select **Standalone compaction** (独立压缩接口) if needed. If both methods fail, you can opt into **Automatic continuation** (压缩后自动接续). Even with a fixed endpoint, this can send history and subsequent requests to the subscription or an eligible paid provider and incur charges. [Troubleshoot compaction and encrypted history](docs/guide.en.md#long-conversations-and-compaction)

## Automatic switching

To keep an API for specific tasks, check **Exclude from automatic selection** (不参与自动选择) when adding, importing, or editing the endpoint. Relay skips endpoints marked **Manual only** (仅手动) during automatic switching. You can still pick a fixed endpoint or choose its labeled model in Codex. [Settings and example](docs/guide.en.md#manual-only-endpoints)

In this example, the five-hour quota drops from **8%** to **5%**. Relay sends the next request to the fallback endpoint North. Check **Latest inference** at the bottom of the dashboard to see which provider handled the request.

![Two Relay dashboards in Automatic mode. The first request went to the subscription and the second to the fallback endpoint North. Both returned HTTP 200.](assets/switching.en.png)

| Subscription status (default settings) | Next request in Automatic mode |
| --- | --- |
| Both quotas exceed their reserves and the subscription is available | Uses your ChatGPT subscription |
| Five-hour quota falls to **5%** or below, or weekly quota to **2%** or below | Tries available fallback endpoints in priority order |
| The five-hour quota has reset, but weekly quota is still at **2%** | Stays on the API until both quotas exceed their reserves |

Set each threshold under **Reserves and alerts** (预留与提醒). A value of **0** disables early switching for that window. Relay can still try a fallback if OpenAI explicitly reports that quota is exhausted.

**An ordinary rate limit or network failure won't trigger a switch to a paid API.** Once a reply starts streaming, Relay keeps it with the same provider. [Full switching rules](docs/guide.en.md#automatic-switching)

## Inference modes

These modes apply to regular models. Choose a mode from the system tray. It takes effect on the next request. Drag the handle to the left of an endpoint to change its priority. Relay keeps the original model name when switching endpoints.

| Goal | Mode | Destination |
| --- | --- | --- |
| Use the API only when quota runs low | **Automatic**<br>自动选择 | Switches between the subscription and your fallback APIs |
| Keep sensitive code away from third parties | **Official only**<br>仅官方 | Sends requests only to OpenAI, even if quota runs out |
| Save your subscription quota for other tasks | **Fixed endpoint**<br>固定站点 | Uses the chosen API by default. Keep automatic continuation off to stay on that endpoint. |

## FAQ

<details>
<summary><strong>What still counts toward my subscription quota?</strong></summary>

Your API provider bills local inference and context compaction requests that Relay sends to it. Requests already sent to OpenAI, tasks on other devices, and some ChatGPT features can still use subscription quota. For example, [creating or editing a ChatGPT Site](https://help.openai.com/en/articles/20001339-creating-and-using-chatgpt-sites) counts as Codex usage.

Dot, voice, and remote connections still use OpenAI services and remain subject to your plan and workspace settings. The CLI, IDE, and hosted Codex Cloud tasks do not use Relay's fallback keys.

</details>

<details>
<summary><strong>Why didn't an existing chat switch to the API?</strong></summary>

Check the timestamp under **Latest inference**. A chat opened before Relay connected may still be using a direct connection. Try a new local chat once Relay is ready. If a request relies on a file or conversation ID held by the original provider, Relay cannot switch automatically. Select the provider that holds the data.

If no endpoint is eligible for automatic switching, Relay stays on the subscription by default. You can choose to pause inference instead under **Reserves and alerts**. [Troubleshoot connections and quota](docs/guide.en.md#limitations-and-troubleshooting)

</details>

<details>
<summary><strong>How does Relay fit with CC Switch?</strong></summary>

[CC Switch v4.0.62](https://github.com/farion1231/cc-switch/blob/v4.0.62/README.md) manages multiple coding tools and can [preserve ChatGPT sign-in](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/guides/codex-official-auth-preservation-guide-zh.md). Its [quota protection](https://github.com/farion1231/cc-switch/blob/v4.0.62/src-tauri/src/proxy/codex_quota_protection.rs#L50) pauses new official requests. Official accounts stay outside its [provider failover queue](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/user-manual/en/4-proxy/4.3-failover.md#L14-L22).

Use Relay's **Automatic** mode to switch to an API and back based on subscription quota. Turn off Codex routing in other tools first so only one tool manages the model endpoint.

</details>

<details>
<summary><strong>How do I update Relay or restore a direct connection?</strong></summary>

Click **Check for updates** (检查更新). After you confirm the download, Relay waits for connections to go idle before installing. To restore a direct connection long-term, run the installer and choose **Remove local endpoint** (移除本机入口). Relay keeps your endpoints and keys. [Updates and uninstall](docs/guide.en.md#updates-and-uninstall)

</details>

## Feedback and contributions

- [Report an issue or suggest a feature](https://github.com/dawn2766/codex-relay/issues). Include the Relay and Codex versions, inference mode, and steps to reproduce. Remove keys, account identifiers, and private code.
- [Build and test from source](docs/guide.en.md#build-and-test-from-source) covers the Windows installer, UI, and client tests. Start with [quota decisions](src/quota.mjs), [request routing](src/relay.mjs), or the [tray dashboard](windows/Dashboard.cs).

<sub>Codex Relay is an independent community project and is not affiliated with OpenAI.</sub>
