# 域名切换与回滚说明（downtime.9ba.in）

## 当前状态（已完成切换上线）

- **正式域名**：`https://downtime.9ba.in` 已绑定为 Cloudflare Worker **`downtime-9ba-in`** 的 Custom Domain（配置见 `wrangler.jsonc` 中的 `routes`）。
- **Workers 备用/预览地址**：`https://downtime-9ba-in.blotch-decrees-3p.workers.dev`
- **旧站记录已移除**：原指向 `custom-domains.chatgpt.site` 的 CNAME（原记录 ID：`90debf4239838894943bf74a7c6fdd01`）已删除。

---

## 交给供应商前的必做步骤

设置 / 轮换正式写入密钥 `INGEST_API_KEY`（≥16 字符）：

```bash
~/.local/bin/credport cf run downtime.9ba.in -- npx wrangler secret put INGEST_API_KEY
```

> 也可在 Cloudflare Dashboard → **Workers & Pages** → **`downtime-9ba-in`** → **Settings** → **Variables and Secrets** 中添加或轮换 `INGEST_API_KEY`（类型选 **Secret**）。

供应商写入地址：`https://downtime.9ba.in/api/incidents`（完整规范见 `docs/API.md` 或 `https://downtime.9ba.in/docs/`）。

---

## 切换后验证

1. 健康检查与数据条数：
   `https://downtime.9ba.in/api/health`
2. 首页与筛选：
   `https://downtime.9ba.in/`
3. 在线接口文档（页面会自动将基准地址显示为 `https://downtime.9ba.in`）：
   `https://downtime.9ba.in/docs/`

---

## 回滚步骤（如需切回旧站）

1. 在 Cloudflare Dashboard → Worker **`downtime-9ba-in`** → **Settings** → **Domains & Routes** 中移除 `downtime.9ba.in`（同时移除 `wrangler.jsonc` 中的 `routes`）。
2. 在 Zone **`9ba.in`** → **DNS** → **Records** 重新添加：
   - 类型：`CNAME`
   - 名称：`downtime`
   - 目标：`custom-domains.chatgpt.site`
   - Proxy status：**DNS only**（关闭小黄云）
