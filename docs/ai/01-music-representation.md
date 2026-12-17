# 统一音乐表示层（Music Representation Layer）规范

> 版本：Event IR **v2** · 代码：`js/transcribe/eventir.js`、`js/transcribe/musicir.js`
> 定位：模型 ↔ 应用之间交换音乐信息的**唯一中间层**；DAW 编辑数据仍为工程 schema v2；模型内部 token 不进入本层或工程数据。

## 1. 设计原则

1. **复用优先**：沿用项目现有 Event IR（v1）的时间即秒、MIDI 音高、Event IR 轨道/事件思想；不创建第二套核心音符结构。
2. **兼容扩展**：v2 只新增可选字段；旧 v1 JSON 由 `normalizeIR/parseIR` 自动升级，不丢已有音符。
3. **编辑态与交换态分离**：
   - 工程（`core/daw-state.js` schema v2）：`track.notes=[{id,start,dur,pitch,vel}]`，带音色/混音/颜色等编辑状态；
   - Event IR v2：用于识别/生成/评测/数据集交换，带来源、置信度、乐器、段落、和弦等。
4. **模型 token 隔离**：MT3 token、Text2midi REMI token、任何未解码的模型序列只存在于推理服务内部；
   网络/文件边界一律传输 Event IR JSON（或 MIDI 文件），DAW 不解析 token。
5. **粒度与来源可追溯**：轨道和音符都可带可选来源 `source`；数据集侧另有 manifest 记录授权/哈希/切分。

## 2. 统一口径

| 概念 | 统一规则 |
| --- | --- |
| 时间 | `seconds`（秒，浮点，`>=0`）；Event IR `onset/offset`，工程 `start/dur`；MIDI tick 只在 MIDI I/O 边界换算 |
| 音高 | MIDI 整数 0–127；鼓组按 GM/项目 KIT 映射；不在 Event IR 中混用音名/频率 |
| 力度 | Event IR `velocity` 整数 1–127；工程 `vel` 0..1；转换 `velocity=clamp(round(vel*127),1,127)`、`vel=clamp(velocity/127,0.02,1)` |
| 置信度 | `confidence` 0..1；与 velocity 分开，绝不把模型后验概率当真实力度；Basic Pitch 的 amplitude→velocity 是派生映射 |
| 节拍/速度 | `timeMap`：`bpm>0`、`meterN>=1`、`meterD in {1,2,4,8,16}`、`beats[]`（秒，可选）、可选 `tempoMap[]`；变速曲目按秒位置保存 |
| 调性 | `key={tonic, mode, confidence?}`；`tonic` 如 C/C#/Db，`mode` 如 major/minor |
| 乐器标识 | 统一使用 `normalizeInstrument()` 的 canonical id（见下表）；未知音色允许保留为小写原值或 `unknown`，不强行猜 |
| 轨道角色 | `role` 与工程对齐：`lead/bass/pad/chord/arp/drum/custom`；`kind` 为 `mel/drum` |
| 轨道与音符来源 | `track.source` / `event.source` 可放字符串或 JSON 对象（服务/模型/数据集/源轨）；不存模型 token |
| 可选扩展 | `extra` 只允许可 JSON 序列化的辅助字段；关键语义必须用规范字段，不把未知字段当契约 |

### 规范乐器 id（`INSTRUMENTS`）

`drums`、`piano`、`guitar`、`bass`、`vocals`、`strings`、`brass`、`woodwind`、`synth`、`organ`、`unknown`。
常见别名（`Electric Bass`、`Electric Guitar`、`Percussion`、`Vox` 等）由 `normalizeInstrument` 归一；鼓组类会同时设置 `kind='drum'`。

## 3. Event IR v2 字段规范

根对象：

| 字段 | 必填 | 类型/约束 | 说明 |
| --- | --- | --- | --- |
| `version` | 是 | `2`（读取兼容 `1`） | 当前规范；`normalizeIR` 输出 2；未知版本报错 |
| `timeUnit` | 是 | `'seconds'` | 统一时间单位 |
| `duration` | 是 | 有限数 `>=0` | 音频/乐曲秒时长；0 时可由事件推导 |
| `source` | 是 | 对象 | 来源/模型/版本/设备/参数等（如 `backend,model,modelVersion,device,stems`） |
| `tracks` | 是 | 数组 | 轨道列表；校验要求 track id 唯一 |
| `warnings` | 否 | 字符串数组 | 非致命问题（默认 `[]`） |
| `timeMap` | 否 | 对象 | `{bpm, meterN, meterD, beats:[], tempoMap?:[{time,bpm}], source?}` |
| `key` | 否 | 对象 | `{tonic, mode, confidence?}`（`root` 可作为 `tonic` 的 legacy 别名读取） |
| `sections` | 否 | 数组 | `[{id?, label?, start, end, confidence?, source?}]`，`0 <= start < end` |
| `chords` | 否 | 数组 | `[{start, end, root, quality?, confidence?, source?}]`，`0 <= start < end` |
| `provenance` | 否 | 对象 | 自由来源/许可/数据集/记录 id 等（数据集 manifest 另行强制） |

轨道对象：

| 字段 | 必填 | 类型/约束 | 说明 |
| --- | --- | --- | --- |
| `id` | 是 | 非空字符串 | 轨道唯一 id |
| `name` | 是 | 字符串 | 显示名 |
| `instrument` | 是 | 非空字符串（建议 canonical） | 主乐器；鼓组为 `drums` |
| `events` | 是 | 数组 | 目前仅允许 `type:'note'` 事件；非音符事件会被 normalize 过滤 |
| `role` | 否 | 字符串 | DAW 角色；`drums` 轨通常为 `drum` |
| `kind` | 否 | `'mel'/'drum'` | 缺省时可由 instrument/role 推断鼓组 |
| `sourceRole` | 否 | 字符串 | 来源 stem 标识（如 `vocals/drums/bass/other`） |
| `channel` | 否 | 整数 0–15 | MIDI 通道（如需要） |
| `source` | 否 | 字符串/对象 | 该轨来源信息（stem/backend/model/trackId 等） |
| `extra` | 否 | 对象 | 可选扩展 |

音符事件：

| 字段 | 必填 | 类型/约束 | 说明 |
| --- | --- | --- | --- |
| `type` | 是 | `'note'` | 音符事件 |
| `onset` | 是 | 有限数 `>=0` | 开始秒 |
| `offset` | 是 | 有限数 `> onset` | 结束秒（零长度非法） |
| `pitch` | 是 | 整数 0–127 | MIDI 音高 |
| `velocity` | 是 | 整数 1–127 | 力度（不是置信度） |
| `confidence` | 是 | 0–1 | 模型识别置信度或 1（人工/工程来源） |
| `id` | 否 | 字符串 | 可追溯 id（工程音符 id 转换时保留） |
| `instrument` | 否 | 字符串 | 单音符级乐器（多乐器/多声部模型可逐音符给出） |
| `source` | 否 | 字符串/对象 | 音符来源 |
| `pitchBends` | 否 | 数字数组 | 预留弯音信息 |
| `channel` | 否 | 整数 0–15 | MIDI 通道 |
| `extra` | 否 | 对象 | 如鼓组 `kit`、模型额外分数（可 JSON 序列化） |

## 4. 校验与清洗

- `normalizeIR(ir)`：接受 v1/v2，输出 v2；清洗非法事件（非有限值、`offset<=onset`）、按 onset/pitch 排序、补默认值；
  保留扩展字段；**不保证报告所有问题**，用于宽松加载/迁移。
- `validateIR(ir)`：非破坏性严格校验，返回 `{ok, errors, warnings}`；检查版本、时间单位、根字段、track id 唯一、
  instrument 非空、note 数值范围/类型、timeMap/key/sections/chords 结构。数组字段范围错误逐条报告；不排序/不修改输入。
- 导入/服务边界建议：先 `normalizeIR` 再 `validateIR`；不合法时拒绝写入工程或记录错误；缺失可选字段不视为错误。
- 现有 DAW 工程由 `normalizeDawProject` 校验/迁移（旧 schema → schema v2 notes）；工程侧不要求模型字段。

## 5. 版本兼容策略

1. **v1 → v2 自动升级**：`normalizeIR`/`parseIR` 接受 version 1，补齐可选字段并将 `version` 设为 2；
   旧测试/旧 JSON 继续可读；不需要迁移 DAW 工程（工程仍是 schema v2 notes）。
2. **未知版本拒绝**：version 3/0/缺失等抛错，避免静默误读。
3. **未来 v3 规则**：只做增量字段（additive），必须保留 v1/v2 读取器；破坏性改动需要显式迁移函数与测试。
4. **序列化**：纯 JSON、无函数/循环引用/二进制；`serializeIR/parseIR` 往返保留 v2 字段与音符。
5. **不向后兼容的边界**：模型内部 token（MT3/REMI）不作为 IR 字段保存；MIDI 文件通过 I/O 适配器转换，不当作 Event IR 存储。

## 6. 转换边界

### 6.1 Event IR ↔ DAW 工程（`js/transcribe/musicir.js`）

- `projectToIR(project, opts)`：`normalizeDawProject` 兼容迁移后转成 Event IR v2；
  音符：`start→onset`、`dur→offset-onset`、`pitch→pitch`、`vel→velocity`（×127）、`confidence=1`；
  轨道：`instrument` 由工程 role/kind 推断（鼓组→drums、bass→bass、合成轨→synth 等），保留 `role/kind` 与来源；
  `key/mode`、`bpm/meter` 写入 `key/timeMap`；工程级提取 `provenance`。
- `irToProject(ir, opts)` / `irToProjectTracks`：Event IR → DAW schema v2 对象；
  鼓组按 `DRUM_KIT_MIDI` + `drumKitIndexForMidi` 映射；`velocity/127` → `vel`；
  可选 `sourceRef` 仅作来源标记，不写模型 token。
- `js/io/eventimport.js`：**UI 现有的导入路径**仍使用它（new/replace/merge、失败回滚、撤销）；
  `targetMode:'replace'` 语义是移除旧轨并在原位置插入新识别轨；鼓组结果只能进鼓组轨。
- 边界原则：工程文件不会被自动替换为 Event IR；模型结果先成为 IR，再经导入层决定是否/如何进入工程。

### 6.2 Event IR ↔ MIDI

- 当前 MIDI 导入/导出由 `js/io/midi.js` 完成（工程 notes ↔ SMF 格式 1；支持 Tempo Map/拍号与鼓组通道映射）。
  本阶段没有改变该稳定路径；Event IR 与 MIDI 的**逐事件转换**留给服务/未来 `midiToIR` 适配器：
  - MT3/Text2midi 服务内部应先用官方 tokenizer 解码成 MIDI/音符，再输出 Event IR（推荐）；
  - Event IR → MIDI 烘焙时需固定 PPQ、速度、鼓组通道 = 10（内部 channel 9）等；现有工程的 MIDI 导出继续负责最终文件；
  - MIDI 的 velocity/秒时间/节目变更等与 Event IR 字段一一映射；**不要把 MIDI 文件字节或 token 塞进 Event IR**。
- **MusicXML**：当前仓库没有 MusicXML 导入/导出实现；本阶段仅定义边界，不声称支持。后续可写独立适配器
  （MusicXML ↔ Event IR），不改 DAW 工程核心。

### 6.3 数据集 ↔ 模型

- 数据集记录以音频/MIDI/文本原始文件 + manifest（许可、来源、哈希、切分）为事实源；
  训练加载器应把 MIDI 转成 Event IR 或模型 token，不能要求数据集存模型 token。
- 模型生成/识别输出必须为 Event IR v2 后进入评测/导入层；禁止把模型 token 作为工程或训练数据的核心存储格式。

## 7. 与旧工程/旧测试的兼容

- 旧 DAW 工程（schema <2 或 pat/prec 网格）：`normalizeDawProject` 一次性转 schema v2 notes（现有测试覆盖）。
- 旧 Event IR JSON（version 1）：`normalizeIR` 自动升级 v2；现有 `extra-check` 中 v1 构造测试继续通过。
- 现有识别管线/分离服务：`buildMergedIR` 与 `stemsToEventIR` 已改为输出 v2 并保留 `role/sourceRole/stem`；UI 导入无需改。
- 保留的兼容旧逻辑没有被删除：分离服务 stem 协议、旧识别后端 mono-dsp、工程旧 schema 迁移均保留。

## 8. 示例（v2）

```json
{
  "version": 2,
  "timeUnit": "seconds",
  "duration": 12.5,
  "source": { "backend": "mt3-service", "model": "yourmt3plus", "modelVersion": "2024" },
  "timeMap": { "bpm": 120, "meterN": 4, "meterD": 4, "beats": [], "tempoMap": [] },
  "key": { "tonic": "C", "mode": "major" },
  "sections": [{ "label": "A", "start": 0, "end": 12.5 }],
  "chords": [{ "start": 0, "end": 2, "root": "C", "quality": "maj" }],
  "tracks": [{
    "id": "stem-0-0", "name": "Piano", "instrument": "piano", "role": "pad", "kind": "mel",
    "source": { "stem": "other", "backend": "mt3-service" },
    "events": [{ "type": "note", "onset": 0.5, "offset": 1.2, "pitch": 60, "velocity": 96, "confidence": 0.91 }]
  }],
  "warnings": []
}
```
