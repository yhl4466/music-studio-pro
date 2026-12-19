# 阶段 2-4：分轨优先（Demucs → YourMT3+ 逐 stem 强制单轨）


> 后续结论（阶段 3.2）：4:37 歌曲实测 single stem `other` 运行 >39 分钟仍未完成，前端 30 分钟超时；因此整首长音频不再使用 YourMT3+，改走 Basic Pitch/选区，详见 docs/ai/phase2-5-long-audio-timeout-guard.md。
> 触发：用户反馈阶段 3 的启发式轨道整理仍可能无法阻止同一声源被拆成多条轨道，建议先分轨再识别，识别模型不再分轨。
> 本阶段没有训练/微调、没有新增模型权重、没有复制上游源码、没有提交/推送。

## 1. 问题与判断

- 阶段 3 的 track_organizer 只能处理小碎片/高重复轨；对较大或不够相似的 Program 拆分无法可靠合并，强行合并又可能吞并真实多乐器。
- 复核上游 YourMT3+ 后确认：模型没有可用的单乐器/单 stem 约束，官方 Space 的 YMT3+ 也使用默认 mt3_full_plus 任务；因此“模型不再分轨”不能靠模型参数实现，必须在**管线层**实现：先分离，再按 stem 约束输出。
- 现有 Demucs 服务（server/separate，htdemucs，当前只有四路 weights）已经分为 vocals / drums / bass / other，适合作为分轨器；四路 other 仍可能包含多个乐器，这是本方案的已知边界。6-stem（htdemucs_6s）可进一步拆 piano/guitar，但当前未安装/未下载，未擅自新增权重。

## 2. 实现

### 2.1 前端（js/ui/transcribe.js）

- MT3 区域新增「先分轨再识别」复选框，**默认勾选**，状态保存在 localStorage（mpMt3StemFirst）。
- 勾选后：
  1. 检查现有 Demucs 分离服务（默认 http://127.0.0.1:8787，使用现有 SeparationService）；
  2. 调用现有分离 + 下载 stem 流程（4 stem：vocals/drums/bass/other）；
  3. 对每个 stem 依次调用 YourMT3+ 任务（AI Engine Manager 串行队列、单模型），任务 options 带 stem；
  4. 合并 4 个 stem 的 Event IR 为一条多轨结果；每个 stem 只导入一条轨道，名称为“人声/鼓组/贝斯/其他 · 模型主音色”。
- 分离服务不可用，或 MT3 服务健康信息没有 limits.stem_hint_supported=true（旧进程）时，明确回退直接多轨识别并显示原因；state 文案不会假装“强制单轨”。
- 取消：分轨优先模式复用 S.cancelRequested/sep.cancel/当前 MT3 任务 cancel；取消期间同步停止分离轮询或当前 MT3 任务，结果不暴露部分 IR。
- 直接多轨模式保留：取消勾选后仍是原来的单次 YourMT3+ 识别 + track organizer。

### 2.2 管线（js/transcribe/pipeline.js）

- runTranscribePipeline 新增可选 stemBackend/stemMeta：分离和下载继续复用现有逻辑，逐 stem 识别改由调用方（MT3 manager）执行；进度使用真实分离/下载/逐 stem MT3 任务进度。
- 保留每个 stem 的 track.source、IR 的 trackOrganization 到结果来源；合并结果根 source 增加 stemOrganizations/recognizer；stem 返回的 warnings 汇入结果 warnings。
- 分离输入仍是整段音频；选区仍走直接识别，避免把整段文件与选区时间轴混合。

### 2.3 后端（server/ai/mt3）

- track_organizer.py：organize_tracks(..., force_stem=None)；stem 允许 vocals/drums/bass/other。
  - 强制把所有非空 Program 轨道合并为一条；优先保留同名 Program 轨道（vocals→Singing Voice、drums→Drums、bass→Bass），否则取音符最多轨道；other 取音符最多的原轨道并保留其主音色。
  - 强制合并走 _merge_into，全部原轨道/音符 origin/merge 记录/丢弃重复音记录保留；强制合并的 kind='stem-force'，reason 标明这是管线约束，不是声源分离 ground truth。
  - warnings 明确提示 other 可能是多乐器、强制单轨的局限；无法判断/空结果不伪造。
  - trackOrganization 增加 forceStem/forceSingleTrack；source.originalTrackIds/originalNames 保留。
- midi_ir.convert_midi_to_ir(..., stem=None) 透传。
- service.py：
  - options 支持 stem 校验（非法返回 400 invalid-options）；任务字段 stem 可在 GET 任务中看到；
  - 转换时传 stem；健康 limits.stem_hint_supported=true；
  - 其他长音频/内存/取消/单任务队列策略保持不变。
- 未改 DAW 核心 schema。

## 3. 测试

### 自动化（全部 PASS）

- Python：39/39，约 4.2s（新增 stem 单轨/重复音 provenance/非法 stem 测试；原有轨道/长音频/服务测试全部通过）。
- MT3 直接 UI stub（31s）：21/21（新增“可关闭分轨优先”断言；默认勾选状态下显式关闭后走直接路径）。
- MT3 分轨优先 UI stub（31s，MT3 stub + 分离 stub）：8/8：
  - 默认勾选；4 个 stem 全部处理；状态“YourMT3+ 分轨优先 · 每 stem 强制单轨”；
  - 4 个 stem 各一轨导入（人声/鼓组/贝斯/其他），无 stub 假数据冒充分离。

### 真实模型/真实服务验证

使用本机已经运行的**真实** Demucs（8787，htdemucs）与真实 YourMT3+ 服务（8792，既有进程）验证；因为运行中的 MT3 进程是改动前启动的旧代码，不包含 stem 强制逻辑，所以识别请求先以 preserve 获取模型原始 MIDI，再用**新转换器**对同一份真实 MIDI 做 stem=other 强制转换：

- 输入 test/audio-transcribe/fixtures/chords.wav（5.2s 合成钢琴）；Demucs 分离结果：other RMS -21.8dB（其它三路近似静音）；
- 真实 YourMT3+ 对 other stem（preserve）：Electric Piano + Guitar (clean)，2 轨 / 17 notes；
- 新转换器 automatic + stem=other：1 轨 / 17 notes（自动 organizer 先按现有规则合并 2→1；forceSingleTrack=true，validateIR 通过）；
- 新转换器 preserve + stem=other：1 轨 / 17 notes；merges 中有 kind=stem-force，原始 2 轨与 17 notes 全部有 origin 记录（real_stem_other_forced_preserve_ir.json）；
- raw MIDI 与结果保存：server/ai/mt3/results/real_stem_e2e_result.json、real_stem_other_raw.mid、real_stem_other_forced_automatic_ir.json、real_stem_other_forced_preserve_ir.json。
- 注意：此真实测试绕过了旧运行进程的“强制 stem”步骤（旧进程忽略 stem 选项），只验证了分离真实音频 + 真实模型 + 新转换器；**端到端新服务/真实浏览器验收需重启 MT3 服务后复测**。当前没有降低任何内存阈值或伪造真实 UI 结果。

### 真实浏览器 UI

- MT3 分轨优先真实 UI：**BLOCKED / NOT RUN（需重启运行中的真实 MT3 服务 + 内存条件）**。原因：当前 8792 是改动前启动的进程，health 没有 stem_hint_supported；UI 会按设计回退直接识别并显示原因，不能用它验收新路径；同时本机 8GB、Demucs+MT3 同时加载时可用内存约 1.3GB，未强行再加载第二份 MT3 模型或重启用户服务。
- 建议复测：重启 start-all（或仅重启 server/ai/mt3/service.py），确认 health.limits.stem_hint_supported=true；打开 UI 保持「先分轨再识别」勾选；用 5s/31s 音频验证 4 stem 各一轨、other 警告、取消/卸载；若 other 为多乐器合成混音，应取消勾选使用直接多轨识别。

## 4. 已知限制与风险

- **other 仍含多乐器**：htdemucs 四路只有 vocals/drums/bass/other；other 可能含钢琴、吉他、弦乐、管乐等。强制单轨会把它们压成主音色单轨，可能损失多乐器结构；UI 提示 + 可取消勾选直接多轨。要更细粒度需要 htdemucs_6s 或额外模型（需用户授权安装新权重）。
- 分轨优先会让识别次数变成最多 4 次（每个 stem 一次），CPU 总耗时可能显著增加；模型仍只加载一份，任务串行；Demucs 服务与 MT3 服务同时常驻会提高内存压力，任务前内存阈值仍会安全拒绝。
- Demucs 分离质量/串音影响 YourMT3+ 识别；静音 stem 可能返回 0 note；四路 other 多乐器压轨已说明。
- 旧 MT3 服务不识别 stem 选项；必须重启。UI 端已做 capability gate，不会对旧服务假称强制单轨。
- 本阶段未训练/微调模型，未使用 GPU；未完成真实浏览器分轨 UI 自动验收，见上。

## 5. Git 状态

未提交、未推送。本阶段新增/修改（在阶段 3 未提交改动之上）：

- 新增：docs/ai/phase2-4-stem-first.md、test/ai/mt3-stem-ui-check.mjs、server/ai/mt3/results/real_stem_e2e_result.json、real_stem_other_forced_*_ir.json、real_stem_other_raw.mid
- 修改：server/ai/mt3/track_organizer.py、midi_ir.py、service.py、server/ai/mt3/README.md、API.md
- 修改：js/ui/transcribe.js、js/transcribe/pipeline.js
- 修改：test/ai/mt3-ui-check.mjs、test/ai/mt3-stub-server.mjs
- 测试：server/ai/mt3/tests/test_track_organizer.py、test_long_audio.py
- 未修改：DAW 核心 schema、Basic Pitch、Demucs 服务实现、模型权重；未提交任何权重/临时 runtime 产物（被 .gitignore 忽略）。
