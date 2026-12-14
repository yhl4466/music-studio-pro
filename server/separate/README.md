# 可选的本地音源分离服务（Demucs v2）

这是 Music Studio Pro 的统一识别管线的**可选**分离后端：把混合音乐拆成
`vocals / drums / bass / other`，浏览器再把每个 stem 交给 Basic Pitch 识别，合并成多轨。

> **不启动这个服务，工作站和 Basic Pitch 直接识别完全正常**。识别面板「方式」选「自动」时，
> 连不上就自动降级为直接识别并说明原因。

## 为什么不在浏览器里做

Demucs v4（htdemucs）与 BS-RoFormer 都是 PyTorch 权重。ONNX 转换后的模型体积与 WASM 推理代价
对普通 CPU 用户不可接受（分钟级到十几分钟，且质量下降），因此采用**本地独立推理服务**，
浏览器通过 HTTP 调用。协议见 `js/transcribe/separate.js` 顶部注释与下文。

## 安装（Windows / CPU）

```bat
cd server\separate
py -3.12 -m venv .venv
.venv\Scripts\activate

:: 1) 先装 CPU 版 torch/torchaudio（约 205MB；不要从 PyPI 直接装，会拉 CUDA 版）
pip install torch==2.5.1 torchaudio==2.5.1 --index-url https://download.pytorch.org/whl/cpu

:: 2) 其余依赖（国内可用清华镜像）
pip install -i https://pypi.tuna.tsinghua.edu.cn/simple -r requirements.txt
```

注意：

- **必须 Python 3.11/3.12**：PyTorch 没有 3.13/3.14 的 Windows 轮子。
- **PyPI 的 demucs 4.0.1 没有 `demucs.api`**（那是 GitHub main 才有的）。本服务用
  `demucs.pretrained.get_model` + 逐段 `demucs.apply.apply_model`。
- 首次运行会下载 htdemucs 权重（80.2MB）。**v2 默认把权重缓存到 `server/separate/.torch/`**，
  因为受限环境里 `~/.cache/torch` 可能不可写（实测 `WinError 5`）。已有 `TORCH_HOME` 环境变量
  的用户不受影响。

## 运行

```bat
python app.py
# http://127.0.0.1:8787/health
```

也可以直接双击仓库根目录的 `start-all.bat`：它会同时起网页服务；本目录 `.venv` 已装好时
自动带上分离服务，没有 `.venv` 时只起网页（不影响直接识别）。

启动后会在后台**预热模型**（`/health` 的 `loading/modelLoaded` 可见）；预热期间也可以先提交任务，
任务会排队等模型。注意：模型加载期间 Python 的 GIL 会被大量占用，`/health` 可能几十秒不响应
（本机 2 核约 30–40 秒），加载完成后恢复正常；识别面板此时会显示「模型加载中」或按「自动」
降级为直接识别。

在识别面板「方式」选「自动」或「分离后分轨识别」，服务地址默认 `http://127.0.0.1:8787`，
点「检测」会显示模型/队列状态。

## v2 的性能改动（每条都对应一次实测到的等待/卡顿）

| 问题（v1） | v2 做法 |
| --- | --- |
| 每个任务都 `get_model()`，每个任务白等一次模型加载（本机 ~30s 冷启动） | 模型**只加载一次**、常驻内存；启动时后台预热 |
| 多个任务并发推理，4 核反而互相抢核、更慢 | **单工作线程 + 队列**；`/jobs` 里能看到 `queued` |
| `progress=False`，进度卡在 20% 直到结束；`DELETE /jobs` 从不生效 | 按模型 segment 逐段推理，段间上报**真实进度**并检查取消 |
| 输出 44.1k 立体声 WAV，浏览器逐个 `decodeAudioData` + `OfflineAudioContext` 重采样 | 直接输出 **22050 单声道 PCM16**（`sr=22050, channels=1`），体积约 1/4，浏览器零重采样 |
| 同一段音频重跑要再等一遍 | 按输入 sha256 **结果缓存**；命中直接返回已完成任务 |
| 读文件依赖 ffmpeg 可执行文件；临时目录/旧 cache 无限增长 | `soundfile`（回退 `wave+numpy`）；启动时清理临时目录、只保留最近 12 个缓存 |

实测（本机 2 核 i5-7200U / 8GB，模型已预热）：

- 9.1s 真实人声 → 4 stem：**23s**（v1 同机冷启动需先加载模型，总耗时明显更长）；
- 同一文件再次分离：**47ms**（缓存命中）；
- 每个 stem：22050 单声道 PCM16，9.1s 约 **392KB**（旧格式 44.1k 立体声约 1.6MB）。

环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `MSP_SEP_PORT` | `8787` | 监听端口 |
| `MSP_SEP_MODEL` | `htdemucs` | Demucs 模型名 |
| `MSP_SEP_DEVICE` | `auto` | `auto`/`cpu`/`cuda`/`mps` |
| `MSP_SEP_OVERLAP` | `0.25` | 段间重叠（越大越慢、边界越平滑） |
| `TORCH_HOME` | `<本目录>/.torch` | 权重缓存 |

## 协议（与 `js/transcribe/separate.js` 对应）

```
GET  /health
  -> {ok, engine, model, modelLoaded, loading, device, queue, stems:[...], version, error}
POST /separate   multipart: audio=<wav>, stems=vocals,drums,bass,other, sr=22050, channels=1
  -> {job, cached, queue}
GET  /jobs/<id>
  -> {state:queued|running|done|error|cancelled, progress, stage, queue,
      stems:[{id,name,url,duration,sr,channels,bytes,rmsDb,peak}], error?, cached}
DELETE /jobs/<id>            -> {ok:true}；推理段间生效
GET  /stems/<key>/<name>.wav -> PCM16 WAV（目标采样率/声道）
GET  /cache                  -> 缓存清单；DELETE /cache 清空
```

取消粒度是**一个推理段**（模型 segment 7.8s 音频）；本机一段约 10–30 秒。

## 实际运行条件（别当成"浏览器内置能力"）

- 4 核 CPU / 8GB 内存：3 分钟歌曲约 2–6 分钟（段长 7.8s、25% 重叠；内存峰值约 100–200MB，
  因为输出直接累计到 22050 单声道，不再常驻整曲四轨立体声 Float32）。
- 首次加载模型约 10–30 秒（含下载）。
- 输入：浏览器上传的是它自己编码的 WAV，服务端用 soundfile 读；也接受 16/24/32-bit PCM WAV。
- 本仓库自动化测试使用 `test/audio-separate/stub-server.mjs`（分频桩），验证**协议与管线**，
  **不代表 Demucs 的分离质量**；真实质量需要带参考 stem 的素材（MUSDB18 / MoisesDB）单独评测。

## 许可

- Demucs: MIT（模型权重亦为 MIT，可再分发）
- PyTorch: BSD-3-Clause
- FastAPI: MIT
