# AnyWorkflow Gemini Gateway

基于 **Cloudflare Workers + SQLite Durable Objects** 的统一 AI 网关与调度中心，服务于 `ActiveInsighter/Agent-gemeni`、`AnyWorkflow` 与 `RikkaHub`。

自定义域名：`https://gemini.any1.tech`

## 架构与三类 AI 模型分流

| 类别 | 识别规则 | 执行端 | 说明 |
| --- | --- | --- | --- |
| **1. Agent** | `antigravity*`、`deep-research*`、`agent-*` 或 `/v1/agent/dispatch` | **GitHub Actions** (`Agent-gemeni`) | 长耗时沙盒/工具任务由 Worker 触发 `workflow_dispatch`，跑在 Actions 上 |
| **2. Chat** | 普通对话模型（`gemini-2.5-flash`、`gemini-2.5-pro` 等） | **Cloudflare Worker** | 零冷启动直连上游，原生支持 RikkaHub 官方 Google SSE 流式输出，也兼容 OpenAI `/v1/chat/completions` |
| **3. Decision** | `*decision*` 或 `/v1/decision` | **Cloudflare Worker** | `gemini-decision-1/2` 走官方 **Gemini Decisions API**（`input` + 结构化 `questions`，零输出 token）；其他决策模型走强制 `application/json` 结构化输出 |

## 核心组件

- `src/router/classifier.ts`：三类模型路由分类器。
- `src/durable-objects/key-pool-do.ts`：基于 SQLite Durable Object 的全局密钥轮询池（支持多项目分组配额、RPM 节流、429 指数退避、日配额熔断；402 / 额度耗尽会自动禁用该 Key，相同 payload 的 QPS 限制则短暂等待后重试、不冷却 Key）。
- `src/durable-objects/scheduler-do.ts`：基于 SQLite Durable Object `alarm()` 的定时调度器（支持 5 位 Cron + 时区、一次性 `runAt`、自动按三类模型分流执行，并支持 Webhook / PocketBase 回写）。
- `src/executors/`：`agent.ts`、`chat.ts`、`decision.ts` 三个完全解耦的执行器；`decision.ts` 负责 Decision 1/2 的官方 Decisions API（`/v1beta/decisions`）以及其他决策模型的 JSON 结构化输出。
- `src/providers/`：`gemini.ts`（官方 REST/SSE）、`openai-compat.ts`（OpenAI 协议互转）、`github-actions.ts`（Actions 派发与状态查询）。

## 接口一览

### 1. RikkaHub / 官方 Google Gemini 原生协议（推荐）
- `GET /v1beta/models`
- `POST /v1beta/models/{model}:generateContent`
- `POST /v1beta/models/{model}:streamGenerateContent?alt=sse`（与官方完全一致的 SSE 流，保留 `thought`、`thoughtSignature`、`usageMetadata`）

### 2. OpenAI 兼容协议
- `GET /v1/models`
- `POST /v1/chat/completions`（支持 `stream: true`）

### 3. 专用端点
- `POST /v1/agent/dispatch` / `GET /v1/agent/runs/:requestId`：手动派发与查询 Agent Action 任务
- `POST /v1/decision`：统一决策调用入口。
  - `gemini-decision-1` / `gemini-decision-2`（也接受别名 `decision1` / `decision2`、`decision-1` / `decision-2`）：调用 Gemini Decisions API，请求体传 `input` + `questions`，响应为 `{ category, model, answers, usage }`。
  - `gemini-decision` / `decision`（无编号别名）与显式普通 Gemini 模型：继续走 `generateContent` 强制 JSON 输出；`prompt` 必填，默认使用 `DEFAULT_DECISION_MODEL`（`gemini-3.5-flash-lite`）。
- `POST /v1beta/decisions`：官方 Gemini Decisions API 透传（`{ model, input, questions }`，返回上游 `answers` / `usage` 原始 JSON）。`gemini-decision-1/2` 不支持 `generateContent` / `/v1/chat/completions`。
- `GET /healthz`：健康检查

决定 2（Choice）调用示例（每次发送共享棋盘文本，让模型从四个方向里选一个）：

```bash
curl -X POST "https://gemini.any1.tech/v1/decision" \
  -H "Authorization: Bearer $GATEWAY_AUTH_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "model": "gemini-decision-2",
    "input": "2048 board (4x4, rows top to bottom, 0 = empty):\n2 4 8 16\n0 0 4 8\n0 0 0 4\n0 0 0 0",
    "questions": {
      "move": {
        "type": "choice",
        "instructions": "Pick the best next move for this 2048 board.",
        "criteria": {
          "up": "Slide tiles up.",
          "down": "Slide tiles down.",
          "left": "Slide tiles left.",
          "right": "Slide tiles right."
        }
      }
    }
  }'
```

响应示例：

```json
{
  "category": "decision",
  "model": "gemini-decision-2",
  "answers": {
    "move": {
      "type": "choice",
      "choice": "left",
      "probabilities": { "up": 0.213, "down": 0.014, "left": 0.765, "right": 0.008 },
      "confidence": 0.765
    }
  },
  "usage": { "total_input_tokens": 209, "total_output_tokens": 0 }
}
```

### 4. 管理端点（需 `ADMIN_AUTH_TOKEN` 或 `GATEWAY_AUTH_TOKEN`）
- `GET /admin/keys/status`：查看所有 Key 桶的健康状态、今日用量与冷却倒计时
- `POST /admin/keys/reset`：重置冷却/禁用状态
- `GET /admin/schedules` / `POST /admin/schedules` / `DELETE /admin/schedules/:id` / `POST /admin/schedules/:id/trigger` / `GET /admin/schedules/runs`

## GitHub Actions 部署

在网关仓库的 Actions Secrets 中配置 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`。启用 Agent 时，再添加对 `ActiveInsighter/Agent-gemeni` 具有 Actions 写权限的 `ACTIONS_TOKEN`。部署时 Wrangler 会将它写入 Worker 的 `GITHUB_ACTIONS_TOKEN` secret。

## 本地开发与测试

```bash
npm ci
npm run typecheck
npm test
```
