# 阶段二 · 第 0 阶段：Windows 本地环境审计与 YourMT3+ 部署预检

> 审计日期：2026-12-17（America/Los_Angeles，现场检测时间约 06:18–06:25）
> 仓库：C:\lzj\DSwork\music-studio-pro，审计时 git HEAD = c902756be6c60112efc82ab704ef3f180863c4be，与 origin/main 一致、工作区干净。
> **执行边界**：只做了只读系统检查、官方源码阅读、Python 依赖兼容分析和现有 CPU 环境的 torchaudio WAV 小测试。
> **没有**安装/升级/卸载任何软件，**没有**下载模型权重，**没有**创建新虚拟环境，**没有**训练/微调，**没有**启动远程服务或云端 GPU，**没有**修改 DAW/Adapter/配置代码。
> 仅下载了官方源码与文档到 C:\Users\xuyang\AppData\Local\Temp\msp_phase2（约 4.1MB 源码 + 文档；不含模型权重）。
> 本报告是审计/预检；需要用户确认的方案列在 F 节，当前不执行。

---

## A. 本机硬件报告（实测）

| 项目 | 实测结果 |
| --- | --- |
| Windows | Microsoft Windows 10 家庭中文版，10.0.19045（Build 19045），64 位 |
| CPU | Intel(R) Core(TM) i5-7200U CPU @ 2.50GHz，**2 核 / 4 逻辑处理器**，标称最大 2712 MHz |
| 物理内存 | **7.88 GB** 总计；采样时可用约 **0.71–1.56 GB**（FreePhysicalMemory 711476 KB；不同时刻波动） |
| 虚拟内存/分页 | C:\pagefile.sys：分配 8438 MB，当前约 2072 MB，峰值 2330 MB；总虚拟内存约 16.9GB，空闲约 6.5GB |
| GPU | **NVIDIA GeForce 940MX**，2048 MiB 显存（nvidia-smi 采样：总计 2048 MiB，空闲 2002 MiB），Compute Capability **5.0**（Maxwell）；另有 Intel HD Graphics 620、GameViewer Virtual Display Adapter |
| NVIDIA 驱动 | **Driver Version 582.28**；nvidia-smi 报告 **CUDA Version: 13.0**（驱动支持的最高 CUDA 版本） |
| CUDA Toolkit | **未安装**：nvcc 不在 PATH，CUDA_PATH 为空，C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA 不存在 |
| PyTorch CUDA Runtime | **当前没有 CUDA 版 PyTorch**；唯一现有项目 venv（server/separate/.venv）是 torch 2.5.1+cpu / torchaudio 2.5.1+cpu，torch.version.cuda=None、torch.cuda.is_available()=False |
| 系统 Python | C:\Users\xuyang\miniconda3\python.exe = **Python 3.14.8**；py launcher 不在 PATH；pip 26.2.1（miniconda base） |
| 其它 Python | C:\Users\xuyang\AppData\Local\Programs\Python\Python313\python.exe = **Python 3.13.2**；DSH 运行时 C:\Users\xuyang\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe = **Python 3.12.14**；C:\Python36 目录存在但无 python.exe |
| Conda | conda 26.9.3；只有 base 环境（miniconda3），没有其它 env |
| 已有虚拟环境 | C:\lzj\DSwork\music-studio-pro\server\separate\.venv：Python 3.12.14，pip 25.0.1；**torch 2.5.1+cpu、torchaudio 2.5.1+cpu、numpy 2.5.5、demucs 4.0.1、fastapi 0.168.0、uvicorn 0.56.0、soundfile 0.14.0**；大小约 1.4GB；server/separate/.torch 约 81MB。**不可破坏，不用于 YourMT3。** |
| 磁盘 | C: 总计 237.63GB，**可用 23.72GB**；无其它本地盘检测结果 |
| FFmpeg | 可用：C:\Users\xuyang\AppData\Local\Microsoft\WinGet\Links\ffmpeg.exe，**ffmpeg 9.0.1-essentials_build**（gcc 16.1.0） |
| sox | **不在 PATH** |
| WSL | C:\Windows\system32\wsl.exe v10.0.19041.5794；wsl -l -q 退出码 1（输出帮助），无已安装发行版；Windows 可选功能 Microsoft-Windows-Subsystem-Linux 和 VirtualMachinePlatform 的 InstallState 均为 **2（Disabled）**；CPU 虚拟化固件与 SLAT 硬件支持为 True。**WSL2 当前不可用，需启用系统功能并重启/安装发行版。** |
| Git 状态 | 工作区干净；HEAD = origin/main = c902756（阶段二审计前的最新提交） |

### GPU 三个 CUDA 概念的口径（本机实测）

1. **驱动支持的 CUDA 版本**：nvidia-smi 顶部 CUDA Version: 13.0 → 驱动 582.28 的 API 能力上限，不代表 Toolkit/Runtime 已装。
2. **CUDA Toolkit 版本**：本机未安装（nvcc/CUDA_PATH/Toolkit 目录均无）。
3. **PyTorch CUDA Runtime 版本**：现有 venv 的 torch 2.5.1+cpu 没有 CUDA Runtime（torch.version.cuda=None）；未来安装 CUDA 版 PyTorch wheel 时，wheel 自带对应 CUDA Runtime，不必然需要安装完整 Toolkit。
   - 驱动版本足够新并不等于 940MX（sm_50、2GB VRAM）一定能运行所选 PyTorch CUDA wheel；必须安装后做 torch.cuda.is_available() + 小张量 kernel 测试，不能现在假设。

### 现有 CPU Python 环境的只读小测试（真实执行）

使用 server/separate/.venv/Scripts/python.exe（Python 3.12.14 / torch 2.5.1+cpu / torchaudio 2.5.1+cpu）读取现有测试 WAV：

~~~
torchaudio.load(uri='test/audio-transcribe/assets/vocadito_10.wav') -> (1, 401214), 44100
torchaudio.info('test/audio-transcribe/assets/vocadito_10.wav') -> sample_rate=44100, num_channels=1, num_frames=401214
~~~

说明：**Windows 上 torchaudio 2.5.1+cpu 的音频加载/探测 API 在该 Python 3.12 环境里能正常工作**；这只验证音频 I/O 兼容性，**不是** YourMT3 模型推理测试。另一次临时 WAV 写入测试因 %TEMP% 写权限失败（OS 层面），未用于判断 torchaudio 功能。

---

## B. YourMT3+ 兼容性报告

### B.1 官方源码获取：发现重要差异（先报告，不改配置）

config/models.json 中 yourmt3plus.upstream.codeRepo 指向 GitHub https://github.com/mimbres/YourMT3，codeRevision 固定为 8a4fbcabdf660f9f06bcb6f12bbf00d9b3139b98。

**实际检查结果**：

- 该 GitHub 仓库 main（8a4fbc...）的源码归档只有 **README.md、LICENSE** 两个文件（git ls-remote 显示分支 main、home；home 为 0af7e5...，仅站点页）；**没有可运行推理源码**。
- README 的 YourMT3+ 部分指向 issue #2 的 pre-release；issue #2 中维护者回复明确说明可克隆 **Hugging Face Space**：https://huggingface.co/spaces/mimbres/YourMT3，条件 **Python >= 3.9、PyTorch >= 2.2**，并提示 apt-get install sox（仅 GuitarSet 预处理需要）。
- 实际从该 HF Space 克隆源码（GIT_LFS_SKIP_SMUDGE=1，不下载权重），**HF Space HEAD = 5e66c1ea173a8186e0d20432b841d3180cc015b5**（2025-01-31 14:38 UTC，Update app.py），约 4.1MB 源码；包含 app.py、model_helper.py、amt/src/{model,utils,config,...}、以及 amt/logs/... 中的权重 LFS 指针。
- Space 的 amt/logs/2024/.../checkpoints/*.ckpt 在当前克隆里是 **134 字节 LFS 指针**；其 oid sha256 与 config/models.json 的权重 SHA256 对默认 checkpoint 及 4 个变体一致（默认 YMT3+ 等 MATCH）；**没有下载真实权重**。
- **结论**：manifest 的权重 revision/文件/SHA256 是有效的（与 HF 模型及 Space LFS 指针一致）；但 **manifest 里 GitHub codeRevision 不是实际推理源码**。本阶段按要求**只报告、不替换**。部署前需用户确认新的源码来源/锁定 revision（建议记录 HF Space commit 5e66c1...，并说明是 pre-release Space 源码），以及后续是否把上游源码作为独立、gitignore 的第三方目录而不是复制进 MIT 主仓库。

### B.2 许可差异（需要确认）

- GitHub mimbres/YourMT3 仓库根目录 LICENSE 原文是 **GNU GPL-3.0**（已下载并查看）。
- HF Space mimbres/YourMT3 的元数据 license: apache-2.0；源码文件头（例如 amt/src/test.py、utils/note2event.py）写 **Apache License 2.0**；Space 根目录未看到独立 LICENSE 文件。
- 这是**上游自身代码来源间的许可不一致**，需向上游/法务确认；本项目当前保持“不复制上游源码进 MIT 主仓库，只通过独立进程边界”的保守策略；如果后续重新分发第三方源码，请先解决此不一致。

### B.3 官方依赖与版本要求

| 来源 | 依赖/要求（源码实读） |
| --- | --- |
| 官方 issue #2 回复（pre-release 说明） | **Python >= 3.9**，**PyTorch >= 2.2**；pip install -r requirements.txt；apt-get install sox 仅 GuitarSet 预处理 |
| HF Space 根 requirements.txt | python-dotenv；--extra-index-url https://download.pytorch.org/whl/cu113；**torch（未固定）**；**torchaudio（未固定）**；yt-dlp；yt-dlp-youtube-oauth2（GitHub master zip）；mido；mir_eval（GitHub）；**lightning>=2.2.1**；deprecated；librosa；einops；**transformers==4.45.1**；**numpy==1.26.4**；wandb；gradio_log |
| amt/src/requirements.txt | mirdata、mido、mir_eval（Git）、pytorch-cosine-annealing-with-warmup（Git）、matplotlib、lightning>=2.2.1、pytest-timeout、pytest、deprecated、librosa、einops、transformers（未固定）、wandb、smart-open |
| 本地 PyPI 元数据核对 | numpy==1.26.4 的 wheel 只有 **cp39–cp312**；torchaudio==2.5.1 wheel 只有 **cp39–cp312**；torch==2.5.1 wheel 有 cp39–cp313（但 torchaudio 无 cp313）。因此本机 Python **3.13.2 / 3.14.8 不能直接安装官方固定组合**，需 Python 3.12（或 3.11/3.10）。本机已有 Python 3.12.14（DSH 运行时）；现有 separate venv 证明 cp312 可运行 torch/torchaudio 2.5.1+cpu。 |
| PyTorch 下载索引导向 | 官方 Space 的 cu113 索引没有找到 torch 2.5.1 cp312 wheel；PyTorch 官方 cu124 索引有 torch-2.5.1+cu124-cp312-cp312-win_amd64.whl（约 **2,510,680,879 bytes**）和对应 torchaudio（约 4.1MB）；CPU 索引有 torch-2.5.1+cpu-cp312-cp312-win_amd64.whl（约 **205MB**）和 CPU torchaudio（约 2.4MB）。**这不是安装/推荐最新版**；仅证明可用的固定候选存在。 |

> 依赖结论：**不要原样 pip install -r requirements.txt**。官方 requirements 未固定 torch/torchaudio/Lightning/transformers 版本、含旧 cu113 索引和 Git URL 依赖，且包含只用于 Space 演示/YouTube/Gradio 的包；必须先建立独立锁定清单并验证。当前不得执行安装。

### B.4 Windows 兼容性证据

- 推理路径源码中未发现 fcntl / os.fork / pwd / POSIX 专用调用；模型推理、音频加载、事件/MIDI 工具主要为 Python/PyTorch/torchaudio/mido。
- **Linux/HF Space 专用部分**：
  - app.py 使用 import spaces、Gradio、gradio_log、@spaces.GPU；**不适合直接作为 Windows 本地服务**；其中 YouTube 流程硬编码 /download/yt_audio.mp3、调用 yt-dlp（本地文件输入不需要该流程）。
  - amt/src/utils/audio.py 的 pitch_shift_audio 调用 sox，但该函数用于离线增强/数据预处理，不是标准推理路径；issue #2 说明 sox 仅 GuitarSet 预处理需要（本机 sox 不存在，FFmpeg 存在）。
  - app.py 在加载模型后**无条件 model.to("cuda")**；GPU 不可用或 CPU 路线时不能直接使用该脚本。
- **模型加载/路径**：initialize_trainer() 从 shared_cfg["WANDB"]["save_dir"]（Space 中为 "amt/logs"）+ project + exp_id + /checkpoints/<name> 解析 checkpoint；Space 的 YMT3+ 分支（app.py 第 30–32 行）传 args=[checkpoint, '-p', '2024', '-pr', precision]，checkpoint="notask_all_cross_v6_xk2_amp0811_gm_ext_plus_nops_b72@model.ckpt"，与 manifest 默认路径命名一致；但 manifest 的本地布局 models/yourmt3plus/checkpoint/model.ckpt 需要服务包装器做路径映射/cwd 配置（不能直接让上游函数读取该路径）。
- **Win 音频 I/O**：现有 Windows Python 3.12 + torchaudio 2.5.1+cpu 已实测能 load/info WAV；完整模型推理未测试。

### B.5 模型加载、输入、分块、精度、输出（源码结论）

| 项 | 源码事实 |
| --- | --- |
| 默认模型 | HF Space 的 model_name 默认是 'YPTF.MoE+Multi (noPS)'；它同时支持 YMT3+，对应 checkpoint 为 notask_all...@model.ckpt（即 manifest 默认 yourmt3plus）。不要混淆“Space 默认”与“本项目优先 YMT3+”。 |
| 初始化/推理入口 | model_helper.py：load_model_checkpoint(args, device='cpu') 调 initialize_trainer / update_config，构建 YourMT3，torch.load(..., map_location=device, weights_only=False) 加载 state_dict（过滤 pitchshift 键）并 model.eval()。transcribe(model, audio_info) 是单文件音频→MIDI 的 Space 辅助入口；amt/src/test.py 是基于 Lightning Trainer + 数据集预设的评测 CLI（需要 AMTDataModule/数据集，不适合作为简单本地单文件服务入口）。没有现成的 HTTP 服务。 |
| 音频输入 | transcribe：torchaudio.load(uri=filepath)；多声道取均值→单声道；torchaudio.functional.resample(audio, sr, model.audio_cfg['sample_rate'])；默认 sample_rate=16000、codec='melspec'、hop_length=128、input_frames=32767（约 2.048s）、n_fft=2048、n_mels=512、f_min=50、f_max=8000、audio_backend='torchaudio'。 |
| 长音频分块 | slice_padded_array(audio, input_frames, input_frames)：按 **32767 样本非重叠**切块，最后一块不足时零填充；start_secs_file = 32767*i/16000；inference_file(bsz=8, ...) 每批 8 段；**没有重叠上下文**（与之前阶段的部分假设不同；这是实际源码行为）。输出在每段上做 token detokenize/合并。 |
| 精度 | 源码把 -pr/--precision 传给 Lightning Trainer（默认参数 bf16-mixed，Space 传 '16'）；但 Space 的自定义 load_model_checkpoint + transcribe 路径**没有 trainer.test/predict，也没有 autocast/half() 调用**，只是 model.to(device) 后直接 model.inference_file(...)；因此 **Space 自定义路径的实际推理精度不能仅凭 -pr 16 断言为 FP16，可能仍按 checkpoint/module dtype（通常 FP32）运行**。test.py 走 Lightning Trainer 时才受 precision 参数控制。BF16 在 Maxwell（sm_50）上不具备原生 Tensor Core 优势；FP16 在该代 GPU 上的算子支持与性能也需实测；**首轮建议 FP32 CPU 基线**。 |
| CUDA ↔ CPU | load_model_checkpoint(args, device='cpu') 支持传入 device；transcribe 内根据 torch.cuda.is_available() 自动选 device 并把音频段搬到该 device，**但 app.py 加载后无条件 .to('cuda')**。自定义本地服务必须让 model 与其推理代码 device 一致；只想跑 CPU 时不应直接复用 app.py 的加载段（否则 CUDA 可用时 transcribe 会把输入搬到 cuda 而 model 在 cpu）。 |
| 输出 MIDI/多轨 | transcribe 逐解码通道 detokenize 成 notes，mix_notes 合并并保留每音符 program/is_drum；write_model_output_as_midi(pred_notes, './', track_name, model.midi_output_inverse_vocab) 写到 ./model_output/<track_name>.mid。utils/midi.py:note_event2midi 生成 **SMF type=1**，**每个 program 一条 MIDI 轨道**，鼓为 channel 9，其他 program 分配 MIDI channel（0–8,10–15），ticks_per_beat=480、tempo=500000（120 BPM，作为时间换算基准）。解码通道数由任务决定：默认 YMT3+ 分支未传 -tk，使用 mt3_full_plus（num_decoding_channels 默认 1；多声道模型/checkpoint 使用 mc13_full_plus_256 时 13 通道）。因此输出的是**按乐器 program 分轨的 MIDI**，不是 Demucs 的 vocals/drums/bass/other 四 stem 原始轨道；转 Event IR 时应把 program/鼓通道映射成 instrument/role/kind。 |
| 其他源码风险 | write_model_output_as_midi 在 output_inverse_vocab=None 时局部变量 new_notes 未赋值（会 UnboundLocalError）；Space 传入了 model 的 inverse vocab。自定义包装器要避免传 None 或自行写 MIDI。Space 的 YPTF+Multi (PS) app 字符串与 Space 目录名（ptf_mc13_256...）观察到前缀不一致；不影响本项目默认 YMT3+，但不要盲用该变体。 |

---

## C. 项目架构审计（复用与缺失）

### C.1 已有且可复用

- js/ai/engine-manager.js：统一 Manager（注册、探测、按需加载、卸载、内存 LRU、FIFO 队列、取消、错误、事件、能力查询）；未发现需要重写的协议。
- js/ai/adapters/mt3.js / local-service.js / wav.js：MT3 采用 **multipart/form-data** 上传 WAV（type=transcribe, model=yourmt3plus, audio, options），通过 /health、/v1/models/{id}/load|unload、/v1/tasks、/v1/tasks/{id}、/v1/tasks/{id}/cancel 交互；结果 result 经 normalizeIR + validateIR 校验后返回 Event IR v2。**协议本身可复用，无需重新设计。**
- js/transcribe/eventir.js：Event IR v2（v1 自动兼容）；根必填 version/timeUnit(seconds)/duration/source/tracks；轨道必须有唯一 id、name、instrument、events；音符必须 type:'note'、onset、offset>onset、整数 pitch 0..127、整数 velocity 1..127、confidence 0..1；source 必须是对象；可选 timeMap/key/sections/chords/provenance。服务输出的 IR 必须满足这些校验；source 里记录 model/device 等信息。
- js/transcribe/musicir.js：工程 schema v2 ↔ Event IR 转换（服务不必直接依赖；DAW 导入仍走现有 io/eventimport.js）。
- config/models.json：HF 权重固定 revision、文件名、大小、SHA256、许可、本地目录、运行时采样率/帧长配置与官方源码一致（默认 checkpoint、采样率 16000、frames 32767、hop 128 已核对；SHA256 与 Space LFS 指针核对 MATCH）。
- scripts/model-manager.mjs：list / verify / download --yes；支持 MSP_MODEL_DIR / --models-dir 把模型放项目外；默认不自动下载；models/* 被 gitignore（当前 models/ 只有 README，2150 bytes，**无权重**）。
- server/ai/README.md：HTTP 协议/隔离边界文档；**没有 Python 实现**（见下）。

### C.2 真正缺失/需注意

1. **没有实际 Python AI 服务**：server/ai/ 仅有 README；仓库现有 Python 服务只有 server/separate/app.py（Demucs）和 server/static.py，**没有重复的 YourMT3 服务实现**。下一阶段需新写/封装。
2. **没有 YourMT3 真实环境/权重/推理**：没有 CUDA 版 PyTorch；现有 server/separate/.venv 是 CPU torch 且不应修改/复用；没有新建 MT3 venv；models/yourmt3plus 未下载（只 README）。
3. **模型路径映射**：manifest 的 models/yourmt3plus/checkpoint/model.ckpt 与上游 initialize_trainer 期望的 amt/logs/2024/.../checkpoints/model.ckpt 不同；服务包装器需支持路径配置/映射，不能直接靠上游默认路径读取。
4. **Adapter baseUrl 配置未接线**：js/ai/engine-manager.js:_getAdapter 调 spec.create(this)，而 MT3_ENGINE_SPEC.create(opts) 把 opts 当构造参数传给 Mt3Adapter；当前默认端口仍是 8792，config/ai-engines.json.services.localAi.baseUrl 尚未被 createDefaultAiEngineManager 读取。若本地服务就用 8792，**不阻塞**；若改端口或注入自定义 fetchImpl，需要小幅补齐配置传递（审计不改）。
5. **无真实服务/无真实推理测试**：现有 test/ai/engine-check.mjs 用模拟适配器/fake fetch；不能代表 YourMT3 质量；本阶段未新增/修改任何服务代码。
6. **进程/资源管理**：model_helper.transcribe 没有进度回调/取消点（整段推理内无法协作取消；最多在批量之间由包装器检查）；输出写相对 ./model_output，需隔离临时目录与并发任务；没有 GET /v1/tasks 等实现，要由新服务提供。
7. **模型/设备策略**：必须显式决定 CPU/CUDA；不能直接复用 app.py 的无条件 CUDA 加载或 transcribe 的设备自动选择造成的 model/device 不一致风险。
8. **许可**：如上 B.2 需澄清；不要把上游源码复制进主仓库或把权重提交 Git。

---

## D. 部署路线建议

| 路线 | 结论（基于本机实测） |
| --- | --- |
| **A. 原生 Windows + Python + PyTorch CUDA** | 技术上候选：驱动 582.28、CUDA 驱动能力 13.0、GPU 940MX Compute 5.0、2GB VRAM；官方代码有 CUDA 路径；PyTorch 2.5.1+cu124 cp312 Windows wheel 存在。**但 2GB VRAM 对 0.54GB 权重 + 运行时/激活/批处理非常紧张，可能 OOM 或 kernel 不支持 sm_50；当前没有安装任何 CUDA torch，无法确认可用。** 不作为首轮首选。 |
| **B. 原生 Windows + Python + PyTorch CPU（推荐首轮）** | 官方代码支持 CPU（transcribe 有 CPU 分支；只是 app.py 硬编码 CUDA，需自己的包装器）；本机有 Python 3.12.14（DSH runtime，已验证 torch/torchaudio 2.5.1+cpu 在 Windows 可加载 WAV）；CPU 版 wheel 只有约 205MB，新 venv 预计 2–3GB 级别（估算）。**缺点**：i5-7200U 2核/4线程、总内存仅 8GB（当前可用 0.7–1.6GB）意味着真实推理很可能很慢，长音频可能不实用；但这能在不冒 GPU OOM/系统风险的情况下先验证真实加载/推理/转换链路。 |
| **C. WSL2 + Linux Python + PyTorch CUDA** | WSL 可选功能均禁用、没有发行版、wsl -l -q 失败。启用需要管理员权限、启用 Windows 功能、重启、安装 WSL/发行版/PyTorch；且 WSL2 还会占用本就紧张的内存/磁盘（需另算虚拟磁盘）。**当前不可用且不推荐**；只有用户明确愿意改变 Windows 系统配置时才考虑。 |

**推荐**：**B（原生 Windows CPU）作为首轮真实验证路线**；A（原生 Windows CUDA）作为用户授权后的可选实验/后续路线（先单独建独立 CUDA venv + 小规模 smoke test，不安装完整 CUDA Toolkit，若 OOM/不支持则回退 B）；C 不采用。
这是对你给定优先级“CUDA > CPU > WSL2”的**基于硬件的调整说明**：不是官方源码完全不支持 A，而是本机 GPU 只有 2GB 显存/算力 5.0，无法在审计阶段证明 A 可用；在未验证前不应把 A 作为默认部署承诺。

### 磁盘/资源预估（估算，需安装时以实际为准）

- 现有 Demucs venv 1.4GB（不动）。
- 新 MT3 CPU 隔离 venv：PyTorch CPU wheel 约 205MB、torchaudio 约 2.4MB、numpy 及 librosa/lightning/transformers 等依赖 + 解压后文件，预计 **2–3GB**（估算）；MT3 默认权重 **542.7MB**；Space 源码约 **4.1MB**；librosa/numba 等缓存/临时文件另计。建议预留 **≥4GB** 可用空间。
- 若做 CUDA 实验：torch cu124 wheel 约 **2.51GB** + 依赖/解压，预计 **4–5GB+**（估算）；再加权重与缓存；当前 23.72GB 可用空间够一次安装但不算宽裕（不要同时保留多套环境/缓存）。
- 内存/显存：系统总内存 8GB、当前可用约 0.7–1.6GB；模型 0.54GB + PyTorch/transformers 运行时，CPU 路线也可能需要数 GB 可用 RAM；需要关闭其它程序/释放内存，并监控是否使用分页文件。GPU 2GB VRAM 无法承诺可用。
- 当前没有下载模型权重、没有创建新环境、没有改变现有 Python/驱动/Windows 功能。

### 可能遇到的问题（提前列出）

- Python 3.13.2/3.14.8 与官方 numpy==1.26.4、torchaudio 2.5.1 的 cp39–cp312 wheel 不兼容；必须用 Python 3.12/3.11/3.10（本机可复用 DSH 3.12.14，或经批准另装 Python 3.12）。DSH runtime 属于 DSH 管理资源，用它建独立 venv 可行但应在 3.12 runtime 更新前完成迁移/记录路径。
- 官方 requirements 不锁定 torch/torchaudio/Lightning，cu113 索引对 cp312 无 2.5.1 wheel；不可直接执行，需固定清单并验证。
- 直接使用 app.py 会失败于 import spaces/Gradio/无 CUDA/YouTube Linux 路径；应写最小本地服务包装器，复用上游模型/工具而不依赖 Gradio/YouTube。
- model_helper.transcribe 固定 bsz=8、2.048s 非重叠分块；CPU/2GB GPU 上需实际调整 batch 并评估边界音符；写 MIDI 的相对路径 ./model_output 不能直接用于并行任务。
- Long audio / 取消：上游推理没有内建逐段取消/进度回调；需要在包装层按 batch/segment 切分任务并实现取消/进度；无法在单个大 batch 中即时中断。
- 检查点路径与 cwd：Space 配置将 save_dir 改成 amt/logs；own wrapper 需显式传配置/映射路径，不要依赖相对 cwd 偶然性。
- 许可（GPL-3.0 vs Space Apache-2.0/文件头）需上游/法务确认；禁止把第三方源码/权重直接混入 MIT 主仓库或 Git。
- 模型权重下载/网络：需要访问 Hugging Face（代理/网络可用性待确认）；下载后必须按 manifest SHA256 校验；本机 23.72GB 磁盘可用但需监控。
- 未验证项：真实 GPU kernel/显存、真实 CPU 推理耗时、峰值内存、长时间稳定性、与 Demucs 同时运行；这些都必须进入下一阶段验收记录，不能从分析推断。

---

## E. 后续部署实施计划（待用户授权后执行）

> 下面是**计划**，本阶段未执行任何安装/下载/服务启动。每一步先记录版本/哈希/回滚方式。

1. **确认上游源码与许可**：以 HF Space mimbres/YourMT3 的固定 commit 5e66c1ea173a8186e0d20432b841d3180cc015b5（或用户确认的新 revision）作为临时第三方源码；放入 server/ai/third_party/YourMT3（已 gitignore），不复制进 tracked 路径；记录来源/许可不一致的结论。风险：许可争议；上游修改/删除 Space；依赖漂移。资源：约 4.1MB + git 元数据。
2. **创建独立 MT3 虚拟环境（不碰 server/separate/.venv，不改系统 Python）**：首选本机 Python 3.12.14 建立 server/ai/mt3/.venv（需用户确认使用 DSH 运行时，或经批准安装独立 Python 3.12）；Python 3.13/3.14 不兼容固定 numpy/torchaudio，暂不使用。固定清单候选（下一阶段在 venv 内实际解析并验证后才落盘）：torch==2.5.1+cpu、torchaudio==2.5.1+cpu（Windows cp312 wheel 存在；现有 separate venv 已证明该组合可导入/加载 WAV）、numpy==1.26.4、transformers==4.45.1、lightning（官方约束 >=2.2.1，需选定一个精确版本并测试）、mido、mir_eval、librosa、einops、deprecated 等；不安装 Gradio/spaces/yt-dlp/gradio_log（若不用 YouTube/Gradio）。**不执行 unpinned requirements。** 风险：PyTorch/Lightning/Python 组合需实测；下载量 CPU 约数百MB，venv 2–3GB（估算）；磁盘可用 23.72GB；网络/代理；不要再安装/升级其它全局包。
3. **下载并校验权重**：用户确认后执行 node scripts/model-manager.mjs download yourmt3plus --yes 或手动放入 models/yourmt3plus/checkpoint/model.ckpt；verify yourmt3plus；文件 542,707,465 bytes，SHA256 76673d...。可从项目外部目录（MSP_MODEL_DIR）验证。风险：542.7MB 网络下载；无需下载其它 variants；不要下载 Text2midi（本阶段只部署 YMT3+）。
4. **实现最小本地 AI 服务（新写 server/ai，按现有协议）**：进程模型 Python 3.12 独立 venv；GET /health 返回 ok/engine/version/models:[{id:'yourmt3plus',loaded,device,...}]；POST /v1/models/yourmt3plus/load|unload；POST /v1/tasks multipart WAV；GET /v1/tasks/{id}；POST /v1/tasks/{id}/cancel；结果 {state:'done',result:<Event IR v2>}。包装器基于上游 model_helper.py 的加载/推理逻辑（不要直接用 Gradio app.py）：显式 checkpoint 路径映射、显式 device、允许 batch/segment 配置、将 MIDI/notes 转成 Event IR v2（需对每个轨道给 id/name/instrument；鼓组用 channel 9/程序 128；事件给 onset/offset/pitch/velocity/confidence；source 记录 yourmt3plus/device；不要把 token 返回给浏览器）。进度/取消：按 segment/batch 包装任务队列；推理前检查取消；返回单调进度；无法中断单个 upstream 推理时如实说明取消延迟边界。风险：适配上游脚本的内部依赖/全局配置、Windows 路径、模型加载内存；将服务放本地 loopback（8792），不暴露公网。
5. **CPU 首次真实冒烟测试（最小音频）**：用 3–10 秒合成/现有 WAV，只加载模型、转录音频，保存 MIDI/IR；记录加载时间、峰值 RAM、推理时间、输出音符数；验证 /health、任务状态、错误 404/模型缺失、取消与卸载。不把冒烟结果当质量评测；先确认链路与资源。
6. **可选 CUDA 实验（仅在用户明确授权后）**：另建独立 CUDA venv，安装固定 torch==2.5.1+cu124 / torchaudio==2.5.1+cu124（约 2.5GB wheel）；无需盲目安装完整 CUDA Toolkit（预编译 wheel 自带 Runtime；仅当明确需要编译扩展才评估 Toolkit）；先测试 torch.cuda.is_available() 和小张量 matmul/线性层；再试 YourMT3 小音频并监控 nvidia-smi 显存。若 OOM/无 kernel，回退 CPU。风险：940MX 2GB VRAM 可能不足；Maxwell sm_50 支持需实测；不要并行运行 Demucs/其它模型；CUDA 版 venv 与 CPU 版隔离。
7. **接入/验收**：确认现有 js/ai/adapters/mt3.js 无需协议改动（可选小修：让 manager 传入 config/options，使 baseUrl 从 8792 可配置；不重设计）；浏览器/HTTP 端到端用真实本地服务验证；真实模型结果与 Basic Pitch 在相同音频/标注上对比；保留原始 MIDI/IR 与日志。
8. **清理/回滚**：失败时停服务、删除新建 venv/模型缓存与临时目录（需用户确认删除范围）；不动 existing separate venv/系统 Python/驱动/Windows 功能。保留审计报告和锁文件。

---

## F. 待用户确认事项（需授权后才能执行）

1. **是否使用本机 DSH 自带 Python 3.12.14 建新 venv**，还是先安装独立 Python 3.12/3.11？安装/改动系统 Python 需要你明确授权；任何情况下不触碰 miniconda base、Python313、separate venv。
2. **创建 server/ai/mt3/.venv 并在其中安装固定版本的 Python 包**（torch/torchaudio CPU 约 205MB+，或 CUDA 约 2.5GB；及其依赖、网络下载/磁盘 2–5GB 估算）。本阶段尚未执行。
3. **是否下载 YourMT3+ 默认权重 542.7MB** 到 models/yourmt3plus/（或项目外 MSP_MODEL_DIR）；需网络/代理，下载后按 SHA256 校验（76673d...）。不下载其它 variants、不下载 Text2midi。
4. **克隆 HF Space 上游源码到 server/ai/third_party/YourMT3**（gitignored）并接受/确认其许可状态；是否接受 GitHub LICENSE GPL-3.0 与 Space 代码头 Apache-2.0/模型卡 Apache-2.0 的不一致。
5. **是否允许修改 config/models.json 的 codeRevision/来源记录**（当前审计按要求未修改；建议待用户确认后把实际源码 revision 记为 HF Space commit 5e66c1...，或采用其他确定来源）。
6. **是否执行可选 CUDA 实验**：在独立 venv 安装固定 torch==2.5.1+cu124（约 2.51GB wheel），并接受 940MX 2GB 显存可能 OOM/不支持的失败风险；不安装完整 CUDA Toolkit（除非后续证明需要并另行确认）。
7. **是否允许在 server/ai 新增 Python 服务代码/固定 requirements 锁文件**（本阶段只审计；下一阶段实现属于代码改动，需你确认开始部署）。
8. **WSL2 路线**：如需启用，需要管理员权限启用 WSL/VirtualMachinePlatform、重启、安装发行版/PyTorch；当前默认不采用，仅在用户明确选择后考虑。
9. **测试素材/日志保存位置**：下一阶段真实输出的音频/MIDI/IR 和评测日志是否可保存于仓库外临时目录/指定目录（避免提交大文件/受版权音频）。

---

## G. 本次执行记录（命令、真实输出摘要、未完成事项）

### 已执行（只读/小型无副作用）

| 检查 | 命令/方式 | 真实输出摘要 |
| --- | --- | --- |
| OS/CPU/RAM/GPU/磁盘 | PowerShell Get-CimInstance Win32_OperatingSystem / Win32_Processor / Win32_ComputerSystem / Win32_LogicalDisk、Win32_VideoController | Windows 10 家庭中文版 10.0.19045 x64；i5-7200U 2核/4线程；RAM 7.88GB（free 约 0.68–1.56GB）；C: 237.63GB / free 23.72GB；GPU NVIDIA 940MX + Intel HD 620 + GameViewer |
| NVIDIA 驱动/CUDA/GPU | nvidia-smi、nvidia-smi --query-gpu=name,memory.total,memory.free,driver_version,compute_cap --format=csv,noheader | NVIDIA GeForce 940MX, 2048 MiB, 2002 MiB, 582.28, 5.0；driver 582.28；nvidia-smi CUDA Version 13.0 |
| CUDA Toolkit | Get-Command nvcc、$env:CUDA_PATH、目录检查 | nvcc not found；CUDA_PATH 空；无 CUDA Toolkit 目录 |
| Python/conda/pip | python --version、py -0p、conda env list、现有 venv pip list | miniconda Python 3.14.8 / pip 26.2.1；Python313 3.13.2；DSH runtime 3.12.14；py launcher 不存在；conda 只有 base；separate venv Python 3.12.14 + torch/torchaudio 2.5.1+cpu + demucs 4.0.1 等 |
| 现有 venv/torch | server/separate/.venv/Scripts/python.exe 导入 torch/torchaudio；pip list | torch 2.5.1+cpu、torchaudio 2.5.1+cpu、cuda_available False、torch.version.cuda None；venv 1.4GB、.torch 81MB |
| Windows torchaudio WAV I/O 小测试 | 使用现有 CPU venv：torchaudio.load(uri='test/audio-transcribe/assets/vocadito_10.wav')、torchaudio.info(...) | loaded (1, 401214) 44100 torch.float32；info 44100 1 401214（通过；不是模型推理） |
| FFmpeg/sox | Get-Command ffmpeg/sox、ffmpeg -version | ffmpeg 9.0.1 可用；sox 不在 PATH |
| WSL | Get-Service LxssManager,WslService、Get-CimInstance Win32_OptionalFeature、wsl -l -q | LxssManager/WslService 未列；WSL/VirtualMachinePlatform InstallState=2（Disabled）；wsl -l -q exit=1/帮助；CPU 虚拟化固件与 SLAT True |
| Git | git status --short、git log -2、git rev-parse HEAD origin/main | 工作区干净；HEAD=origin/main=c902756 |
| 官方源码定位 | git ls-remote、GitHub codeload/API、issue #2 HTML、HF Space 克隆（GIT_LFS_SKIP_SMUDGE=1） | GitHub main 8a4fbc... 只有 README/LICENSE；home branch 只有站点；issue #2 指向 HF Space；Space commit 5e66c1ea173a8186e0d20432b841d3180cc015b5；Space 权重是 134 字节 LFS 指针；源码 4.1MB；未下载真实权重 |
| manifest 权重哈希核对 | Node 读取 config/models.json 与 Space LFS 指针 | 默认 YMT3+ 542,707,465 bytes / sha256 76673d... 等 5 个变体中的 4 个 MATCH；Space YPTF+Multi(PS) 目录名带 ptf_ 与 HF 权重路径/该 manifest 变体路径不同；默认 YMT3+ 无此问题 |
| 依赖版本元数据 | PyPI JSON / PyTorch wheel index HEAD | numpy 1.26.4 cp39–cp312；torchaudio 2.5.1 cp39–cp312；torch 2.5.1 cp313 但 torchaudio 无 cp313；cu113 索引未发现 torch 2.5.1 cp312；cu124/cpu 有 cp312 Windows wheels；wheel 大小约为 torch cu124 2.51GB、torch CPU 205MB、torchaudio 4.1MB/2.4MB |
| 项目 AI 接入审计 | 读取 config/adapters/eventir/server/ai；grep 服务文件 | server/ai 只有 README；无重复 YourMT3 Python 服务；Adapter 协议与 server/ai README 对应；config/ai-engines.json baseUrl 未被 manager/适配器工厂读取（当前默认端口 8792）；Event IR 校验字段见 C.1 |

### 未完成事项（本阶段不做）

- 没有创建 server/ai/mt3/.venv、没有安装任何 Python 包、没有改动 Python/PyTorch/CUDA/驱动/Windows 功能。
- 没有下载 YourMT3+ 权重（models/ 仅有 README）；没有运行模型加载/真实推理/性能/显存/内存测试。
- 没有验证 CUDA 版 PyTorch 在这块 940MX 2GB 上的 torch.cuda.is_available()/kernel 支持/VRAM；没有下载 CUDA wheel。
- 没有实现真实 server/ai Python 服务、进度/取消/错误恢复代码；没有修改 Adapter/配置/DAW 核心。
- 没有执行真实模型评测、Basic Pitch 与 YourMT3+ 的对照、人工听感或数据集下载。
- 没有启用 WSL2（需要系统级修改/重启，未授权）。
- 上游源码许可不一致、manifest 的 codeRevision 与真实源码来源不一致，仍待用户确认处理。

### 审计结论（停在等待确认）

按指定优先级与实测约束，建议下一阶段先以**原生 Windows + 独立 Python 3.12 CPU venv**跑通真实 YourMT3+ 小音频链路（先不加 CUDA）；CUDA 作为授权后的单独实验，WSL2 不采用。完成用户对 F 节事项的确认后，再开始安装依赖、下载 542.7MB 模型权重和实现本地服务；在此之前不执行任何安装/下载/服务启动。
