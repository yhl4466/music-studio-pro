// [test/ai/mt3-stem-ui-check.mjs] Stub UI integration for stem-first MT3 mode.
// Preconditions: static server (8098), MT3 stub (port arg), separation stub (port arg).
// This is a protocol/UI test only; NOT a real model acceptance run.
// Usage: node test/ai/mt3-stem-ui-check.mjs [baseUrl] [mt3Url] [sepUrl] [audioFile]
import { launch } from '../audio-transcribe/cdp.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
mkdirSync(join(here, 'out'), { recursive: true });
const args = process.argv.slice(2);
const BASE = args[0] || 'http://127.0.0.1:8098';
const MT3_URL = args[1] || 'http://127.0.0.1:8795';
const SEP_URL = args[2] || 'http://127.0.0.1:8788';
const AUDIO = resolve(args[3] || join(process.cwd(), 'test/audio-transcribe/assets/vocadito_10.wav'));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, detail){ results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : '')); if (!ok) process.exitCode = 1; }
async function setInput(p, sel, value){
  await p.eval('(function(){var el=document.querySelector(' + JSON.stringify(sel) + ');if(!el)return false;el.value=' + JSON.stringify(value) + ';el.dispatchEvent(new Event("change",{bubbles:true}));return true})()');
}
async function waitMt3Status(p, pattern, timeout){
  await p.waitFor('(function(){var t=(document.querySelector("#atpMt3Status")||{}).textContent||"";return ' + pattern + '})()', { timeout: timeout || 120000 });
  return p.eval('document.querySelector("#atpMt3Status").textContent');
}
const b = await launch({ width: 1500, height: 1000, extraArgs: ['--mute-audio', '--autoplay-policy=no-user-gesture-required'] });
let p;
try {
  p = await b.newPage(BASE + '/index.html#demo');
  await p.send('Runtime.enable');
  const errs = [];
  p.conn.on('Runtime.exceptionThrown', d => errs.push(String(d.exceptionDetails.exception && d.exceptionDetails.exception.description || d.exceptionDetails.text).slice(0, 500)));
  await p.waitFor("!!window.__bootOk && !!document.getElementById('dawCanvas')", { timeout: 30000 });
  await sleep(400);
  await p.eval('(()=>{document.querySelector("#menuBtn").click();var mi=document.querySelector("[data-act=transcribe]");if(!mi)return "no-menu";mi.click();return !!document.querySelector(".atp-card")})()');
  await p.waitFor('!!document.querySelector(".atp-card")', { timeout: 5000 });
  check('面板含分轨优先复选项', await p.eval('!!document.querySelector("#atpMt3StemFirst") && document.querySelector("#atpMt3StemFirst").checked === true'));
  await setInput(p, '#atpMt3Url', MT3_URL);
  await setInput(p, '#atpSepUrl', SEP_URL);
  await p.eval('document.querySelector("#atpMt3Check").click()');
  const st1 = await waitMt3Status(p, '/在线|未连接/.test(t)', 15000);
  check('分轨 UI 测试连接 MT3 stub', /在线/.test(st1), st1);
  if (!/已加载/.test(st1)) {
    await p.eval('document.querySelector("#atpMt3Load").click()');
    const st2 = await waitMt3Status(p, '/模型已加载|模型加载失败/.test(t)', 60000);
    check('模型加载成功（stub）', /模型已加载/.test(st2) && !/失败/.test(st2), st2);
  }
  await p.send('DOM.enable');
  const doc = await p.send('DOM.getDocument', { depth: 1 });
  const q = await p.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#atpFile' });
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [AUDIO] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 30000 });
  await p.waitFor('!document.querySelector("#atpMt3Run").disabled', { timeout: 10000 });
  const t0 = Date.now();
  await p.eval('document.querySelector("#atpMt3Run").click()');
  await p.waitFor('(/识别完成|识别失败|没有识别到/.test(document.querySelector("#atpStatus").textContent))', { timeout: 180000 });
  const status = await p.eval('document.querySelector("#atpStatus").textContent');
  await p.waitFor("(document.querySelector('#atpStat').textContent.length>0 || document.querySelector('#atpImport').disabled===false)", { timeout: 5000 });
  check('分轨识别完成', /识别完成/.test(status) && !/失败/.test(status), status + ' [' + ((Date.now()-t0)/1000).toFixed(1) + 's]');
  check('状态说明分轨优先', /YourMT3\+ 分轨优先/.test(status), status);
  const ui = await p.eval('(()=>({stemHidden:document.querySelector("#atpStemBox").hidden,stemRows:document.querySelectorAll("#atpStemBox input[type=checkbox]").length,stat:document.querySelector("#atpStat").textContent,impDisabled:document.querySelector("#atpImport").disabled,resHidden:document.querySelector("#atpResSec").hidden}))()');
  check('分轨结果来自 4 个 stem（other 保留 2 轨）', ui.stemHidden === false && ui.stemRows === 4 && /6 \/ 6 个音/.test(ui.stat), JSON.stringify(ui));
  const before = await p.eval('(async()=>(await import("/js/core/state.js")).proj.tracks.length)()');
  await p.eval('document.querySelector("#atpImport").click()');
  await p.waitFor("!document.querySelector('.atp-scrim')", { timeout: 10000 });
  await sleep(600);
  const imp = await p.eval('(async()=>{var s=await import("/js/core/state.js");var proj=s.proj;var added=proj.tracks.slice(' + before + ');return {added:added.map(t=>({name:t.name,notes:(t.notes||[]).length,kind:t.kind}))}})()');
  const labels = imp.added.map(t => t.name).join('|');
  check('导入 4 个 stem 音轨（other 2 轨，共 5 轨）', imp.added.length === 5 && ['人声','鼓组','贝斯','其他'].every(x => labels.indexOf(x) >= 0) && labels.indexOf('其他 · Acoustic Piano') >= 0 && labels.indexOf('其他 · Strings') >= 0, JSON.stringify(imp.added));
  writeFileSync(join(here, 'out', 'mt3-stem-result.png'), await p.screenshot());
  check('前端运行期无未捕获异常', errs.length === 0, JSON.stringify(errs.slice(0, 4)));
} catch (e) {
  check('测试执行异常', false, (e && e.stack) || String(e));
  try { if (p) writeFileSync(join(here, 'out', 'mt3-stem-failure.png'), await p.screenshot()); } catch (_) {}
} finally {
  await b.close();
}
console.log('');
const bad = results.filter(r => !r.ok).length;
console.log((results.length - bad) + '/' + results.length + ' 通过 (stub UI only; mt3=' + MT3_URL + ', sep=' + SEP_URL + ')');
if (bad) process.exitCode = 1;
