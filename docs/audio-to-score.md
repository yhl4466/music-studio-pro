# 音频识别 · 多声部转录（Audio → Notes）

> 浏览器本地完成：Basic Pitch 复音转录 → Event IR（秒级时间、可序列化）→ 可逆过滤/人工校正/动态量化
> → 三种导入方式（追加 / 替换 / 合并）→ 工程音轨；可选本地 Demucs 服务做音源分离与多轨转录。
> 入口：主界面 **菜单 → 音频识别 · 转乐谱**。

---

## 1. 架构

```
音频文件 → 解码 + OfflineAudioContext 重采样(22050 单声道)
        ├─(可选) 音源分离服务(Demucs) → stems(vocals/drums/bass/other)
        │        └→ 每个 stem 独立转录
        → 转录调度(js/ui/transcribe.js，只认 Event IR)
        → 后端接口(js/transcribe/backend.js) ┬─ Basic Pitch（复音，Worker+WASM）
                                              └─ 单旋律 DSP（兜底）
        → Event IR v1（秒级时间 / 复音 / 多轨 / timeMap / 可序列化 / 可逆过滤 / 动态量化）
        → 导入适配器(js/io/eventimport.js) → 工程音轨(pat/prec/acc) → 原有播放/编辑/保存/MIDI
```

## 2. 模块

| 文件 | 职责 |
| --- | --- |
| `js/transcribe/eventir.js` | Event IR v1：校验/过滤/量化/统计/序列化/合并 |
| `js/transcribe/rhythm.js` | 网格定义（1/4…1/32/三连/附点/auto/off）、BPM 估计、动态量化、timeMap |
| `js/transcribe/backend.js` | 后端接口 + 注册表 |
| `js/transcribe/backends/basicpitch.js` | 模型预取进度、Worker 协议、看门狗、重启重试 |
| `js/transcribe/backends/basicpitch.worker.js` | 推理 Worker 源码（分帧/分块/拼接/作用域/阈值） |
| `js/transcribe/backends/mono.js` | 单旋律 DSP 兜底后端 |
| `js/transcribe/pipeline.js` | 统一管线：直接 / 自动 / 分离后分轨；阶段进度、取消、自动勾选、多轨合并（见 [transcribe-pipeline.md](transcribe-pipeline.md)） |
| `js/transcribe/separate.js` | 音源分离客户端（HTTP 协议、进度、取消、stem 解码）+ 多轨合并 |
| `js/io/eventimport.js` | Event IR → 工程音符：追加 / 替换 / 合并；音域规划；事务回滚 |
| `js/ui/transcribe.js` | 面板：波形/试听/识别/多轨 stem/动态网格/三种导入 |
| `vendor/basicpitch/` | 打包 Worker + 模型 + WASM + 许可证 + 构建脚本 |
| `server/separate/` | 可选 Demucs 本地服务（FastAPI + htdemucs） |

## 3. 后端接口

`initialize / transcribe / cancel / dispose / getStatus`；UI 只消费 Event IR。
新增 MT3 / Omnizart：加一个 backend 文件 + 一行注册，UI 与导入不改。

## 4. Event IR

```json
{
  "version": 1, "duration": 30, "timeUnit": "seconds",
  "timeMap": { "bpm": 120, "meterN": 4, "meterD": 4, "beats": [0,0.5], "source": "detected" },
  "source": { "backend": "spotify-basic-pitch", "device": "wasm", "elapsedMs": 4120 },
  "tracks": [{ "id": "stem-0", "name": "vocals", "instrument": "vocals",
    "events": [{ "type": "note", "onset": 0.125, "offset": 0.625, "pitch": 60,
                 "velocity": 92, "confidence": 0.97 }] }],
  "warnings": []
}
```

- 时间一律秒；**原始事件永不量化**。
- `confidence` = 模型置信度；`velocity` = 派生映射（`30+97·amp^0.6`），不是真实力度。
- `timeMap` 只描述"音乐时间"（BPM/拍点/拍号），不改变事件时间。
- 过滤/量化都返回新 IR（可逆）。

## 5. Basic Pitch

- 模型 ICASSP 2022（0.9MB）+ Worker（2.1MB）+ WASM（0.65MB），随站点分发，运行期零 npm/零构建。
- 分块 6s + 前后 0.5s 上下文；跨块 55ms/同音高合并；每块收紧张量作用域；WASM 优先、CPU 兜底。
- 音符阈值取官方默认（onset 0.5 / frame 0.3 / 最短 11 帧）——实测与 Python 参考实现一致。
- 超时/无响应：90s 看门狗 → 重启线程重试一次 → 仍失败则明确报错。

## 6. 导入方式（三种）

| 方式 | 行为 | 音域 | 冲突处理 |
| --- | --- | --- | --- |
| 追加为新音轨 | 保留原工程，追加 1..N 条轨 | 按识别结果规划 | — |
| 替换目标音轨 | 清空目标轨原有音符后写入 | 重新规划（旧音符本就要删） | — |
| 合并到目标音轨 | 保留原音符，追加/合并 | **保持原音域**（改 keyOct 会让旧音符变调） | 完全重合去重；重叠>50% 时更长优先；越界跳过并计数 |

- 导入前预览：目标名、将被替换的旧音符数、新增数、越界数、占用小节数。
- 统一走 `beginEdit/commitEdit`；失败回滚步骤/选中/BPM/新轨与目标轨快照。
- 替换/合并均支持 Ctrl+Z。

## 7. 节奏与动态量化

三种时间概念分离：

- **音频时间**：事件 `onset/offset`（秒），永不改；
- **音乐时间**：`timeMap`（BPM/拍点/拍号）+ 换算函数；
- **显示量化**：网格吸附，只影响显示/导入落格。

网格：`1/4 · 1/8 · 1/16 · 1/32 · 八分三连(t8) · 十六分三连(t16) · 附点八分(d8) · 附点十六分(d16) · auto · off`；
强度 0..1（0=完全保留真实时间）。`auto` 逐音在候选网格里选误差最小且不超过阈值的；`off` 不量化。

落格规则：**只有与 16 分格整数倍兼容的网格才能写 t.pat**（1/8、1/16、1/4…）。
三连音 / 附点 / 1/32 自动退回 `t.prec`（精确时值），绝不为了落格篡改时值。

BPM：面板「分析 BPM」用起音包络自相关估计（并给置信度），可手改；BPM 只影响网格与播放速度，
不改变事件秒级时间。拍号检测不可靠，默认 4/4，按需手改（见限制）。

## 8. 音源分离与多轨（已并入统一识别管线）

**一条管线、一个按钮**：`js/transcribe/pipeline.js` 编排
`解码 →（可选）分离 → 下载 stem → 逐 stem 识别 → 合并多轨 Event IR`，UI 只订阅统一的
`onStage(stage, pct, label)`。三种方式：

| 方式 | 行为 |
| --- | --- |
| 自动（默认） | 1.5 秒内能连上本地分离服务就分轨，否则直接识别，并在状态栏说明原因 |
| 分离后分轨 | 强制分离；人声 / 贝斯 / 其他各生成一条音轨，角色自动映射（lead / bass / pad），可在 stem 行里改 |
| 直接识别 | 整段混音 → 一条音轨（没有分离服务时的完整功能） |

> 长曲（>120 秒）在「自动」模式下**默认走分离**（只识别人声）：htdemucs 在 CPU 上约 3 倍实时，
> 4:38 的歌约 15 分钟；面板会先给出预估。想快可取消「长曲也分离」，改为直接识别（约 2 分钟，但杂音多）。

- 分离服务是**可选**的本地程序（`server/separate/` + htdemucs），协议见该目录 README：
  `GET /health` → `POST /separate` → 轮询 `GET /jobs/<id>` → `GET /stems/<key>/<name>.wav`。
- **stem 输出是 22050 单声道 PCM16**（不再是 44.1k 立体声）：浏览器端用一小段 WAV 解析器直接
  转 Float32，**0 次 `decodeAudioData`、0 次 `OfflineAudioContext`、0 次 AudioBuffer 分配**；
  每个 stem 体积约为旧格式的 1/4（9.1s：392KB vs 1.6MB）。
- 默认勾选**跳过鼓组**（Basic Pitch 不识别打击乐）与 **RMS < -55dB 的静音 stem**：
  服务端返回每个 stem 的 `rmsDb/peak`，面板里也能手动勾选/改角色。
- 分离 ≠ 乐器识别：htdemucs 只给 vocals/drums/bass/other，other 里的钢琴/吉他并未分开；
  UI 用来源名命名音轨，并允许改名/换音色。
- 分离误差：按模型 segment（7.8s、25% 重叠）逐段推理，与 demucs 官方 `apply_model(split=True)`
  的三角权重加权平均数学一致；但**不做官方默认的随机 shift 增强**（`shifts=0`），这是为可复现
  与速度做的取舍（论文称 shifts≈+0.2dB SDR）。

## 9. 播放稳定性

见 [playback-stability.md](playback-stability.md)：主门限未重开、调度器重复、上下文挂起静默假死、
节点泄漏、prec 调度 O(n) 五个根因与修复；真实音频输出测试 14/14。

## 10. 旧工程兼容

工程格式 `ver:7` 与 `pat/prec/acc` 语义不变；识别只追加/替换/合并指定轨；Event IR 不写入工程文件。
旧工程打开/播放/编辑/保存/MIDI 导入导出/撤销行为不变。

## 11. 实测

| 素材 | 类型 | 结果 |
| --- | --- | --- |
| vocadito_10.wav（9.1s 真实人声） | 真实录音，参考=官方实现（28 音） | P=0.966 R=1.000 F1=0.982，音高准确率 1.000，起音 2ms，时值 3ms |
| vocadito_14.wav（12.2s 真实人声） | 真实录音，无标注 | 26 个音，音域 54–64 |
| chords.wav（5.2s 合成复音） | 合成（强泛音），精确标注 | 25 个音（含泛音误检），复音保留；导入/替换/合并/网格均通过 |
| melody.wav（3.4s） | 合成单旋律 | 9/9 音全对 |
| 推理耗时 | — | 3.4s→2.4–4.2s；5.2s→4.5s；9.1s→约 8–15s（空闲 CPU） |
| 主线程 JS 堆（performance.memory） | 5.2s 音频 + WASM | 起始 2.2MB → 模型加载后 3.1MB → 识别后 5.3MB（WASM 堆另计） |
| 模型加载 | — | 832ms（已缓存） |
| 播放测试 | — | 14/14（RMS 真实输出） |
| 分离协议（桩）+ 统一管线 | 桩分频服务 + mono-dsp | 11/11 + 11/11（健康/进度/取消/错误/缓存/stem 解码/自动勾选/角色/多轨合并/导入/降级） |
| **真实 Demucs（htdemucs）** | 9.1s 真实人声（vocadito_10），2 核 i5-7200U | 模型常驻后 **23s** 分出 4 个 stem（22050 单声道，各 392KB）；vocals -16.6dB / peak 0.90，drums/bass/other -60~-72dB（能量 99%+ 在 vocals，符合无伴奏人声预期） |
| 同一文件再次分离 | 同上 | **47ms**（服务端按输入 sha256 缓存，不排队、不推理） |
| 116 小节 / 105 行时间线 | 7 轨、约 1500 个精确时值音符 | 行级裁剪后仅 30 行参与绘制；横向滚动 121→48ms/帧；长曲播放跟随改为整页跳页 |
| 真实 Demucs | 5.2s 合成和弦（无鼓/贝斯/人声） | v1 实测 48s；能量全部落入 other（模型对无对应声源的输入不给假 stem，符合预期） |

## 12. 未完成 / 未验证（必须如实说明）

1. **Demucs 真实分离已在本机跑通**（2026-12-13，服务 v2）：Python 3.12 venv + torch 2.5.1+cpu +
   demucs 4.0.1（PyPI 版没有 `demucs.api`，服务端改用 `get_model` + 逐段 `apply_model`），
   htdemucs 权重 80.2MB。实测：9.1s 真实人声模型常驻后 23s 分出 4 stem（22050 单声道），
   能量 99%+ 落在 vocals；缓存命中 47ms。**仍未做**：带参考 stem 的 SDR 评测
   （MUSDB18 等素材未下载），以及 BS-RoFormer 对比。
2. **真实钢琴/吉他/贝斯/鼓组/多乐器混音的带标注评测**仍缺素材（数据集体积/网络限制），评测脚本已通用化。
3. 拍号自动检测未实现（固定 4/4 + 手改），变速曲的 timeMap 未支持（单一 BPM）。
4. 多轨结果在钢琴卷帘里是"合并显示 + 逐轨来源名"；stem 行有独立试听与角色选择，但没有做逐轨独立过滤（过滤仍作用于全部结果，可逆）。

## 13. 测试

前置：`node test/audio-transcribe/serve.mjs 8098`；分离测试另需 `node test/audio-separate/stub-server.mjs 8791`。

```bash
node test/audio-transcribe/fixtures.mjs       # 合成素材（mp3/flac/m4a 需要 ffmpeg）
node test/audio-playback/playback-check.mjs   # 播放稳定性（真实 RMS）
node test/audio-transcribe/e2e.mjs            # 端到端 UI/识别/编辑/导入/保存/MIDI
node test/audio-transcribe/extra-check.mjs    # Event IR / 三种导入 / 动态量化 / BPM / 兜底后端
node test/audio-transcribe/formats-check.mjs  # 格式解码与错误提示
node test/audio-transcribe/real-music.mjs     # 真实人声 + 合成复音指标
node test/audio-transcribe/regress-check.mjs  # 原工作站回归
node test/audio-separate/separate-check.mjs   # 分离协议 + 多轨转录（桩服务）
node test/audio-separate/pipeline-check.mjs   # 统一管线：分离→下载→识别→角色→复用→取消→降级
```

## 14. 扩展方向

- Demucs 服务 + MUSDB18 参考 stem 的 SDR 评测；
- MT3 / Omnizart 后端（多乐器事件）；
- 拍号/变速 timeMap（每小节 BPM 列表）；
- 逐轨独立过滤/重识别 UI（当前 stem 行可试听/改角色/重新识别勾选项）；
- pitchBends/微分音（worker 已有 contour 输出）。
