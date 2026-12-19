// [test/ai/mt3-long-allowed-ui-check.mjs] Stub UI test: long audio can submit MT3 again (long guard removed).
// Preconditions: static server (8098), MT3 stub (port arg). Not a real-model test.
import { launch } from '../audio-transcribe/cdp.mjs';
import { resolve } from 'node:path';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const MT3_URL = process.argv[3] || 'http://127.0.0.1:8795';
const AUDIO = resolve(process.argv[4] || 'models/yourmt3plus/runtime/real_test_61s.wav');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, detail){ results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : '')); if (!ok) process.exitCode = 1; }
const b = await launch({ width: 1400, height: 950, extraArgs: ['--mute-audio'] });
let p;
try {
  p = await b.newPage(BASE + '/index.html#demo');
  await p.send('Runtime.enable');
  const errs = [];
  p.conn.on('Runtime.exceptionThrown', d => errs.push(String(d.exceptionDetails.exception && d.exceptionDetails.exception.description || d.exceptionDetails.text).slice(0, 500)));
  await p.waitFor("!!window.__bootOk && !!document.getElementById('dawCanvas')", { timeout: 30000 });
  await sleep(300);
  await p.eval('(()=>{document.querySelector("#menuBtn").click();document.querySelector("[data-act=transcribe]").click()})()');
  await p.waitFor('!!document.querySelector(".atp-card")', { timeout: 5000 });
  await p.eval('(()=>{var el=document.querySelector("#atpMt3Url");el.value=' + JSON.stringify(MT3_URL) + ';el.dispatchEvent(new Event("change",{bubbles:true}))})()');
  await p.eval('document.querySelector("#atpMt3Check").click()');
  await p.waitFor('(function(){var t=(document.querySelector("#atpMt3Status")||{}).textContent||"";return /在线|未连接/.test(t)})()', { timeout: 15000 });
  const st = await p.eval('document.querySelector("#atpMt3Status").textContent');
  if (!/已加载/.test(st)) {
    await p.eval('document.querySelector("#atpMt3Load").click()');
    await p.waitFor('(function(){var t=(document.querySelector("#atpMt3Status")||{}).textContent||"";return /模型已加载|模型加载失败/.test(t)})()', { timeout: 60000 });
  }
  await p.send('DOM.enable');
  const doc = await p.send('DOM.getDocument', { depth: 1 });
  const q = await p.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#atpFile' });
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [AUDIO] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 30000 });
  await p.waitFor('!document.querySelector("#atpMt3Run").disabled', { timeout: 10000 });
  const info = await p.eval('document.querySelector("#atpMt3AudioInfo").textContent');
  check('长音频提示按 batch 保存断点', /断点/.test(info), info);
  await p.eval('(()=>{var el=document.querySelector("#atpMt3StemFirst"); if(el){el.checked=false; el.dispatchEvent(new Event("change",{bubbles:true}));}})()');
  await p.eval('document.querySelector("#atpMt3Run").click()');
  await p.waitFor('(function(){var t=document.querySelector("#atpStatus").textContent||"";return t.indexOf("YourMT3+ 识别完成")>=0||t.indexOf("YourMT3+ 识别失败")>=0})()', { timeout: 30000 });
  const status = await p.eval('document.querySelector("#atpStatus").textContent');
  check('长音频可以提交 YourMT3+ 并完成（stub）', /识别完成/.test(status) && !/失败/.test(status), status);
  check('长音频不再被安全阀拦截', !/安全全曲时长|任务超时/.test(status), status);
  check('前端运行期无未捕获异常', errs.length === 0, JSON.stringify(errs.slice(0, 4)));
} catch (e) {
  check('测试执行异常', false, (e && e.stack) || String(e));
} finally { await b.close(); }
console.log('');
const bad = results.filter(r => !r.ok).length;
console.log((results.length - bad) + '/' + results.length + ' 通过 (stub UI only)');
if (bad) process.exitCode = 1;
