# ADR-0030: Steward 模型容灾与安全恢复

Status: Accepted (2026-12-28)

## Context

主模型短时不可用时，重复执行工具可能重复发出命令，自动换供应商也可能改变 Owner 同意的数据边界。Worker 的账号额度与 Steward 的供应商凭据分别治理。

## Decisions

Owner 在 Settings 最多批准一个备用模型。迁移 `091_steward_model_resilience` 保存 provider、modelId、baseUrl、thinkingLevel、allowCrossProvider、dailyBudgetUsd 和 enabled。默认关闭。每次使用重新比对 sh_saved_model、sh_provider_key 和 sh_verified_model 的端点与凭证指纹。跨供应商必须单独允许。使用独立模型集合，禁止覆盖 sh_model id=0 或其他会话正在使用的认证。暂停、撤销或更换凭证后重新检查。

| 等级 | 本回合事实 | 自动恢复 |
| --- | --- | --- |
| R0 | 没有工具调用 | 允许 |
| R1 | 白名单只读工具全部成功结束 | 只复用结果 |
| R2 | 可幂等写入，如 update_thread、notes_commit | 禁止 |
| R3 | 外部动作、未知工具、失败或在途调用 | 禁止 |

`replay: "safe"` 表示底层崩溃恢复语义，不能证明只读。仅在 Owner 回合遇到额度耗尽、429 或重试后持续 5xx 才考虑恢复。401、403、欠费和主动终止直接拒绝。保留已执行事实，不展开新的工具链。无法证明回合边界时关闭恢复。

主请求、底层重试和最多一次备用文本补答共享尝试上限。备用禁用 SDK 重试与递归。按 operationId 在 I/O 前原子占位，以 UTC 日累计微美元，按已知目录单价与请求上界保守扣减。未知价格拒绝。中断后不退回不确定费用，删除配置不清零计数。休眠或重启也不能重复调用。无合格模型时告知 Owner 当前动作状态，指向 [ADR-0023 确定性只读委托](0023-local-first-onboarding-and-model-optional.md)，由 Owner 再确认。

## Verification

双运行时验证分级、状态码、凭据绑定、跨供应商许可、幂等占位、跨日预算与配置删除。脚本模型不能证明真实供应商可用性或其最终账单。
