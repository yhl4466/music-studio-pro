# 阶段 2-8：分轨优先时非鼓组轨道被误判为鼓组的修复

> 用户反馈：分轨优先识别后有 4 轨，但导入只导出了鼓组，其他音轨勾选也没导出。
> 本阶段未训练/微调、未改模型权重、未提交。

## 1. 根因

真实 YourMT3+ 服务对四个 stem 的识别结果（30s 缓存 stem 实测）显示：

| stem | 服务返回 track name | 返回 instrument/kind/role |
|---|---|---|
| vocals | Singing Voice | drums / drum / drum |
| bass | Bass | drums / drum / drum |
| other | Acoustic Piano | drums / drum / drum |
| drums | Drums | drums / drum / drum |

根因链路：

1. MT3 模型在每个 stem 内偶尔会预测出少量 Drums 音符（bleed/误分），即使 stem 是 Bass、Vocals、Other。
2. 阶段 3.1 的 force_single_stem_track 把这些 Program 轨道合并成一条 stem 轨；非鼓 stem 的 host 轨道 isDrum 本来是 false，但合并进来的音符带有 isDrum/channel 9。
3. scripts/midi-to-ir.mjs 旧逻辑：
   isDrum = tr.isDrum || tr.channel === 9 || notes.some(n => n.isDrum || n.channel === 9)
   只要轨道中有一个鼓音符，就把整条 stem 轨道判为 Drums，所有旋律音符也被映射成鼓组音高（KIT）。
4. 服务强制单轨后 track name 仍是 Singing Voice/Bass/Acoustic Piano，但 instrument/kind/role 全变成 drums。
5. 前端 irIsDrumOnly：4 轨全部满足 drum 条件 → 整个结果是鼓组；导入预览显示“7896 个鼓点（鼓组轨）”，全局 role 又让所有轨都走鼓组路径，用户看到的是鼓组轨，其他轨丢失/被当鼓组处理。

另外发现并修复一个潜在导入 bug：importEventIR 把全局“音色角色”role 传给 buildTrackFromIR，当用户把导入角色设为“鼓组”时，多轨 IR 的所有轨都会被 isDrumIRTrack 判成鼓组。现在多轨时每条轨使用自己的 t.role，单轨才使用全局角色。

## 2. 修复

- server/ai/mt3/track_organizer.py：
  - 非 drums stem 的强制单轨优先选择旋律 host（非鼓、channel != 9）；other 不再选到 Drums host。
  - 强制后显式设置 host.isDrum：drums stem = true + channel 9；其他 stem = false，若 host channel 原为 9 则改 0。
  - 保留所有合并音符/来源；不会静默删除鼓/旋律音符。
- scripts/midi-to-ir.mjs：
  - isDrum 改为 track 级优先 + 只有所有音符都是鼓音符才推断为鼓组：
    tr.isDrum || tr.channel === 9 || (notes.length && notes.every(n => n.isDrum || n.channel === 9))
  - 混合轨（旋律 + 少量误分鼓音符）保持旋律 instrument/kind；事件 origin 不变。
- js/io/eventimport.js：
  - 多轨 IR 导入时每条轨使用自身 t.role，全局音色角色只作用于单轨结果；避免一个全局“鼓组”选择污染所有轨。
- 前端 irIsDrumOnly 逻辑保留，不再被上述条件误触发；stem 强制单轨结果每个 stem 独立 instrument/kind/role。

## 3. 验证

- 真实 30s 缓存 stems（Demucs）+ 真实 YourMT3+ 服务原始 MIDI 复测，修复后直接转换：
  - vocals：instrument vocals / kind mel / role lead（原本 drums）
  - bass：instrument bass / kind mel / role bass（原本 drums）
  - other：instrument piano / kind mel / role pad（原本 drums）
  - drums：instrument drums / kind drum / role drum（正确）
- 新增 Python 回归 test_track_organizer：
  - 强制 Bass stem 合并了 Drums Program 音符（鼓音符）后，输出仍为 Bass / kind mel / 非 drum，3 个音符全部保留。
- UI 分轨 stub 测试（4 stems）：4 个 stem 各一轨导入；正常。
- 说明：运行中的 8792 MT3 服务需要重启才能加载新的 track_organizer.py；Node 转换器修改会在下次使用（服务子进程每次读文件），但为了一致性建议重启服务并刷新页面。旧会话已错误导入的鼓组结果需要重新识别/重新导入。

## 4. 测试

- Python 全部：待最终运行（新增 1 个 organizer 回归测试）
- AI engine-check / UI regress / Basic Pitch e2e：最终运行
- 诊断命令：真实服务 30s stems 返回轨道字段见上

## 5. 修改文件

- server/ai/mt3/track_organizer.py
- scripts/midi-to-ir.mjs
- js/io/eventimport.js
- server/ai/mt3/tests/test_track_organizer.py
- docs/ai/phase2-8-drum-role-fix.md（本报告）
- README 追加说明（待更新）
