# 快手去水印解析下载站

粘贴快手分享链接，一键解析并下载无水印视频。移动端优先设计，点「下载视频」会弹出下载提示框，下载完成后一键保存到相册/本地。

## 结构
- `index.html` — 前端单页（与抖音解析站同一套界面，强调色是快手橙）
- `jiexi.css` — 界面样式
- `fonts/` — 标题衬线子集，和数字用的等宽字体
- `_worker.js` — Cloudflare Pages Worker：解析、下载代理、反馈、频控

## 解析通道
1. RedFoxHub `/story/api/parseWork/videoDownload/kuaishou`（需环境变量 `REDFOX_API_KEY`，与其他解析站共用同一个 key）
2. 兜底：快手分享页 HTML 提取（srcNoMark / mainMvUrls），无需 key

## Cloudflare Pages 部署要点
- 框架预设选 None，构建命令为 `node build-pages.mjs`，输出目录为 `dist`。构建保留 `_worker.js` 和 `_headers`，排除测试、夹具和工程文档。
- 付费解析使用 REDFOX_API_KEY。人机验证使用 TURNSTILE_SITE_KEY 和 TURNSTILE_SECRET_KEY。未配置密钥时默认拒绝解析，只有明确设置 TURNSTILE_DISABLED=1 才允许停用验证。
- 必须绑定 D1 数据库 PARSE_DB，并初始化 rate_counter、blocklist 和 parse_log。缺失绑定、可信 IP 或计数服务超时会返回 HTTP 503。
- 可选绑定：KV 命名空间绑为 `FEEDBACK_KV`（可与其他站共用，用于反馈和统计）。解析额度由 D1 的 `PARSE_DB` 按网络计数，北京时间每日 30 次成功解析，尝试间隔 60 秒。
