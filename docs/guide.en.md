# Codex Relay user guide

[简体中文](guide.md) · **English**

[Home](../README.en.md) · [Download and install](#download-and-install) · [Model picker](#choose-a-model-per-conversation) · [Automatic switching](#automatic-switching) · [Everyday use](#everyday-use) · [Data and privacy](#data-and-privacy) · [Troubleshooting](#limitations-and-troubleshooting) · [Updates and uninstall](#updates-and-uninstall) · [Build from source](#build-and-test-from-source)

## Download and install

**[Download the Windows x64 installer](https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe)** · [Release notes and checksum files](https://github.com/dawn2766/codex-relay/releases/latest)

Bring your own third-party endpoint compatible with the **Responses API** and a separate API key. The installer includes the runtime; you do not need to install Node.js separately. The current release is not code-signed and does not include a provider, an API key, or free quota.

> [!IMPORTANT]
> **Third-party API usage is billed separately.** Relay authenticates with the endpoint's own key. The endpoint may receive the full conversation, code, attachments, tool definitions, and tool results without redaction. When Relay switches endpoints automatically, multiple providers you authorized may receive the same content. Enable only providers you trust. For sensitive projects, select **Official only** (仅官方) in Relay and always use a regular model without an endpoint label in Codex.

1. **Stay signed in with your subscription.** [Sign in with ChatGPT](https://developers.openai.com/codex/auth/) in Codex for Windows and choose **OpenAI** under **Settings → Model provider**.
2. **Connect Relay.** Run the installer, review the domain names, and select only fallback endpoints you trust. Leave **Automatic** (自动选择) and **Follow Codex** (跟随 Codex) enabled, then click **Install and connect** (安装并接入).
3. **Set up the third-party API.** If you did not import an endpoint during installation, open Relay from the system tray and click **Add** (添加). Enter the API base URL and its separate key. Alternatively, click **Import from Codex** (从 Codex 导入) to link an existing configuration.
4. **Verify the connection.** Once the tray shows the current mode, start a new **local** conversation in Codex and send a message. Open **Latest inference** (最近推理) in Relay and check the time and destination. If quota is plentiful, you should see **Official** (官方).

**Connect before quota runs out.** If Codex has already disabled sending, Relay receives no request and cannot re-enable the composer. If you use CC Switch or a similar tool, turn off its Codex routing first so the tools do not compete to set the model endpoint.

<details>
<summary>How do I configure an endpoint and its API key?</summary>

Providers need HTTPS, the Responses API, the selected model, and the streaming and tool support your task requires. Long conversations also need a working [compaction route](#long-conversations-and-compaction).

- **Import from Codex** finds providers that can be linked from your user-level `config.toml`. Nothing is added until you select and confirm it. Relay supports a separate `env_key` or an existing `experimental_bearer_token`. If the URL or key source changes, Relay pauses the link; review it and import it again.
- **Add manually** takes an API base URL such as `https://north.example.com/v1`. Choose either an environment variable or a manually entered key. Windows encrypts manual keys with the current user's DPAPI. If you switch to an environment variable, saving removes the old key. Relay will not fall back to that key if the variable is missing.

This example keeps the key in an environment variable. In Windows, open **Edit environment variables for your account** and create a user variable named `NORTH_API_KEY` whose value is the key issued by the provider. Replace the example domain with the real one, then add the following entry to your Codex user configuration:

```toml
[model_providers.north]
name = "North"
base_url = "https://north.example.com/v1"
wire_api = "responses"
env_key = "NORTH_API_KEY"
```

Click **Import from Codex** and confirm the link. After changing the variable's value, select **Refresh quota and keys** (刷新额度与密钥) from the tray menu. With environment variables, Relay stores only the variable name in its settings.

</details>

<details>
<summary>Installer, endpoint editor, and reserve settings</summary>

<p align="center"><img src="../assets/setup.png" width="550" alt="Reviewing individual fallback endpoints during installation"></p>
<p align="center"><img src="../assets/direct.png" width="565" alt="Direct mode showing the default Codex provider, gateway status, and the key source for each fallback endpoint"></p>
<p align="center"><img src="../assets/reserve.png" width="460" alt="Separate reserve thresholds for the two quota windows"></p>
<p align="center"><img src="../assets/import.png" width="490" alt="Choosing which Codex providers to link"></p>
<p align="center"><img src="../assets/editor.png" width="490" alt="Adding a Responses API-compatible endpoint"></p>
<p align="center"><img src="../assets/edit-site.png" width="490" alt="Editing a saved endpoint with Remove on the left and Cancel and Save on the right"></p>

</details>

<details>
<summary>Optional: How do I check the installer with SHA-256?</summary>

A SHA-256 checksum lets you check whether the downloaded installer matches the file in the release. You do not install the `.sha256` file. A matching checksum alone does not authenticate the publisher.

Download the [checksum file](https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe.sha256) from the same release. Open PowerShell in your download directory and compare the 64-character hexadecimal strings printed by these commands. Letter case does not matter. If they differ, do not install the file; download it again.

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\CodexRelay-Setup-x64.exe | Select-Object -ExpandProperty Hash
Get-Content -LiteralPath .\CodexRelay-Setup-x64.exe.sha256
```

</details>

## Choose a model per conversation

You can add the same model under your subscription and several endpoints. For example, leave Relay on **Automatic**, select **官方 · gpt-6.3-astra** in one chat and **North · gpt-6.3-astra** in another. Chats using regular models still switch based on subscription quota.

1. Click **Official models** (官方模型) on the ChatGPT quota card or **Models** (模型) next to an endpoint.
2. Click **Fetch list** (获取列表), filter by name, and check the models you want. You can also enter a full ID such as `vendor/code-large` and press Enter. IDs are case sensitive.
3. Use **Show selected** (只看已选) to review the selection. Uncheck an entry to remove it. Click **Save models** (保存模型). While Relay is connected, Codex adds the entries the next time it loads the official catalog. If the list stays unchanged, fully quit and reopen Codex.
4. Select a model with a provider label in Codex. Choose a regular model to resume the panel rules. Leave the default provider set to OpenAI.

**Latest inference** shows the endpoint, transport, and selection method for the most recent request across all chats and subtasks. When several chats are active, check the model label in each chat to confirm its selection.

CLI and IDE clients sharing the same Codex home may also show provider labels. Choose regular models in those clients. Only the desktop app and Codex IM with routing enabled can use fallback keys.

### ChatGPT subscription

**Fetch list** reads the official models visible in your local Codex client. This works even if you have no fallback endpoints. Adding an ID manually leaves your account permissions unchanged.

<p align="center"><img src="../assets/official-models.png" width="490" alt="Official model picker for ChatGPT with a list of models and a count of selected items"></p>

**Selecting 官方 · model ID sends inference and compaction only to your ChatGPT subscription.** This overrides a fixed endpoint and can spend reserved quota even with strict reserves enabled. If OpenAI declines the request or quota runs out, Relay returns the official response without trying a paid API.

### Endpoint models

Check the address before clicking **Fetch list**. Only that action calls the endpoint's `GET /models` with its own API key. It sends no conversation data and runs no inference. Manual entry also works without a list. An endpoint must be enabled and have a usable key for its models to appear in Codex.

<p align="center"><img src="../assets/models.png" width="490" alt="The North model picker with a fetch button, search field, manual entry, and selected-only filter"></p>

**An explicit endpoint model takes precedence over all three panel modes, including Official only.** Relay uses the endpoint's own key and the original model ID. By default, it stays on that endpoint even if the request fails. The endpoint may receive earlier conversation history and charge its own rates. When you enable [delegated compaction](#long-conversations-and-compaction), check the label beside the model name.

The same model can appear under multiple endpoints. Reordering endpoints or rotating a key at the same address preserves the selection. Disabling a site, losing its key, or breaking its import link hides those entries after refresh. Switch affected conversations to an available model. Changing the address clears that endpoint's model list and resets its transport to HTTP so old conversations cannot silently move to the new address.

This list does not restrict automatic fallback for regular models. Check that the endpoint supports the Responses API and your chosen model. A model ID alone cannot confirm tool support, context size, reasoning levels, or image support.

### Exit and restore direct access

Choose **Exit Relay** (退出 Relay) in the panel or tray menu. Relay removes the local endpoint it added and stops accepting new requests. Replies already in progress can finish. Clicking × closes only the panel.

**Models labeled with 官方 or an endpoint name work only while Relay is connected.** After you exit, Codex connects directly. If an old chat still lists a cached endpoint model, choose a regular model. If it still points to the old address, reload the conversation or restart Codex. Relay keeps your endpoints and model choices. The entries return when Codex refreshes its list after Relay reconnects.

With **Follow Codex** enabled, exiting pauses Follow until you next launch Codex. With Follow off, reconnect manually. To disable Relay long-term and keep your settings, [remove the local endpoint](#updates-and-uninstall) with the installer.

### WebSocket and HTTP

**Your subscription and each endpoint default to HTTP streaming.** When upgrading from 1.18.x or earlier, enable WebSocket separately for each provider you want to use it with.

1. Open **Official models** or an enabled endpoint's **Models** dialog. Relay tests the first checked model, or the first listed model if none are checked. With no model ID it can only test the handshake.
2. Click **Test connection** (测试连接). You can run the test with WebSocket off. With a model selected, Relay sends a short, fixed test instruction with `generate: false`. It sends no conversation history or tool results. The test checks only that provider and leaves your settings unchanged. If the provider generates output despite the warmup flag, Relay warns you about possible charges.
3. If supported, check **Prefer WebSocket** (优先使用 WebSocket) and click **Save models**. Start a new local chat, send a message, and check the actual transport under **Latest inference**.

A successful handshake confirms the connection. A successful warmup also shows that the selected model accepts the tested Responses message. The handshake time cannot predict time to first token, long-running task reliability, or compatibility with other models. If the handshake is rejected, keep HTTP. For authentication errors or unavailable models, check your sign-in, endpoint key and model permissions.

| Request | Transport setting |
| --- | --- |
| Explicit subscription model, or regular model in Official only mode | Uses the subscription setting |
| Endpoint model, or regular model in Fixed endpoint mode | Uses that endpoint's setting. A linked Codex provider with `supports_websockets = false` still uses HTTP. |
| Regular model in Automatic mode | Selects the destination by quota, reserves and endpoint order, then applies its setting. An HTTP-only endpoint keeps its priority. |
| Context compaction | Native compaction can reuse WebSocket. Standalone or delegated compaction and requests with an ambiguous compaction route use HTTP with full history. An endpoint delegating only compaction can use WebSocket for regular turns. Pinning an endpoint with automatic continuation after compaction keeps HTTP for history checks. |

[WebSocket continuation](https://developers.openai.com/api/docs/guides/websocket-mode/) can send only new input and the previous response ID. This reduces repeated uploads across turns and tool calls. Network and provider behavior still affect time to first token and reliability.

**Automatic failover** — Relay checks the route before each request, including tool results. If quota data is unavailable, the usual waiting and reserve rules apply. A mode or quota change leaves a streaming reply in progress. If the next request needs another endpoint, Relay closes the old connection before sending it. Codex may briefly show a reconnect notice as it supplies the full history. Previous response IDs stay with their endpoint. Inputs that depend on remote file IDs cannot switch automatically. A different provider may need to cache the prompt again.

**Temporary HTTP fallback** — Relay attempts WebSocket only when Codex requests an upgrade. As long as an available provider has WebSocket enabled, a recognized desktop session can return to WebSocket after a turn on an HTTP endpoint. After a failed handshake, Relay skips WebSocket attempts for that provider for 60 seconds. The same routing rules apply over HTTP. If an endpoint accepts the handshake but cannot process Responses messages, turn off WebSocket for that endpoint.

The local and upstream connections can use different protocols. Relay accepts one complete request locally, streams upstream HTTP events back to Codex and closes the local socket. Codex reconnects with full history. Once back on a WebSocket endpoint, it can resume incremental requests. **Latest inference** shows the upstream protocol.

**Warmup and billing** — Some providers generate and bill a response even when Codex requests a warmup. Relay blocks automatic warmup requests to third-party endpoints. Codex may need to reconnect for the first message. The subscription retains native warmup. Manually testing a third-party model can still incur a charge.

**Connection reuse** — Relay pings the upstream WebSocket every 20 seconds. If an idle connection has been silent for 40 seconds or reaches 55 minutes of age, Relay retires it before the next request to leave room for the [connection limit](https://developers.openai.com/api/docs/guides/websocket-mode/#connection-behavior-and-limits). Heartbeats leave the idle timeout unchanged. These checks never interrupt a response in progress.

**Disconnects and billing** — Codex decides whether to retry both WebSocket and HTTP requests. A disconnect alone never causes Relay to replay a request or switch endpoints. While Codex is reconnecting, wait before sending another message. A native retry may regenerate an unfinished reply and lose partial text. If the provider processed the original request, both attempts may be billed.

### Long conversations and compaction

Click the pencil beside the endpoint and expand **Long conversations** (长对话). This setting applies to all its models. Each model appears once per endpoint in the picker.

- **Local endpoint compaction** is the default. If the provider requires `/responses/compact` on the same endpoint, check **Use standalone compaction** (使用本站独立压缩接口).
- **Delegate compaction** (通过其他渠道压缩) suits endpoints that can read summaries from other providers but cannot compact. For a fixed or explicitly selected endpoint, only compaction follows Automatic routing. Inference returns to that endpoint immediately, even during a tool loop. The picker label shows **委托压缩**.
- **Continue with Automatic routing after compaction** (压缩后继续自动选择) appears only after enabling delegation. Use it when the endpoint cannot read external summaries. Automatic routing handles compaction and all requests carrying compacted history. The label shows **压缩后自动**. The selected destination can change with quota and availability.

**Delegation shares the full conversation with another provider.** Relay keeps the model ID and submits the history over HTTP. It uses subscription quota above the reserve, then eligible paid endpoints in priority order, skipping those that also delegate compaction. Charges can apply. If there is no eligible provider, Relay protects the reserve and retains the compaction item. Remote references cannot move automatically. With a regular model in Automatic mode, ordinary inference still follows the usual quota and priority rules.

**Upgrading from 1.22** preserves the original routing and billing choices. The previous automatic continuation setting corresponds to both delegation and continued Automatic routing. Clear the latter to return to the endpoint after compaction. Conversations using the old **仅本站** entry still use that endpoint exclusively. To switch those conversations to the new rules, select the currently listed endpoint model.

#### Common compaction errors

| What you see | What to do |
| --- | --- |
| `input[…].id` must begin with `ctc` or `fc` | Retry the original conversation through Relay. When a tool item copies its `call_…` handle into `id`, Relay repairs the outbound item ID and keeps `call_id`, arguments and tool results intact. Histories with item references keep their original IDs. |
| Compaction produces a regular answer or reports `expected exactly one compaction output item` | Try [standalone compaction](https://developers.openai.com/api/docs/guides/compaction/) on that endpoint. If both methods fail, select a compatible provider or enable delegated compaction. |
| Standalone compaction returns 422 with `all candidates were removed by api_format` | No route at this endpoint currently supports that compaction format for the model. Automatic mode can try the next eligible endpoint after an explicit refusal without output or usage. Switch manually for pinned routes. Regular inference remains available. |
| `Item with id 'rs_…' not found` or `invalid_encrypted_content` | Relay tries to recover readable inline reasoning on the same provider. If the compaction item itself is unreadable, return to the provider that created it. |
| Upstream 409 with `The proven encrypted agent owner is currently unavailable` | Let Codex retry in the current chat. Relay preserves the error and request ID. It keeps the history, provider selection and cache key intact for this error. If the refusal persists, keep the conversation and send the request ID to the provider. |

**Resuming the current chat** — Codex can reconnect with the complete transcript after an incremental WebSocket request fails. Provider retry instructions take priority. If the same endpoint repeatedly reports that the original account is unavailable for a turn, and the provider gives no guidance, the first retry follows the normal client timing. Relay then suggests delays of 2, 8, 30 and 60 seconds. Codex controls the attempt count. You can cancel during the wait. The task can still pause if the account remains unavailable.

**Branches and caching** — A new chat starts without the previous history. A branch inherits the context up to the fork, including existing compaction items. It receives a new thread ID and normally a different cache key. Staying in the same chat preserves the cache key and input prefix. Actual cache hits depend on the provider's routing and cache lifetime.

**Standalone compaction is specific to each endpoint.** For a self-contained streaming request ending in `compaction_trigger`, Relay sends the ordered history to that provider's `/responses/compact`, omitting the trigger and the unsupported `configuration_update` items. Relay converts the returned window to a stream only when it contains one valid compaction item and no additional content that Codex would lose. A regular answer cannot replace compacted history. An invalid success response does not trigger a second generation.

**History recovery** requires a structured encrypted reasoning refusal (400/422) or a missing ID (404) matching inline reasoning, without output, usage or remote dependencies. Only the first WebSocket frame can trigger recovery. Relay removes the rejected reasoning ID and ciphertext while retaining readable summaries. A second distinct refusal with `store: false` allows one batch recovery, for at most two retries. An encrypted reasoning refusal with no item specified allows a single recovery attempt. Rejected reasoning with only ciphertext has no readable fallback. User and assistant messages, tool results and compaction items stay intact. Relay keeps a bounded in-memory record of successfully handled IDs by account, endpoint, model and thread. It leaves local session files and server storage settings unchanged.

## Automatic switching

### Manual-only endpoints

To reserve an API for specific tasks, click the pencil next to it. Leave **Enable this endpoint** checked, check **Exclude from automatic selection** (不参与自动选择), and save. You can also set this during setup, import, or manual entry. Existing endpoints keep their settings when you upgrade.

In the example below, Orbit is marked **Manual only** (仅手动). When quota reaches a reserve, Relay sends a regular model request to North. Even if North rejects the request, Relay skips Orbit.

<p align="center"><img src="../assets/dashboard.png" width="565" alt="North is eligible for automatic selection, Orbit is manual-only, and Studio is disabled"></p>

| Endpoint setting | Automatic switching | Fixed endpoint or labeled model |
| --- | --- | --- |
| Enabled with a usable key | Follows priority order | Available |
| Enabled with a usable key and marked **Manual only** | Always skipped | Available |
| Disabled or missing a key | Skipped | Unavailable |

The setting covers HTTP, WebSocket, context compaction, and Codex IM when connected. Changes apply to the next request. Replies in progress can finish. Clear the checkbox to restore the endpoint to its original position in the automatic order.

### Reserves and quota recovery

By default, **Automatic** switches to a third-party API when **5% of five-hour quota** or **2% of weekly quota** remains. Once both windows are above their respective reserve thresholds and the subscription is available again, the next inference request goes back to OpenAI.

| Five-hour quota remaining | Weekly quota remaining | Next inference request in Automatic mode |
| ---: | ---: | --- |
| 32% | 10% | Uses the ChatGPT subscription |
| **5%** | 8% | Reserve reached; tries fallback APIs in order |
| 100% | **2%** | Five-hour quota has reset but weekly quota is still low; continues using the API |
| 76% | 100% | Both windows have recovered; returns to the subscription |

To use more of your subscription quota before switching, open **Reserves and alerts** (预留与提醒). Each threshold can be set to **0–99%**. Setting a window to **0** disables early switching for that window. Even with both thresholds at zero, Relay still tries a fallback API if OpenAI explicitly reports that quota is exhausted. **An ordinary rate limit or network failure does not trigger a switch from the subscription to a paid API.**

<details>
<summary>What if a quota reading is stale, a reply has started, or no fallback endpoint is eligible?</summary>

- **Stale reading.** With a reserve enabled, Automatic mode waits up to 10 seconds for a quota refresh if there is an eligible endpoint or you chose to pause when none is available. Relay routes the request as soon as it confirms the quota. If the reading still cannot be confirmed, the panel shows **Waiting for quota confirmation** (等待确认额度). The request stays on your machine, and Codex decides whether to retry.
- **Reply already underway.** Relay reads quota from official response headers and streaming events. It switches the current request to a fallback endpoint only after an explicit quota rejection with no sign of output or billing. Once output starts, Relay never initiates failover or replay. If Codex retries a dropped connection, current quota and endpoint settings apply to the new request.
- **Model-specific limits.** When the official service identifies a separate limit for a model, a rejection affects only that model even if the response omits usage percentages. Account-wide limits still apply to all models.
- **No eligible endpoint.** When every endpoint is manual-only, disabled, or missing a key, Relay keeps using the subscription by default. To protect your remaining quota, choose to pause inference under **Reserves and alerts**.
- **Quota notifications.** When a reserve threshold is reached, Relay sends a Windows notification. Click it to open the panel. You can disable just these notifications in **Reserves and alerts** without affecting automatic switching.
- **Background checks.** Relay checks less often in pinned and official-only modes and after a minute of inactivity in Automatic mode. After 10 minutes without inference requests, background checks pause. You can still open the panel to check your quota.

</details>

## Everyday use

### Codex IM

[Codex IM](https://github.com/dawn2766/codex-im) runs a separate local Codex process for QQ and WeChat. **IM routing is off by default on new installations and upgrades from older versions.** While off, IM requests that reach Relay stay on the official service.

1. Open **Reserves and alerts** (预留与提醒), check **让 Codex IM 使用面板所选的推理方式**, and save. The panel will show **含 Codex IM**.
2. Select **Automatic**. IM shares the desktop app’s reserves, endpoint order, and mode. **Official only** and pinned endpoints also apply to both. Providers can receive full IM history, attachment contents, and tool results and charge their own rates.
3. To keep switching after quitting the desktop app, turn off **Follow Codex**. Leave Relay and the Codex IM listener running and keep the PC awake and online.
4. In a private QQ or WeChat chat, select the local engine with `/engine codex`, send a normal message, and check the time and destination under **Latest inference**. A session loaded before setup can retain its previous URL. In that case, restart the account’s listener after its current work finishes.

This option covers local inference and context compaction requests identified by `codex-im`. IM handles messaging and tool execution separately. Dot, standalone CLI and IDE clients do not use Relay’s fallback keys. Disabling the option stops future IM dispatches to fallback providers. It cannot recall data already sent.

### Choose an inference mode

**These three modes apply to regular models.** Leave **OpenAI** as the default provider in Codex. Changes in the Relay panel or tray menu take effect on the next request. Conversations with an [explicit subscription or endpoint selection](#choose-a-model-per-conversation) keep their chosen destination.

| What you want to do | Mode | Next local inference request |
| --- | --- | --- |
| Use the subscription first and an API only when quota runs low | **Automatic** (自动选择) | Tries fallback endpoints in your preferred order when a reserve is reached or exhaustion is confirmed |
| Keep project data away from third parties | **Official only** (仅官方) | Uses only the ChatGPT subscription; never calls a third-party API, even when quota runs out |
| Use one API directly or save subscription quota for another task | **Fixed endpoint** (固定站点) | Stays on the selected endpoint unless you enable delegated compaction in the endpoint settings. |

The upper-right corner of the panel shows the active mode. **Latest inference** at the bottom shows the time, endpoint, and result of the last request. **Switching endpoints does not change the model name.** Make sure your fallback supports the original model. Automatic mode follows priority order and skips endpoints cooling down for the current model and API path. If all eligible endpoints are cooling down, Relay tries them in their original order.

<details>
<summary>Refreshing quota, reordering endpoints, choosing a fixed endpoint, and managing notifications</summary>

- **Open and move the panel.** Click the tray icon to open it. Drag a blank area at the top of the window, its icon, or its title to move it. Hovering over the tray icon preloads the panel; Relay releases it if you do not open it within 15 seconds. When Relay is connected, clicking × pauses panel refreshes. Reopening within 60 seconds reuses the window.
- **Check your subscription quota.** While connected, Relay checks both quota windows when you open the panel from the tray or switch back to it. It reuses valid readings less than 30 seconds old and checks again after a reset. Hovering over the tray icon does not query your quota. Opening the panel leaves idle background polling paused.
- **Refresh manually.** Click **Refresh** (刷新) on the quota card or **Refresh quota and keys** (刷新额度与密钥) in the tray menu to check immediately and reload keys. Relay shares a query already in progress. On success, the panel shows **Updated** (已更新) and the reading time. If the refresh fails, check your ChatGPT sign-in and network, then click **Retry** (重试).
- **Fixed endpoint.** Click the button to expand the list. Check the name and domain before choosing an endpoint. To collapse the list, click the button again, press `Esc`, or click elsewhere in the panel. Opening or closing the list, or selecting the same endpoint again, does not change routing.
- **Fallback order.** Drag the six-dot handle to the left of an endpoint, or focus the handle with the keyboard and press `Alt + ↑ / ↓`. Dropping it in its original position does not save a change.
- **Disable or remove an endpoint.** Click the pencil next to the endpoint. To disable it temporarily, clear **Enable this endpoint** (启用此站点) and save. To remove it, choose **Remove endpoint** (移除站点) at the bottom left and check the name before confirming. Relay deletes the endpoint and its locally saved key. Your Codex configuration and environment variables stay intact. Disabling or removing the fixed endpoint switches Relay to **Official only**.
- **Notification frequency.** During a single run, each window triggers one alert while its quota stays below the reserve. Relay alerts again if quota recovers and then drops back to the threshold. Confirmed exhaustion triggers a separate alert. Windows notification permissions and Do Not Disturb can suppress pop-ups.

</details>

<details>
<summary>How does Follow Codex work?</summary>

| When | What runs on your computer |
| --- | --- |
| You sign in to Windows | The startup entry checks the last Follow setting. If it is waiting for Codex, only the startup helper, `RelayWatch.exe`, runs. No port is opened. |
| You start Codex normally | The helper detects the desktop process and asks Relay to check the provider and sign-in state. Once the forwarding process is ready, Relay sets the local endpoint and the helper exits. |
| You fully exit Codex | After about two seconds, Relay removes its local endpoint, releases the port, and closes the tray application. Replies already in flight can finish. Only the startup helper remains, waiting for the next launch. |

While waiting for Codex, the helper checks the process list once per second. It automatically uses lightweight process snapshots on Windows versions that support them. On older systems it falls back to the original method within the same check. Once it finds Codex, it tracks that process directly rather than repeatedly scanning the list.

The startup helper checks only processes, the Follow flag, and configuration file modification times. It does not read API keys, conversations, or quota. Leave **Codex Relay** enabled in Windows Startup apps. Codex is still running when minimized to the tray, and reopening it quickly reuses the existing connection.

</details>

<details>
<summary>What if I change the default provider in Codex settings?</summary>

With **Follow Codex** enabled, you can switch back and forth under **Codex Settings → Model provider** without restarting or keeping the Relay panel open.

| Action or state | What Relay does |
| --- | --- |
| Select a third-party provider, or start Codex with one selected | Codex connects directly. Relay removes its endpoint and stops accepting new requests. Replies already in flight can finish. |
| Switch back to OpenAI | After confirming that you are signed in with ChatGPT and that no other gateway controls the endpoint, Relay reconnects using the previous inference mode. An open panel updates automatically. |
| You are signed in with an API key, not signed in, or using another model endpoint | Relay leaves the direct connection alone. It checks again when sign-in or configuration recovers. Relay does not switch accounts for you. |

If you kept a direct connection at first install, or an earlier version lost the Follow state, click **Enable Follow** (开启跟随) once in the third-party direct-connection panel. If OpenAI is selected, you can click **Connect Relay** (接入 Relay). The note beside the button explains where data goes and how it is billed. You do not need to reconfirm each automatic reconnection.

Changing the default provider does not migrate conversations that are already loaded. If the first installation offers only **Install only** (仅安装), check your ChatGPT sign-in, the default provider, and whether another tool already controls the model endpoint.

</details>

## Data and privacy

**What can a third-party endpoint see?** Relay sends the selected endpoint the context that Codex supplies for inference. As with a direct connection, an `accountId` and usage figures in a tool result retain their original values. The endpoint can see them again whenever Codex includes that history in a later request.

**Does Relay redact the request body?** No. Relay does not scan conversations, files, or tool results for account IDs or keys. Passwords, tokens, and other sensitive data already in that content may reach the endpoint. Review the provider's data retention policy first. If a conversation contains sensitive information, keep it on **Official only** with a regular model and start a fresh conversation for third-party use.

**How does Relay handle authentication and client information?** Relay uses the destination's API key and removes ChatGPT authentication headers, account headers, cookies, and internal ChatGPT message data. The endpoint can receive original session, thread, window and installation IDs, `client_metadata`, tool calls and the client version. These IDs may allow providers to correlate requests when you switch endpoints. Codex controls whether to send `store` and which value to use.

**What does Relay store locally?** The local service must process official requests and authentication headers. Its runtime state file records only the current mode, quota, endpoint availability, and status of the latest inference request. It does not log request bodies, replies, authentication headers, or API keys. Windows encrypts manually entered keys with the current user's DPAPI. With environment variables, Relay settings store only the variable name.

<details>
<summary>How does another provider pick up an existing conversation?</summary>

| Scenario | How Relay handles it |
| --- | --- |
| Codex connected directly | You can manage fallback endpoints when the panel is open. There is no background gateway, and Relay does not change the default provider, sign-in, or conversation. |
| Regular model, Official only | Checks recognized model history and preserves the original body bytes, compression and client identifier when no compatibility changes are needed. |
| Relay connected, Automatic | Checks subscription quota. Only checks for provider-specific references when a fallback is needed. Ordinary rate limits or network errors do not trigger a switch to a paid API. |
| Relay connected, Fixed endpoint | Uses the chosen endpoint by default. Delegation applies only to compaction unless you also opt into continued Automatic routing for requests carrying compacted history. |
| Subscription model | Restores the model ID and sends the request only to OpenAI with the original ChatGPT authentication and request fields. Quota readings still inform Automatic mode. |
| Endpoint model | Follows the endpoint and continuation label. Restores the original model ID in the request body and routing metadata. |
| Fallback API in use | Uses the endpoint's API key and sends uncompressed JSON as a direct client would. Reuses the original JSON bytes when no changes are needed. Streams regular responses as they arrive and leaves network retries to Codex. |

**Both routes stream replies.** In the Codex version tested here, custom providers without [`supports_websockets`](https://developers.openai.com/codex/config-reference/) use HTTP POST and receive server-sent events (SSE). Relay accepts HTTP on the loopback address, sends HTTPS requests to the third party with the correct content length, and forwards the reply as it arrives.

For official streams using gzip, zstd, br or deflate, Relay reads quota events as it forwards the original compressed bytes to Codex. Third-party streams pass through directly and do not affect Relay's subscription readings. Servers should honor the client's `Accept-Encoding` header. The Codex build tested here advertises zstd and gzip. Forcing another compression format can trigger client retries.

**Why might I see 426?** Relay can return 426 if WebSocket is off everywhere or the client or protocol cannot be identified. [The tested Codex version](https://github.com/openai/codex/blob/rust-v0.180.0-alpha.5.1/codex-rs/core/src/client.rs#L2236-L2248) can stay on HTTP for the lifetime of that session. Relay leaves incoming HTTP requests on HTTP. For older sessions, let active tasks finish and fully restart Codex before resuming the chat, or start a new chat. See [WebSocket and HTTP](#websocket-and-http).

**How does a pinned endpoint differ from a direct connection?** Relay checks the active sign-in and endpoint settings before it sends inference to the selected endpoint. With delegation off, quota readings never redirect pinned requests. Relay does not import provider-specific headers, query parameters, or retry policies. Use a direct connection if you need them. Codex can also generate different tool descriptions and request metadata for the built-in provider. Relay keeps the actual tool definitions.

</details>

<details>
<summary>How does caching work, and why can switching endpoints affect cost?</summary>

A cache on one endpoint usually cannot be reused on another. Even on the same endpoint, tool definitions, model parameters, context compaction, request intervals, and upstream routing can affect the result. For a useful comparison, keep the endpoint, model, and conversation fixed. Look separately at the first turn, consecutive turns, and turns after compaction. If the upstream reports usage, divide total `cached_tokens` across the turns by total `input_tokens` across those turns. Read and write prices, priority service, cache retention, and retries can all affect the final cost. Check the provider's bill for the actual charge.

Relay preserves the original `prompt_cache_key`, `session-id`, `thread-id` and `x-client-request-id`, including distinct values for subagents. WebSocket continuation reduces repeated uploads. Use the provider's usage counters to measure prompt cache hits. [Latency, streaming and cache measurements (Chinese)](transport-check.md)

Codex echoes `x-codex-turn-state` after tool calls in the same turn. If you switch endpoints, change the URL or rotate the API key, Relay replaces a recognized old value with the state for the current endpoint and key, or omits it on first contact. Refreshing unchanged settings preserves that state. Relay keeps routing state in memory for up to 128 recent turns and clears it on restart.

Relay honors the client's cache options. It does not add a retention period, insert cache breakpoints, or pre-warm the upstream cache. If the provider rejects a parameter, Codex receives the error. Codex itself may generate different tool instructions for built-in and custom providers, so the first turn after switching endpoints may need to rebuild the cache. See [OpenAI's prompt caching guide](https://developers.openai.com/api/docs/guides/prompt-caching/).

</details>

## Limitations and troubleshooting

**What still works after subscription quota runs out?**

Relay switches only the **local conversation inference and context compaction requests it can identify from Codex for Windows**, including [Codex IM](#codex-im) when enabled. Cloud sync, cross-device collaboration, Dot, and subscription-only plugins still use the original account's permissions, subject to the Codex version, workspace settings, and official service limits. Tools that need a model call, including GPT web search, also depend on support from the third-party API and model.

Voice, remote connections, Dot, and requests such as title generation with an explicit purpose marker continue to use the official service. Without a marker, some auxiliary requests may be indistinguishable from ordinary inference. Relay does not inspect the conversation to guess its purpose. The CLI and IDE do not use fallback keys even if they share the configuration. [Hosted Codex Cloud tasks](https://help.openai.com/en/articles/20001545-using-codex-cloud) cannot use the local Relay to continue running.

<details>
<summary>Why does my existing conversation still report insufficient quota after I connect Relay?</summary>

Check **Latest inference** at the bottom of the Relay panel. If the timestamp has not changed, the conversation may have resumed before Relay connected and may still be using a direct connection. Reopen it after it unloads in the background, or start a new local conversation once Relay is ready.

If you changed the default provider, you can branch a conversation from history under the target provider and continue with the earlier context. See [how Codex starts or resumes a thread](https://learn.chatgpt.com/docs/app-server#start-or-resume-a-thread).

**Why can quota run out even with a reserve?** The threshold determines where the *next* inference request goes. Requests already in flight, concurrent tasks, older conversations not using Relay, and delayed quota readings can all take usage past the reserve. With no usable fallback key, Relay keeps using OpenAI by default. To pause instead, choose that option under **Reserves and alerts**. If Codex has already disabled sending, no request reaches Relay and it cannot re-enable the composer.

</details>

<details>
<summary>What if the panel is stuck on “Waiting for quota confirmation”?</summary>

Choose **Refresh quota and keys** (刷新额度与密钥) from the tray menu. Check your ChatGPT sign-in and network connection. In Automatic mode, Relay checks the freshness of the five-hour and weekly readings separately. To continue the task, confirm which billing route you want and manually select **Fixed endpoint** or **Official only**.

</details>

<details>
<summary>Can every long conversation continue?</summary>

It depends on the endpoint's context window, tool support, and compaction endpoint. If Codex supplies just an ID for a response, conversation, prompt template, item or uploaded file, another provider usually cannot retrieve it. Switching manually does not transfer the underlying data.

- **Official only** sends the request to OpenAI. **Fixed endpoint** passes the references to your selected provider for resolution. Choose the provider that holds the original data.
- **Automatic** checks input and remote references when it needs to switch providers. If switching is impossible, Relay passes through any quota refusal already received from OpenAI. If the reserve or a confirmed limit applies before dispatch, Relay keeps the request local and prompts you to select the original provider.

The check only examines request structure. Files, images, audio, screenshots and image masks that reference a `file_id` prevent automatic switching. The same applies to file search, code interpreter and shell tools that depend on remote vector store, file, container or skill IDs. Inline images and audio can travel with the request if the destination model supports them. Account IDs in tool results, JSON examples in text, and cache breakpoints do not trigger this check.

</details>

<details>
<summary>Can I switch from API key sign-in to a subscription by choosing Official only?</summary>

Sign in with ChatGPT in Codex first. Relay does not switch accounts or rewrite your default provider. If it detects API key sign-in, a sign-out, or a change to a different provider, the gateway stops accepting new requests and keeps your endpoint configuration. The UI distinguishes a configured key source, a missing key, and a changed provider link. A configured key source describes only local state; the provider's response determines whether the key actually works.

</details>

<details>
<summary>Do next-message suggestions in the composer use a fallback key?</summary>

Requests marked `composer_predictions` go only to OpenAI, even in Fixed endpoint mode or when a reserve threshold has been reached. Generating suggestions does not consume official quota or credits. Pressing Tab only fills in a draft. Once you actually send it, the current routing mode and normal billing apply. See [OpenAI's guide to composer predictions](https://help.openai.com/en/articles/20001601-composer-predictions).

</details>

<details>
<summary>What if the fallback returns HTTP 429 or the connection drops?</summary>

Codex handles ordinary rate limits with its own retry policy. In Automatic mode, Relay tries the next authorized endpoint for exhausted balance or quota only if the provider explicitly reports exhaustion and the response shows no output or sign of billing. Fixed endpoints stay fixed unless you delegate compaction.

- **Ordinary errors.** Relay preserves the original status, error code, and retry hints where possible for rate limits, server failures, and context length limits. If the connection drops before response headers arrive, the gateway returns HTTP 502. If it drops mid-stream, the client receives an interrupted stream.
- **Automatic failover.** Relay tries the next endpoint in order only if it knows the request was not sent, or if the endpoint explicitly rejects the key, has insufficient balance, or does not support the original model or compaction endpoint. A compaction 404 that reports a permissions issue or a missing input file goes back to Codex without a second submission. Fixed endpoints stay on the selected provider with delegation off.
- **Endpoint errors.** Fallback authentication and subscription limits do not override your official subscription status. The gateway blocks redirects, errors that contain the endpoint's key, and unusually large error bodies.
- **Retries may be billed twice.** The upstream may already have processed a request when the connection dropped. If failures persist, check the provider's records before retrying.

</details>

<details>
<summary>What if the panel says “Waiting for configuration to recover”?</summary>

While saving `config.toml`, an editor may temporarily lock or empty the file. Relay pauses new desktop inference and rechecks automatically; replies already in flight can finish. If the message persists, check the file format and permissions. If the port is in use, a runtime file is missing, or the forwarding process fails to start three times in a row, Relay tries to remove its own endpoint to restore a direct connection.

</details>

<details>
<summary>Does the Codex application itself need to be modified?</summary>

The installer sets `openai_base_url` in the [Codex user configuration](https://developers.openai.com/codex/config-advanced/) and leaves the application files and sign-in data intact. If another model endpoint is already configured, Relay preserves it and does not connect automatically. If **Latest inference** stops updating after a Codex update, try restoring a direct connection first.

</details>

<details>
<summary>Will shutting down affect the next startup?</summary>

When Windows confirms shutdown, restart, or sign-out, Relay tries to remove its own local endpoint so Codex can connect directly even before the gateway starts. At the next Windows sign-in, Follow mode waits for Codex. In always-on mode, Relay checks sign-in and provider settings immediately and connects only if those checks pass. Disabling the Windows startup entry prevents automatic recovery. An abrupt power loss, a missing shutdown notification, or a locked configuration file can leave the local endpoint in place. Reopen Relay or remove the endpoint with the installer.

</details>

## Updates and uninstall

| Action | Result |
| --- | --- |
| Close the panel with × | Keeps the current connection and Follow settings. When Relay is connected, reopen the panel from the tray. |
| [Exit Relay](#exit-and-restore-direct-access) | Restores direct access and disables labeled models. With Follow enabled, Relay reconnects the next time Codex starts. Otherwise, reconnect manually. |
| Turn off **Follow Codex** | If Relay is connected, it becomes always-on: the gateway stays up after Codex fully exits and is restored at the next Windows sign-in. If Relay is waiting for the next Codex launch, turning off Follow cancels the wait. |
| Run the installer → **Remove local endpoint** (移除本机入口) | Restores direct access long-term and keeps endpoints, keys and shortcuts. Useful after an abnormal exit. Relay will not reconnect automatically at the next Windows sign-in. |
| **Check for updates** → **Download and install** | The [in-app updater](#check-for-updates) waits for connections to become idle before installing. Updating in direct mode preserves the direct connection. |
| Run a newer installer → **Update and connect** (更新并接入) | Wait for the current task to finish and save any endpoint edits first. Existing endpoints, their order, the port, mode, and reserve thresholds are retained. |
| Silently upgrade an installed version | Run `CodexRelay-Setup-x64.exe --upgrade`. Direct connections stay direct. If an earlier version was forwarding labeled models after you exited, upgrading stops forwarding, restores direct access and keeps your model settings. |
| Windows **Settings → Apps → Installed apps → Codex Relay → Uninstall** | Fully exit Codex first. Uninstall removes the local endpoint, application, and endpoints and keys saved by Relay. Codex user configuration, conversations, and environment variables are preserved. |

Force-ending the process in Task Manager can leave the local endpoint in place. Restart Relay, or run the installer and choose **Remove local endpoint**. Uninstall through Windows rather than deleting the application directory; deleting it also discards the settings needed to identify the original endpoint.

### Check for updates

Starting with v1.10.0, Relay checks GitHub for a stable release at most once every 24 hours by default while Relay is running. The tray notifies you once about a new release, and the panel shows the version in the lower-right corner. The startup helper alone does not check online. **Users of earlier versions must upgrade manually once.**

- **Check at any time.** Click **Check for updates** (检查更新) in the lower-right corner of the panel or the tray icon's context menu. You can check from the direct-connection panel even if the gateway is not connected. Clear **Check automatically every 24 hours** (每 24 小时自动检查一次) for manual checks only.
- **Confirm the installation.** Review the release notes and file size. The installer downloads only after you click **Download and install** (下载并安装). **Later** (稍后) downloads nothing. Relay verifies the size and GitHub's SHA-256 digest and stops installation if verification fails.
- **If a task is running.** You can cancel during download or while waiting for connections to become idle. Leave the update window open. After installation the panel reopens with your existing endpoints, keys, inference mode, and connection state.

<details>
<summary>Update dialog and network access</summary>

<p align="center"><img src="../assets/update.png" width="465" alt="Update dialog showing the version change, installer size, release notes, automatic check setting, and confirmation button"><br>
<sub>The version number and release notes shown are examples.</sub></p>

Update checks contact this project's [GitHub Releases](https://github.com/dawn2766/codex-relay/releases/latest) directly. The request identifies the Relay version but does not include Codex credentials, conversations, API keys, or provider settings. If the network is unavailable, an automatic check ends silently; you can try again manually later.

</details>

## Build and test from source

Open Windows PowerShell at the root of the repository. Building requires Windows x64, .NET Framework 4.8 / WPF, and Node.js 24.16.0. The full local TLS tests also require OpenSSL.

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\windows\Build-Transfer.ps1
npm.cmd run test:windows
npm.cmd run test:client
```

The installer is written to `dist\`. The build verifies the bundled Node.js runtime and license files. The UI screenshots are generated with sample data using `tools\Preview.ps1`.

The client tests run the Codex executable specified by `CODEX_APP_RUNTIME_CLI_PATH`, or `codex` on PATH if it is unset. The [direct-connection parity tests](../tests/native-parity.mjs) use a temporary `CODEX_HOME`, fictitious credentials and local mock services to compare request headers, body fields and client metadata on both routes. They verify that the conversation prefix and tool output, including an account ID, stay intact and Codex receives the same simulated cache read and write counts. They also check that Codex echoes routing state after a tool call and clears it on the next turn. Other cases cover rate limits, server errors, model or context errors and disconnects at three different stages. The [conversation tests](../tests/codex-session.mjs) check six turns of history, endpoint switching, the original cache key, title generation, composer predictions and retries after a quota refresh. The [provider-switching tests](../tests/config-lifecycle.mjs) check where new and existing conversations go before and after changing the default provider. These tests do not measure a real upstream provider's cache hit rate or bill.

- [Quota handling](../src/quota.mjs) combines account usage from the [Codex App Server](https://developers.openai.com/codex/app-server/) with live readings from official responses.
- [Automatic mode tests](../tests/codex-auto.mjs) check WebSocket failover, quota recovery, HTTP fallback, history across providers and submission counts after a disconnect. [Measurements on a ChatGPT subscription](transport-check.md) include cache usage and time to first token.
- [History compatibility tests](../tests/codex-compat.mjs) run an isolated Codex client across two local endpoints to check tool IDs, rejected encrypted reasoning, standalone compaction and the next turn's user input and compaction item.
- [Automatic continuation tests](../tests/codex-handoff.mjs) trigger two mid-turn compactions after tool calls in an isolated Codex client and verify both routing options, tool results, the model, the cache key and the next user message.
- The [model catalog](../src/catalog.mjs) appends explicit subscription and endpoint choices after the original models. The [picker tests](../tests/codex-models.mjs) cover shared caches across processes, isolated quota checks, duplicate IDs across providers, per-turn changes, the default model and list refreshes.
- [Request routing](../src/relay.mjs), [transport](../src/transport.mjs), and [endpoint availability](../src/availability.mjs) handle request isolation, streaming, and recovery from failures.
- The [local endpoint](../windows/Entry.cs), [startup helper](../windows/Follow.cs), [tray application](../windows/Host.cs), and [installer](../windows/Deployment.cs) manage connecting and disconnecting, checking configuration ownership, and restoring connections.
- The [in-app updater](../windows/Updates.cs) reads the stable release marked Latest in `dawn2766/codex-relay`. Use a `vMAJOR.MINOR.PATCH` tag, upload `CodexRelay-Setup-x64.exe`, and confirm that GitHub returns a SHA-256 digest before publishing. Include the separate `.sha256` file for manual verification.

---

<sub>Codex Relay is an independent community project and is not affiliated with OpenAI. Compatibility depends on the Codex version and each provider's support for the Responses API.</sub>
