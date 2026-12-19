# 域名切换步骤（downtime.9ba.in）

当前状态：
- **新站**已部署至 Cloudflare Workers 临时预览地址：
  `https://downtime-9ba-in.blotch-decrees-3p.workers.dev`
- **旧站**的 DNS 记录保持未改动，可继续访问：
  - 记录 ID：`90debf4239838894943bf74a7c6fdd01`
  - 类型：`CNAME`
  - 名称：`downtime.9ba.in`
  - 内容：`custom-domains.chatgpt.site`
  - 代理状态：`proxied: false`（DNS only）

> **建议切换顺序**：先设置正式 `INGEST_API_KEY` → 让供应商通过临时预览地址写入历史数据并在预览页面验收 → 再执行下面的域名切换步骤。

---

## 切换前检查

1. **设置 / 轮换正式写入密钥**（给供应商之前务必执行）：
   ```bash
   ~/.local/bin/credport cf run downtime.9ba.in -- npx wrangler secret put INGEST_API_KEY
   ```
   > 也可以在 Cloudflare Dashboard → **Workers & Pages** → **downtime-9ba-in** → **Settings** → **Variables and Secrets** 中添加或轮换 `INGEST_API_KEY`（类型选 **Secret**）。
2. **确认数据已写入并核对数量**：
   ```bash
   node -e "fetch('https://downtime-9ba-in.blotch-decrees-3p.workers.dev/api/health').then(r=>r.json()).then(console.log)"
   ```

---

## 方式 A：Cloudflare Dashboard（推荐，最直观）

1. 登录 Cloudflare Dashboard，进入 Zone **`9ba.in`** → **DNS** → **Records**。
2. 找到旧记录 `downtime`（`CNAME` → `custom-domains.chatgpt.site`），点击 **Delete** 删除（Custom Domain 绑定要求同名 CNAME 先移除）。
3. 进入左侧 **Workers & Pages** → 选择 Worker **`downtime-9ba-in`**。
4. 打开 **Settings** → **Domains & Routes** → 点击 **Add** → 选择 **Custom Domain**。
5. 输入 **`downtime.9ba.in`**，点击 **Add domain**。
6. Cloudflare 会自动创建 Worker 域名记录并签发 SSL 证书（通常 30 秒–2 分钟内生效）。

---

## 方式 B：命令行切换（CredPort + Wrangler）

1. 先删除旧的 `CNAME` 记录（ID: `90debf4239838894943bf74a7c6fdd01`）：
   ```bash
   ~/.local/bin/credport cf api downtime.9ba.in DELETE /zones/20b39eae668ec57899afd837352e7943/dns_records/90debf4239838894943bf74a7c6fdd01
   ```
2. 在 `wrangler.jsonc` 中添加 Custom Domain `routes`：
   ```jsonc
   "routes": [
     {
       "pattern": "downtime.9ba.in",
       "custom_domain": true
     }
   ]
   ```
3. 重新部署 Worker 绑定域名：
   ```bash
   ~/.local/bin/credport cf run downtime.9ba.in -- npx wrangler deploy
   ```
4. 将 `wrangler.jsonc` 的改动提交并推送到 GitHub。

---

## 切换后验证

1. 验证健康检查与数据条数：
   `https://downtime.9ba.in/api/health`
2. 验证首页与筛选：
   `https://downtime.9ba.in/`
3. 验证在线接口文档（页面会自动把示例中的基准地址显示为 `https://downtime.9ba.in`）：
   `https://downtime.9ba.in/docs/`
4. 通知供应商将写入接口地址更新为 `https://downtime.9ba.in/api/incidents`。

---

## 回滚步骤（如需切回旧站）

1. 在 Cloudflare Dashboard → Worker **`downtime-9ba-in`** → **Settings** → **Domains & Routes** 中移除 `downtime.9ba.in`。
2. 在 Zone **`9ba.in`** → **DNS** → **Records** 重新添加：
   - 类型：`CNAME`
   - 名称：`downtime`
   - 目标：`custom-domains.chatgpt.site`
   - Proxy status：**DNS only**（关闭小黄云）
