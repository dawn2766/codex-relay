<div align="center">
  <img src="assets/relay.png" width="92" alt="Codex Relay 双向箭头图标">
  <h1>Codex Relay</h1>
  <p><strong>给 Codex 桌面版留一点订阅额度。</strong><br>
    在同一段本地对话里，优先使用 ChatGPT 订阅，按需切到你选定的 Responses API。</p>
  <p>
    <a href="https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe"><strong>下载 Windows x64 安装包 ↓</strong></a>
    &nbsp; · &nbsp;
    <a href="https://github.com/dawn2766/codex-relay/releases/latest">版本说明</a>
    &nbsp; · &nbsp;
    <a href="https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe.sha256">SHA-256</a>
  </p>
  <img src="assets/dashboard.png" width="600" alt="主面板显示两档额度、三种推理方式、可调预留和备用站点顺序">
  <p><sub>面板示例使用虚构站点。安装包不含预设服务商或 API Key。</sub></p>
</div>

## v1.1 新功能

- **直接拖动排序**。抓住站点左侧的六点手柄或名称，上下拖动即可预览顺序。松手保存，按 Esc 或拖出列表取消。也可聚焦站点后按 Alt + ↑ / ↓。
- **更快感知额度**。收到官方响应头或流式额度事件后立即更新。缺少读数时由 Codex 补查，按账号区分通用额度和明确标注的模型额度。
- **故障后自动恢复**。站点连续失败、明确不支持接口或返回限流时，自动模式会暂时跳过对应的模型和接口。冷却期满后使用下一次真实请求检查恢复，不另外发付费探测。
- **本次用量**。按站点分别显示接入次数、收到用量的次数以及输入和输出 Token。仅统计当前转发进程，休眠或退出后清零。返回数据可能不完整，实际费用以站点账单为准。

## 何时切换

**自动选择** 会读取当前账号的可用额度。默认只要 **5 小时剩余 ≤ 5%** 或 **每周剩余 ≤ 2%**，下一次符合条件的推理就会优先尝试备用站点。两个窗口都恢复到预留值以上，后续请求自动回到官方。

| 5 小时剩余 | 每周剩余 | 下一次推理 |
| ---: | ---: | --- |
| 6% | 3% | 优先使用订阅 |
| **5%** | 60% | 尝试备用站点 |
| 80% | **2%** | 继续使用备用站点，即使刚重置了 5 小时额度 |
| 80% | 30% | 回到订阅 |

- **预留设置** 支持 0–99 的整数。设为 0 会关掉对应窗口的提前切换。官方明确拒绝本次请求且额度已用尽时，自动模式仍可切换。普通限流、网络错误和登录失败不会单独触发付费。
- **仅官方** 关闭第三方推理。**固定站点** 只使用你选择的站点，直到手动改回。点开托盘菜单就能切换。
- **模型名称保持不变**。自动模式按列表顺序跳过缺少密钥或已停用的站点。站点明确拒绝原模型时会尝试下一站。已输出正文或工具调用的请求不会重新提交。
- **缺少可用密钥** 时默认继续走官方。可在「预留设置」勾选达到预留值后暂停推理。没有可靠额度数据和近期明确拒绝记录时，自动模式先尝试官方。若已切到备用站点，所有站点均失败或冷却时会提示重试，避免意外继续消耗预留。

> [!IMPORTANT]
> 预留值能降低额度用尽的风险。单次大任务、检查间隔内的消耗、其他设备或共享额度的功能仍可能用完余额。如果桌面应用已禁止发送消息，请求就到不了 Relay。它无法解锁输入框或更改套餐限制。详见 [OpenAI 额度说明](https://help.openai.com/en/articles/20001516-managing-usage-with-gpt-6-astra-in-chatgpt-and-codex)。

## 在另一台电脑上安装

1. 在 Windows x64 上安装 Codex 桌面版，用 ChatGPT 登录。保持默认模型服务商为 **OpenAI**，原有第三方站点列表可以保留。
2. 下载 [单文件安装包](https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe)。安装包暂未签名，建议先核对 [SHA-256](https://github.com/dawn2766/codex-relay/releases/latest/download/CodexRelay-Setup-x64.exe.sha256)。程序已包含运行时，无需另装 Node.js。
3. 打开安装程序，核对域名，勾选你允许接收对话并单独计费的站点。选择 **安装并启用**。可以先不选，稍后在面板中添加。
4. 拖动站点调整优先级。**自动选择** 按列表从上到下尝试，已固定的站点不会因排序改变。打开一个新本地会话，在面板底部的 **最近推理** 核对时间、站点和响应状态。

<details>
<summary>查看安装向导、预留设置和密钥配置界面</summary>

<p align="center"><img src="assets/setup.png" width="560" alt="安装向导中默认不勾选任何备用站点"></p>
<p align="center"><img src="assets/reserve.png" width="470" alt="可独立设置两档预留值"></p>
<p align="center"><img src="assets/import.png" width="510" alt="确认来源后关联 Codex 的站点"></p>
<p align="center"><img src="assets/editor.png" width="500" alt="手动添加 HTTPS 站点和凭据"></p>

</details>

## 管理站点和密钥

**从 Codex 导入** 自动发现用户级 `config.toml` 里的兼容服务商。只有勾选关联的站点才会加入备用列表。服务商需支持 HTTPS、Responses API、原模型和相应的流式输出及工具调用。

```toml
# 放在用户级 config.toml 中，域名仅作示例
[model_providers.north]
name = "North"
base_url = "https://north.example.com/v1"
wire_api = "responses"
env_key = "NORTH_API_KEY"
```

在 Windows 的「编辑账户的环境变量」中添加同名用户变量，把独立 API Key 填入变量值。回到托盘，选择 **刷新额度与密钥**。换电脑时在新设备设置变量并重新关联即可。

- **环境变量** 只在 Relay 设置中保存变量名。也可以引用 Codex 用户配置中已有的独立 `experimental_bearer_token`。导入不会执行外部凭据命令。
- **手动添加** 可直接填写 HTTPS 根地址和独立密钥。手动填写的密钥用 Windows 当前用户的 DPAPI 加密保存。请勿将整个安装目录复制到其他电脑。
- **关联变化** 后，如果原站点消失、地址或密钥来源改变，Relay 会暂停使用它。请核对新配置后重新关联。
- **计费与隐私** 由你决定哪些服务商可以接收请求。切到第三方时，推理可能包含完整对话、代码、附件、工具定义和执行结果。重试时多家已授权站点可能收到同一份内容。费用和数据留存由各站决定。涉及敏感资料时请选「仅官方」。

## 常见问题

**需要修改 Codex 程序吗？**

安装器会写入[用户级配置](https://developers.openai.com/codex/config-advanced/)的 `openai_base_url`，创建当前用户的开始菜单和登录启动快捷方式。它保留 ChatGPT 登录、Codex 程序文件和原有服务商列表。如果已有不同的模型入口，安装会停止。请先检查原入口的用途。

**关联启动和关闭是怎样工作的？**

Windows 登录后，托盘控制器保留一个仅限本机的入口。启动 Codex 会唤醒转发进程，第一条请求先到也能唤醒它。完全退出 Codex 并且没有连接约 30 秒后，转发进程退出，控制器待机。仅关闭窗口时，Codex 可能仍在托盘里运行。如果禁用了登录启动项或结束了控制器，请从开始菜单打开 Codex Relay。

**旧对话需要重启吗？**

首次安装或恢复直连时，已经加载的对话可能仍使用旧入口，等 Codex 卸载并重新加载后才读到新配置。历史记录由 Codex 保存。接入后切换站点、修改预留和日常唤醒都沿用同一入口，无需重启。已开始的流继续使用原站点。遇到只有远端引用、无法完整转发的上下文时，Relay 会提示使用官方模式。

**某站不支持长对话压缩怎么办？**

自动模式会在明确的接口、模型或上下文长度拒绝后尝试下一站，保留原模型和输入顺序。压缩接口的临时故障不会让同站普通推理失效。正在流式输出、已返回工具调用或传输结果不明确时，不会擅自重发。固定站点模式不会更换站点。

**云端工作区能借用本机 Key 续跑吗？**

不能。[Codex Cloud](https://help.openai.com/en/articles/20001545-using-codex-cloud) 在 OpenAI 托管的独立环境执行，采用[账号与工作区的使用规则](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)。可以把云端代码改动保存到分支，在本机检出后继续工作。云端任务的运行状态和会话不会随代码自动迁移。若通过远程控制使用自己的电脑，取决于推理请求是否由那台电脑的 Codex 通过 Relay 发出。

**语音、远程连接和 Dots 会改用第三方吗？**

Relay 只为可识别的 Codex 桌面推理和上下文压缩请求选择备用站点。远程连接、语音和 Dots 不在切换范围内。共用配置的 CLI、IDE 和无法识别的请求可能经过本机入口，但不会因此使用备用密钥。

**Codex 更新后怎么办？**

如果桌面版安装路径发生变化，Relay 会尝试重新定位。请求格式、额度接口或连接协议发生变化仍可能影响兼容性。更新后发送一条本地消息，检查「最近推理」时间是否变化。默认服务商应为 OpenAI，直接选第三方可能跳过 Relay。出现问题时可恢复官方直连。

## 更新与恢复

- **更新** 等正在生成的回复结束，运行新安装包，选择「更新并启用」。保留原有站点、顺序、端口、模式和预留设置。
- **恢复直连** 重新打开安装包，选择「恢复官方直连」。它移除匹配的入口和快捷方式，保留本机设置。为照顾仍在使用旧入口的对话，当前托盘会临时切到仅官方模式。
- **完全移除** 先恢复直连，再完全退出 Codex 并注销 Windows。重新登录后，确认无需保留站点设置，再删除 `%LOCALAPPDATA%\CodexRelay`。自行创建的环境变量仍由你管理。

<details>
<summary>校验安装包和命令行恢复</summary>

在下载目录打开 PowerShell，对比计算结果和发布的 SHA-256 文件。

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\CodexRelay-Setup-x64.exe
Get-Content -LiteralPath .\CodexRelay-Setup-x64.exe.sha256
```

安装包不在手边时也可用本地恢复脚本。

```powershell
& "$env:LOCALAPPDATA\CodexRelay\Restore.ps1"
```

</details>

## 开发与验证

Windows x64 · .NET Framework 4.8 / WPF · Node.js 24.16.0 · PowerShell

```powershell
npm.cmd ci --ignore-scripts --no-audit --no-fund
npm.cmd test
.\windows\Build-Transfer.ps1
npm.cmd run test:windows
```

构建结果在 `dist\`。构建脚本会验证打包的 Node.js 版本、签名和散列值，并附带运行时及 TOML 解析器许可文件。可用 `.\tools\Preview.ps1` 从示例数据重新生成界面截图。

| 部分 | 实现 |
| --- | --- |
| 额度与恢复 | [quota.mjs](src/quota.mjs) 使用 [Codex App Server](https://developers.openai.com/codex/app-server/) 读取当前账号额度，合并并发检查，从[官方响应元数据](https://github.com/openai/codex/blob/main/codex-rs/codex-api/src/rate_limits.rs)及时更新，避免沿用过期读数 |
| 转发与隔离 | [relay.mjs](src/relay.mjs) 与 [protocol.mjs](src/protocol.mjs) 处理 HTTP、SSE 和压缩输入。第三方请求单独构造认证头，拒绝重定向 |
| 站点可用性 | [availability.mjs](src/availability.mjs) 按模型和接口记录冷却，合并恢复探测，仅保存本次运行的统计数字 |
| 拖动排序 | [Reorder.cs](windows/Reorder.cs) 在本机预览位置，提交时校验站点顺序，取消操作不写配置 |
| 桌面生命周期 | [Host.cs](windows/Host.cs) 与 [Gateway.cs](windows/Gateway.cs) 负责本机监听、按需启动、连接排空和异常恢复 |
| 安装与回退 | [Deployment.cs](windows/Deployment.cs) 校验文件，在切换用户配置前检查本机入口，失败时尝试回滚 |

本机入口会处理官方请求和认证头。程序不将请求体、回复内容或认证头写入运行状态文件。请仅在可信设备上使用，并遵守所在工作区对服务商和数据传输的要求。

---

<sub>独立社区工具，与 OpenAI 无隶属关系。兼容性取决于 Codex 版本以及所选站点对 Responses API 的支持。</sub>
