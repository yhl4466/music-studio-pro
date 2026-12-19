# 阶段二第 2 阶段：YourMT3+ Windows 本地推理服务与 DAW 接入

> 执行日期：2026-12-17（America/Los_Angeles）
> 范围：独立 Python HTTP 服务、现有 MT3 Adapter/AI Engine Manager 接入、MIDI→Event IR v2、识别面板 UI、单元/集成/真实端到端测试。
> 禁止项遵守情况：未训练/微调、未使用 AutoDL/CUDA/WSL2/Text2midi、未改 DAW 核心数据结构、未重写 Basic Pitch、未把权重提交 Git、未复制上游源码进主仓库。

## 结论摘要

- 环境安装成功（阶段 1）；本阶段新增 fastapi==0.115.6、uvicorn==0.34.0、python-multipart==0.0.20、httpx==0.28.1 并锁定。
- **真实 YourMT3+ 模型加载成功；真实 CPU 推理成功；真实服务 HTTP 端到端测试成功。**
- MIDI 输出经 mido 解析后，由项目现有 eventir.js / musicir.js 构造并 validateIR() 通过 Event IR v2。
- 真实模型服务 e2e：启动未加载、加载、3 秒真实音频推理、MIDI、IR v2 校验、排队取消、运行中取消、卸载、重新加载、正常关闭全部通过。
- 前端识别面板已接入本地服务；UI 自动化在协议桩（非真实模型）上 17/17、取消路径 11/11 通过；真实 Basic Pitch 工作流回归 26/26 通过。
- **真实模型浏览器 UI 全链路自动验收未在时限内完成，原因不是代码异常而是本机 8GB 内存压力：**
  - 浏览器打开时系统可用约 471MB < 加载阈值 600MB，服务按安全策略拒绝加载并在 UI 显示明确错误；
  - 预先通过服务加载模型后打开浏览器，任务前系统可用约 328MB；3 秒音频推理因严重换页耗时约 4 分 55 秒，超过 UI 测试 300 秒等待时间；
  - 服务端该任务最终 completed 并返回合法 IR v2（1 track/7 events），但 UI 展示/导入自动断言未在时限内完成；
  - 随后将任务前安全阈值默认值从 120MB 提高到 **400MB**，该条件下会明确拒绝任务，避免长期换页。真实 UI 全链路需关闭其他占用内存的程序或增加内存后复测。
- 许可证差异（GitHub GPL-3.0 vs HF Space Apache-2.0/文件头）仍未解决；上游源码仅在仓库外引用，未复制、未发布。

## 1. Python 服务架构

- server/ai/mt3/service.py：FastAPI + Uvicorn 单进程服务；create_app 可注入 runtime/config，默认创建真实 YourMT3Runtime。
- 模块：
  - runtime.py：真实模型 CPU 运行时（延迟 import torch/model_helper；复用第 1 阶段 load_model_checkpoint 路径；checkpoint 大小/SHA256 校验；16k 重采样调用捕获；weakref+gc 卸载校验）。
  - midi_ir.py：mido 解析 MIDI（type 0/1、多 program、tempo/time signature、鼓 channel 9、空轨、note 配对）→ 调用 scripts/midi-to-ir.mjs。
  - scripts/midi-to-ir.mjs：引用 js/transcribe/eventir.js 与 js/transcribe/musicir.js，构造并 validateIR() Event IR v2。
  - scripts/validate-ir.mjs：独立 Event IR 校验 CLI。
- 服务启动：
  - 创建 worker 线程、HTTP app；**不 import torch、不加载模型**（e2e 实测启动 54.4ms、进程 RSS 65.6MB、torch_imported_after_start=false）。
  - 只有显式 POST /v1/models/yourmt3plus/load 才 import torch/加载模型。
- 运行时状态与锁：模型加载/卸载与任务互斥；单 worker、单模型实例；队列为 deque + Condition。
- 服务关闭：FastAPI lifespan shutdown 停止接收新任务、取消排队、等待当前推理、释放模型；不伪造中断。

HTTP 协议复用（未发明第二套）：
- /health、GET /v1/models/{id}、POST /v1/models/{id}/load、POST /v1/models/{id}/unload、
  POST /v1/tasks（multipart audio/type/model/options）、GET /v1/tasks/{id}、
  GET /v1/tasks/{id}/result、POST /v1/tasks/{id}/cancel。
- 与 js/ai/adapters/local-service.js / mt3.js 完全一致；此外对 probe 返回增加 memory/limits/loading/busy 等可选字段（向后兼容）。

## 2. HTTP API 文档

详见 [server/ai/mt3/API.md](../server/ai/mt3/API.md)。要点：
- 默认地址 http://127.0.0.1:8792；本地 CORS 允许浏览器访问。
- 错误统一为 {ok:false,error(中文可读),code,detail}；覆盖 model-not-loaded、model-loading、engine-busy、low-memory、queue-full、audio-too-long、audio-unsupported、invalid-options、task-not-found、task-not-completed、midi-* 等。
- 任务 state：queued / running / cancelling / completed / failed / cancelled；result 仅 completed 返回。
- load 返回 modelVersion=源码 git revision、loadMs、phases、memoryBefore/After；unload 返回 model_ref_released 与内存前后。
- 任务快照/ metrics 带任务前后 RSS、峰值工作集、系统可用内存、audio_info、resample_calls、inferenceMs。

## 3. 任务队列和取消机制

- 队列：单 worker FIFO 串行；默认 max_queue=4；模型单实例；同一时间最多一个推理。
- 提交前检查：服务未关闭、模型已加载、非加载中、可用内存 >= min_task_available_mb(默认 400MB)、队列未满。
- 任务执行：worker 取队列 → state=running → runtime.transcribe（真实上游）→ progress 0.85/转换 Event IR v2 → completed/失败；音频临时文件任务后删除。
- 取消（真实状态）：
  - queued：立即从队列移除，state=cancelled，cancelStage=queued，immediatelyCancelled=true；不会执行推理。
  - running：仅记录 cancelRequested，state=cancelling，immediatelyCancelled=false，interruptible=false；上游 transcribe 没有安全中断点，**不伪造立即取消**；当前推理返回后丢弃结果，state=cancelled，cancelStage=after_inference，errorCode=cancelled，result 不返回。
  - 已结束：ok=false，alreadyFinished=true，不改变结果。
- 真实 e2e 结果：
  - 排队取消：B 在 queued 时取消，cancel 请求约 34.5ms 返回、B 状态 cancelled；A 正常完成（等待 2.74s）。
  - 运行中取消：C 已处于 running 时取消，HTTP 请求 8.3ms 返回 state=cancelling、immediatelyCancelled=false；等待当前推理约 2.43s 后最终 cancelled、无 result。
- 服务关闭时：排队取消；运行任务等待（shutdown_wait_sec=90 可配置）；超时不会假称强杀；之后才卸载模型。

## 4. 内存管理实现

- 加载前：检查系统可用内存（默认 600MB，可配置）；不够直接 503 low-memory，不 import/加载。
- checkpoint 预检：文件大小与 SHA256 对齐 config/models.json 才加载。
- 任务前：检查可用内存（默认 400MB，可配置）；音频时长上限默认 30s（可配置 MSP_MT3_MAX_AUDIO_SEC）；队列上限 4。
- 单 worker/单模型；加载/卸载/任务互斥，不并行加载多个实例。
- 失败释放：load 失败/异常时清空 model 引用、gc.collect()，记录错误；下次可重试（单元测试覆盖）。
- 卸载：清空模型引用、weakref 校验、gc.collect()；不承诺 GC 归还操作系统内存。
- 资源记录：每个任务 metrics 保存 before / before_inference / after_inference / after_convert / after 的系统可用内存、进程 RSS、峰值工作集；真实 e2e 记录完整。
- 真实数据（最新 e2e）：
  - 启动：RSS 65.6MB，系统可用 1371.1MB，模型未加载、torch 未 import。
  - 加载：HTTP 33.59s（import 24.02s + load_total 6.85s；torch.load 1.39s；模型初始化近似 5.46s）；加载后 RSS 1107.1MB、峰值 1107.1MB、系统可用 539.1MB。
  - 3s 真实推理：任务前系统可用 535.4MB、RSS 1107.1MB；任务后 RSS 1055.2MB、峰值工作集 1138.8MB、系统可用 562.2MB。
  - 卸载：model_ref_released=true（weakref 模型对象已释放），但进程 RSS 仍约 840MB（系统可用 788.9MB）；torch/分配器缓存保留，未虚假宣称全部归还。
  - 重新加载：loadMs 8.54s；系统可用 507.7MB、RSS 1127.1MB。
- **真实 UI 内存观察与修正**：浏览器打开时可用约 471MB < 加载阈值 600MB，服务拒绝并返回明确错误；预加载后打开浏览器、任务前系统可用约 328MB 时，3s 推理因换页耗时约 4 分 55 秒。随后将 min_task_available_mb 默认从 120 提高到 400（可配置），该低内存状态会明确拒绝，而不是继续换页。

## 5. MIDI → Event IR v2 转换结果

- 真实上游 MIDI：SMF type 1，122 bytes，2 tracks（1 空轨 + 1 Singing Voice），7 note_on，长度 3.01s。
- Python mido 解析 → 生成 neutral JSON → Node scripts/midi-to-ir.mjs 调用项目 eventir.js/musicir.js。
- 真实 e2e IR：
  - version=2；duration=3.010417；tracks=1；track name=Singing Voice；instrument=vocals；kind=mel；role=lead；7 events。
  - source={backend:yourmt3plus, model:yourmt3plus, modelVersion/sourceRevision:5e66c1ea..., device:cpu, conversion:midi-to-ir.mjs, midi:{type:1,ticksPerBeat:480,inputTracks:1,emptyTracks:1}}。
  - independent Node validateIR: ok=true, errors=[], tracks=1, events=7。
- 单元测试覆盖：
  - type1 多 program（Piano/Drums/Bass 分轨，drum channel 9 → kind=drum/instrument=drums/role=drum）；
  - tempo map（120→60 BPM）、3/4 拍号、空轨 warning、未配对 note_on 保留并 warning、非法 MIDI/type2 报错、空 MIDI 得到合法空 IR、独立 validateIR 拒绝非法文档。
- 说明：置信度在 MIDI 中不可用，转换器填 confidence=1（不是模型概率）；Event IR 中另有 warnings 显式记录空轨等。YourMT3+ 输出是 program 轨道，不等于 Demucs 4 stem；UI 已清空 stem 列表并注明“非 Demucs stem 分离”。

## 6. 前端接入情况

- 修改 js/ui/transcribe.js：新增 YourMT3+ 本地服务区域（服务 URL、检测、加载模型、卸载模型、用 YourMT3+ 识别、取消、状态/提示）。
- 复用现有 AiEngineManager + Mt3Adapter + LocalModelServiceAdapter 协议；未第二套任务协议；不访问 Python 文件，只 HTTP。
- 通过现有音频解码/选区、进度条、结果编辑、过滤/量化、导入适配器；结果在浏览器再次 validateIR()；导入为可编辑音轨。
- 不破坏 Basic Pitch：默认工作流不变；回归测试 14/14 AI engine-check、9/9 regress-check、26/26 Basic Pitch e2e 通过。
- js/ai/adapters/local-service.js probe 增加可选 memory/limits/loading/busy/modelVersion 字段（不影响旧字段/消费者）。
- UI 自动化：
  - 协议桩（非真实模型）：17/17 通过（检测、加载、选音频、识别、IR 结果区、非 stem 提示、导入、卸载）；取消路径 11/11 通过（真实取消请求 → UI 已取消状态）。
  - 真实模型 UI：见结论摘要中的内存限制；浏览器确实发出了真实任务并完成服务端推理，但测试 300s 内未获完成状态，UI 展示/导入自动断言未完成。真实服务端 HTTP e2e 成功，不能把桩测试当作真实模型测试。

## 7. 自动化测试结果

| 测试 | 结果 | 说明 |
| --- | --- | --- |
| Python unittest（test_midi_ir + test_service_unit + test_service_http） | 23/23 OK | 使用 MOCK runtime 验证队列/取消/内存拒绝/错误/HTTP 协议；真实 MIME/Node 转换；非真实模型 |
| 真实模型服务 e2e（tests/e2e_real.py） | success=true | 真实 checkpoint、真实 CPU、真实 HTTP/uvicorn；本文件第 8 节 |
| AI engine-check.mjs | 14/14 | Event IR/Manager/Adapter 协议；含模拟 fetch |
| audio-transcribe/regress-check.mjs | 9/9 | 原有面板/主题/导入/导出回归 |
| audio-transcribe/e2e.mjs | 26/26 | Basic Pitch 完整工作流回归 |
| mt3-ui-check.mjs（stub 服务） | 17/17 | 仅 UI 协议/交互；stub 明确不是真实模型 |
| mt3-ui-check.mjs --cancel（stub 服务） | 11/11 | UI 取消路径 |
| 真实模型 UI 全链路 | 未在时限内完成 | 本机内存不足导致换页/安全阈值拒绝；见摘要 |

## 8. 真实模型端到端测试结果

脚本：server/ai/mt3/tests/e2e_real.py；结果：server/ai/mt3/results/real_e2e_result.json（success=true）、real_e2e_ir.json、real_e2e_output.mid。
步骤与实测：
1. 启动服务（真实 runtime，未加载）：health 54.4ms、loaded=false、torch_imported_after_start=false、RSS 65.6MB。
2. 加载真实模型：HTTP 33.59s；modelVersion=5e66c1ea...；checkpoint SHA256 校验通过；class YourMT3、eval。
3. 3 秒真实音频（44.1kHz 单声道 → 16kHz 重采样捕获 44100→16000）：任务等待 3.28s；上游 Timer model inference 约 2.36–2.45s（多次真实推理），converting audio 约 8–89ms；MIDI type1、122 bytes、7 note_on、3.01s。
4. MIDI→IR v2：validateIR ok，1 track Singing Voice/vocals，7 events；详见第 5 节。
5. 排队取消：B queued 取消立即成立（34.5ms）；A 正常完成（2.74s）。
6. 运行中取消：C running 取消→cancelling（HTTP 8.3ms）→约 2.43s 后 cancelled、无 result。
7. 卸载：wasLoaded=true、model_ref_released=true（weakref 释放）、RSS 840MB（未完全归还系统）。
8. 卸载后重新加载：loadMs 8.54s；loaded=true。
9. 正常关闭：uvicorn server thread 停止；lifespan shutdown 结果 ok、workerAlive=false；RSS 约 1080–1093MB（进程结束时才释放）。
完整堆栈/异常：成功路径无异常；真实 UI 首次加载因内存阈值 471<600 被拒绝是预期安全错误（服务端返回明确 error，页面显示）；随后预加载+浏览器执行时任务最终成功但测试超时，未伪造成功。

## 9. 模型加载、推理、卸载资源记录

见第 4 节与 real_e2e_result.json。关键值：
- 启动：RSS 65.6MB；系统可用 1371.1MB。
- 加载后：RSS/峰值 1107.1MB；系统可用 539.1MB。
- 3s 推理：峰值工作集 1138.8MB；任务前可用 535.4MB、后 562.2MB；inference 约 2.36–2.45s（上游 Timer）/任务等待 3.28s（含转换）。
- 卸载：weakref 释放=true；RSS 840MB；系统可用 788.9MB；不承诺全部归还。
- 重载：8.54s；RSS 1127.1MB；可用 507.7MB。
- 额外真实 UI 任务（浏览器触发、预加载模型）：任务前系统可用 328.4MB、峰值 827.7MB、模型推理计时 4m54.861s、任务 completed；结果见 results/real_ui_task_result.json。此数据用于说明低内存换页风险，也是将任务阈值提高到 400MB 的依据。

## 10. Git 变更和提交状态

**未提交**（等待下一步指令；上次工作区干净于 c902756）：
- 修改：
  - .gitignore（上一阶段新增 server/ai/*/.venv/）
  - js/ai/adapters/local-service.js（probe 可选返回 memory/limits/loading/busy/modelVersion）
  - js/ui/transcribe.js（MT3 本地服务 UI 区域与调用）
- 新增：
  - scripts/midi-to-ir.mjs、scripts/validate-ir.mjs
  - server/ai/mt3/service.py、runtime.py、midi_ir.py、API.md、README.md、requirements.txt、requirements.lock.txt、install.log
  - server/ai/mt3/tests/e2e_real.py、helpers.py、test_midi_ir.py、test_service_unit.py、test_service_http.py
  - server/ai/mt3/results/：load_first_attempt.json、load_infer_result.json、msp_short_test.mid（阶段 1 验证记录）、real_e2e_result.json、real_e2e_ir.json、real_e2e_output.mid、real_ui_task_result.json（阶段 2 真实服务/真实 UI 触发记录）
  - test/ai/mt3-stub-server.mjs、test/ai/mt3-ui-check.mjs
  - docs/ai/phase2-0-windows-preflight.md、docs/ai/phase2-1-yourmt3-cpu-deployment.md、docs/ai/phase2-2-mt3-service.md（本报告）
- 已忽略、未提交：server/ai/mt3/.venv/、models/yourmt3plus/（权重、runtime、日志、下载脚本）、test/ai/out/ 截图、Python __pycache__。
- 未修改：server/separate/.venv、DAW 核心数据结构、Basic Pitch 实现、config/models.json。
- 未复制上游源码进主仓库；未提交模型权重。

## 11. 停止点

本阶段完成：服务架构、API、串行队列/真实取消、内存管理、MIDI→IR v2、前端接入、单元/集成/Basic Pitch 回归、真实模型服务 e2e。
未完成：真实模型浏览器 UI 全链路自动验收（受本机内存限制，需释放内存后复测）、识别质量评测、Text2midi、GPU/WSL2、训练、许可证解决。
等待下一阶段指令。
