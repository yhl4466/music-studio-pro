// [test/audio-transcribe/extra-check.mjs] 边界情况测试
// 覆盖：跨 3 八度旋律的音域规划、导入时自动扩展曲长（不破坏其它轨）、
//       静音音频的提示、结果"试听音符"、不量化（prec）导入路径。
import { launch } from './cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8099';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : ''));
  if (!ok) process.exitCode = 1;
}
const b = await launch({ width: 1500, height: 980, extraArgs: ['--autoplay-policy=no-user-gesture-required'] });
try {
  const p = await b.newPage(BASE + '/index.html#demo');
  await p.waitFor("!!document.querySelector('#trackList .tgroup')", { timeout: 25000 });

  // 1. 跨 3 八度旋律：识别 + 导入音高必须完全一致
  const wide = await p.eval('(async()=>{' +
    'var T=await import("/js/audio/transcribe/index.js");' +
    'var N=await import("/js/io/noteconvert.js");' +
    'var blob=await (await fetch("/test/audio-transcribe/fixtures/wide.wav")).blob();' +
    'var dec=await T.decodeAudioFile(new File([blob],"wide.wav"));' +
    'var job=T.startAnalysis(dec,{},{});var res=await job.promise;' +
    'var pitches=res.notes.map(function(n){return n.midi});' +
    'var built=N.buildTrackFromNotes(res.notes,{bpm:res.tempo.bpm||100,steps:64,role:"lead"});' +
    'var mapped=[];var t=built.track;' +
    'var st=await import("/js/core/state.js");' +
    'for(var i=0;i<t.pat.length;i++){for(var r=0;r<t.pat[i].length;r++){if(t.pat[i][r]>0){var m=st.rowMidi(t,r);if(mapped.length===0||mapped[mapped.length-1]!==m)mapped.push(m)}}}' +
    'return {pitches:pitches,mapped:mapped,rows:built.range.rows,keyOct:built.range.keyOct,placed:built.placed}' +
  '})()', { timeout: 90000 });
  const expectWide = [48, 52, 55, 60, 64, 67, 72, 76, 79, 84];
  check('跨 3 八度旋律识别音高正确', JSON.stringify(wide.pitches) === JSON.stringify(expectWide), JSON.stringify(wide.pitches));
  check('导入后音高逐一对应（无丢音/错八度）', JSON.stringify(wide.mapped) === JSON.stringify(expectWide), JSON.stringify(wide.mapped));
  check('自动规划出 3 个八度的音域', wide.rows >= 22, JSON.stringify({ rows: wide.rows, keyOct: wide.keyOct }));

  // 2. 导入更长的旋律：扩展曲长 + 其它轨数据不丢
  const longImp = await p.eval('(async()=>{' +
    'var s=await import("/js/core/state.js");var P=await import("/js/io/project.js");var N=await import("/js/io/noteconvert.js");' +
    'var proj=s.proj;var b0={steps:proj.steps,tracks:proj.tracks.length,kick:proj.tracks[0].pat[0][0],lens:proj.tracks.map(function(t){return t.pat.length})};' +
    'var r=N.importTranscribedNotes([{midi:60,start:9,dur:0.4,vel:0.8},{midi:64,start:9.5,dur:0.4,vel:0.8}],{bpm:100,applyBpm:false,role:"lead",quantize:true,gridSteps:1});' +
    'var a1={steps:proj.steps,tracks:proj.tracks.length,kick:proj.tracks[0].pat[0][0],lens:proj.tracks.map(function(t){return t.pat.length}),placed:r.placed};' +
    'P.doUndo();await new Promise(function(res){setTimeout(res,120)});' +
    // 注意：applyProjectData 会 setProj 换掉对象，必须重新读 s.proj（不能复用上面的局部 proj）
    'var a2={steps:s.proj.steps,tracks:s.proj.tracks.length};' +
    'return {b0:b0,a1:a1,a2:a2}' +
  '})()', { timeout: 60000 });
  check('长旋律导入会自动扩展曲长', longImp.a1.steps > longImp.b0.steps, JSON.stringify({ before: longImp.b0.steps, after: longImp.a1.steps }));
  check('扩展后所有音轨列数一致（原有数据未丢）',
    longImp.a1.lens.every((n) => n === longImp.a1.steps) && longImp.a1.kick === longImp.b0.kick,
    JSON.stringify({ lens: longImp.a1.lens, steps: longImp.a1.steps, kick: [longImp.b0.kick, longImp.a1.kick] }));
  check('曲长变更可撤销', longImp.a2.steps === longImp.b0.steps && longImp.a2.tracks === longImp.b0.tracks, JSON.stringify(longImp.a2));

  // 3. 不量化（保留原始时间）→ 走 prec
  const rawImp = await p.eval('(async()=>{' +
    'var N=await import("/js/io/noteconvert.js");' +
    'var built=N.buildTrackFromNotes([{midi:62,start:0.037,dur:0.113,vel:0.8},{midi:65,start:0.183,dur:0.152,vel:0.7}],{bpm:100,steps:32,quantize:false});' +
    'return {prec:built.track.prec.length,pat:built.track.pat.reduce(function(a,c){return a+c.filter(function(v){return v>0}).length},0),gridNotes:built.gridNotes}' +
  '})()', { timeout: 30000 });
  check('关闭量化时保留原始时间（写 prec 而非网格）', rawImp.prec === 2 && rawImp.pat === 0, JSON.stringify(rawImp));

  // 4. 静音音频：0 音符 + 明确提示 + 禁用导入
  await p.eval('(()=>{document.querySelector("#menuBtn").click();document.querySelector("[data-act=transcribe]").click()})()');
  await p.waitFor('!!document.querySelector(".atp-card")', { timeout: 5000 });
  await p.send('DOM.enable');
  const doc = await p.send('DOM.getDocument', { depth: 1 });
  const q = await p.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#atpFile' });
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [process.cwd() + '/test/audio-transcribe/fixtures/silence.wav'] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 20000 });
  await p.eval('document.querySelector("#atpRun").click()');
  await p.waitFor("!document.querySelector('#atpResSec').hidden", { timeout: 60000 });
  await sleep(300);
  const silent = await p.eval('(()=>({status:document.querySelector("#atpStatus").textContent,disabled:document.querySelector("#atpImport").disabled,stat:document.querySelector("#atpStat").textContent}))()');
  check('静音音频给出"没有识别到旋律"的提示', /没有识别到旋律/.test(silent.status), JSON.stringify(silent));
  check('没有音符时禁用"导入"按钮', silent.disabled === true, JSON.stringify(silent));

  // 5. 正常音频下的"试听音符"按钮
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [process.cwd() + '/test/audio-transcribe/fixtures/melody.wav'] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 20000 });
  await p.eval('document.querySelector("#atpRun").click()');
  await p.waitFor("!document.querySelector('#atpResSec').hidden", { timeout: 60000 });
  await sleep(200);
  const preview = await p.eval('(()=>{document.querySelector("#atpPlayNotes").click();return {label:document.querySelector("#atpPlayNotes").textContent.trim()}})()');
  await sleep(600);
  check('"试听音符"进入播放态', /停止试听/.test(preview.label), JSON.stringify(preview));
  await p.eval('document.querySelector("#atpPlayNotes").click()');
  await sleep(200);
  const preview2 = await p.eval('document.querySelector("#atpPlayNotes").textContent.trim()');
  check('"试听音符"可停止', /试听音符/.test(preview2), preview2);
  await p.eval('document.querySelector("#atpClose").click()');
  await sleep(400);
  const closed = await p.eval('!document.querySelector(".atp-scrim")');
  check('面板可正常关闭（无残留 DOM）', closed === true);
} finally {
  await b.close();
}
const bad = results.filter(r => !r.ok).length;
console.log('');
console.log((results.length - bad) + '/' + results.length + ' 通过');
if (bad) process.exitCode = 1;