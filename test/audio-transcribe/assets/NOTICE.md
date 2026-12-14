# 测试素材来源与许可证

本目录的音频仅用于**识别质量评测**，不参与站点运行。

## vocadito_10.wav / vocadito_14.wav

- 来源：https://github.com/spotify/basic-pitch/tree/main/tests/resources （Apache-2.0 仓库的测试资源）
- 原始数据集：**Vocadito** — A Dataset for Note-Level Singing Transcription
  （Bittner, Pasalo, Bosch, Meseguer-Brocal, 2021）
  https://zenodo.org/record/5578806
- 许可：**Creative Commons Attribution 4.0 International (CC BY 4.0)**
  https://creativecommons.org/licenses/by/4.0/
- 本仓库用途：真实人声的识别评测（其中 vocadito_10 的参考音符来自同一仓库的
  @tests/resources/vocadito_10/note_events.npz@，即官方实现输出的音符，用于跨实现一致性验证）。

## vocadito_10.notes.json

由上述 @note_events.npz@ 导出（列：onset, offset, pitch, amplitude），仅保留前四列。

## 其余素材

@fixtures/@ 下的 wav/mp3/flac/m4a 全部由 @fixtures.mjs@ 用正弦/泛音合成，无第三方版权。
