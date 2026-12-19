# 阶段二第 3 阶段：YourMT3+ 轨道结构修复与长音频支持

> 执行日期：2026-12-18（本机 Windows 10 x64 / i5-7200U / 8GB RAM / CPU 推理）
> 约束：未训练/微调、未使用 AutoDL/WSL2/CUDA/Text2midi；未修改 DAW 核心 schema；未重写 Basic Pitch；未复制上游源码进仓库；未提交/推送。

## 结论摘要

- **目标 A（轨道修复）已定位真实根因并落地**：YourMT3+ 的每个 Program 是模型预测标签，不是真实声源；上游 note_event2midi() 每个 Program 写一条 MIDI Track，原管线把每个 Program 直接当独立 DAW 轨道，没有跨 Program 组织。真实模型输出 chords.wav 时，单一钢琴源被模型分为 Electric Piano(12 notes) + Guitar(clean)(2 notes)，原转换得到 2 条不同乐器轨道；新增 track_organizer 后 preserve 保持 2 轨、conservative/automatic 合并为 1 轨（14 notes、来源可追溯、validateIR 通过）。已知的多乐器输出（15s 9 轨/28s 7 轨）在 automatic 下保持原样，不误合并。
- **目标 B（长音频）已完成**：复用上游分块/解码/时间对齐设施，默认解除 30s 硬限制，逐 batch 推理并显示真实进度；31s、60s 真实模型 HTTP e2e 均完成并通过 MIDI/Event IR v2 校验；内存不足时安全拒绝，不伪造部分结果。
- 自动化：Python 36/36 通过；真实短/长音频 e2e 通过；AI engine 14/14、UI regress 9/9、Basic Pitch e2e 26/26、MT3 UI stub（31s）20/20。
- **真实浏览器 UI（>30s，真实服务）标记 BLOCKED**：本机当前可用内存下同时启动浏览器+模型风险高，未强行重复运行；真实服务 HTTP 31s/60s 与 Stub UI 31s 已分别通过，不能把 stub 说成真实模型 UI 测试。

## A. 轨道问题

### A1. 根因审计（基于真实 MIDI，而非仅代码推测）

检查过的链路与真实文件：
1. 上游模型输出：真实 checkpoint 在 CPU 上推理；模型给每个音符/事件预测 Program 类别，不存在独立“音源 ID”。
2. 上游 MIDI 解码：amt/src/utils/midi.py::note_event2midi() **按 Program 排序后为每个 Program 新建一条 MIDI Track**；非鼓轨道按 Program 顺序分配 Channel 0..8,10..14，鼓固定 channel 9；program 100/101（Singing Voice / chorus）写到 MIDI program 65/53，但 track_name 保留 Singing Voice 等名称。上游 model_helper.transcribe() 只是一次性写一个 SMF type 1 MIDI。
3. midi_ir.py：按 (midiTrack, channel, program) 汇总音符，正确解析速度/时间/Tempo；没有跨 Program 合并；保留 track_name/program/channel。
4. scripts/midi-to-ir.mjs：每个解析轨道构造一个 Event IR track；instrument 由 track_name/program 映射（Singing Voice 依赖 track_name 才能映射为 vocals，否则 program 65 会落到 woodwind 类）；不删除/合并轨道。
5. eventir.js：Event IR v2 保留多个 track、event.source、track.source；validateIR 通过。
6. musicir.js/eventimport.js：UI 导入时每个 IR track 变成 DAW 轨道，轨道 instrument/role 决定音色/卷帘显示；不会自动把同源 Program 合并。
7. 前端：识别面板直接展示 IR 的所有轨道；此前没有轨道整理策略，也没有跨 Program 诊断。

真实 MIDI 证据（结果文件：server/ai/mt3/results/real_track_audit_result.json，原始文件：real_model_chords_raw.mid、runtime/model_output/ 下的 mt3_task_*.mid）：
- **chords.wav（单声源合成钢琴，ground truth 15 notes）真实模型输出**：type 1，2 个有音符的 MIDI Track：
  - track 1 Electric Piano：program 2 / channel 0 / 12 notes；
  - track 2 Guitar (clean)：program 24 / channel 1 / 2 notes（pitch 74 @2.47-3.03s、72 @3.47-4.02s）。
  - 这两条 Guitar 音符对应 ground truth 中原本属于钢琴旋律的音符（ground truth: 74 @2.50-3.05s、72 @3.50-4.05s），不是重复音，也没有相同 (pitch,onset) 的 Electric Piano 重复；模型把同一声源的部分音符分到了 Guitar Program。
  - 现有管线（阶段 2）对这份真实 MIDI 实际产生 **2 条轨道：Electric Piano + Guitar (clean)**，这正是用户看到的“同一声源被拆成不同音色轨道”。
- **用户目录里已有真实输出（来源音频未提供，不能断言其真实声源数）**：
  - mt3_task_31d4736acf06.mid：9 个有音符轨道（Acoustic Piano 14 / Guitar clean 80 / Guitar distortion 8 / Bass 25 / Strings 32 / Brass 2 / Reed 12 / Singing Voice 8 / Drums 171），352 notes，length 15.43s；各轨道时间/音高有重叠；原管线生成 9 轨。
  - mt3_task_07fc7a03e94f.mid：7 个有音符轨道（Acoustic Piano 310 / Organ 142 / Guitar distortion 78 / Bass 138 / Strings 80 / Synth Lead 44 / Drums 281），1073 notes，length 28.67s；原管线生成 7 轨。
  - 这些文件能证明模型确实输出多 Program/多 MIDI Track，且原管线忠实拆成多轨；没有对应原音频/人工标注时，不能断言其中哪些是真实乐器、哪些是误分。自动策略在它们上保持 9/7 轨（见 A3）。
- **vocadito_14.wav（单声源人声，12.2s）真实模型输出**：只有 1 个 Singing Voice 轨（30 notes）；vocadito_10（9.1s）也只有 Singing Voice 轨（22 notes）。说明并非所有单人声都会拆分；拆分取决于模型对具体音频的 Program 预测。
- 模型**不在当前推理路径提供 per-note/per-track 置信度或概率**（只有 token id；上游写 MIDI 固定 velocity=100）；不能假装有乐器置信度可用于合并，只能使用时间/音高/重复/大小等结构证据。
- 同一 MIDI Channel 重复映射问题：检查真实文件每轨一个 channel，没有发现重复 channel；midi_ir 按 (track, channel, program) 分组也不会把同一 channel 重复映射；当前异常不是 channel 重复造成。
- 结论：**根因是“模型 Program 预测不稳定/同源音符被分到多个 Program” + “系统把 Program 当作真实声源轨道”共同作用**，而不是 MIDI 解析器把单个 Program 拆开，也不是前端重复导入。

### A2/A3. 修复设计与实现

新增独立后处理模块：server/ai/mt3/track_organizer.py（不修改 MIDI 基础解析器，不修改上游源码）。位置：midi_ir.py 解析 MIDI 后、scripts/midi-to-ir.mjs 构造 Event IR 之前。

策略（可配置 --track-policy / MSP_MT3_TRACK_POLICY / 任务 options.trackPolicy；前端提供下拉）：
- **preserve**：完全保留模型原始 Program 轨道；仅补充稳定 id/origin 元数据。
- **conservative**：吸收“很小、嵌入宿主”的碎片轨道：片段 <=4 notes、<=20% host notes、<=35% host note span，片段音高集合在 host 音高集合中的覆盖率 >=90%，时间包含（含 max(0.1, min(0.5, 5% host span)) 余量）>=90%；鼓轨永不与旋律轨合并；不删除重复音（dedupe_duplicates=false）。
- **automatic（默认）**：片段 <=16 notes、<=25% host notes、<=40% host span、音高覆盖 >=80%、时间包含 >=80%；另合并高近重复音轨（小轨 >=60% notes 在宿主有同 pitch/近 onset/近 offset 的匹配）；合并后严格近重复音（同 pitch、onset 差<=0.04s、offset 差<=0.08s）才删除并记录 provenance。
- 选择：先计算每个片段的最佳宿主（评分含包含度、音高覆盖、宿主/片段大小比）；宿主本身是片段候选时不合并，避免不安全链式合并；处理顺序/结果确定；多片段可并入同一宿主。
- 证据不是声源分离 ground truth；不把不同真实乐器无条件合并；无法可靠判断的轨道保持独立，记录 unmergedCandidates + warnings。

可追溯元数据（Event IR v2 source/track/event，不改变 DAW 核心 schema）：
- 每个原始轨道 id 形如 mt3-midi-<midiTrack>-c<channel>-p<program>；每个事件 ev.source 保留 originTrackId/originNoteIndex/midiTrack/channel/program/instrumentHint/name/isDrum/originId。
- 输出轨道 source.mergedFrom 记录被吸收轨道的 id/name/program/channel/noteCount/metrics/reason，source.originalTrackIds/programs/channels 汇总。
- 根 source.trackOrganization 记录 policy/thresholds/inputTracks/outputTracks/merges（from/into/metrics/noteMappings/droppedDuplicates/duplicatePairs）/unmergedCandidates/stats/disclaimer；原 MIDI 文件仍在 runtime/model_output 保留。
- Event IR 结构仍为 v2；track/event source、extra 为现有兼容扩展位；validateIR 通过。

修改文件：
- 新增 server/ai/mt3/track_organizer.py
- 修改 server/ai/mt3/midi_ir.py（organizer 接入、稳定 track id/origin、策略参数、错误）
- 修改 scripts/midi-to-ir.mjs（使用给定 id，保留 track.source/event.source/root trackOrganization/provenance）
- 修改 server/ai/mt3/service.py（任务 trackPolicy 选项/默认、转换传递）
- 修改 js/ui/transcribe.js（轨道策略下拉 + 音频时长/预计分段显示 + 长音频提示/取消说明）
- 新增 server/ai/mt3/tests/test_track_organizer.py
- 文档：API.md、README.md、本报告

修复前后对比（真实模型 chords MIDI 经真实转换器）：
| 策略 | IR tracks | notes | 合并记录 | validateIR |
| --- | --- | --- | --- | --- |
| preserve | 2（Electric Piano + Guitar clean） | 14 | 0 | ok |
| conservative | 1（Electric Piano） | 14 | Guitar(clean) 2 notes -> Electric Piano | ok |
| automatic | 1（Electric Piano） | 14 | 同上；无重复音丢弃 | ok |
| 用户 15s 文件 | 9 -> 9（automatic） | 352 -> 352 | 0；Brass 保持独立并给诊断 | 原始 IR 规则不变 |
| 用户 28s 文件 | 7 -> 7（automatic） | 1073 -> 1073 | 0 | — |

自动策略在用户 15s 文件的诊断：Brass 2 notes 是疑似小片段，但与候选宿主时间包含度不足（0.00<0.80）所以保持独立并写 unmergedCandidates/warning。

### A4. 无法可靠判断的情况
- 两个较大轨道（例如 15s 文件里的 Guitar clean 80 notes 与 Singing Voice/Reed 等）之间没有严格重复或小片段证据，automatic 不合并；可能仍有模型误分的多轨。
- 真实多乐器中一个很小的真实乐器片段，如果恰好落在另一乐器的时间/音高范围内，会被 conservative/automatic 当作碎片吸收；这是启发式误合并风险，因此提供 preserve 与诊断/警告，不能声称声源识别准确率。
- 用户 15s/28s 音频的原始文件/ground truth 未提供，无法量化其真实应保留轨道数。

## B. 长音频

### B1. 30 秒限制来源审计与处理
检查到的来源与处理：
- server/ai/mt3/service.py：ServiceConfig.max_audio_sec、上传时 duration > max_audio_sec 拒绝、CLI/env 默认。改为默认 0（不设硬时长上限）；仅当显式 >0 时才拒绝并返回 413。新增分段资源检查：estimatedSegments=ceil(duration*16000/32767)，要求 可用内存 >= min_task_available_mb(默认400MB) + estimatedSegments*segment_estimate_mb(默认0.5MB)，否则 503 low-memory。
- server/ai/mt3/runtime.py：max_audio_sec 检查与默认；改为默认 0/可选；新增相同分段估算与 batch 级内存检查；默认 batch_size=2。
- server/ai/mt3/tests/e2e_real.py：默认 max-audio-sec 改为 0；新增 e2e_long_real.py。
- js/ai/adapters/mt3.js：capabilities.maxSeconds 从 300 改为 null（不再宣称 300s 硬上限；服务仍按资源保护）。
- js/ui/transcribe.js：无 30s 硬校验；新增“音频 Xs · 预计 N 个 2.048s 模型窗口”显示；进度由服务真实分段驱动；取消文案区分分段边界。
- js/ai/engine-manager.js / local-service.js：检查确认无 30s 限制；任务 timeout 足够；无独立音频时长拒绝。
- FastAPI 上传：保留 max_upload_bytes=256MB 文件大小保护；不再以 30s 拒绝；soundfile 解析时长。
- 上游 model_helper.transcribe / YourMT3：上游没有 30s 限制；上游 slice_padded_array 本来支持任意长度。此前限制是本仓库服务/运行时人为加上的。
- 文档/测试/stub 中默认 30s 的示例/限制已同步为 0 或可选显式限制。

### B2. 分段机制与时间轴对齐
- 模型窗口：32767 samples @16kHz = 2.0479375s（非重叠；上游 slice_padded_array(x, input_frames, input_frames, pad=True)）。
- 复用上游：
  - torchaudio 读取/单声道/重采样 16k（与上游一致）；
  - slice_padded_array 分段；最后不足窗口由上游零填充；
  - model.inference_file(bsz=batch_size, audio_segments=batch)（每批默认 2 个窗口；上游原 bsz=8，本机为内存安全降低 batch）；
  - task_manager.detokenize_list_batches(..., batch_starts, return_events=True) 每批解码；
  - merge_zipped_note_events_and_ties_to_notes()、mix_notes() 合并/处理 tie/通道；
  - write_model_output_as_midi() 只写一个最终 MIDI，**不拼接每段 MIDI 文件**。
- 时间映射：start_secs_file = [input_frames * i / sr_model for i in range(n_segments)]，按全局段索引计算；每批解码传入对应 batch_starts；各段绝对时间进入同一 note_events 列表，最终统一 MIDI/IR 时间轴。Tempo 由上游 MIDI 默认 120 BPM（上游 note_event2midi 未写 set_tempo），midi_ir 按 tempo map 解析；本轮真实 31s/60s MIDI 无 tempo 变更，默认 120。
- 31s/60s 实测：31s -> 16 段/8 batches，MIDI length 30.13s，IR duration 30.130208；60s -> 30 段/15 batches，MIDI length 60.07s，IR duration 60.069792（末段零填充/边界导致约 0.07s 尾部差异，属于需注意的边界风险）。
- 无重叠窗口：沿用上游原生非重叠 2.048s 窗口；音符跨窗口时上游通过 tie/last_activity 机制处理，但没有额外重叠上下文/去重；可能产生边界截断/重复风险，见 D。

### B3. 内存与任务管理
- 始终单模型、单 worker、FIFO 串行；启动不加载；加载前 600MB 阈值（不变）；任务前 400MB 阈值（不变，未降低）。
- 逐 batch 推理（默认 batch=2），每批解码后释放 token 数组；不一次性保存所有段 token；音频段张量全量仅约 n*128KB；完成/异常/取消后释放张量和临时音频；任务临时上传文件任务后删除。
- 每批前检查可用内存（min_task_available_mb），低于阈值立即安全失败：state=failed/errorCode=low-memory，不返回部分结果；实测低内存条件下曾在 60s 推理后段（接近结束的批次）安全拒绝（285.5MB < 400MB），验证了保护；不会降低阈值强行通过。
- 任务 metrics 记录 before/before_inference/after_inference/after_convert/after 的 RSS/峰值工作集/系统可用内存、timings、audio_info、resample_calls、segment_sec、estimated_segments。
- 资源保护：max_upload_bytes=256MB；min_available_mb=600MB（load）；min_task_available_mb=400MB；estimatedSegments*segment_estimate_mb(0.5MB/段) 加入所需内存；max_queue=4；可选显式 max_audio_sec>0；不设未经验证的巨大固定时长上限。

### B4/B5. 进度、取消与资源策略
- 真实进度（基于已完成段）：音频解析 0.02 → 音频预处理 0.10 → 分段推理 0.12..0.90（按 completedSegments/totalSegments）→ 合并分段 0.92 → 写入 MIDI 0.96 → Event IR 转换 0.98 → 完成 1.0；任务返回 estimatedSegments/segments/batches/completedSegments/progressStage；前端进度条显示“分段推理 2/16 段”等真实标签。
- 取消：queued 立即 cancelled；running → state=cancelling；长音频 runtime 在每个 batch 边界检查，当前 batch 返回后抛 cancelled（cancelStage=segment_boundary），服务丢弃结果并释放；当前 batch 内不可安全中断，不伪造立即停止。真实短 e2e 的 running 取消仍为 cancelling→cancelled 且无 result。
- 实现仅调用上游函数，未修改上游源码。

## C. 测试结果

三类测试分开报告（2026-12-18，实际运行结果）：

### 1. 自动化测试
| 测试 | 结果 | 说明/耗时 |
| --- | --- | --- |
| Python unittest（全部，36 tests） | PASS | 4.9s；含 test_midi_ir 6、test_service_unit 12、test_service_http 5、test_track_organizer 8、test_long_audio 5；使用 mock runtime 的测试已明确标注，MIDI 转换使用真实 Node validateIR |
| 轨道组织：规则/保留多乐器/碎片合并/重复音/诊断/来源/IR | PASS | test_track_organizer 8/8；真实 MIDI 转换验证见 A |
| 长音频资源保护（31s 默认不拒绝、显式 cap、过载拒绝、策略非法、分段取消） | PASS | test_long_audio 5/5 |
| MIDI 多轨/Tempo Map/空轨/unmatched/类型错误/IR 校验 | PASS | test_midi_ir 6/6 |
| AI Engine Manager / Adapter 协议 | PASS | test/ai/engine-check.mjs 14/14 |
| 识别 UI 回归 | PASS | regress-check 9/9 |
| Basic Pitch 原流程 | PASS | audio-transcribe/e2e.mjs 26/26（含 MP3、编辑、导入、导出） |
| MT3 UI stub（31s 音频，非真实模型） | PASS | mt3-ui-check.mjs 20/20；含 31.00s/16窗口显示、轨道策略下拉、进度/结果/导入/卸载 |
| 真实模型浏览器 UI（>30s） | BLOCKED | 未运行真实浏览器+真实模型的长音频完整验收；原因见下；不把 stub 结果当真实模型 |

### 2. 真实模型测试（真实权重、真实 CPU、真实 HTTP/uvicorn）
- 短音频回归（e2e_real.py，3s）：PASS；load HTTP 26.22s（import 19.11s + load_total 4.98s），推理等待 2.11s（segments=2、batches=1），MIDI 122 bytes/7 notes/type1，IR validateIR ok 1 track/7 events；peak 1150.5MB；排队取消/运行取消/卸载/重载/关闭通过（unload released=true，reload 6.41s）。结果：real_e2e_result.json。
- 31s 音频（e2e_long_real.py）：PASS；segments 16、batches 8（batch=2）；等待 19.27s；runtime inference 18.81s、preprocess 0.041s；MIDI 732 bytes、type1、2 tracks、74 note_on、length 30.13s；IR validateIR ok 1 track/74 events（Singing Voice）；peak working set 1140.9MB；system available 1447.7→1439MB；结果：real_long_e2e_result.json、real_long_ir_31s.json、real_long_output_31s.mid。
- 60s 音频（e2e_long_real.py）：PASS；segments 30、batches 15；等待 31.45s；runtime inference 31.08s、preprocess 0.066s；MIDI 1409 bytes、type1、2 tracks、148 note_on、length 60.07s；IR validateIR ok 1 track/148 events；peak 1140.9MB；system available 1434.2→1156.5MB；结果：real_long_e2e_result.json、real_long_ir_60s.json、real_long_output_60s.mid。
- 真实模型 60s 运行在测试时系统可用约 2.5GB；加载后模型 RSS 约 1104MB。早前一次系统可用仅约 0.8GB 的尝试在 60s 推理后段（接近结束的批次）因 285.5MB<400MB 触发安全拒绝（未返回部分结果）；释放内存后重试 31s/60s 均 PASS，说明资源保护与重试边界真实有效，未降低阈值。
- 真实轨道审计：PASS（A 节；real_track_audit_result.json，chords preserve 2 -> automatic 1，validateIR ok；用户 15s/28s 保持 9/7）。

### 3. 浏览器 UI 真实验收
- MT3 UI stub 31s：PASS（20/20；非真实模型，仅 UI 协议/交互/导入验证）。
- 真实模型 UI（>30s）：**BLOCKED**。原因：本机 8GB RAM，测试时 msedge/DSH 等常驻占用高；真实模型加载/推理峰值约 1.14GB，真实浏览器+真实模型同时运行有严重换页风险。阶段 2 曾实测真实 UI（3s）在低内存时模型推理因换页耗时约 4分55秒并超时；本阶段未在低内存条件下强行启动真实 UI 长音频验收，避免系统假死。真实服务端 HTTP 31s/60s 已验证；stub UI 31s 已验证；真实 UI 需关闭其他内存占用程序/增加内存后复测。
- Basic Pitch UI 回归：PASS（26/26）。

## D. 风险与遗留问题
- 模型识别质量：本轮仅验证流程/结构，未做人工资质准确率评测；chords fixture 模型漏掉 ground truth 的部分音符/八度（15 notes 中输出 14 notes），不能把输出轨道数或合并结果当真实声源数。
- 轨道组织是启发式：基于音符大小/时间包含/音高集合/近重复；可能对真实小编制乐器片段误合并，或对较大同源拆分不合并；15s/28s 用户文件仍为 9/7 轨，无法判断哪些是真实乐器；preserve 可完全保留，诊断字段提供依据。
- 长音频边界：沿用上游非重叠 2.048s 窗口，无额外 overlap 上下文；跨边界音符依赖上游 tie 逻辑，可能截断/重复；最后不足窗口零填充，60s 输出 length 60.07s 略超原音频（0.07s），需后续做边界裁剪/重叠一致性评估。
- 长音频内存：模型 batch=2 峰值约 1.14GB；虽然 31s/60s 在可用内存约 2.5GB 时通过，但本机 8GB + 浏览器/其他程序时可能触发 400MB 安全拒绝；600MB 加载阈值与 400MB 任务阈值未降低；真实 UI 完整长音频验收 BLOCKED。
- 取消：只能在 batch 边界（默认 2 个 2.048s 窗口）生效，不能立即终止当前 batch 内推理；符合“不伪造立即取消”要求但延迟取决于 batch 大小。
- 分段资源估算 0.5MB/段为保守经验值，未在所有格式/码率下做压力测试；上传大小仍限 256MB；极长音频会因估算/内存保护被拒。
- 上游源码/许可证差异（GPL-3.0 vs HF Space Apache-2.0）仍未解决；服务仍只引用仓库外目录（当前稳定副本 C:\Users\xuyang\AppData\Local\MusicStudioPro\yourmt3_space），未复制进主仓库，不宣称再分发授权。
- 未做 Text2midi、GPU/WSL2 训练等后续规划内容。

## E. Git

- 未提交、未推送（用户要求未经明确要求不提交）。
- 修改本阶段相关：
  - server/ai/mt3/track_organizer.py（新增）
  - server/ai/mt3/midi_ir.py
  - scripts/midi-to-ir.mjs
  - server/ai/mt3/runtime.py
  - server/ai/mt3/service.py
  - js/ui/transcribe.js
  - js/ai/adapters/mt3.js
  - server/ai/mt3/tests/：test_track_organizer.py、test_long_audio.py、helpers.py、test_service_unit.py、test_service_http.py、e2e_real.py、e2e_long_real.py
  - server/ai/mt3/tests/test_*.py 更新
  - server/ai/mt3/README.md、API.md
  - docs/ai/phase2-3-track-organization-long-audio.md（本报告）
  - server/ai/mt3/results/：real_e2e_result.json、real_long_e2e_result.json、real_long_ir_31s.json、real_long_ir_60s.json、real_long_output_31s.mid、real_long_output_60s.mid、real_track_audit_result.json、real_model_chords_raw.mid、real_track_audit_chords_*_ir.json、real_long_* 等
  - test/ai/mt3-stub-server.mjs（limits 同步）、test/ai/mt3-ui-check.mjs（31s/轨道策略断言）
- 既有未提交修改保留：.gitignore、README.md、start-all.bat、js/ai/adapters/local-service.js、server/ai/README.md、docs/ai/phase2-0..2 等（阶段 1/2）。
- 未提交：模型权重（models/* 已忽略）、.venv、runtime 临时产物、test/ai/out 截图。
- 未修改：DAW 核心 schema、Basic Pitch 实现、server/separate/.venv、config/models.json（除无）。
- 具体 git status/diff 以最终工作区为准；无 commit SHA。
