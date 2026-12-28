# ADR-0033: 有界媒体存储与时间轴标注

Status: Accepted (2026-12-28)

## Context

交互问题需要时间定位。现有截图通道受单条 WebSocket 消息和 SQLite 行大小限制。自托管 Connector 和 Steward 也可能在不同机器上。

## Decisions

- 报告可附 `video: { path, durationMs }` 和 `keyframes: [{ path, timestampMs, caption }]`。仅接受工作树内普通文件。单段最长 15000 ms，最大 8 MiB。两端读取已封装的 WebM 或 MP4 魔数、结构和时长元数据，并核对申报值。缺时长或仍在流式写入的录制不接受。检查不涉及逐帧解码或转码。
- 已配置存储的 Steward 通过 `welcome.features.mediaUpload` 声明能力。Connector 用已配对设备的 Bearer 凭据向同一服务 `POST /media-upload`，不跟随跳转。上传重新核验设备 epoch、撤销状态、Worker 和事项。全局最多保留 128 段，单事项 16 段。SQLite 仅保存 `093_bounded_media_annotations` 的元数据、状态与标注，事件只携带回执。先登记占位，再写私有对象，正式汇报按归属、摘要、长度、时长及类型匹配暂存对象。
- [MediaStore](../../apps/steward/src/media-store.ts) 提供 put、openRange、delete、stats。Node 使用数据库同级的 `<dbPath>.media` 私有目录和随机 UUID，拒绝路径和符号链接。Workers 可选绑定专用私有 R2 桶 `MEDIA_BUCKET`。无桶时不声明上传能力。未配置或上传失败时保留报告和已提供的时间戳截图，省略原因进入 omitted。关键帧与普通截图合计最多六张，沿用 [ADR-0017](0017-sandboxed-html-artifacts-and-visual-evidence.md) 限制。没有提供关键帧时不生成替代画面。
- 签名播放地址最长有效 15 分钟，绑定媒体、产物、摘要、截止时间。单段 Range 支持 206，无法满足时返回 416。公开分享和反馈均不包含视频。暂存 24 小时，正式绑定保留 7 天。过期立即拒绝读取，由周期维护分批删除对象，再删元数据，失败保留记录待重试。
- 在 Workspace 证据查看器暂停后画 Pin、矩形或箭头，支持撤销、毫秒定位和回跳。Owner 显式确认后在草稿事务中保存时间轴，结构包含 mediaId、sha256、timestampMs、kind、geometry、方向与 note。服务端检查归属、有效期和时间边界。草稿权限沿用 [ADR-0032](0032-moderated-external-artifact-feedback.md)。

## Consequences and verification

Node 备份需要一起保存媒体目录。R2 需要单独配置生命周期和访问策略。浏览器解码能力取决于容器中的编解码器，跨端定位以播放器时间为准。

[协议](../../packages/protocol/test/messages.test.ts)、[Connector 回环上传](../../apps/connector/test/media-upload.test.ts)、[本地磁盘和模拟 R2](../../apps/steward/test/bounded-media.test.ts)、[Chromium 时间轴](../../apps/steward/e2e/html-artifacts.spec.ts) 覆盖本地契约。未验证真实云桶、跨公网代理或生产部署。
