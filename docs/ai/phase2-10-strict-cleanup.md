# 阶段 2-10：严格整理（过滤串音 / 去碎片轨 / 跨轨重复音）

> 用户反馈：other 多轨后出现很多零散乐器轨（部分不到 10 个音），且整体有调但旋律混乱、偏吵。
> 本阶段未训练/微调、未改模型权重、未提交。

## 1. 诊断

对用户 269s 歌曲 4 个真实 stem 的 MT3 原始 MIDI 重新统计：

- vocals 原始 623 notes：只有 457 是 Singing Voice，另有 166 是 Guitar/Bass/Organ/Drums 等串音预测；旧强制单轨把串音也塞进人声轨。
- bass 原始 1371 notes：只有 1115 是 Bass，另有 Electric Piano 185、Guitar 69、Organ 等 256 个串音；旧强制单轨把它们都变成 Bass 音符。
- other 原始 7226 notes / 13 轨：包含少量 Singing Voice(34)、Drums(6)、Bass(1)，以及 Synth Lead(2) 等碎片；同时 Acoustic Piano/Strings/Guitar 之间存在大量同音同时间重复（按 50ms 阈值粗查有 2768 个事件处于重复 bucket）。
- Chromatic Percussion 之前被错误映射为 drums（应归入钢琴/彩色打击乐），会制造额外鼓组噪声。

## 2. 修复

- UI 新增“严格整理”复选框（默认勾选）：
  - stemFilter：按 stem 过滤不匹配的 Program（vocals 只保留 vocal/chorus；bass 只保留 bass；drums 只保留鼓；other 排除 vocal/drum/bass 串音）；
  - other 多轨时：去掉少于 10 音的碎片轨；
  - other 多轨时：去掉跨 Program 的近重复音（同 pitch、onset 差 ≤0.04s、offset 差 ≤0.08s），优先保留音符较多的轨；被删音符带 origin/重复来源记录。
- 所有被过滤内容不静默丢弃：写入 Event IR source.trackOrganization.removedTracks / prunedTracks / crossTrackDuplicates，stats 增加 removedIncompatibleNotes、prunedTinyNotes、crossTrackDuplicateNotes。
- 服务 options 新增 stemFilter、minTrackNotes、dedupeCrossTrack（默认 false，UI 默认严格模式传 true/10/true），任务快照返回。
- musicir.js：Chromatic Percussion 映射到 piano（不再误判 drums）。
- 关闭“严格整理”可回到原始 Program 输出（保留更多细节但更嘈杂）。

## 3. 真实 strict 转换结果（同一 269s 歌曲）

| stem | 原始 | 严格后 |
|---|---|---|
| vocals | 623 notes / 多 Program | 1 轨 Singing Voice / 457 notes（移除 166 串音） |
| bass | 1371 notes / 多 Program | 1 轨 Bass / 1115 notes（移除 256 串音） |
| other | 7226 notes / 13 轨 | 9 轨 / 6272 notes；移除 3 个不匹配轨 41 notes；跨轨重复 913 notes；Chromatic Percussion 归为 piano |
| drums | 2067 notes | 1 轨 Drums / 2067 notes（不删鼓点） |

other strict 后 9 轨为：Acoustic Piano 3275、Chromatic Percussion 160、Organ 760、Guitar clean 422、Guitar distortion 712、Strings 845、Brass 23、Reed 29、Pipe 46。
注：仍可能有模型把同源乐器误分到多个 Program 的情况（如钢琴/吉他），严格模式是保守降噪，不是真实声源真值。

## 4. 测试

- Python 46/46 PASS（新增严格的 stem 过滤、跨轨去重、碎片轨清理回归测试）
- MT3 分轨 UI stub：8/8 PASS
- AI engine 14/14、UI regress 9/9、Basic Pitch e2e 26/26 PASS
- 真实 raw MIDI strict 转换统计见上

## 5. 使用注意与进一步提升

- 必须重启 8792 MT3 服务（新 service.py/stemFilter、track_organizer），并刷新前端页面。
- 重新识别已有歌曲后，other 默认多轨+严格整理；如仍觉得轨太多，可取消“other 保留多轨”或取消“严格整理”；UI 的“最短/置信度/音域”也可手动调整。
- 进一步提升准确率的最大瓶颈仍是 4 路 Demucs + MT3 本身：
  - 推荐使用 6 路 htdemucs_6s（piano/guitar 单独 stem），需要新增权重与 UI/服务 6 stem 支持（需另行授权下载/安装）；
  - 尽量用无损 WAV/FLAC 输入；
  - MT3 当前没有 per-note confidence，不能按置信度做伪过滤；
  - 不训练/微调模型的前提下，无法保证旋律完全“干净”；建议结合选区/短片段与人工轨道编辑。
- 未提交、未推送；无 commit SHA。

## 6. 修改文件

- server/ai/mt3/{track_organizer.py,midi_ir.py,service.py}
- js/ui/transcribe.js、js/transcribe/{eventir.js,pipeline.js,musicir.js}
- test/ai/mt3-stub-server.mjs、test/ai/mt3-stem-ui-check.mjs
- server/ai/mt3/tests/{test_track_organizer.py,test_long_audio.py}
- README/API/报告：无需提交的本地文档同步更新
