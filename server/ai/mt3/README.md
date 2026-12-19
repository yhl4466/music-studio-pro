# Music Studio Pro · YourMT3+ 本地 CPU 推理服务

阶段二第 2 阶段产物：独立 Python venv + FastAPI/Uvicorn 本地 HTTP 服务 + 现有 MT3 Adapter/AI Engine Manager 接入 + MIDI → Event IR v2 + 识别面板 UI 接入。

## 目录与职责

- service.py：FastAPI/Uvicorn 服务（懒加载、模型/队列/取消/内存管理、错误响应）
- runtime.py：真实 YourMT3+ 模型运行时包装（复用第 1 阶段验证过的上游加载路径；CPU）
- midi_ir.py：mido 解析 MIDI → scripts/midi-to-ir.mjs（复用 eventir.js / musicir.js）
- API.md：HTTP API 细节
- tests/：单元/HTTP 集成测试 + e2e_real.py 真实模型端到端脚本
- results/：真实运行结果、Event IR、MIDI、测试记录
- requirements.txt / requirements.lock.txt：固定依赖（当前 74 个包）

## 服务启动（真实模型，延迟加载）

也可以直接双击仓库根目录 start-all.bat：它会自动拉起 YourMT3+ 本地服务（同时启动网页/分离服务，已安装时）；YourMT3+ 模型仍保持延迟加载，首次需在识别面板点“检测”→“加载模型”。跳过 MT3 服务用 start-all.bat nomt3。

前置：
1. 外部 YourMT3 上游源码目录（不在本仓库内；当前使用 HF Space commit 5e66c1ea173a8186e0d20432b841d3180cc015b5）：
   C:\Users\xuyang\AppData\Local\MusicStudioPro\yourmt3_space（由一键启动脚本默认查找；也可用 MSP_YOURMT3_SRC 指向旧/其他外部目录）
2. 已校验的默认 checkpoint：models/yourmt3plus/checkpoint/model.ckpt
   (mimbres/YourMT3 @ e45ebd70398682d54b7bb1901a5216e18f3b1824，
   大小 542,707,465 bytes，SHA256 76673d4289aae1a66984b3fee59157d484cda8fdf9b56279251b137321d448e6)
3. Python 3.12.14 venv：server/ai/mt3/.venv
4. Node.js >= 22.7（MIDI→Event IR 转换调用项目现有 .js 模块；本机验证 Node 24.19）

在仓库根目录：

~~~
set MSP_YOURMT3_SRC=C:\Users\xuyang\AppData\Local\MusicStudioPro\yourmt3_space
server\ai\mt3\.venv\Scripts\python.exe server\ai\mt3\service.py --port 8792
~~~

启动时不会加载模型，只创建 worker 线程。先访问 /health 或在前端点“检测”，
再在前端点“加载模型”（或 POST /v1/models/yourmt3plus/load）。

常用配置（命令行参数或环境变量，默认值适合 8GB 本机安全约束）：
- --source-dir / MSP_YOURMT3_SRC（必须；不复制源码进仓库）
- --checkpoint / MSP_MT3_CHECKPOINT
- --runtime-dir / MSP_MT3_RUNTIME_DIR
- --max-audio-sec / MSP_MT3_MAX_AUDIO_SEC（默认 0=不设硬时长上限；>0 时额外限制）
- --segment-estimate-mb / MSP_MT3_SEGMENT_ESTIMATE_MB（默认 0.5MB/段，用于长音频资源估算）
- --track-policy / MSP_MT3_TRACK_POLICY（默认 automatic；preserve/conservative/automatic）
- --batch-size / MSP_MT3_BATCH_SIZE（默认 2；每批模型窗口数，2 为 8GB 本机内存安全折中）
- --min-available-mb / MSP_MT3_MIN_AVAILABLE_MB（默认 600MB；加载前低于此值拒绝）
- --min-task-available-mb / MSP_MT3_MIN_TASK_AVAILABLE_MB（默认 400MB；任务前低于此值拒绝）
- --max-queue / MSP_MT3_MAX_QUEUE（默认 4）
- --shutdown-wait-sec / MSP_MT3_SHUTDOWN_WAIT_SEC（默认 90）
- --node / MSP_NODE（可选，指定 node.exe）

HTTP API 详见 API.md。前端已经复用 js/ai/engine-manager.js + js/ai/adapters/mt3.js + local-service.js 的现有协议，没有第二套任务 API。

## 架构与内存/任务管理

- FastAPI + Uvicorn 单进程；模型加载/推理都在服务进程内；HTTP 路由与 CPU 推理分离（单 worker 线程执行推理，不阻塞事件循环）。
- 一个模型实例、一个 worker、FIFO 串行队列；启动不加载模型；只有显式 /load 才加载。
- 加载前检查系统可用内存（默认 600MB）并校验 checkpoint 大小/SHA256；失败时清理半初始化对象并返回明确错误。
- 每个任务前检查可用内存（默认 400MB）和分段估算（分段数 × 0.5MB）；默认不设 30s 硬限制；上传大小上限 256MB、队列 4；超限明确拒绝而不是继续冒险。
- 长音频逐 batch 分段推理（复用上游 slice_padded_array / inference_file / detokenize / mix_notes / write_model_output_as_midi），每批完成才推进真实进度；batch 边界检查取消；默认 batch=2 控制内存。
- 轨道后处理：server/ai/mt3/track_organizer.py 在 MIDI→Event IR 前按 preserve/conservative/automatic 组织 Program 轨道，保留每个音符原始 track/program/channel/note 来源与合并映射。
- 任务前后记录 RSS、峰值工作集、系统可用内存；音频转写内部捕获 16k 重采样调用（例如 44.1k/22.05k → 16k）。
- 卸载后 weakref 校验模型对象释放并 gc.collect()；诚实记录 RSS 不一定立即下降（torch/分配器缓存仍存在）。
- 取消：
  - 排队 → 立即 cancelled，不执行；
  - 运行中 → 仅置 cancelling / cancelRequested；长音频在当前 batch 边界安全停止并丢弃结果（当前 batch 内不可中断）；不伪造立即停止；
  - 已结束 → 返回已结束状态，不改变结果。
- 关闭：lifespan 中停止接收新任务、取消排队任务；运行中任务等待其上游推理返回（超时可配置），随后卸载模型。不会假称强杀了正在执行的推理。

## MIDI → Event IR v2

上游真实推理先得到 SMF type 1 MIDI（mido 可解析）。Python midi_ir.py 解析：
- 多 MIDI program/track → 多 Event IR track（保留 program、channel、track name）
- 起点/终点秒数（按 MIDI tempo map 计算）、pitch、velocity、channel、鼓组 channel 9
- 空轨道计入 warnings（不静默丢弃，也不生成空 DAW 轨）
- 未配对 note_on/note_off、零时长音符给 warning 并保留/夹紧
Node 脚本 scripts/midi-to-ir.mjs 调用项目现有：
- js/transcribe/eventir.js：createEventIR、validateIR
- js/transcribe/musicir.js：normalizeInstrument、normalizeRole
转换失败/validateIR 失败会返回明确错误，任务标记 failed；不会返回未通过校验的 IR。
注意：YourMT3+ 输出是 MIDI program 轨道（例如 Singing Voice / Piano / Drums），不是 Demucs 的 4 stem 音源分离结果；前端 UI 已明确提示并清空 stem 列表，避免误标。

### 轨道组织策略（阶段 3）
- preserve：完全保留模型 Program 轨道。
- conservative：只吸收很小（<=4 note、<=20% host note、<=35% host span）且音高集合/时间包含度 >=90% 的嵌入片段。
- automatic（默认）：<=16 note、<=25% host note、<=40% host span、音高重叠 >=80%、时间包含 >=80%；另支持高重复音轨合并；对合并后严格同音高近同时起止的重复音带 provenance 去重。
- 原始轨道描述、音符映射、丢弃重复音、未合并诊断都写入 source.trackOrganization；无法可靠判断的轨道保持独立并告警。启发式不等同于真实声源分离或识别准确率证明。

## 分轨优先（阶段 3.1，默认勾选）

- 前端 MT3 区域新增「先分轨再识别」复选框（默认勾选）。它先调用现有 Demucs 服务（默认 http://127.0.0.1:8787）分成 vocals/drums/bass/other，再对每个 stem 调用 YourMT3+；请求带 `options.stem`，服务强制每个 stem 输出一条轨道，避免模型在同一 stem 内再按 Program 拆轨。
- vocals/drums/bass 强制固定乐器名；other 取音符最多的 Program 乐器并给出警告。other 含多乐器时压成单轨会损失多乐器结构，此时应取消勾选改走直接多轨识别。
- 分离服务不可用，或运行中的 MT3 服务健康信息没有 `limits.stem_hint_supported=true` 时，前端明确回退直接多轨识别并显示原因，不假装强制单轨。**修改后端后需重启 MT3 服务**才能使用新路径。
- 真实验证：Demucs 对 chords.wav 分离 5.2s（other 能量 -21.8dB）；真实 YourMT3+ 对 other stem 在 preserve 下返回 Electric Piano+Guitar clean 2 轨/17 notes；新转换器带 stem=other 后强制为 1 轨/17 notes（来源与 merge 记录保留；forced preserve 测试为 stem-force 合并）。结果见 server/ai/mt3/results/real_stem_e2e_result.json。
- UI 真实验收仍受本机内存/运行中旧服务限制；stub 路径已通过，真实服务需重启后复测。

## 长音频与 YourMT3+ 断点续跑（阶段 3.4）

- 用户要求撤销长音频不能调用 YourMT3+ 的限制：60s/30s 安全阀已移除，长音频整段、选区和分轨优先均可再次调用 YourMT3+。
- MT3 适配器默认 taskTimeoutMs=0（不启用客户端 30 分钟任务超时）；服务端没有任务时间上限；取消/页面关闭会发远端 cancel，取消点在 batch 边界。
- 服务端 runtime 每完成一个 batch 就把原始 detokenized 中间结果和 completed_segments 保存到 runtime/checkpoints/mt3cp_*.pkl（key 含音频 SHA256、窗口数、采样率/窗口和模型签名）；同一音频再次提交会自动跳过已完成分段，从断点继续；进度标签显示“续跑：从第 N/M 段开始”；完成后保留 checkpoint（最多 8 份/7 天），重复提交可快速复用。
- 实测（独立 8793 真实服务）：vocadito_14.wav 6 段，取消在 2/6 后重新提交，resumedFrom=4（batch 边界继续完成到 4 段），约 1.6s 推理完成，最终 30 notes / 1 轨，validateIR ok；结果见 server/ai/mt3/results/real_mt3_resume_result.json。
- Basic Pitch 直接识别的 UI partial 断点续跑继续保留（阶段 3.3）；YourMT3+ 目前不返回未完成 partial IR，只保留计算 checkpoint（重开/重试继续算，完成才出 IR）。
- 长音频仍可能非常慢（4:37 dense stem 单任务历史实测 >39 分钟），现在允许运行且可中断续跑，但不会变快；长任务期间单 worker 串行。

## Basic Pitch 长音频断点续跑（阶段 3.3）

- Basic Pitch 直接识别会把每个 chunk 的 partial IR（doneSec + notes）写入 localStorage（key 绑定文件大小/时长/样本指纹/后端/分块/灵敏度）；页面重开并重新载入同一音频时，结果区恢复上次 partial，点“开始识别”从 doneSec 继续，完成后清除断点。
- 已实测：31s 音频在 12s/35 notes 时取消，重开页面恢复 39%，续跑 46.1s 完成，最终 88 notes/1 轨；测试 node test/ai/atp-resume-ui-check.mjs 8/8 PASS。
- 限制：Basic Pitch 直接识别用 UI partial；YourMT3+ 用服务端 batch checkpoint；Demucs+Basic Pitch 多 stem 和选区内识别尚未做独立断点；Basic Pitch 断点在本浏览器 localStorage，清除站点数据/换浏览器会丢失；跨断点持续音可能有轻微边界差异。

## 分轨优先鼓组误判修复（阶段 3.5）

- 问题：真实 stem 中 Bass/Vocals/Other 偶尔被模型预测出少量 Drums 音符；force 单轨合并后，Node 转换器旧逻辑 notes.some(isDrum/channel 9) 会把整条旋律 stem 判为 Drums，前端因此只显示/导入鼓组。
- 修复：track_organizer 非鼓 stem 强制单轨时优先选旋律 host 并显式 isDrum=false（channel 9 改 0）；scripts/midi-to-ir.mjs 仅在轨道级 isDrum/channel 9 或所有音符都为鼓时才判鼓；多轨导入不再让全局音色角色 role 覆盖每条轨。
- 真实验证：30s 缓存 stems 的原始 MIDI 经新转换器输出 vocals/bass/piano 正确 instrument/kind/role，drums 仍为鼓组；回归测试新增 test_forced_non_drum_stem_with_stray_drum_notes_stays_melodic。
- 运行中的 MT3 服务需重启加载新 track_organizer.py；旧会话错误导入的结果需重跑。

## other 多轨与鼓组过滤（阶段 3.6）

- 分轨优先默认对 vocals/drums/bass 强制单轨；UI 新增“other 保留多轨”（默认开启），other stem 的 MT3 Program 轨按各自名称/乐器/角色保留（自动 organizer 仍合并强证据碎片）。关闭则 other 也强制单轨。
- 请求新增 options.stemMode = force | multi（默认 force）；服务端 multi 时跳过强制单轨；任务快照返回 stemMode。
- 鼓组轨默认 50ms 最短时长过滤器会误删 MT3 的 10ms 鼓点；filterIR/visibleTracks 对鼓组轨豁免 minDuration，鼓组轨不再被清空/导入丢失。
- 实测 269s 歌曲 drums raw 2067 notes（0.0094–0.0104s）此前全部被过滤，修复后保留；other 7226 notes 改为多轨（原单轨 5100 音符）。
- 运行中的旧服务不识别 stemMode，需重启 MT3 服务；前端刷新。

## 严格整理（阶段 3.7）

- 前端新增“严格整理”（默认开启）：按 stem 过滤串音 Program（vocals→vocal/chorus、bass→bass、drums→drums、other 排除 vocal/drum/bass）；other 多轨时去掉 <10 音符的碎片轨并去除跨 Program 近重复音。被过滤内容保留在 source.trackOrganization.removedTracks / prunedTracks / crossTrackDuplicates 中，不静默丢失。
- 真实 269s 歌曲 strict 结果：vocals 623→457 notes；bass 1371→1115 notes；other 7226/13 轨→6272/9 轨（移除 41 串音、913 跨轨重复）；drums 2067 保持；Chromatic Percussion 改为 piano（不再误判鼓组）。
- 服务 options：stemFilter、minTrackNotes、dedupeCrossTrack；默认 false，UI 严格模式传 true/10/true。
- 如果仍觉得 track 多，可取消“other 保留多轨”或“严格整理”；进一步提高需要 6 路 Demucs（htdemucs_6s，尚未安装/未擅自下载）。

## 前端接入

js/ui/transcribe.js 的识别面板新增“YourMT3+ 本地服务”区域：
- 检测本地服务在线、显示模型状态/版本
- 手动加载/卸载模型
- 选择音频（复用现有音频解码）后“用 YourMT3+ 识别”
- 现有进度条/取消按钮/结果编辑/导入流程复用；结果经浏览器 validateIR() 再次校验
- 错误直接显示服务端中文信息；不访问 Python 模型文件路径，只通过 HTTP
- 现有 Basic Pitch 工作流保持默认并已跑回归（26/26 e2e、9/9 焦点回归、14/14 AI engine）

## 测试

~~~bash
# 单元 + HTTP 集成（MOCK runtime，只验证队列/取消/协议/错误；非真实模型）
server\ai\mt3\.venv\Scripts\python.exe -m unittest discover -s server\ai\mt3\tests -p "test_*.py" -v

# 真实模型端到端（真实 checkpoint、真实 CPU 推理、真实 HTTP/uvicorn）
server\ai\mt3\.venv\Scripts\python.exe server\ai\mt3\tests\e2e_real.py --source-dir <外部源码目录>

# 真实模型长音频 31s/60s 服务测试
server\ai\mt3\.venv\Scripts\python.exe server\ai\mt3\tests\e2e_long_real.py --source-dir <外部源码目录>

# 浏览器 UI（需静态服务器 8098 + 服务 8792）
node test/audio-transcribe/serve.mjs 8098
node test/ai/mt3-stub-server.mjs 8795 300    # 仅 UI 协议桩，非真实模型（可换端口）
node test/audio-separate/stub-server.mjs 8788 # 分轨 UI 协议桩
node test/ai/mt3-stem-ui-check.mjs http://127.0.0.1:8098 http://127.0.0.1:8795 http://127.0.0.1:8788
node test/ai/mt3-long-allowed-ui-check.mjs http://127.0.0.1:8098 http://127.0.0.1:8795
node test/ai/mt3-ui-check.mjs                # 真实服务时把 stub 换成真实服务，并加 --cancel 可测取消
node test/ai/engine-check.mjs
node test/audio-transcribe/regress-check.mjs
node test/audio-transcribe/e2e.mjs
~~~

阶段 3.4 记录（2026-12-18/19）：
- 撤销长音频限制，MT3 无客户端任务超时；真实 MT3 取消→续跑验证通过（resumedFrom=4，30 notes）；Python 41/41；MT3 长音频允许 UI stub 4/4；Basic Pitch 断点续跑 8/8。

阶段 3 记录（2026-12-18）：
- Python tests：41/41 通过（含 MIDI IR、track organizer、long-audio resource/cancel、HTTP；mock runtime 与真实转换器）；
- 真实模型短音频 e2e：success=true；3s 推理等待 2.11s、segments=2、peak 1150.5MB；取消/卸载/重载通过；
- 真实模型长音频 e2e：31s 完成（segments=16、batches=8、等待 19.27s、MIDI 732B/74 notes、IR 74 events）；
  60s 完成（segments=30、batches=15、等待 31.45s、MIDI 1409B/148 notes、IR 148 events）；
  测试时系统可用内存约 2.5GB，加载后峰值工作集约 1140.9MB；可复见内存紧张时安全拒绝（见报告）。
- 真实模型轨道审计（chords fixture）：模型输出 Electric Piano 12 notes + Guitar (clean) 2 notes；
  preserve 保留 2 轨；conservative/automatic 合并为 1 轨（14 notes，来源可追溯，validateIR 通过）。
- 14/14 AI engine-check；9/9 UI regress；26/26 Basic Pitch e2e；MT3 直接 UI stub（31s）：21/21；MT3 分轨 UI stub（31s）：8/8；
  真实模型浏览器 UI（>30s）因本机可用内存不足标记 BLOCKED，未降低内存阈值强行运行；
  真实服务端 HTTP 31s/60s 已通过。

## 源码来源与许可证（未解决）

- 官方 GitHub mimbres/YourMT3 的 codeRevision 8a4fbcabdf660f9f06bcb6f12bbf00d9b3139b98 实际只有 README/LICENSE，没有推理源码。
- 实际可运行源码来自官方关联的 HF Space https://huggingface.co/spaces/mimbres/YourMT3 ，
  commit 5e66c1ea173a8186e0d20432b841d3180cc015b5；本阶段仅按 --source-dir 引用外部目录，
  未复制进主仓库、未打包发布。
- GitHub LICENSE 为 GPL-3.0；HF Space 元数据与源码头为 Apache-2.0，存在冲突，尚未解决。
  不宣称已获得重新分发授权；后续使用/分发前需确认许可证与合规路径。
- 模型权重仅在 models/yourmt3plus/，被 .gitignore 忽略，未提交 Git；模型许可信息见上游。

## 未完成 / 下一步

- 真实模型浏览器 UI 全链路验收受本机内存限制（见上）；代码路径已完成，需在更充足内存或关闭其他程序后复测。
- 尚未做识别准确率评测（Note P/R/F1、乐器混淆等）。
- 尚未接 Text2midi、GPU/CUDA、WSL2、训练/微调。
- 上游许可证问题未解决。
