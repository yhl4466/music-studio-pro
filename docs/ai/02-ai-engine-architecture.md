# AI 引擎总体架构与双模型协作设计

> 代码：`js/ai/engine-manager.js`、`js/ai/adapters/*`、`js/ai/index.js`、`config/ai-engines.json`
> 服务协议：`server/ai/README.md`；模型清单：`config/models.json`
> 本阶段交付的是基础设施与接口，不是已跑通真实权重的推理服务。

## 1. 总体结构

```
                    ┌──────────────────────── 浏览器（DAW）────────────────────────┐
                    │ 现有 UI / 编辑 / 播放 / 识别面板（本阶段不改）                 │
                    │        │（未来）按需调用                                  │
                    │        ▼                                                    │
                    │  AiEngineManager  ← 注册/探测/加载/卸载/LRU/任务队列/取消/错误 │
                    │     ├─ mt3 适配器 ────────┐                                 │
                    │     ├─ basic-pitch 适配器 ─┼─ 浏览器内现有后端（备用）         │
                    │     └─ text2midi 适配器 ───┘                                 │
                    │              │ HTTP (localhost:8792，可选)                   │
                    │         Event IR v2（唯一交换格式）                          │
                    └──────────────┼──────────────────────────────────────────────┘
                                   │
                    ┌──────────────▼─────────── 本地 Python 服务（独立环境）────────┐
                    │ /health  /v1/models/{id}/load|unload                          │
                    │ /v1/tasks（multipart 音频 / JSON prompt）  /v1/tasks/{id}[/cancel] │
                    │ MT3 环境（PyTorch/Lightning，GPL 上游独立目录）                 │
                    │ Text2midi 环境（PyTorch/transformers/FLAN-T5，独立 venv）        │
                    │ 模型权重：models/（按需手动安装，不进入 Git）                     │
                    └──────────────────────────────────────────────────────────────┘
         Demucs 分离服务仍是独立进程（8787）；不与 AI 服务共享 venv；各自可启停。
```

## 2. 统一模型管理器（AiEngineManager）

职责与实现：

- **注册/版本**：`register({id, kind:'recognition'|'generation', label, version, capabilities, memoryMB, create()})`；
  重复 id 可拒绝或显式 `replace`；`unregister` 需非运行中。
- **状态检测**：`probe(id)` 调用适配器 `probe()`（服务 `/health` 或本地能力探测）；状态值
  `not_loaded / loading / ready / error`，任务级状态 `queued / running / completed / failed / cancelled`。
- **按需加载/切换**：`run()` 时如未加载默认自动 `load()`；`options.autoLoad:false` 可禁用；`unload/unloadAll`。
- **内存/数量预算**：`maxLoaded`、`maxMemoryMB`；加载新模型前按 LRU 卸载最久未用且非 busy 的模型（事件 `engine.unloaded reason:'lru'`）。
  不保证操作系统立刻释放全部内存；模型服务应配合释放（`unload`）。
- **推理调度**：同一引擎内 FIFO 串行（避免同一 GPU 模型并发抢占）；不同引擎相互独立（可并行，但资源需自行限制）；
  Manager 不强迫 MT3/Text2midi 共用内部推理流程。
- **取消**：`run()` 返回 `{taskId, promise, cancel()}`；`cancelTask(id)` 对 queued 立即拒绝、对 running 设置 `cancelRequested`、
  触发 `ctx.signal` abort 并调用适配器 `cancel(taskId)`；结果以 code=`cancelled` 拒绝。
- **错误处理**：服务不可达/模型缺失/加载失败/任务失败均抛出 `AiEngineError`（`code` 明确）；不会影响页面/DAW 原有功能；
  事件可订阅：`engine.registered/loading/loaded/unloaded/error`、`task.queued/started/progress/finished`。
- **能力检测**：`list(kind)`、`capabilities(id)`、`probe(id)`；UI 可据 `gpuRecommended/cpuSupported/bundledModel/needsLocalService` 显示可用性。

### 适配器接口

```js
// spec.create(manager) → adapter
probe()                    // { available, backend?, device?, detail? }  可选
load({onProgress})         // { modelVersion?, bytes? }                 可选（无状态本地引擎可空实现）
unload()                   // 释放模型/连接                            可选
run(task, ctx)             // Promise<Event IR v2>（识别或生成结果）
cancel(taskId)             // 请求取消当前任务                          可选
// ctx: { taskId, onProgress(pct, info), shouldCancel(), signal }
```

- 适配器对 **task 的语义**可不同：识别 `{samples, sampleRate, options}` 或 `{audio: Blob}`；生成 `{prompt, controls, options}`；
  Manager 只负责调度/生命周期/取消/错误，不统一内部推理。
- 适配器返回的 Event IR 必须经过 `normalizeIR`/`validateIR`；HTTP 适配器已做这一步。

## 3. 音乐识别引擎（MT3 / YourMT3+）

`js/ai/adapters/mt3.js`：`Mt3Adapter extends LocalModelServiceAdapter`，引擎 id `mt3`，模型 id `yourmt3plus`，默认服务 `http://127.0.0.1:8792`。

设计要点：

- **模型初始化/释放**：`POST /v1/models/yourmt3plus/load|unload`；权重由用户按 `config/models.json` 安装并 SHA256 校验；
  不自动下载、不打包进 Git。
- **音频输入**：浏览器通过 `float32ToWavBytes` 编码 PCM16 WAV（multipart 上传）；服务按官方配置
  `sample_rate=16000, hop_length=128, input_frames=32767`（约 2.048s，来源：官方 Space `amt/src/config/config.py`）重采样/分块。
- **长音频分块**：服务负责按官方 `input_frames`/滑窗分块、重叠保留、跨块拼接去重；客户端把原始音频 + 选项交给服务，
  不下载/不拼接 token；任务进度/取消通过统一轮询/取消接口。
- **多轨输出**：服务解码出 MIDI（按乐器/鼓组/声部）后转 Event IR v2 轨道：
  `instrument`（canonical）、`role`（可选）、`sourceRole`、`source`、事件 `confidence`/velocity/onset/offset；
  不允许直接返回 token 序列。
- **置信度**：由服务把模型音符概率/分数映射到 0..1；若模型没有置信度，使用可解释默认值并在 `source`/文档标注；不要伪造为真实测量。
- **错误恢复**：服务不可用/超时/取消/模型未加载分别返回明确 code；Manager 取消运行中任务时调用取消端点；失败可重试，不影响 Basic Pitch 备用路径。
- **真实测试**：本仓库未跑真实 YourMT3+ 推理；[06-evaluation-and-roadmap.md](06-evaluation-and-roadmap.md) 给出下一阶段的评测步骤（Slakh2100 测试集等）。
- **许可**：YourMT3 官方代码仓库 GPL-3.0，权重模型卡 Apache-2.0；不复制 GPL 源码进 MIT 主仓库，用独立环境/进程边界调用。

## 4. 音乐生成引擎（Text2midi）

`js/ai/adapters/text2midi.js`：`Text2MidiAdapter`，引擎 id `text2midi`，模型 id `text2midi`，默认服务同上。

设计要点：

- **自然语言输入**：保留原始 `prompt`；`js/ai/generation-request.js` 做可解释的线索解析（BPM、调性、拍号、乐器、风格/情绪词），
  显式 `controls` 覆盖 hints；服务同时收到 `prompt/controls/constraints`，不能声称启发式解析=模型理解。
- **控制参数**：`style/mood/instruments/bpm/key/mode/meterN/meterD/bars/durationSec/temperature/seed/maxTokens`；
  其中 Text2midi 原生对 caption 的控制能力有限（官方论文的 key/tempo 指标也只是中等），结构化 constraints 需要后续用对照评测验证。
- **输出与校验**：服务把 REMI token 解码成 MIDI → Event IR v2；`validateIR` 保证 MIDI 合法性/时间/音高范围；
  `evaluateGeneration` 检查多轨、时长/密度、和弦比、控制匹配、乐器覆盖、段落等客观项。
- **多轨完整性**：Text2midi 生成本质上是单序列解码；是否需要拆成多轨取决于服务输出/后处理，不能假设它天然生成完整多轨编曲；
  评测必须记录轨道数/乐器覆盖/音符密度，而不是只看“生成了 MIDI”。
- **试听与重新生成**：`seed/temperature` 可传；同一 prompt 多次生成由调用方管理；结果 Event IR 交给现有 DAW 导入/播放（未来 UI）；
  本阶段不新增前端生成面板。
- **不达标时的备选**：若真实模型指令遵循/结构质量不达要求，再评估“LLM API 解析规划 + 专用 MIDI 模型生成”的组合；
  当前不预设该组合优于本地 Text2midi，也不把它作为已实现功能。
- **资源/许可**：见 [03-model-integration.md](03-model-integration.md)；CPU/CUDA/MPS 代码支持，但速度未在本机验证；权重/代码许可分开遵守。

## 5. 模型运行环境与依赖隔离

| 服务 | 默认端口 | 环境/依赖 | 权重 | 启停 |
| --- | --- | --- | --- | --- |
| Demucs 音源分离 | 8787 | `server/separate/.venv`，fastapi/uvicorn/demucs 等 | `server/separate/.torch`（约 80MB htdemucs） | 独立启停 |
| AI 网关/MT3 | 8792（规划） | `server/ai/mt3/.venv`，PyTorch/Lightning/transformers 等（独立） | `models/yourmt3plus`（约 0.54GB 起） | 独立启停；GPL 上游放 `server/ai/third_party`（gitignore） |
| AI 网关/Text2midi | 8792（规划） | `server/ai/text2midi/.venv`，PyTorch/transformers/FLAN-T5 等（独立） | `models/text2midi`（约 1.9GB fp32） | 独立启停 |
| Basic Pitch（现有备用） | 浏览器内 | 无 Python；`vendor/basicpitch` | 随站点分发（约 0.9MB + 运行时） | 无需服务，始终可用 |

- **同一服务管理层**：统一 HTTP 协议与 Manager；**不要求同一 Python 依赖环境**。可一个网关转发到两个独立子进程/端口，也可分别暴露兼容接口。
- **按需加载**：Manager `maxLoaded`/`maxMemoryMB` 默认建议 1/4096MB；实际部署按机器调整；卸载释放由服务 `/unload` 实现。
- **Windows**：浏览器端现有代码不变；Python 服务在 Windows 上用 venv；GPU 检测由服务返回（`/health` 的 `device`/模型项）；
  CPU 路径存在但不承诺速度；与 Demucs 同时运行需监控显存/内存，避免同时常驻多个大模型。
- **模型缺失降级**：不加载权重也能打开 DAW；识别仍可用 Basic Pitch/单旋律 DSP；生成仍可用现有规则 AI 作曲；UI 将来明确显示“MT3 服务未就绪”。

## 6. 未来统一模型架构研究（三方案对比）

| 维度 | A. 完全独立识别/生成模型 | B. 共享表示层 + 独立任务模型（推荐起点） | C. 共享编码器 + 多任务解码器统一模型 |
| --- | --- | --- | --- |
| 准确率 | 各自 SOTA 可独立优化；当前基线风险最低 | 保留专业模型精度；统一数据/接口降低集成成本 | 有跨任务迁移潜力，但需要大量多任务数据；联合训练可能互相牵制，未必优于独立模型 |
| 训练难度 | 低（各自训练） | 中（共享数据/评测，不共享权重） | 高（多模态对齐、任务加权、塌缩/遗忘、数据不平衡） |
| 显存/部署 | 两个模型分别按需加载（本项目已用 Manager 管理） | 同左；接口统一但模型独立 | 单模型可共享编码器，减少重复；但训练显存高、推理仍需覆盖多任务 |
| 推理速度 | 每次只跑一个专业模型，通常更快 | 同左 | 共享编码器可能有摊销优势，但统一大模型/长上下文可能更慢 |
| 模型规模 | 两个中等模型；可分别量化/裁剪 | 两个中等模型，接口独立 | 单模型可能更大；不预设一定更小 |
| 扩展能力 | 新任务加模型/适配器 | 加任务模型或适配器；Event IR 支持 | 强（多任务），但新任务需重训/适配，部署耦合高 |
| 结论 | 可行但缺少统一数据/表示层 | **本阶段采用**：先建可靠双模型 + 统一数据/评测 | 中期研究目标；需以 B 的数据和基线与对照实验为前提，不能预先认定更优 |

### 多模态长期方向（研究判断）

- **共享音乐编码器 vs 独立编码器**：音频（波形/频谱 Transformer/CNN）、文本（T5/Flan-T5 类）、MIDI/REMI 序列的归纳偏置不同，
  短期不建议强行共享参数。可考虑独立编码器 + 共享 MIDI 解码器/适配器（LoRA/Adapter）先做跨任务迁移实验。
- **统一 MIDI 解码器**：有吸引力（同一 MIDI/REMI 词表可复用）；需要验证不同任务（识别多轨、文本生成、续写/编辑）对输出长度/时序约束的差异。
- **多任务学习**：audio→MIDI、text→MIDI、MIDI→MIDI（续写/编曲/风格转换）可共享部分表示；需任务平衡、课程学习、数据配比；
  建议先用 **任务适配器 + 独立骨干** 验证迁移收益，再决定是否共享骨干。
- **跨模态对比学习**：可按“同一乐曲的音频/文本/MIDI/结构化描述”构造正样本做音频-文本/MIDI 对齐（CLAP 类思路），
  用于检索、弱监督与初始化；前提是获得授权且对齐可靠的 tri-modal 数据（见 [04-datasets.md](04-datasets.md)）。
- **轻量适配器**：LoRA/Adapter/BitFit 等参数高效微调可降低首轮成本，适合在冻结预训练骨干上做任务适配；不改变本阶段“独立模型优先”的结论。
- 长期统一目标：音频/文本/MIDI → 统一表示/解码 → 可编辑多轨片段；但**不牺牲识别/生成质量换统一架构**。

## 7. 未完成/需验证项（诚实标记）

- 真实本地 AI 服务代码与真实权重推理未在本仓库运行；`server/ai` 目前是协议/部署边界文档。
- MT3/Text2midi 在 Windows CPU/GPU 的加载时间、显存/内存、实时率、取消清理未实测。
- UI 尚未接入 AI Manager 的模型选择/生成面板；避免在本阶段破坏现有识别与 DAW。
- 未来统一多模态模型的研究/训练未启动；需在数据集许可、存储、评测与成本评估完成后再立项。
