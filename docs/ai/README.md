# Music Studio Pro · AI 音乐引擎基础设施

> 阶段：2026-12-17 · 架构基础与接口落地（**未启动大规模训练，未在本仓库内绑定真实 MT3 / Text2midi 权重跑推理**）
> 审计基线：Git `94d7231`（本地 `main` 与 `origin/main` 一致）；本目录记录之后的架构基础改动。

本阶段把“识别（MT3 系列）”与“生成（Text2midi）”接入所需的共同底座先建起来：
统一音乐表示层（Event IR v2）、AI Engine Manager、识别/生成模型适配器、模型清单/SHA256 管理、
数据集规范、云端训练方案与可复现评测。没有重写 DAW 核心，也没有把模型 token 写进工程数据。

## 文档与交付索引

| 交付 | 文档 |
| --- | --- |
| 当前项目架构审计报告 | [00-architecture-audit.md](00-architecture-audit.md) |
| 统一音乐表示层数据规范 | [01-music-representation.md](01-music-representation.md) |
| AI 引擎总体架构 / 双模型协作 / 未来统一模型对比 | [02-ai-engine-architecture.md](02-ai-engine-architecture.md) |
| MT3 与 Text2midi 集成设计、运行环境与依赖隔离 | [03-model-integration.md](03-model-integration.md) |
| 数据集规范、数据来源清单与许可 | [04-datasets.md](04-datasets.md) |
| 云端训练基础设施、PEFT/LoRA 与成本估算 | [05-cloud-training.md](05-cloud-training.md) |
| 评测体系、测试报告与路线图 | [06-evaluation-and-roadmap.md](06-evaluation-and-roadmap.md) |
| 本地推理服务协议 | [server/ai/README.md](../../server/ai/README.md) |

本阶段新增代码/配置：

- 统一表示：`js/transcribe/eventir.js`（Event IR **v2**，兼容读取 v1）、`js/transcribe/musicir.js`（工程 ↔ Event IR）
- 引擎管理：`js/ai/engine-manager.js`、`js/ai/adapters/{local-service,mt3,text2midi,basicpitch,wav}.js`
- 生成控制与评测：`js/ai/generation-request.js`、`js/ai/evaluate.js`、`js/ai/index.js`
- 模型与数据清单：`config/models.json`、`config/ai-engines.json`、`config/datasets.json`、`scripts/model-manager.mjs`
- 隔离目录：`models/`（权重 gitignore，只有 README 入库）、`server/ai/`（服务协议与部署边界，不含真实模型推理代码）
- 测试：`test/ai/engine-check.mjs`（浏览器端单元/协议集成，模拟适配器）、`test/ai/model-manifest-check.mjs`（Node 单元）

## 最终结论（直接回答）

### 1. 当前架构是否已经具备接入两个模型的条件？

**具备“基础接入条件”，但还不是开箱即用。**

- 可以直接复用：DAW schema v2 工程数据、Event IR 管线、识别后端注册表（`js/transcribe/backend.js`）、
  分离服务协议（`server/separate`）、事件导入与撤销、测试基础设施。
- 已补齐：Event IR v2 扩展、统一 AI Engine Manager、MT3/Text2midi 客户端适配器、模型清单/SHA256、评测函数。
- 尚缺：按协议实现的**真实本地推理服务**、在目标 Windows 机器上的真实权重推理验证、模型加载/显存/延迟实测、
  以及 UI 中的模型选择入口（本阶段刻意不改现有 UI，避免破坏成熟 DAW）。

### 2. 是否需要修改现有 Event IR？

**需要，但属于向后兼容的可选扩展，不需要第二套核心音符结构。**

- Event IR 从 v1 升级到 **v2**：
  - 根级新增可选 `key`、`sections`、`chords`、`provenance`，`timeMap` 增加可选 `tempoMap`；
  - 轨道新增可选 `role`、`kind`、`sourceRole`、`channel`、`source`、`extra`（`createEventIR` 之前会丢掉 role/kind/source）；
  - 音符新增可选 `id`、`instrument`、`source`（保留原有 `confidence`、`velocity`、`pitchBends`、extra）。
- v1 JSON 可被 `normalizeIR`/`parseIR` 自动升级到 v2；DAW 工程仍然是 **schema v2 的 notes（秒）**，不迁移工程格式。
- 模型内部 token（MT3/REMI 等）永远不进入 Event IR/工程数据，只在推理服务内部存在。

### 3. 两个模型能否在同一台普通 Windows 电脑上运行？

**代码路径上可以，但“普通电脑可用”取决于是否有 GPU，必须实测，不能假装。**

- Basic Pitch 继续在浏览器内本地运行（现有功能，不依赖新服务）。
- YourMT3+ / Text2midi 需要**独立 Python 推理服务**；官方代码都有 CPU 路径，但本机未安装真实权重验证。
  官方 YourMT3 的 HF Space 默认把模型放到 CUDA；CPU 吞吐、显存需求、启动时间都需要下一阶段实测。
- 两个模型**不要求共享同一个 Python 环境**：可分别建 venv（例如 `server/ai/mt3/.venv`、`server/ai/text2midi/.venv`），
  不建议同时常驻：Manager 支持按需加载/内存预算/LRU 卸载。
- 磁盘占用：YourMT3+ 默认 checkpoint 约 0.54GB；Text2midi 约 1.9GB（fp32）。模型目录独立、gitignore，缺模型不影响 DAW 使用。

### 4. 哪些部分必须依赖 GPU？

严格说：**当前官方实现没有“源码强制 GPU”**（YourMT3 有 CPU 路径；Text2midi README 声明 CUDA/MPS/CPU 均可推理）；
但根据官方默认部署与模型规模，**实际上建议把 GPU 作为可接受体验的前提**：

- YourMT3+ / Text2midi 的本地推理：官方 Space 默认 CUDA，长音频/自回归解码在 CPU 上很可能很慢；本仓库未测 CPU 速度。
- Demucs 分离：CPU 可用但慢（现有服务文档/用户实测），GPU 会明显更快。
- Basic Pitch：浏览器内运行，不需要本机 NVIDIA GPU。
- 训练：必须 GPU（云端或工作站）；本阶段不启动训练。

### 5. 未来联合训练是否具有可行性？

**有可行性，但应作为中期目标，当前不应合并权重或从零训练大模型。**

可行路径：统一 Event IR 作为数据/接口契约 → 独立模型基线 → 共享音乐表示与编码器的多任务实验 → 跨模态对比学习/适配器。
数据与算力门槛高，且许可限制明显：MAESTRO 为 **CC BY-NC-SA 4.0**（非商业），MidiCaps 为 **CC BY-SA 4.0**（署名+相同方式共享），
Slakh2100 为 **CC BY 4.0**；商用训练前必须逐条核对，不能未经核实断言可任意商用。详见 [04-datasets.md](04-datasets.md)。

### 6. 第一轮云端微调大概需要多少数据、显存和成本？

以下均为**估算/待实测**，不是本仓库已跑出的训练结果；详细假设见 [05-cloud-training.md](05-cloud-training.md)：

| 方向 | 数据（首轮 pilot） | 显存/机器（估算） | 成本量级（估算） |
| --- | --- | --- | --- |
| Text2midi LoRA/Adapter | 5k–20k 条 MidiCaps 子集 + 1k 验证 | 1×24GB（RTX 4090 级别）可尝试小 batch + 梯度检查点；官方全量微调论文使用 6×L40S 48GB | 40–120 GPU 小时，约 $100–$500（按 $1–$4/GPU·小时） |
| YourMT3+ LoRA/Adapter | Slakh2100 中 20–50 小时音频 + 固定验证/测试集（MAESTRO 仅非商业评测） | 1×24–48GB 级别，具体取决于官方训练配置与分块 | 20–80 GPU 小时，约 $50–$300 |
| 首轮合并预算 | 合计约 0.5–1TB 原始/缓存空间 | 建议先租 1×24GB 做端到端验证，再上多卡 | 约 $150–$800；全量训练成本高一个数量级，需专项评估 |

**建议首轮先做 LoRA/Adapter 小规模 pilot，而不是全参数训练**；Text2midi 总参数约 470–520M（含冻结 FLAN-T5-base），接近 500M 约束，需实测参数量/内存。

### 7. 下一阶段最应该先实现什么？

1. **实现真实本地 AI 网关服务**（一个遵守 `server/ai/README.md` 协议的 Python 服务，内部可分别启动 MT3/Text2midi 独立环境），
   优先在目标 Windows + GPU 机器上跑通 **YourMT3+**，记录模型加载时间、显存/内存、分块推理耗时与取消/错误恢复。
2. 接入 **固定测试集评测**：在 Slakh2100 测试子集上跑 MT3 与现有 Basic Pitch 对比（Note P/R/F1、Pitch Accuracy、起止误差、乐器准确率/串轨），
   将结果写入报告；没有真实结果前不要把模拟结果写成模型效果。
3. 在同一服务上跑通 **Text2midi** 的 prompt+controls → Event IR，再建立「结构指标 + 人工听感/指令遵循」评测；
   优先验证 5k–20k MidiCaps 子集 LoRA 的可行性。
4. 最后再考虑在 UI 里增加模型选择入口和统一的“识别/生成”接入；调用失败/模型缺失必须回退到现有 Basic Pitch / 规则 AI 作曲，不影响 DAW。

## 测试与真实性声明

- 本阶段新增测试使用**模拟适配器/模拟 fetch**验证 Manager/协议/数据结构，不调用真实模型。
- 真实模型推理（MT3/Text2midi）**未在本仓库验证**；Basic Pitch 相关真实测试是现有后端，不代表 MT3/Text2midi 效果。
- 现有 Demucs 测试使用 `test/audio-separate/stub-server.mjs`（分频桩），不是真实 Demucs 质量。
- 具体测试分类与当前结果见 [06-evaluation-and-roadmap.md](06-evaluation-and-roadmap.md)。
