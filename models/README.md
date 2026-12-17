# 模型权重目录（不进入 Git）

这个目录**只用于本机存放可下载的模型权重**，默认被 `.gitignore` 忽略：

- 源码、配置、适配器和测试在仓库中；模型权重**不提交到 Git**，也不使用 Git LFS。
- 权重来自 Hugging Face Hub 的固定 revision，清单和 SHA256 见 [`config/models.json`](../config/models.json)。
- 前端/服务在没有模型时仍可正常打开 DAW 和使用现有功能；只有调用对应 AI 引擎时才会提示模型/服务缺失。
- 不要在本目录提交任何大文件。`models/README.md` 是唯一被追踪的文件。

## 查看与校验

```bash
node scripts/model-manager.mjs list
node scripts/model-manager.mjs verify yourmt3plus
node scripts/model-manager.mjs verify text2midi
```

## 手动安装

1. 在 Hugging Face 对应模型页下载清单里列出的文件（注意固定到清单中的 revision/commit）。
2. 按清单中的 `local` 路径放到本目录下的模型子目录，例如：
   - `models/yourmt3plus/checkpoint/model.ckpt`
   - `models/text2midi/pytorch_model.bin`、`vocab_remi.pkl`、`encoder/...`
3. 运行 `node scripts/model-manager.mjs verify <modelId>` 确认文件大小与 SHA256。

或者显式让管理器下载（需要你自行确认许可与磁盘空间；不会自动执行）：

```bash
node scripts/model-manager.mjs download yourmt3plus --yes
node scripts/model-manager.mjs download text2midi --yes
```

模型文件可能达到 GB 级：YourMT3+ 默认 checkpoint 约 0.54GB；Text2midi 约 1.9GB（decoder + 冻结 FLAN-T5-base 编码器，均为 fp32）。

## 模型与推理服务

- 模型权重目录独立于源码；真正的推理代码/依赖环境规划见 [`server/ai/README.md`](../server/ai/README.md)。
- MT3/Text2midi 均通过**独立的本地 Python 推理服务**加载，不要求共享同一个 Python 环境；浏览器端只通过 HTTP 协议交换 Event IR。
- 在本仓库中，模型推理服务尚未绑定真实权重做端到端验证；当前可运行的是客户端管理器/适配器、清单校验和模拟服务测试。不要把模拟结果当成模型真实效果。
