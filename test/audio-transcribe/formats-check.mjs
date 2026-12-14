// [test/audio-transcribe/formats-check.mjs] 各音频格式走新解码管线 + DSP 兜底后端
// 前置：node test/audio-transcribe/serve.mjs 8098
import { launch } from './cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : ''));
  if (!ok) process.exitCode = 1;
}
const b = await launch({ width: 1100, height: 800 });
try {
  const p = await b.newPage(BASE + '/index.html#demo');
  await p.waitFor("!!window.__bootOk && !!document.getElementById('dawCanvas')", { timeout: 30000 });
  const out = await p.eval(`(async()=>{
    const T = await import('/js/transcribe/index.js');
    const backend = T.createBackend('mono-dsp');
    await backend.initialize();
    const rows = [];
    for (const name of ['melody.wav','melody.mp3','melody.flac','melody.m4a','broken.wav','notes.txt']) {
      const t0 = performance.now();
      try {
        const blob = await (await fetch('/test/audio-transcribe/fixtures/' + name)).blob();
        const dec = await T.decodeForTranscription(new File([blob], name));
        const ir = await backend.transcribe(dec.samples, {}, {});
        rows.push({ name, ok: true, ms: Math.round(performance.now()-t0),
          duration: +dec.duration.toFixed(2), srcRate: dec.buffer.sampleRate, channels: dec.buffer.numberOfChannels,
          mono: dec.sampleRate, samples: dec.samples.length, notes: ir.tracks[0].events.length,
          native: dec.native });
      } catch (e) {
        rows.push({ name, ok: false, code: e.code || '?', msg: String(e.message || e).slice(0, 120) });
      }
    }
    await backend.dispose();
    return rows;
  })()`, { timeout: 180000 });
  for (const r of out) {
    if (r.ok) {
      const fmtOk = r.mono === 22050 && r.samples > 0;
      check(r.name + ' 解码 → 22050 单声道（' + r.duration + 's，' + r.notes + ' 个音）', fmtOk, JSON.stringify(r.native));
    } else {
      const expect = r.name === 'notes.txt' ? 'unsupported-format' : 'decode-failed';
      check(r.name + ' 给出明确错误（' + r.code + '）', r.code === expect, r.msg);
    }
  }
} finally { await b.close(); }
const bad = results.filter(r => !r.ok).length;
console.log('');
console.log((results.length - bad) + '/' + results.length + ' 通过');
if (bad) process.exitCode = 1;
