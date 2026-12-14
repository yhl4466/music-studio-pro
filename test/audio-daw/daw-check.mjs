// [test/audio-daw/daw-check.mjs] 新版时间轴（DAW）端到端：默认视图/渲染/编辑/撤销/播放/导入
// 前置：node test/audio-transcribe/serve.mjs 8098
import { launch } from '../audio-transcribe/cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, detail){ results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : '')); if (!ok) process.exitCode = 1; }
const b = await launch({ width: 1500, height: 950, extraArgs: ['--autoplay-policy=no-user-gesture-required'] });
try {
  const p = await b.newPage(BASE + '/index.html#demo');
  await p.waitFor('!!window.__bootOk', { timeout: 30000 });
  await sleep(600);
  const init = await p.eval(`(async()=>{const D=await import('/js/ui/daw.js');const M=D.getDawModel(),V=D.getDawView();const c=document.getElementById('dawCanvas');return JSON.stringify({body:document.body.className,paneHidden:document.getElementById('dawPane').hidden,tlHidden:document.getElementById('timeline').hidden,cw:c.clientWidth,ch:c.clientHeight,tracks:M.tracks.length,events:M.events.length,dur:M.duration,pps:V.pps,empty:document.getElementById('dawEmpty').hidden})})()`);
  const I = JSON.parse(init);
  check('默认进入新版时间轴（旧网格隐藏）', I.body === 'view-daw' && I.paneHidden === false && I.tlHidden === true);
  check('新版画布有尺寸且模型有音符', I.cw > 100 && I.ch > 100 && I.tracks === 4 && I.events > 0, init);
  check('空态提示在非空工程隐藏', I.empty === true);
  const draw = await p.eval(`(()=>{const c=document.getElementById('dawCanvas');const x=c.getContext('2d');const d=x.getImageData(0,0,Math.min(300,c.width),Math.min(200,c.height)).data;let n=0;for(let i=0;i<d.length;i+=4){if(d[i]+d[i+1]+d[i+2]>90)n++;}return n})()`);
  check('Canvas 实际绘制了内容', draw > 200, 'brightPixels=' + draw);
  /* 视图切换：旧版网格仍可用 */
  await p.eval(`document.getElementById('viewToggle').click()`);
  await sleep(900);
  const grid = await p.eval(`JSON.stringify({body:document.body.className,groups:document.querySelectorAll('#trackList .tgroup').length,cells:document.querySelectorAll('#trackList .pc').length})`);
  const G = JSON.parse(grid);
  check('可切回旧版网格（轨道/格子正常渲染）', G.body === 'view-grid' && G.groups === 4 && G.cells > 100, grid);
  await p.eval(`document.getElementById('viewToggle').click()`);
  await sleep(700);
  check('可再切回新版时间轴', (await p.eval('document.body.className')) === 'view-daw');
  /* 指针工具 */
  const m = async (type, x, y, buttons, clickCount) => p.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: buttons || 0, clickCount: clickCount || 0 });
  async function drag(x, y, dx, dy){
    await m('mouseMoved', x, y); await m('mousePressed', x, y, 1, 1);
    await m('mouseMoved', x + dx, y + dy, 1, 0); await sleep(80);
    await m('mouseReleased', x + dx, y + dy, 0, 1); await sleep(350);
  }
  async function click(x, y){ await m('mouseMoved', x, y); await m('mousePressed', x, y, 1, 1); await m('mouseReleased', x, y, 0, 1); await sleep(180); }
  /* seek：点标尺 2 秒 */
  const sk = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js');const V=D.getDawView();const c=document.getElementById('dawCanvas').getBoundingClientRect();return JSON.stringify({x:c.left+R.LABW+2.0*V.pps,y:c.top+9})})()`));
  await click(sk.x, sk.y);
  const seek = JSON.parse(await p.eval(`(async()=>{const E=await import('/js/audio/engine.js');const D=await import('/js/ui/daw.js');return JSON.stringify({step:E.Play.step,cur:D.getDawView().curStep,lbl:document.getElementById('seekLbl').textContent})})()`));
  check('点击秒标尺可 seek 到对应时间', seek.step === 13 && seek.cur === 13 && /0:02/.test(seek.lbl), JSON.stringify(seek));
  /* 拖动音符：pat → prec，起点/音高改变，可撤销 */
  const tgt = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js');const M=D.getDawModel(),V=D.getDawView();const c=document.getElementById('dawCanvas').getBoundingClientRect();const e=M.events.find(e=>{const r=R.noteRect(e,M,V);return r&&r.x1>R.LABW+10&&r.x2<1000&&r.y>60&&r.y<650&&e.kind==='pat'});const r=R.noteRect(e,M,V);return JSON.stringify({x:c.left+(r.x1+r.x2)/2,y:c.top+r.y+r.h/2,start:e.start,row:e.row,key:String(e.key)})})()`));
  await drag(tgt.x, tgt.y, 45, 15);
  const moved = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),S=await import('/js/core/state.js'),P=await import('/js/io/project.js');const M=D.getDawModel(),V=D.getDawView();const e=[...M.events].find(e=>V.selection.has(e.key));let prec=0;S.proj.tracks.forEach(t=>prec+=t.prec?t.prec.length:0);return JSON.stringify({prec,kind:e&&e.kind,start:e&&e.start,row:e&&e.row,stack:P.undoH.stack.length})})()`));
  check('拖动音符改起点/音高并转为 prec，记一次撤销', moved.prec === 1 && moved.kind === 'prec' && moved.start > tgt.start + 0.1 && moved.row === tgt.row + 1 && moved.stack >= 1, JSON.stringify({moved,tgt}));
  await p.eval(`document.getElementById('undoBtn').click()`);
  await sleep(350);
  const undone = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),S=await import('/js/core/state.js');const M=D.getDawModel();let prec=0;S.proj.tracks.forEach(t=>prec+=t.prec?t.prec.length:0);return JSON.stringify({prec,events:M.events.length})})()`));
  check('撤销恢复网格音符', undone.prec === 0 && undone.events === I.events, JSON.stringify(undone));
  /* 改时长 */
  const rz = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js');const M=D.getDawModel(),V=D.getDawView();const c=document.getElementById('dawCanvas').getBoundingClientRect();const e=M.events.find(e=>{const r=R.noteRect(e,M,V);return r&&r.x2-r.x1>20&&r.x1>R.LABW+5&&r.x2<1000&&r.y>60&&r.y<650});const r=R.noteRect(e,M,V);return JSON.stringify({x:c.left+r.x2-2,y:c.top+r.y+r.h/2,dur:e.dur})})()`));
  await drag(rz.x, rz.y, 30, 0);
  const resized = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js');const M=D.getDawModel(),V=D.getDawView();const e=[...M.events].find(e=>V.selection.has(e.key));return JSON.stringify({dur:e&&e.dur,kind:e&&e.kind})})()`));
  check('拖右缘可改时值', resized.dur > rz.dur + 0.1 && resized.kind === 'prec', JSON.stringify({resized,rz}));
  await p.eval(`document.getElementById('undoBtn').click()`); await sleep(300);
  /* 双击空白创建 + Delete */
  const emp = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js');const M=D.getDawModel(),V=D.getDawView();const c=document.getElementById('dawCanvas').getBoundingClientRect();const tr=M.tracks[0];const x=c.left+R.LABW+3.3*V.pps,y=c.top+R.RULER_H+tr.top+tr.headerH+2*tr.rowH+tr.rowH/2;return JSON.stringify({x,y,events:M.events.length})})()`));
  await m('mouseMoved', emp.x, emp.y);
  await m('mousePressed', emp.x, emp.y, 1, 1); await m('mouseReleased', emp.x, emp.y, 0, 1);
  await m('mousePressed', emp.x, emp.y, 1, 2); await m('mouseReleased', emp.x, emp.y, 0, 2); await sleep(400);
  const created = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js');const M=D.getDawModel(),V=D.getDawView();return JSON.stringify({events:M.events.length,sel:V.selection.size})})()`));
  check('双击空白创建音符并选中', created.events === emp.events + 1 && created.sel === 1, JSON.stringify(created));
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46 }); await sleep(350);
  const deleted = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js');const M=D.getDawModel(),V=D.getDawView();return JSON.stringify({events:M.events.length,sel:V.selection.size})})()`));
  check('Delete 删除选中音符', deleted.events === emp.events && deleted.sel === 0, JSON.stringify(deleted));
  /* 复制/粘贴 */
  const tgt2 = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),R=await import('/js/daw/render.js');const M=D.getDawModel(),V=D.getDawView();const c=document.getElementById('dawCanvas').getBoundingClientRect();const e=M.events.find(e=>{const r=R.noteRect(e,M,V);return r&&r.x1>R.LABW+10&&r.x2<1000&&r.y>60&&r.y<650});const r=R.noteRect(e,M,V);return JSON.stringify({x:c.left+(r.x1+r.x2)/2,y:c.top+r.y+r.h/2})})()`));
  await drag(tgt2.x, tgt2.y, 0, 0); // 单击选中（不拖动）
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'c', code: 'KeyC', modifiers: 2, windowsVirtualKeyCode: 67 });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'c', code: 'KeyC', modifiers: 2, windowsVirtualKeyCode: 67 });
  await p.eval(`(async()=>{const S=await import('/js/ui/seek.js');S.seekToStep(20)})()`); await sleep(200);
  await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'v', code: 'KeyV', modifiers: 2, windowsVirtualKeyCode: 86 });
  await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'v', code: 'KeyV', modifiers: 2, windowsVirtualKeyCode: 86 }); await sleep(350);
  const pasted = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js');const M=D.getDawModel(),V=D.getDawView();return JSON.stringify({events:M.events.length,sel:V.selection.size})})()`));
  check('Ctrl+C / Ctrl+V 复制粘贴', pasted.events === I.events + 1 && pasted.sel === 1, JSON.stringify(pasted));
  await p.eval(`document.getElementById('undoBtn').click()`); await sleep(300);
  /* 识别导入 & 撤销 */
  const imp = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js'),IM=await import('/js/io/eventimport.js'),P=await import('/js/io/project.js');const n0=D.getDawModel().events.length;IM.importEventIR({version:1,duration:2,timeUnit:'seconds',source:{},tracks:[{id:'x',name:'测试',instrument:'piano',role:'lead',events:[{type:'note',onset:0.5,offset:0.9,pitch:64,velocity:90,confidence:0.9},{type:'note',onset:1.2,offset:1.6,pitch:67,velocity:90,confidence:0.9}]}],warnings:[]},{bpm:120,applyBpm:true,representation:'exact',targetMode:'new'});await new Promise(r=>setTimeout(r,250));const n1=D.getDawModel().events.length;P.doUndo();await new Promise(r=>setTimeout(r,250));return JSON.stringify({n0,n1,n2:D.getDawModel().events.length})})()`));
  check('识别结果导入新版时间轴并随撤销刷新', imp.n1 === imp.n0 + 2 && imp.n2 === imp.n0, JSON.stringify(imp));
  /* 播放/暂停 */
  await p.eval(`document.getElementById('playBtn').click()`);
  let playing = null;
  for (let i = 0; i < 30; i++){
    await sleep(150);
    playing = JSON.parse(await p.eval(`(async()=>{const E=await import('/js/audio/engine.js');const D=await import('/js/ui/daw.js');return JSON.stringify({playing:E.Play.playing,step:E.Play.step,ui:E.Play.uiStep,cur:D.getDawView().curStep,lbl:document.getElementById('seekLbl').textContent})})()`));
    if (playing.playing && playing.ui >= 0 && playing.step > 13) break;
  }
  await p.eval(`document.getElementById('playBtn').click()`); await sleep(200);
  check('新版时间轴下可播放，播放头随音频推进', playing.playing === true && playing.step > 13 && playing.ui >= 0 && playing.cur === playing.ui, JSON.stringify(playing));
  /* 缩放 */
  const z = JSON.parse(await p.eval(`(async()=>{const D=await import('/js/ui/daw.js');const V=D.getDawView();const p0=V.pps;document.getElementById('dawZoomIn').click();await new Promise(r=>setTimeout(r,150));const p1=V.pps;document.getElementById('dawZoomFit').click();await new Promise(r=>setTimeout(r,150));return JSON.stringify({p0,p1,p2:V.pps})})()`));
  check('缩放按钮生效且可适配', z.p1 > z.p0 && z.p2 > 0, JSON.stringify(z));
} finally { await b.close(); }
const bad = results.filter(r => !r.ok).length;
console.log(''); console.log((results.length - bad) + '/' + results.length + ' 通过');