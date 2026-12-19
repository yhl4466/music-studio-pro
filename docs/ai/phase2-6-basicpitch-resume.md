# 阶段 2-6：Basic Pitch 断点续跑（部分结果保留）

> 用户要求：本次识别已完成的部分保留，即使页面断了/重开也从断点继续，而不是从头开始。
> 未训练/微调、未改模型/权重、未提交。

## 1. 实现范围

- 已实现：**Basic Pitch 直接识别（长音频推荐路径）** 的本地断点续跑。
- 未实现（当前仍从头开始）：Demucs+Basic Pitch 多 stem 管线、YourMT3+ 服务端任务、选区内 Basic Pitch。
  - YourMT3+ 当前只允许 ≤60s 整段/选区，且服务端没有 partial IR；整首长音频已明确不再走 YourMT3+。
  - 需要多 stem 的断点续跑需按 stem 分片保存，后续可扩展。

## 2. 工作方式

1. Basic Pitch worker 每完成一个约 6s 分块发出 partial（带 doneSec 和 notes）；前端收到后把累计 Event IR 写入 localStorage。
2. 缓存 key 由以下组成：后端 id、文件名/大小/lastModified、时长、样本指纹（抽样 FNV）、chunkSec/contextSec、灵敏度阈值（onset/frame/minFrames）。因此换音频、换灵敏度、换分块参数不会错误复用。
3. 保存内容：doneSec、原始 duration、累计 IR、文件名、savedAt；最多保留 6 份旧断点，单份超过 4.5MB 不写入（localStorage 配额保护）。
4. 页面重开/重新载入同一音频时：
   - 检测到未完成断点 → 自动把 partial IR 恢复到结果区并显示“已恢复上次 Basic Pitch 进度 X%”；不自动开始新任务，等用户点“开始识别”；
   - 点开始后从 doneSec 处截取剩余样本重新识别；结果按绝对时间平移后与旧 partial 合并（过滤断点前的重复事件、按 pitch/onset/offset 去重），继续保存进度；
   - 完成后清除该断点。
5. 取消/失败/页面关闭时保留断点；完成后才清除。取消仍按 Basic Pitch worker 的 chunk 边界生效。
6. 识别的 partial 仍然实时显示在本会话内；本次会话取消后再次点开始也会从断点续跑。

## 3. 修改文件

- js/transcribe/backends/basicpitch.js：partial 回调补充 doneSec/duration/backend 元数据
- js/transcribe/pipeline.js：直达管线把 partial info 透传给 UI
- js/ui/transcribe.js：localStorage 断点 key/读写/清理、partial 保存、重开恢复、续跑切片与合并、进度显示“续跑”
- test/ai/atp-resume-ui-check.mjs（新增真实 Basic Pitch 浏览器续跑测试）
- docs / README 更新

## 4. 测试结果

### 真实 Basic Pitch 浏览器续跑测试

命令：node test/ai/atp-resume-ui-check.mjs http://127.0.0.1:8098 models/yourmt3plus/runtime/real_test_31s.wav

结果 8/8 PASS：
- 识别中途保存进度：doneSec=6s，18 notes；
- 点击取消后断点仍保留：doneSec=12s，35 notes；
- Page.reload 重开并重新载入同一音频后：显示“已恢复上次 Basic Pitch 进度 39%（12.0s / 31.0s）”，恢复 partial 35 notes；
- 点开始识别从 12s 续跑，耗时 46.1s 完成，最终 88 notes / 1 轨；
- 完成后 localStorage 断点清除，无未捕获异常。

### 回归

- Python 39/39 PASS（本次不改 Python）
- AI engine-check 14/14、识别 UI 回归 9/9、Basic Pitch e2e 26/26（最终复核）
- MT3 相关 stub 测试仍通过（见阶段 2-5）

## 5. 限制

- 续跑从 partial 的块边界开始；断点后第一块没有前一块的 0.5s 上下文，跨断点的持续音/边界音可能有一次边界差异（不会丢已完成部分，整体重新合并去重）。
- 仅 Basic Pitch 直接识别启用；多 stem/YourMT3+/选区仍从头。YourMT3+ 长任务已禁用，短任务可后续做服务端 batch 级持久化。
- 断点保存在浏览器 localStorage，限制在同源/同浏览器；清浏览器数据会丢失；当前不跨设备/不同浏览器。
- 4:37 Basic Pitch 直接识别仍需约 12.4 分钟（实测），但中断后不需要从头。
- 未提交、未推送；无 commit SHA。
