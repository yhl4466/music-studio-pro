// [test/ai/engine-check.mjs] AI 基础层单元/集成测试（模拟适配器；不是真实模型效果测试）
// 前置：node test/audio-transcribe/serve.mjs 8098
import { launch } from '../audio-transcribe/cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const results = [];
function check(name, ok, detail){ results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : '')); if (!ok) process.exitCode = 1; }
const b = await launch({ width: 1200, height: 800 });
let p;
try {
  p = await b.newPage(BASE + '/index.html#demo');
  await p.send('Runtime.enable');
  const errs = [];
  p.conn.on('Runtime.exceptionThrown', d => errs.push(String(d.exceptionDetails.exception && d.exceptionDetails.exception.description || d.exceptionDetails.text).slice(0, 400)));
  await p.waitFor('!!window.__bootOk', { timeout: 30000 });
  const out = await p.eval(`(async()=>{
    const E = await import('/js/transcribe/eventir.js');
    const M = await import('/js/transcribe/musicir.js');
    const PIPE = await import('/js/transcribe/pipeline.js');
    const G = await import('/js/ai/generation-request.js');
    const EV = await import('/js/ai/evaluate.js');
    const AI = await import('/js/ai/index.js');
    const D = await import('/js/core/daw-state.js');
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const R = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
    /* ---- 1. Event IR v2 兼容与校验 ---- */
    const v1 = { version: 1, timeUnit: 'seconds', duration: 3, source: { backend: 'legacy' }, tracks: [{ id: 't', name: 'T', instrument: 'piano', events: [{ type: 'note', onset: 0, offset: 0.5, pitch: 60, velocity: 90, confidence: 0.9 }] }] };
    const up = E.normalizeIR(JSON.parse(JSON.stringify(v1)));
    const ext = E.createEventIR({
      duration: 2, timeMap: { bpm: 120, meterN: 4, meterD: 4, beats: [0, 0.5] }, key: { tonic: 'C', mode: 'major' },
      sections: [{ label: 'A', start: 0, end: 2 }], chords: [{ start: 0, end: 1, root: 'C', quality: 'maj' }], provenance: { source: 'unit' },
      source: { backend: 'unit' }, tracks: [{ id: 'a', name: 'Lead', instrument: 'synth', role: 'lead', kind: 'mel', sourceRole: 'unit', source: { backend: 'unit' }, events: [{ type: 'note', onset: 0, offset: 0.5, pitch: 60, velocity: 90, confidence: 0.8, instrument: 'synth', source: { x: 1 } }] }]
    });
    const bad = E.validateIR(Object.assign(E.createEventIR({ duration: 1, tracks: [{ id: 'x', name: 'X', instrument: 'piano', events: [] }] }), { timeUnit: 'ms', version: 9 }));
    const extRound = E.parseIR(E.serializeIR(ext));
    const eventIR = { v1Version: up.version, v1Validate: E.validateIR(up).ok, v1Pitch: up.tracks[0].events[0].pitch,
      version: ext.version, validate: E.validateIR(ext), trackRole: ext.tracks[0].role, trackSourceRole: ext.tracks[0].sourceRole,
      eventInstrument: ext.tracks[0].events[0].instrument, key: ext.key, sections: ext.sections.length, chords: ext.chords.length,
      roundRole: extRound.tracks[0].role, roundKey: extRound.key && extRound.key.tonic, roundSection: extRound.sections && extRound.sections.length,
      badOk: bad.ok, badErrors: bad.errors.length };
    /* ---- 2. 识别结果管线 buildMergedIR 也输出 v2/保留角色与来源 ---- */
    const merged = PIPE.buildMergedIR([{ id: 'drums', name: '鼓组', instrument: 'drums', stats: { notes: 1 }, ir: E.createEventIR({ duration: 1, tracks: [{ id: 'd', name: 'Drums', instrument: 'drums', events: [{ onset: 0, offset: .1, pitch: 36 }] }] }) }], { roles: { drums: 'drum' }, timeMap: { bpm: 120, meterN: 4, meterD: 4, beats: [] }, duration: 1 });
    const pipeInfo = { version: merged.version, role: merged.tracks[0].role, sourceRole: merged.tracks[0].sourceRole, valid: E.validateIR(merged).ok, stemSource: merged.tracks[0].source && merged.tracks[0].source.stem };
    /* ---- 3. 工程 <-> Event IR 转换 ---- */
    const proj = D.blankDawProject(); proj.name = 'unit'; proj.bpm = 120; proj.duration = 3; proj.key = 'C'; proj.mode = 'major';
    const t1 = D.newDawTrack('mel', 'lead', { name: 'Lead' }); t1.notes.push(D.newNote({ start: .5, dur: .4, pitch: 60, vel: .8 }), D.newNote({ start: 1, dur: .2, pitch: 64, vel: .5 }));
    const t2 = D.newDawTrack('drum', 'drum', { name: 'Drums' }); t2.notes.push(D.newNote({ start: 1.2, dur: .1, pitch: 38, vel: .9 }));
    proj.tracks = [t1, t2];
    const pIR = M.projectToIR(proj);
    const rp = M.irToProject(pIR, { name: 'Round' });
    const music = { version: pIR.version, valid: E.validateIR(pIR).ok, tracks: pIR.tracks.length, events: pIR.tracks.map(x => x.events.length), instruments: pIR.tracks.map(x => x.instrument), roles: pIR.tracks.map(x => x.role), kinds: pIR.tracks.map(x => x.kind),
      roundTracks: rp.tracks.length, roundKinds: rp.tracks.map(x => x.kind), roundNotes: rp.tracks.map(x => x.notes.length), roundDrumPitch: rp.tracks[1].notes[0].pitch, roundStart: rp.tracks[0].notes[0].start, roundVel: rp.tracks[0].notes[0].vel, roundKey: rp.key, roundMode: rp.mode, roundBpm: rp.bpm } ;
    /* ---- 4. 生成请求 ---- */
    const req = G.buildGenerationRequest({ prompt: 'A calm lo-fi track in C minor at 90 BPM with piano, bass and drums, 4/4', controls: { bpm: 120, instruments: ['Piano', 'synth'] } });
    const reqZh = G.buildGenerationRequest({ prompt: '一首 128 BPM 的 C 大调钢琴曲，加入弦乐，4/4 拍' });
    const genReq = { prompt: req.prompt, hints: req.hints, controls: req.controls, constraints: req.constraints, zhHints: reqZh.hints, zhControls: reqZh.controls };
    /* ---- 5. 识别评测 ---- */
    const ref = E.createEventIR({ duration: 4, tracks: [{ id: 'r1', name: 'Piano', instrument: 'piano', events: [{ onset: 0, offset: .5, pitch: 60, velocity: 90, confidence: 1 }, { onset: 1, offset: 1.5, pitch: 64, velocity: 80, confidence: 1 }] }, { id: 'r2', name: 'Bass', instrument: 'bass', events: [{ onset: 0, offset: 1, pitch: 36, velocity: 90, confidence: 1 }] }] });
    const est = E.createEventIR({ duration: 4, tracks: [{ id: 'e1', name: 'Piano', instrument: 'piano', events: [{ onset: .02, offset: .52, pitch: 60, velocity: 90, confidence: .9 }, { onset: 2, offset: 2.5, pitch: 67, velocity: 80, confidence: .7 }] }, { id: 'e2', name: 'Bass', instrument: 'guitar', events: [{ onset: .03, offset: 1, pitch: 36, velocity: 90, confidence: .9 }] }] });
    const trEval = EV.evaluateTranscription(ref, est);
    const trFlat = EV.flattenIRNotes(ref).length;
    /* ---- 6. 生成结构评测 ---- */
    const gen = E.createEventIR({ duration: 8, timeMap: { bpm: 120, meterN: 4, meterD: 4, beats: [] }, key: { tonic: 'C', mode: 'major' }, sections: [{ label: 'A', start: 0, end: 8 }], tracks: [{ id: 'p', name: 'Piano', instrument: 'piano', events: [{ onset: 0, offset: 1, pitch: 60, velocity: 80, confidence: .9 }, { onset: 0, offset: 1, pitch: 64, velocity: 80, confidence: .9 }, { onset: 0, offset: 1, pitch: 67, velocity: 80, confidence: .9 }, { onset: 2, offset: 3, pitch: 62, velocity: 80, confidence: .9 }] }, { id: 'b', name: 'Bass', instrument: 'bass', events: [{ onset: 1, offset: 2, pitch: 36, velocity: 80, confidence: .9 }] }] });
    const genEval = EV.evaluateGeneration(gen, { bpm: 120, key: 'C', mode: 'major', meterN: 4, meterD: 4, instruments: ['piano', 'bass'], durationSec: 8 });
    /* ---- 7. Manager：注册/队列/取消/LRU/事件 ---- */
    let recLoad = 0, recUnload = 0, recCancel = 0, active = 0, maxActive = 0;
    const fakeRec = { id: 'fake-rec', kind: 'recognition', label: 'Fake Rec', version: '1', memoryMB: 100, create: () => ({
      async probe(){ return { available: true, backend: 'fake', device: 'cpu' }; },
      async load(){ recLoad++; return { modelVersion: 'fake-1' }; },
      async unload(){ recUnload++; },
      async run(task, ctx){ active++; maxActive = Math.max(maxActive, active); try { const n = task.steps || 2; for (let i = 0; i < n; i++){ if (ctx.shouldCancel && ctx.shouldCancel()){ const e = new Error('cancelled'); e.code = 'cancelled'; throw e; } ctx.onProgress((i + 1) / (n + 1), { label: 'step' + i }); await sleep(task.ms || 20); } if (task.fail) throw new Error('boom'); return { ok: true, name: task.name }; } finally { active--; } },
      cancel(){ recCancel++; }
    }) };
    let genLoad = 0, genUnload = 0;
    const fakeGen = { id: 'fake-gen', kind: 'generation', label: 'Fake Gen', version: '1', memoryMB: 200, create: () => ({
      async load(){ genLoad++; await sleep(10); return { modelVersion: 'g1' }; }, async unload(){ genUnload++; },
      async run(task, ctx){ for (let i = 0; i < 2; i++){ ctx.onProgress((i + 1) / 2, { label: 'gen' }); await sleep(10); } return { generated: task.prompt || '' }; }, cancel(){}
    }) };
    const mgr = new AI.AiEngineManager({ maxLoaded: 1, maxMemoryMB: 250 });
    const evs = []; for (const ev of ['task.queued', 'task.started', 'task.finished', 'engine.loaded', 'engine.unloaded']) mgr.on(ev, x => evs.push(ev + ':' + (x.taskId || x.id)));
    mgr.register(fakeRec).register(fakeGen);
    const probe = await mgr.probe('fake-rec');
    const r1 = mgr.run('fake-rec', { name: 'one', steps: 2, ms: 25 });
    const r2 = mgr.run('fake-rec', { name: 'two', steps: 2, ms: 25 });
    const before = { p2: mgr.getTask(r2.taskId).state, active: maxActive };
    const res1 = await r1.promise; const res2 = await r2.promise;
    const queue = { res1, res2, maxActive, state1: mgr.getTask(r1.taskId).state, state2: mgr.getTask(r2.taskId).state };
    const c1 = mgr.run('fake-rec', { name: 'cancel-me', steps: 10, ms: 40 });
    await sleep(25);
    c1.cancel();
    let cancelCode = '', cancelState = '';
    try { await c1.promise; } catch (e) { cancelCode = e.code; cancelState = mgr.getTask(c1.taskId).state; }
    const gr = mgr.run('fake-gen', { prompt: 'hello' }); const grRes = await gr.promise;
    const lru = { recStatus: mgr.getStatus('fake-rec').status, genStatus: mgr.getStatus('fake-gen').status, recUnload, genLoad, genUnload, grRes };
    const mgrInfo = { ids: mgr.list().map(x => x.id + ':' + x.kind), probe, before, queue, cancelCode, cancelState, lru, recLoad, evs: evs.length, recCancel };
    /* ---- 8. HTTP 适配器（fake fetch，协议级集成；不是真实模型） ---- */
    const fakeIR = E.createEventIR({ duration: 1, source: { backend: 'stub-ai' }, tracks: [{ id: 's', name: 'Stub', instrument: 'piano', events: [{ onset: .1, offset: .4, pitch: 60, velocity: 90, confidence: .8 }] }] });
    const calls = [];
    const fakeFetch = async (url, init) => {
      init = init || {}; calls.push({ url: String(url), method: init.method || 'GET', body: init.body });
      const u = String(url);
      if (u.endsWith('/health')) return R({ ok: true, engine: 'stub-ai', models: [{ id: 'yourmt3plus', loaded: false, device: 'cpu' }, { id: 'text2midi', loaded: false, device: 'cpu' }] });
      if (u.includes('/models/') && u.endsWith('/load')) return R({ ok: true, modelVersion: 'stub-1', bytes: 123, device: 'cpu' });
      if (u.includes('/models/') && u.endsWith('/unload')) return R({ ok: true });
      if (u.endsWith('/v1/tasks') && (init.method || 'GET') === 'POST') {
        if (init.body instanceof FormData) return R({ taskId: 'stub-rec-task' });
        return R({ taskId: 'stub-gen-task' });
      }
      if (u.endsWith('/v1/tasks/stub-rec-task') || u.endsWith('/v1/tasks/stub-gen-task')) return R({ state: 'done', progress: 1, result: fakeIR });
      if (u.endsWith('/cancel')) return R({ ok: true });
      return R({ error: 'not found' }, 404);
    };
    const mt3 = new AI.Mt3Adapter({ baseUrl: 'http://fake-ai.local', fetchImpl: fakeFetch, pollMs: 30 });
    const mProbe = await mt3.probe(); const mLoad = await mt3.load();
    const mIR = await mt3.run({ samples: new Float32Array(100), sampleRate: 22050 }, { taskId: 'mgr-mt3', onProgress: () => {} });
    const mt3Info = { probe: mProbe, load: mLoad, irVersion: mIR.version, irNotes: mIR.tracks[0].events.length, valid: E.validateIR(mIR).ok };
    const t2m = new AI.Text2MidiAdapter({ baseUrl: 'http://fake-ai.local', fetchImpl: fakeFetch, pollMs: 30 });
    const tProbe = await t2m.probe(); const tLoad = await t2m.load();
    const tIR = await t2m.run({ prompt: 'C major 100 BPM piano', controls: { bpm: 110 } }, { taskId: 'mgr-t2m' });
    const postBodies = calls.filter(c => c.method === 'POST' && c.url.endsWith('/v1/tasks')).map(c => typeof c.body === 'string' ? JSON.parse(c.body) : (c.body instanceof FormData ? { type: c.body.get('type'), model: c.body.get('model'), hasAudio: !!c.body.get('audio') } : null));
    const adapterInfo = { tProbe, tLoad, irVersion: tIR.version, valid: E.validateIR(tIR).ok, postBodies };
    /* ---- 9. 默认引擎注册（不加载模型、不发网络请求） ---- */
    const dm = AI.createDefaultAiEngineManager();
    const defaults = { ids: dm.list().map(x => x.id), kinds: dm.list().map(x => x.kind), statuses: dm.list().map(x => x.status) };
    return { eventIR, pipeInfo, music, genReq, trEval, trFlat, genEval, mgrInfo, mt3Info, adapterInfo, defaults };
  })()`, { timeout: 180000 });
  const e = out.eventIR;
  check('Event IR v1 兼容升级到 v2 + 非破坏校验', e.v1Version === 2 && e.v1Validate && e.v1Pitch === 60 && e.version === 2 && e.validate.ok, JSON.stringify(e));
  check('Event IR 扩展字段：track role/sourceRole、event instrument/source、key/sections/chords', e.trackRole === 'lead' && e.trackSourceRole === 'unit' && e.eventInstrument === 'synth' && e.key && e.key.tonic === 'C' && e.sections === 1 && e.chords === 1 && e.roundRole === 'lead' && e.roundKey === 'C' && e.roundSection === 1, JSON.stringify(e));
  check('Event IR 校验能报告非法版本/时间单位', !e.badOk && e.badErrors >= 2, JSON.stringify({ ok: e.badOk, errors: e.badErrors }));
  check('识别管线 buildMergedIR 输出 v2 并保留 role/sourceRole/stem 来源', out.pipeInfo.version === 2 && out.pipeInfo.role === 'drum' && out.pipeInfo.sourceRole === 'drums' && out.pipeInfo.valid && out.pipeInfo.stemSource === 'drums', JSON.stringify(out.pipeInfo));
  const mm = out.music;
  check('工程 → Event IR → 工程 转换保留轨道/角色/音符/鼓组映射', mm.version === 2 && mm.valid && mm.tracks === 2 && mm.events.join(',') === '2,1' && mm.instruments.join(',') === 'synth,drums' && mm.roundTracks === 2 && mm.roundKinds.join(',') === 'mel,drum' && mm.roundNotes.join(',') === '2,1' && mm.roundDrumPitch === 38 && Math.abs(mm.roundStart - .5) < 1e-9 && Math.abs(mm.roundVel - .8) < 0.01 && mm.roundKey === 'C' && mm.roundMode === 'major', JSON.stringify(mm));
  const gq = out.genReq;
  check('生成请求：提示词线索与显式 controls 合并/覆盖', gq.hints.bpm === 90 && gq.hints.key === 'C' && gq.hints.mode === 'minor' && gq.hints.meterN === 4 && gq.hints.meterD === 4 && gq.hints.style === 'lofi' && gq.controls.bpm === 120 && gq.controls.instruments.join(',') === 'piano,synth' && gq.constraints.bpm === 120 && gq.zhHints.bpm === 128 && gq.zhHints.key === 'C' && gq.zhHints.mode === 'major' && gq.zhControls.instruments.includes('piano') && gq.zhControls.instruments.includes('strings'), JSON.stringify(gq));
  const te = out.trEval;
  check('识别评测：Note P/R/F1、音高准确率、起止误差、乐器准确率/混淆', te.refCount === 3 && te.estCount === 3 && te.matched === 2 && Math.abs(te.precision - 0.667) < 0.002 && Math.abs(te.recall - 0.667) < 0.002 && te.f1 > 0.66 && te.pitchAccuracy === 1 && te.onsetErrorMs != null && te.instrumentAccuracy === 0.5 && te.perInstrument.bass && te.perInstrument.piano, JSON.stringify(te));
  const ge = out.genEval;
  check('生成结构评测：合法/多轨/速度调性拍号/乐器覆盖/时长/和弦', ge.valid && ge.checks.multiTrack && ge.checks.tempoMatch && ge.checks.keyMatch && ge.checks.meterMatch && ge.checks.instrumentCoverage === 1 && ge.checks.chordRatio > 0 && ge.checks.durationMatch && ge.checks.styleMatch === null && ge.objectiveChecks.score === 1, JSON.stringify(ge.checks));
  const mg = out.mgrInfo;
  check('AI Engine Manager：探测/队列串行/进度事件/状态', mg.probe.available && mg.queue.maxActive === 1 && mg.queue.res1.name === 'one' && mg.queue.res2.name === 'two' && mg.queue.state1 === 'completed' && mg.queue.state2 === 'completed' && mg.before.p2 === 'queued' && mg.evs >= 6, JSON.stringify({ probe: mg.probe, queue: mg.queue, before: mg.before, evs: mg.evs }));
  check('AI Engine Manager：取消排队/运行任务并返回 cancelled', mg.cancelCode === 'cancelled' && mg.cancelState === 'cancelled' && mg.recCancel >= 1, JSON.stringify({ code: mg.cancelCode, state: mg.cancelState, recCancel: mg.recCancel }));
  check('AI Engine Manager：内存/数量预算触发 LRU 卸载', mg.lru.genStatus === 'ready' && mg.lru.recStatus === 'not_loaded' && mg.lru.recUnload >= 1 && mg.lru.genLoad === 1 && mg.lru.grRes.generated === 'hello', JSON.stringify(mg.lru));
  check('HTTP 适配器协议（模拟 fetch）：MT3 识别/Text2midi 生成/FormData 与 JSON', out.mt3Info.probe.available && out.mt3Info.load.modelVersion === 'stub-1' && out.mt3Info.irVersion === 2 && out.mt3Info.irNotes === 1 && out.mt3Info.valid && out.adapterInfo.valid && out.adapterInfo.postBodies.some(b => b && b.type === 'transcribe' && b.model === 'yourmt3plus' && b.hasAudio) && out.adapterInfo.postBodies.some(b => b && b.type === 'generate' && b.model === 'text2midi'), JSON.stringify({ mt3: out.mt3Info, adapters: out.adapterInfo }));
  check('默认 AI 引擎注册：basic-pitch / mt3 / text2midi，初始不加载', out.defaults.ids.join(',') === 'basic-pitch,mt3,text2midi' && out.defaults.kinds.join(',') === 'recognition,recognition,generation' && out.defaults.statuses.every(s => s === 'not_loaded'), JSON.stringify(out.defaults));
  console.log('ERRS', JSON.stringify(errs.slice(0, 8)));
  check('运行期无未捕获异常', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
} finally { await b.close(); }
const bad = results.filter(r => !r.ok).length;
console.log(''); console.log((results.length - bad) + '/' + results.length + ' 通过');
