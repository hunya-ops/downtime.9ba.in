# 全球服务中断时间线（downtime.9ba.in）

公开免登录的全球知名在线服务中断时间线，基于 **Cloudflare Workers + Cloudflare D1** 构建。

## 核心特性

- **零登录访问，移动端与桌面端自适应**：支持深色/浅色主题与 UTC / 本地时间切换。
- **严谨的数据口径**：严格区分 `实际影响时长` 与 `公告跨度`，未披露即明确标注 `未知`。
- **上游故障合并去重**：同一起经确认的上游故障将受波及的下游服务嵌套展示（`downstream_impacts`），总计只算 1 起；按服务商筛选时同时匹配主服务商和下游服务商。
- **即时更新无需重新部署**：数据保存在 Cloudflare D1，外部助手通过鉴权后的 HTTPS 写入接口批量新增或按稳定事件 `id` 幂等更新。
- **完整搜索与筛选**：按开始时间倒序，支持关键词、年份、服务商、类别、恢复状态、时长口径及“仅看上游合并”筛选，条件同步至 URL 便于分享。
- **内置在线接口文档**：访问 `/docs/` 即可查看并一键复制示例请求与校验流程。

## 目录结构

```text
migrations/
  0001_init.sql            # 初始 D1 表结构与索引
  0002_schema_hardening.sql # 精度列与 incident_providers 索引表及触发器
src/
  index.ts                 # Worker 路由与 API 入口
  auth.ts                  # HTTPS / Bearer Token 常量时间鉴权
  validation.ts            # 字段校验、日期规范化与 SHA-256 幂等哈希
  db.ts                    # D1 查询、过滤、批量幂等 Upsert 与删除
  types.ts                 # 类型与枚举定义
public/
  index.html               # 时间线主页
  app.js                   # 纯 DOM 安全渲染的前端逻辑
  styles.css               # 响应式样式与明暗主题
  docs/index.html          # 在线接口文档页
  docs.js                  # 动态域名替换与复制交互
test/                      # 单元与前端测试（node:sqlite）
  integration/             # 本地 Miniflare/workerd 真实 D1 与静态资源集成测试
docs/
  API.md                   # Markdown 版 API 文档
  DOMAIN-CUTOVER.md        # downtime.9ba.in 域名切换步骤
```

## 本地开发与测试

需要 Node.js 22.5+（单元测试使用内置 `node:sqlite`）。

```bash
npm install
npm run typecheck
npm test
npm run test:miniflare

# 初始化本地 D1 并启动本地预览
npm run db:migrate:local
npm run dev
```

本地调试写入接口时，可在 `.dev.vars`（已被 `.gitignore` 忽略）中配置：

```text
INGEST_API_KEY=your-local-dev-secret-at-least-16-chars
```

## Cloudflare 部署与密钥管理

### 自动部署（推荐，当前线上方式）

本项目已在 Cloudflare 中关联 GitHub 仓库，仓库代码更新后会自动触发构建并部署 Worker：

- **常规发布**：完成本地修改并通过 `npm run typecheck`、`npm test`、`npm run test:miniflare` 验证后，直接提交并推送到 GitHub 即可自动上线，无需手动执行 `wrangler deploy`。
- **D1 数据库迁移注意**：默认 Git 自动部署通常仅执行 Worker 部署，不会自动应用 `migrations/` 下新增的远程 SQL 迁移（除非已在 Cloudflare 部署命令中显式包含迁移命令）。涉及表结构变更时，请先执行远程 D1 迁移，或确认自动部署命令已涵盖迁移步骤。

### 远程 D1 迁移、密钥管理与手动部署

需要执行远程 D1 迁移、设置/轮换密钥，或临时手动部署时，可通过 CredPort（或已登录的 `wrangler`）执行：

```bash
# 1) 应用远程 D1 迁移（新增 migrations/*.sql 时执行）
~/.local/bin/credport cf run downtime.9ba.in -- npx wrangler d1 migrations apply downtime-9ba-in --remote

# 2) 设置/轮换写入密钥（交互输入，不进仓库与日志）
~/.local/bin/credport cf run downtime.9ba.in -- npx wrangler secret put INGEST_API_KEY

# 3) 手动部署 Worker（一般仅在排查或应急时使用；常规更新直接推送 GitHub 即可）
~/.local/bin/credport cf run downtime.9ba.in -- npx wrangler deploy
```

## 相关文档

- [API 接口文档](./docs/API.md)
- [域名切换步骤（downtime.9ba.in）](./docs/DOMAIN-CUTOVER.md)
