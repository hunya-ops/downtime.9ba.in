# API 文档 · 全球服务中断时间线（downtime.9ba.in）

接口版本：`v1.0`  
存储层：Cloudflare D1（**数据更新即时生效，无需重新部署网站**）  
在线文档：`<BASE_URL>/docs/`

- 正式域名：`https://downtime.9ba.in`
- Workers 备用/预览地址：`https://downtime-9ba-in.blotch-decrees-3p.workers.dev`

---

## 1. 鉴权方式与安全规范

- 所有**读取**接口（`GET /api/health`、`GET /api/meta`、`GET /api/incidents`、`GET /api/incidents/:id`）**公开免登录**，响应头包含 `Cache-Control: no-store` 与 `Access-Control-Allow-Origin: *`（包括读取路径的 `400` / `404` / `405` / `500` 错误响应）。
- 所有**写入与删除**接口（`POST /api/incidents`、`PUT /api/incidents/:id`、`DELETE /api/incidents/:id`）必须满足：
  1. 使用 **HTTPS**（本地调试允许 `http://localhost` / `http://127.0.0.1` / `http://[::1]`）。
  2. 请求头携带 `Authorization: Bearer <YOUR_INGEST_API_KEY>`。
  3. 请求体 `Content-Type` 的 media type 必须精确为 `application/json`（允许带 `; charset=utf-8` 等参数），UTF-8 须合法。
  4. **禁止**通过 URL 查询参数传递密钥（出现 `?api_key=` / `?token=` / `?key=` / `?secret=` 会直接返回 `401`）。
- 服务端使用 SHA-256 哈希后的定长字节常量时间比较（Workers 环境优先调用原生 `crypto.subtle.timingSafeEqual`），不记录明文密钥或 `Authorization` 头。
- 密钥通过 Cloudflare Workers Secret `INGEST_API_KEY` 配置（长度至少 16 位），**绝不写入仓库、前端代码或命令历史**。

### 设置 / 轮换写入密钥

```bash
# 在项目目录通过 CredPort 运行（交互式粘贴密钥，不回显、不进命令历史）
~/.local/bin/credport cf run downtime.9ba.in -- npx wrangler secret put INGEST_API_KEY
```

---

## 2. 只读接口

### 2.1 健康检查：`GET /api/health`

返回数据库连接状态、当前独立事故数、数据版本号（`revision`）与最近更新时间。

```bash
curl -sS "https://downtime.9ba.in/api/health"
```

### 2.2 统计与筛选项：`GET /api/meta`

返回全局统计卡片数值（`stats`）、可用筛选选项及计数（`filters`），以及推荐类别列表（`recommended_categories`）。

- **`filters.duration_bases` 口径说明**：保持 v1 的**互斥分布**（按 `actual`、`announcement_span`、`both`、`unknown` 四个枚举值各自计数，合计等于总事件数）。筛选查询参数 `?duration_basis=actual` 与 `?duration_basis=announcement_span` 都会同时命中 `both` 记录；如需展示筛选命中总数，请将对应桶与 `both` 桶相加。

```bash
curl -sS "https://downtime.9ba.in/api/meta"
```

### 2.3 列表查询：`GET /api/incidents`

固定按 `started_at DESC, id DESC` 倒序返回，顶层附带 `revision`、`last_updated_at` 与 `next_cursor`（单次 D1 批事务读取，保证列表、`total`、`revision` 与可选 `meta` 来自同一时刻快照）。

| 参数 | 类型 / 取值 | 说明 |
| --- | --- | --- |
| `q` | `string` (≤200) | 关键词搜索（空格分词 AND 匹配，最多 8 个词，覆盖服务、厂商、地区、功能、根因、下游波及、来源标签、事件 ID） |
| `year` | `integer` (2024–2100) | 按 UTC 开始年份筛选 |
| `provider` | `string` (≤200) | 按服务商筛选；通过去重索引表同时匹配主服务商与 `downstream_impacts[].provider`（合并事故仍只计 1 起） |
| `category` | `string` (≤200) | 按类别精确筛选 |
| `status` | `resolved \| partial \| ongoing \| unknown` | 按恢复状态筛选 |
| `duration_basis` | `actual \| announcement_span \| both \| unknown` | `actual` 匹配 `actual` 与 `both`；`announcement_span` 匹配 `announcement_span` 与 `both`；`both` / `unknown` 精确匹配 |
| `merged_only` | `1 \| true` | 仅返回含下游波及的合并上游事故 |
| `limit` | `integer` (1–500，默认 `100`) | 单页条数 |
| `cursor` | `string` | 基于 `(started_at, id)` 的 keyset 游标（取上一页响应的 `next_cursor`）。仅用于分页，不影响 `total`；不得与非零 `offset` 混用 |
| `offset` | `integer` (0–100000，默认 `0`) | 兼容保留的偏移量分页参数 |
| `include_meta` | `0 \| 1 \| true \| false`（默认 `1`） | 传 `0` 时跳过全局聚合统计与筛选项计数，仅返回列表、`total`、`next_cursor`、`revision` 与 `last_updated_at` |

```bash
curl -sS "https://downtime.9ba.in/api/incidents?year=2025&provider=OpenAI&limit=50"
```

### 2.4 单条查询：`GET /api/incidents/:id`

单次批事务同时返回 `incident`、`revision` 与 `last_updated_at`；不存在时返回 `404` / `NOT_FOUND`。

```bash
curl -sS "https://downtime.9ba.in/api/incidents/<EVENT_ID>"
```

---

## 3. 写入与删除接口

> **安全提醒**：以下可复制示例默认指向隔离的本地测试地址 `http://127.0.0.1:8787`，并在每次运行时生成唯一合成 ID（切勿直接拿正式事件 ID 测试写入）。密钥通过交互输入与 `curl -K -` 传入，避免进入命令行参数或 shell 历史。

### 3.1 批量幂等写入 / 更新：`POST /api/incidents`

- 单批支持 **1–200 条**，请求体上限 **1 MiB**。
- 支持两种请求体格式：
  - 批量：`{ "incidents": [ { ... }, { ... } ] }`
  - 单条：`{ "id": "...", ... }`
- **整批原子校验与串行化事务**：任一条校验失败或批内存在重复 `id`，整批拒绝写入（`400`）。写前快照、条件递增 `revision` / `last_updated_at`、条件 UPSERT 与写后回读全部在单次 `db.batch()` 内执行，并发写入严格可串行化。
- **幂等去重**：服务端对规范化记录（含 `ended_at_precision` 与 `verified_at_precision`）计算 SHA-256 `content_hash`：
  - 不存在 → `inserted`
  - 已存在且内容不同 → `updated`（保留原 `created_at`）
  - 已存在且内容完全相同 → `unchanged`（跳过行写入，不增加 `revision`）
  - **亚秒说明**：时间戳比较保留 1–9 位小数秒精度（纳秒级比较 `ended_at >= started_at`），确认顺序后规范化存至 UTC 整秒；仅亚秒差异不会单独触发更新。

```bash
BASE_URL="${BASE_URL:-http://127.0.0.1:8787}"
case "$BASE_URL" in
  https://*|http://localhost|http://localhost:*|http://127.0.0.1|http://127.0.0.1:*|http://\[::1\]|http://\[::1\]:*) ;;
  *) echo "非本地环境禁止使用明文 HTTP BASE_URL: $BASE_URL" >&2; exit 1 ;;
esac
TEST_ID_A="demo-$(date -u +%Y%m%d%H%M%S)-$RANDOM-a"
TEST_ID_B="demo-$(date -u +%Y%m%d%H%M%S)-$RANDOM-b"
read -rs -p "INGEST_API_KEY: " INGEST_API_KEY && echo

PAYLOAD=$(TEST_ID_A="$TEST_ID_A" TEST_ID_B="$TEST_ID_B" node -e '
console.log(JSON.stringify({
  incidents: [
    {
      id: process.env.TEST_ID_A,
      service: "示例上游服务（隔离测试）",
      provider: "ExampleCloud",
      category: "云与网络",
      started_at: "2025-11-18T11:20:00Z",
      started_at_precision: "minute",
      ended_at: "2025-11-18T17:06:00Z",
      recovery_status: "resolved",
      duration_basis: "both",
      actual_duration_minutes: 190,
      actual_duration_text: "核心流量大体恢复 3 小时 10 分",
      announcement_span_minutes: 346,
      announcement_span_text: "完全恢复结案 5 小时 46 分",
      duration_note: "区分核心流量恢复与完全结案时间。",
      affected_regions: ["全球"],
      affected_features: ["HTTP 代理"],
      impact_summary: "隔离测试示例：合并展示受波及下游。",
      root_cause: "示例配置缺陷。",
      root_cause_status: "confirmed",
      upstream_note: "下游受上游波及，合并为 1 起。",
      downstream_impacts: [
        {
          service: "示例下游应用",
          provider: "ExampleApp",
          duration_basis: "actual",
          duration_minutes: 190,
          duration_text: "约 3 小时 10 分",
          affected_scope: "网页端受影响",
          source_label: "示例复盘",
          source_url: "https://example.com/postmortem"
        }
      ],
      sources: [
        {
          label: "示例状态页",
          url: "https://example.com/status",
          type: "official_postmortem"
        }
      ],
      verified_at: "2026-12-19"
    },
    {
      id: process.env.TEST_ID_B,
      service: "示例区域服务（仅日期）",
      provider: "ExampleCloud",
      category: "云与网络",
      started_at: "2026-03-01",
      started_at_precision: "day",
      started_at_label: "2026-03-01 起",
      ended_at: null,
      recovery_status: "ongoing",
      duration_basis: "unknown",
      affected_regions: ["示例区域"],
      impact_summary: "时长未知示例。",
      root_cause: null,
      root_cause_status: "unknown",
      sources: [
        {
          label: "示例公告",
          url: "https://example.com/notice",
          type: "status_page"
        }
      ]
    }
  ]
}));
')

printf 'header = "Authorization: Bearer %s"\n' "$INGEST_API_KEY" | \
  curl -sS -K - -X POST "$BASE_URL/api/incidents" \
    -H "Content-Type: application/json" \
    --data-binary "$PAYLOAD"
unset INGEST_API_KEY
```

### 3.2 单条全量新增 / 更新：`PUT /api/incidents/:id`

- **注意：`PUT` 为全量替换**，省略可选字段会被重置为 `null` 或 `[]`。
- 不存在 → `201`（`action: "inserted"`）
- 已存在并变更 → `200`（`action: "updated"`）
- 已存在且无变化 → `200`（`action: "unchanged"`）
- 若请求体包含 `id` 且非 `undefined`：非字符串返回 `400 VALIDATION_ERROR`，与路径 `:id` 不一致返回 `400 ID_MISMATCH`。

### 3.3 删除单条：`DELETE /api/incidents/:id`

成功返回 `200`（`{ "ok": true, "deleted": true, "id": "...", "revision": N, "last_updated_at": "..." }`）；不存在返回 `404`。无条件删除请勿对共享生产环境中的他人记录执行。

---

## 4. 字段格式与枚举规范

| 字段 | 必填 | 类型 / 约束 |
| --- | --- | --- |
| `id` | 是 | 稳定 ID，正则 `^[A-Za-z0-9][A-Za-z0-9._:-]{1,95}$` |
| `service` | 是 | 1–160 字符 |
| `provider` | 是 | 主服务商名称，1–80 字符 |
| `category` | 是 | 1–40 字符；推荐：`云与网络`、`AI`、`办公与通信`、`开发与 SaaS`、`支付`、`社交与内容`、`其他` |
| `started_at` | 是 | `YYYY-MM-DD`（校验日历年 `2024–2100`）或带时区 ISO 8601（先校验日历合法性，换算 UTC 后校验年份 `2024–2100`），允许 1–9 位小数秒，存库规范化至 UTC 整秒 |
| `started_at_precision` | 否 | `minute \| hour \| day \| approximate \| first_report \| unknown`（省略时按格式推断） |
| `started_at_label` | 否 | 显示补充标签（≤80 字符，如 `2025-10-29 至 30`、`2026-03-01 起`） |
| `ended_at` | 否 | 支持缺省或显式 `null`；非空须为合法日期/时间字符串（拒绝数字/布尔/空串），按完整纳秒精度不得早于 `started_at` |
| `ended_at_precision` | 否 | `day \| minute \| null`；省略时按 `ended_at` 输入推断；当 `ended_at` 为 `null` 时不得设为非空值 |
| `recovery_status` | 是 | `resolved \| partial \| ongoing \| unknown` |
| `duration_basis` | 是 | 严格互斥一致性：`actual`（必填实际时长且禁填公告跨度）、`announcement_span`（必填公告跨度且禁填实际时长）、`both`（两者均必填）、`unknown`（两者均须省略或 `null`） |
| `actual_duration_minutes` / `_text` | 视口径 | 非负整数（0–5,256,000） / ≤160 字符 |
| `announcement_span_minutes` / `_text` | 视口径 | 非负整数（0–5,256,000） / ≤160 字符 |
| `duration_note` | 否 | ≤400 字符 |
| `affected_regions` / `affected_features` | 否 | 字符串数组，各最多 30 项 |
| `impact_summary` / `root_cause` | 否 | ≤600 字符 / ≤800 字符；未知传 `null` |
| `root_cause_status` | 否 | `confirmed \| preliminary \| unknown`（省略时若 `root_cause` 非空默认为 `confirmed`，否则 `unknown`） |
| `upstream_note` | 否 | 上游归属说明，≤400 字符 |
| `downstream_impacts` | 否 | 最多 50 项：`service`（必填）、`provider`、`duration_basis`（`actual \| announcement_span \| unknown`；`unknown` 禁带时长，`actual`/`announcement_span` 须至少填 `duration_minutes` 或 `duration_text`）、`duration_minutes`、`duration_text`、`affected_scope`、`source_label`、`source_url`（仅允许 `http://` / `https://`） |
| `sources` | 是 | 1–10 项：`label`（必填，≤120）、`url`（必填，仅 `http://` / `https://`）、`type`（`official_postmortem \| status_page \| media \| third_party`） |
| `verified_at` | 否 | 支持缺省或显式 `null`；非空须为合法日期/时间字符串（拒绝数字/布尔/空串） |
| `verified_at_precision` | 否 | `day \| minute \| null`；省略时按 `verified_at` 输入推断；当 `verified_at` 为 `null` 时不得设为非空值 |

### 升级兼容说明（`0001` → `0002`）

- 迁移 `0002_schema_hardening.sql` 新增可空列 `ended_at_precision` 与 `verified_at_precision`，旧行保持 `NULL`（前端对 `ended_at` 按 `minute` 展示、对 `verified_at` 按 `day` 日历日期展示）。
- 因两个新精度列已纳入 `content_hash`，旧记录在升级后**首次**回放会更新一次哈希与精度字段（`updated`），**再次**回放即稳定返回 `unchanged`。
- 历史记录若曾违反新的时长口径互斥规则（例如 `unknown` 仍带有分钟数），重新回放前请先修正 `duration_basis` 或清理多余字段。
- `incident_providers` 关联表由迁移一次性回填，并通过 SQLite 触发器自动同步，兼容升级过渡期的旧写入语句。

---

## 5. 错误码对照

统一错误结构：

```json
{
  "ok": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Validation failed with 1 issue(s). No records were written.",
    "details": [
      { "index": 0, "id": "demo-001", "field": "sources", "message": "Required non-empty array of source objects (1 to 10 items)." }
    ]
  }
}
```

| HTTP | `error.code` | 含义 |
| --- | --- | --- |
| `400` | `INVALID_JSON` | 请求体为空、UTF-8 非法或 JSON 解析失败 |
| `400` | `VALIDATION_ERROR` | 字段缺失/类型或格式非法/时长口径矛盾/非法 URL/游标或查询参数非法 |
| `400` | `BATCH_TOO_LARGE` | 单批超过 200 条 |
| `400` | `DUPLICATE_ID_IN_BATCH` | 同一批请求包含重复 `id` |
| `400` | `ID_MISMATCH` | `PUT` 请求体 `id` 与 URL 路径 `:id` 不一致 |
| `401` | `UNAUTHORIZED` | 缺失/错误的 Bearer Token，或在 URL query 参数中传递密钥 |
| `403` | `HTTPS_REQUIRED` | 非 HTTPS 调用写入接口 |
| `404` | `NOT_FOUND` | 接口路径或事件 ID 不存在 |
| `405` | `METHOD_NOT_ALLOWED` | HTTP 方法不支持 |
| `413` | `PAYLOAD_TOO_LARGE` | 请求体超过 1 MiB |
| `415` | `INVALID_CONTENT_TYPE` | `Content-Type` 的 media type 不是精确的 `application/json` |
| `503` | `INGEST_NOT_CONFIGURED` | 服务端尚未设置有效 `INGEST_API_KEY` |
| `500` | `INTERNAL_ERROR` | 服务端内部错误（不泄漏密钥/堆栈） |

---

## 6. 写完再读回验证流程（隔离环境）

默认指向 `http://127.0.0.1:8787`，每次生成唯一测试 ID 并逐步断言响应；默认**不自动删除**共享环境数据，仅在独立测试环境显式设置 `VERIFY_CLEANUP=1` 时清理本次创建且读回一致的记录。

### Node.js（`fetch`，18+）

```javascript
import crypto from "node:crypto";

const BASE = process.env.BASE_URL || "http://127.0.0.1:8787";
const parsedBase = new URL(BASE);
const isLocal = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(parsedBase.hostname);
if (parsedBase.protocol !== "https:" && !(parsedBase.protocol === "http:" && isLocal)) {
  throw new Error("非本地环境必须使用 HTTPS BASE_URL");
}

const API_KEY = process.env.INGEST_API_KEY;
if (!API_KEY) throw new Error("请通过环境变量提供 INGEST_API_KEY");

const testId = `verify-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
const expectedService = "示例服务（验证用）";
const headers = {
  Authorization: `Bearer ${API_KEY}`,
  "Content-Type": "application/json"
};

const batch = {
  incidents: [
    {
      id: testId,
      service: expectedService,
      provider: "ExampleCloud",
      category: "云与网络",
      started_at: "2026-12-19T12:00:00Z",
      recovery_status: "resolved",
      duration_basis: "actual",
      actual_duration_minutes: 15,
      actual_duration_text: "15 分钟",
      affected_regions: ["全球"],
      impact_summary: "验证写入、幂等与读回。",
      root_cause_status: "unknown",
      sources: [{ label: "状态页", url: "https://example.com/status", type: "status_page" }]
    }
  ]
};

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// 1. 首次写入（expect 200, inserted: 1）
const r1 = await fetch(`${BASE}/api/incidents`, { method: "POST", headers, body: JSON.stringify(batch) });
const j1 = await r1.json();
assert(r1.ok && j1.ok && j1.summary?.inserted === 1, `Step 1 failed: ${r1.status} ${JSON.stringify(j1)}`);

// 2. 重复提交（expect unchanged: 1, revision 未递增）
const r2 = await fetch(`${BASE}/api/incidents`, { method: "POST", headers, body: JSON.stringify(batch) });
const j2 = await r2.json();
assert(
  r2.ok && j2.ok && j2.summary?.unchanged === 1 && j2.revision === j1.revision,
  `Step 2 failed: ${r2.status} ${JSON.stringify(j2)}`
);

// 3. 读回校验（公开接口，无需鉴权）
const r3 = await fetch(`${BASE}/api/incidents/${encodeURIComponent(testId)}`);
const j3 = await r3.json();
assert(
  r3.ok && j3.ok && j3.incident?.id === testId && j3.incident?.service === expectedService,
  `Step 3 failed: ${r3.status} ${JSON.stringify(j3)}`
);

console.log("Verified OK:", { id: testId, revision: j1.revision });

// 4. 仅在明确指定 VERIFY_CLEANUP=1 且确认是本次新建且内容未被替换时删除
if (process.env.VERIFY_CLEANUP === "1" && j3.incident?.updated_at === j1.results?.[0]?.updated_at) {
  const r4 = await fetch(`${BASE}/api/incidents/${encodeURIComponent(testId)}`, { method: "DELETE", headers });
  const j4 = await r4.json();
  assert(r4.ok && j4.ok && j4.deleted === true, `Step 4 failed: ${r4.status} ${JSON.stringify(j4)}`);
  console.log("Cleaned up:", testId);
}
```
