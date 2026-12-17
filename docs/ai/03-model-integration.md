# MT3 / YourMT3+ 与 Text2midi 集成设计

> 事实来源：官方 GitHub / Hugging Face / 论文 / 数据集官方页面；检索与核对日期 **2026-12-17**（通过本机代理访问）。
> 机器可读的固定 revision、文件大小与 SHA256 见 [`config/models.json`](../config/models.json)。本仓库**没有**在本机运行这两套真实权重。
> 许可信息以官方页面为准，接入/分发前请再次核对；本文不构成法律意见。

## 1. 选型摘要

| 项 | 音乐识别：YourMT3+ (MT3 系列) | 音乐生成：Text2midi |
| --- | --- | --- |
| 官方代码 | https://github.com/mimbres/YourMT3 （审计时 HEAD `8a4fbcab...`，**LICENSE = GPL-3.0**） | https://github.com/amaai-lab/text2midi （审计时 HEAD `f3245ee4...`，**LICENSE = MIT**） |
| 官方权重 | https://huggingface.co/mimbres/YourMT3，revision `e45ebd70398682d54b7bb1901a5216e18f3b1824`，模型卡许可 **Apache-2.0** | https://huggingface.co/amaai-lab/text2midi，revision `9bc91479c4a9b08a9a28a7dcfb3f1a56ee2ded36`，模型卡许可 **Apache-2.0** |
| 规模（官方文件） | 默认 YMT3+ checkpoint 542,707,465 bytes（约 0.54GB）；另有 361–759MB 的 YPTF 变体（详见清单） | `pytorch_model.bin` 901,867,614 bytes + 冻结 FLAN-T5-base（safetensors 990,345,061 bytes）+ vocab/配置文件；合计约 1.90GB fp32 |
| 参数量证据 | 论文：多乐器多轨、层次注意力 Transformer + MoE 等变体；模型文件规模见上；**未在本地统计参数量** | 论文：decoder 18 层/8 头，**272M 参数（其中 159M 可训练）**；实现另加载冻结 FLAN-T5-base encoder（约 248M 参数，按 fp32 文件估算）→ 部署总量约 **470–520M**，接近 500M 约束 |
| 输入/输出 | 音频（官方配置 16kHz、hop=128、input_frames=32767≈2.048s）→ 多轨 MIDI/音符 | 自然语言 caption（+ 控制参数）→ REMI token → MIDI |
| 设备支持 | 官方代码有 CPU/CUDA 路径；官方 HF Space 默认 CUDA 加载；CPU 速度/显存未在本仓库实测 | README 声明 CUDA / MPS / CPU 推理支持；速度/内存在本仓库未实测 |
| 本地集成方式 | 独立 Python 推理服务 + HTTP 协议，输出 Event IR v2 | 独立 Python 推理服务 + HTTP 协议，输出 Event IR v2 |
| 本项目适配器 | `js/ai/adapters/mt3.js`（id `mt3`，模型 id `yourmt3plus`） | `js/ai/adapters/text2midi.js`（id `text2midi`，模型 id `text2midi`） |

**许可注意（重要）**：

- YourMT3 的**代码** GPL-3.0 与**权重** Apache-2.0 是两套许可；本主仓库是 MIT。为避免把 GPL 源码混入 MIT 仓库，
  本阶段不复制/内嵌 YourMT3 源码，只通过独立服务进程调用；独立部署/分发时需遵守 GPL-3.0 的相应义务（源码提供等）。
- Text2midi 代码仓库为 MIT，HF 模型卡标 Apache-2.0；使用/分发时要分别核对并保留相应声明。
- 训练数据：Text2midi 官方使用 SymphonyNet 预训练 + MidiCaps 微调；MidiCaps 为 **CC BY-SA 4.0**（来源为 Lakh MIDI，逐条核验/署名/相同方式共享义务）。
  **不要把“模型可下载”理解为“训练数据/产出物无条件可商用”**。

## 2. YourMT3+ 推理要求与研究结论

### 2.1 官方事实

- 论文：`YourMT3+: Multi-instrument Music Transcription with Enhanced Transformer Architectures and Cross-dataset Stem Augmentation`，
  arXiv:2407.04822（https://arxiv.org/abs/2407.04822）。摘要强调多乐器多轨、层次注意力 Transformer、MoE、跨数据集 stem 增强；
  论文/仓库提供可复现代码与数据集实验。
- 官方 HF Space（mimbres/YourMT3）模型选择列表：`YMT3+`、`YPTF+Single (noPS)`、`YPTF+Multi (PS)`、`YPTF.MoE+Multi (noPS)`、`YPTF.MoE+Multi (PS)`；
  Space 代码默认 `YPTF.MoE+Multi (noPS)` 且 `model = load_model_checkpoint(args, device="cpu"); model.to("cuda")`；另有 `mimbres/YourMT3-cpu` Space（相同类型的依赖）。
- 官方 `config.py`（HF Space 路径 `amt/src/config/config.py`）：`sample_rate=16000`、`hop_length=128`、`input_frames=32767`（注释约 2.048s）、`n_mels=512`（仅 melspec）。
  这说明推理预处理不能直接拿 Basic Pitch 的 22050Hz 输入；服务端必须重采样/分块。
- 权重清单：mimbres/YourMT3 的 storage 约 2.77GB，包含 5 个 checkpoint（默认 YMT3+ 542.7MB；YPTF.MoE+Multi noPS 561.5MB；PS 759.0MB；YPTF+Single 361.1MB；YPTF+Multi 541.6MB）。
  每个文件固定 revision 下的 SHA256 已录入 `config/models.json`（来源：HF API tree/lfs oid）。
- **未验证**：CPU 是否能在普通 Windows 上以可接受速度跑完 4 分钟歌、显存需求、模型加载时间、并发/取消后的资源释放。这些必须在下一阶段实测，不许凭论文/模型大小推断。

### 2.2 本项目集成设计

- 适配器只发送 WAV + 选项到本地服务；服务用官方代码/权重推理，自行完成 16k 重采样、2.048s 分块、重叠/拼接、去重、
  多轨/乐器解码、鼓组/通道映射，最后输出 Event IR v2。
- 输出轨道至少包含 `id/name/instrument`；可带 `role/sourceRole/source`；每音符用秒级 onset/offset、MIDI pitch、velocity(1–127)、confidence(0..1)。
- 置信度：服务应把模型可用的分数映射为 0..1；若模型/任务没有可靠置信度，明确标为默认值或在 `source` 说明，不伪造“准确率”。
- 任务：`POST /v1/tasks`（multipart WAV）→ 任务 id → 轮询进度 → 取消接口；进度/取消/错误由 Manager 统一。
- 输出转换：服务不得返回模型 token 序列给 DAW；只能在内部解码后以 Event IR（或先 MIDI 再服务端转 IR）返回。
- 回退：MT3 服务缺失/模型缺失/超时不影响 DAW；识别可回退现有 Basic Pitch 或单旋律 DSP（现有 UI 识别管线保留）。

### 2.3 推荐评估（真实模型阶段）

- 数据：Slakh2100（CC BY 4.0）测试集作为多轨音频→MIDI 客观评测；MAESTRO（CC BY-NC-SA 4.0）仅作为非商业钢琴评测/研究；
  Basic Pitch 现有 `test/audio-transcribe/real-music.mjs` 可做同输入对照（注意其 vocadito10 “参考”是官方 Basic Pitch 输出，不是人工标注）。
- 指标：`js/ai/evaluate.js` 的 Note P/R/F1、Pitch Accuracy、onset/offset 误差、instrumentAccuracy、instrumentConfusion、perInstrument；
  需按乐器/轨评估串轨；评测前固定阈值与容差并公开脚本。

## 3. Text2midi 推理要求与研究结论

### 3.1 官方事实

- 论文：`text2midi: Generating Symbolic Music from Captions`，AAAI 2025，arXiv:2412.16526；官方仓库 README 提供模型/示例/听感与客观评测表。
- 架构（官方 `transformer_model.py`）：`T5EncoderModel.from_pretrained("google/flan-t5-base")` 编码器冻结；
  18 层/8 头 decoder；输入文本用 `T5Tokenizer("google/flan-t5-base")`；输出 REMI token；官方 README 示例 `Transformer(vocab_size, 768, 8, 2048, 18, 1024, False, 8, device=device)`。
- 论文说明 decoder **272M 参数（159M 可训练）**；训练使用 6×NVIDIA L40S 48GB GPU，SymphonyNet 预训练 + MidiCaps 微调；
  输入/输出长度约 2,048 MIDI tokens（论文称 MidiCaps 中平均 4–5 分钟对应约 2,000 tokens）。
- 模型文件：HF `pytorch_model.bin` 901.9MB（LFS sha256 `d94e8d7d...`）、`vocab_remi.pkl` 27,256 bytes；
  冻结 encoder 从 `google/flan-t5-base`（revision `7bcac572...`）加载（`model.safetensors` 990.3MB + tokenizer/config 文件，全部固定在 `config/models.json`）。
- 设备：README 说明支持 CUDA/MPS/CPU；官方 HF Demo 有 CPU 版本 Space。**吞吐、内存峰值和稳定性未在本机实测**。
- 数据/许可：模型卡 datasets 标注 `amaai-lab/MidiCaps`；MidiCaps 为 **CC BY-SA 4.0**（168,385 对，HF storage ~4.77GB）；
  来源 MIDI 来自 Lakh MIDI（逐条核验/署名/相同方式共享要求）；代码 MIT / 模型卡 Apache-2.0。
- 质量提示（官方自己的报告，不是我们的实测）：README 听感评分中 Overall Matching 4.67（ground truth MidiCaps 5.42），
  Key Matching 3.64 vs 4.61、Chord Matching 2.50 vs 3.20；客观指标 TB 39.70%、CK 33.60% 等。
  生成 40 秒 MIDI 的推理速度对比 MuseCoco 120 秒（论文/README，GPU 条件下），但**不代表本项目硬件结果**。
  因此必须做自己的指令遵循/听感/结构评测，不能只看“能产出 .mid”。

### 3.2 本项目集成设计

- 输入：`{prompt, controls, constraints, options}`；`generation-request.js` 归一化 controls、解析明显提示词线索（BPM/调性/拍号/乐器/风格/情绪），
  显式 controls 优先；prompt 原样传给模型；解析结果保留在请求中以供评测（不声称等于模型理解）。
- 控制边界：支持 style/mood/instruments/bpm/key/mode/meter/bars/durationSec/temperature/seed/maxTokens；
  实际能否遵循由 `evaluateGeneration` + 人工听感评测验证；不要对用户承诺模型一定按所有参数生成。
- 输出：服务用官方 tokenizer 解码 REMI → MIDI → Event IR v2；`LocalModelServiceAdapter` 校验 Event IR；
  `evaluateGeneration` 检查结构/多轨/控制/密度等客观项；结果可试听、修改、重新生成（seed/temperature）。
- 模型不达标时的组合备选：若真实 Text2midi 的指令遵循/多轨完整性不够，再评估 **LLM API 做结构化规划 + 专用 MIDI 模型**；
  本阶段不实现、不预先宣称更优；所有 API 使用需另外处理隐私/成本/许可。
- 许可/数据：训练/微调若使用 MidiCaps，必须满足 CC BY-SA 4.0；若使用 SymphonyNet，需单独核对 SymphonyNet 许可；商用前咨询法务。
- 本地服务：独立 venv（不要把 FLAN-T5/Text2midi 依赖塞进 Demucs 或 YourMT3 环境）；权重目录独立且 gitignore。

## 4. 硬件/资源建议（估算与未验证项分开）

| 场景 | 最低可行（代码层面） | 可用体验建议 | 明确未验证 |
| --- | --- | --- | --- |
| Basic Pitch 现有识别 | 支持 WebAssembly 的现代浏览器 | 普通 PC（内存 4–8GB 通常足够，视工程大小） | 长音频在低端设备的实时性由现有 e2e/perf 测试覆盖部分场景 |
| YourMT3+ 本地 | CPU 路径存在；内存应能容纳 0.54GB+ 权重和推理激活 | NVIDIA GPU（官方 Space 用 CUDA；显存建议 ≥8GB，具体待测）；16GB+ 系统内存 | CPU/GPU 实际延迟、峰值显存、长音频分块效果、取消释放 |
| Text2midi 本地 | CPU/MPS 路径存在；约 1.9GB fp32 权重 + encoder | NVIDIA GPU / Apple MPS；内存/显存建议 ≥8GB（估算）；生成 40s 级片段 | 长序列显存、CPU 生成时间、输出多轨质量、取消释放 |
| 两者同时运行 | 不推荐常驻两个大模型 | 用 Manager 按需加载/LRU；先卸载再切换 | 同时运行的显存/内存竞争（本阶段只做设计） |

## 5. 模型管理与安全

`node scripts/model-manager.mjs list` 显示模型/文件/许可摘要；`verify <modelId>` 校验本地文件；
`download <modelId> --yes` 为显式用户操作，不会由前端自动触发；文件按固定 revision + SHA256 下载，大小/哈希不符会删除临时文件。
本阶段未把任何权重提交到 Git/LFS；`models/*` 被忽略，只有 `models/README.md` 追踪。

- **离线**：将权重按清单放到 `models/<model>/...` 并校验后，Python 服务可离线加载；浏览器服务未运行不影响 DAW。
- **失败隔离**：模型缺失/下载失败/服务未启动只会让对应引擎 `probe`/`load`/`run` 失败并显示明确错误；不会改变页面启动或现有播放/编辑。
- **发布**：不要把 GPL 上游代码和权重打包进 MIT 仓库；README/模型卡中保留上游链接、许可、SHA256 与引用。

## 6. 参考链接（检索日期 2026-12-17）

- YourMT3 论文：https://arxiv.org/abs/2407.04822
- YourMT3 代码：https://github.com/mimbres/YourMT3 （LICENSE 原文 GPL-3.0）
- YourMT3 权重：https://huggingface.co/mimbres/YourMT3 （revision `e45ebd70...`；模型卡 Apache-2.0）
- YourMT3 HF Space / CPU Space：https://huggingface.co/spaces/mimbres/YourMT3 、https://huggingface.co/spaces/mimbres/YourMT3-cpu
- Text2midi 论文：https://arxiv.org/abs/2412.16526
- Text2midi 代码：https://github.com/amaai-lab/text2midi （LICENSE MIT）
- Text2midi 权重：https://huggingface.co/amaai-lab/text2midi （revision `9bc91479...`；模型卡 Apache-2.0）
- FLAN-T5-base：https://huggingface.co/google/flan-t5-base （revision `7bcac572...`；Apache-2.0）
- MidiCaps：https://huggingface.co/datasets/amaai-lab/MidiCaps （CC BY-SA 4.0）
- Slakh2100：https://zenodo.org/records/4599666 （CC BY 4.0）
- MAESTRO：https://magenta.withgoogle.com/datasets/maestro （CC BY-NC-SA 4.0）
