# ADR-0032: 受控外部产物反馈与团队标注收件箱

Status: Accepted (2026-12-28)

## Context

Owner 需要邀请同事核对某个版本的证据，又要防止匿名文字成为 Agent 指令。[ADR-0019](0019-redacted-artifact-share-links.md) 的普通分享链接可以转发给无需评审权限的人，必须继续只读。

## Decisions

1. Owner 在 Workspace 的产物分享弹窗展开「团队标注收件箱」，显式创建评审链接。自动分享不会开启反馈。迁移 `092_external_artifact_feedback` 把能力、反馈项和打码副本分表存储。能力由 `fb1_` 和 32 字节随机数构成，库内只保存 SHA-256 索引与 secretbox 密文。绑定 shareId、artifactId 与冻结 JSON 的 SHA-256。Owner 可单独撤销，有效期为 1 小时、24 小时、7 天或 30 天，最晚随父分享失效。父分享清理时级联删除。
2. 访客打开 `GET /f/:token`。同一路径接受 JSON 内容协商，截图由 `GET /f/:token/assets/:relKey` 提供。Otto 静态页面把冻结内容作为纯文本呈现，绝不运行产物脚本。浏览器请求省略凭据，边缘移除 Cookie 和 Authorization。口令只在请求头传递，按链接 ID 加盐做 PBKDF2-SHA256，比较固定长度摘要。禁止缓存、索引、嵌入和发送来源链接。
3. V1 只接受同源 `POST /f/:token/feedback`，最多 12 KiB JSON。纯文本上限 1500 字符，昵称最多 60 字符，始终标为 unverified。可选一个 Pin、矩形或箭头，按冻结图 relKey 与 SHA-256 校验。左上角为原点，归一化区域为 `[x,y,w,h]`，箭头方向由两个起点标志确定。无 HTML 渲染和文件上传。边缘分别限制每 IP 每分钟 10 次读取、10 次提交、120 次取图。每份分享最多 50 个链接，批注存量按链接、分享、全局分别限制为 100、500、10000 条。
4. 三个独立字段分别表示审核（pending / accepted / rejected）、公开范围（private / published / withdrawn）与返修（unassigned / dispatched / resolved）。默认取每组首项。访客提交只写收件箱。V1.5 仅在同一评审链接返回 Owner 已发布的正文或优先采用的 publicSummary、图上位置和解决标志。归并同一链接内的重复项时必须填写说明，并在同一事务撤回从项。撤回后下一次读取不再返回，已经读到的内容无法远程收回。
5. 仅 Owner 可把已采纳项转为方案请求。Owner 编辑指令并确认后，服务端重新读取原文，独立序列化 `external_feedback`，转义分隔符并包裹于不可信资料标记。复用截图审阅的事项归属、接管、角色作用域、会话和幂等检查。仅创建 draftOnly 运行，执行写操作仍须单独授权。

## Consequences and verification

访客没有身份担保。分享地址与口令应分开发送。评审页无法交互运行 HTML，换取令牌隔离。旧快照缺少图像哈希时仍可提交文字，图上定位需要重新冻结。

[双运行时回归](../../apps/steward/test/external-artifact-feedback.test.ts) 验证授权、状态、原图隔离和提示注入边界。[Chromium](../../apps/steward/e2e/html-artifacts.spec.ts) 验证实际打码、发布、撤回和确认草稿。生产环境不在这些检查范围内。
