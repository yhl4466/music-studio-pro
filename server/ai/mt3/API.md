# YourMT3+ 本地服务 HTTP API

服务入口：server/ai/mt3/service.py
默认地址：http://127.0.0.1:8792
前端适配器：js/ai/adapters/local-service.js + js/ai/adapters/mt3.js（完全复用现有协议，没有第二套任务协议）
启动示例：

~~~
set MSP_YOURMT3_SRC=C:\Users\xuyang\AppData\Local\MusicStudioPro\yourmt3_space
server\ai\mt3\.venv\Scripts\python.exe server\ai\mt3\service.py --port 8792
~~~

启动时不会加载模型（lazy）；必须先显式调用 /load。所有 JSON 响应均带 CORS 头，允许浏览器从本地静态页访问。

## 错误格式

所有错误 HTTP 响应包含：

~~~
{ "ok": false, "error": "人类可读的中文错误信息", "code": "stable-error-code", "detail": { ... } }
~~~

现有适配器会读取 error 字段并显示给用户。常见 code：
model-not-loaded (409), model-loading (409), engine-busy (409), low-memory (503),
queue-full (429), audio-too-long (413), audio-unsupported (415), unsupported-task-type (400),
invalid-options (400), validation-error (422), task-not-found (404), task-not-completed (409),
shutting-down (503), midi-ir-invalid (任务失败), midi-parse-failed (任务失败), node-missing (任务失败)。

## GET /health

返回服务是否在线、模型是否加载、队列/当前任务、系统/进程内存、限制与最近 load/unload 信息。示例字段：

~~~
{
  "ok": true, "engine": "yourmt3plus", "version": "mt3-service-1", "model": "yourmt3plus",
  "device": "cpu", "state": "not_loaded|loading|ready", "loaded": false, "loading": false,
  "busy": false, "queue": 0, "maxQueue": 4,
  "models": [{ "id": "yourmt3plus", "loaded": false, "state": "not_loaded", "device": "cpu",
               "modelVersion": "", "sourceRevision": "", "precision": "32", "maxAudioSec": 0,
               "checkpointSha256": "" }],
  "limits": { "min_available_mb": 600, "min_task_available_mb": 400, "max_audio_sec": 0, "segment_estimate_mb": 0.5, "track_policy": "automatic", "stem_hint_supported": true, "max_queue": 4 },
  "memory": { "system_total_mb": 8072.4, "system_available_mb": 1371.1,
              "process_rss_mb": 65.6, "process_peak_working_set_mb": 65.6 }
}
~~~

## GET /v1/models/{modelId}

返回指定模型状态（当前只支持 yourmt3plus）以及 limits、memory、lastLoad、lastUnload。

## POST /v1/models/{modelId}/load

显式加载真实 YourMT3+ 模型（CPU）。请求体可为空或 JSON {}。
行为：
1. 检查系统可用内存（默认低于 600MB 拒绝，503 low-memory）。
2. 校验 checkpoint 大小与 SHA256（与 config/models.json 一致后才加载）。
3. 在 runtime/amt/logs/... 下硬链接 checkpoint，导入上游 require 的 model_helper，执行 load_model_checkpoint(device='cpu', precision='32')。
4. 模型是单实例；加载/卸载/运行任务互斥；不会启动第二个模型实例。
5. 返回 loadMs、phases（import_ms、load_total_ms、torch_load_checkpoint_ms、model_init_approx_ms）、memoryBefore/memoryAfter、modelVersion（源码 git revision）。

重复加载返回 alreadyLoaded=true；已有任务排队的排队时拒绝 engine-busy。

## POST /v1/models/{modelId}/unload

显式卸载模型。存在运行/排队任务时拒绝（409 engine-busy）。
卸载后：
- 释放 Python 模型引用并执行 gc.collect()；
- 返回 unload.model_ref_released（weakref 校验模型对象是否已释放）；
- 记录卸载前后 RSS/系统可用内存。
不会承诺操作系统立即归还全部内存：torch 模块、分配器缓存可能仍保留（实测 RSS 卸载后约 840–1126MB，未完全下降）。这是 Python GC/Windows 分配器的真实行为，已在报告中记录。

## POST /v1/tasks

multipart/form-data 字段（与现有 MT3 Adapter 完全一致）：
- audio：WAV（推荐）/FLAC/OGG 文件（前端由 samples 编码成 WAV；服务端用 soundfile 检查时长）
- type：transcribe
- model：yourmt3plus
- options：JSON 字符串（例如 {"sampleRate":22050}，目前只记录，不改变模型配置）

约束：
- 模型未加载 → 409 model-not-loaded（不会隐式加载；前端在 run 前会先 probe/load）
- 默认 max_audio_sec=0（不设硬时长上限）；显式设置 >0 时超过才返回 413 audio-too-long。
- 长音频资源保护：按 ceil(duration*16000/32767) 估算分段数；要求 可用内存 >= min_task_available_mb(默认400MB) + 分段数*segment_estimate_mb(默认0.5MB)，不足返回 503 low-memory；上传文件大小上限默认 256MB。
- options 支持 trackPolicy：preserve / conservative / automatic（默认 automatic，也可用 MSP_MT3_TRACK_POLICY 或 --track-policy）。
- options 还支持 stem：vocals / drums / bass / other。传入时服务在转换阶段把该 stem 的所有 Program 轨道强制合成一条输出轨（来源/节目信息保留在 source.trackOrganization.merges 与每个 event.source 中）；vocals/drums/bass 强制对应乐器名，other 取 note 最多的原始 Program 乐器并给警告。该字段需要新版服务；/health.limits.stem_hint_supported=true 表示支持。
- options 支持 stemMode：force（默认，强制单轨）或 multi（保留该 stem 的 MT3 多 Program 轨道；仅对 other 等本身多乐器的 stem 有意义）。API 任务字段/响应增加 stemMode；UI 默认对 other 发送 multi。
- options 支持 stemFilter（bool）、minTrackNotes（int，默认 0）、dedupeCrossTrack（bool）：严格模式按 stem 过滤串音、去少于 N 音的碎片轨、去跨 Program 近重复音；过滤 provenance 在 source.trackOrganization 中。
- 系统可用内存 < min_task_available_mb（默认 400MB）→ 503 low-memory
- 队列已满（默认 4 个）→ 429 queue-full
- 单进程、单 worker 线程、FIFO 串行；同一时间只执行一个推理任务

响应（200）：任务快照（含 taskId/id、state=queued、progress、label、estimatedSegments、durationSec、trackPolicy、metrics 等）。

## GET /v1/tasks/{taskId}

任务状态查询。state：
- queued：排队中
- running：正在推理/转换
- cancelling：正在执行的任务收到了取消请求，但上游推理无法安全中断；等当前推理返回后转为 cancelled
- completed：成功，result 为 Event IR v2
- failed：失败，error/errorCode 明确
- cancelled：已取消，result 为空

公共字段：id/taskId、state、progress、label、audioName、durationSec、estimatedSegments、segments、batches、completedSegments、trackPolicy、progressStage、createdAt/startedAt/endedAt、
cancelRequested、cancelStage、error、errorCode、inferenceMs、metrics、midiPath（推理完成后）、result（仅 completed）。

长音频真实进度阶段：音频解析(0.02) → 音频预处理(0.10) → 分段推理(0.12..0.90，按已完成段数计算) → 合并分段(0.92) → 写入 MIDI(0.96) → 转换 Event IR v2(0.98) → 完成(1.0)。每 batch 默认 2 个模型窗口（--batch-size 可调）；进度只由实际完成的段驱动。
metrics 记录 before / before_inference / after_inference / after_convert / after 的 RSS、峰值工作集和系统可用内存，以及 audio_info/resample_calls。

## GET /v1/tasks/{taskId}/result

仅当任务 completed 时返回 {ok:true, taskId, state, result}；未完成/失败/取消返回 409 task-not-completed 并说明当前 state。

## POST /v1/tasks/{taskId}/cancel

取消语义（真实、不伪造）：
- 排队任务：立即移出队列并置 cancelled；返回 immediatelyCancelled=true、cancelStage=queued；后续不会执行推理。
- 正在执行任务：只记录 cancelRequested=true，state=cancelling；返回 immediatelyCancelled=false、interruptible=false。
  长音频分段执行时会在每个 batch 边界检查取消；运行中的任务先保持 cancelling，待当前 batch 返回后丢弃结果并置 cancelled（cancelStage=segment_boundary 或 after_inference，errorCode=cancelled，result 不返回）。当前 batch 内不能安全中断；不伪造立即停止。
- 已结束任务：返回 ok=false、alreadyFinished=true，不改变结果。

## 外部源码、Node 与许可证

- 上游源码不复制进仓库，通过 --source-dir 或 MSP_YOURMT3_SRC 指向本地外部目录；当前验证源码 revision：5e66c1ea173a8186e0d20432b841d3180cc015b5。
- 启动命令、源码获取方式见 README.md；许可证差异（GitHub GPL-3.0 / HF Space Apache-2.0 元数据与文件头）尚未解决，不宣称获得再分发授权。
- MIDI → Event IR v2 复用 js/transcribe/eventir.js 与 js/transcribe/musicir.js：Python 用 mido 解析 MIDI 后再调用 scripts/midi-to-ir.mjs 构造并 validateIR()。需要 Node.js >= 22.7（语法检测加载 .js ESM；本机验证 Node 24.19）；可用 MSP_NODE 指定 node.exe。
- 独立验证工具：node scripts/validate-ir.mjs path/to/ir.json。


## 轨道组织（阶段 3）

MT3 输出的每个 Program 并不等于真实声源；同一声源的部分音符可能被模型分到不同 Program。服务在 MIDI→Event IR 前使用 track_organizer.py 做可追溯的后处理：
- preserve：完全保留模型 Program 轨道；
- conservative：只吸收很小且被宿主轨道时间范围/音高集合高度覆盖的片段；
- automatic（默认）：在 conservative 基础上允许更宽的强证据阈值，并对合并后严格同音高/近同时起止的重复音进行带 provenance 的去重。

事件级 source.origin 保留 originTrackId/originNoteIndex/midiTrack/channel/program/instrumentHint；每个输出音轨 source.mergedFrom 记录合并来源；根 source.trackOrganization 包含 inputTracks/outputTracks/merges/noteMappings/droppedDuplicates/unmergedCandidates/stats 与 heuristic 声明。无法可靠判断的轨道保持独立并给出警告/诊断。DAW 核心 schema 不变。

## 长音频
track 的模型输入窗口为 32767 samples @16kHz（约 2.048 s）。服务复用上游 utils.audio.slice_padded_array()/模型 inference_file()/detokenize_list_batches()/merge_zipped_note_events_and_ties_to_notes()/mix_notes()/write_model_output_as_midi()，逐 batch 处理并按 start_secs_file 对齐到统一时间轴，最终只写一个 MIDI，再由同一转换器生成 Event IR v2。最后不足一个窗口的片段由上游零填充处理。默认 batch_size=2 以控制 8GB 机器的峰值内存（MSP_MT3_BATCH_SIZE 可调）。


## 分轨优先（阶段 3.1）

前端 MT3 区域默认勾选「先分轨再识别」：先调用现有 Demucs 分离服务（默认 8787，htdemucs 四路 vocals/drums/bass/other），再对每个非静音 stem 分别调用本服务识别；每个 stem 请求带 options.stem，服务强制输出一条轨道，不再让 YourMT3+ 的 Program 预测把同一 stem 拆成多条。other 含多乐器时会被压成主音色单轨并给出警告；可取消勾选走直接多轨识别。分离服务不可用、或运行中的 MT3 服务缺少 stem_hint_supported 时，前端回退直接识别并显示原因。


## 长音频与断点续跑（阶段 3.4）

- 前端不再对 YourMT3+ 施加 60s/30s 的时长安全阀；长音频整段/选区/分轨优先重新可以提交。
- MT3 适配器默认 taskTimeoutMs=0（无客户端任务超时）；正数超时配置仍会取消远端任务。服务端 API 的 max_audio_sec 默认仍为 0；是否超时由调用方决定。
- 服务端 runtime 每个 batch 保存 checkpoint（音频 SHA256 + 模型签名 + 已完成段），同音频重试自动跳过已完成段续算；任务快照新增 resumedFrom 字段，进度标签会出现“续跑：从第 N/M 段开始”。取消/低内存/服务重启后 checkpoint 保留，完成后仍保留用于快速复用（最多 8 份、7 天）。
- Basic Pitch 直接识别的 UI partial 断点续跑（localStorage）继续保留；MT3 完成前不返回 partial IR。
