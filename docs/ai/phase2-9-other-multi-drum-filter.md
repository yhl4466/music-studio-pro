# 阶段 2-9：other 多轨保留 + 鼓组短音符过滤修复

> 用户反馈：分轨优先后“好像有两个轨合并了”，同时发现“鼓组轨也没了”。
> 本阶段未训练/微调、未改模型权重、未提交。

## 1. 根因

### 1.1 轨道合并（Other stem）

- Demucs 当前只有四路：vocals / drums / bass / other。
- other 仍包含钢琴、吉他、弦乐、管乐等多种真实乐器；阶段 3.1 为满足“每 stem 单轨”把 other 的多个 MT3 Program 轨道也强制合并成一条（5100+ 音符的“和弦垫”），所以用户看到多个乐器被合并。
- 修复方案：UI 新增“other 保留多轨”复选框（默认开启）。Vocals/Drums/Bass 仍强制单轨；other 走 MT3 多 Program 轨道 + 自动轨道整理，保留各自 instrument/role/name。关闭复选框可恢复旧行为（other 也强制单轨）。

### 1.2 鼓组轨消失（时长过滤）

- 真实 269s 歌曲的 4 个 stem 原始 MIDI 统计：
  - drums 2067 notes，所有音符时长仅 0.0094–0.0104s；
  - bass 1371 notes，other 7226 notes，vocals 623 notes。
- UI 默认“最短 50ms”过滤器对所有轨道生效，导致整条 2067 个鼓点全部被过滤掉；鼓组轨变空后在导入时被跳过，所以看起来鼓组轨没了。
- 修复：过滤器和可见轨道逻辑对鼓组轨跳过 minDuration 过滤（鼓点本来就是短事件，不需要 50ms 持续）；MT3 的旋律轨仍保留用户设置的 minDuration。鼓组轨重新显示/导入。
- 同时此前另一个问题：Node 转换器把含有少量误判鼓音符的整条旋律 stem 标成 Drums，已在前一阶段修复（阶段 2-8）。

## 2. 修复细节

- server/ai/mt3/midi_ir.py：convert_midi_to_ir 增加 stem_mode（force/multi）；multi 时不做强制单轨。
- server/ai/mt3/service.py：options 支持 stemMode force/multi（默认 force）；任务快照/元数据透传；非法值 400。
- js/ui/transcribe.js：
  - 新增“other 保留多轨”复选框（默认勾选，持久化 mpMt3OtherMulti）；
  - 请求 options 对 other 发送 stemMode=multi，其余 stem force；
  - makeMt3StemMeta 多轨不再借用首轨名称/乐器；buildMergedIR 保留每条 Program 轨的 name/instrument/role；
  - 状态/META 文案更新。
- js/transcribe/pipeline.js：多轨 stem 使用每条 t.name/t.instrument/t.role。
- js/transcribe/eventir.js 与 js/ui/transcribe.js：filterIR/visibleTracks 对鼓组轨跳过 minDuration（默认 50ms）；鼓组轨不会被清空；eventPass 支持 isDrum。
- test/ai/mt3-stub-server.mjs / test/ai/mt3-stem-ui-check.mjs：stub 的 other multi 返回 2 轨，drum 事件时长改为 10ms；验证 other 多轨 + 短鼓点保留。

## 3. 测试

- Python 44/44 PASS（新增 organizer multi 测试、服务 stemMode 测试；原有全部通过）
- MT3 分轨 UI stub：7/7 PASS
  - 4 stem，other 2 轨，共 5 轨；
  - 10ms 的鼓点未被 50ms 默认过滤掉；
  - 导入：人声/鼓组/贝斯/其他·Acoustic Piano/其他·Strings 共 5 轨。
- AI engine 14/14、UI regress 9/9、Basic Pitch e2e 26/26 PASS。
- 真实转换器验证：其他 stem 原有 5100+ 音符被单轨合并；改 multi 后保留多 Program 轨；鼓组 raw 2067 notes 10ms 可由修复后的过滤器保留。

## 4. 提升准确性的建议与现状

已做：
- 默认 other 多轨，避免把真实不同乐器压成一条；已知 stem 仍单轨避免模型再拆；
- 鼓组短音符不再被 minDuration 过滤；
- 保留 MT3 Program 原始来源/轨道整理 provenance，便于人工修正。

进一步提升（未擅自新增模型/训练）：
- 当前 Demucs 为 4 路 htdemucs；other 仍含钢琴/吉他/弦乐/管乐，MT3 在这些乐器之间仍可能误分。要明显提升需要 htdemucs_6s（piano/guitar 单独 stem）或更好分离模型；需下载/安装新权重并扩展 UI 的 6 stem 支持，可另行授权实施。
- 使用无损 WAV/FLAC 作为输入，避免 MP3/AAC 压缩与转码损失。
- 调整 UI 的“最短/置信度/音域”过滤：对旋律轨可适当降低最短时长以保留短音，但会增加噪声；鼓组已豁免时长过滤。
- 目前 MT3 推理路径没有 per-note 置信度输出（confidence 为固定 1），无法按置信度自动删音；不建议用假置信度。
- 长音频仍需选区/较长等待；模型识别准确性不等于声源分离准确性。

## 5. 使用注意

- 必须重启 MT3 服务（新 stemMode 字段、track_organizer 修复）并刷新前端页面；旧进程不识别 stemMode，会把 other 继续强制单轨。
- 重启后重新识别/导入；旧结果里的鼓组短音符过滤问题需重跑（或在 UI 载入旧 IR 后重新过滤/导入；本次修复会保留短鼓点）。
- 未提交、未推送；无 commit SHA。
- 修改文件：server/ai/mt3/{midi_ir.py,service.py}, js/ui/transcribe.js, js/transcribe/pipeline.js, js/transcribe/eventir.js, test/ai/{mt3-stub-server.mjs,mt3-stem-ui-check.mjs}, server/ai/mt3/tests/{test_track_organizer.py,test_long_audio.py}, README/API/phase reports。
