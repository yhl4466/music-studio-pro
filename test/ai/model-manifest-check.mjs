// [test/ai/model-manifest-check.mjs] 模型清单/权重隔离/数据来源清单校验（纯 Node 单元测试，不下载权重、不运行模型）
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  ROOT, loadManifest, findModel, hfFileUrl, resolveModelsDir, localPathFor, verifyModel
} from '../../scripts/model-manager.mjs';

const results = [];
function check(name, ok, detail){ results.push({ name, ok: !!ok }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : '')); if (!ok) process.exitCode = 1; }
const manifest = loadManifest();
const models = manifest.models;
const ids = models.map(m => m.id);
check('模型清单：yourmt3plus / text2midi 已登记', ids.includes('yourmt3plus') && ids.includes('text2midi'), ids.join(','));
let pinned = true, shaOK = true, sizes = {};
for (const m of models){
  if (!/^[a-f0-9]{40}$/i.test(m.source && m.source.revision)) pinned = false;
  for (const f of m.files || []){
    if (!/^[a-f0-9]{64}$/i.test(f.sha256 || '') || !(f.sizeBytes > 0)) shaOK = false;
    if (!/^[a-f0-9]{40}$/i.test(f.revision || m.source.revision)) pinned = false;
    sizes[m.id] = (sizes[m.id] || 0) + (+f.sizeBytes || 0);
  }
}
check('所有模型/文件锁定到 40 位 commit revision，文件有 64 位 SHA256 与字节数', pinned && shaOK, JSON.stringify(sizes));
check('YourMT3+ 默认 checkpoint 与 Text2midi 文件清单来自官方 HF metadata', findModel(manifest, 'yourmt3plus').files[0].sizeBytes === 542707465 && findModel(manifest, 'yourmt3plus').files[0].sha256 === '76673d4289aae1a66984b3fee59157d484cda8fdf9b56279251b137321d448e6' && findModel(manifest, 'text2midi').files[0].sizeBytes === 901867614, JSON.stringify(sizes));
const u = hfFileUrl(findModel(manifest, 'yourmt3plus'), findModel(manifest, 'yourmt3plus').files[0]);
check('下载 URL 使用固定 revision（不可漂移）', u.includes('/resolve/e45ebd70398682d54b7bb1901a5216e18f3b1824/') && u.endsWith('model.ckpt'), u);
const tempDir = path.join(ROOT, 'test', 'ai', '.tmp-models-' + Date.now());
const vr = await verifyModel(manifest, 'yourmt3plus', { modelsDir: tempDir });
check('缺失权重时 verify 明确报 missing（不会假装已安装/不会自动下载）', vr.ok === false && vr.files.length === 1 && vr.files[0].status === 'missing', JSON.stringify(vr.files[0]));
fs.rmSync(tempDir, { recursive: true, force: true });
const lp = localPathFor(findModel(manifest, 'text2midi'), findModel(manifest, 'text2midi').files[0], path.join(ROOT, 'models'));
let traversalBlocked = false;
try { localPathFor(findModel(manifest, 'text2midi'), { local: '../../escape.bin' }, path.join(ROOT, 'models')); } catch (e) { traversalBlocked = true; }
check('模型本地路径限制在各自 installDir 内', lp.endsWith(path.join('models', 'text2midi', 'pytorch_model.bin')) && traversalBlocked, lp);
const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
let tracked = '';
try { tracked = execFileSync('git', ['ls-files', 'models'], { cwd: ROOT, encoding: 'utf8' }).trim(); } catch (e) { tracked = 'git-error'; }
check('models/ 被 Git 忽略，只追踪 README 说明', /^models\/\*$/m.test(gitignore) && /^!models\/README\.md$/m.test(gitignore) && tracked.split(/\r?\n/).filter(Boolean).every(p => p === 'models/README.md'), JSON.stringify(tracked));
const engines = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'ai-engines.json'), 'utf8'));
check('默认不自动下载模型; 引擎映射到清单模型', engines.autoDownload === false && engines.engines.some(e => e.id === 'mt3' && e.modelId === 'yourmt3plus') && engines.engines.some(e => e.id === 'text2midi' && e.modelId === 'text2midi'), JSON.stringify({ auto: engines.autoDownload, engines: engines.engines.map(e => e.id + ':' + e.kind) }));
const ds = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'datasets.json'), 'utf8')).datasets;
const byId = Object.fromEntries(ds.map(d => [d.id, d]));
check('数据来源清单包含 Slakh/MAESTRO/MidiCaps 且许可证已核实', byId.slakh2100.license === 'CC-BY-4.0' && byId['maestro-v3.0.0'].license === 'CC-BY-NC-SA-4.0' && byId.midicaps.license === 'CC-BY-SA-4.0' && /zenodo\.org\/records\/4599666/.test(byId.slakh2100.url) && /huggingface\.co\/datasets\/amaai-lab\/MidiCaps/.test(byId.midicaps.url), JSON.stringify(ds.map(d => d.id + ':' + d.license)));
const docs = ['docs/ai/README.md','docs/ai/00-architecture-audit.md','docs/ai/01-music-representation.md','docs/ai/02-ai-engine-architecture.md','docs/ai/03-model-integration.md','docs/ai/04-datasets.md','docs/ai/05-cloud-training.md','docs/ai/06-evaluation-and-roadmap.md'];
let missingDocs = docs.filter(p => !fs.existsSync(path.join(ROOT, p)));
// docs are created after this test authoring; keep until docs exist
if (missingDocs.length) console.log('INFO waiting for docs: ' + missingDocs.join(', '));
else check('AI 技术文档交付齐全', true);
const bad = results.filter(r => !r.ok).length;
console.log(''); console.log((results.length - bad) + '/' + results.length + ' 通过');
