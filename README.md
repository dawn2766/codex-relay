<div align="center">
  <img src="assets/relay.png" width="88" alt="Codex Relay">
  <h1>Codex Relay</h1>
  <p><strong>在同一段 Codex 对话里，先用 ChatGPT 订阅，额度紧张时自动切到自己的 API。</strong></p>
  <p>Windows x64 桌面工具 · 保留 ChatGPT 登录 · 额度恢复后自动切回</p>
</div>

跨文件修复刚跑完第一轮测试，5 小时额度只剩 5%。接入 Codex Relay 后，**下一次本地推理**就能带着已有上下文，使用你授权的备用 API 继续。已开始的回复仍由原站点完成，模型名保持不变。

<p align="center">
  <img src="assets/dashboard.png" width="565" alt="面板显示 5 小时和每周剩余额度、三种推理方式、备用站点顺序与最近的推理去向"><br>
  <sub>示例使用虚构站点。安装包不含服务商或密钥。</sub>
</p>

## 一次任务中，谁在处理请求？

| 5 小时剩余 | 每周剩余 | 自动模式下的下一次推理 |
| ---: | ---: | --- |
| 32% | 10% | 使用 ChatGPT 订阅 |
| **5%** | 8% | 达到预留值，按顺序尝试备用 API |
| 100% | **2%** | 5 小时额度已重置，每周额度仍低，继续使用 API |
| 76% | 100% | 两档额度都恢复，回到订阅 |

- **预留多少由你决定。** 默认预留 5 小时额度的 5% 和每周额度的 2%。每档可设为 0–99%，0 关闭该档的提前切换。官方明确返回额度耗尽时，自动模式也会尝试备用 API。普通限流或网络错误本身不会触发付费切换。
- **闲置后先确认额度。** 自动模式下，启用预留且有可用备用密钥时，如果额度读数已过期，下一次推理会先等待读数刷新。若仍无法确认，面板显示「等待确认额度」，本次推理留在本机，由 Codex 决定是否重试。
- **模型名保持不变。** 拖动站点排优先级。没有可用密钥、已停用或明确不支持原模型的站点会被跳过。也可从托盘选择「仅官方」或「固定站点」。
- **点选即有反馈。** 切换模式时按钮立即高亮，右上角显示转发进程确认的模式。面板底部显示最近一次推理的时间、站点和结果。
- **三种模式共用一个入口。** 用「仅官方」开始的对话，也可以在中途切到「自动选择」或「固定站点」。点击右上角「退出 Relay」恢复直连。
- **额度提醒。** 剩余额度降到预留值或确认耗尽时，Relay 会发出 Windows 通知。点击通知打开面板。可以在「预留与提醒」里单独关闭，不影响自动切换。

### Relay 会改动什么？

| 场景 | Relay 的处理方式 |
| --- | --- |
| Codex 直连 | 只在打开面板时管理备用站点。没有后台网关，不改默认服务商、登录或对话 |
| 已接入，选择「仅官方」 | 保留 Codex 发来的请求正文、压缩方式和客户端标识，边上传边转发，收到回复就交给客户端 |
| 已接入，选择「自动选择」 | 检查订阅额度。只有可能切站的桌面推理需要读取完整输入。普通限流和网络异常不会触发从订阅到付费 API 的切换 |
| 使用备用 API | 使用站点独立密钥，隔离官方身份。保留指令、工具顺序、推理强度和客户端指定的服务等级。流式响应到达就转发，重试交给 Codex |

可切站的桌面推理使用 **HTTP 流式传输**。Codex 复用 WebSocket 时，后续请求可能只带新增内容和上一条回复的 ID。换站后，新站点读不到原站的历史。Relay 在建立这类连接时让 Codex 自行回退到 HTTP，由 Codex 提供上下文。代价是长对话每轮上传的数据可能更多。退出 Relay 并重新加载使用旧入口的对话后，传输方式完全由 Codex 选择。

自动模式只短暂检查官方流的开场事件，遇到明确的额度拒绝且没有输出时，可以当次切换。若拒绝在输出后才到达，Relay 不会重发这轮请求。

> [!IMPORTANT]
> 备用 API 用独立密钥计费。被选中的站点可能收到完整对话、代码、附件、工具定义和执行结果。换站时多家已授权服务商可能收到同一份内容。优先服务、缓存保留时长和重试都可能影响费用。请只启用可信站点，处理敏感项目时选择「仅官方」。

## 下载与安装

**[下载 Codex Relay · Windows x64 安装包](https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe)**

安装包已包含运行时，无需另装 Node.js。目前未做代码签名，可在[发布页](https://github.com/dawn2766/codex-relay/releases/latest)查看更新说明和校验文件。

1. **确认登录。** 要使用订阅切换，在 Windows 版 Codex 中[使用 ChatGPT 登录](https://developers.openai.com/codex/auth/)，默认模型服务商选 **OpenAI**。已在使用其他服务商或 API Key 登录时，可以「仅安装」并保留直连。
2. **接入本机网关。** 运行安装包，核对域名，只勾选允许接收推理请求的站点，也可稍后添加。选择初始模式后点击「安装并接入」。取消勾选「自动选择」会从「仅官方」开始。
3. **先接入，再打开 Codex。** 如果 Codex 已在运行，先让当前任务完成并完全退出一次。之后从 Windows 开始菜单选择 **Codex + Relay**。也可将它固定到任务栏。原有的 Codex 图标和快捷方式会保留。
4. **核对第一条请求。** 在本地对话发送一条消息，在面板底部「最近推理」核对时间和站点。按住站点左侧的六点手柄拖动排序，或将键盘焦点移到手柄后按 `Alt + ↑ / ↓`。

**请在 Relay 面板中切换模式。** 已接入的对话无需重启，下一次请求就会使用新模式，已开始的回复仍由原站点完成。在网关就绪前已加载的对话可能缓存旧入口，需要等 Codex 重新加载。对话历史由 Codex 保管。

| 模式 | 哪些请求会使用备用密钥？ |
| --- | --- |
| 自动选择 | 达到预留值或确认官方额度耗尽时，按优先级尝试备用站点 |
| 仅官方 | 关闭备用 API，继续使用 ChatGPT 登录 |
| 固定站点 | 符合条件的推理始终使用选中的站点，直到主动切换。站点不可用时会提示失败 |

### 怎样确保旧对话也用上 Relay？

Codex 恢复对话时就可能读入推理地址，早于发送第一条消息。需要保证启动顺序时，请在 **完全退出 Codex** 后使用开始菜单中的 **Codex + Relay**。它会等本机入口写入、转发进程确认当前模式和 ChatGPT 登录后，再请求 Windows 打开 Codex。确认失败就停止启动并提示原因。不会用测试消息消耗推理额度。

| 从哪里打开 | 会发生什么 |
| --- | --- |
| **Codex + Relay** | 适合刚登录 Windows、手动退出过 Relay 或恢复长对话。若 Codex 仍在运行，只唤起现有应用，已加载的对话保持原连接 |
| **原来的 Codex 图标** | 日常重开可复用已待机的入口。若启动项还没执行、跟随暂停过或刚从其他服务商切回，Codex 可能先加载对话，直接使用官方 |
| **Codex Relay** | 打开控制面板，管理站点、接入和模式。长期停用后须先在这里重新接入 |

启动顺序只影响使用 OpenAI 服务商的本地对话。原生第三方对话仍由原服务商处理。网关就绪也不代表上游一定有可用额度。

### 在 Codex 中切换默认服务商

开启「跟随 Codex」后，可以在 **Codex 设置 → 模型服务商** 中来回切换，无需重启，也不用一直开着 Relay 面板。

| 操作 | Relay 的行为 |
| --- | --- |
| 选择第三方，或用第三方服务商启动 Codex | 由 Codex 直接连接。Relay 移除自己的入口，停止接收新请求。已发出的回复继续完成 |
| 切回 OpenAI | 确认使用 ChatGPT 登录、没有其他网关占用入口后，自动接入并沿用上次的推理模式。打开的面板会自动更新 |
| 仍为 API Key 登录、尚未登录或存在其他模型入口 | 保留直连。登录或配置恢复后再检查。Relay 不会代为切换账号 |

首次选择「仅安装」或旧版本已丢失跟随状态时，可以在第三方直连面板点击一次「开启跟随」。已选择 OpenAI 时可点击「接入 Relay」。接入按钮旁会说明数据去向和计费方式，之后自动恢复无需重复确认。

切换默认服务商不会迁移已经加载的对话。若需要在同一段对话中随时切站，请等网关接入后再新建对话，并用 **Relay 面板** 切换。

### 日常使用

- **打开与移动面板**　点击托盘图标打开。按住窗口顶部空白处、图标或标题拖动。指针移到托盘图标时，Relay 会提前加载面板。15 秒内未打开就释放。已接入时点 × 会暂停面板刷新，60 秒内再次打开可复用窗口。
- **固定站点**　点击按钮展开，核对站名和域名后选择。再次点击按钮、按 `Esc` 或点面板其他位置可收起。展开、收起或重选同一站点都不改变推理方式。
- **跟随 Codex**　接入后默认开启。完全退出 Codex 且没有活动连接约 2 秒后，托盘图标消失，转发进程退出，额度轮询停止。一个本机控制器保留原配置和仅监听 `127.0.0.1` 的端口。下次启动或第一个连接到达时唤醒转发进程。共用配置的 CLI 和 IDE 也能唤醒它，仍走官方。需要释放端口时，请选择「退出 Relay」。
- **等待自动接入**　暂停跟随或改用其他服务商后，轻量助手 `RelayWatch.exe` 等待桌面应用启动或配置文件变化。它只检查进程和文件时间，不监听端口，不读取密钥、对话或订阅额度。使用第三方时不会反复查询登录。网关接入后助手退出。请保留 Windows 启动应用中的 Codex Relay，以便重新登录后提前准备入口。
- **通知频率**　同一次运行中，单个额度窗口持续低于预留值只提醒一次。恢复后再次降到预留值会重新提醒，确认耗尽会单独提醒。Windows 的通知权限和「请勿打扰」可能影响弹窗。

<details>
<summary>查看安装向导和设置界面</summary>

<p align="center"><img src="assets/setup.png" width="550" alt="安装时逐一确认备用站点"></p>
<p align="center"><img src="assets/direct.png" width="565" alt="Codex 直连状态显示当前默认服务商、网关状态和备用站点的密钥来源"></p>
<p align="center"><img src="assets/reserve.png" width="460" alt="独立调整两档预留值"></p>
<p align="center"><img src="assets/import.png" width="490" alt="从 Codex 选择要关联的服务商"></p>
<p align="center"><img src="assets/editor.png" width="490" alt="添加兼容 Responses API 的站点"></p>

</details>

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
<summary>可选 · 如何用 SHA-256 检查安装包？</summary>

SHA-256 是文件的校验值，可用来检查下载的安装包是否与发布文件一致。无需安装 `.sha256` 文件。校验值本身不能证明发布者身份。

从同一版本下载[校验文件](https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe.sha256)，在下载目录打开 PowerShell，比较以下两行输出中的 64 位十六进制字符串。大小写不影响比较。若不一致，请停止安装并重新下载。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\CodexRelay-Setup-x64.exe | Select-Object -ExpandProperty Hash
Get-Content -LiteralPath .\CodexRelay-Setup-x64.exe.sha256
```

</details>

## Codex Relay 和 CC Switch 怎么选？

如果主要在 **Windows 版 Codex** 里工作，希望订阅和按量计费的 API 随额度自动交替，选 Codex Relay。需要同时管理 **Claude Code、Codex、Gemini CLI** 等多个工具和供应商时，[CC Switch](https://github.com/farion1231/cc-switch) 覆盖得更广。

两者都能保留官方登录。下表对照 **Codex Relay v1.9.0** 的自动模式和 **CC Switch v4.0.62** 的 Codex 官方账号路由。

| 关心的问题 | Codex Relay | CC Switch |
| --- | --- | --- |
| 用到预留值会怎样？ | 将后续符合条件的推理交给已授权 API，额度恢复后自动切回 | 官方账号路由触发[额度保护](https://github.com/farion1231/cc-switch/blob/v4.0.62/src-tauri/src/proxy/codex_quota_protection.rs#L150-L185)时暂停请求。[默认阈值](https://github.com/farion1231/cc-switch/blob/v4.0.62/src-tauri/src/settings.rs#L454-L466)同样是已用 95% 和 98% |
| 官方和第三方能自动轮换吗？ | 官方优先，备用 API 按拖动顺序尝试 | 支持[供应商故障转移](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/user-manual/zh/4-proxy/4.3-failover.md#L14-L22)，[官方账号单独路由](https://github.com/farion1231/cc-switch/blob/v4.0.62/src-tauri/src/proxy/provider_router.rs#L106-L122)，不参加该队列 |
| 切换要重启吗？ | 接入后入口不变，下一次请求生效 | [只切换上游](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/user-manual/zh/4-proxy/4.2-routing.md#L148-L160)时无需重启。修改客户端配置后可能需要重启 |
| 如何保留登录？ | 沿用 ChatGPT 登录，第三方请求单独构造认证头 | 支持[保留官方登录](https://github.com/farion1231/cc-switch/blob/v4.0.62/docs/guides/codex-official-auth-preservation-guide-zh.md)，可选择直连或路由模式 |

建议一次只让一个工具管理 Codex 的模型入口，避免互相覆盖配置。

## 使用边界与排查

**为什么设置了预留，额度仍可能耗尽？** 预留值决定下一次推理的去向。已经发出的请求、并发任务、未经过 Relay 的旧对话和读数延迟都可能让余额越过预留线。没有可用密钥时默认继续使用官方，也可在「预留与提醒」中选择暂停推理。如果 Codex 已禁用发送，Relay 收不到请求，无法解锁输入框。

**一直显示「等待确认额度」怎么办？** 在托盘菜单选择「刷新额度与密钥」，检查 ChatGPT 登录和网络。自动选择期间，5 小时与每周额度分别判断是否过期。如果想继续任务，确认计费方式后可手动选择「固定站点」或「仅官方」。

**哪些功能会使用备用 API？** 仅切换可识别的本地 Codex 桌面推理和上下文压缩请求。语音、Dots 和远程连接继续走官方。带有明确用途标记的标题生成等辅助请求也保留官方路径。若客户端没有提供标记，这类请求可能和普通推理无法区分。Relay 不根据对话内容猜测用途。共用配置的 CLI 和 IDE 不使用备用密钥。[Codex Cloud 托管任务](https://help.openai.com/en/articles/20001545-using-codex-cloud)无法借用本机 Relay 续跑。

**长对话一定能继续吗？** 取决于备用站点的上下文长度、工具和压缩接口。如果请求只包含原服务商才能解析的远程引用，Relay 会停止转发并提示使用官方模式，避免丢失上下文。

**缓存率为什么会波动？** 原站的缓存通常无法跨站复用。即使一直使用同一站，工具定义、模型参数、上下文压缩、请求间隔和上游路由也可能改变结果。比较时请固定站点、模型和对话，分别看首轮、连续多轮和压缩后的记录。若上游提供用量数据，用多轮 `cached_tokens` 的总和除以 `input_tokens` 的总和。缓存读取占比和实际费用是两个指标，费用还取决于读写单价。

Relay 保留官方请求的缓存信息。向备用站转发普通推理时，只有 Codex 原本就发送了 `prompt_cache_key`，Relay 才会把它替换成按账号、站点和模型隔离的稳定匿名值。与其匹配的 `session-id` 和 `thread-id` 请求头使用同一个匿名值。切回同一站或重启 Relay 后，同一分组仍得到相同的键。

Relay 沿用客户端指定的缓存选项，不补写保留时长、插入缓存断点或预热上游。若服务商不接受某个参数，错误会交给 Codex 处理。Codex 本身也可能为内置服务商和自定义服务商生成不同的工具说明，因此切换入口后的第一轮可能需要重新建立缓存。参见 [OpenAI 提示缓存说明](https://developers.openai.com/api/docs/guides/prompt-caching/)。

**已经选择第三方服务商，旧对话为什么还提示订阅额度不足？** Codex 会记录对话所用的服务商。修改默认服务商后，新对话和旧对话可能使用不同入口。根据客户端版本，旧对话可能沿用原服务商，或提示服务商不匹配。可选回原服务商继续，或在新服务商下从历史对话创建分支。详见 [Codex 对话恢复规则](https://learn.chatgpt.com/docs/app-server#start-or-resume-a-thread)。

**正在用 API Key 登录，能点「仅官方」切到订阅吗？** 需要先在 Codex 里登录 ChatGPT。Relay 不替你切换账号或改写默认服务商。检测到 API Key 登录、退出登录或用户改选了其他服务商后，网关停止接收新请求，保留站点配置。界面分别显示密钥来源、缺少密钥和关联变化。密钥来源仅表示本地配置状态，实际可用性以服务商响应为准。

**站点会看到什么客户端名称？** 两条路径都沿用 Codex 的 `User-Agent`，其中可能包含客户端版本、系统和架构。Relay 不添加自己的产品名。第三方请求如缺少该字段、字段异常或含已知敏感标识，会省略该字段。Relay 使用站点独立密钥构建认证头，移除官方登录令牌、Cookie、账号和原始会话标识。普通第三方推理会设置 `store=false`，服务商的数据保留规则仍须自行核实。

**中转连接中断怎么办？** 先留在原对话，等待 [Codex 自行重试](https://developers.openai.com/codex/config-reference)。Relay 不在同一站额外重发，也不设置重试次数。

- **普通错误**　限流、服务器故障、上下文超限等尽量保留原有状态、错误码和重试提示。响应头前断线时，网关返回 HTTP 502。传输中途断线时，客户端会收到流中断。
- **自动换站**　仅在确定请求尚未发出，或站点明确拒绝密钥、余额不足、不支持原模型或压缩接口等情况下，才按顺序尝试下一站。固定模式始终保留原站。
- **身份隔离**　备用站的登录或额度错误不会被当作官方账号过期。网关会拦截重定向、含该站密钥的错误和异常大的错误报文。
- **重试可能重复计费。** 连接中断时，上游可能已经处理了原请求。若持续失败，请先核对站点记录。

**直接关机会影响下次启动吗？** Windows 确认关机、重启或注销时，Relay 会尝试移除自己的本机入口。下次登录后，启动项会检查登录和服务商，为之前已接入的用户提前准备入口。Windows 可能延迟运行启动项，禁用启动项则会阻止自动恢复。这两种情况都可以使用「Codex + Relay」启动。强制断电、系统未送达结束通知或配置被锁定时，本机入口可能残留，可重新打开 Relay 或用安装包移除入口。

**面板显示「等待配置恢复」怎么办？** 保存 `config.toml` 时，编辑器可能短暂锁定或清空文件。Relay 会暂停新的桌面推理并自动复查，已发出的回复继续完成。若提示持续出现，请检查文件格式和访问权限。端口被占用、缺少运行文件或连续三次无法启动转发进程时，Relay 会尝试移除自己的入口，恢复直连。

**需要修改 Codex 程序吗？** 安装器在 [Codex 用户配置](https://developers.openai.com/codex/config-advanced/)中设置 `openai_base_url`，保留程序文件和登录数据。若已有其他入口，安装会停止。Codex 更新后若「最近推理」不再变化，可先恢复直连。

**Relay 会记录哪些内容？** 本机服务会处理官方请求和认证头。运行状态文件包含当前模式、订阅额度、站点可用性和最近一次推理的状态，不记录请求正文、回复、认证头或 API Key。实际费用以各站账单为准。

## 退出、更新与卸载

| 操作 | 结果 |
| --- | --- |
| 关闭面板 × | 保留当前连接方式和跟随设置。已接入时可从托盘再次打开 |
| 跟随开启 → 退出 Relay | 移除本机入口，停止接收新请求，已发送的回复可以完成。已加载的旧对话可能需要重新加载。下次启动 Codex 时恢复跟随，建议使用「Codex + Relay」 |
| 关闭「跟随 Codex」 | 已接入时改为常驻，完全退出 Codex 仍保留网关，下次登录 Windows 时恢复。若正在等待下次启动，关闭开关会直接取消等待 |
| 长期停用 | 先关闭跟随再点「退出 Relay」，或用安装包移除本机入口。站点和密钥会保留 |
| 运行安装包 → 移除本机入口 | 恢复直连，保留站点设置和快捷方式。适合异常退出后恢复。下次登录 Windows 不会自动重新接入 |
| 运行新版安装包 → 更新并接入 | 请等当前任务结束并保存站点编辑。保留站点、顺序、端口、模式与预留值 |
| 静默更新已安装的版本 | 运行 `CodexRelay-Setup-x64.exe --upgrade`。若已移除本机入口，只更新程序和卸载信息，保留当前直连配置，不启动网关 |
| Windows 设置 → 应用 → 已安装的应用 → Codex Relay → 卸载 | 请先完全退出 Codex。移除本机入口、程序和 Relay 保存的站点及密钥，保留用户配置、对话与环境变量 |

在任务管理器强制结束进程可能留下本机入口。可重新启动 Relay，或运行安装包选择「移除本机入口」。请通过 Windows 卸载，直接删除程序目录会一并丢失识别原入口所需的设置。

<details>
<summary>从源码构建与验证</summary>

Windows x64 · .NET Framework 4.8 / WPF · Node.js 24.16.0 · Windows PowerShell。完整的本地 TLS 测试还需 OpenSSL。

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\windows\Build-Transfer.ps1
npm.cmd run test:windows
npm.cmd run test:client
```

安装包输出到 `dist\`。构建时校验随附的 Node.js 运行时和许可文件。界面截图由 `tools\Preview.ps1` 使用示例数据生成。

客户端测试会调用 `CODEX_APP_RUNTIME_CLI_PATH` 指向的 Codex，未设置时使用 PATH 中的 `codex`。[直连对照](tests/native-parity.mjs)使用隔离的 `CODEX_HOME`、虚构凭据和本机模拟服务，比较原生自定义服务商与网关路径在正常推理、限流、服务器错误、模型或上下文错误和三种断线时机下的表现。[连续对话测试](tests/codex-session.mjs)检查六轮历史、切站、缓存分组、标题请求与额度刷新后的重试。[服务商切换测试](tests/config-lifecycle.mjs)检查更换默认服务商前后新旧对话的去向。测试不测量真实上游的缓存率或账单。

- [额度判断](src/quota.mjs) 合并 [Codex App Server](https://developers.openai.com/codex/app-server/) 的账号用量和官方响应中的实时读数。
- [请求路由](src/relay.mjs)、[传输](src/transport.mjs) 与 [站点状态](src/availability.mjs) 负责请求隔离、流式输出和故障恢复。
- [本机入口](windows/Entry.cs)、[跟随助手](windows/Follow.cs)、[启动顺序控制](windows/Launch.cs)、[托盘](windows/Host.cs) 与 [安装器](windows/Deployment.cs) 负责关联启停、配置归属检查和恢复。

</details>

---

<sub>Codex Relay 是独立社区项目，与 OpenAI 无隶属关系。兼容性取决于 Codex 版本和各站点对 Responses API 的支持。</sub>
