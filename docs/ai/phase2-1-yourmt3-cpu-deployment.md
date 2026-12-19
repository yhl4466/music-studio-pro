# 阶段二第 1 阶段：YourMT3+ Windows 原生 CPU 部署与真实加载/推理验证

> 执行日期：2026-12-17（America/Los_Angeles）
> 任务边界：只做 CPU 环境；不安装 CUDA、不做 GPU 实验、不启用 WSL2、不训练/微调、不下载 Text2midi/其他模型、不改 DAW 核心、不修改 server/separate/.venv、不将权重提交 Git。
> **状态分层**：环境安装成功；模型加载成功；第一次/第二次推理因环境问题失败，第三次真实推理成功。详见第 4/5 节。

## 1. 独立 venv 路径与环境

| 项 | 实际值 |
| --- | --- |
| venv | C:\lzj\DSwork\music-studio-pro\server\ai\mt3\.venv |
| Python | 3.12.14（DSH runtime：C:\Users\xuyang\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe） |
| pip | 25.0.1（venv 内） |
| venv 大小 | 约 1.8GB |
| 现有 server/separate/.venv | 未修改（仍为 Python 3.12.14 + torch 2.5.1+cpu + demucs 4.0.1 等） |
| 安装后 pip check | No broken requirements found |

## 2. 精确依赖版本

直接固定文件：server/ai/mt3/requirements.txt
完整锁定（pip freeze，62 行）：server/ai/mt3/requirements.lock.txt
完整安装日志：server/ai/mt3/install.log

直接依赖（实际安装版本）：

| 包 | 版本 |
| --- | --- |
| torch | 2.5.1+cpu |
| torchaudio | 2.5.1+cpu |
| soundfile | 0.14.0（实测补充；torchaudio Windows 加载后端必需） |
| numpy | 1.26.4 |
| transformers | 4.45.1 |
| lightning | 2.4.0 |
| pytorch-lightning | 2.4.0 |
| torchmetrics | 1.4.3 |
| wandb | 0.18.7（上游 model/ymt3.py import wandb；无法省略） |
| scikit-learn | 1.5.2 |
| scipy | 1.14.1 |
| mir_eval | 0.8.2 |
| mido | 1.3.3 |
| einops | 0.8.0 |
| tqdm | 4.66.5 |
| requests | 2.31.0 |

- 未安装 Gradio、spaces、yt-dlp、YouTube OAuth、mirdata、matplotlib、pytest 等非推理必需包。
- 未安装 CUDA 版 torch/torchaudio，未安装 CUDA Toolkit；torch.cuda.is_available() = False，torch.version.cuda = None。
- 关键传递依赖（完整见 requirements.lock.txt）：huggingface-hub 0.36.2、tokenizers 0.20.3、safetensors 0.8.0、packaging 24.2、fsspec 2025.12.0、lightning-utilities 0.15.3、sympy 1.13.1、networkx 3.7、psutil 7.2.2、cffi 2.1.1、pycparser 3.12 等。
- 安装时未直接执行官方 requirements.txt；由于官方 requirements 未固定关键版本/使用旧 cu113 index，我使用固定的 requirements.txt，通过 PyPI 清华镜像 + PyTorch 南大 CPU wheel 镜像安装。

## 3. 模型权重校验结果

- 仓库：mimbres/YourMT3
- revision：e45ebd70398682d54b7bb1901a5216e18f3b1824
- 文件：logs/2024/notask_all_cross_v6_xk2_amp0811_gm_ext_plus_nops_b72/checkpoints/model.ckpt
- 期望/实际大小：542,707,465 bytes / 542,707,465 bytes
- 期望/实际 SHA256：76673d4289aae1a66984b3fee59157d484cda8fdf9b56279251b137321d448e6 / 相同
- 本地路径：models/yourmt3plus/checkpoint/model.ckpt
- 校验：node scripts/model-manager.mjs verify yourmt3plus → OK；加载脚本加载前再次计算 SHA256 → 通过后才继续。
- 只下载了默认 YMT3+ checkpoint；没有下载其他 variants 或 Text2midi。权重被 .gitignore 忽略，未提交 Git。
- 下载路径：Hugging Face 直连不可用/很慢，实际通过 hf-mirror.com 分段并行下载（65 段），最终完整 SHA256 校验通过；未修改模型内容。

## 4. 真实模型加载结果（CPU）

测试脚本：server/ai/mt3/load_model_test.py
上游源码：C:\Users\xuyang\AppData\Local\Temp\msp_phase2\yourmt3_space（HF Space commit 5e66c1ea173a8186e0d20432b841d3180cc015b5，外部目录，不复制进仓库）
上游入口：model_helper.load_model_checkpoint（不导入 app.py/Gradio/spaces/YouTube）
参数：device='cpu'，precision='32'，checkpoint 通过 Windows 硬链接映射到 runtime 的 amt/logs/2024/.../checkpoints/model.ckpt；无模拟模型/无模拟结果。

最终成功运行的实际结果（与 results/load_infer_result.json 一致）：

| 阶段 | 结果 |
| --- | --- |
| Python 导入/模块初始化 | 23,784.3 ms |
| 模型构建 + Trainer/配置初始化（由总时长减 torch.load 的近似拆解） | 约 5,007.6 ms |
| checkpoint 读取/加载（torch.load 计时包装） | 1,588.0 ms |
| load_model_checkpoint 总耗时 | 6,595.6 ms |
| 加载结果 | 成功；model class = YourMT3；eval = True；model_loaded = true |
| 进程内存（加载后 RSS / 峰值工作集） | 1,085.6 MB / 1,085.6 MB（加载阶段峰值） |
| 系统可用物理内存 | 加载前约 1,479.9 MB → 加载后 450.3 MB |
| 低内存 watchdog | 未触发（阈值 120MB，连续 8 次） |

说明：最终一次运行前系统可用物理内存约 1.48GB；加载后进程工作集约 1.09GB、系统可用降至约 450MB，未 OOM/未卡死。第一次运行的 load_model_checkpoint 为 12,110.1 ms（其中 torch.load 6,550.0 ms），说明首次加载含冷缓存；模型均成功加载。完整异常堆栈在前两次推理失败时已打印并保存在结果 JSON 中（见第 6 节）。

## 5. 真实短音频推理结果

输入：现有仓库测试音频截取 3.0 秒（runtime/short_test.wav，44.1kHz 单声道，132,300 frames）；不是模拟推理。

| 项 | 实际结果 |
| --- | --- |
| 音频输入 | 44,100 Hz、单声道、3.0s（132,300 frames） |
| 16kHz 重采样 | 捕获到 torchaudio.functional.resample 调用：orig_freq=44100 → new_freq=16000，input_shape=[1,132300] |
| 上游模型推理耗时 | model inference 约 3,916.61 ms（upstream Timer）；converting audio 159.55ms；post processing 3.00ms |
| 推理脚本总耗时 | 4,085.1 ms |
| 输出 MIDI | ./model_output/msp_short_test.mid（已复制到 server/ai/mt3/results/msp_short_test.mid） |
| MIDI 有效性 | mido 读取通过：type=1，2 tracks，track 1 (Singing Voice) 7 个 note_on，长度 3.01s，文件 122 bytes |
| 推理后进程 RSS / 峰值工作集 | 813.2 MB / 1,087.0 MB |
| 推理后系统可用内存 | 577.5 MB |
| 脚本总 wall time | 37,254.3 ms |
| 推理结果 | success = true；inference_success = true（只验证链路与 MIDI 有效性，**未做质量评测**） |

MIDI 是上游真实输出（上游 note_event2midi 按 program 分轨；本次 3 秒音频解码为 Singing Voice 轨道；轨道 0 为空轨、轨道 1 为 Singing Voice）。尚未做 Event IR 转换/HTTP 服务接入（下一阶段）。

## 6. 遇到的问题及解决方式

1. **pip 走系统代理导致停滞**：前两次 pip 命令看似无输出/超时；检查发现 pip 子进程连接 127.0.0.1:10901（Windows 系统代理），官方 PyPI/PyTorch 下载很慢。解决：设置 NO_PROXY=* 并清空 HTTP/HTTPS/ALL_PROXY 环境变量；依赖改用清华 PyPI 镜像、torch/torchaudio 改用南大 PyTorch CPU 镜像；成功安装。
2. **官方 requirements 不可直接使用**：根 requirements 未固定 torch/torchaudio/Lightning，使用旧 cu113 index，含 Gradio/YouTube/wandb 等；未直接执行。按实际 import 图整理最小固定集合（wandb/lightning/scikit-learn/mir_eval 等因源码 import 必需而保留）。
3. **Python 版本限制**：numpy 1.26.4 与 torchaudio 2.5.1 仅支持 cp39–cp312；本机 Python 3.13.2/3.14.8 不可用；按要求使用 Python 3.12.14 建 venv。
4. **第一次推理失败：torchaudio 无 audio backend**：加载成功后 transcribe 在 torchaudio.load(uri=...) 报 “Couldn't find appropriate backend...”。解决：安装 soundfile==0.14.0（Windows 上已验证 torchaudio.load/info 成功）；这是推理必需依赖，已加入 requirements。
5. **第二次推理失败：GBK UnicodeEncodeError**：上游 utils.utils.Timer 打印 emoji “⏰”；Windows 默认 GBK 控制台无法编码。解决：脚本将 stdout/stderr 重新配置为 UTF-8（errors=backslashreplace），运行时设置 PYTHONUTF8=1/PYTHONIOENCODING=utf-8；未修改上游源码。第一次失败的完整堆栈保存在 results/load_first_attempt.json；第二次失败的堆栈见本次执行输出（其 JSON 结果随后被成功运行覆盖）。
6. **内存紧张**：系统 8GB RAM，任务前可用约 1.48GB；加载后可用最低约 450MB；进程峰值工作集约 1.09GB；未触发 watchdog、未 OOM。CPU 推理 3 秒音频约 4 秒；长音频会更慢/可能增加内存压力，需进一步验证。
7. **上游源码/许可差异（未解决）**：manifest 的 GitHub codeRevision 8a4fbc... 只有 README/LICENSE；实际源码来自 HF Space（commit 5e66c1...）；GitHub LICENSE GPL-3.0，而 HF Space 元数据/文件头 Apache-2.0。本阶段只把源码放在仓库外临时目录引用，未复制进主仓库、未打包发布、不宣称已获重新分发授权。manifest 未改，待用户确认。
8. **HF 下载慢/直连失败**：通过 hf-mirror.com 分段下载；最终 SHA256 与 manifest 完全一致。
9. **非致命警告**：transformers 提示 TRANSFORMERS_CACHE deprecated（仍用 HF_HOME；仅警告）；pytorch_lightning 提示 tensorboardX 不在默认依赖（仅警告）；RoPE 提示 torch.cuda.amp.autocast deprecated（仅警告）。均未影响模型加载/推理。

## 7. 当前 Git 变更清单

未提交（等待下一步指令）；执行前工作区干净于 commit c902756。当前：

- 修改：.gitignore（新增 server/ai/*/.venv/ 忽略规则）
- 新增（未跟踪）：
  - docs/ai/phase2-0-windows-preflight.md（上一阶段审计报告，也尚未提交）
  - server/ai/mt3/requirements.txt（直接固定依赖）
  - server/ai/mt3/requirements.lock.txt（pip freeze 完整锁定，62 行）
  - server/ai/mt3/install.log（完整安装日志）
  - server/ai/mt3/load_model_test.py（真实加载/推理测试脚本）
  - server/ai/mt3/results/load_infer_result.json（最终成功记录）
  - server/ai/mt3/results/load_first_attempt.json（第一次失败记录）
  - server/ai/mt3/results/msp_short_test.mid（真实推理 MIDI）
  - server/ai/mt3/README.md（部署/运行说明）
  - docs/ai/phase2-1-yourmt3-cpu-deployment.md（本报告）
- 已 gitignore、未提交：server/ai/mt3/.venv/、models/yourmt3plus/（权重、runtime、下载脚本等）。
- 未修改：server/separate/.venv、DAW 核心、config/models.json、Adapter 协议、任何系统级 Python/驱动/Windows 功能。

## 8. 未完成/下一步（本阶段停止点）

- 尚未实现 server/ai 的 HTTP /v1 协议服务（加载/卸载、任务队列、进度、取消、MIDI→Event IR 转换）。
- 尚未做 Note Precision/Recall/F1、Pitch Accuracy、Onset/Offset、乐器准确率/混淆等真实质量评测，也未与 Basic Pitch 同音频对比。
- 尚未测试长音频/超 2.048s 分段拼接、并发、任务取消与卸载后的资源释放。
- 尚未解决上游源码许可差异，也未把上游源码纳入仓库。
- 本阶段完成：独立 venv、固定依赖、默认模型校验、真实 CPU 模型加载、3 秒真实音频推理与 MIDI 有效性验证。
