# 更新说明

## 1.0.1 — 2027-01-01

### 修复

- **预填速度不再恒为 0**：DSH 的 `TokenUsage` 是互斥计数，`inputTokens` 本身已是未缓存输入。旧公式 `inputTokens - cacheReadTokens` 把缓存扣了两次，命中缓存时会被截断为 0。现在改为 `inputTokens + cacheWriteTokens`，并按 `inputTokens + cacheReadTokens + cacheWriteTokens` 计算缓存命中率。缓存字段缺失时按 0 处理，不再丢弃预填估算。

### 改进

- **实时解码速度改用字符校准**：不再只按“每增量个数 × 上一次调用的 tokens/增量”估计。改为按 `charsPerToken` 做 EWMA 校准，优先用窗口内字符数换算 token；未校准时使用 3.5 的先验值。这样即使适配器把多个 token 打包进一个 delta，也不会因分块粒度变化而大幅失真。
- 统计时按 `includeReasoning` / `includeToolCalls` 配置过滤增量，校准口径与实时显示保持一致。

### 兼容性

- 插件版本由 1.0.0 升至 1.0.1；接口 `/api/speed-meter` 与 Client 槽位不变。

## 1.0.0 — 20261228

- 首版发布：通过 `llm/stream` 钩子测量解码与 TTFT 预填估算，在 `conversation.composer.dock` 显示实时速度条。
