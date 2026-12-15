// [test/audio-daw/recognition-drum-check.mjs] 鼓组识别（专用打击乐识别）→ 导入鼓组轨 / 替换 / 合并
// 前置：node test/audio-transcribe/serve.mjs 8098；node test/audio-separate/stub-server.mjs 8791
import { launch } from '../audio-transcribe/cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const SVC = process.argv[3] || 'http://127.0.0.1:8791';
const results = [];
function check(name, ok, detail){ results.push({name, ok:!!ok, detail}); console.log((ok?'PASS ':'FAIL ')+name+(detail?' -- '+detail:'')); if(!ok) process.exitCode=1; }
const b = await launch({ width: 1300, height: 850, extraArgs: ['--mute-audio','--autoplay-policy=no-user-gesture-required'] });
let p;
try {
  p = await b.newPage(BASE + '/index.html#demo');
  await p.send('Runtime.enable');
  const errs = [];
  p.conn.on('Runtime.exceptionThrown', d => errs.push(String(d.exceptionDetails.exception && d.exceptionDetails.exception.description || d.exceptionDetails.text).slice(0, 300)));
  await p.waitFor('!!window.__bootOk && !!document.getElementById("dawCanvas")', { timeout: 30000 });
  await new Promise(r => setTimeout(r, 500));
  const out = await p.eval(`(async()=>{
    const D = await import('/js/transcribe/drums.js');
    const IM = await import('/js/io/eventimport.js');
    const N = await import('/js/core/daw-state.js');
    const S = await import('/js/core/state.js');
    const P = await import('/js/io/project.js');
    const SEP = await import('/js/transcribe/separate.js');
    const PIPE = await import('/js/transcribe/pipeline.js');
    const T = await import('/js/transcribe/index.js');
    const SR = 22050;
    let seed = 12345;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296 * 2 - 1; };
    function addNoise(x, t0, dur, decay, amp, type, cut){ const sr=SR, s=Math.floor(t0*sr), len=Math.floor(dur*sr), a=1-Math.exp(-2*Math.PI*cut/sr); let lp=0; for(let i=0;i<len&&s+i<x.length;i++){ const t=i/sr, noise=rnd(); lp += a*(noise-lp); const v=type==='lp'?lp:(noise-lp); x[s+i]+=v*Math.exp(-t*decay)*amp; } }
    function addSine(x, t0, dur, f, decay, amp){ const sr=SR, s=Math.floor(t0*sr), len=Math.floor(dur*sr); for(let i=0;i<len&&s+i<x.length;i++){ const t=i/sr; x[s+i]+=Math.sin(2*Math.PI*f*t)*Math.exp(-t*decay)*amp; } }
    /* 1) 4 秒合成鼓型：kick / snare / closed-hat / open-hat / crash / tom */
    const n = SR * 4, x = new Float32Array(n);
    addSine(x, 0.2, .35, 55, 28, .9);
    addSine(x, 0.8, .25, 180, 32, .35); addNoise(x, .8, .35, 22, .6, 'lp', 1600);
    addNoise(x, 1.4, .10, 95, .45, 'hp', 3500);
    addNoise(x, 2.0, .40, 11, .40, 'hp', 3500);
    addNoise(x, 2.6, 1.2, 3, .40, 'hp', 2500);
    addSine(x, 3.3, .25, 130, 25, .6);
    const ir = await D.transcribeDrums(x, { sampleRate: SR });
    const evs = ir.tracks[0].events;
    const kits = evs.map(e => e.extra && e.extra.kit);
    const has = (kit, t) => evs.some(e => e.extra && e.extra.kit === kit && Math.abs(e.onset - t) < 0.08);
    const drumSynth = { count: evs.length, kits, instrumental: ir.tracks[0].instrument, hasKick: has('kick',.2), hasSnare: has('snare',.8), hasHhc: has('hhc',1.4), hasHho: has('hho',2.0), hasCrash: has('crash',2.6), hasTom: has('tom',3.3) };
    /* 2) 4 分钟密集鼓型吞吐：应检测到大量鼓点，而不是只有几个音 */
    const dur4 = 240, n4 = SR * dur4, x4 = new Float32Array(n4);
    for (let t = 0.1; t < dur4 - 1; t += 0.25){
      addSine(x4, t, .2, 55, 30, .55);
      addNoise(x4, t + .125, .12, 40, .25, 'lp', 1500);
      addNoise(x4, t + .0625, .05, 110, .3, 'hp', 3500);
    }
    const t0 = performance.now();
    const ir4 = await D.transcribeDrums(x4, { sampleRate: SR });
    const ms4 = Math.round(performance.now() - t0);
    const evs4 = ir4.tracks[0].events;
    const longDrum = { count: evs4.length, ms: ms4, duration: ir4.duration, firstT: evs4[0] && +evs4[0].onset.toFixed(2), lastT: evs4.length && +evs4[evs4.length-1].onset.toFixed(2), kits: Array.from(new Set(evs4.map(e => e.extra && e.extra.kit))) };
    /* 3) 识别结果导入为鼓组轨，并验证 replace / merge / 拒绝旋律结果 */
    const n0 = S.proj.tracks.length;
    const imp = IM.importEventIR(ir, { bpm: 120, applyBpm: false, targetMode: 'new', name: '识别 · 合成鼓' });
    const added = S.proj.tracks[S.proj.tracks.length-1];
    const addedInfo = { n0, n1: S.proj.tracks.length, kind: added.kind, role: added.role, name: added.name, notes: added.notes.length, pitches: added.notes.map(x => x.pitch), kit: added.notes.map(x => N.drumKitForMidi(x.pitch)) };
    const beforeReplace = added.notes.length;
    const rep = IM.importEventIR(ir, { bpm: 120, applyBpm: false, targetMode: 'replace', targetIndex: S.proj.tracks.length-1 });
    const repTrack = S.proj.tracks[S.proj.tracks.length-1];
    const afterReplace = { placed: rep.placed, notes: repTrack.notes.length, kind: repTrack.kind, role: repTrack.role, name: repTrack.name, isNew: repTrack !== added, oldGone: !S.proj.tracks.includes(added), tracks: S.proj.tracks.length };
    P.doUndo(); await new Promise(r => setTimeout(r, 100));
    const ti = S.proj.tracks.length - 1;
    const beforeMerge = S.proj.tracks[ti].notes.length;
    const mer = IM.importEventIR({ tracks: [{ id:'x', name:'x', instrument:'drums', events: [{ type:'note', onset: 100, offset: 100.12, pitch: 36, velocity: 100 }, { type:'note', onset: 101, offset: 101.2, pitch: 38, velocity: 100 }] }] }, { bpm: 120, applyBpm: false, targetMode: 'merge', targetIndex: ti });
    const afterMerge = { placed: mer.placed, before: beforeMerge, after: S.proj.tracks[ti].notes.length, kind: S.proj.tracks[ti].kind };
    let melodyReject = '';
    try { IM.importEventIR({ tracks: [{ id:'m', name:'m', instrument:'piano', events: [{ type:'note', onset: 0, offset: .2, pitch: 60, velocity: 90 }] }] }, { bpm: 120, applyBpm: false, targetMode: 'replace', targetIndex: ti }); } catch(e){ melodyReject = e.message; }
    /* 4) 管线：分离 drums stem → 专用打击乐识别 → 导入鼓组轨（桩服务） */
    const health = await fetch('${SVC}/health').then(r => r.ok).catch(() => false);
    let pipeInfo = { skipped: true };
    if (health){
      const bytes = await (await fetch('/test/audio-transcribe/fixtures/chords.wav')).arrayBuffer();
      const file = new File([bytes], 'chords.wav', { type:'audio/wav' });
      const decoded = await T.decodeForTranscription(file);
      const sep = new SEP.SeparationService('${SVC}');
      const backend = T.createBackend('mono-dsp'); await backend.initialize();
      const res = await PIPE.runTranscribePipeline({ mode:'separate', decoded, separation: sep, backend, stemIds:['drums'], chunkSec:6, bpm:100, onStage:()=>{} });
      const tr = res.ir.tracks[0];
      const nBefore = S.proj.tracks.length;
      IM.importEventIR(res.ir, { bpm:100, applyBpm:false, targetMode:'new', name:'识别 · chords' });
      const tAdded = S.proj.tracks[S.proj.tracks.length-1];
      pipeInfo = { skipped:false, mode:res.mode, instr:tr.instrument, role:tr.role, events:tr.events.length, addedKind:tAdded.kind, addedRole:tAdded.role, addedNotes:tAdded.notes.length, nBefore, nAfter:S.proj.tracks.length };
    }
    return { drumSynth, longDrum, addedInfo, beforeReplace, afterReplace, afterMerge, melodyReject, pipeInfo };
  })()`, { timeout: 180000 });
  const ds = out.drumSynth;
  check('专用鼓组识别：kick/snare/hats/crash/tom 均识别', ds.count >= 6 && ds.hasKick && ds.hasSnare && ds.hasHhc && ds.hasHho && ds.hasCrash && ds.hasTom && ds.instrumental === 'drums', JSON.stringify(ds));
  check('4 分钟鼓型识别产出大量鼓点（不是只有几个音）', out.longDrum.count > 500 && out.longDrum.ms < 8000 && out.longDrum.lastT > 200, JSON.stringify(out.longDrum));
  check('鼓组识别导入为鼓组轨（kind/role=drum、鼓音色映射）', out.addedInfo.n1 === out.addedInfo.n0 + 1 && out.addedInfo.kind === 'drum' && out.addedInfo.role === 'drum' && out.addedInfo.notes === ds.count && /鼓组/.test(out.addedInfo.name) && out.addedInfo.pitches.every(p => out.addedInfo.kit.length > 0 && [36,38,39,42,46,45,37,49].includes(p)), JSON.stringify(out.addedInfo));
  check('鼓组识别“替换”=清除旧轨并插入新的识别轨', out.afterReplace.notes === ds.count && out.afterReplace.isNew && out.afterReplace.oldGone && out.afterReplace.tracks === out.addedInfo.n1 && out.afterReplace.kind === 'drum' && /鼓组/.test(out.afterReplace.name), JSON.stringify({afterReplace:out.afterReplace, before:out.beforeReplace, mergedWithOld:out.beforeReplace}));
  check('鼓组识别结果可合并到已有鼓组轨', out.afterMerge.placed === 2 && out.afterMerge.after === out.afterMerge.before + 2 && out.afterMerge.kind === 'drum', JSON.stringify(out.afterMerge));
  check('旋律识别结果不能误写进鼓组轨', /鼓组/.test(out.melodyReject), out.melodyReject);
  if (out.pipeInfo.skipped) console.log('SKIP 管线测试：分离桩服务 8791 未启动');
  else check('分离 drums stem 走专用打击乐识别并导入鼓组轨', out.pipeInfo.mode === 'separate' && out.pipeInfo.instr === 'drums' && out.pipeInfo.role === 'drum' && out.pipeInfo.events > 5 && out.pipeInfo.addedKind === 'drum' && out.pipeInfo.addedRole === 'drum' && out.pipeInfo.addedNotes === out.pipeInfo.events && out.pipeInfo.nAfter === out.pipeInfo.nBefore + 1, JSON.stringify(out.pipeInfo));
  console.log('ERRS', JSON.stringify(errs.slice(0, 8)));
  check('运行期无未捕获异常', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
} finally { await b.close(); }
const bad = results.filter(r => !r.ok).length;
console.log(''); console.log((results.length - bad) + '/' + results.length + ' 通过');
