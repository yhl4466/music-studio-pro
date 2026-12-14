// [test/audio-transcribe/e2e.mjs] 端到端：Basic Pitch 复音转录 → 编辑 → 导入 → 保存/MIDI/撤销
// 前置：node test/audio-transcribe/serve.mjs 8098
import { launch } from './cdp.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, 'out');
mkdirSync(OUT, { recursive: true });
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const FIX = (n) => resolve(here, 'fixtures', n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail });
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : ''));
  if (!ok) process.exitCode = 1;
}

const b = await launch({ width: 1500, height: 980, extraArgs: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
try {
  const p = await b.newPage(BASE + '/index.html#demo');
  await p.waitFor("!!window.__bootOk && !!document.getElementById('dawCanvas')", { timeout: 30000 });
  await sleep(500);

  /* 1. 打开面板 */
  const opened = await p.eval('(()=>{document.querySelector("#menuBtn").click();var mi=document.querySelector("[data-act=transcribe]");if(!mi)return "no-menu";mi.click();return !!document.querySelector(".atp-card")})()');
  check('菜单可打开识别面板', opened === true, String(opened));
  await sleep(350);

  /* 2. 错误格式 */
  await p.send('DOM.enable');
  const doc = await p.send('DOM.getDocument', { depth: 1 });
  const q = await p.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#atpFile' });
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [FIX('notes.txt')] });
  await p.waitFor("document.querySelector('#atpInfo').className.includes('err')", { timeout: 10000 });
  check('不支持的扩展名有明确提示', /不支持/.test(await p.eval('document.querySelector("#atpInfo").textContent')));
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [FIX('broken.wav')] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('无法解码')", { timeout: 30000 });
  check('损坏文件给出"无法解码"', true);

  /* 3. 载入复音 WAV */
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [FIX('chords.wav')] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 20000 });
  const info = await p.eval('document.querySelector("#atpInfo").textContent');
  check('WAV 载入并显示时长/采样率/声道/重采样', /时长/.test(info) && /22050/.test(info), info);
  const painted = await p.eval('(()=>{var c=document.querySelector("#atpWave");var d=c.getContext("2d").getImageData(0,0,c.width,c.height).data;var n=0;for(var i=0;i<d.length;i+=4)if(d[i+3]>0)n++;return n})()');
  check('波形已绘制', painted > 5000, String(painted));

  /* 4. 试听与播放头 */
  /* 无头环境音频时钟启动有延迟：先让工程走带一下把音频服务唤醒，再测面板内试听 */
  await p.eval('(async()=>{var E=await import("/js/audio/engine.js");E.togglePlay();await new Promise(r=>setTimeout(r,600));E.stopPlay()})()');
  await p.eval('document.querySelector("#atpPlay").click()');
  /* 音频时钟在无头/高负载环境启动慢：轮询最多 8 秒，而不是固定等待 */
  const playState = await p.eval('(async()=>{var t0=Date.now();var s={label:"",t:""};while(Date.now()-t0<8000){s.label=document.querySelector("#atpPlay").textContent.trim();s.t=document.querySelector("#atpTime").textContent;if(!/^0:00\.0 /.test(s.t))break;await new Promise(function(r){setTimeout(r,150)})}return s})()');
  check('面板内试听在走时', /停止/.test(playState.label) && !/^0:00\.0 /.test(playState.t), JSON.stringify(playState));
  await p.eval('document.querySelector("#atpPlay").click()');

  /* 5. Basic Pitch 识别 */
  await p.eval('document.querySelector("#atpRun").click()');
  await p.waitFor("document.querySelector('#atpStat').textContent.length>0", { timeout: 240000 });
  await p.waitFor("/识别完成|识别失败/.test(document.querySelector('#atpStatus').textContent)", { timeout: 240000 });
  await sleep(300);
  check('第一次识别成功完成（无超时）', /识别完成/.test(await p.eval('document.querySelector("#atpStatus").textContent')), await p.eval('document.querySelector("#atpStatus").textContent'));
  const stat1 = await p.eval('document.querySelector("#atpStat").textContent');
  const model = await p.eval('document.querySelector("#atpModelInfo").textContent');
  const m = /^(\d+) \/ (\d+) 个音/.exec(stat1);
  check('识别出复音音符', !!m && +m[1] >= 6, stat1);
  check('模型信息显示 Basic Pitch / WASM / 体积', /basic-pitch/.test(model) && /WASM/i.test(model) && /MB/.test(model), model);
  writeFileSync(join(OUT, '10-result.png'), await p.screenshot());

  /* 6. 可逆过滤：提高置信度阈值 → 可见数变少，复位后恢复 */
  const before = +m[2];
  await p.eval('(()=>{var el=document.querySelector("#atpConf");el.value=80;el.dispatchEvent(new Event("input",{bubbles:true}))})()');
  await sleep(200);
  const stat2 = await p.eval('document.querySelector("#atpStat").textContent');
  const m2 = /^(\d+) \/ (\d+) 个音/.exec(stat2);
  check('提高置信度阈值后可见音符减少（原始不丢）', m2 && +m2[1] < before && +m2[2] === before, stat2);
  await p.eval('document.querySelector("#atpResetFilter").click()');
  await sleep(200);
  const stat3 = await p.eval('document.querySelector("#atpStat").textContent');
  check('复位过滤后恢复', stat3 === stat1, stat3);

  /* 7. 编辑：双击加音 + 撤销 */
  const edit = await p.eval('(()=>{var cv=document.querySelector("#atpRoll");var r=cv.getBoundingClientRect();var before=document.querySelector("#atpStat").textContent;cv.dispatchEvent(new MouseEvent("dblclick",{clientX:r.left+r.width*0.45,clientY:r.top+r.height*0.5,bubbles:true,cancelable:true,view:window}));return {before:before,after:document.querySelector("#atpStat").textContent}})()');
  check('双击空白添加音符', edit.before !== edit.after, JSON.stringify(edit));
  const undo1 = await p.eval('(()=>{var s0=document.querySelector("#atpStat").textContent;document.querySelector("#atpUndo").click();return {s0:s0,s1:document.querySelector("#atpStat").textContent}})()');
  check('结果编辑可撤销', undo1.s0 !== undo1.s1, JSON.stringify(undo1));

  /* 8. 导入（精确时值）→ 复音进入工程 */
  const beforeTracks = await p.eval('(async()=>(await import("/js/core/state.js")).proj.tracks.length)()');
  await p.eval('document.querySelector("#atpImport").click()');
  await p.waitFor("!document.querySelector('.atp-scrim')", { timeout: 10000 });
  await sleep(600);
  const imp = await p.eval('(async()=>{var s=await import("/js/core/state.js");var proj=s.proj;var t=proj.tracks[proj.tracks.length-1];var byT={};for(var i=0;i<(t.notes||[]).length;i++){var n=t.notes[i];var k=Math.round(n.start*100);(byT[k]=byT[k]||[]).push(n.pitch)}var poly=0;for(var k in byT)if(byT[k].length>=2)poly++;return {tracks:proj.tracks.length,name:t.name,notes:(t.notes||[]).length,hasPat:Array.isArray(t.pat),hasPrec:Array.isArray(t.prec),polyU:poly,dom:document.querySelectorAll("#dawTrackSel option").length}})()');
  check('导入后多出音轨', imp.tracks === beforeTracks + 1, JSON.stringify({ beforeTracks, after: imp.tracks }));
  check('识别结果写入时间音符（秒 / MIDI）', imp.notes > 0 && !imp.hasPat && !imp.hasPrec, JSON.stringify(imp));
  check('复音被保留（同一时刻多个音高）', imp.polyU >= 1, 'polyU=' + imp.polyU);
  check('DAW 轨道列表同步', imp.dom === imp.tracks, 'options=' + imp.dom + ' tracks=' + imp.tracks);
  writeFileSync(join(OUT, '11-imported.png'), await p.screenshot());

  /* 9. 撤销 / 重做 */
  const undoImp = await p.eval('(async()=>{var s=await import("/js/core/state.js");var P=await import("/js/io/project.js");var n0=s.proj.tracks.length;P.doUndo();await new Promise(r=>setTimeout(r,150));return {n0:n0,n1:s.proj.tracks.length}})()');
  check('导入可撤销', undoImp.n1 === beforeTracks, JSON.stringify(undoImp));
  await p.eval('(async()=>{var P=await import("/js/io/project.js");P.doRedo()})()');
  await sleep(300);

  /* 10. 保存 + MIDI 往返 */
  const save = await p.eval('(async()=>{var P=await import("/js/io/project.js");var json=P.serializeProject();var d=JSON.parse(json);var t=d.tracks[d.tracks.length-1];return {bytes:json.length,name:t.name,schema:d.schema,notes:(t.notes||[]).length,hasPat:d.tracks.some(function(x){return Array.isArray(x.pat)}),hasSteps:!!d.steps}})()');
  check('工程序列化为 schema v2 时间音符（无 pat/steps）', save.schema === 2 && save.notes > 0 && !save.hasPat && !save.hasSteps, JSON.stringify(save));
  const midi = await p.eval('(async()=>{var s=await import("/js/core/state.js");var M=await import("/js/io/midi.js");var E=await import("/js/audio/engine.js");E.rebuildEvents();var stepT=120;var t=s.proj.tracks[s.proj.tracks.length-1];var evs=M.notesOfTrack(t,99,stepT);var data=[];var last=0;evs.sort(function(a,b){return a[0]-b[0]});for(var k=0;k<evs.length;k++){var ev=evs[k];var dt=Math.max(0,ev[0]-last);last=ev[0];M.pushVLQ(data,dt);data.push((ev[2]===90?0x90:0x80),ev[1],ev[3])}data.push(0,0xff,0x2f,0);var bytes=M.buildMidi([data]);var parsed=M.parseMidi(bytes);var runs=M.noteRuns(parsed.events);return {evs:evs.length,runs:runs.length,pitches:runs.map(function(r){return r.note})}})()');
  /* 同音高且时值重叠的音在标准 MIDI 里会被 on/off 配对合并，runs 可能略少于 evs/2 */
  check('识别音轨可导出为 MIDI 并重新解析', midi.runs > 0 && midi.runs >= Math.floor(midi.evs / 2 * 0.9), JSON.stringify({ evs: midi.evs, runs: midi.runs }));
  const polyMidi = new Set(midi.pitches).size;
  check('MIDI 中保留了多个音高（复音）', polyMidi >= 3, 'distinct=' + polyMidi);

  /* 11. 播放 */
  /* 无头环境里音频时钟启动有延迟（偶尔要 1–3 秒），这里轮询而不是固定等待 */
  const legacy = await p.eval('(async()=>{var E=await import("/js/audio/engine.js");var A=await import("/js/core/state.js");E.stopPlay();E.seekToTime(0);E.togglePlay();var t0=Date.now();while(Date.now()-t0<12000&&E.Play.time<=0.05){if(A.actx&&A.actx.state!=="running"){try{E.stopPlay();E.togglePlay()}catch(e){}}await new Promise(r=>setTimeout(r,200))}var st={playing:E.Play.playing,time:+E.Play.time.toFixed(2),ctx:A.actx?A.actx.state:"none"};E.stopPlay();return st})()');
  check('导入后工程可播放（时间引擎）', legacy.playing === true && legacy.time > 0.05, JSON.stringify(legacy));

  /* 12. 量化模式导入 + 第二种格式（MP3） */
  await p.eval('(()=>{document.querySelector("#menuBtn").click();document.querySelector("[data-act=transcribe]").click()})()');
  await p.waitFor("!!document.querySelector('.atp-card')", { timeout: 5000 });
  const doc2 = await p.send('DOM.getDocument', { depth: 1 });
  const q2 = await p.send('DOM.querySelector', { nodeId: doc2.root.nodeId, selector: '#atpFile' });
  await p.send('DOM.setFileInputFiles', { nodeId: q2.nodeId, files: [FIX('melody.mp3')] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 20000 });
  const info2 = await p.eval('document.querySelector("#atpInfo").textContent');
  check('MP3 可载入', /时长/.test(info2), info2);
  await p.eval('document.querySelector("#atpRun").click()');
  await p.waitFor("document.querySelector('#atpStat').textContent.length>0", { timeout: 240000 });
  await p.waitFor("/识别完成|识别失败/.test(document.querySelector('#atpStatus').textContent)", { timeout: 240000 });
  const statMp3 = await p.eval('document.querySelector("#atpStat").textContent');
  check('MP3 识别成功完成（无超时）', /识别完成/.test(await p.eval('document.querySelector("#atpStatus").textContent')), await p.eval('document.querySelector("#atpStatus").textContent'));
  check('MP3 识别出音符', /\d+ \/ \d+ 个音/.test(statMp3), statMp3);
  const tracksBeforeGrid = await p.eval('(async()=>(await import("/js/core/state.js")).proj.tracks.length)()');
  await p.eval('(()=>{var el=document.querySelector("#atpMode");el.value="quantized";el.dispatchEvent(new Event("change",{bubbles:true}))})()');
  await p.eval('document.querySelector("#atpImport").click()');
  await p.waitFor("!document.querySelector('.atp-scrim')", { timeout: 10000 });
  await sleep(500);
  const grid = await p.eval('(async()=>{var s=await import("/js/core/state.js");var t=s.proj.tracks[s.proj.tracks.length-1];return {tracks:s.proj.tracks.length,notes:(t.notes||[]).length,hasPat:!!t.pat,hasPrec:!!t.prec}})()');
  check('量化模式导入仍写入时间音符（无网格）', grid.tracks === tracksBeforeGrid + 1 && grid.notes > 0 && !grid.hasPat && !grid.hasPrec, JSON.stringify(grid));
  writeFileSync(join(OUT, '12-quantized-import.png'), await p.screenshot());
} finally {
  await b.close();
}
const bad = results.filter(r => !r.ok).length;
console.log('');
console.log((results.length - bad) + '/' + results.length + ' 通过');
if (bad) process.exitCode = 1;