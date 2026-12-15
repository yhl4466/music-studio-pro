# 全量 DAW 重构（第二阶段）

> 目标：**完全脱离网格**。工程数据以秒级音符为唯一真源，播放/编辑/AI/识别/可视化/导出/存档全部只读 notes。
> 旧网格代码不再被主程序加载；旧工程通过迁移函数转换一次。

## 1. 新数据模型（schema v2）

```js
proj = {
  schema: 2, name, bpm, swing, meterN, meterD, masterVol, key, mode, keyOct,
  duration,            // 秒（工程长度）
  tracks: [{
    id, name, color, kind: 'mel' | 'drum', role,
    engine, osc, cut, res, env, detune, nOsc,
    vol, pan, reverb, delay, mute, solo,
    notes: [{ id, start, dur, pitch, vel }]   // 秒 / 秒 / MIDI / 0..1
  }],
  sel
}
```

- 旋律轨 `pitch` = 任意 MIDI（半音自由，不再有音阶行/升降号）。
- 鼓轨 `pitch` = 鼓 MIDI（36 kick,38 snare,39 clap,42 hhc,46 hho,45 tom,37 rim,49 crash）；
  播放时映射回现有 KIT 合成鼓。
- BPM 只影响节拍标尺/吸附/AI 生成，**不改动已存在音符的秒位置**。
- 工程长度 `duration`（秒）；新音符可自动延长；旧 `steps` 不再作为真源。
- 旧工程迁移：`pat` 网格音符 + `prec` 精确音符 + `acc` 升降号 → MIDI 秒音符；
  鼓行号→鼓 MIDI；迁移后删除 pat/prec/acc 依赖。

## 2. 新运行时模块

| 模块 | 作用 |
| --- | --- |
| `js/core/daw-state.js` | schema v2 构造/迁移/音符 CRUD/鼓 MIDI 映射/事件索引 |
| `js/audio/engine.js` | 按秒调度：`Play.time`、事件表、lookahead、循环、seek/pause/stop、离线调度入口 |
| `js/audio/render.js` | WAV 导出按秒离线渲染 notes |
| `js/ui/seek.js` | 秒级运输条/播放头 UI（不再有 step/uiStep/q） |
| `js/ui/daw.js` + `js/daw/*` | 新 DAW：编排轨列表 + 色半音钢琴卷帘 + 力度条 |
| `js/io/eventimport.js` | EventIR → notes（识别结果导入；旧 grid 参数向后兼容但不再写 pat） |
| `js/ai/grid-adapter.js` + `js/ai/compose.js` | AI 生成在临时网格完成，结束立即转 notes（不保留 pat） |
| `js/io/midi.js` | MIDI 导入/导出读写 notes |
| `js/io/project.js` | 存档/分享/撤销：schema v2 + 旧档迁移 |
| `js/viz/data.js`、`js/viz/audio.js` | 可视化读 notes、离线音频按 notes 调度 |
| `js/ui/toolbar.js`、`sidebar.js`、`piano.js` | 去掉 timeline/pat 依赖，改为 DAW 控制 |

## 3. 新编辑模式（参考 DAW）

- **编排（Arrangement）**：顶部分轨泳道（每轨一行，时间轴秒/小节双标尺）、音符条；
  轨道头：颜色、名称、M/S、选中；点击轨道切换钢琴卷帘。
- **钢琴卷帘（Piano Roll）**：选中轨道的色半音行（滚动音高）、时间网格、音符块；
  - 拖音符改起点/音高；拖右缘改时值；双击空白加音；Delete 删除；
  - Shift 点选/框选；Ctrl+C/V；Ctrl+A；方向键微调；
  - 吸附：关 / 1/4 / 1/8 / 1/16 / 1/32（按 BPM 换算，默认关）；
  - 力度条（Velocity Lane）：每音一根竖条，拖高度改力度；
  - 量化、移调、删除等基础编辑；
  - 缩放/适配、横向/纵向滚动、Ctrl 滚轮缩放、跟随播放头；
  - 播放头按秒平滑推进；点秒标尺/空白定位。
- **轨道管理**：新增旋律/鼓轨、删除、改名、颜色、M/S、音量/声像（侧栏），全部基于 notes。
- **空态**：引导 AI 作曲 / 识别导入 / 添加轨道。

## 4. 功能迁移

- AI：`compose.js` 继续复用和声/节奏算法，但生成结束立即转 notes（不再保留 pat；后续可重写为事件生成）。
- 识别：`importEventIR` 改为写 `t.notes`；识别面板结果/导入继续可用；精确时值/网格选项可简化为写入秒音符。
- 可视化：`viz/data.js` 接收 schema v2 notes；`viz/audio.js` 用新离线调度器按 notes 渲染；分析器统计 notes。
- 导出：WAV 按 duration/notes 离线渲染；MIDI 导入/导出按 notes；分享/存档/撤销保存 notes。
- 播放：所有功能共用新时间引擎；`Play.time`（秒）替代 step；无声音问题用 RMS 测试锁死。

## 5. 删除/隔离旧网格

- `index.html` 移除网格时间线/工具 DOM；`main.js` 不再 import `timeline.js` 的渲染器；
- `toolbar.js`、`sidebar.js`、`piano.js`、`seek.js` 移除对 timeline 的 import；
- 旧文件 `js/ui/timeline.js` 已删除；运行时无任何模块 import 它。
- 移除 `?view=grid`/旧版切换按钮；所有旧网格测试改为新 DAW 测试或删除。

## 6. 分阶段验收

1. **数据/引擎**：新建工程/AI/识别/旧档迁移→notes；实时播放有 RMS、暂停/恢复/seek/循环正常；
2. **编辑器**：色半音钢琴卷帘 + 编排 + 力度条可编辑，撤销/复制粘贴/吸附/缩放/滚动/跟随正常；
3. **功能迁移**：AI、识别导入、可视化、WAV/MIDI 导出、自动保存/分享全部在新模型下通过；
4. **隔离旧网格**：`index.html` 与新模块无 `pat/prec/steps/timeline.js` 运行时依赖；
5. **测试**：新 DAW e2e、播放 RMS、AI/识别/导出/可视化回归，性能（长曲无 per-cell DOM）。

## 7. 完成状态（已落地）

- **数据**：`schema: 2` + `notes` + `duration` 为唯一真源；旧 `pat/prec/acc/steps` 工程由 `normalizeDawProject` 一次性迁移。
- **编辑**：`index.html` 已移除旧网格 DOM 与「切换旧版网格」；`js/ui/timeline.js` 已删除；
  `js/ui/daw.js` + `js/daw/{model,render,interact}.js` 提供编排、色半音钢琴卷帘、力度条、
  拖拽/改时值/双击加音/删除/框选/复制粘贴/撤销/吸附/缩放/跟随。
- **功能**：
  - 实时/离线播放按秒调度（`Play.time`，无 step/uiStep/q）；暂停/恢复/定位/循环/自然收尾/主音量/改 BPM 全部通过 RMS 测试。
  - AI 作曲/单轨重写/续写/风格迁移结束即转 notes；识别面板识别结果导入 notes；MIDI/WAV 导出、MIDI 导入、分享链接、自动保存、撤销均已按 notes 走通。
  - 可视化页接收 schema v2：`viz/data.js` 用 `normalizeDawProject`，`viz/audio.js` 按 notes 离线调度 + 进度，`viz/analyzer.js` 统计 notes。
- **验收测试（2026-12-15）**：
  - `test/audio-daw/daw-check.mjs`：22/22（默认 DAW、编排/钢琴卷帘渲染、轨道头 M/S、拖音/时值/力度、撤销、创建/删除、复制粘贴、识别导入、AI、真实音频 RMS、时间显示、加轨、鼓组按 8 种打击乐器分行及编辑）
  - `test/audio-playback/playback-check.mjs`：20/20（首次/暂停恢复/停止/BPM/seek/快速重复/加轨/400 音符高密度/循环/自然收尾/连续 8 秒）
  - `test/audio-transcribe/e2e.mjs`：26/26（Basic Pitch 识别→面板编辑→notes 导入→MIDI/保存→播放→MP3/量化）
  - `test/audio-transcribe/regress-check.mjs`：9/9；`extra-check.mjs`：23/23；`formats-check.mjs`：6/6
  - `test/audio-separate/pipeline-check.mjs`：12/12；`separate-check.mjs`：11/11
  - 额外手工探针：旧网格工程迁移、分享链接往返、可视化页移交渲染（预渲染 22.4 秒 / 96 音符）、AI 在空工程上作曲、MIDI 导入、撤销恢复。
- **说明**：旧网格测试改为新 DAW 断言；`?view=grid` 已移除；`css/timeline.css` 仍保留共享外壳样式（stageTop/topbar/hchip 等），不含运行时网格逻辑。

## 8. 二轮修复（2026-12-15）

- **MIDI 导出时值**：`notesOfTrack(t, ti, ppq)` 的第三参数统一为每四分音符 tick 数（PPQ）。
  `tickPerSec = ppq × bpm / 60`；480 PPQ / 120 BPM → 960 ticks/s（修复原来再除以 4 导致时值缩短到 1/4）。
- **长工程声部上限**：`synth.js` 不再读 `proj.steps`；改为 `isLongProject`（`duration ≥ 120s` 或音符总数 `≥ 1024`）触发 64 声部，否则 48；导出 `voiceLimit` 供测试。
- **节拍器漏拍**：引擎把音符调度进度 `_lastNoteSched` 与节拍器进度 `_metroNext` 彻底分开，并抽出纯函数 `nextMetroBeats()`；
  未来音符提前入队不会再跳过尚未到来的拍点。
- **MIDI 变速曲目**：`parseMidi()` 保留完整 `tempos`（tick, usPerQuarter）与 `timeSigs`；`buildMidiTimeMap()`
  按分段累计秒换算，`importMidiData()` 用 `secOf(off) - secOf(on)` 计算跨变速点音符的时值，并还原文件开头拍号。
  导出仍以当前工程 BPM 写单速度（秒位置不漂移）。
- **轨道头 / 键盘栏设计**：编排轨道头独立宽度（默认 176px，常显 M/S、角色与音符数），钢琴卷帘键盘栏独立宽度
  （默认 92px）；可在标尺左栏边缘拖动分隔把手调整并持久化（`mpDawHeaderW` / `mpDawKeyW`）。
- **鼓组行语义**：鼓组轨的钢琴卷帘固定按 KIT 的 8 种打击乐器分行（底鼓/军鼓/拍手/闭镲/开镲/通鼓/边击/吊镲，行高 32px），
  不再按 MIDI 音高半音行显示；双击某行创建对应鼓音色，纵向拖动/方向键按乐器种类移动；编排泳道也按打击乐器种类纵向分组。
- **新增验证**：
  - `test/audio-daw/io-check.mjs`：16/16 —— JSON/MIDI/WAV 导出、JSON/MIDI 文件导入往返、自动保存、分享链接、作品库保存当前工程、
    变速 MIDI Tempo Map、`voiceLimit`、`nextMetroBeats`；
  - `test/audio-daw/daw-check.mjs`：19/19 —— 追加轨道头 M/S 点击测试与自适应左栏宽度坐标。## 9. 第三轮：鼓组识别适配 + 长曲播放性能（2026-12-15）

- **识别鼓组**：新增 `js/transcribe/drums.js`（瞬态 onset + 低/中/高频段 + 尾音衰减分类），
  分离出的 drums stem 不再交给 Basic Pitch，而是输出 8 种 KIT 打击乐事件（标准鼓 MIDI + extra.kit）；
  `separate.js` 默认 drums role=drum；`pipeline.js` 按 `st.id/instrument === drums` 分派专用识别。
- **导入鼓组**：`io/eventimport.js` 支持鼓组 IR：`kind:'drum'` 鼓组轨、pitch 就近映射 `DRUM_KIT_MIDI`、
  追加/替换/合并鼓组轨、拒绝旋律结果误写鼓组；**替换模式 = 移除目标旧轨并在原位置插入新的识别轨**（不再把音符写回旧轨）；
  识别面板按结果类型列出鼓组/旋律目标，
  角色下拉增加「鼓组 Drum」，统计/提示/导入 toast 用「鼓点」。
- **长曲播放性能**：
  - DAW 静态层缓存到离屏 canvas，播放时每 tick 只贴静态层并重画播放头（不再每 25ms 重新遍历/绘制 4000+ 音符）；
  - 编排/钢琴卷帘绘制改为直接遍历每轨 `info.notes`（原先是 O(轨数×全部事件)）；
  - `seek.js` 只在显示值变化时写 posMain / 进度条 / 时长 DOM；
  - 主题切换时重绘缓存静态层；滚轮/缩放/选择等交互仍走完整重绘。
- **作品库保存修复**：`ui/sidebar.js` 重新引入 `uid`（全量 DAW 重构时误删导入，点击「保存当前工程」会报 `uid is not defined`）；
  回归测试会真实点击作品库按钮并校验 localStorage 中新增了 schema v2 条目。
- **新增测试**：
  - `test/audio-daw/recognition-drum-check.mjs`：8/8（合成鼓 6 类识别、4 分钟鼓型 956 个鼓点、鼓组轨导入/替换为新轨/合并、旋律拒写鼓组、桩服务 drums stem 管线）；
  - `test/audio-daw/perf-check.mjs`：4/4（4 分钟 4180 音符工程逐帧播放头 0.04ms；真实播放 p95 40ms、无长任务）。
