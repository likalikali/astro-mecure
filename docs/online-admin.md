# 在线内容后台：即时发布与 R2 图床

入口：https://blog.anriri.pp.ua/admin/ 。管理员密码与入口保持不变。

## 日常写作与生命周期管理

- **六态生命周期**：新文章、未发布草稿、定时发布、已发布、已发布 · 待更新、回收站。
- **草稿与工作副本**：新文章使用“暂存草稿 / 定时发布 / 发布文章”；已发布内容使用“暂存修改 / 发布更新”。暂存修改不会影响公网展示，发布成功后访客刷新即看到更新，无需重新构建。
- **定时发布**：为草稿设定未来的北京时间（支持 +1 小时 / 明天 09:00 / 明天 20:00 快捷预设），到达时间点后 SSR 自动公开发布，无需配置定时任务。随时可调整排期、立即发布或取消排期退回草稿。
- **回收站闭环**：删除文章时先软删除并移入“回收站”（同时从公网下线）。在左侧状态筛选切至“回收站”可查看已删文章，支持“恢复为草稿”或二次确认后“彻底删除”。
- **历史版本**：已入库内容右上角提供“历史版本”入口，可查看数据库自动记录的历次快照并一键载入编辑区核对回滚。
- **实时预览**：支持“编辑 / 分屏 / 预览”三视图切换，预览直接调用与线上一致的安全 Markdown 渲染器。
- **元数据完善**：支持封面图（含卡片样式 `plain / material / full / blur`）、自定义链接 `permalink`、已有分类/标签一键点选补全、文章访问密码保护（折叠于高级设置）与实时字数/阅读时长统计。
- **本地防丢**：未暂存的修改自动在本地浏览器缓存恢复稿，意外关闭后重开可一键找回。

## 直接粘贴图片上传至 Cloudflare R2

不再需要手动打开 Cloudflare R2 控制台上传图片并手写链接：

- **正文粘贴（Ctrl / ⌘ + V）**：截图或复制图片后直接在正文编辑框粘贴，光标处会立即插入上传占位符，上传完成后自动精准替换为 R2 公网 Markdown 图片链接，上传期间可继续打字。
- **拖拽与按钮上传**：支持直接把本地图片拖入正文编辑区，或点击工具栏“🖼 插入图片”按钮批量选择上传。
- **封面图直传**：封面图区域同样支持直接粘贴截图、拖入图片或点击“上传封面”，上传后实时展示缩略图。
- **自动压缩与安全校验**：支持 PNG / JPEG / WebP / GIF（拒绝 SVG / AVIF 与伪装文件头）。超过 2.4MB 的非 GIF 图片会在浏览器端自动无感缩放压缩（最大边 2400px），单张服务端上限 4MB（适配 Vercel Serverless 平台限制）。

## 部署环境变量配置

Vercel Production 保留原有鉴权与数据库变量：

- `BLOG_ADMIN_PASSWORD_HASH`、`BLOG_SESSION_SECRET`
- `BLOG_DATABASE_URL`、`BLOG_DATABASE_SECRET`

**新增 Cloudflare R2 图床环境变量**（在 Vercel → Project Settings → Environment Variables 中配置后重新部署即可生效）：

- `R2_ACCOUNT_ID`：Cloudflare Account ID（自动拼接 `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`；也可直接设置 `R2_ENDPOINT`）
- `R2_ACCESS_KEY_ID`：R2 API Token 的 Access Key ID（在 Cloudflare Dashboard → R2 → Manage R2 API Tokens 创建，仅需授予目标 Bucket 的 Object Read & Write 权限）
- `R2_SECRET_ACCESS_KEY`：R2 API Token 的 Secret Access Key
- `R2_BUCKET_NAME`：R2 存储桶名称
- `R2_PUBLIC_URL`：该 R2 存储桶绑定的公开访问域名（例如 `https://img.anriri.pp.ua` 或 `https://pub-xxxx.r2.dev`，末尾不带斜杠）
- `R2_KEY_PREFIX`（可选，默认 `blog`）：对象存储前缀，上传文件会自动归档为 `<prefix>/<YYYY>/<MM>/<slug>-<stem>-<timestamp>-<rand>.<ext>`

> 说明：上传走服务端 `/api/admin-upload` 使用 Node 原生 AWS SigV4 签名直连 R2 S3 API，**无需给 R2 存储桶配置浏览器 CORS 规则**，且能在写入前完成魔数安全校验。后台顶部状态胶囊会实时显示 R2 图床是否就绪；若尚未配置，点击状态胶囊可查看缺失变量提示。

## 数据和备份

- 内容保存在 Supabase 的 `astro-mecure` 项目（`blog_documents` 与 `blog_document_versions`）。本次升级**无需任何数据库表结构变更**。
- 导出备份：`node --env-file=.env.database.local scripts/export-content-database.mjs`，文件写入 Git 忽略的 `_drafts/database-backups/`。

## 检查与验证

- `npm run build`：运行安全校验、日期逻辑、生命周期状态机、R2 签名与上传校验、Markdown 渲染测试及完整 Astro + Vercel 构建。
- `node --env-file=.env.database.local --env-file=.env.admin.local node_modules/astro/astro.js dev --host 127.0.0.1 --port 5190`：本地启动动态站点（本地调试 `/admin` 若需测试写接口，可额外设置 `BLOG_ADMIN_ORIGIN=http://127.0.0.1:5190`）。

## 写作快捷键

正文编辑框支持 `Ctrl/⌘+B` 加粗、`Ctrl/⌘+I` 斜体、`Ctrl/⌘+K` 链接、`Ctrl/⌘+反引号` 行内代码、`Ctrl/⌘+Shift+X` 删除线、`Ctrl/⌘+V` 粘贴图片直传 R2、`Ctrl/⌘+Z` 撤销、`Ctrl/⌘+S` 暂存（已排期文章则为保存排期修改）。工具栏亦提供二级标题、引用块、代码块与图片上传按钮。
