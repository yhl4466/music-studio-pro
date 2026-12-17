# 本地 AI 推理服务（规划与协议）

这里规划可选的本地 AI 服务，用于把 **YourMT3+（识别）** 和 **Text2midi（生成）** 的 Python 推理环境与浏览器 DAW 隔离。
**当前仓库没有绑定真实权重运行这两个模型**；本文档描述服务契约与部署边界，客户端适配器已经按该协议实现并通过模拟服务测试。

## 为什么独立

- MT3 依赖 PyTorch/Lightning/transformers/ttw 等，Text2midi 依赖另一套 PyTorch/transformers（FLAN-T5）环境；两者可分别建 venv，不强迫共享依赖。
- Demucs 音源分离服务（`server/separate`，默认 8787）继续保持独立；AI 服务默认 `http://127.0.0.1:8792`，可分别启停。
- 浏览器端不加载大权重、不执行任意 Python；DAW 在没有服务/模型时完全正常。

## 服务契约（客户端 `js/ai/adapters/local-service.js` 使用）

`GET /health` → `{ok:true, engine, version, models:[{id, loaded, device, ...}]}`

`POST /v1/models/{modelId}/load` → `{ok:true, modelVersion, bytes, device}`
`POST /v1/models/{modelId}/unload` → `{ok:true}`

`POST /v1/tasks`
- 识别（`type=transcribe`，`multipart/form-data`）：`audio` = WAV 文件（建议单声道；服务按模型要求重采样），`model` = `yourmt3plus`，`options` = JSON 字符串。
- 生成（`type=generate`，`application/json`）：`{type:'generate', model:'text2midi', prompt, controls, constraints, options}`；`controls/constraints` 定义见 `docs/ai/01-music-representation.md` 与 `js/ai/generation-request.js`。
- 返回 `{taskId}`；也可以同步返回 `{state:'done', result}`。

`GET /v1/tasks/{taskId}` → `{state:'queued'|'running'|'done'|'error'|'cancelled', progress:0..1, label?, result?, error?}`
`POST /v1/tasks/{taskId}/cancel` → `{ok:true}`

`result` 必须是 Event IR v2 JSON（或 `{ir: EventIR}`），并且通过 `validateIR` 校验；模型内部 token（MT3/REMI）只能留在服务内部，由服务解码成 Event IR 后再返回。

## MT3 / YourMT3+ 集成要点（研究结论）

- 官方权重托管：`mimbres/YourMT3` @ `e45ebd70...`；默认 YMT3+ checkpoint 约 0.54GB，另有多组 YPTF 变体（0.36–0.76GB）。权重清单/SHA256 见 `config/models.json`。
- 音频预处理以官方 `amt/src/config/config.py` 为准：`sample_rate=16000`、`hop_length=128`、`input_frames=32767`（约 2.048 秒）；服务端负责分块/重采样/多段解码成 MIDI，再转 Event IR。
- 官方代码仓库（`mimbres/YourMT3`）LICENSE 为 **GPL-3.0**，而权重模型卡为 **Apache-2.0**。为避免与本项目 MIT 许可冲突，不要把 GPL 源码复制进主仓库；在独立目录/独立环境通过进程边界调用，并遵守 GPL 条款。
- 官方 Space（CUDA 版）默认把模型加载到 CUDA；代码有 CPU 路径。**CPU 能否在普通 Windows 上可接受地推理未在本仓库实测**，不要承诺实时；建议至少 16GB 内存、NVIDIA GPU（显存需求待实测）。
- 需要处理长音频分块（依据官方 `input_frames` 和模型滑窗）、跨块音符拼接/边界去重、任务进度/取消/错误恢复；具体服务实现待下一阶段验证。

## Text2midi 集成要点（研究结论）

- 官方权重托管：`amaai-lab/text2midi` @ `9bc91479...`；`pytorch_model.bin` 约 902MB、`vocab_remi.pkl` 27KB；实现还会从 `google/flan-t5-base` @ `7bcac572...` 加载冻结编码器（约 990MB safetensors）。合计约 1.9GB fp32。
- 官方论文：decoder 272M 参数（159M 可训练）+ 冻结 FLAN-T5-base 编码器；总参数约 470–520M，**接近 500M 约束**，接入前必须实测参数与内存；CPU 推理代码存在，但速度与可用性未在本仓库实测。
- 输出是 REMI token 序列，需要服务端调用官方 tokenizer/解码器得到 MIDI，再转换为 Event IR v2；建议同时校验多轨、音符结构、时长、密度等（见 `js/ai/evaluate.js`）。
- 生成质量与自然语言指令遵循不能只看“能生成 MIDI”；需做人工听感与语义评测，见 `docs/ai/06-evaluation-and-roadmap.md`。

## 部署边界

- 模型目录：`models/`（独立、gitignore）；`node scripts/model-manager.mjs verify ...` 校验。
- 依赖环境建议：`server/ai/mt3/.venv` 与 `server/ai/text2midi/.venv` 分开；第三方上游代码放 `server/ai/third_party/`（gitignore），不要提交进主仓库。
- 真实服务进程尚未包含在本仓库；后续实现时遵循上面的 `/v1` 协议即可让前端适配器无改动接入。
