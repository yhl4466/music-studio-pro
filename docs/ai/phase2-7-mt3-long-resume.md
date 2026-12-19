# 阶段 2-7：恢复长音频调用 YourMT3+，保留断点续跑

> 用户要求：撤销“长音频不能调用 YourMT3+”的限制，同时保留断点续跑。
> 未训练/微调、未改模型权重、未复制上游源码、未提交/推送。

## 1. 已撤销的限制

- 删除 UI 的 MT3_SAFE_FULL_SEC=60 与 MT3_STEM_FIRST_MAX_SEC=30 安全阀；长音频整段/选区/分轨优先重新可以调用 YourMT3+。
- MT3 适配器 taskTimeoutMs 默认改为 0（无客户端 30 分钟任务超时）；服务端本身没有 30 分钟任务超时。
- LocalModelServiceAdapter 支持 taskTimeoutMs=0 表示不启用任务超时；正数时仍保留超时取消远端任务逻辑（其他服务/显式配置仍有效）。
- 分轨优先重新对所有时长生效（长任务每个 stem 独立保存断点）；Basic Pitch 直接识别的断点续跑保留不变。
- 分轨优先标题/提示更新；音频信息显示“长任务按 batch 保存断点，中断/重开后重试可从已完成分段续跑”。

## 2. YourMT3+ 服务端断点续跑

### 工作方式

- 在 runtime.py 中按音频内容 SHA256 + 窗口数 n_items + sample rate/input_frames + 模型 source_revision/checkpoint_sha256 生成 checkpoint key，存于 runtime/checkpoints/mt3cp_*.pkl。
- 每完成一个 batch 后保存：version、audio_sha256、n_items、completed_segments、num_channels、zipped_per_channel（原始 detokenize/tie 中间结果）、audio_info、updated_at、模型签名。采用临时文件 + os.replace 原子写入。
- 同一音频再次提交时：
  - 自动加载 checkpoint，跳过 completed_segments 之前的推理，只从该 batch 开始继续；
  - 进度标签显示“续跑：从第 N/M 段开始/继续”；
  - 完成后仍保留 checkpoint（最多 8 份、7 天过期清理），重复提交可直接秒出；若用户更改音频/模型/参数则 key 不同，从头开始。
- 取消、低内存失败、页面关闭取消、服务重启：checkpoint 保留；重新提交同一音频即可从已完成分段继续。服务不会返回部分 IR；完成时仍走原 Event IR 转换与校验。
- 新增任务快照字段 resumedFrom，runtime 结果含 resumed / resumed_from_segment；服务端 worker 汇总 resumed 指标。

### 真实模型验证

脚本 models/yourmt3plus/runtime/run_real_mt3_resume.py（真实 checkpoint、真实 CPU、独立 8793 服务，未干扰运行中的 8792 服务）：

- 音频 vocadito_14.wav（12.198s，6 segments，batch=2）；加载 HTTP 24.1s（import 16.84s + load 4.99s）。
- 第一次任务：运行到 2/6 段时发送取消；任务在 batch 边界转为 cancelled（cancelStage=segment_boundary），无 result。
- 重新提交同一音频：resumedFrom=4（取消在 batch 边界继续完成到第 4 段，checkpoint 已保存）；进度标签“续跑：从第 4/6 段开始”；耗时约 2.0s 任务完成，inference_ms=1593.1，最终 30 notes / 1 track（Singing Voice）。
- 结果通过 validateIR（ok:true，30 events）；证据：server/ai/mt3/results/real_mt3_resume_result.json、real_mt3_resume_ir.json。
- checkpoint 文件约 3120 bytes；服务端取消后未丢已完成分段。

## 3. 测试结果

| 测试 | 结果 |
|---|---|
| Python unittest（41 tests） | PASS（含新增 runtime checkpoint 保存/校验/key 测试 2 项） |
| MT3 直接 UI stub（31s） | 21/21 PASS |
| MT3 分轨 UI stub（9.1s） | 8/8 PASS |
| MT3 长音频允许 UI stub（61s） | 4/4 PASS（不再拦截，成功提交并完成） |
| Basic Pitch 断点续跑真实 UI | 8/8 PASS（阶段 2-6，保留） |
| 真实 MT3 取消→续跑 | PASS（resumedFrom=4，30 notes，validateIR ok） |
| AI engine-check | 14/14 PASS |
| 识别 UI 回归 | 9/9 PASS |
| Basic Pitch e2e | 26/26 PASS |

## 4. 限制/风险

- 4:37 密集音频 YourMT3+ 仍然很慢（此前单 other stem 39 分钟仍 124/136）；现在允许运行且可断点续跑，但等待时间不变。分轨优先对长音频会变成 4 个 stem 的长任务（每个独立 checkpoint）。
- 断点保存在服务端 runtime/checkpoints（本机磁盘）；换模型/音频/服务端数据清理后不匹配。页面重开/服务重启后可续，但 UI 不显示未完成的 partial IR（MT3 计算层面保留，完成才出 IR）。Basic Pitch 直接识别仍显示并恢复 partial IR。
- 如果页面崩溃时旧任务仍在服务端运行，重新提交同类任务可能排队；旧任务完成后 checkpoint 完整，新任务会复用完成结果（很快），但不会自动把旧任务结果推给旧页面。
- 长任务没有 MT3 客户端超时；用户可点取消；若服务卡死，需要停止服务进程。取消仍在 batch 边界。
- Demucs 分离本身仍可能很慢且无 MT3 式断点复用；分轨优先的长音轨耗时 = 分离 + 逐 stem MT3。
- 运行中的旧 service.py 进程必须重启才能使用新 checkpoint 代码。
- 未提交、未推送；无 commit SHA。

## 5. 修改文件

- server/ai/mt3/runtime.py：checkpoint 目录/key/保存加载/恢复循环/进度与返回字段
- server/ai/mt3/service.py：resumedFrom/resumed 字段与指标
- server/ai/mt3/tests/test_runtime_checkpoint.py（新增）
- js/ui/transcribe.js：撤销长音频限制、更新提示/标题
- js/ai/adapters/local-service.js：taskTimeoutMs=0 支持
- js/ai/adapters/mt3.js：默认无 MT3 任务超时
- test/ai/mt3-long-allowed-ui-check.mjs（由 long-guard 测试改写）
- docs/ai/phase2-7-mt3-long-resume.md（本报告）
- README/API 同步更新；阶段 2-5 安全阀报告追加撤销说明
