# 当前项目架构审计（Music Studio Pro）

> 审计对象：`C:\lzj\DSwork\music-studio-pro`，本地 `main` = `origin/main` = `94d7231`（审计时）。
> 审计日期：2026-12-17。以下结论来自**当前源码与测试**，不是 README 旧描述；不把旧版“网格”描述当作现状。
> 本文件描述审计发现；后续实现的新文件在 [README.md](README.md) 列出。

## 1. 当前系统边界

```
浏览器（纯静态，无构建框架，无 package.json）
  index.html / css / js
   ├─ core         state、theory、daw-state（schema v2 notes）、storage、util
   ├─ daw          model / render / interact
   ├─ audio        engine（秒级调度）、synth（Web Audio）、drum、master、transcribe(dsp/worker)
   ├─ transcribe   Event IR、识别后端注册表、Basic Pitch / mono DSP、识别管线、Demucs 客户端、鼓组识别
   ├─ ai           compose（现有“AI 作曲”= 本地乐理规则算法）、styles、harmony、lead、rhythm、grid-adapter
   ├─ io           project（保存/恢复/撤销）、eventimport、midi、wav、share、shortlink
   └─ ui/viz       面板、DAW 交互、可视化页
可选本地 Python 服务：
   server/separate  FastAPI + Demucs（默认 8787，独立 .venv / .torch / jobs）
```

- **没有前端构建链/框架**：静态 ES Modules，浏览器直接加载；不要为本项目引入不必要的框架（需求明确要求）。
- **没有 Node 运行时依赖/package.json**：测试是 `.mjs` 脚本，通过 Chrome DevTools Protocol 驱动页面（`test/audio-transcribe/cdp.mjs`）。
- **Python 服务彼此独立**：现有只有 Demucs 分离服务（`server/separate/app.py`，依赖清单 `requirements.txt`，默认 CPU/CUDA/MPS 检测）；
  还没有 AI（识别/生成）模型服务。

## 2. 哪些现有模块可以直接复用

| 模块/契约 | 现状（文件） | 复用结论 |
| --- | --- | --- |
| DAW 工程数据 | `js/core/daw-state.js`，`DAW_SCHEMA=2`；`track.notes=[{id,start,dur,pitch,vel}]`（秒/MIDI/0..1），`newDawTrack/newNote/normalizeDawProject` | **直接复用，不重写**；模型输出不直接写工程，经 Event IR/导入层转换 |
| Event IR | `js/transcribe/eventir.js`（审计时为 v1；本阶段升级 v2） | 复用并兼容扩展；作为模型 ↔ DAW 的唯一中间层 |
| 识别后端注册表 | `js/transcribe/backend.js`：`TranscriptionBackend`、`registerBackend/listBackends/createBackend`；`basicpitch.js`、`mono.js` 注册 | 复用；MT3 可走新 Manager/适配器，也可在后续作为新 backend 接入管线 |
| 识别管线 | `js/transcribe/pipeline.js`：解码 →（可选）分离 → 逐 stem 识别 → Event IR；已有进度单调、取消、Direct/Auto/Separate | 复用；可保留 UI 现有行为，AI Manager 不强行替换 |
| 鼓组专用识别 | `js/transcribe/drums.js`（onset+频段分类）；管线按 drums stem 分派 | 复用；作为“无稳定基频”的专用任务适配器先例 |
| 事件导入 | `js/io/eventimport.js`：精确秒音符、target new/replace/merge、鼓组映射、撤销/失败回滚 | 复用；本阶段补了 Event IR v2 元数据保留 |
| Demucs 服务客户端/协议 | `js/transcribe/separate.js` + `server/separate`：HTTP 协议、队列、进度、取消、缓存、stem 下载 | 复用；新 AI 服务独立端口/环境，不合并进 Demucs |
| 保存/自动保存/撤销/分享 | `js/io/project.js`、`core/storage.js`、`io/share.js`；schema v2 唯一真源 | 复用；不改数据模型 |
| 评测基础 | `test/audio-transcribe/metrics.mjs`（单旋律 P/R/F1、pitch/onset/offset）、`real-music.mjs`（真实 Basic Pitch 测试） | 复用/扩展；新 `js/ai/evaluate.js` 增加乐器/多轨指标 |
| 现有 AI 作曲 | `js/ai/compose.js` + `styles.js` 等：本地乐理规则生成，不联网、不调用大模型 | 保留为默认/兜底生成；与模型生成通过 Event IR 概念对齐，但调用路径独立 |

## 3. 哪些模块需要扩展

1. **Event IR**（已在本阶段实施 v2）：
   - 审计时 `createEventIR` 只复制 `id/name/instrument/events`，会丢掉 `role/sourceRole/kind/source`（虽然 `pipeline.js` 的 `buildMergedIR` 手工构造了这些字段）；
   - 无段落/和弦/调性/来源/每音符乐器等可选信息；版本检查只接受精确 `version===1`。
2. **AI Engine Manager**：原来不存在；`js/ai` 只有规则作曲，没有模型注册/生命周期/加载卸载/任务队列/取消/能力探测。
3. **模型适配器**：原来只有 transcribe 的 `TranscriptionBackend`，没有自然语言生成适配器，也没有服务外置模型（MT3/Text2midi）的协议。
4. **模型清单/下载**：没有模型版本锁定、SHA256、权重目录、离线/手动安装机制。
5. **评测**：现有 `metrics.mjs` 只评测旋律级 note/pitch/onset/offset；没有乐器准确率、乐器/轨道混淆、生成结构/控制遵循检查。
6. **数据集与训练**：无数据集清单、许可记录、split/防泄漏规范、云端训练配置。

## 4. 架构冲突/风险点

- **“AI”命名冲突**：`js/ai/compose.js` 的“AI 作曲”是本地乐理规则算法，不是神经网络；新增模型引擎时必须在文案/文档里区分，
  不能让用户把规则生成的输出误认为 Text2midi/LLM 已接入。本阶段新模块放 `js/ai/engine-manager.js`、`js/ai/adapters/`，不改变现有规则作曲的调用路径。
- **数据格式冲突（已解决方向）**：DAW 工程 schema v2 是编辑状态，Event IR 是模型交换层；不能把某个模型 token 序列塞进工程，
  也不应为模型新建第二套核心音符结构。统一以 Event IR v2，工程仍以 schema v2。
- **时间/力度口径**：工程 `start/dur` 秒、`vel` 0..1；Event IR `onset/offset` 秒、`velocity` 1..127、`confidence` 0..1。
  转换必须明确 `velocity = clamp(round(vel*127),1,127)`（反向 `vel=velocity/127`）；Basic Pitch 的 `amplitude` 到 velocity 是派生映射，不是真实力度。
- **鼓组轨语义**：工程 `kind:'drum'` 与 KIT 8 种音色/标准鼓 MIDI；Event IR 里 instrument=`drums`、role=`drum`、`extra.kit` 需保留。
  导入时只允许鼓组结果进鼓组轨，旋律结果不能误写鼓组（现有 `eventimport.js` 已做校验）。
- **Python 环境/许可冲突**：
  - Demucs 服务已有独立 `.venv`；MT3/Text2midi 若同环境会依赖冲突，建议分开；
  - **YourMT3 官方代码 LICENSE 为 GPL-3.0**，权重模型卡为 Apache-2.0；本项目是 MIT。不要把 GPL 源码复制到主仓库，
    应以独立进程/独立目录调用并遵守 GPL；详见 [03-model-integration.md](03-model-integration.md)。
  - Text2midi GitHub LICENSE 是 MIT，但 HF 模型卡标注 Apache-2.0；代码/权重许可分别遵守。
- **模型规模/硬件冲突**：
  - YourMT3+ 默认 checkpoint 约 0.54GB、Text2midi 约 1.9GB fp32（含冻结 FLAN-T5-base）；未在本机实测 GPU/CPU 耗时；
  - 官方 Space 默认 CUDA；不能把“CPU 可运行代码”写成“普通电脑实时可用”。
- **数据许可**：MAESTRO 为 CC BY-NC-SA 4.0（非商业），MidiCaps 为 CC BY-SA 4.0，Slakh2100 为 CC BY 4.0；
  未经核实不得说成任意商用。

## 5. 需要统一的数据结构（本阶段已落地）

```
DAW 工程 schema v2（编辑状态，秒）
      ↕  js/transcribe/musicir.js（projectToIR / irToProject / irToProjectTracks）
Event IR v2（模型输入/输出/评测/数据集交换契约）
      ↕ 推理服务内部（MT3 token → MIDI/音符；Text2midi REMI token → MIDI → 音符）
模型适配器/服务内部 token（不进入工程、不进入数据集 JSON 的字段）
```

- 以 Event IR 承载：多轨、乐器/声部、音高（MIDI 0..127）、onset/offset（秒）、velocity（1..127）、confidence（0..1）、
  BPM/拍号/timeMap、调性、段落、和弦、轨道/音符来源、可选扩展。
- 数据集格式（`config/datasets.json` 与 [04-datasets.md](04-datasets.md)）只引用 Event IR/MIDI/音频的规范化文件或哈希，
  不把模型内部 token 当作数据契约字段。

## 6. 新 AI 引擎如何与现有 DAW 解耦

1. **代码依赖方向**：`js/ai/engine-manager.js` / `adapters/` / `generation-request.js` / `evaluate.js` 不 import `core/state.js`、`ui/*` 或 `audio/engine.js`；
   只 import 纯 `eventir.js`/`musicir.js`/`generation-request`。`js/transcribe/musicir.js` 只依赖纯 DAW 数据模型。
2. **模型调用边界**：浏览器只通过 `LocalModelServiceAdapter` HTTP 协议调用本地 Python 服务；不使用 `eval`/远程脚本；
   模型缺失/服务未启动时 `probe`/`load`/`run` 返回明确错误，DAW 原有功能照常。
3. **按需加载**：Manager 默认 `autoDownload:false`、不加载模型；只有用户/后续 UI 显式调用才加载；内存预算触发 LRU 卸载；
   不与 Demucs 共享进程或环境；两个模型可各自启停。
4. **不重写成熟核心**：本阶段没有改 DAW 的工程 schema、渲染/播放、导入导出和现有识别 UI；只升级 Event IR 可选字段并新增独立模块/配置/文档。
5. **未来 UI 接入点**（尚未实施）：识别面板增加“引擎：Basic Pitch/MT3”选择与 MT3 服务状态；生成面板增加 Text2midi prompt+controls+结果试听/重生成；
   可用 `AiEngineManager` 状态控制按钮，失败回退现有 Basic Pitch / 规则 AI 作曲。

## 7. 当前测试体系审计（真实 vs 模拟）

| 类别 | 现有位置 | 实际验证内容 | 真实性声明 |
| --- | --- | --- | --- |
| 浏览器/DAW 回归 | `test/audio-daw/*`（daw/io/perf/recognition-drum） | DAW 渲染/编辑/播放/导入/导出/性能/鼓组识别 | 现有实现真实运行；鼓组识别用合成音频，不包含真实鼓录音 |
| Basic Pitch 真实推理 | `test/audio-transcribe/e2e.mjs`、`real-music.mjs`、`formats-check.mjs` | 真实浏览器 Basic Pitch 识别、导入、MIDI/MP3 等 | 真实 Basic Pitch 模型；不是 MT3/Text2midi |
| 分离服务 | `test/audio-separate/pipeline-check.mjs`、`separate-check.mjs` | 协议/进度/取消/缓存/多轨合并 | 使用 `stub-server.mjs` 分频桩，不是 Demucs 质量测试 |
| 规则 AI 作曲 | `test/audio-daw/daw-check.mjs` AI 用例 | 输出 schema v2 notes、可撤销 | 规则算法真实运行，不是神经模型 |
| 本阶段新增 | `test/ai/engine-check.mjs`、`test/ai/model-manifest-check.mjs` | Event IR v2、musicir、生成请求、评测、Manager 队列/取消/LRU、模拟 HTTP 适配器、模型清单隔离 | **模拟适配器/模拟 fetch/无权重**；不证明 YourMT3+/Text2midi 质量 |

审计时现有测试可运行的结果（本阶段开始时/回归）：`daw-check` 22/22、`io-check` 16/16（含作品库保存）、
`perf-check` 4/4、`recognition-drum-check` 8/8、`pipeline-check` 12/12、`separate-check` 11/11、
`regress-check` 9/9、`extra-check` 23/23、`playback-check` 20/20、`e2e` 26/26、`formats-check` 6/6（Event IR v2 后全部相关套件已重跑通过，见 [06-evaluation-and-roadmap.md](06-evaluation-and-roadmap.md)）。

## 8. 结论摘要

- **可复用**：DAW 核心、事件导入、识别管线/注册表、分离服务协议、现有 Basic Pitch、工程保存/撤销/测试基础设施。
- **已扩展**：Event IR v2（向后兼容）、musicir 转换、Manager/适配器、模型清单/CLI、评测函数、数据集/训练设计。
- **不重写**：工程 schema v2、DAW 渲染/播放、现有 UI 与旧兼容迁移。
- **下一步关键**：真实本地 AI 服务 + 真实模型评测，而不是继续堆接口或把两个模型权重强行合并。
