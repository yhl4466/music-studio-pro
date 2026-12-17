# 评测体系、测试报告与后续路线图

> 原则：不把**模拟模型测试**写成真实模型效果；不把**接口跑通**当成音乐质量达标。
> 评测代码：`js/ai/evaluate.js`（纯函数，无 DOM）；已有旋律评测：`test/audio-transcribe/metrics.mjs`。

## 1. 评测分层

| 层级 | 目的 | 本阶段实现/证据 | 真实性 |
| --- | --- | --- | --- |
| 单元测试 | 数据契约、算法、校验逻辑 | `test/ai/engine-check.mjs` 内 Event IR/musicir/生成请求/评测/Manager；`test/ai/model-manifest-check.mjs` | 无模型；纯逻辑真实执行 |
| 协议集成（模拟服务） | 浏览器适配器 ↔ HTTP 契约、取消/进度/错误 | `engine-check.mjs` 使用 fake fetch 的 MT3/Text2midi 适配器测试；Manager fake adapter 队列/取消/LRU | **模拟适配器/模拟 fetch** |
| 现有真实组件回归 | 确保不破坏 DAW 与 Basic Pitch | `test/audio-daw/*`、`test/audio-transcribe/*`、`test/audio-separate/*`、`test/audio-playback/*` | 见每项说明 |
| 真实模型评测 | MT3/Text2midi 真实权重质量 | **本阶段未运行**（无权重/无本地服务） | 待下一阶段；基准协议见下 |
| 模拟模型测试 | 验证管线/接口在假数据下可工作 | 现有 Demucs `stub-server.mjs`；本阶段 fake adapter/fetch | 不代表真实模型质量 |

## 2. 音乐识别评测口径（`evaluateTranscription`）

输入：参考/识别 Event IR 或音符数组（秒、MIDI pitch）；输出：

- **Note Precision / Recall / F1**：onset 差 ≤ 50ms（默认，可配）且音高相同的唯一配对；
  `P = matched / estCount`、`R = matched / refCount`、`F1`；
- **Pitch Accuracy**：onset-only 配对中音高相同比例（同一 onset 多音时优先同音高配对，避免低音/旋律错配）；
- **Onset Error / Offset Error**（毫秒，匹配音符对）；`offsetAccuracy` 在 `max(50ms, 20% 参考时值)` 容差内；
- **Instrument Accuracy**：匹配音符对中 `ref.instrument === est.instrument` 的比例（规范化乐器 id；双方都未知时不计入）；
- **Instrument Confusion**：`ref instrument → {est instrument: count}`，用于观察串轨；
- **Per-instrument P/R/F1**：在规范乐器分组内重新做 onset+pitch 匹配，观察各乐器声部识别/串轨；
- **Cross-instrument Rate**：匹配音符对中乐器标签不一致比例（粗粒度串轨）。

现有 `test/audio-transcribe/metrics.mjs` 保持向后兼容（单旋律/复音基础指标）；新模块增加乐器/多轨维度。
**注意**：vocadito10 的现有“参考”是官方 Basic Pitch 输出（见 `real-music.mjs`），不是人工标注；仅可用于回归/一致性，
不能把它当作绝对 ground truth 准确率。

## 3. 音乐生成评测口径（`evaluateGeneration`）

客观结构/控制项（可计算，但不等于音乐性）：

- `irValid`（Event IR 校验；MIDI 合法性/解析由服务/后续 MIDI 转换验证）、`nonEmpty`；
- 多轨（轨道数 ≥2）、段落、时长/密度（notes/sec）、和弦比（同一 onset 3+ 音聚集）、最大复音数、IOI 变异系数；
- `tempoMatch / keyMatch / meterMatch / durationMatch`（对照请求 controls，容差明确写出）；
- `instrumentCoverage`（请求乐器 vs 实际出现）；
- `styleMatch/moodMatch/instructionFollowing = null`：需要独立语义评测/人工听感，不伪装成自动判断。
- 输出 `objectiveChecks.score` 仅供参考，不应作为唯一上线门槛。

### 人工听感/指令遵循评测（下一阶段执行）

- 采样：固定测试 prompt 集（来自 MidiCaps 测试集/人工编写，覆盖风格、乐器、速度、调性、结构、长度）；
  每个配置固定 seed 多次生成，不挑最好样例；报告均值/方差。
- 听感：MOOD/MUSICALITY/OVERALL 等 1–7 分，盲测随机顺序；至少 3–5 位评审（内部可用为小样本探索）。
- 指令遵循：逐项判断（乐器是否出现、速度/调性/拍号、结构、时长）；对“是否理解音乐描述”设明确 rubric。
- 记录：prompt、controls、seed、模型版本/checkpoint、生成时间、失败/截断、听感与结构指标；不得只报成功样例。

## 4. 测试报告（本阶段实际运行结果）

> 运行环境：Windows，Node v24.19.0，仓库 Chrome/Chromium（cdp helper），测试服务 `test/audio-transcribe/serve.mjs 8098`；
> 分离桩服务 8791 用于 pipeline/drum 测试。真实 MT3/Text2midi 权重未安装，因此**没有真实模型推理结果**。

| 测试 | 类型 | 结果 | 说明 |
| --- | --- | --- | --- |
| `test/ai/engine-check.mjs` | 浏览器单元/模拟集成 | **14/14** | Event IR v2 兼容/校验、musicir、生成请求、识别与生成评测、Manager 队列/取消/LRU、HTTP 适配器 fake fetch、默认引擎注册 |
| `test/ai/model-manifest-check.mjs` | Node 单元 | **10/10**（含 docs 存在性检查） | 模型 revision/SHA256/大小、缺失权重 verify、路径边界、gitignore、autoDownload=false、数据许可清单、文档齐全 |
| `test/audio-transcribe/extra-check.mjs` | 浏览器集成（真实 Basic Pitch/DSP 部分） | **23/23** | Event IR v2 改动后回归通过 |
| `test/audio-transcribe/regress-check.mjs` | 浏览器集成 | **9/9** | UI/面板回归 |
| `test/audio-daw/daw-check.mjs` | 浏览器集成（真实 DAW） | **22/22** | 编辑/播放/导入/撤销/规则 AI 等 |
| `test/audio-daw/recognition-drum-check.mjs` | 浏览器集成（合成鼓） | **8/8** | 鼓组专用识别 + 导入；需 8791 桩做管线部分 |
| `test/audio-separate/pipeline-check.mjs` | 浏览器 + 模拟分离服务 | **12/12** | 管线/stem 协议/取消/多轨；**模拟 Demucs** |
| `test/audio-separate/separate-check.mjs` | 浏览器 + 模拟分离服务 | **11/11** | 分离协议错误/缓存等；**模拟 Demucs** |
| `test/audio-daw/io-check.mjs` | 浏览器集成 | **16/16** | JSON/MIDI/WAV/保存/分享/作品库（本阶段回归） |
| `test/audio-daw/perf-check.mjs` | 浏览器性能 | **4/4** | 4 分钟 4180 音符播放性能（本阶段回归） |
| `test/audio-playback/playback-check.mjs` | 浏览器集成（真实音频） | **20/20** | 播放引擎（本阶段回归） |
| `test/audio-transcribe/formats-check.mjs` | 浏览器集成 | **6/6** | 格式/解码回归 |
| `test/audio-transcribe/e2e.mjs` | 浏览器真实 Basic Pitch | **26/26** | 真实 Basic Pitch 识别/导入等；**不是 MT3/Text2midi** |
| `test/audio-transcribe/real-music.mjs` | 真实音频评测 | 本阶段未重跑真实模型基线/未装 MT3/Text2midi | 后续按第 2 节口径在 GPU 机器上跑；现有仅 Basic Pitch |

> 以上所有列出的现有套件与本阶段新增测试均在 2026-12-17 本阶段改动后运行/复跑并通过；真实 MT3/Text2midi 权重未安装，因此**没有真实模型效果结论**。
> 本阶段新增测试不需要模型权重；能离线运行（需要本地静态服务器 + 浏览器）。

## 5. 下一阶段实施路线图

### Phase 0（本阶段，已完成）
- 架构审计、Event IR v2、musicir、AI Engine Manager、MT3/Text2midi/BasicPitch 适配器、模型清单/SHA256/CLI、模型/服务隔离、评测函数、数据集/训练/路线文档与测试。
- **不做**：真实模型权重提交、自动下载大权重、合并 MT3/Text2midi、重写 DAW、大规模训练。

### Phase 1：真实本地模型服务与基线（下一步优先）
1. 在目标 Windows/GPU 机器建立 `server/ai`：一个符合协议的本地服务，内部按模型独立 venv；先接 YourMT3+，再接 Text2midi。
2. 实测并记录：模型加载时间、显存/内存峰值、CPU/GPU 推理时间、长音频分块、取消/卸载后的资源释放、与 Demucs 同时运行的稳定性。
3. 运行真实模型评估：MT3 在 Slakh2100 测试子集（以及可选 MAESTRO 非商业钢琴）上对比 Basic Pitch；记录 P/R/F1、Pitch、onset/offset、乐器/串轨。
4. Text2midi：固定 prompt 集，输出 Event IR、结构评测、人工听感/指令遵循；明确“CPU 是否可用/多慢”。
5. **验收**：真实结果写入报告；未通过不接 UI，不宣称支持。

### Phase 2：数据集与评测闭环
- 实现 `training/`（独立目录，不提交数据/权重）：数据集构建/清洗/去重/group split/manifest；先 Slakh/MidiCaps 小规模冻结子集。
- 固定评测脚本与报告；建立“真实模型/模拟模型/单元/集成”四类标签；禁止测试集泄漏到调参。
- 评估是否需要在 UI 增加模型选择与生成入口（失败回退 Basic Pitch/规则作曲）。

### Phase 3：LoRA/Adapter Pilot 与成本验证
- 先选一个方向（建议 Text2midi decoder LoRA 或 YourMT3+ Adapter）做 1 卡 pilot；固定数据/评测；与零样本基线比较。
- 记录效果/显存/时间/成本；决定是否扩大到全参数或多卡训练；更新模型卡/清单/许可说明。

### Phase 4：统一多模态研究（长期）
- 在独立模型与数据基础可靠后，再做共享表示/编码器/多任务解码的对照实验（音频-文本对比、共享 MIDI 解码器、任务适配器）；
- 不以合并权重为目标；只有跨模态评测（检索/对齐、识别、生成、编辑）显示净收益才推进；
- 持续遵守数据/代码许可（MAESTRO NC、MidiCaps BY-SA、YourMT3 GPL 隔离）。

## 6. 风险与未决问题

| 风险 | 影响 | 缓解/下一步 |
| --- | --- | --- |
| 真实 MT3 CPU/GPU 性能未知 | 普通 Windows 可能不可用/很慢 | Phase 1 实测；GPU 推荐；CPU 仅明确说明、可回退 Basic Pitch |
| Text2midi 参数接近 500M 且质量有限 | 指令遵循/结构不达预期 | 实测参数；LoRA 验证；不达标再考虑 LLM+MIDI 组合；不预先承诺 |
| YourMT3 GPL 源码与 MIT 仓库冲突 | 许可风险 | 独立服务/目录/进程边界；不复制源码；分发前法务核实 |
| 数据许可/版权（MAESTRO NC、MidiCaps BY-SA、来源 Lakh） | 商用训练风险 | 逐条记录许可、可商用过滤、不把 NC 混入商用；法务确认 |
| 模型服务与 Demucs 竞争显存/内存 | OOM/卡顿 | 按需加载、LRU、不同时常驻、资源监控；可在服务侧限制设备/并发 |
| 评测过拟合/挑选样例 | 虚假质量结论 | 固定 test/seed、盲评、记录失败、区分真实/模拟/单元/集成 |
