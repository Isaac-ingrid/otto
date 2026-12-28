# 本地运行、离线迁移与诊断

## 启动

使用 Node 24、macOS / Linux / Windows 的 x64 或 arm64 环境。安装有配套发行物的 CLI 后执行 `otto local`，也可以运行 `npx @isaac2ingrid/otto local`。首次启动选择一个可用的 127.0.0.1 端口，后续复用。终端退出时服务停止，电脑休眠后后台巡检与远程观察暂停。不会安装系统服务，也不会自动升级另一套 Connector。

- `~/.otto-local/login.json` 含端口、浏览器密码和部署密钥。只取 LOGIN_PASSWORD 登录，保护整个文件。首次登录沿用原有密码泄露筛查，筛查服务暂不可用时登录会被拒绝。
- `~/.otto-local/steward.sqlite` 是本地账本，`~/.otto-local/connector` 保存独立配对和本机仓库授权。`~/.otto` 继续用于原有远端服务。两套服务不要同时写同一个工作目录。
- 在「机器」中添加一个本地目录。在「只读委托与诊断」中选择仓库、支持只读的 Agent、账号和任务。自定义文本限制为 1200 字符，作为检查范围交给所选 Adapter。查看事项内的 Agent 自述、Git 数据与未验证项。可在同一事项中继续检查或独立停止执行。Agent 仍按自身订阅或 API 计费。Steward 密钥用于自然语言理解、规划和自动路由。
- 在工作台预览脱敏诊断 JSON，点击下载保存当前预览。CLI 用 `otto doctor --bundle` 预览，`otto doctor --bundle report.json` 将同一次渲染输出到终端和新文件。默认检查常规 Connector，指定 `OTTO_HOME` 为本地 connector 目录可查看其队列。CLI 只检查启动路径和本机队列，在线状态与 Agent 认证声明查看工作台。未知值保留为空或 unknown。两端均不上传。

## 手机访问

保留回环监听。在手机和主机登录同一私有 Tailscale 网络，在主机用 Tailscale Serve 将私网 HTTPS 地址转发至终端打印的回环地址。也可给 Cloudflare Tunnel 设置受访问策略保护的 HTTPS 主机名，将服务指向该回环地址。隧道需转发 WebSocket，保留外部 Host 和 HTTPS 转发协议。将 `OTTO_LOCAL_ORIGIN` 设置为该 HTTPS 源（不带路径）并重启本地服务。在手机浏览器打开该地址并完成 Otto 密码或通行密钥验证。保留会话、Origin、CSRF 与高风险操作的近时强认证。

## 发行与自托管

在锁文件安装完成的同一干净工作区运行 `node apps/connector/build.mjs`。构建脚本先将 Node host、锁定的 ws 及其依赖打包，再将 JS 与 UI 一起归档。纯 JS 产物可由六个平台组合共享。到 `apps/steward/dist/local/manifest.json` 查看当前构建对应的文件名和发行地址。

发布者需要将本次构建的匹配归档作为 GitHub Release 的同名资产提供。CLI 编译时内嵌每个目标的精确长度、散列、协议和版本约束。必须配套发布，不能用其他机器重建的不同字节替代。离线验收时可将 `OTTO_LOCAL_ARTIFACT` 指向这个 .json.gz 文件，仍须匹配 CLI 内嵌清单。首次下载或缓存校验失败将退出，旧版本与 SQLite 独立保存。回退时使用此前配套的 CLI 版本和已验证归档。

Docker 发行使用同一工作区的 `deploy/Dockerfile.steward` 和仓库根构建上下文。自托管使用 `deploy/docker-compose.yml`，需设置对应已发布的 OTTO_VERSION、公开 HTTPS 源 OTTO_PUBLIC_ORIGIN、至少 15 字符的随机 LOGIN_PASSWORD。端口 8787 只绑定宿主机回环，HTTPS 反向代理需要支持 WebSocket。数据存于 /data 持久卷。Connector 在实际开发机运行，需要向新端重新配对。

## 离线迁到自有 Node 主机

先停止两端服务，等待已执行的写工作结算，处理人工接管。源端命令下文用 `otto local migrate`，目标端用独立包里的 `node node/steward-node.mjs migrate`。目标端始终使用同一个全新 OTTO_DB_PATH、数据卷和新 LOGIN_PASSWORD。运行中的服务会持有排他锁，不能同时执行迁移命令。各步骤仅通过 Owner 传递的文件通信，使用安全通道传输。快照含事项、消息与报告，严禁当作诊断包分享。

| 步骤 | 在对应命令之后追加 |
| --- | --- |
| 目标初始化 | `init-target`，记下目标公钥。目标保持待机 |
| 源端准备 | `prepare TARGET_PUBLIC_KEY`，记下源公钥。通过可信通道核对两端身份 |
| 源端冻结、导出 | 依次运行 `freeze`、`export snapshot.json`，将文件传到目标 |
| 目标导入、校验 | 依次运行 `import SOURCE_PUBLIC_KEY snapshot.json`、`verify`。核对代际和摘要 |
| 目标重绑 | 按 `status` 所列清单确认旧授权作废，设置新的登录密码，运行 `rebind --confirm-revocation ready.json`，将文件传回 |
| 源端请求切换 | `activating ready.json request.json`，将请求传给目标。此时源端不再允许单方回滚 |
| 目标激活 | `activate request.json activated.json`，保存回执。目标可启动 |
| 源端确认 | `finish activated.json`，源端永久停用 |

快照只迁移指定账本表。旧的命令和唤醒只保留栅栏清单。旧 Worker 的活动状态封存，Routine 暂停，待执行跟进取消。SDK 闹钟、原始模型会话、设备凭据、浏览器会话、通行密钥、API Token、服务密钥、Hook、旧审批和 PR 监控不会在新端恢复执行。启动后重新配对设备、授权目录、配置需要的服务并逐项复核自动任务。此工具适用于 Node 目标，不能直接导入托管的 Workers Durable Object。

### 断线和回退

使用 `status` 读取持久状态。所有输出需指定新文件名。进入 activating 前可由源端执行 `rollback --confirm`。如已导入，目标也应执行 `abort aborted.json` 作废该代际。进入 activating 后如响应丢失，保持冻结，目标可重新运行相同的 activate 并用新文件名取回相同回执。若决定回滚，先在目标运行 `abort aborted.json`，再把签名回执传回源端执行 `finish aborted.json`。已激活的目标拒绝终止，已终止的目标永久拒绝迟到的激活。重新尝试迁移请使用全新目标身份。

保护源端 `~/.otto-local-control/authority.sqlite` 和目标端 `OTTO_DB_PATH.control`，独立于账本备份保存。绝不回滚、删除或克隆控制库。恢复冻结前的账本不会解除控制库中的冻结。失去控制库或同时回滚两端身份与控制记录超出了离线防重放的信任边界。
