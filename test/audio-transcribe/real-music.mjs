// [test/audio-transcribe/real-music.mjs] 真实音乐 + 合成复音的识别评测
// 依赖：test/audio-transcribe/serve.mjs 已在 8098 端口启动
// 素材：assets/vocadito_10.wav（真实人声，CC BY 4.0，来自 spotify/basic-pitch 测试资源）
//       + assets/vocadito_10.notes.json（官方实现给出的参考音符）
//       + 合成复音（钢琴式和弦 + 旋律，带精确标注）
import { launch } from './cdp.mjs';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluate } from './metrics.mjs';

const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(join(here, 'out'), { recursive: true });
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const rows = [];
function report(name, r, extra) {
  rows.push(Object.assign({ name }, { metrics: r }, extra || {}));
  console.log(name);
  console.log('  ref=' + r.refCount + ' est=' + r.estCount + ' matched=' + r.matched +
    ' | P=' + r.precision + ' R=' + r.recall + ' F1=' + r.f1 +
    ' | pitchAcc=' + r.pitchAccuracy + ' onsetErr=' + r.onsetErrorMs + 'ms offsetErr=' + r.offsetErrorMs + 'ms offsetAcc=' + r.offsetAccuracy);
}

const b = await launch({ width: 1200, height: 800, extraArgs: ['--autoplay-policy=no-user-gesture-required'] });
try {
  const p = await b.newPage(BASE + '/index.html#demo');
  await p.waitFor("!!window.__bootOk && !!document.getElementById('dawCanvas')", { timeout: 30000 });
  const out = await p.eval(`(async()=>{
    const T = await import('/js/transcribe/index.js');
    const M = await import('/test/audio-transcribe/metrics.mjs');
    const backend = T.createBackend('basicpitch');
    const t0 = performance.now();
    const info = await backend.initialize();
    const initMs = Math.round(performance.now() - t0);
    const transcribeSamples = async (samples, opts) => {
      const t1 = performance.now();
      const ir = await backend.transcribe(samples, opts || { chunkSec: 6 }, {});
      const ms = Math.round(performance.now() - t1);
      const evs = ir.tracks[0].events.map(e => ({ onset: e.onset, offset: e.offset, pitch: e.pitch, amplitude: e.confidence }));
      return { ms, events: evs, source: ir.source };
    };
    const runFile = async (url, name) => {
      const blob = await (await fetch(url)).blob();
      const dec = await T.decodeForTranscription(new File([blob], name));
      const r = await transcribeSamples(dec.samples);
      return { ms: r.ms, duration: dec.duration, events: r.events, source: r.source };
    };
    const voc10 = await runFile('/test/audio-transcribe/assets/vocadito_10.wav', 'vocadito_10.wav');
    const voc14 = await runFile('/test/audio-transcribe/assets/vocadito_14.wav', 'vocadito_14.wav');
    const synth = M.synthPolyphonic();
    const syn = await transcribeSamples(synth.samples, { chunkSec: 6 });
    (await backend.dispose());
    return { initMs, info, voc10, voc14, syn: { ms: syn.ms, events: syn.events }, truth: synth.truth };
  })()`, { timeout: 420000 });
  console.log('model init ' + out.initMs + 'ms, backend=' + out.info.backend + ', bytes=' + out.info.modelBytes);
  const ref = JSON.parse(readFileSync(join(here, 'assets', 'vocadito_10.notes.json'), 'utf8')).notes
    .map(n => ({ onset: n[0], offset: n[1], pitch: n[2] }));
  report('真实人声 vocadito_10（参考=官方 Basic Pitch 输出）', evaluate(ref, out.voc10.events), { inferenceMs: out.voc10.ms, audioSec: +out.voc10.duration.toFixed(2) });
  report('合成复音（钢琴式和弦+旋律，精确标注）', evaluate(out.truth, out.syn.events), { inferenceMs: out.syn.ms, audioSec: 12 });
  /* vocadito_14 无参考：只报告规模与音域，不做"准确率"结论 */
  const v14 = out.voc14.events;
  const pitches = v14.map(e => e.pitch);
  console.log('真实人声 vocadito_14（无标注，仅规模）: ' + v14.length + ' 个音, 音域 ' +
    (v14.length ? Math.min(...pitches) + '–' + Math.max(...pitches) : '-') + ', ' + out.voc14.ms + 'ms');
  rows.push({ name: '真实人声 vocadito_14（无标注）', notes: v14.length, audioSec: +out.voc14.duration.toFixed(2), inferenceMs: out.voc14.ms });
  writeFileSync(join(here, 'out', 'real-music-report.json'), JSON.stringify({ at: new Date().toISOString(), model: out.info, rows }, null, 1));
} finally { await b.close(); }
