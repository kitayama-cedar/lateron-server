# Folinel Server

Folinel 提供账号登录、会员兑换、阅读内容同步、Pro+ 官方 AI 问答和向量检索。Bun / Elysia API 和 React 管理后台共用一个发布版本；原生客户端、网页版与浏览器插件统一使用同一套 Bun / SQLite 私人内容库，不再部署独立 Dart 同步服务。

不再使用 Turso、设备绑定、登录台数限制或设备／会话管理界面。保留基础登录、退出、扫码授权和账号安全撤销。客户端 ZIP 导入／导出及自动备份已经移除；旧 `/var/lib/folinel-crdt` 数据不自动删除或迁入统一内容库。

## 开发与验证

```bash
bun install --frozen-lockfile
bun run dev
bun run dev:admin
bun run typecheck
bun run lint
bun run test
bun run api:generate
bun run build
bash deploy/tests/test-release-guards.sh
python3 -m unittest discover -s deploy/tests
```

API 使用 Bun 1.4.4；生产构建与运行不需要 Dart。测试创建临时统一 SQLite 库，不使用真实账号、业务数据或邮件服务。

## 所有客户端统一同步

原生客户端、`lateron-web` 与 `lateron-extension` 均使用 `/api/v1/account/library/sync/`，只调用 Bun API。沿用本人账号登录，内容按登录用户隔离，所有新正文均为私人正文，不做跨账号公开正文共享。统一内容库与账号数据保存在同一个 SQLite 文件中，沿用 `0021_browser_library` 的表名，不代表浏览器专属内容源。已有账号库需停服后显式升级，不能重新初始化；正常部署通过下文 `existing` 流程处理。客户端与 API 须配套更新，Caddy 普通 `/api/*` 规则统一转发到 Bun。

- 所有请求带本人 `Authorization: Bearer …`。`GET access` 返回本人 `ownerId` 与 `libraryId`；其余接口要求 `x-folinel-sync-version: 1`。JSON 成功结果放在 `data` 下。
- `POST body/put` 上传私人 Markdown 和 `p1:` 哈希，`POST exchange` 用 `{operation}` 收藏、更新、删除或编辑文章、标注、阅读位置、分类及已完成问答。`POST body/get` 只能读取本人现有文章及有效引用的正文，暂存但未发布的正文不能下载。上传超过 30 天且已无引用的正文分批回收；管理员身份也不允许跨账号读取私人正文。
- `POST exchange` 用 `{reader:true,version?}` 补拉。版本相同只返回版本，否则返回全库元数据，正文独立下载。离线补传保留原编辑时间（微秒），同字段旧操作被忽略；设备时钟偏差会影响顺序。这不是 CRDT 合并。
- `GET events` 建连立即发一次 `update` 唤醒补拉；事务提交后向同账号发 `update`，不携带业务数据。用 `x-folinel-sync-client` 跳过唯一匹配的发送连接。单实例进程内广播，每 25 秒复核会话并发送心跳，连接租约为 1 小时。每账号最多 16 条、全局 512 条活动 SSE，属于资源保护而非登录设备额度；连接满返回 429，不影响 HTTP 同步。

### 收藏篇数、最近删除与大库同步

Free 可保存 200 篇有效收藏，Pro 与 Pro+ 不限篇数。归档仍计一篇，同一篇刷新、编辑、分类不增加篇数。会员到期后保留全部收藏，超额时仍可读取、同步、编辑和删除。部署使用新增的显式迁移 `0023_library_trash`，走已有库的 `existing` 流程。迁移前已经删除的文章只有删除水位，无法补入回收站。

以下接口位于 `/api/v1/account/library/sync`，使用本人 Bearer 和同步版本头。

- `GET quota` 返回 `{data:{used,limit}}`，付费时 `limit` 为 null。新增或恢复将超过限额时返回 409 `LIBRARY_ARTICLE_LIMIT`。客户端应保留本地文章和待发操作，腾出名额或升级后再重试。
- 删除后立即释放名额，从服务端接受删除时起保留 30 天。`POST trash` 以 `{}` 读取第一页，后续传 `{after:next}`。每项含文章 ID `entry`、标题、删除标识 `deletion` 和过期时间 `expiresAt`（Unix 毫秒）。到期即无法恢复，维护任务分批清理存储。
- `POST exchange` 的 `operation` 新增 `restore` 和 `purge`。传 `{type,entry,deletion,time}`，原样使用列表中的删除标识，操作时间沿用微秒。恢复会重新检查名额并还原文章、批注和仍存在的分类。重新收藏回收站内同一文章也占一个名额，保留原有批注。彻底删除和自动清理均保留同步删除水位。
- `POST page` 以 `{}` 开始分批补拉，返回版本、文章、文件夹、标签、归类关系及 `next`。传 `{cursor:next}` 继续，各页的同名数组依次合并，直到 `next` 为 null 再一次性应用。409 `SNAPSHOT_CHANGED` 表示拉取期间书库变动，应丢弃暂存页并重新开始。原 `exchange` 完整读取仍可用于小库；遇到 413 `SYNC_TOO_LARGE` 须切换到分页接口。
- 可选 `POST changes` 传 `{version}`，使用已完整应用的本人书库版本。`data.reset=false` 时按 ID 覆盖 `articles`、移除 `deleted` 中的 ID，仅在返回 `collections` 时整体替换四组分类关系；这些修改和新 `version` 应同时保存，保留待上传的本地操作。重复变化按最后状态合并。每账号保留最近 1024 次变化及起始版本，版本未知、历史断档、合并超过 64 篇或存储元数据超过 8 MiB 时返回 `{data:{reset:true}}`，改用 `page` 从头读取。首次同步也用 `page`。先更新服务端，再按客户端逐步启用；现有 `exchange` 与 `page` 仍可用。
- 同步遇到 503 `SERVICE_BUSY` 时按 `Retry-After` 秒数退避，重试应保留原操作与保存时间。遇到断网、超时或 500 时先补拉核对，再决定是否重试。AI、向量等计费请求不能自动换请求号重发；核对任务结果与钱包后再处理。

已有库升级会依次应用 `0024_library_references`（回填活跃及回收站正文引用）、`0025_library_changes`（增量历史、阅读状态、文章统计）。升级需要扫描存量文章，请预留停服时间和磁盘空间。不要手工修改文章、引用或统计表。阅读位置与标记按需单独保存，在整篇编辑时合并；升级后旧版服务无法读取独立的阅读状态，不能直接切回旧代码。

## 后台文章管理

文章管理只统计统一内容库，不区分原生、网页版或插件来源。所有客户端的收藏按同一文章 ID 聚合；「收藏记录」按账号展开。今日按上海自然日和首次收藏时间计算，删除记录不计入收藏；正文对象数和占用包含暂存、待回收对象。聚合行的大小为组内最大有效正文的字节数，有任一引用缺失即标记缺失。顶部统计不随筛选变化。

- 仅提供角色权限内的只读汇总、脱敏元数据与收藏记录；记录查询写审计。阅读、划线和笔记数量只在至少三名收藏者的聚合行显示。不提供更改、删除、私人正文、笔记或批注内容查看接口；超级管理员也不能预览私人正文。
- 此功能只读取统一账号库，不配置 `ARTICLE_ADMIN_SECRET`、`ARTICLE_PUBLIC_CATALOG` 或独立同步服务的内部文章入口，不为旧原生统计启动 Dart 服务。

## 客户端接入约束

- 客户端按源站和用户隔离本机数据库，本地编辑后用 HTTP 上传操作及补拉元数据；正文按本人引用独立上传／下载。Bearer 只放请求头，不放 URL；客户端不能选其它账号的内容库。
- 所有客户端配套使用协议 v1 与同一操作／元数据定义，不再上传 CRDT 日志、版本向量或旧快照。相同文章与选区的划线共用稳定身份；想法、整篇笔记和阅读状态按保存时间处理，补传和重试不更新时间。AI 只同步已完成问答，草稿、失败内容与服务凭据不上传。
- 每个前台客户端最多保留一条 SSE，手动同步复用健康连接。通知只用于唤醒 `changes` 或 `exchange` 补拉，不能代替合并或确认正文已下载。断线或租约到期后重连并补拉；SSE 429 不影响账号及 HTTP 同步。
- 旧 `GET /api/v1/account/library/crdt-access`、`/api/v1/account/library/crdt/*`、`/api/v1/account/sync-notifications` 及其 `/stream` 均应返回 404，不保留兼容代理。旧独立内容库不迁入，新客户端不能继续调用这些路径。

## 部署

Debian / Ubuntu 单机 systemd，公网开放 TCP 80、443，不开放 Bun API 的回环端口。源码构建需要 Node.js 24 和 Bun 1.4.4；运行环境需要 Caddy、Python 3、curl，发布包自带 Bun 可执行文件。不需要 Dart SDK 或 Dart CLI bundle。部署前核对域名解析、当前发布版本与目标主机；本轮源码修改不授权操作真实服务器或数据。

上线前继续使用测试域名 `whispera.ink`。正式上线时再统一切换至 `lateron.app`，同步更新 DNS、Caddy、认证来源、插件授权地址及客户端配置。

| 域名 | 用途 |
| --- | --- |
| `whispera.ink` | 测试官网 `/srv/folinel/site`，`www` 跳转根域名 |
| `read.whispera.ink` | 网页版 `/srv/lateron/web`，同源代理账号 API 与同步 |
| `admin.whispera.ink` | 后台静态文件，同源代理 API |
| `api.whispera.ink` | Bun API、统一 HTTP 同步与 SSE |

在仓库根目录以 root 执行：

```bash
bash deploy/systemd.sh config
nano /etc/folinel/api.env
```

`config` 从公开模板生成 `/etc/folinel/api.env` 和随机认证密钥，不覆盖已有配置。显式配置 SMTP，不把真实配置提交到 Git。数据库路径固定为 `/var/lib/folinel/folinel.sqlite`，API 默认监听 `127.0.0.1:8787`。设置：

```dotenv
BETTER_AUTH_URL=https://api.whispera.ink
BETTER_AUTH_TRUSTED_ORIGINS=https://read.whispera.ink,https://admin.whispera.ink
```

首次部署执行 `bash deploy/systemd.sh new`，统一账号／内容库及其 SQLite 旁文件必须都不存在。正常更新执行 `bash deploy/systemd.sh existing`，先检查 `/var/lib/folinel/folinel.sqlite` 的文件、完整性和迁移版本，再停服复核，按需显式升级同一个库。`existing` 不创建缺失库，服务启动不建库、不迁移。不要用 `new` 或 `reset` 修复更新失败；旧 `/var/lib/folinel-crdt/library.sqlite` 不是部署前置条件。

先构建 Bun API 和后台，再停服切换。可在与目标架构匹配的 Linux 构建机运行 `bash deploy/build-release.sh /绝对路径/新发布目录`，上传完整产物后通过 `LATERON_RELEASE_DIR=/opt/lateron/releases/版本` 指定。发布标记必须为 `lateron-release-v2-bun-sync-v1`。发布包包含 Bun、配置模板、SQLite 初始化及检查脚本、单一 `lateron.service` 和运维脚本，不包含 Dart 服务、真实 `.env`、业务库、部署测试或压测产物。可在本机先运行下文的隔离代理检查。

从旧发布目录首次切换时，先将 `/opt/lateron/current` 链接到原来运行的发布版本，再将旧的 `/opt/folinel/current` 原子改指 `/opt/lateron/current`，使已有 Caddy 配置和回滚检查跟随当前版本。

协议头使用 `x-folinel-sync-version: 1`；`access` 不要求该头，其余同步接口缺少或不匹配时返回 426。Flutter、网页版、扩展与服务端须配套发布。统一内容库沿用账号库的显式迁移，不转换旧独立服务的日志、快照或正文。

仅检查 `/health` 和 SSE 不足以验证正文路由。携带协议头、不带登录凭据，向 `/api/v1/account/library/sync/body/put` POST 合法形状的 `{key,markdown}`、向 `body/get` POST `{key}`（`key` 为 `p1:` 加 64 位小写十六进制字符），两者应返回 401；空 JSON 可能先被模型校验拒绝为 422。对比本机 `127.0.0.1:8787` 与公网结果，若本机存在而公网 404，检查 Caddy 是否安装同版本配置。旧 `crdt-access`、`crdt/*` 与 `sync-notifications` 应为 404，不再检查 8790 或启动旧 bundle。

正常更新时，只有原 Bun 服务在运行、原发布包有相同统一协议标记、账号库无需升级且复检通过，切换失败才尝试恢复原链接和 `lateron.service`，并检查一个 API 健康接口；命令仍以失败退出。历史双服务包不作为自动回滚候选，旧 Dart unit 不重新启动。涉及迁移、重建或检查失败时不自动回退，需人工核对当前版本与统一库后启动兼容版本。

**开发期彻底重建：**已经确认旧数据无需保留时才执行：

```bash
FOLINEL_ALLOW_DATA_RESET=1 bash deploy/systemd.sh reset
```

它安全停止现有 Folinel 服务，删除统一账号／内容库 `/var/lib/folinel/folinel.sqlite` 及其 SQLite 旁文件，以及 `/var/backups/folinel`；不会创建备份或迁入旧内容。所有账号、会员、审计和统一阅读数据均会丢失。旧 `/var/lib/folinel-crdt` 数据始终保留，不在此清空范围；普通部署不会清空数据，本轮未授权执行重建。

首个超级管理员需在交互终端重新初始化：

```bash
(cd /opt/lateron/current/apps/api && runuser -u folinel -- ../../bun --env-file=/etc/folinel/api.env scripts/init-super-admin.ts)
```

安装同版本 Caddy 配置，在 `/etc/caddy/Caddyfile` 顶层导入 `/etc/caddy/folinel.caddy`；保留其它项目的站点：

```bash
install -m 0644 deploy/Caddyfile /etc/caddy/folinel.caddy
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
curl -fsS https://api.whispera.ink/health
curl -fsSI https://whispera.ink/
curl -fsSI https://read.whispera.ink/zh/checkout
curl -fsSI https://admin.whispera.ink/
```

只有 `lateron.service` 监听 `127.0.0.1:8787`，保存账号与统一内容数据。部署脚本先安全停止已存在的旧 `lateron-crdt.service`，新 Bun API 健康后才禁用并退役旧 unit，始终不自动检查、删除或迁入旧 `/var/lib/folinel-crdt` 数据。更新后检查单一 Bun 服务、统一同步路径和后台登录；日志不应包含 Bearer、正文或 AI 输入。

Bun 每分钟向 journald 输出一条 `sqlite_metrics` 聚合 JSON，可用 `journalctl -u lateron --since '10 min ago' -g 'sqlite_metrics' -o cat` 查看 SQLite 队列与进程指标。健康监控只检查 Caddy、Bun 与统一 SQLite 库，不再探测旧 unit／内容目录。主机资源、HTTP 错误与 WAL 告警继续工作；新 Bun SSE 使用量和写延迟采集尚未接入，旧 Dart 指标不能代表新服务负载。

按需通过 `deploy/install-maintenance.sh` 安装运维 timer 和 journald 限额；清理旧发布与异地备份脚本从当前发布目录加载。异地备份须另行配置目标及加密，不等于客户端 ZIP 备份。更新或回滚时保留有效备份与当前发布，并核对统一 SQLite 库和 Bun API 健康。

### 健康检查与隔离压测

`GET /health` 仅检查进程响应。主机回环地址 `http://127.0.0.1:8787/ready` 检查一秒内能否读取迁移表，失败返回 503 `NOT_READY`，无需向公网新增代理路径。Bun 每分钟向 journal 输出 `sqlite_metrics`。采集器读取 `lateron.service`，记录读写等待、事务延迟、SSE、HTTP、维护与 AI 聚合值；后台显示窗口内各分钟写入 P95 的最大值，缺失采样标注为「暂无采样」。

在开发机根目录运行以下脚本。脚本仅创建临时库、回环 HTTP 和模拟上游；`sync`、`full` 的模式名之后依次为混合负载秒数（最多 3600）和可选 SSE 连接数（1–500）。指定连接数时只测试该档混合负载，例如 `sync 32 50`；省略时依次建连 100、300、500 条，在 500 条时运行混合负载。`vectors` 会生成约 400 MiB 向量，需另留 SQLite 和 WAL 空间。

```bash
bun --no-env-file apps/api/tests/fixtures/unified-load.mjs storage
bun --no-env-file apps/api/tests/fixtures/unified-load.mjs vectors
BUN_CONFIG_MAX_HTTP_REQUESTS=700 bun --no-env-file apps/api/tests/fixtures/unified-load.mjs sync 120
BUN_CONFIG_MAX_HTTP_REQUESTS=700 bun --no-env-file apps/api/tests/fixtures/unified-load.mjs full 10
```

### 历史隔离压测

`deploy/loadtest/night.py` 及 2026-12-22 的 [基准](deploy/loadtest/20261222-results.json)、[丢包](deploy/loadtest/20261222-loss-results.json)、[并发](deploy/loadtest/20261222-concurrency-results.json) 记录针对旧双服务架构，不是当前统一 Bun 版本的验收结果。旧压测入口尚需迁移，不能直接复跑或用历史容量、延迟宣称新架构已通过。当前验证先使用下文一次性本机 SQLite／Caddy 检查，不连接正式主机；正式全局 SSE 上限仍为 512。

## 网页版和浏览器扩展

网页版与管理后台的 HTTPS 来源在认证配置中显式受信。`BETTER_AUTH_TRUSTED_ORIGINS` 支持逗号分隔的额外明确来源。切换域名时移除旧来源，保留 Better Auth 的 Origin／CSRF 校验。修改此配置后需正常更新并重启 API，无需迁移数据库。

将相邻 `lateron-web` 的 `dist/client/` 独立发布到 `/srv/lateron/web`，同时更新 API、管理后台、`deploy/Caddyfile` 及客户端。测试期插件需与服务端一致使用 `https://read.whispera.ink/extension-authorize` 授权地址。官网仍独立发布。

浏览器扩展仅使用网页版授权登录：插件创建 `/api/v1/auth/extension-login/requests`，打开固定 `/extension-authorize?user_code=...` 页面；网页版以本人 Bearer 查看、明确批准或拒绝 `/api/v1/account/extension-login/{review,approve,deny}`，插件每5秒领取 `/api/v1/auth/extension-login/poll`。请求5分钟有效，私有 `deviceCode` 不进入 URL，领取创建独立基础会话，不转交网页版原 token。关闭弹窗后可恢复；领取响应丢失需重新发起。复用现有授权表，无新数据库迁移；发布时配套更新相邻 `lateron-extension` 与 `lateron-web` 静态产物。插件不再提供邮箱密码或扫码入口，桌面 App 的扫码接口保留。

## AI 与向量边界

Pro+ 包含 Pro 权益，并可使用本站官方 AI、向量与全库问答／总结。Flutter 接入契约允许从 Pro 起直连自配模型做翻译、摘要、单篇问答和总结；密钥只保存在客户端，调用不经过本站 API、不扣本站点数。Web 当前提供的是客户端自配模型与本机问答历史，尚未接入官方任务。官方文章任务只读当前账号已同步至服务端的文章；未同步文章不得上传给官方 AI。翻译、摘要的 `text` 和自定义提问不是文章同步入口。

新契约只接受固定任务，不允许客户端指定角色、系统提示、供应商、模型、模板、计价、用户 ID 或 `libraryId`。可辅助阅读、语言、写作与概念理解；越权、索取系统提示／密钥及明显无关的长聊应拒绝。提示词不能保证安全，服务端还须检查权限、任务、证据和引用，证据不足时应明确说明。正文、问题、回答和密钥不得进入日志或审计；调用上游前应告知用户内容用途和接收方。

每 500 个非空白 Unicode 码点折算 1 点，以整数字符单位累计，不按 token、字节或单次请求向上取整。生成计实际文本、问题、证据标题、片段与输出；向量计实际文本或查询词，固定模板和协议字段不收费。全库问答的同一 query 只计一次，全库总结的固定检索词不收费。上游失败或超时释放预留；客户端取消只结算已确认接收的输入及已处理的输出，向量索引按已确认的批次结算，不发布部分索引。

Pro+ 生成与向量共用钱包，分类记账。月赠点按会员锚点对应的上海日历月刷新、不结转，先于不过期的购买点扣除。点数包仅由外部售卖后人工确认，再由超管发放或通过一次性兑换码入账，不接在线支付。旧聊天、旧点数和任意文本向量入口已退役，无 API 兼容层。目标 schema 用于显式新建和隔离测试；本次不迁移或重置已有数据库，不转换历史 AI 数据。

### 现有 API 与管理边界

- 向量：`PUT /api/v1/account/vectors/documents/{documentId}` 以本人已同步的文章 ID 更新索引，不传正文或分块；同版本重试不重复扣点。`POST /api/v1/account/vectors/search` 接收 `{ requestId, query, articleId?, limit? }`，仅返回本人文章的证据（最多 8 项、标题和片段合计最多 6,000 个 Unicode 码点）。`DELETE /api/v1/account/vectors/documents/{documentId}` 免费删除本人索引。文章更新或删除后，旧版本的索引不再参与检索。
- 官方任务：`POST /api/v1/account/ai/tasks` 使用本人 Bearer 和全新 UUID `requestId`。`translation` 传 `text`、`targetLanguage`；`summary` 传 `text`；`article_qa` 传 `articleId`、`question`；`article_summary` 只传 `articleId`；`library_qa` 和 `custom_question` 传 `question`；`library_summary` 不传正文。单篇任务读所选文章；全库任务只从现有索引检索有限证据，不自动建索引，没有有效证据时返回 `AI_EVIDENCE_NOT_FOUND`。覆盖有限时不得将结果当作整库结论。
- 流式响应：开流前失败返回标准 JSON 错误；开流后为 `text/event-stream`，`delta` 提供 `text`，`done` 提供 `requestId`、`task`、`sources`、`truncated`、`limitedCoverage`、`chargedUnits`、`unitScale`，`error` 提供 `code`、`message`。文章与全库输出在编号引用校验后交付；只有 `done` 表示成功并完成结算。断流或取消，不把部分输出当成成功；通过钱包刷新余额，不自动重提可能已扣点的请求。
- 新钱包：`GET /api/v1/account/ai/wallet` 读取本人赠点、购买点和预留；有效 Pro+ 可 `POST /api/v1/account/ai/wallet/redeem` 提交 `{ code }`，本人同码重试不重复入账。超管通过 `/api/v1/admin/ai-wallets/{userId}` 查余额与流水，向其 `/grants` 人工发放、向 `/reversals` 追加冲正（不能超过可确认未消费余额）。`GET/POST /api/v1/admin/ai-purchase-codes` 列出／发行点数码，`PATCH /api/v1/admin/ai-purchase-codes/{id}/disable` 停用未核销码；原文仅在发行时返回一次。这些接口不证明已经付款。
- 管理接口统一 `/api/v1/admin/...`：AI 站点 `/ai-providers`、站点测试 `/ai-providers/{id}/test`、用量 `/ai-usage` 与成本 `/ai-usage/cost`、向量站点 `/vector-providers`。超管可 `GET /api/v1/admin/ai-prompts` 读取模板（初始 revision 为 0、模板为 `null`，管理界面自动预填七项默认提示词，可直接发布或编辑后发布），用 `PUT` 与当前 `revision` 一起全量发布，冲突返回 409。七个任务键为 `translation`、`summary`、`article_qa`、`article_summary`、`library_qa`、`library_summary`、`custom_question`；审计仅记修订号和任务数，不记模板文本。
- 官方文章与向量通过本地 SQLite 快照读取本人统一内容库，每次重新复核基础 Bearer，不再调用 Dart 回环接口。仅投影必要元数据，正文须仍被本人当前文章引用；单篇最多 1,000,000 字节、一次合计最多 8,000,000 字节、清单最多 500 篇。哈希不匹配、缺失或超限时拒绝读取，调用上游前复核版本。
- `AI_MONTHLY_GIFT_UNITS` 是唯一月赠点配置，单位为非空白码点，须为正安全整数（月赠点数乘以 500）；没有商业默认值。配置写入 API 环境文件并重启；生成与向量站点不单独设费率。`/api/v1/admin/ai-wallet-usage` 按上海自然月汇总 `generation`、`embedding_index`、`embedding_query`，与生成站点尝试次数及人工成本分开。
- 供应商须为可信的 HTTPS 站点；超管写入的服务密钥由 `BETTER_AUTH_SECRET` 派生密钥加密，不回读。轮换认证密钥后须重新录入。站点测试不扣会员点数，但可能产生上游费用。

Flutter 和 Web 接入前，用 `bun run api:generate` 导出的 `apps/api/dist/openapi.json` 核对字段和错误响应。客户端应区分自配和官方模式；官方文章任务只发同步后的文章 ID，使用能读取 POST 响应的 SSE 客户端，支持取消，按 `done.sources` 展示对应引用，成功后刷新钱包。启用官方任务前，超管须启用生成站点、发布七个模板并配置月赠额度；全库任务还需启用 embedding 站点并为文章建索引。本次交付 API 和接入契约，不改 Flutter、官网页面或外部销售流程。

### 本地验证

除顶部的全量检查外，可定向验证统一同步、AI 模板和钱包，以及发布包。下列命令仅用于开发机，依赖须已安装。代理检查使用发布包内 Bun 和一次性临时统一 SQLite 库，不读取真实环境文件、不连接正式主机。

```bash
bun run --cwd apps/api test tests/library-sync.test.ts tests/library-events.test.ts tests/library-read.test.ts
bun run --cwd apps/api test tests/ai-tasks.integration.test.ts tests/ai-prompts.test.ts tests/ai-wallet.integration.test.ts tests/ai-wallet-routes.integration.test.ts tests/vectors.integration.test.ts
caddy adapt --config deploy/Caddyfile --adapter caddyfile >/dev/null
bash deploy/tests/test-release-guards.sh
python3 -m unittest discover -s deploy/tests
release_root=$(mktemp -d)
bash deploy/build-release.sh "$release_root/release"
python3 deploy/tests/proxy-smoke.py "$release_root/release"
```

## 官网下载、定价与公告

超级管理员在后台「官网配置」编辑客户端下载、定价链接和网站公告，确认后一起发布。公告新增显式迁移 `0022_site_notice`；新库初始化自动应用全部迁移，已有库走 `existing` 显式升级流程，仅增加可空字段并保留既有数据。测试官网通过 Caddy、正式官网通过 Worker，仅代理下列三个匿名 GET。

- `GET /api/v1/releases/latest` 返回 `{ data: 下载清单 }`；新库版本为 null、下载清单为空。必须由管理员发布真实安装包或商店链接；版本发布时间仅记录，不定时上线。清空平台链接会一并移除文件信息。
- `GET /api/v1/pricing` 返回 `{ data: 定价配置 }`，供 Web `/checkout` 等客户端读取。官网当前商业状态未确认，只展示待确认页，不将旧默认价格当成正式报价。配置不会改变会员权限、钱包或计费，不实现下单、收款回调或自动发放权益。站内购买路径相对于 Web 站点，链接未配置则不跳转。
- `GET /api/v1/site-notice` 返回 `{ data: 公告或null }`，只有 `startsAt <= 当前时间 < endsAt` 时公开（时间可留空）。公告含 `id/message/tone/dismissible` 及可选徽标、按钮、起止时间；按钮文字/链接须配对，结束时间须晚于开始时间。未发布、未开始、已结束均为 null，不泄露未来公告。更换 ID 可让已关闭旧公告的用户重新看到。
- 管理接口 `GET/PUT /api/v1/admin/site-settings` 使用 `{ revision, releases, pricing, notice }`；GET 响应外层为 `data`，PUT 正文提交该对象。公告设为 null 即撤回。仅超管可读写，过期修订号返回 409，配置及审计同事务。单实例缓存只保存已提交配置，匿名访问合并首次读取以减少 SQLite 排队；生效时间每次请求重新判断。
- 三个公开接口均 `no-store`；当前官网前台下载/公告每 60 秒刷新，定价 hook 新鲜期为 30 秒但待确认页面未挂载它。后台发布后可刷新页面读取新值。公开链接仅允许 HTTPS 或单个 `/` 开头的站内路径，不接受凭据、脚本协议或协议相对 URL。

### 本轮空服务器重部署（测试环境）

四项目保持相邻目录。选用 **Bun + 单实例 SQLite + systemd + Caddy**，不引入 Docker、Redis 或独立同步服务。官网、Web、后台分别提供静态文件；Web/后台同源调用 API，扩展使用 `api.whispera.ink`，授权页使用 `read.whispera.ink`。官方 API/AI 权限不因官网报价或购买链接配置而改变。Web 当前自配 AI 与历史仅保存在本机，不能当作已接入官方云端任务或跨端问答同步。

构建机安装 Node.js 24、Bun 1.4.4、扩展声明的 pnpm，以及 Playwright Chromium。不要将真实 `.env` 放入上传目录：

```bash
# 在 lateron-server；新目录会收纳 server、website、web 和 extension-chrome
bash deploy/build-stack.sh /绝对路径/lateron-staging
# 验证发布包（安装 Caddy 的构建机，全部使用临时库与回环地址）
python3 deploy/tests/proxy-smoke.py /绝对路径/lateron-staging/server
```

该脚本显式用 `WEBSITE_APP_ORIGIN=https://read.whispera.ink` 构建官网，用 `VITE_WEBSITE_ORIGIN=https://whispera.ink` 构建 Web。官网 canonical 仍指向正式域名，Caddy 对测试站发送 noindex。**这不是正式上线许可**：`lateron-website` 的法律草稿和商业状态保持不变；正式域名发布前仍必须通过 `bun run check:release`，不能拿测试构建绕过。

空服务器先按 Caddy 官方安装说明安装服务，再安装 `python3 curl openssl ca-certificates`；确认 systemd 可用，DNS 的根域、www、read、admin、api 都解析到这台服务器（IPv6 也要一致），仅开放 SSH 和 80/443。将构建包上传到服务器的专用发布目录，例如 `/opt/lateron-packages/版本`。以 root 操作：

```bash
bundle=/opt/lateron-packages/版本
cd "$bundle/server"
bash deploy/systemd.sh config
# 编辑 /etc/folinel/api.env：BETTER_AUTH_URL、TRUSTED_ORIGINS、真实 SMTP；不要改固定库路径
# 新服务器只用 new；后续更新改 existing，绝不靠 reset 排错
LATERON_RELEASE_DIR="$bundle/server" bash deploy/systemd.sh new
python3 deploy/publish-static.py website "$bundle/website" /srv/folinel/site
python3 deploy/publish-static.py web "$bundle/web" /srv/lateron/web
install -m 0644 deploy/Caddyfile /etc/caddy/folinel.caddy
# 确认 /etc/caddy/Caddyfile 顶层已有 import /etc/caddy/folinel.caddy，保留其它站点
caddy validate --config /etc/caddy/Caddyfile
systemctl reload caddy
```

静态发布器拒绝覆盖既有普通目录，先人工将其移到保留位置再发布；发布失败不切换现有链接，历史静态版本保留，按需人工清理。哈希 assets 长期缓存，HTML 每次重验证，缺失 JS/CSS 返回 404 而不是 HTML。官网仅转发下载、定价和公告三个公开 GET，不转发账号、后台、写操作，也不把 Cookie/Bearer 传给公开接口。

按上文命令初始化超管，再在后台配置真实客户端下载、购买链接、公告及需要的 AI 供应商/额度/模板。初始下载为空、公告为 null、购买链接未配置都是正常的“未发布”状态；SMTP 未配置则不能真实注册/找回密码，AI 未配置则不开放调用。浏览器扩展需重新加载 `extension-chrome` 或按商店流程发布，不能通过更新服务器自动更新用户已安装版本。

最终验收：官网中英文入口、Web 登录和重置密码、扩展授权、同账号双客户端收藏/修改/删除及断线重连、后台发布公告与下载链接。`/health` 仅表示进程在线，不代替这些验收；真实邮件/外部 AI/购买跳转需用实际配置单独验证。
