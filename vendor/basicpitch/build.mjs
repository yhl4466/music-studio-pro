// [vendor/basicpitch/build.mjs] 重新生成 vendor/basicpitch 下的运行时（开发机用，可选）
// 用法：node vendor/basicpitch/build.mjs
// 做的事：
//   1) 在系统临时目录建一个干净的 npm 工程，安装**锁定版本**；
//   2) 用 esbuild 把 js/transcribe/backends/basicpitch.worker.js 打成自包含 ESM；
//   3) 拷模型与 wasm 内核到本目录，打印大小与 SHA-256。
// 说明：这不是项目运行时的构建步骤 —— 运行站点只需要仓库里已提交的这些静态文件。
import { mkdtempSync, mkdirSync, copyFileSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const WORKER_SRC = join(ROOT, 'js', 'transcribe', 'backends', 'basicpitch.worker.js');
const VERSIONS = {
  '@spotify/basic-pitch': '1.0.1',
  '@tensorflow/tfjs': '3.21.0',
  '@tensorflow/tfjs-backend-wasm': '3.21.0',
  esbuild: '0.24.2'
};
/* 只打 tfjs-core + converter + cpu + wasm：完整 @tensorflow/tfjs 约 2.1MB，
   这个组合约 1.1MB（Basic Pitch 只用 core 的算子 + converter 的 loadGraphModel）。 */
const SHIM = "export * from '@tensorflow/tfjs-core';\n" +
  "export { loadGraphModel } from '@tensorflow/tfjs-converter';\n" +
  "import '@tensorflow/tfjs-backend-cpu';\n" +
  "import '@tensorflow/tfjs-backend-wasm';\n";

const dir = mkdtempSync(join(tmpdir(), 'ms-basicpitch-'));
console.log('临时目录:', dir);
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'ms-basicpitch-vendor', private: true, dependencies: VERSIONS }, null, 2));
function run(cmd, args) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) throw new Error(cmd + ' 失败');
}
console.log('安装依赖（精确版本）…');
run('npm', ['install', '--no-audit', '--no-fund']);
copyFileSync(WORKER_SRC, join(dir, 'worker.src.js'));
writeFileSync(join(dir, 'tf-shim.js'), SHIM);
console.log('打包 worker…');
run(join(dir, 'node_modules', '.bin', 'esbuild'), ['worker.src.js', '--bundle', '--format=esm', '--minify', '--target=es2020',
  '--alias:@tensorflow/tfjs=./tf-shim.js', '--outfile=worker.built.js']);
mkdirSync(join(HERE, 'model'), { recursive: true });
mkdirSync(join(HERE, 'wasm'), { recursive: true });
copyFileSync(join(dir, 'worker.built.js'), join(HERE, 'worker.js'));
const bpModel = join(dir, 'node_modules', '@spotify', 'basic-pitch', 'model');
copyFileSync(join(bpModel, 'model.json'), join(HERE, 'model', 'model.json'));
copyFileSync(join(bpModel, 'group1-shard1of1.bin'), join(HERE, 'model', 'group1-shard1of1.bin'));
const wasmDir = join(dir, 'node_modules', '@tensorflow', 'tfjs-backend-wasm', 'dist');
for (const f of ['tfjs-backend-wasm.wasm', 'tfjs-backend-wasm-simd.wasm']) copyFileSync(join(wasmDir, f), join(HERE, 'wasm', f));
for (const f of ['worker.js', 'model/model.json', 'model/group1-shard1of1.bin', 'wasm/tfjs-backend-wasm.wasm', 'wasm/tfjs-backend-wasm-simd.wasm']) {
  const buf = readFileSync(join(HERE, f));
  console.log(f, (buf.length / 1024).toFixed(0) + 'KB', 'sha256=' + createHash('sha256').update(buf).digest('hex'));
}
rmSync(dir, { recursive: true, force: true });
console.log('完成。请把 model/MANIFEST.json 里的字节数与 sha256 更新为上面打印的值。');
