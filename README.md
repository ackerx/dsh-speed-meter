# DSH 即时速度测量插件（@local/speed-meter）

更新说明见 [CHANGELOG.md](CHANGELOG.md)。

开发源目录：`20261228 DSH即时速度测量插件/speed-meter/`（已通过 `plugin_manager install_bundle` 安装为链接，改动后用 `set_plugin` 重启用以重组生效）。

## 需求与口径（20261228 与用户确认）
- 数据源：仅 DSH 的 `llm/stream` 钩子，引擎无关（Strata / vLLM / llama.cpp 均可）。
- 展示：`conversation.composer.dock` 常驻条（输入框下方，order 5，在现有 activity/usage 条之后）。
- 预填充：TTFT 估算 —— `(inputTokens + cacheWriteTokens) / TTFT`。DSH `TokenUsage` 为互斥计数，`inputTokens` 已是未缓存输入，`cacheReadTokens` 单独报告；含排队与传输，界面标注“估算”。
- 范围：当前会话；滑动窗口默认 3 秒（配置 `windowSec` 1–30），历史保留最近 20 次调用（`maxHistory`）。

## 实现
- Host `index.js`：`llm/stream` waterfall 异步生成器包装，逐 chunk 计时、原样 yield；按会话维护当前调用与历史；同源接口 `GET /api/speed-meter?session=<id>` 返回快照（仅统计数，不含对话内容，`auth: anonymous`）。
- 解码即时速度：滑动窗口内字符数 ÷ 该 provider+model 的 EWMA `charsPerToken` 校准（未校准时用 3.5 先验）；同时显示字/秒。
- Client `client.js`：250ms 轮询接口，只显示两项——`解码速度 xxx tok/s` 与 `预填速度 xxx tok/s`。生成时解码为滑动窗口实时值、预填显示 —（usage 到达后才可算）；空闲时显示上次调用的解码均速与预填估算。

## 验证（20261228）
- `node --check` 两份 JS 通过；`install_bundle` → `application: applied`，无警告。
- `GET http://127.0.0.1:<DSH_PORT>/api/speed-meter?session=dummy-probe` 返回空快照 JSON（路由上线）。
- 离线模拟 `test-host.mjs`：假流 TTFT 132ms、预填充估算 1515 tok/s、缓存命中 80%、解码均速 20.1 tok/s，全部断言通过。
- Client 槽位内省：`conversation.composer.dock` occupants 含 `speed-meter`（order 5, active）。
- 未验证：真实会话中的界面渲染与实测读数——需用户在 GUI 发一句话后目视确认（本机无浏览器控制）。

