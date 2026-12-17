# 云端训练数据规范与来源清单

> 机器可读来源清单：[`config/datasets.json`](../config/datasets.json)（许可核对日期 2026-12-17）
> 本阶段只建立规范与清单，不下载/清洗大规模数据、不启动训练。许可以官方页面/API 为追溯依据；商用前必须逐条复核与法务确认。

## 1. 总体原则

1. **合法与可追溯**：每个音频/MIDI/文本条目都必须能追溯到来源 URL/记录 id、许可、作者/数据集版本与获取时间；
   不把“网上可下载”当作可训练/可商用授权。
2. **原始文件 + manifest 为事实源**：数据集不存模型 token；可以存 Event IR v2 JSON 作为清洗/对齐后的派生表示，
   但必须保留到原始音频/MIDI 的引用、哈希与许可。
3. **三类数据统一组织**：audio-MIDI、text-MIDI、audio-text-MIDI；三模态通过同一 `piece_id/group_id` 关联。
4. **防泄漏优先于随机划分**：同一乐曲/同一来源/同一 MIDI 的不同切片、不同渲染、不同 caption 变体不得跨 train/valid/test。
5. **许可分层**：商业可用（如 CC BY 4.0，需署名）与非商业（CC BY-NC-SA）不得静默混入商业训练；按许可打标签并可在训练配置中按许可过滤。
6. **版本冻结**：数据快照、切分文件、过滤脚本、哈希清单固定版本；测试集一旦冻结不得用于调参。

## 2. 三类数据集规范

### 2.1 Audio–MIDI（识别训练/评测）

目录建议（不代表已下载）：

```
dataset-root/
  manifest.json
  audio/<piece_id>.{flac,wav}
  midi/<piece_id>.mid
  ir/<piece_id>.json           # 可选：规范化 Event IR v2（派生）
  splits/{train,valid,test}.json
```

`piece_id` 条目必填字段：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `piece_id` / `group_id` | 是 | 唯一乐曲 id / 防泄漏分组 id（同曲所有切片同组） |
| `audio` | 是 | 相对路径 + SHA256 + 时长/采样率/声道；或合法可访问的 HF/对象存储引用（固定 revision/哈希） |
| `midi` | 是 | 相对路径/引用 + SHA256；与音频时间对齐（标出对齐方式/偏差） |
| `tracks` | 是 | 轨道级元数据：instrument（canonical）、可选角色/鼓组/MIDI program；与 MIDI 轨道映射 |
| `durationSec` | 是 | 秒；与音频/MIDI 一致性校验范围 |
| `alignment` | 是 | 对齐来源/偏移（例如 Slakh 由合成保证；MAESTRO ~3ms 标注） |
| `license` / `source` | 是 | 许可 id、来源数据集/URL/版本、获取日期、引用要求 |
| `tags` | 否 | 风格、乐器、质量标记等 |
| `quality` | 否 | 自动检查结果/人工抽检评分（不能自动生成“已验证”假象） |

### 2.2 Text–MIDI（自然语言生成训练/评测）

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `piece_id` / `group_id` | 是 | 与 MIDI 关联；同 MIDI 的多 caption 同组 |
| `prompt` / `caption` | 是 | 原始自然语言描述（保留原文）；可选多语言版本 |
| `midi` | 是 | MIDI 路径/引用 + SHA256 |
| `labels` | 是 | 曲风/情绪/乐器/速度/调性等结构化标签（来源 = 原始标注、特征提取或 LLM 生成，需标明） |
| `controls` | 否 | 用于训练“结构化控制”的规范化 objects（与 `js/ai/generation-request.js` 对齐） |
| `structure_plan` | 否 | 可选的结构化音乐规划（段落/和弦进行/乐器进入等） |
| `license` / `source` | 是 | 许可、原始 Lakh/MidiCaps 文件 id、引用 |
| `caption_source` | 否 | 人工/规则/LLM 生成及其模型版本；不能把 LLM caption 说成人工标注 |

### 2.3 Audio–Text–MIDI（未来跨模态训练）

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `triplet_id` / `group_id` | 是 | 三者关联 id；同曲不同切片共享 group |
| `audio` | 是 | 音频路径/引用 + 哈希、来源与许可 |
| `midi` | 是 | MIDI 路径/引用 + 哈希、来源与许可 |
| `text` | 是 | 原始描述/结构化描述 + 来源（人工/生成）与许可 |
| `alignment` | 是 | 三者关系（是否同源渲染/人工对齐/时间映射）；跨模态样本不能假装精确同步 |
| `license` / `source` | 是 | 各模态可能许可不同，分别记录并标注可商用性 |
| `contract` | 否 | 训练允许的任务类型（检索/对齐/生成/识别） |

**tri-modal 构造建议**：优先使用本身有明确许可的 MIDI（如 Slakh/MidiCaps/自有数据）合成音频并生成/人工校验描述；
不要从受版权保护的商业音频直接制作未授权三元组。MidiCaps 描述是 LLM 基于特征生成，不等于人工语义标注，应记录生成模型/版本。

## 3. 数据清洗、去重、切片与对齐

1. **解码/格式检查**：音频可解码且时长/采样率在范围；MIDI 可解析、有音符；IR 通过 `validateIR`；不合法条目入拒绝日志，不静默丢弃。
2. **规范化**：统一秒/MIDI/velocity 口径（Event IR v2）；去除整段静音/超短碎片；长曲按固定窗口（如 10–30s，带上下文/重叠）切片，
   切片必须保留原始 `piece_id/group_id`、起止秒、原始文件哈希。
3. **去重**：
   - MIDI：规范化音高/时间后的内容哈希（去除无关 meta/速度格式） + 轨道/乐器签名；
   - 音频：音频指纹/感知哈希（对转码/轻微编码差异鲁棒）；不能只用文件名；
   - 文本：规范化后哈希 + 语义近似去重（人工抽查）；
   - 保留原始文件时记录重复组，不把“不同版本/不同码率”分到 train/test。
4. **对齐**：音频-MIDI 对齐误差/方法必须记录；合成数据（Slakh）可认为精确对齐，但仍要验证 MIDI 时长/偏移；
   对不齐的样本进入 reject。
5. **质量评估**：自动指标（时长、静音比、轨数、音符密度、音域、乐器种类、解析错误）+ 人工抽检抽样方案；
   质量分 layer 记录；不把 CAPTION/标签模型输出当作 ground truth。

## 4. 训练/验证/测试划分与防泄漏

- **按 group 划分**，不是按切片随机划分：`group_id` 由同一乐曲/同一源文件/同一 MIDI（含不同渲染、转码、caption、切片）生成；
  同一 group 的全部记录只能出现在 train 或 valid 或 test 之一。
- 另按**来源/作者/录音场次/作曲家**（可得时）做分组，避免同风格/同演奏者泄漏；给出分层抽样策略（许可/乐器/时长）。
- 推荐首版：train/valid/test 约 80/10/10（小数据可 90/5/5）；测试集冻结并保存切分文件 SHA256；
  不基于 test 结果反复调参；最终报告需列出各组大小/许可分布。
- **多模态共享 group**：同一乐曲的 audio/MIDI/text 变体使用同 `group_id`，tri-modal 切分必须整体移动。
- **污染检查**：与已发布模型训练集/公开 benchmark 做近似重复检查（若有条件）；保留检查日志。
- 需要同时报告“按许可过滤后”的统计（例如排除 NC 数据后的商业可用子集）。

## 5. 已核实的数据来源清单（2026-12-17）

> 详细机器可读字段见 `config/datasets.json`。以下许可以官方页面/API 核对结果为准；未列出的不代表可自由使用。

| 数据集 | 模态 | 许可（官方） | 规模/用途 | 商用与注意点 |
| --- | --- | --- | --- | --- |
| **Slakh2100** | audio + MIDI（多轨对齐） | **CC BY 4.0**（Zenodo record 4599666 API） | 2,100 首自动混音；对齐多轨 MIDI；FLAC 下载 105GB，解压转 WAV 近 500GB；来源 Lakh MIDI v0.1 | 允许商用但需署名；适合多轨识别/分离训练与评测；注意大存储与 Lakh 来源归属 |
| **MAESTRO v3.0.0** | audio + MIDI（钢琴） | **CC BY-NC-SA 4.0**（官方页面） | ~200 小时钢琴演奏，音频/MIDI 约 3ms 对齐；zip 101GB（解压 120GB） | **非商业**且相同方式共享；仅作非商业研究/评测，不应直接用于商业训练 |
| **MidiCaps** | text + MIDI（+特征） | **CC BY-SA 4.0**（HF dataset card） | 168,385 对 MIDI/caption；HF storage ~4.77GB；来源 Lakh MIDI；官方 90/10 split 可选 | 要求署名+相同方式共享；caption 由特征+LLM 生成；商用前逐条核对 Lakh/MIDI 原始版权与第三方的素材 |
| **vocadito（现有测试素材）** | audio + reference notes（小型） | 测试文件注释称 **CC BY 4.0**（来自 Basic Pitch 测试资源；未在本阶段重新获取官方许可页） | 现有 short vocal clips/参考；仅用于现有测试 | 仅作现有测试资产；扩展使用前需重新核验官方来源与许可 |

**重要**：上表许可证只针对数据集整体声明；MAESTRO 的 NC 限制、MidiCaps 的 BY-SA 义务、Slakh 的署名要求必须在训练/分发前落实。
“CC”数据中可能包含第三方版权素材（例如 MIDI 来源），需逐条核对来源清单、取得法务意见；本文件不构成法律意见。

## 6. 本阶段的落地物

- `config/datasets.json`：来源、许可、规模、用途、核验日期（机器可读）。
- 数据集 loader/split 实现**未在本阶段加入**（避免未经清洗/许可核实就引入大数据）；下一阶段按 [05-cloud-training.md](05-cloud-training.md)
  在独立 training 目录/对象存储里实现，按本规范输出 manifest/splits，不提交原始数据到 Git。
