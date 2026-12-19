# API 文档 · 全球服务中断时间线（downtime.9ba.in）

接口版本：`v1.0`  
存储层：Cloudflare D1（**数据更新即时生效，无需重新部署网站**）  
在线文档：`<BASE_URL>/docs/`

- 临时预览地址：`https://downtime-9ba-in.blotch-decrees-3p.workers.dev`
- 目标正式域名：`https://downtime.9ba.in`（完成数据导入并切换 DNS 后生效）

---

## 1. 鉴权方式与安全规范

- 所有**读取**接口（`GET /api/health`、`GET /api/meta`、`GET /api/incidents`、`GET /api/incidents/:id`）**公开免登录**，响应头包含 `Cache-Control: no-store`。
- 所有**写入与删除**接口（`POST /api/incidents`、`PUT /api/incidents/:id`、`DELETE /api/incidents/:id`）必须满足：
  1. 使用 **HTTPS**（本地调试允许 `http://localhost` / `http://127.0.0.1`）。
  2. 请求头携带 `Authorization: Bearer <YOUR_INGEST_API_KEY>`。
  3. **禁止**通过 URL 查询参数传递密钥（出现 `?api_key=` / `?token=` / `?key=` / `?secret=` 会直接返回 `401`）。
- 服务端使用 SHA-256 哈希后的定长字节常量时间比较校验密钥，不记录明文密钥或 `Authorization` 头。
- 密钥通过 Cloudflare Workers Secret `INGEST_API_KEY` 配置（长度至少 16 位），**绝不写入仓库、前端代码或日志**。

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
curl -sS "https://downtime-9ba-in.blotch-decrees-3p.workers.dev/api/health"
```

### 2.2 统计与筛选项：`GET /api/meta`

返回全局统计卡片数值（`stats`）、可用筛选选项及计数（`filters`），以及推荐类别列表（`recommended_categories`）。

```bash
curl -sS "https://downtime-9ba-in.blotch-decrees-3p.workers.dev/api/meta"
```

### 2.3 列表查询：`GET /api/incidents`

固定按 `started_at DESC, id DESC` 倒序返回，响应同时附带全局 `meta`（统计与筛选项计数）。

| 参数 | 类型 / 取值 | 说明 |
| --- | --- | --- |
| `q` | `string` | 关键词搜索（空格分词 AND 匹配，最多 8 个词，覆盖服务、厂商、地区、功能、根因、下游波及、来源标签、事件 ID） |
| `year` | `integer` (2024–2100) | 按 UTC 开始年份筛选 |
| `provider` | `string` | 按服务商筛选；同时匹配主服务商与 `downstream_impacts[].provider`（合并事故仍只计 1 起） |
| `category` | `string` | 按类别精确筛选 |
| `status` | `resolved \| partial \| ongoing \| unknown` | 按恢复状态筛选 |
| `duration_basis` | `actual \| announcement_span \| both \| unknown` | `actual` 匹配 `actual` 与 `both`；`announcement_span` 匹配 `announcement_span` 与 `both`；`both` / `unknown` 精确匹配 |
| `merged_only` | `1 \| true` | 仅返回含下游波及的合并上游事故 |
| `limit` | `integer` (1–500，默认 `100`) | 单页条数 |
| `offset` | `integer` (>= 0，默认 `0`) | 偏移量 |

```bash
curl -sS "https://downtime-9ba-in.blotch-decrees-3p.workers.dev/api/incidents?year=2025&provider=OpenAI&limit=50"
```

### 2.4 单条查询：`GET /api/incidents/:id`

```bash
curl -sS "https://downtime-9ba-in.blotch-decrees-3p.workers.dev/api/incidents/base-006"
```

不存在时返回 `404` / `NOT_FOUND`。

---

## 3. 写入与删除接口

### 3.1 批量幂等写入 / 更新：`POST /api/incidents`

- 单批支持 **1–200 条**，请求体上限 **1 MiB**。
- 支持两种请求体格式：
  - 批量：`{ "incidents": [ { ... }, { ... } ] }`
  - 单条：`{ "id": "...", ... }`
- **整批原子校验**：任一条校验失败或批内存在重复 `id`，整批拒绝写入（`400`）。
- **幂等去重**：服务端对规范化后的记录计算 SHA-256 `content_hash`：
  - 不存在 → `inserted`
  - 已存在且内容不同 → `updated`（保留原 `created_at`）
  - 已存在且内容完全相同 → `unchanged`（不写库、不增加 `revision`）

```bash
export BASE_URL="https://downtime-9ba-in.blotch-decrees-3p.workers.dev"
export INGEST_API_KEY="<YOUR_INGEST_API_KEY>"

curl -sS -X POST "$BASE_URL/api/incidents" \
  -H "Authorization: Bearer $INGEST_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "incidents": [
      {
        "id": "base-006",
        "service": "Cloudflare；下游 ChatGPT 网页等",
        "provider": "Cloudflare",
        "category": "云与网络",
        "started_at": "2025-11-18T11:20:00Z",
        "started_at_precision": "minute",
        "ended_at": "2025-11-18T17:06:00Z",
        "recovery_status": "resolved",
        "duration_basis": "both",
        "actual_duration_minutes": 190,
        "actual_duration_text": "核心流量大体恢复 3 小时 10 分",
        "announcement_span_minutes": 346,
        "announcement_span_text": "完全恢复结案 5 小时 46 分",
        "duration_note": "区分核心流量恢复与完全结案时间。",
        "affected_regions": ["全球"],
        "affected_features": ["HTTP 代理", "Bot Management", "ChatGPT 网页端"],
        "impact_summary": "配置生成异常引发边缘故障；同一起上游故障合并展示。",
        "root_cause": "Bot Management 特征配置文件大小异常触发软件缺陷。",
        "root_cause_status": "confirmed",
        "upstream_note": "OpenAI 网页端受 Cloudflare 上游波及，合并为 1 起。",
        "downstream_impacts": [
          {
            "service": "ChatGPT 网页端 / 开发者平台 / Sora 网页端",
            "provider": "OpenAI",
            "duration_basis": "actual",
            "duration_minutes": 190,
            "duration_text": "约 3 小时 10 分",
            "affected_scope": "网页端受影响，移动端及 API 未受影响",
            "source_label": "OpenAI 复盘",
            "source_url": "https://status.openai.com/incidents/01KABE2437NJYKBFHT22SD3H92/write-up"
          }
        ],
        "sources": [
          {
            "label": "Cloudflare 复盘",
            "url": "https://blog.cloudflare.com/18-november-2025-outage/",
            "type": "official_postmortem"
          }
        ],
        "verified_at": "2026-12-19"
      }
    ]
  }'
```

### 3.2 单条新增 / 更新：`PUT /api/incidents/:id`

- 不存在 → `201`（`action: "inserted"`）
- 已存在并变更 → `200`（`action: "updated"`）
- 已存在且无变化 → `200`（`action: "unchanged"`）
- 若请求体包含 `id`，必须与路径 `:id` 一致，否则返回 `400 ID_MISMATCH`。

### 3.3 删除单条：`DELETE /api/incidents/:id`

成功返回 `200`（`{ "ok": true, "deleted": true, "id": "...", "revision": N }`）；不存在返回 `404`。

---

## 4. 字段格式与枚举规范

| 字段 | 必填 | 类型 / 约束 |
| --- | --- | --- |
| `id` | 是 | 稳定 ID，正则 `^[A-Za-z0-9][A-Za-z0-9._:-]{1,95}$`（例如原站 `base-001`） |
| `service` | 是 | 1–160 字符 |
| `provider` | 是 | 主服务商名称，1–80 字符 |
| `category` | 是 | 1–40 字符；推荐：`云与网络`、`AI`、`办公与通信`、`开发与 SaaS`、`支付`、`社交与内容`、`其他` |
| `started_at` | 是 | `YYYY-MM-DD` 或带时区 ISO 8601（如 `2025-11-18T11:20:00Z`），年份 `2024–2100`，统一存 UTC |
| `started_at_precision` | 否 | `minute \| hour \| day \| approximate \| first_report \| unknown`（省略时按格式自动推断） |
| `started_at_label` | 否 | 显示补充标签（≤80 字符，如 `2025-10-29 至 30`、`2026-03-01 起`） |
| `ended_at` | 否 | ISO 8601 日期/时间，不得早于 `started_at` |
| `recovery_status` | 是 | `resolved \| partial \| ongoing \| unknown` |
| `duration_basis` | 是 | `actual` / `announcement_span` / `both` / `unknown` |
| `actual_duration_minutes` | 视口径 | 非负整数（0–5,256,000） |
| `actual_duration_text` | 视口径 | ≤160 字符；`duration_basis` 为 `actual` 或 `both` 时至少提供 `minutes` 或 `text` 之一 |
| `announcement_span_minutes` | 视口径 | 非负整数（0–5,256,000） |
| `announcement_span_text` | 视口径 | ≤160 字符；`duration_basis` 为 `announcement_span` 或 `both` 时至少提供 `minutes` 或 `text` 之一 |
| `duration_note` | 否 | ≤400 字符 |
| `affected_regions` | 否 | 字符串数组，最多 30 项 |
| `affected_features` | 否 | 字符串数组，最多 30 项 |
| `impact_summary` | 否 | ≤600 字符 |
| `root_cause` | 否 | ≤800 字符；未知传 `null` |
| `root_cause_status` | 否 | `confirmed \| preliminary \| unknown`（省略时若 `root_cause` 非空默认为 `confirmed`，否则 `unknown`） |
| `upstream_note` | 否 | 上游归属说明，≤400 字符 |
| `downstream_impacts` | 否 | 最多 50 项：`service`（必填）、`provider`、`duration_basis`（`actual \| announcement_span \| unknown`）、`duration_minutes`、`duration_text`、`affected_scope`、`source_label`、`source_url`（仅允许 `http://` / `https://`） |
| `sources` | 是 | 1–10 项：`label`（必填，≤120）、`url`（必填，仅 `http://` / `https://`）、`type`（`official_postmortem \| status_page \| media \| third_party`） |
| `verified_at` | 否 | 核实日期/时间（ISO 8601） |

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
      { "index": 0, "id": "base-001", "field": "sources", "message": "Required non-empty array of source objects (1 to 10 items)." }
    ]
  }
}
```

| HTTP | `error.code` | 含义 |
| --- | --- | --- |
| `400` | `INVALID_JSON` | 请求体为空或 JSON 解析失败 |
| `400` | `VALIDATION_ERROR` | 字段缺失/格式非法/时长口径不一致/非法 URL |
| `400` | `BATCH_TOO_LARGE` | 单批超过 200 条 |
| `400` | `DUPLICATE_ID_IN_BATCH` | 同一批请求包含重复 `id` |
| `400` | `ID_MISMATCH` | `PUT` 请求体 `id` 与 URL 路径 `:id` 不一致 |
| `401` | `UNAUTHORIZED` | 缺失/错误的 Bearer Token，或在 URL query 参数中传递密钥 |
| `403` | `HTTPS_REQUIRED` | 非 HTTPS 调用写入接口 |
| `404` | `NOT_FOUND` | 接口路径或事件 ID 不存在 |
| `405` | `METHOD_NOT_ALLOWED` | HTTP 方法不支持 |
| `413` | `PAYLOAD_TOO_LARGE` | 请求体超过 1 MiB |
| `415` | `INVALID_CONTENT_TYPE` | `Content-Type` 非 `application/json` |
| `503` | `INGEST_NOT_CONFIGURED` | 服务端尚未设置有效 `INGEST_API_KEY` |
| `500` | `INTERNAL_ERROR` | 服务端内部错误（不泄漏密钥/堆栈） |

---

## 6. 写完再读回验证流程

### Node.js（`fetch`，18+）

```javascript
const BASE = "https://downtime-9ba-in.blotch-decrees-3p.workers.dev";
const API_KEY = process.env.INGEST_API_KEY;
if (!API_KEY) throw new Error("Missing INGEST_API_KEY");

const headers = {
  Authorization: `Bearer ${API_KEY}`,
  "Content-Type": "application/json"
};

const batch = {
  incidents: [
    {
      id: "verify-demo-001",
      service: "示例服务",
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

// 1. 首次写入（expect inserted: 1）
const r1 = await fetch(`${BASE}/api/incidents`, { method: "POST", headers, body: JSON.stringify(batch) });
console.log("write:", r1.status, await r1.json());

// 2. 重复提交（expect inserted: 0, updated: 0, unchanged: 1）
const r2 = await fetch(`${BASE}/api/incidents`, { method: "POST", headers, body: JSON.stringify(batch) });
console.log("idempotent:", r2.status, await r2.json());

// 3. 读回校验（公开接口，无需鉴权）
const r3 = await fetch(`${BASE}/api/incidents/verify-demo-001`);
console.log("read:", r3.status, await r3.json());

// 4. 清理测试记录
const r4 = await fetch(`${BASE}/api/incidents/verify-demo-001`, { method: "DELETE", headers });
console.log("cleanup:", r4.status, await r4.json());
```

### Python 3

```python
import os, json, urllib.request

BASE = "https://downtime-9ba-in.blotch-decrees-3p.workers.dev"
API_KEY = os.environ["INGEST_API_KEY"]

def req(method, path, payload=None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Content-Type": "application/json"}
    if method != "GET":
        headers["Authorization"] = f"Bearer {API_KEY}"
    r = urllib.request.Request(BASE + path, data=data, headers=headers, method=method)
    with urllib.request.urlopen(r) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))

print("health:", req("GET", "/api/health"))
```
