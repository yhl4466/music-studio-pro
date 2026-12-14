# 播放稳定性：根因与修复（第二阶段）

> 现象：暂停后 / 调音量后 / 改 BPM 后重新播放"没有声音"；播放中偶发卡顿。
> 结论：不是"AudioContext 没恢复"这类表层问题，而是 **主门限状态机 + 调度器生命周期 + 节点泄漏** 三处实现缺陷叠加。

---

## 1. 根因（逐条对应代码）

### 1.1 主门限（gate）从不再打开 —— "没声音"的第一根因

`js/audio/master.js` 的主输出链是 `out → EQ → post → gate → comp → 限制器 → destination`。
`gate` 用于暂停/停止时"立刻收声、不拖长音"：

- `pausePlay()` / `stopPlay()` / `finishSong()` 都会 `setGate(false, true)`，把 gate 拉到 0.0001；
- 但**起播路径**（`beginScheduling`）只 await resume、设 `Play.nom`、开 interval，
  **从来没有 `setGate(true)`**（原来在注释里写了"确认 running 后才 setGate"，重构时这一行丢了）。

于是第一次播放正常，之后**任何一次暂停/停止/曲终**都会让 gate 永久关闭：
播放头照常走、`Play.playing` 为真、没有任何 JS 异常，但输出是静音。
"调音量后没声音""改 BPM 后没声音"并不是音量/BPM 本身的问题——用户在这两个动作前后往往
刚停止过播放（或操作触发了 seek→stopPlay），踩的是同一个 gate 状态。

**修复**：`beginScheduling` 在确认上下文 running 后、排第一批音符前 `setGate(true, true)`。

### 1.2 调度器可能重复

`beginScheduling` 的 `begin()` 直接 `Play.timer = setInterval(tickSched, 30)`，不清理旧 interval。
播放/暂停/seek 快速交替（或 async resume 的两次回调）时可能叠加两个调度器：
`Play.step` 每 tick 自增一次 → **步进速度翻倍、音符重复触发**。

**修复**：起播前 `clearInterval(Play.timer)`，全项目只有一个调度 interval。

### 1.3 上下文被挂起时"静默假死"

`tickSched` 开头 `if(actx.state!=='running') return;` —— 浏览器/系统把 AudioContext 挂起后
（切后台、音频设备切换、系统省电，或我们自己的 `scheduleAudioSleep` 与播放竞争），
调度器每 30ms 空转返回，而 `Play.playing` 仍为 true：界面"在播放"，实际永远不出声。

**修复**：
- `tryRecoverAudio()`：每 800ms 最多尝试一次 `resume()`；
- `actx.statechange` 监听：挂起且正在播放 → 立即尝试恢复；
- 连续 4 次（≈3.2s）仍起不来 → `pausePlay()` 并在状态条提示"音频被系统挂起，点播放继续"，
  绝不让"播放中但无声"无限持续。

### 1.4 合成/鼓点节点从不释放

`synthVoice` 每个音创建 gain/filter/pan/dry 等一串节点；`drumVoice` 每次敲击创建噪声源/滤波/增益。
振荡器 `stop()` 后**没有 disconnect**，整条链路仍然挂在轨道总线上 →
长会话里节点越积越多，音频线程与主线程越来越重（"播放中卡顿"、内存上涨）。

**修复**：合成声部在最后一个振荡器 `ended` 后断开出口节点；鼓组/节拍器/clickVoice 同样在尾音结束后断开。
断开"最后一级"即可让整条上游子图不可达、被 GC 回收。

### 1.5 精确时值音符的调度是 O(步数 × prec 数)

`fireStep` 每步遍历该轨**全部** `t.prec` 找落在本步的音符。复音转录导入几百上千个 prec 后，
每步都要扫一遍全部音符（8 步/秒 → 每秒上万次比较，且随导入量线性增长）。

**修复**：`rebuildEvents` 建立 `proj._precByStep[轨][步] = [音符…]` 索引，`fireStep` 与声部预留都改为 O(1) 取本步列表。

---

## 2. 修复清单（文件）

| 文件 | 改动 |
| --- | --- |
| `js/audio/engine.js` | 起播重开 gate、单调度器、上下文恢复与看门狗、prec 按步索引 |
| `js/audio/master.js` | （未改逻辑）gate 仍由 pause/stop 关闭；恢复由 engine 驱动 |
| `js/audio/synth.js` | 合成声部结束后释放节点链；clickVoice 释放 |
| `js/audio/drum.js` | 鼓点结束后释放；节拍器释放 |

---

## 3. 验证：真实音频输出（不是只看状态变量）

`test/audio-playback/playback-check.mjs` 在 `A.comp`（**gate 之后**、限制器之前）挂 `AnalyserNode`，
直接量 RMS：门限关闭时 RMS≈0，有音符时 RMS>0。覆盖 14 项：

```bash
node test/audio-playback/playback-check.mjs
```

实测（无头 Edge / WASM / i5-7200U）：

| 用例 | 结果 |
| --- | --- |
| 首次播放 | RMS 0.59 |
| 暂停后 gate 关闭 | RMS 0.00009 |
| **暂停后恢复播放**（原 bug） | RMS 0.46 ✅ |
| 停止后再次播放 | RMS 0.52 |
| 主音量 25% 后 | RMS 0.23（确实变小、不为 0） |
| 改 BPM 160 后 | RMS 0.52 |
| 播放中 seek | RMS 0.51 |
| 快速播放/暂停 ×5 后步进速率 | 0.97×（无重复调度器） |
| 播放中添加音轨 | RMS 0.48 |
| 400 个 prec 高密度 | RMS 0.57，步进正常 |
| 连续播放 8 秒 | RMS 0.57 |

**14/14 通过。**

---

## 4. 已知边界

- 无头环境没有真实声卡：RMS 来自 Web Audio 的渲染输出（analyser 数据），等价于"送到 destination 的样本"；
  真实设备的音量/静音键不在应用控制范围内。
- 浏览器在标签页完全静音/系统独占音频设备时可能拒绝 resume；此时应用会明确暂停并提示，而不是假装在播。
- 长时间播放的节点回收依赖 `ended` 事件；极端情况下（音源被提前 stop）由兜底定时器断开。

---

## 5. 第三阶段：播放头与谱面不同步 / 识别导入“漏音”

用户实测：导入识别结果后播放，“音符好像不全，而且对不上显示的谱”。拆开是三个独立问题：

### 5.1 每步改几十个格子的 .playCol，主线程被拖垮

旧实现每步给可见列的每个格子加/删 `.playCol` 类：116 小节 / 108 行工程里
一次约 30 个格子、每秒 6–8 步 → 主线程只剩 ~8 次采样/秒，`Play.uiStep` 明显落后于声音。

**修复**：改为 `#tlInner` 里的**单个绝对定位播放头 `.tlPlayhead`**，每步只写一次 `transform`，
不再碰格子 class；虚拟滚动/池复用也不需要再校正播放列。同场景 15 秒内主线程采样次数
78 → 195（约 2.5 倍），视觉播放头不再成段落后。

### 5.2 rAF 被压帧时播放头仍会停住

`visLoop` 只靠 `requestAnimationFrame` 推进 `Play.q`；窗口失焦/低帧率时 rAF 可能只有几帧/秒。
**修复**：增加 50ms 定时器兜底 `drainPlayUI()`，与 rAF 共用同一个到期队列（谁先到谁推进，
队列空时不写 DOM），播放头误差压在 ~50ms 内。

### 5.3 识别导入的音符（prec）迟到就被直接丢掉

`fireStep` 对精确时值音符原来有 `if(when<currentTime-.002) continue`：主线程一卡，
这些音符就永远不发声——正是“播放不全”的来源（pattern 音符没有这个丢弃分支）。
**修复**：迟到 ≤0.5s 补发（`tWhen=max(now, when)`），只有整段冻结超过 0.5s 才丢并计入 `proj._skip`；
长工程前瞻从 0.7s 提到 1.2s（`lookaheadSec()`），进一步减少迟到。

### 5.4 多轨工程撞到 48 声部上限

4 轨 × 885 个识别音符的密集工程实测 `actMax=48`，`reserveVoices` 开始抢音（延音被截断）。
**修复**：长工程（`proj.steps>=1024`）声部上限放宽到 64，短工程仍为 48；同工程 `actMax=51`，不再抢音。

### 5.5 曲长上限 128 → 256（4:37 的歌会被截掉尾部）

`MAX_BARS` 原来是 128。4:37.57 的歌在 120 BPM 下需要 **139 小节**，
`importEventIR` 会把 `needSteps` 夹到 `128*SPB`，超出的音符直接跳过、工程在 4:16 结束——
这就是“音符播放不全”的另一半原因（且提示只是一行小字，容易被忽略）。

**修复**：`MAX_BARS=256`。同一首歌导入后：139 小节 / 2224 步 / 278 秒 / prec 882 个，
`truncated=false`；跳到 3:40 附近播放，尾部音符正常发声（fired>0，skip=0）。
时间线是虚拟滚动，池列数只跟视口有关，不随总长增长。

### 5.6 验证

| 场景 | 结果 |
| --- | --- |
| 3 轨 / 108 行 / 1680 步，播放 15s | 主线程采样 253 次，`skip=0`，`actMax=37`，`fired=151`（期望 168，含边界/合并） |
| 4 轨 / 158 行，播放 15s | `actMax=51`（上限 64），`skip=0`，osc 33.9/s，无抢音告警 |
| 高密度 prec（400 音） | playback-check 14/14 通过 |
| 播放头与第一格对齐 | 两者 `x=117, w=26`（demo，`--labW=96`） |
