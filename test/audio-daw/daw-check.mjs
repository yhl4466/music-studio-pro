// [test/audio-daw/daw-check.mjs] 全量 DAW（schema v2 notes）端到端：启动/钢琴卷帘/力度/编辑/撤销/播放/AI/识别导入
// 前置：node test/audio-transcribe/serve.mjs 8098
import { launch } from '../audio-transcribe/cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, detail){ results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : '')); if (!ok) process.exitCode = 1; }
const b = await launch({ width: 1500, height: 950, extraArgs: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
let p;
try {
  p = await b.newPage(BASE + '/index.html#demo');
  await p.send('Runtime.enable');
  const errs = [];
  p.conn.on('Runtime.exceptionThrown', d => errs.push(String(d.exceptionDetails.exception && d.exceptionDetails.exception.description || d.exceptionDetails.text).slice(0, 300)));
  await p.waitFor('!!window.__bootOk', { timeout: 30000 });
  await sleep(700);
  const m = async (type, x, y, buttons, clickCount) => p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: buttons || 0, clickCount: clickCount || 0 });
  const click = async (x, y) => { await m('mouseMoved', x, y); await m('mousePressed', x, y, 1, 1); await m('mouseReleased', x, y, 0, 1); await sleep(160); };
  const drag = async (x, y, dx, dy) => { await m('mouseMoved', x, y); await m('mousePressed', x, y, 1, 1); await m('mouseMoved', x + dx, y + dy, 1, 0); await sleep(70); await m('mouseReleased', x + dx, y + dy, 0, 1); await sleep(320); };
  const dbl = async (x, y) => { await m('mouseMoved', x, y); await m('mousePressed', x, y, 1, 1); await m('mouseReleased', x, y, 0, 1); await m('mousePressed', x, y, 1, 2); await m('mouseReleased', x, y, 0, 2); await sleep(320); };
  const key = async (k, code, vk, mods) => { await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods || 0 }); await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers: mods || 0 }); await sleep(250); };
  const init = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js'),D=await import('/js/ui/daw.js');const M=D.dawModel?null:null;const c=document.getElementById('dawCanvas');const tr=S.proj.tracks;return JSON.stringify({schema:S.proj.schema,tracks:tr.length,notes:tr.reduce((a,t)=>a+t.notes.length,0),hasPat:tr.some(t=>Array.isArray(t.pat)),hasPrec:tr.some(t=>Array.isArray(t.prec)),hasSteps:'steps' in S.proj,dur:+S.proj.duration.toFixed(2),cw:c.clientWidth,ch:c.clientHeight,mode:D.dawView.mode,label:document.getElementById('posMain').textContent,seek:document.getElementById('seekLbl').textContent})})()`));
  check('默认进入 DAW，数据为 schema v2 notes（无 pat/prec/steps）', init.schema === 2 && init.tracks === 4 && init.notes > 0 && !init.hasPat && !init.hasPrec && !init.hasSteps, JSON.stringify(init));
  check('Canvas 尺寸正常、编排视图默认', init.cw > 200 && init.ch > 200 && init.mode === 'arrange', JSON.stringify(init));
  check('时间显示为秒（0:00.0 / 总长）', /^0:00\.0$/.test(init.label) && /0:19/.test(init.seek), init.label + ' | ' + init.seek);
  /* 轨道头 M/S 按钮：始终可见、命中区与 label 同源（trackButtonRects） */
  const btns = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js');const c=document.getElementById('dawCanvas').getBoundingClientRect();const b=R.trackButtonRects(D.dawView,0);return JSON.stringify({mute:{x:c.left+b.mute.x+b.mute.w/2,y:c.top+b.mute.y+b.mute.h/2},solo:{x:c.left+b.solo.x+b.solo.w/2,y:c.top+b.solo.y+b.solo.h/2}})})()`));
  await click(btns.mute.x, btns.mute.y); await click(btns.solo.x, btns.solo.y);
  const msOn = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');return JSON.stringify({mute:S.proj.tracks[0].mute,solo:S.proj.tracks[0].solo})})()`));
  await click(btns.mute.x, btns.mute.y); await click(btns.solo.x, btns.solo.y);
  const msOff = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');return JSON.stringify({mute:S.proj.tracks[0].mute,solo:S.proj.tracks[0].solo})})()`));
  check('轨道头 M/S 按钮可点击并恢复', msOn.mute === true && msOn.solo === true && msOff.mute === false && msOff.solo === false, JSON.stringify({ msOn, msOff }));
  /* 选择主旋律轨并打开钢琴卷帘 */
  await p.eval(`(()=>{const s=document.getElementById('dawTrackSel');s.value='3';s.dispatchEvent(new Event('change',{bubbles:true}));document.getElementById('dawViewPiano').click()})()`);
  await sleep(500);
  const piano = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js'),MD=await import('/js/daw/model.js'),S=await import('/js/core/state.js');const t=S.proj.tracks[3];const range=MD.pianoRange(t);const c=document.getElementById('dawCanvas');return JSON.stringify({mode:D.dawView.mode,scrollTop:document.getElementById('dawScroll').scrollTop,info:document.getElementById('dawInfo').textContent,notes:t.notes.length,canvasH:c.clientHeight,range:[range.lo,range.hi]})})()`));
  check('钢琴卷帘：选中轨、自动滚到音域、显示音符数', piano.mode === 'piano' && piano.scrollTop > 0 && /16 音/.test(piano.info), JSON.stringify(piano));
  /* 色彩像素检查（钢琴键盘/音符） */
  const bright = await p.eval(`(()=>{const c=document.getElementById('dawCanvas');const x=c.getContext('2d');const d=x.getImageData(0,0,Math.min(500,c.width),c.height).data;let n=0;for(let i=0;i<d.length;i+=4){if(d[i]+d[i+1]+d[i+2]>150)n++;}return n})()`);
  check('钢琴卷帘/力度条实际绘制', bright > 1000, 'bright=' + bright);
  /* 取一个音符做拖动测试 */
  const pick = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js'),MD=await import('/js/daw/model.js'),S=await import('/js/core/state.js');const t=S.proj.tracks[3],n=t.notes[0];const range=MD.pianoRange(t);const c=document.getElementById('dawCanvas').getBoundingClientRect();const rr=R.pianoNoteRect(n,range,D.dawView);return JSON.stringify({x:c.left+(rr.x1+rr.x2)/2,y:c.top+rr.y+rr.h/2,start:n.start,dur:n.dur,pitch:n.pitch,id:n.id,c:{l:c.left,t:c.top,h:c.height}})})()`));
  await drag(pick.x, pick.y, 45, -18);
  const moved = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js'),P=await import('/js/io/project.js');const n=S.proj.tracks[3].notes.find(n=>n.id==='${pick.id}');return JSON.stringify({start:+n.start.toFixed(3),pitch:n.pitch,stack:P.undoH.stack.length})})()`));
  check('拖音符改起点与半音音高', moved.start > pick.start + 0.2 && moved.pitch === pick.pitch + 1 && moved.stack >= 1, JSON.stringify({moved,pick}));
  await p.eval(`document.getElementById('undoBtn').click()`); await sleep(350);
  const undone = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');const n=S.proj.tracks[3].notes.find(n=>n.id==='${pick.id}');return JSON.stringify({start:+n.start.toFixed(3),pitch:n.pitch})})()`));
  check('撤销恢复音符', undone.start === pick.start && undone.pitch === pick.pitch, JSON.stringify(undone));
  /* 改时值：取最长音符拖右缘 */
  const rz = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js'),MD=await import('/js/daw/model.js'),S=await import('/js/core/state.js');const t=S.proj.tracks[3],n=t.notes[0];const range=MD.pianoRange(t);const c=document.getElementById('dawCanvas').getBoundingClientRect();const rr=R.pianoNoteRect(n,range,D.dawView);return JSON.stringify({x:c.left+rr.x2-2,y:c.top+rr.y+rr.h/2,dur:n.dur,id:n.id})})()`));
  await drag(rz.x, rz.y, 30, 0);
  const resized = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');const n=S.proj.tracks[3].notes.find(n=>n.id==='${rz.id}');return JSON.stringify({dur:+n.dur.toFixed(3)})})()`));
  check('拖右缘改时值', resized.dur > rz.dur + 0.2, JSON.stringify({resized,rz}));
  await p.eval(`document.getElementById('undoBtn').click()`); await sleep(300);
  /* 力度条 */
  const vr = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js'),S=await import('/js/core/state.js');const t=S.proj.tracks[3],n=t.notes[0];const c=document.getElementById('dawCanvas').getBoundingClientRect();const rr=R.velocityBarRect(n,D.dawView,c.height);return JSON.stringify({x:c.left+rr.x+rr.w/2,y:c.top+c.height-86+40,vel:n.vel,id:n.id})})()`));
  await drag(vr.x, vr.y, 0, 45);
  const vel = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');const n=S.proj.tracks[3].notes.find(n=>n.id==='${vr.id}');return JSON.stringify({vel:+n.vel.toFixed(3)})})()`));
  check('力度条拖动改 velocity', Math.abs(vel.vel - vr.vel) > 0.15, JSON.stringify({vel,vr}));
  await p.eval(`document.getElementById('undoBtn').click()`); await sleep(300);
  /* 双击空白创建 + Delete */
  const ec = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js'),MD=await import('/js/daw/model.js'),S=await import('/js/core/state.js');const t=S.proj.tracks[3],range=MD.pianoRange(t);const c=document.getElementById('dawCanvas').getBoundingClientRect();const x=R.leftWidth(D.dawView)+12*D.dawView.pps-D.dawView.scrollX;const y=R.pianoRowY(73,range,D.dawView)+9;return JSON.stringify({x:c.left+x,y:c.top+y})})()`));
  const beforeCreate = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');return JSON.stringify({n:S.proj.tracks[3].notes.length})})()`));
  await dbl(ec.x, ec.y);
  const created = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');const n=S.proj.tracks[3].notes;return JSON.stringify({n:n.length,last:n[n.length-1]&&{start:+n[n.length-1].start.toFixed(2),pitch:n[n.length-1].pitch}})})()`));
  check('双击空白创建音符', created.n === beforeCreate.n + 1 && created.last && created.last.start > 11 && created.last.pitch === 73, JSON.stringify(created));
  await key('Delete', 'Delete', 46);
  const afterDelete = await p.eval(`(async()=>{const S=await import('/js/core/state.js');return S.proj.tracks[3].notes.length})()`);
  check('Delete 删除选中音符', afterDelete === beforeCreate.n, String(afterDelete));
  /* 复制粘贴 */
  const cp = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js'),MD=await import('/js/daw/model.js'),S=await import('/js/core/state.js');const t=S.proj.tracks[3],range=MD.pianoRange(t);const c=document.getElementById('dawCanvas').getBoundingClientRect();const n=t.notes[0];const rr=R.pianoNoteRect(n,range,D.dawView);return JSON.stringify({x:c.left+(rr.x1+rr.x2)/2,y:c.top+rr.y+rr.h/2,n:t.notes.length})})()`));
  await click(cp.x, cp.y);
  await key('c', 'KeyC', 67, 2);
  await p.eval(`(async()=>{const E=await import('/js/audio/engine.js');E.seekToTime(12)})()`); await sleep(200);
  await key('v', 'KeyV', 86, 2);
  const pasted = await p.eval(`(async()=>{const S=await import('/js/core/state.js');return S.proj.tracks[3].notes.length})()`);
  check('Ctrl+C / Ctrl+V 复制粘贴', pasted === cp.n + 1, JSON.stringify({before:cp.n, after:pasted}));
  await p.eval(`document.getElementById('undoBtn').click()`); await sleep(300);
  /* 识别导入 & 撤销 */
  const imp = JSON.parse(await p.eval(`(async()=>{const IM=await import('/js/io/eventimport.js'),S=await import('/js/core/state.js'),P=await import('/js/io/project.js');const n0=S.proj.tracks.reduce((a,t)=>a+t.notes.length,0);IM.importEventIR({version:1,duration:2,timeUnit:'seconds',source:{},tracks:[{id:'x',name:'测试',role:'lead',events:[{type:'note',onset:0.5,offset:1.1,pitch:64,velocity:90,confidence:0.9},{type:'note',onset:1.3,offset:1.6,pitch:67,velocity:80,confidence:0.8}]}],warnings:[]},{bpm:120,applyBpm:true,targetMode:'new'});await new Promise(r=>setTimeout(r,300));const tr=S.proj.tracks[S.proj.tracks.length-1];const r1={n:S.proj.tracks.reduce((a,t)=>a+t.notes.length,0),tracks:S.proj.tracks.length,hasPat:!!tr.pat};P.doUndo();await new Promise(r=>setTimeout(r,300));return JSON.stringify({n0,r1,n2:S.proj.tracks.reduce((a,t)=>a+t.notes.length,0)})})()`));
  check('识别结果导入为时间音符（无 pat）且可撤销', imp.r1.n === imp.n0 + 2 && !imp.r1.hasPat && imp.n2 === imp.n0, JSON.stringify(imp));
  /* AI 作曲 */
  const ai = JSON.parse(await p.eval(`(async()=>{const A=await import('/js/ai/compose.js'),S=await import('/js/core/state.js');A.aiComposeAll();await new Promise(r=>setTimeout(r,500));return JSON.stringify({tracks:S.proj.tracks.length,notes:S.proj.tracks.reduce((a,t)=>a+t.notes.length,0),hasPat:S.proj.tracks.some(t=>t.pat),schema:S.proj.schema})})()`));
  check('AI 作曲输出 schema v2 时间音符（不保留 pat）', ai.schema === 2 && ai.notes > 50 && !ai.hasPat && ai.tracks >= 4, JSON.stringify(ai));
  /* 回到开头并播放（新时间引擎） */
  await p.eval(`(async()=>{const M=await import('/js/audio/master.js'),S=await import('/js/core/state.js');M.ensureAudio();if(window.__rms)return;const an=S.actx.createAnalyser();an.fftSize=2048;S.A.comp.connect(an);const buf=new Float32Array(2048);window.__rms=()=>{an.getFloatTimeDomainData(buf);let s=0;for(let i=0;i<buf.length;i++)s+=buf[i]*buf[i];return Math.sqrt(s/buf.length)}})()`)
  const playRect = JSON.parse(await p.eval(`JSON.stringify(document.getElementById('playBtn').getBoundingClientRect().toJSON())`));
  let maxRms = 0, pt = null;
  for (let attempt = 0; attempt < 2; attempt++){
    await p.eval(`(async()=>{const E=await import('/js/audio/engine.js');E.stopPlay();E.seekToTime(0)})()`); await sleep(120);
    await click(playRect.x + playRect.width / 2, playRect.y + playRect.height / 2);
    maxRms = 0;
    for (let i = 0; i < 20; i++){ await sleep(120); const v = await p.eval('window.__rms()'); if (v > maxRms) maxRms = v; }
    pt = JSON.parse(await p.eval(`(async()=>{const E=await import('/js/audio/engine.js'),D=await import('/js/ui/daw.js');return JSON.stringify({playing:E.Play.playing,time:+E.Play.time.toFixed(2),cur:+D.dawView.curTime.toFixed(2),pos:document.getElementById('posMain').textContent})})()`));
    if (maxRms > 0.05 && pt.playing && pt.time > 0.4) break;
    await click(playRect.x + playRect.width / 2, playRect.y + playRect.height / 2); await sleep(200);
  }
  await click(playRect.x + playRect.width / 2, playRect.y + playRect.height / 2); await sleep(200);
  check('新版时间引擎有真实音频输出且时间推进', maxRms > 0.05 && pt.playing === true && pt.time > 0.4 && pt.cur > 0.4, JSON.stringify({maxRms:+maxRms.toFixed(3),pt}));
  const posM = /^(\d+):(\d{2}\.\d)$/.exec(pt.pos || '');
  const posSec = posM ? +posM[1] * 60 + +posM[2] : -1;
  check('播放头/位置按秒显示且与引擎时间一致', posSec >= 0 && Math.abs(posSec - pt.time) < 0.2, pt.pos + ' vs ' + pt.time);
  /* 轨道添加/删除 */
  const trAdd = await p.eval(`(async()=>{const S=await import('/js/core/state.js');const n0=S.proj.tracks.length;document.getElementById('dawAddMel').click();await new Promise(r=>setTimeout(r,250));return JSON.stringify({n0,n1:S.proj.tracks.length})})()`);
  check('+旋律轨可添加轨道', JSON.parse(trAdd).n1 === JSON.parse(trAdd).n0 + 1, trAdd);
  /* 鼓组：钢琴卷帘按 KIT 的 8 种打击乐器分行，不再按 MIDI 音高半音行 */
  await p.eval(`document.getElementById('dawAddDrum').click()`); await sleep(350);
  const dv = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js'),MD=await import('/js/daw/model.js'),S=await import('/js/core/state.js');const t=S.proj.tracks[S.proj.tracks.length-1];const r=MD.pianoRange(t);const c=document.getElementById('dawCanvas').getBoundingClientRect();const rowH=R.pianoRowHeight(r);const x=c.left+R.leftWidth(D.dawView)+1*D.dawView.pps-D.dawView.scrollX;const y=c.top+R.pianoRowY(0,r,D.dawView)+rowH/2;return JSON.stringify({drum:!!r.drum,lo:r.lo,hi:r.hi,rowH,track:t.kind,notes:t.notes.length,x,y})})()`));
  check('鼓组钢琴卷帘按 8 种打击乐器分行（底鼓/军鼓/…/吊镲，非音高）', dv.drum && dv.track === 'drum' && dv.lo === 0 && dv.hi === 7 && dv.rowH > 18 && dv.notes === 0, JSON.stringify(dv));
  await dbl(dv.x, dv.y);
  const dc = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js'),MD=await import('/js/daw/model.js'),S=await import('/js/core/state.js');const t=S.proj.tracks[S.proj.tracks.length-1];const n=t.notes[t.notes.length-1];const r=MD.pianoRange(t);const rr=R.pianoNoteRect(n,r,D.dawView);const c=document.getElementById('dawCanvas').getBoundingClientRect();return JSON.stringify({notes:t.notes.length,pitch:n.pitch,start:+n.start.toFixed(2),rect:{x:c.left+(rr.x1+rr.x2)/2,y:c.top+rr.y+rr.h/2}})})()`));
  check('双击鼓组行创建对应鼓音色（顶行=底鼓 MIDI 36）', dc.notes === 1 && dc.pitch === 36, JSON.stringify(dc));
  await drag(dc.rect.x, dc.rect.y, 0, dv.rowH);
  const dd = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');const t=S.proj.tracks[S.proj.tracks.length-1];return JSON.stringify({pitch:t.notes[0].pitch})})()`));
  check('鼓组音符纵向拖动按打击乐器种类移动（底鼓→军鼓 MIDI 38）', dd.pitch === 38, JSON.stringify(dd));
  await p.eval(`document.getElementById('undoBtn').click()`); await sleep(250);
  console.log('ERRS', JSON.stringify(errs.slice(0, 8)));
  check('运行期无未捕获异常', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
  const fs = await import('node:fs'); fs.writeFileSync('C:/Users/xuyang/AppData/Local/Temp/daw_v2_final.png', await p.screenshot());
} finally { await b.close(); }
const bad = results.filter(r => !r.ok).length;
console.log(''); console.log((results.length - bad) + '/' + results.length + ' 通过');