// [test/ai/atp-resume-ui-check.mjs] Real Basic Pitch browser resume test (no MT3 stub).
// Preconditions: static server at 8098. Uses actual Basic Pitch WASM backend.
import { launch } from '../audio-transcribe/cdp.mjs';
import { resolve } from 'node:path';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const AUDIO = resolve(process.argv[3] || 'models/yourmt3plus/runtime/real_test_31s.wav');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, detail){ results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : '')); if (!ok) process.exitCode = 1; }
async function openPanel(p){
  await p.eval('(()=>{var b=document.querySelector("#menuBtn"); if(b)b.click(); var mi=document.querySelector("[data-act=transcribe]"); if(mi)mi.click();})()');
  await p.waitFor('!!document.querySelector(".atp-card")', { timeout: 5000 });
}
async function setAudio(p){
  await p.send('DOM.enable');
  const doc = await p.send('DOM.getDocument', { depth: 1 });
  const q = await p.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#atpFile' });
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [AUDIO] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 30000 });
}
async function cpInfo(p){
  return await p.eval('(()=>{var ks=Object.keys(localStorage).filter(k=>k.indexOf("mpAtpCpV1:")===0); if(!ks.length)return null; var j=null; try{j=JSON.parse(localStorage.getItem(ks[0]));}catch(e){} return j&&{doneSec:j.doneSec,duration:j.duration,notes:j.ir&&j.ir.tracks?j.ir.tracks.reduce((a,t)=>a+(t.events||[]).length,0):0,key:ks[0]};})()');
}
const b = await launch({ width: 1400, height: 950, extraArgs: ['--mute-audio'] });
let p;
try {
  p = await b.newPage(BASE + '/index.html#demo');
  await p.send('Page.enable');
  await p.send('Runtime.enable');
  const errs = [];
  p.conn.on('Runtime.exceptionThrown', d => errs.push(String(d.exceptionDetails.exception && d.exceptionDetails.exception.description || d.exceptionDetails.text).slice(0, 500)));
  await p.waitFor("!!window.__bootOk && !!document.getElementById('dawCanvas')", { timeout: 30000 });
  await sleep(300);
  await openPanel(p);
  await p.eval('(function(){var m=document.querySelector("#atpPipeMode"); if(m){m.value="direct";m.dispatchEvent(new Event("change",{bubbles:true}));} var l=document.querySelector("#atpLongSep"); if(l){l.checked=false;l.dispatchEvent(new Event("change",{bubbles:true}));}})()');
  await setAudio(p);
  await p.eval('localStorage.removeItem; [...Array(localStorage.length)].forEach((_,i)=>{var k=localStorage.key(i); if(k&&k.indexOf("mpAtpCpV1:")===0)localStorage.removeItem(k)})');
  await p.eval('document.querySelector("#atpRun").click()');
  // wait for first persisted partial
  let cp = null;
  for (let i = 0; i < 600; i++) {
    cp = await cpInfo(p);
    if (cp && cp.doneSec >= 5.9) break;
    await sleep(200);
  }
  check('识别中途保存了 Basic Pitch 部分进度', !!cp && cp.doneSec >= 5.9 && cp.notes >= 0, JSON.stringify(cp));
  await p.eval('document.querySelector("#atpStop").click()');
  await p.waitFor('(/已取消/.test(document.querySelector("#atpStatus").textContent))', { timeout: 30000 });
  const cpAfter = await cpInfo(p);
  check('取消后断点仍保留', !!cpAfter && cpAfter.doneSec >= 5.9, JSON.stringify(cpAfter));
  // Simulate closing/reopening the app: reload page, reopen panel, load same file.
  await p.send('Page.reload', { ignoreCache: true });
  await sleep(500);
  await p.send('Runtime.enable');
  await p.waitFor("!!window.__bootOk && !!document.getElementById('dawCanvas')", { timeout: 30000 });
  await sleep(300);
  await openPanel(p);
  await p.eval('(function(){var m=document.querySelector("#atpPipeMode"); if(m){m.value="direct";m.dispatchEvent(new Event("change",{bubbles:true}));} var l=document.querySelector("#atpLongSep"); if(l){l.checked=false;l.dispatchEvent(new Event("change",{bubbles:true}));}})()');
  await setAudio(p);
  const st = await p.eval('document.querySelector("#atpStatus").textContent');
  check('重开并载入同一音频后恢复上次部分结果', /已恢复上次 Basic Pitch 进度/.test(st), st);
  const partialStat = await p.eval('document.querySelector("#atpStat").textContent');
  check('恢复的 partial 结果可见', /个音/.test(partialStat), partialStat);
  const t0 = Date.now();
  await p.eval('document.querySelector("#atpRun").click()');
  await p.waitFor('(/识别完成|识别失败|没有识别到/.test(document.querySelector("#atpStatus").textContent))', { timeout: 180000 });
  const status = await p.eval('document.querySelector("#atpStatus").textContent');
  check('断点续跑完成', /识别完成/.test(status) && !/失败/.test(status), status + ' [' + ((Date.now()-t0)/1000).toFixed(1) + 's]');
  const finalStat = await p.eval('document.querySelector("#atpStat").textContent');
  check('最终结果包含音符', /\d+ \/ \d+ 个音/.test(finalStat), finalStat);
  const cpFinal = await cpInfo(p);
  check('完成后清除断点', !cpFinal, JSON.stringify(cpFinal));
  check('运行期无未捕获异常', errs.length === 0, JSON.stringify(errs.slice(0, 4)));
} catch (e) {
  check('测试执行异常', false, (e && e.stack) || String(e));
} finally { await b.close(); }
console.log('');
const bad = results.filter(r => !r.ok).length;
console.log((results.length - bad) + '/' + results.length + ' 通过 (real Basic Pitch resume UI test)');
if (bad) process.exitCode = 1;
