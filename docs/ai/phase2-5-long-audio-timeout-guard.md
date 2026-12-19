# 阶段 2-5：长音频超时诊断与替代方案（YourMT3+ 安全阀 / Basic Pitch 快路径）


> 阶段 3.4 已按用户要求撤销长音频 60s/30s 安全阀并重新允许 YourMT3+，同时新增服务端 batch 断点续跑；本文件仅保留历史诊断，当前行为见 docs/ai/phase2-7-mt3-long-resume.md。

> 后续补充（阶段 3.3）：Basic Pitch 直接识别已支持断点续跑（partial 结果保存到 localStorage，重开同音频可恢复并继续），详见 docs/ai/phase2-6-basicpitch-resume.md。
> 背景：用户对 4:37 音频测试分轨优先（Demucs→YourMT3+ 逐 stem）两轮均超时。本阶段先定位真实耗时，再调整长音频路由，避免再次超时。
> 未训练/微调、未使用 GPU/WSL2、未复制上游源码、未提交/推送。

## 1. 真实诊断（不是猜测）

检查运行中的真实服务时发现（2026-12-18 16:45 左右）：

- MT3 服务当前任务：task-0d2625980ca2，audioName 'ReoNa - Amore.other.wav'，duration 277.57s，segments 136，batches 68，batch_size=2，state=running，progress=0.831（分段推理 124/136 段）。
- 该任务 startedAt 约 16:06:55，到 16:45:59 已运行约 39 分钟仍未完成（当前分段推理 124/136）。
- 前端适配器 LocalModelServiceAdapter._pollTask 的单任务上限默认 30 分钟，因此 UI 先报「任务超时」（js/ai/adapters/local-service.js）；但前端超时后没有取消远端任务，服务端任务继续占用 CPU（这就是用户看到的两轮全部超时的直接原因）。
- 我通过真实服务 /v1/tasks/task-0d2625980ca2/cancel 发送取消；任务在 batch 边界转为 cancelled（cancelStage=segment_boundary），服务恢复空闲。
- 这不是分轨器失败，也不是 30 秒限制；根因是本机 CPU 上**单首 4:37 歌曲的 dense other stem** 推理量过大（约 136 个 2.048s 窗口，密集多音），30 分钟适配器超时远不够。继续提高超时只会把等待变长，不能成为可交互方案。
- 本次也确认 4:37 直接 YourMT3+ 的 dense 输出同样很重（历史输出有 8,789 notes/15 轨的 MIDI），因此整首歌不再是 YourMT3+ 的可用场景。

## 2. 新方案

### 2.1 UI 安全阀（YourMT3+）

- MT3_SAFE_FULL_SEC = 60：超过 60s 的整段（或选区）点击「用 YourMT3+ 识别」直接拦截，不加载模型、不提交任务；提示改用 Basic Pitch 或框选 ≤60s 片段。
- MT3_STEM_FIRST_MAX_SEC = 30：分轨优先只对 ≤30s 整段启用；30–60s 走直接多轨识别；避免 4× 长任务。
- 选区 ≤60s 仍可直接用 YourMT3+；选区 >60s 也被安全阀拦截。
- 音频信息行显示「超过 60s：YourMT3+ CPU 预计超时，请改用 Basic Pitch 或框选短片段」，>30s 显示不启用分轨优先。
- 分轨优先复选框 title 明确仅 ≤30s；长音频不默认跑 4 stems。

### 2.2 长音频实际推荐路径：Basic Pitch

- 长音频 >60s 建议使用现有 Basic Pitch 管线：
  - **直接识别（单轨）**：取消「长曲也分离」，方式选「直接识别（单轨）」，点「开始识别」；Basic Pitch 单轨输出，不会按 Program 拆轨；速度快于 YourMT3+（但仍需等待，见实测）。
  - **分离后分轨识别（多轨）**：现有 Demucs+Basic Pitch 管线，每个 stem 一条基本识别轨；Demucs CPU 对 4:37 也会很慢（项目原有提示），可以复用缓存/勾选 stem。
- 实测长音频 Basic Pitch 直接路径：测试 WAV 277.0s（4:37，44.1kHz mono），方式 direct、取消长曲分离，浏览器识别完成耗时 **743.7s（约 12.4 分钟）**，输出 730 notes / 1 track（界面 716/730 个音，WASM）。虽然仍不算快，但**无 30 分钟适配器超时**，可随时取消/选区缩短。
- 建议对 4:37 歌曲先用选区，或直接处理其中重点段落；全曲多轨分离/YourMT3+ 在当前 CPU 上不现实。

### 2.3 超时清理修复

js/ai/adapters/local-service.js：

- _pollTask 超过 taskTimeoutMs 时：先 controller.abort()，再 await _cancelRemote(serviceTaskId)，然后抛 timeout。
- _submitAndWait 捕获 timeout 时再兜底调用 _cancelRemote(taskId)。
- 服务端在 batch 边界收到 cancel，丢弃结果并转 cancelled；不会再出现 UI 已超时、服务端继续 39 分钟的幽灵任务。

## 3. 测试结果

- Python：39/39 PASS（4.0s）
- MT3 直接 UI stub（31s）：21/21 PASS
- MT3 分轨 UI stub（9.1s，≤30s）：8/8 PASS（4 stem 单轨）
- MT3 长音频安全阀 UI stub（61s）：5/5 PASS（命中 60s 安全阀，状态含 Basic Pitch 指引，未提交 MT3）
- AI engine-check：14/14 PASS
- 识别 UI regress：9/9 PASS
- Basic Pitch 原流程 e2e：26/26 PASS
- 长音频 Basic Pitch 直接实测：277s 音频 743.7s 完成，730 notes / 1 轨；测试脚本 models/.../runtime/test_bp_long.mjs（runtime 临时文件，非仓库权重）
- 运行中真实服务：已取消遗留 task-0d2625980ca2；未停止/重启用户的服务；MT3 /health 空闲。

## 4. 限制与后续建议

- 4:37 全曲在 8GB/2 核 CPU 上无论 Basic Pitch 还是 YourMT3+ 都不可能秒出；Basic Pitch 实测约 12 分钟，YourMT3+ 需要更久且会拆分/超时。
- 若必须高质量多乐器全曲：需要 GPU、后台长任务队列、或先做选区；纯 CPU 的 4:37 整首不推荐。
- 分轨优先现在仅短音频可用；长音频多轨依赖 Demucs（CPU 分离也慢，原项目已有提示）。
- 本次没有更改模型/权重；没有新增分离模型（如 htdemucs_6s）。
- 未提交/未推送；未提交任何权重或运行时产物。

## 5. 修改文件

- js/ui/transcribe.js：60s/30s 安全阀、音频信息警告、长音频提示、分轨优先标题说明
- js/ai/adapters/local-service.js：超时取消远端任务
- test/ai/mt3-long-guard-ui-check.mjs（新增）
- test/ai/mt3-stem-ui-check.mjs（短期测试音频可配置）
- server/ai/mt3/README.md、API.md：安全阀/实测/错误说明
- docs/ai/phase2-4-stem-first.md：追加后续结论
- 本报告：docs/ai/phase2-5-long-audio-timeout-guard.md
- 运行中用户任务取消产生的服务状态变化（非文件修改）
