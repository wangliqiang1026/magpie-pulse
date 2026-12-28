# magpie-pulse · 模型测活

在 Magpie 内持续监控已配置模型可用性的插件：伪装随机提问、首字到达即断开以节省 Token、支持按供应商抽样或指定单模型定时测活，异常时通过系统弹窗 / 页面提醒 / Webhook 告警，并附带 AI 可调用的测活工具。

## 界面预览

### 监控总览与目标列表
实时汇总监控目标、健康模型、平均延迟与近期成功率；支持按供应商抽样或指定单模型监控、客户端模拟标识以及失败自适应退避状态。

![监控总览与目标列表](docs/screenshots/dashboard.png)

### 供应商与模型发现
自动同步 Magpie 供应商与已启用模型，直观展示可用状态、延迟 / 首包耗时（TTFT），支持批量即时测活或一键加入监控。

![供应商与模型发现](docs/screenshots/discover.png)

### 测活记录与低耗微任务
记录每次伪装随机短问答的提问与回复片段、总耗时与 TTFT、模拟客户端标记及异常原因，并可点击查看完整请求详情。

![测活记录](docs/screenshots/history.png)

### 测活、客户端模拟与提醒设置
统一配置测活间隔与随机浮动、Codex CLI / Claude Code 指纹模拟、失败自适应延长间隔、自定义提问模板及多渠道异常告警。

![测活与提醒设置](docs/screenshots/settings.png)

## 功能一览

1. **读取 Magpie 供应商与模型**
   - 自动获取网关账号（`/v1/magpie/accounts?models=full`）与已勾选模型（`/v1/models`），并结合 `providers.json` 读取供应商名称和原生接口类型（Chat Completions / Responses / Anthropic Messages）。
   - 默认只测 Magpie 中已启用（勾选）的模型，避免触发 403「未勾选模型」；可在设置中切换为供应商全部模型。
2. **灵活的监控目标**
   - **按供应商监控**：每次按轮换偏移抽取该供应商下的 N 个模型（`sampleCount` 可调），保证覆盖全供应商模型池。
   - **指定单模型监控**：精准盯防某个模型；支持指定账号 `pin`（`x-magpie-account`）。
   - 每个目标可单独覆盖全局间隔、单独启停、立即执行。
   - Magpie 供应商右键菜单加入「加入模型测活监控」（`monitor-provider` action）。
3. **伪装且省 Token 的测活**
   - 内置 20+ 类日常短问答生成器（心算、颜色联想、起标题、常识冷知识、文案短句等），每次随机组合、结果多变，绝不发送 `hi` / `hello` / `ping`。
   - 也可在设置中填入自定义提问模板，支持 `{a}` `{b}` `{c}` 随机数字占位。
   - 使用流式请求（`stream: true`），忽略角色块和推理块，一旦收到**第一个非空文本 Token** 立即取消流（`reader.cancel()`），通常只消耗几个输出 Token。
4. **客户端指纹模拟（应对校验客户端的中转站）**
   - 设置中可全局选择「模拟 Codex CLI」或「模拟 Claude Code」，也可在某个监控目标的「编辑」里单独指定（覆盖全局）。
   - **Codex 模拟**：走 `/v1/responses`，携带 `originator: codex_cli_rs`、`User-Agent: codex_cli_rs/...`、`OpenAI-Beta: responses=experimental`、`session_id`、`x-client-request-id` 及 Codex 风格 body（`instructions`、结构化 `input`、`tools: []`、`reasoning: { effort: "low" }`）。
   - **Claude Code 模拟**：走 `/v1/messages`，携带 `anthropic-version`、`anthropic-beta: claude-code-20250219`、`User-Agent: claude-cli/...`、`x-app: cli` 及 `system` 提示块。
   - 若中转站对 `session_id` 或部分参数报 400/422，会自动去掉相关头并降级为精简 body 重试。还支持附加自定义请求头（`customHeaders`）。
5. **失败自适应延长间隔**
   - 全局默认开启（`backoffEnabled`）：某目标测活失败后，下次间隔按 `backoffFactor`（默认 2 倍）递增延长，最高不超过 `backoffMaxSec`（默认 1800 秒）；测活恢复成功后自动清零回到基础间隔。
   - 单目标可在「编辑」里选择「跟随全局 / 强制开启 / 关闭」，也可以直接修改「当前额外延长时间（秒）」做人工微调。
   - 目标列表会显示 `已延长 +XX` 徽标，并提供「清除延长」按钮一键归零并在几秒内重测。
6. **记录、间隔与异常提醒**
   - 记录每次提问内容、模型回复片段、HTTP 状态、总耗时、首包耗时（TTFT）、失败原因、手动/定时来源（保留最近 1000 条，持久化到磁盘）。
   - 支持全局默认间隔（默认 300 秒）+ 随机浮动（默认 ±12%，避免固定节律）+ 单目标覆盖间隔。
   - **连续失败阈值**（默认 2 次）后触发告警；自动重试（默认 1 次，4xx 不重试）。
   - **告警渠道**：Windows 桌面气泡通知、页面顶部横幅 + Web Audio 提示音 + 浏览器 Notification、外部 Webhook（自动适配企业微信、钉钉、飞书、Server酱，或通用 JSON / GET）。支持免打扰静默期和恢复通知。
   - 提供 MCP 工具 `pulse_overview` 和 `pulse_run_check` 供 AI 助手查询与手动测活。

## 安装

在 Magpie 的插件管理中添加 GitHub 仓库，或执行：

```bash
magpie plugin add github:wangliqiang1026/magpie-pulse
# 或使用完整 GitHub 地址
magpie plugin add git+https://github.com/wangliqiang1026/magpie-pulse.git
```

添加后在 Magpie 侧边栏打开 **「模型测活」（Model Pulse）** 页面即可。

- 插件声明了 `keepAlive: true` 和本地 HTTP 服务（`service.port` 默认 `34977`，Magpie 会自动分配可用端口写入 `options.port`），只要 Magpie 插件宿主在运行，定时调度就会持续执行，关闭网页也不中断。
- 若手动直接访问服务（如 `http://127.0.0.1:34977/`）或在 Magpie 代理 `.../_magpie/service/` 下打开，所有 API 请求都使用相对路径，两种入口都能正常工作。

## 数据与目录

- 状态与历史保存在 Magpie 配置目录下的 `magpie-pulse/`（`state.json`、`history.json`）。
- 测活请求发往本机网关 `process.env.MAGPIE_ADDR`（默认 `http://127.0.0.1:3425`），带 `Authorization: Bearer magpie`。

## 卸载

```bash
magpie plugin rm magpie-pulse
```
