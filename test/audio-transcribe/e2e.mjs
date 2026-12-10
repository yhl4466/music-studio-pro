// [test/audio-transcribe/e2e.mjs] 真实浏览器端到端测试
// 用法：node test/audio-transcribe/e2e.mjs [baseUrl]
// 前置：静态服务器（仓库根目录），例如 npx serve -p 8099
import { launch } from './cdp.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, 'out');
mkdirSync(OUT, { recursive: true });
const BASE = process.argv[2] || 'http://127.0.0.1:8099';
const FIX = (n) => resolve(here, 'fixtures', n);

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : ''));
  if (!ok) process.exitCode = 1;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --autoplay-policy：无头环境没有真实用户手势，AudioContext 会一直 suspended；
// 真实使用里「点按钮」就是手势，这里用这个开关等价模拟，不影响被测代码。
const b = await launch({ width: 1500, height: 980, extraArgs: ['--autoplay-policy=no-user-gesture-required'] });
try {
  const p = await b.newPage(BASE + '/index.html#demo');
  await p.waitFor("!!document.querySelector('#trackList .tgroup')", { timeout: 25000 });

  // 1. 面板打开
  const opened = await p.eval('(()=>{document.querySelector("#menuBtn").click();var mi=document.querySelector("[data-act=transcribe]");if(!mi)return "no-menu-item";mi.click();return !!document.querySelector(".atp-card")})()');
  check('菜单项存在且能打开识别面板', opened === true, String(opened));
  await sleep(350);
  writeFileSync(join(OUT, '01-panel-open.png'), await p.screenshot());

  // 2. 不支持的格式 / 损坏文件
  await p.send('DOM.enable');
  const doc = await p.send('DOM.getDocument', { depth: 1 });
  const q = await p.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#atpFile' });
  check('面板内有文件输入框', !!q.nodeId, 'nodeId=' + q.nodeId);
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [FIX('notes.txt')] });
  await p.waitFor("document.querySelector('#atpInfo').className.includes('err')", { timeout: 10000 });
  await sleep(200);
  const errInfo = await p.eval('document.querySelector("#atpInfo").textContent');
  check('不支持的扩展名给出明确提示', /不支持/.test(errInfo), errInfo.slice(0, 80));
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [FIX('broken.wav')] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('无法解码')", { timeout: 15000 });
  const errInfo2 = await p.eval('document.querySelector("#atpInfo").textContent');
  check('损坏文件给出"无法解码"提示', /无法解码/.test(errInfo2), errInfo2.slice(0, 90));
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [FIX('melody.wav')] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 20000 });
  const info = await p.eval('document.querySelector("#atpInfo").textContent');
  check('WAV 载入并显示时长/采样率/声道', /时长/.test(info) && /采样率/.test(info) && /声道/.test(info), info);
  await sleep(250);

  // 3. 波形 + 试听
  const waveInfo = await p.eval('(()=>{var c=document.querySelector("#atpWave");var ctx=c.getContext("2d");var d=ctx.getImageData(0,0,c.width,c.height).data;var n=0;for(var i=0;i<d.length;i+=4){if(d[i]>20||d[i+1]>20||d[i+2]>20)n++}return {w:c.width,h:c.height,nonBg:n}})()');
  check('波形有实际绘制内容', waveInfo.nonBg > 500, JSON.stringify(waveInfo));
  // 无头环境没有音频设备，AudioContext 的时钟要等音频服务真正启动后才走。
  // 先让工程走带一下（真实用户点播放也会有这个动作），再测试听同步。
  await p.eval('(async()=>{var E=await import("/js/audio/engine.js");E.togglePlay();await new Promise(r=>setTimeout(r,500));E.stopPlay()})()');
  await p.eval('document.querySelector("#atpPlay").click()');
  await sleep(1400);
  const playState = await p.eval('(()=>({label:document.querySelector("#atpPlay").textContent.trim(),time:document.querySelector("#atpTime").textContent}))()');
  check('试听启动且时间在走', /停止/.test(playState.label) && !/^0:00\.0 /.test(playState.time), JSON.stringify(playState));
  writeFileSync(join(OUT, '02-wave-playing.png'), await p.screenshot());
  await p.eval('document.querySelector("#atpPlay").click()');

  // 4. 识别
  await p.eval('document.querySelector("#atpRun").click()');
  await p.waitFor("!document.querySelector('#atpResSec').hidden", { timeout: 90000 });
  await sleep(300);
  const stat = await p.eval('document.querySelector("#atpStat").textContent');
  const bpmVal = await p.eval('document.querySelector("#atpBpm").value');
  check('识别出音符', /[0-9]+ 个音符/.test(stat), stat);
  check('BPM 合理（100±2）', Math.abs(parseFloat(bpmVal) - 100) <= 2, 'bpm=' + bpmVal);
  check('识别结果画出钢琴卷帘', await p.eval('(()=>{var c=document.querySelector("#atpRoll");var d=c.getContext("2d").getImageData(0,0,c.width,c.height).data;var n=0;for(var i=0;i<d.length;i+=4){if(d[i+3]>0)n++}return n>2000})()'));
  writeFileSync(join(OUT, '03-result.png'), await p.screenshot());

  // 5. 结果编辑：双击加音 + 撤销
  const edit = await p.eval('(()=>{var cv=document.querySelector("#atpRoll");var r=cv.getBoundingClientRect();var before=document.querySelector("#atpStat").textContent;cv.dispatchEvent(new MouseEvent("dblclick",{clientX:r.left+r.width*0.5,clientY:r.top+r.height*0.5,bubbles:true,cancelable:true,view:window}));return {before:before,after:document.querySelector("#atpStat").textContent}})()');
  check('双击可在结果里添加音符', edit.before !== edit.after, JSON.stringify(edit));
  const undo1 = await p.eval('(()=>{var s0=document.querySelector("#atpStat").textContent;document.querySelector("#atpUndo").click();return {s0:s0,s1:document.querySelector("#atpStat").textContent}})()');
  check('结果编辑可撤销', undo1.s0 !== undo1.s1, JSON.stringify(undo1));

  // 6. 导入
  const before = await p.eval('(async()=>{var s=await import("/js/core/state.js");return {tracks:s.proj.tracks.length,steps:s.proj.steps,bpm:s.proj.bpm}})()');
  await p.eval('document.querySelector("#atpImport").click()');
  await p.waitFor("!document.querySelector('.atp-scrim')", { timeout: 8000 });
  await sleep(600);
  const after = await p.eval('(async()=>{var s=await import("/js/core/state.js");var proj=s.proj;var t=proj.tracks[proj.tracks.length-1];var pn=0,pcn=0;if(t){for(var i=0;i<t.pat.length;i++)for(var j=0;j<t.pat[i].length;j++)if(t.pat[i][j]>0)pn++;pcn=(t.prec||[]).length}return {tracks:proj.tracks.length,steps:proj.steps,bpm:proj.bpm,dom:document.querySelectorAll("#trackList .tgroup").length,name:t&&t.name,rows:t&&t.rows,keyOct:t&&t.keyOct,shift:t&&t.shift,patNotes:pn,precNotes:pcn}})()');
  check('导入后多出一条音轨', after.tracks === before.tracks + 1, JSON.stringify({ before, after }));
  check('导入的音轨写入了音符', (after.patNotes + after.precNotes) > 0, 'pat=' + after.patNotes + ' prec=' + after.precNotes);
  check('导入音轨出现在时间线 DOM', after.dom === after.tracks, 'dom=' + after.dom + ' tracks=' + after.tracks);
  check('音域/八度已按识别结果规划', after.rows >= 15 && after.shift === 0 && after.keyOct >= 1, JSON.stringify({rows:after.rows,keyOct:after.keyOct}));
  check('BPM 已应用到工程', Math.abs(after.bpm - 100) <= 2, 'bpm=' + after.bpm);
  const pitches = await p.eval('(async()=>{var s=await import("/js/core/state.js");var st=await import("/js/core/state.js");var t=s.proj.tracks[s.proj.tracks.length-1];var out=[];for(var i=0;i<t.pat.length;i++){for(var r=0;r<t.pat[i].length;r++){if(t.pat[i][r]>0){var m=st.rowMidi(t,r);if(out.length===0||out[out.length-1]!==m)out.push(m)}}}return out})()');
  const expectedPitches = [60, 64, 67, 72, 71, 67, 64, 60, 69];
  check('导入后的音高序列与源旋律一致', JSON.stringify(pitches) === JSON.stringify(expectedPitches), JSON.stringify(pitches) + ' vs ' + JSON.stringify(expectedPitches));
  writeFileSync(join(OUT, '04-timeline-imported.png'), await p.screenshot());

  // 7. 撤销 / 重做
  const undoImport = await p.eval('(async()=>{var s=await import("/js/core/state.js");var P=await import("/js/io/project.js");var n0=s.proj.tracks.length;P.doUndo();await new Promise(r=>setTimeout(r,150));return {n0:n0,n1:s.proj.tracks.length}})()');
  check('导入可被 Ctrl+Z 撤销', undoImport.n1 === before.tracks, JSON.stringify(undoImport));
  await p.eval('(async()=>{var P=await import("/js/io/project.js");P.doRedo()})()');
  await sleep(250);

  // 8. 保存 + MIDI 往返
  const save = await p.eval('(async()=>{var P=await import("/js/io/project.js");var json=P.serializeProject();var d=JSON.parse(json);var has=d.tracks.some(function(t){return /音频识别/.test(t.name||"")});return {bytes:json.length,has:has,tracks:d.tracks.length}})()');
  check('工程序列化包含识别音轨', save.has, JSON.stringify(save));
  const midi = await p.eval('(async()=>{' +
    'var s=await import("/js/core/state.js");var M=await import("/js/io/midi.js");var E=await import("/js/audio/engine.js");var N=await import("/js/io/noteconvert.js");' +
    'E.rebuildEvents();var stepT=120;var merged=[];' +
    's.proj.tracks.forEach(function(t,ti){M.notesOfTrack(t,ti,stepT).forEach(function(n){merged.push(n)})});' +
    'merged.sort(function(a,b){return a[0]-b[0]});' +
    'function toMidi(evs){var data=[];var last=0;for(var k=0;k<evs.length;k++){var ev=evs[k];var dt=Math.max(0,ev[0]-last);last=ev[0];M.pushVLQ(data,dt);data.push((ev[2]===90?0x90:0x80),ev[1],ev[3])}data.push(0,0xff,0x2f,0);return M.buildMidi([data])}' +
    'var bytes=toMidi(merged);var parsed=M.parseMidi(bytes);' +
    // 单独验证"识别结果 → 轨 → MIDI → 再解析"的音高往返（用 prec，不依赖工程事件表）
    'var notes=[{midi:60,start:0.02,dur:0.14,vel:0.9},{midi:64,start:0.17,dur:0.14,vel:0.8},{midi:67,start:0.32,dur:0.28,vel:0.8}];' +
    'var built=N.buildTrackFromNotes(notes,{bpm:100,steps:32,role:"lead",quantize:false});' +
    'var evs2=M.notesOfTrack(built.track,99,stepT);' +
    'var p2=M.parseMidi(toMidi(evs2));var runs2=M.noteRuns(p2.events);' +
    'var pitches=runs2.map(function(r){return r.note}).sort(function(a,b){return a-b});' +
    'return {events:parsed.events.length,merged:merged.length,roundtripPitches:pitches,builtPrec:built.track.prec.length}' +
  '})()', { timeout: 60000 });
  check('整曲 MIDI 事件全部可被重新解析', midi.events === midi.merged && midi.events > 0, JSON.stringify({ events: midi.events, merged: midi.merged }));
  check('识别结果→音轨→MIDI→解析，音高一致', JSON.stringify(midi.roundtripPitches) === JSON.stringify([60, 64, 67]), JSON.stringify(midi));

  // 9. 原有播放仍正常
  const legacy = await p.eval('(async()=>{var E=await import("/js/audio/engine.js");E.togglePlay();await new Promise(r=>setTimeout(r,1000));var st={playing:E.Play.playing,step:E.Play.step};E.stopPlay();return st})()');
  check('导入后工程仍可播放（播放头在走）', legacy.playing === true && legacy.step > 0, JSON.stringify(legacy));
  await sleep(250);
  writeFileSync(join(OUT, '05-after-play.png'), await p.screenshot());

  // 10. 其它格式（UI 路径）：MP3 / FLAC / M4A 都能载入并识别
  for (const fmt of ['mp3', 'flac', 'm4a']) {
    await p.eval('(()=>{document.querySelector("#menuBtn").click();var mi=document.querySelector("[data-act=transcribe]");mi.click()})()');
    await p.waitFor('!!document.querySelector(".atp-card")', { timeout: 5000 });
    const doc2 = await p.send('DOM.getDocument', { depth: 1 });
    const q2 = await p.send('DOM.querySelector', { nodeId: doc2.root.nodeId, selector: '#atpFile' });
    await p.send('DOM.setFileInputFiles', { nodeId: q2.nodeId, files: [FIX('melody.' + fmt)] });
    await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 20000 });
    await p.eval('document.querySelector("#atpRun").click()');
    await p.waitFor("!document.querySelector('#atpResSec').hidden", { timeout: 90000 });
    const st2 = await p.eval('document.querySelector("#atpStat").textContent');
    check('.' + fmt + ' 可载入并识别出 9 个音符', /9 个音符/.test(st2), st2);
    await p.eval('document.querySelector("#atpClose").click()');
    await sleep(400);
  }
} finally {
  await b.close();
}
const bad = results.filter(r => !r.ok).length;
console.log('');
console.log((results.length - bad) + '/' + results.length + ' 通过');
if (bad) process.exitCode = 1;