# vendor/basicpitch —— Basic Pitch 运行时的本地化副本

这里放的是**已经打包好、可以直接静态托管**的第三方运行时，让 Music Studio Pro 在
"零 npm、零构建"的部署方式下也能运行真正的复音转录模型。

| 文件 | 内容 | 大小 |
| --- | --- | --- |
| `worker.js` | 自包含 ESM Worker：tfjs 3.21 + @spotify/basic-pitch 1.0.1 + 本项目的 Worker 适配代码（esbuild 打包） | ~2.1 MB |
| `model/model.json` + `model/group1-shard1of1.bin` | Basic Pitch ICASSP 2022 模型（TFJS graph-model） | ~0.9 MB |
| `wasm/*.wasm` | tfjs-backend-wasm 的 SIMD / 非 SIMD 内核（WASM 后端优先，CPU 兜底） | ~0.65 MB |
| `LICENSES/` + `NOTICE.txt` | 第三方许可证全文与来源声明 | — |
| `model/MANIFEST.json` | 模型版本、字节数、SHA-256 | — |
| `build.mjs` | **可选的**重新打包脚本（开发机用，运行站点不需要） | — |

## 运行期怎么用

`js/transcribe/backends/basicpitch.js` 通过相对 URL 加载：

```
new Worker(new URL('../../../vendor/basicpitch/worker.js', import.meta.url), { type: 'module' })
setWasmPaths(new URL('./wasm/', import.meta.url).href)     // 在 Worker 内部
tf.loadGraphModel(new URL('./model/model.json', import.meta.url).href)
```

因为全部是相对路径，站点部署在 GitHub Pages 的子路径下也能正常工作。

## 怎么重新打包（可选）

需要 Node 18+ 与网络。脚本会在临时目录装**精确版本**依赖，然后用 esbuild 打包：

```bash
node vendor/basicpitch/build.mjs
```

它会覆盖本目录下的 `worker.js`、`model/`、`wasm/`，并在最后打印各文件大小。
打包后的 `worker.js` 是自包含的：浏览器端不需要任何 npm 包或 import map。

## 版本与许可

- @spotify/basic-pitch 1.0.1（含模型）— Apache-2.0
- @tensorflow/tfjs 3.21.0 / tfjs-backend-wasm 3.21.0 — Apache-2.0
- @tonejs/midi 2.0.28（间接打包）— MIT

详见 `NOTICE.txt` 与 `LICENSES/`。
