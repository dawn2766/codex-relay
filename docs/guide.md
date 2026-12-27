# Codex Relay 使用指南

**简体中文** · [English](guide.en.md)

[返回首页](../README.md) · [下载与安装](#下载与安装) · [自动切换规则](#自动切换规则) · [日常使用](#日常使用) · [数据与隐私](#数据与隐私) · [常见问题](#使用边界与排查) · [更新与卸载](#更新与卸载) · [源码构建](#从源码构建与验证)

## 下载与安装

**[下载 Windows x64 安装包](https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe)** · [版本说明与校验文件](https://github.com/dawn2766/codex-relay/releases/latest)

请自备兼容 **Responses API** 的第三方服务地址和独立 API Key。安装包已包含运行时，无需另装 Node.js。当前版本未做代码签名，也不附带站点、密钥或免费额度。

> [!IMPORTANT]
> **第三方 API 单独计费。** Relay 使用站点自己的密钥，不把 ChatGPT 登录令牌发给第三方。为了延续上下文，站点可能收到完整对话、代码、附件、工具定义和执行结果。自动换站时，多家已授权的服务商可能收到相同内容。请只启用可信站点，处理敏感项目时选择「仅官方」。

1. **保留订阅登录。** 在 Windows 版 Codex 中[使用 ChatGPT 登录](https://developers.openai.com/codex/auth/)，在「设置 → 模型服务商」中选择 **OpenAI**。
2. **接入 Relay。** 运行安装包，核对域名，只勾选你信任的备用站点。保留默认的「自动选择」和「跟随 Codex」，点击「安装并接入」。
3. **配好第三方 API。** 如果安装时没有导入站点，打开托盘里的 Relay，点击「添加」，填写 API 根地址和独立密钥。也可以点击「从 Codex 导入」关联已有配置。
4. **确认接入成功。** 等托盘显示当前模式后，在 Codex 里新建一段本地对话，发一条消息。打开 Relay 查看「最近推理」，核对时间和站点。额度充足时，看到「官方」就对了。

**建议在额度耗尽前接入。** 如果 Codex 已禁用发送，Relay 收不到请求，也无法解锁输入框。使用 CC Switch 等工具时，请先关闭它们的 Codex 路由，避免多个工具同时修改模型入口。

<details>
<summary>如何配置站点与独立 API Key？</summary>

服务商需要支持 HTTPS、Responses API、目标模型以及任务使用的流式输出、工具调用和上下文压缩接口。

- **从 Codex 导入** 会发现用户级 `config.toml` 中可关联的服务商。勾选确认后才会加入。支持独立的 `env_key` 或已有的 `experimental_bearer_token`。地址或密钥来源变化时会暂停关联，请检查后重新导入。
- **手动添加** 需要填写 API 根地址，例如 `https://north.example.com/v1`。环境变量与手动密钥二选一。手动密钥由 Windows 使用当前用户的 DPAPI 加密保存。改为环境变量后，保存时会移除旧密钥，变量缺失时不会回退到旧值。

下面的示例用环境变量管理密钥。先在 Windows「编辑账户的环境变量」中创建用户变量 `NORTH_API_KEY`，值为站点提供的独立密钥。将示例中的域名换成实际地址后，可在 Codex 用户配置中添加以下条目。

```toml
[model_providers.north]
name = "North"
base_url = "https://north.example.com/v1"
wire_api = "responses"
env_key = "NORTH_API_KEY"
```

点击「从 Codex 导入」并确认关联。更换变量值后，打开托盘菜单选择「刷新额度与密钥」。使用环境变量时，Relay 设置仅保存变量名。

</details>

<details>
<summary>查看安装向导和设置界面</summary>

<p align="center"><img src="../assets/setup.png" width="550" alt="安装时逐一确认备用站点"></p>
<p align="center"><img src="../assets/direct.png" width="565" alt="Codex 直连状态显示当前默认服务商、网关状态和备用站点的密钥来源"></p>
<p align="center"><img src="../assets/reserve.png" width="460" alt="独立调整两档预留值"></p>
<p align="center"><img src="../assets/import.png" width="490" alt="从 Codex 选择要关联的服务商"></p>
<p align="center"><img src="../assets/editor.png" width="490" alt="添加兼容 Responses API 的站点"></p>

</details>

<details>
<summary>可选 · 如何用 SHA-256 检查安装包？</summary>

SHA-256 是文件的校验值，可用来检查下载的安装包是否与发布文件一致。无需安装 `.sha256` 文件。校验值本身不能证明发布者身份。

从同一版本下载[校验文件](https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe.sha256)，在下载目录打开 PowerShell，比较以下两行输出中的 64 位十六进制字符串。大小写不影响比较。若不一致，请停止安装并重新下载。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\CodexRelay-Setup-x64.exe | Select-Object -ExpandProperty Hash
Get-Content -LiteralPath .\CodexRelay-Setup-x64.exe.sha256
```

</details>

## 自动切换规则

「自动选择」默认在 **5 小时额度剩余 5%** 或 **每周额度剩余 2%** 时切到第三方 API。两项都高于预留值、订阅恢复可用后，下一次推理自动回到官方。

| 5 小时剩余 | 每周剩余 | 自动模式下的下一次推理 |
| ---: | ---: | --- |
| 32% | 10% | 使用 ChatGPT 订阅 |
| **5%** | 8% | 达到预留值，按顺序尝试备用 API |
| 100% | **2%** | 5 小时额度已重置，每周额度仍低，继续使用 API |
| 76% | 100% | 两档额度都恢复，回到订阅 |

想尽量用完订阅额度？打开「预留与提醒」，两档都可以设为 **0–99%**。设为 **0** 会关闭该档的提前切换。即使两档都是 0，官方明确返回额度耗尽时，Relay 仍会尝试备用 API。**普通限流或网络故障不会触发从订阅到付费 API 的切换。**

<details>
<summary>额度读数过期、正在生成回复或没有备用密钥时会怎样？</summary>

- **额度读数过期。** 开启预留且有可用备用密钥时，下一次推理会先等待额度刷新。如果仍无法确认，面板会显示「等待确认额度」。本次请求留在本机，由 Codex 决定是否重试。
- **回复已经开始。** Relay 从官方响应头和流式事件读取额度。只有在收到明确的额度拒绝，且还没有输出或计费迹象时，才会把这一次请求转给备用站点。已开始输出的回复不会中途换站或重发。
- **没有可用密钥。** 默认继续使用订阅。希望保住剩余额度时，可以在「预留与提醒」里选择暂停推理。
- **额度提醒。** 达到预留值时，Relay 会发送 Windows 通知。点击通知可打开面板。可在「预留与提醒」里单独关闭通知，不影响自动切换。

</details>

## 日常使用

### 选择推理模式

**要在同一段对话里切换，请用 Relay 面板或托盘菜单。** Codex 的默认服务商保持 OpenAI。三种模式共用同一个本机入口，无需重启，下一次请求就会生效。

| 你想怎么用 | 选择模式 | 下一次本地推理 |
| --- | --- | --- |
| 平时用订阅，额度不足时再用 API | **自动选择** | 达到预留值或确认耗尽时，按你排好的顺序尝试备用站点 |
| 项目内容不能发给第三方 | **仅官方** | 只使用 ChatGPT 订阅，额度用完也不调用第三方 API |
| 想直接用某个 API，或给其他任务留额度 | **固定站点** | 使用指定站点，直到手动切换。该站不可用时提示失败 |

切换时，面板右上角会显示已生效的模式，底部「最近推理」显示上次请求的时间、站点和结果。**切站时模型名不变**，请确认备用站点支持原模型。自动模式会跳过已停用或没有可用密钥的站点，优先尝试支持原模型的站点。

<details>
<summary>调整站点顺序、选择固定站点和管理通知</summary>

- **打开与移动面板**　点击托盘图标打开。按住窗口顶部空白处、图标或标题拖动。指针移到托盘图标时，Relay 会提前加载面板。15 秒内未打开就释放。已接入时点 × 会暂停面板刷新，60 秒内再次打开可复用窗口。
- **固定站点**　点击按钮展开，核对站名和域名后选择。再次点击按钮、按 `Esc` 或点面板其他位置可收起。展开、收起或重选同一站点都不改变推理方式。
- **备用顺序**　拖动站点左侧的六点手柄，或将键盘焦点移到手柄后按 `Alt + ↑ / ↓`。原位松开不会保存。
- **通知频率**　同一次运行中，单个额度窗口持续低于预留值只提醒一次。恢复后再次降到预留值会重新提醒，确认耗尽会单独提醒。Windows 的通知权限和「请勿打扰」可能影响弹窗。

</details>

<details>
<summary>「跟随 Codex」如何工作？</summary>

| 时机 | 本机运行状态 |
| --- | --- |
| 登录 Windows | 启动项检查上次的跟随设置。若在等待 Codex，只运行启动助手 `RelayWatch.exe`，不打开端口 |
| 照常启动 Codex | 助手发现桌面进程，通知 Relay 检查服务商和登录状态。转发进程就绪后写入本机入口，助手退出 |
| 完全退出 Codex | 约两秒后移除本机入口、释放端口并关闭托盘。已发出的回复可以完成。随后只保留启动助手，等待下次打开 Codex |

等待 Codex 启动时，助手每秒检查一次进程列表。支持轻量进程快照的 Windows 会自动使用它，旧版系统在同一次检查中回退到原有方式。找到 Codex 后，助手直接跟踪该进程，无需反复遍历列表。

启动助手只检查进程、跟随标记和配置文件的修改时间，不读取 API Key、对话或额度。请在 Windows 启动应用中保留 **Codex Relay**。Codex 缩到托盘时仍在运行，快速重开会复用原连接。

</details>

<details>
<summary>在 Codex 设置里直接切换默认服务商会怎样？</summary>

开启「跟随 Codex」后，可以在 **Codex 设置 → 模型服务商** 中来回切换，无需重启，也不用一直开着 Relay 面板。

| 操作 | Relay 的行为 |
| --- | --- |
| 选择第三方，或用第三方服务商启动 Codex | 由 Codex 直接连接。Relay 移除自己的入口，停止接收新请求。已发出的回复继续完成 |
| 切回 OpenAI | 确认使用 ChatGPT 登录、没有其他网关占用入口后，自动接入并沿用上次的推理模式。打开的面板会自动更新 |
| 仍为 API Key 登录、尚未登录或存在其他模型入口 | 保留直连。登录或配置恢复后再检查。Relay 不会代为切换账号 |

首次安装时保留了直连，或旧版本已丢失跟随状态时，可以在第三方直连面板点击一次「开启跟随」。已选择 OpenAI 时可点击「接入 Relay」。接入按钮旁会说明数据去向和计费方式，之后自动恢复无需重复确认。

切换默认服务商不会迁移已经加载的对话。首次安装时如果只看到「仅安装」，请先检查 ChatGPT 登录和默认服务商，以及是否已有其他工具占用模型入口。

</details>

## 数据与隐私

**第三方站点能看到什么？** Relay 会把 Codex 为本次推理提供的上下文发给被选中的站点。代码、附件和工具输出里也可能含有敏感信息，请先确认服务商的数据保留规则。优先服务、缓存保留时长和重试都可能影响费用，实际费用以站点账单为准。

**第三方能看到哪些客户端信息？** 和 Codex 直连一样，站点可以收到原始会话、线程、窗口和安装标识，以及 `client_metadata`、工具调用和客户端版本。跨站使用同一段对话时，站点可能借这些标识关联请求。Relay 使用该站点的 API Key，不发送 ChatGPT 登录令牌、账号头、Cookie 和内置服务商专用的消息数据。是否设置 `store` 以及它的取值由 Codex 决定。

**Relay 在本机保存什么？** 本机服务需要处理官方请求和认证头。运行状态文件只记录当前模式、额度、站点可用性和最近一次推理的状态，不记录请求正文、回复、认证头或 API Key。手动添加的密钥由 Windows 使用当前用户的 DPAPI 加密保存。使用环境变量时，Relay 设置只保存变量名。

<details>
<summary>Relay 如何让另一家服务商接上原来的对话？</summary>

| 场景 | Relay 的处理方式 |
| --- | --- |
| Codex 直连 | 只在打开面板时管理备用站点。没有后台网关，不改默认服务商、登录或对话 |
| 已接入，选择「仅官方」 | 保留 Codex 发来的请求正文、压缩方式和客户端标识，边上传边转发，收到回复就交给客户端 |
| 已接入，选择「自动选择」 | 检查订阅额度。只有可能切站的桌面推理需要读取完整输入。普通限流和网络异常不会触发从订阅到付费 API 的切换 |
| 使用备用 API | 使用站点密钥，默认保留 Codex 的 API 请求字段和响应头。按直连方式发送解压后的 JSON。流式响应到达就转发，重试交给 Codex |

**直连和 Relay 都可以流式输出。** 在本版测试的 Codex 中，自定义服务商未配置 [`supports_websockets`](https://developers.openai.com/codex/config-reference/) 时直接用 HTTP POST 发送请求，服务端通过 SSE 分段返回。Relay 在本机回环地址接收 HTTP，向第三方发起 HTTPS 请求，按实际字节数设置长度，收到流式响应后立即转发。

**为什么会看到 426？** 内置入口可能先尝试 WebSocket。Relay 对可切站的桌面推理返回 426，让 Codex 回退到 HTTP 并发送完整上下文。即使当前选了固定站点或「仅官方」，下一次推理也可以换站。直接复用 [WebSocket 连接](https://developers.openai.com/api/docs/guides/websocket-mode/) 时，后续请求可能只带新增内容和上一条回复的 ID，新站点无法读取这段历史。HTTP 可能需要上传更多数据，服务器仍可复用已缓存的前缀。语音等不切站的官方连接仍可使用 WebSocket。

**固定站点与直连还有什么区别？** 固定站点只向指定站点提交推理，发送前核对当前登录和站点设置。额度刷新供面板和自动切换使用，固定站点不按订阅余量改道。Relay 不导入服务商的自定义请求头、查询参数、重试策略或 WebSocket 设置。需要这些配置时可选择 Codex 直连。Codex 为内置入口生成的工具说明和部分请求元数据也可能与直连不同，Relay 保留实际的工具定义。

</details>

<details>
<summary>缓存如何处理？为什么换站后费用会变？</summary>

原站的缓存通常无法跨站复用。即使一直使用同一站，工具定义、模型参数、上下文压缩、请求间隔和上游路由也可能改变结果。比较时请固定站点、模型和对话，分别看首轮、连续多轮和压缩后的记录。若上游提供用量数据，用多轮 `cached_tokens` 的总和除以 `input_tokens` 的总和。缓存读取占比和实际费用是两个指标，费用还取决于读写单价。

Relay 原样转发 Codex 提供的 `prompt_cache_key`、`session-id`、`thread-id` 和 `x-client-request-id`，包括子代理各自不同的值。站点返回的 `x-codex-turn-state` 会传回 Codex，供它在同一轮的工具调用后带回。中途切站时，如果识别到旧站的状态，Relay 会改用目标站本轮返回的状态，首次联系目标站时省略旧值。Relay 仅在内存中暂存最近 128 轮的站点状态，重启后清空。

Relay 沿用客户端指定的缓存选项，不补写保留时长、插入缓存断点或预热上游。若服务商不接受某个参数，错误会交给 Codex 处理。Codex 本身也可能为内置服务商和自定义服务商生成不同的工具说明，因此切换入口后的第一轮可能需要重新建立缓存。参见 [OpenAI 提示缓存说明](https://developers.openai.com/api/docs/guides/prompt-caching/)。

</details>

## 使用边界与排查

**订阅额度耗尽后，哪些功能还能用？**

Relay 只切换可识别的 **Windows 版 Codex 本地对话推理和上下文压缩请求**。云端同步、跨设备协同、Dot 和订阅专属插件仍使用原账号的权限，受 Codex 版本、工作区设置和官方服务限制。需要模型调用的工具（包括 GPT 联网搜索）还取决于第三方 API 和模型的支持。

语音、远程连接、Dot 和带有明确用途标记的标题生成等请求继续走官方。缺少标记时，部分辅助请求可能与普通推理无法区分，Relay 不根据对话内容猜测用途。共用配置的 CLI 和 IDE 不会使用备用密钥。[Codex Cloud 托管任务](https://help.openai.com/en/articles/20001545-using-codex-cloud)无法借用本机 Relay 续跑。

<details>
<summary>已经接入了，为什么原对话还提示额度不足？</summary>

先看 Relay 面板底部的「最近推理」。如果时间没变，这段对话可能在 Relay 接入前就已恢复，仍在直连。等它在后台卸载后再打开，或确认 Relay 就绪后新建本地对话。

如果你改过默认服务商，可以在目标服务商下从历史对话创建分支，带着之前的上下文继续。详见 [Codex 对话恢复规则](https://learn.chatgpt.com/docs/app-server#start-or-resume-a-thread)。

**为什么设置了预留，额度仍可能耗尽？** 预留值决定下一次推理的去向。已经发出的请求、并发任务、未经过 Relay 的旧对话和读数延迟都可能让余额越过预留线。没有可用密钥时默认继续使用官方，也可在「预留与提醒」中选择暂停推理。如果 Codex 已禁用发送，Relay 收不到请求，无法解锁输入框。

</details>

<details>
<summary>一直显示「等待确认额度」怎么办？</summary>

在托盘菜单选择「刷新额度与密钥」，检查 ChatGPT 登录和网络。自动选择期间，5 小时与每周额度分别判断是否过期。如果想继续任务，确认计费方式后可手动选择「固定站点」或「仅官方」。

</details>

<details>
<summary>长对话一定能继续吗？</summary>

取决于备用站点的上下文长度、工具和压缩接口。如果请求只包含原服务商才能解析的远程引用，Relay 会停止转发并提示使用官方模式，避免丢失上下文。

</details>

<details>
<summary>正在用 API Key 登录，能点「仅官方」切到订阅吗？</summary>

需要先在 Codex 里登录 ChatGPT。Relay 不替你切换账号或改写默认服务商。检测到 API Key 登录、退出登录或用户改选了其他服务商后，网关停止接收新请求，保留站点配置。界面分别显示密钥来源、缺少密钥和关联变化。密钥来源仅表示本地配置状态，实际可用性以服务商响应为准。

</details>

<details>
<summary>输入框里的下一条消息推荐会用备用密钥吗？</summary>

带有 `composer_predictions` 标记的请求只发往 OpenAI，固定站点或达到预留线时也一样。生成推荐不占官方额度、不消耗积分。按 Tab 只会填入草稿，实际发送后才按当前模式处理并正常计费。详见 [OpenAI 输入框推荐说明](https://help.openai.com/en/articles/20001601-composer-predictions)。

</details>

<details>
<summary>备用站点返回 429 或连接中断了怎么办？</summary>

普通限流由 Codex 按自身策略重试。自动模式下，如果站点明确表示余额或额度已耗尽，且响应中没有输出或计费迹象，Relay 才会尝试下一个已授权站点。固定站点不会自动换站。

先留在原对话，等待 [Codex 自行重试](https://developers.openai.com/codex/config-reference)。Relay 不在同一站额外重发，也不设置重试次数。

- **普通错误**　限流、服务器故障、上下文超限等尽量保留原有状态、错误码和重试提示。响应头前断线时，网关返回 HTTP 502。传输中途断线时，客户端会收到流中断。
- **自动换站**　仅在确定请求尚未发出，或站点明确拒绝密钥、余额不足、不支持原模型或压缩接口等情况下，才按顺序尝试下一站。固定模式始终保留原站。
- **站点错误**　备用站的登录和订阅额度信息不会覆盖官方订阅状态。网关会拦截重定向、含该站密钥的错误和异常大的错误报文。
- **重试可能重复计费。** 连接中断时，上游可能已经处理了原请求。若持续失败，请先核对站点记录。

</details>

<details>
<summary>面板显示「等待配置恢复」怎么办？</summary>

保存 `config.toml` 时，编辑器可能短暂锁定或清空文件。Relay 会暂停新的桌面推理并自动复查，已发出的回复继续完成。若提示持续出现，请检查文件格式和访问权限。端口被占用、缺少运行文件或连续三次无法启动转发进程时，Relay 会尝试移除自己的入口，恢复直连。

</details>

<details>
<summary>需要修改 Codex 程序吗？</summary>

安装器在 [Codex 用户配置](https://developers.openai.com/codex/config-advanced/)中设置 `openai_base_url`，保留程序文件和登录数据。若已有其他模型入口，Relay 会保留现有配置，不会自动接入。Codex 更新后若「最近推理」不再变化，可先恢复直连。

</details>

<details>
<summary>直接关机会影响下次启动吗？</summary>

Windows 确认关机、重启或注销时，Relay 会尝试移除自己的本机入口，让 Codex 在网关启动前也能直连。下次登录 Windows，开启跟随时会等待 Codex，常驻模式会直接检查登录和服务商，通过后再接入。禁用 Windows 启动项会阻止自动恢复。强制断电、系统未送达结束通知或配置被锁定时，本机入口可能残留，可重新打开 Relay 或用安装包移除入口。

</details>

## 更新与卸载

| 操作 | 结果 |
| --- | --- |
| 关闭面板 × | 保留当前连接方式和跟随设置。已接入时可从托盘再次打开 |
| 跟随开启 → 退出 Relay | 本次恢复直连，完成已发出的请求后退出。暂停期间切换服务商不会自动重开。下次启动 Codex 时恢复跟随。在第三方直连时主动重新打开 Relay 也可恢复已暂停的跟随 |
| 关闭「跟随 Codex」 | 已接入时改为常驻，完全退出 Codex 仍保留网关，下次登录 Windows 时恢复。若正在等待下次启动，关闭开关会直接取消等待 |
| 长期停用 | 先关闭跟随再点「退出 Relay」，或用安装包移除本机入口。站点和密钥会保留 |
| 运行安装包 → 移除本机入口 | 恢复直连，保留站点设置和快捷方式。适合异常退出后恢复。下次登录 Windows 不会自动重新接入 |
| 检查更新 → 下载并安装 | [应用内更新](#检查更新)会等连接空闲后安装，直连状态下更新会继续保持直连 |
| 运行新版安装包 → 更新并接入 | 请等当前任务结束并保存站点编辑。保留站点、顺序、端口、模式与预留值 |
| 静默更新已安装的版本 | 运行 `CodexRelay-Setup-x64.exe --upgrade`。若已移除本机入口，只更新程序和卸载信息，保留当前直连配置，不启动网关 |
| Windows 设置 → 应用 → 已安装的应用 → Codex Relay → 卸载 | 请先完全退出 Codex。移除本机入口、程序和 Relay 保存的站点及密钥，保留用户配置、对话与环境变量 |

在任务管理器强制结束进程可能留下本机入口。可重新启动 Relay，或运行安装包选择「移除本机入口」。请通过 Windows 卸载，直接删除程序目录会一并丢失识别原入口所需的设置。

### 检查更新

从 v1.10.0 起，Relay 运行时默认每 24 小时最多自动检查一次 GitHub 正式版。发现新版后，托盘会提醒一次，面板右下角也会显示版本号。只运行启动助手时不会联网检查。**使用更早版本的用户需要先手动升级一次。**

- **随时检查**　点击面板右下角或托盘右键菜单中的「检查更新」。即使尚未接入网关，也能从直连面板检查。取消勾选「每 24 小时自动检查一次」即可只保留手动检查。
- **确认安装**　查看更新说明和文件大小后，点击「下载并安装」才会下载安装包。选择「稍后」不会下载。Relay 会核对文件大小和 GitHub 提供的 SHA-256，校验失败会停止安装。
- **有任务在运行**　下载和等待连接空闲期间都可以取消。请保留更新窗口，安装完成后会重新打开面板，沿用已有站点、密钥、推理模式和接入状态。

<details>
<summary>查看更新窗口与联网说明</summary>

<p align="center"><img src="../assets/update.png" width="465" alt="软件更新窗口展示版本变化、安装包大小、说明、自动检查开关和确认按钮"><br>
<sub>图中版本号与更新内容为示例。</sub></p>

检查时直接访问本项目的 [GitHub Releases](https://github.com/dawn2766/codex-relay/releases/latest)，请求会标明 Relay 版本，不包含 Codex 登录凭据、对话、API 密钥或站点配置。网络不可用时自动检查会静默结束，可以稍后手动重试。

</details>

## 从源码构建与验证

在仓库根目录打开 Windows PowerShell。构建需要 Windows x64、.NET Framework 4.8 / WPF 和 Node.js 24.16.0。完整的本地 TLS 测试还需 OpenSSL。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\windows\Build-Transfer.ps1
npm.cmd run test:windows
npm.cmd run test:client
```

安装包输出到 `dist\`。构建时校验随附的 Node.js 运行时和许可文件。界面截图由 `tools\Preview.ps1` 使用示例数据生成。

客户端测试会调用 `CODEX_APP_RUNTIME_CLI_PATH` 指向的 Codex，未设置时使用 PATH 中的 `codex`。[直连对照](../tests/native-parity.mjs)使用临时的 `CODEX_HOME`、虚构凭据和本机模拟服务，比较直连和转发的请求头、正文和客户端元数据字段。测试还会检查工具调用后能否带回本轮路由状态、新一轮能否清空状态，以及限流、模型错误和三种断线时机下的表现。[连续对话测试](../tests/codex-session.mjs)检查六轮历史、切站、原始缓存键、标题生成、输入框推荐和额度刷新后的重试。[服务商切换测试](../tests/config-lifecycle.mjs)检查更换默认服务商前后新旧对话的去向。测试不测量真实上游的缓存率或账单。

- [额度判断](../src/quota.mjs) 合并 [Codex App Server](https://developers.openai.com/codex/app-server/) 的账号用量和官方响应中的实时读数。
- [请求路由](../src/relay.mjs)、[传输](../src/transport.mjs) 与 [站点状态](../src/availability.mjs) 负责请求隔离、流式输出和故障恢复。
- [本机入口](../windows/Entry.cs)、[启动助手](../windows/Follow.cs)、[托盘](../windows/Host.cs) 与 [安装器](../windows/Deployment.cs) 负责关联启停、配置归属检查和恢复。
- [应用内更新](../windows/Updates.cs) 读取 `dawn2766/codex-relay` 标为 Latest 的正式发布。使用 `v主版本.次版本.修订号` 标签，上传 `CodexRelay-Setup-x64.exe` 并确认 GitHub 返回 SHA-256 后再发布。另附的 `.sha256` 文件供手动校验。

---

<sub>Codex Relay 是独立社区项目，与 OpenAI 无隶属关系。兼容性取决于 Codex 版本和各站点对 Responses API 的支持。</sub>
