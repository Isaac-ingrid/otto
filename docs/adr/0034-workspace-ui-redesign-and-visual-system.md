# ADR-0034 工作区布局与视觉系统演进

| 决策 | 实施 | 日期 |
| --- | --- | --- |
| Accepted | Implemented | 2026-12-28 |

## 背景

Owner 回到工作区时，需要先找到 Thread 的目标、最新证据和待决定事项。治理入口、机器状态和审阅工具挤占了这条路径。本决策承接 [ADR-0002](0002-dark-instrument-panel-theme.md)，更新配色和布局，保留暗色仪表盘的状态语义与交互边界。

## 决策

- **颜色与可读性**。Graphite-Pine 用画布、侧栏、内容面和浮层区分层级。Signal Mint `#5CE08A` 标记运行、选中、焦点和主操作，实心按钮配深色文字。琥珀色提示待判断事项，珊瑚色提示失败和破坏性操作。按 WCAG AA 以普通文字至少 4.5∶1、必要控件边界和焦点至少 3∶1 为目标。细分隔线只用于分组，状态同时提供文字。
- **Thread 主轴**。桌面保留 48px 顶栏和可折叠的 256px 左栏。Thread Resume Summary 只比较当前快照与本次浏览已见的目标、摘要、等待项、Worker 报告和产物等事实，零额外 LLM 调用。报告完成与验证通过分开呈现。[Fleet 抽屉](0031-machine-resource-snapshots-and-pressure-dispatch.md)按需读取资源，标明采样时间和未知状态。
- **决定与审阅**。[Activity](0024-activity-surface-diff-review-and-decision-economy.md) 始终为 Decision Zone 预留固定高度，实时新增或移除决定时，下方列表行纵向位移须为 0px。复杂操作展开详情再确认。宽屏 Review Studio 分为文件与证据、Diff、批注三栏。锚点漂移时阻止提交，重新检查并确认定位后才可生成草稿。
- **公开与私有边界**。[只读分享](0019-redacted-artifact-share-links.md)保持 GET-only。[外部反馈](0032-moderated-external-artifact-feedback.md)在 `/f/:token` 双栏页展示冻结的脱敏副本与反馈表单。反馈默认私有，Owner 在收件箱中分别决定发布与采纳，确认后最多形成草稿。[私有视频与时间轴标注](0033-bounded-media-storage-and-temporal-annotations.md)留在 Owner 工作区。
- **治理**。Control Plane 保留原生模态对话框、忙碌与草稿保护、子弹窗、滚动恢复和焦点回归。桌面十项纵向导航与内容独立滚动，840px 及以下改用顶部横向标签。Checkpoint 和 PR Diagnosis 保持原尺寸。[Charter 与 Playbook](0026-verified-team-council-and-living-playbook.md)分别由 Owner 编辑和按版本采纳。[Steward 容灾](0030-steward-model-resilience-and-safe-recovery.md)在 Account 中配置一次有预算的文本补答，跨供应商须显式授权。Worker 的同引擎 `fallbackModels` 归 Profiles 管理。

## 实施与验证

[工作区](../../apps/steward/ui/workspace.js)继续使用零构建原生 ESM、[h() 文本节点](../../apps/steward/ui/dom.js)和[本地 CSS](../../apps/steward/ui/workspace.css)。系统无衬线与等宽字体栈适配中英文，遵守现有 CSP，无外部字体、CDN 或运行时样式框架。

[模块契约](../../apps/steward/test/ui-modules.test.ts)覆盖渲染安全与事实投影。浏览器回归覆盖[决定区与锚点](../../apps/steward/e2e/activity-review.spec.ts)、[反馈隔离](../../apps/steward/e2e/html-artifacts.spec.ts)和[治理台键盘、草稿与容灾配置](../../apps/steward/e2e/council-playbook.spec.ts)。本地脚本模型和 Chromium 验证不涵盖真实供应商、生产部署或移动设备实机。
