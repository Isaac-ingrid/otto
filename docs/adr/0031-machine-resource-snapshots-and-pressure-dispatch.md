# ADR-0031: 按需机器资源快照与压力派工

Status: Accepted (2026-12-28)

## Context

在线且空闲的机器也可能空间不足。Owner 需要临时排查资源占用，派工只需知道近期压力等级。

## Decisions

认证连接上的 `machine_stats` 只接受关联 ID。Steward 限制并发、校验连接和响应并超时释放。面板点击才请求，后台暂停。快照仅存在内存，不写 SQLite、日志或历史流。

Connector 取两次 CPU 累计时间差和内存 total/available。只查询本机已授权仓库，按卷去重，用匿名序号表示 scope。通过 descendants 的父子关系聚合实际 Worker 树的 RSS 与 CPU。响应没有路径、PID、命令行、环境变量、用户或无关进程。采样不可用时省略不可测项。

轻量本地采样仅看内存和磁盘余量，连续观测确认升级和降级。CPU 毛刺不触发危急。首次连接、跨阈值和低频心跳报告 pressure、pressureAt，DO 保存在 WebSocket attachment，休眠可恢复。缺失、过期或不可信的信号按 unknown 处理。

自动新派工先满足权限、在线、排水和能力约束。normal 与 unknown 正常参与，high 次之，critical 最后。没有健康机器仍可继续选择。显式指定、人工接管和原工作树接续优先。Probe 的 notifyOnly 分支直接向 Owner 发送安静或常规通知，无 Steward 模型调用。

## Verification

协议拒绝额外路径和泄密字段。测试覆盖采样差值、卷去重、进程树、滞后、连接关联、过期降级、选机优先级及纯通知零唤醒。真实硬件数值依赖主机权限。
