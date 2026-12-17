#!/usr/bin/env node
/* [scripts/model-manager.mjs] 模型权重清单管理：列出、校验、手动下载（版本锁定 + SHA256）
   =========================================================================
   设计：
   · 权重不进入 Git；默认写入 models/<modelId>/（或 MSP_MODEL_DIR / --models-dir 指定）。
   · 下载只由用户显式调用并带 --yes；不自动下载，不影响前端启动与 DAW 功能。
   · 每个文件固定 HF repo + revision（不可漂移），下载后按清单 SHA256 校验，失败删除 .part。
   · 该脚本不导入/执行任何模型代码；它只处理文件清单与完整性。
   ========================================================================= */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_MANIFEST = path.join(ROOT, 'config', 'models.json');

export function loadManifest(file){
  const p = file || DEFAULT_MANIFEST;
  const m = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (!m || m.schemaVersion !== 1 || !Array.isArray(m.models)) throw new Error('模型清单格式不支持：' + p);
  return m;
}
export function findModel(manifest, modelId){
  const m = (manifest.models || []).find(x => x.id === modelId || x.engineId === modelId);
  if (!m) throw new Error('未知模型：' + modelId + '（可用：' + (manifest.models || []).map(x => x.id).join(', ') + '）');
  return m;
}
export function resolveModelsDir(manifest, opts){
  const o = opts || {};
  if (process.env.MSP_MODEL_DIR) return path.resolve(ROOT, process.env.MSP_MODEL_DIR);
  if (o.modelsDir) return path.resolve(ROOT, o.modelsDir);
  return path.resolve(ROOT, (manifest && manifest.modelDir) || 'models');
}
export function hfFileUrl(model, file, opts){
  const o = opts || {};
  const base = String(o.baseUrl || process.env.HF_ENDPOINT || 'https://huggingface.co').replace(/\/+$/, '');
  const repo = file.repo || (model.source && model.source.repo);
  const revision = file.revision || (model.source && model.source.revision);
  if (!repo || !revision) throw new Error('模型文件缺少 repo/revision：' + (file.path || ''));
  if (!/^[a-f0-9]{40}$/i.test(revision)) throw new Error('revision 必须锁定为 40 位 commit SHA：' + revision);
  const encodedPath = String(file.path).split('/').map(encodeURIComponent).join('/');
  return base + '/' + repo + '/resolve/' + revision + '/' + encodedPath;
}
export function localPathFor(model, file, modelsDir){
  const base = path.resolve(modelsDir, model.id);
  const target = path.resolve(base, file.local || file.path);
  if (!target.startsWith(base + path.sep) && target !== base) throw new Error('模型文件路径越界：' + (file.local || file.path));
  return target;
}
export async function sha256File(p){
  const h = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(p), async function* (src){ for await (const chunk of src) h.update(chunk); });
  return h.digest('hex');
}
export async function verifyFile(p, spec, opts){
  const o = opts || {};
  let st;
  try { st = await fsp.stat(p); } catch (e) { return { path: p, status: 'missing', ok: false }; }
  if (!st.isFile()) return { path: p, status: 'not-file', ok: false };
  if (spec.sizeBytes != null && st.size !== spec.sizeBytes) return { path: p, status: 'size-mismatch', ok: false, expectedBytes: spec.sizeBytes, actualBytes: st.size };
  if (!o.skipHash){
    if (!spec.sha256 || !/^[a-f0-9]{64}$/i.test(spec.sha256)) return { path: p, status: 'manifest-sha-missing', ok: false };
    const got = await sha256File(p);
    if (got.toLowerCase() !== spec.sha256.toLowerCase()) return { path: p, status: 'sha-mismatch', ok: false, expectedSha256: spec.sha256, actualSha256: got };
  }
  return { path: p, status: 'ok', ok: true, bytes: st.size };
}
export async function verifyModel(manifest, modelId, opts){
  const o = opts || {};
  const model = findModel(manifest, modelId);
  const modelsDir = resolveModelsDir(manifest, o);
  const files = (model.files || []).filter(f => o.all || f.required !== false);
  const rows = [];
  for (const file of files){
    const p = localPathFor(model, file, modelsDir);
    const r = await verifyFile(p, file, o);
    rows.push(Object.assign({ role: file.role || '', local: file.local || file.path, expectedBytes: file.sizeBytes }, r));
  }
  return { ok: rows.length > 0 && rows.every(r => r.ok), modelId: model.id, modelsDir, files: rows };
}
export async function downloadFile(model, file, opts){
  const o = opts || {};
  const modelsDir = o.modelsDir || resolveModelsDir(o.manifest || { modelDir: 'models' }, o);
  const dest = localPathFor(model, file, modelsDir);
  const existing = await verifyFile(dest, file, {});
  if (existing.ok){ return Object.assign({ skipped: true }, existing); }
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const url = hfFileUrl(model, file, o);
  const tmp = dest + '.part-' + process.pid;
  if (o.dryRun) return { path: dest, url, dryRun: true, ok: true };
  let res;
  try { res = await fetch(url, { redirect: 'follow' }); } catch (e) { throw new Error('下载失败（网络不可用或代理问题）：' + e.message); }
  if (!res.ok || !res.body) throw new Error('下载失败 HTTP ' + res.status + '：' + url);
  const expected = file.sizeBytes != null ? +file.sizeBytes : (res.headers.get('content-length') ? +res.headers.get('content-length') : null);
  const hash = crypto.createHash('sha256');
  try {
    await pipeline(Readable.fromWeb(res.body), async function* (src){
      for await (const chunk of src) { if (!o.dryRun) hash.update(chunk); yield chunk; }
    }, fs.createWriteStream(tmp));
    const st = await fsp.stat(tmp);
    const got = hash.digest('hex');
    if (expected != null && st.size !== expected) throw new Error('文件大小不符：期望 ' + expected + '，实际 ' + st.size);
    if (got.toLowerCase() !== String(file.sha256).toLowerCase()) throw new Error('SHA256 不符：期望 ' + file.sha256 + '，实际 ' + got);
    await fsp.rename(tmp, dest);
    return { path: dest, ok: true, bytes: st.size, sha256: got, url };
  } catch (e) {
    try { await fsp.unlink(tmp); } catch (x) {}
    throw e;
  }
}
export async function downloadModel(manifest, modelId, opts){
  const o = opts || {};
  if (!o.confirm) throw new Error('需要显式 --yes 确认后才下载（本工具不自动下载模型）');
  const model = findModel(manifest, modelId);
  const modelsDir = resolveModelsDir(manifest, o);
  const out = [];
  for (const file of (model.files || [])){
    if (file.required === false && !o.all) continue;
    const r = await downloadFile(model, file, Object.assign({}, o, { manifest, modelsDir }));
    out.push(Object.assign({ role: file.role || '', local: file.local || file.path }, r));
  }
  const finalCheck = await verifyModel(manifest, model.id, { modelsDir });
  return { modelId: model.id, ok: finalCheck.ok, files: out, verify: finalCheck };
}

function formatBytes(n){ if (n == null) return '-'; if (n >= 1e9) return (n / 1e9).toFixed(2) + ' GB'; if (n >= 1e6) return (n / 1e6).toFixed(1) + ' MB'; if (n >= 1e3) return (n / 1e3).toFixed(1) + ' KB'; return n + ' B'; }
function usage(){
  return [
    '用法：',
    '  node scripts/model-manager.mjs list [modelId]',
    '  node scripts/model-manager.mjs verify [modelId] [--all]',
    '  node scripts/model-manager.mjs download <modelId> --yes [--all]',
    '可选：--models-dir <dir>；环境变量 MSP_MODEL_DIR（覆盖模型目录）、HF_ENDPOINT（镜像基址）',
    '',
    '模型权重默认在 models/（被 .gitignore 忽略）。下载前请确认硬盘空间与许可；不运行本脚本不会影响 DAW。'
  ].join('\n');
}
export async function main(argv){
  const args = (argv || process.argv.slice(2)).slice();
  const flag = (name) => { const i = args.indexOf(name); if (i < 0) return ''; const v = args[i + 1]; args.splice(i, i + 2); if (v == null || v.startsWith('--')) return 'true'; return v; };
  const opt = {};
  const modelsDir = flag('--models-dir'); if (modelsDir) opt.modelsDir = modelsDir;
  const all = args.includes('--all'); if (all) args.splice(args.indexOf('--all'), 1);
  const yes = args.includes('--yes'); if (yes) args.splice(args.indexOf('--yes'), 1);
  const cmd = args.shift() || 'list';
  const target = args.shift() || '';
  if (cmd === '--help' || cmd === '-h' || cmd === 'help'){ console.log(usage()); return 0; }
  const manifest = loadManifest();
  if (cmd === 'list'){
    const models = target ? [findModel(manifest, target)] : manifest.models;
    for (const m of models){
      console.log(m.id + '  [' + m.kind + ']  ' + m.label);
      console.log('  来源: ' + m.source.repo + ' @ ' + m.source.revision + '  (模型卡许可: ' + (m.source.modelCardLicense || '?') + ')');
      console.log('  目录: ' + path.relative(ROOT, path.resolve(resolveModelsDir(manifest, opt), m.id)));
      for (const f of (m.files || [])){
        console.log('   - ' + (f.local || f.path) + '  ' + formatBytes(f.sizeBytes) + (f.required === false ? '  (optional)' : '') + '  sha256=' + String(f.sha256).slice(0, 12) + '…');
      }
    }
    return 0;
  }
  if (cmd === 'verify'){
    const models = target ? [findModel(manifest, target)] : manifest.models;
    let ok = true;
    for (const m of models){
      const r = await verifyModel(manifest, m.id, Object.assign({}, opt, { all }));
      ok = ok && r.ok;
      console.log((r.ok ? 'OK   ' : 'FAIL ') + m.id + '  (' + r.modelsDir + ')');
      for (const f of r.files) console.log('   ' + (f.ok ? 'ok' : f.status) + '  ' + f.local + (f.ok ? '' : '  ' + (f.expectedSha256 ? 'expectedSha256=' + f.expectedSha256.slice(0, 12) + '…' : '')));
    }
    return ok ? 0 : 1;
  }
  if (cmd === 'download'){
    if (!target){ console.error('请指定模型：' + manifest.models.map(m => m.id).join(', ')); return 2; }
    const model = findModel(manifest, target);
    if (!yes){
      console.log('即将下载 ' + model.id + ' 到 ' + path.resolve(resolveModelsDir(manifest, opt), model.id));
      for (const f of (model.files || [])) console.log('   ' + (f.local || f.path) + '  ' + formatBytes(f.sizeBytes) + '  sha256=' + f.sha256);
      console.log('确认后请加 --yes。下载前请确认许可、来源与磁盘空间。');
      return 0;
    }
    const r = await downloadModel(manifest, model.id, Object.assign({}, opt, { confirm: true, all }));
    for (const f of r.files) console.log((f.skipped ? 'SKIP ' : 'GET  ') + f.local + (f.error ? '  ' + f.error : ''));
    console.log((r.ok ? '校验通过：' : '校验失败：') + model.id);
    return r.ok ? 0 : 1;
  }
  console.error('未知命令：' + cmd + '\n' + usage());
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href){
  main().then(code => { process.exitCode = code || 0; }).catch(e => { console.error('错误：' + (e && e.message ? e.message : e)); process.exitCode = 1; });
}
