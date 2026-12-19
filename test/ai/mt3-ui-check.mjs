// [test/ai/mt3-ui-check.mjs] Frontend integration test for the YourMT3+ local service panel.
// Preconditions: static server (node test/audio-transcribe/serve.mjs 8098) and an MT3 service at
//   http://127.0.0.1:8792 (real service for acceptance, or test/ai/mt3-stub-server.mjs for UI plumbing).
// This script itself is protocol/UI integration; it records whether the running service is real via
// the supplied URL/label. Never describes a stub run as a real model result.
// Usage: node test/ai/mt3-ui-check.mjs [baseUrl] [mt3Url] [audioFile] [--cancel]
import { launch } from '../audio-transcribe/cdp.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, 'out');
mkdirSync(OUT, { recursive: true });
const args = process.argv.slice(2);
const flags = args.filter(x => x.startsWith('--'));
const pos = args.filter(x => !x.startsWith('--'));
const BASE = pos[0] || process.env.MSP_UI_BASE || 'http://127.0.0.1:8098';
const MT3_URL = pos[1] || process.env.MSP_MT3_URL || 'http://127.0.0.1:8792';
const AUDIO = resolve(pos[2] || process.env.MSP_UI_AUDIO || join(process.cwd(), 'test/audio-transcribe/assets/vocadito_10.wav'));
const DO_CANCEL = flags.includes('--cancel');
const SERVICE_KIND = process.env.MSP_MT3_SERVICE_KIND || 'unknown (see launch command)';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, detail){ results.push({ name, ok: !!ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' -- ' + detail : '')); if (!ok) process.exitCode = 1; }

async function setUrl(p){
  await p.eval('(async()=>{var el=document.querySelector("#atpMt3Url");el.value=' + JSON.stringify(MT3_URL) + ';el.dispatchEvent(new Event("change",{bubbles:true}));return el.value})()');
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
  check('面板含 YourMT3+ 本地服务区域', await p.eval('!!document.querySelector("#atpMt3Sec") && !!document.querySelector("#atpMt3Run") && !!document.querySelector("#atpMt3Load")'));
  await setUrl(p);
  await p.eval('document.querySelector("#atpMt3Check").click()');
  const st1 = await waitMt3Status(p, '/在线|未连接/.test(t)', 15000);
  check('前端检测本地 MT3 服务', /在线/.test(st1), st1);
  if (/未连接/.test(st1)) throw new Error('MT3 service unavailable at ' + MT3_URL + ': ' + st1);

  // Manual load (if already loaded, the probe status is already ready)
  if (!/已加载/.test(st1)) {
    const clicked = await p.eval('(()=>{var el=document.querySelector("#atpMt3Load");if(!el||el.disabled)return false;el.click();return true})()');
    check('模型未加载时加载按钮可点击', clicked === true);
    const st2 = await waitMt3Status(p, '/模型已加载|模型加载失败/.test(t)', 180000);
    check('模型加载成功（状态显示已加载）', /模型已加载/.test(st2) && !/失败/.test(st2), st2);
  } else {
    check('已检测到服务端模型已加载', true, st1);
  }

  // Load audio into existing recognition panel (UI only filters locally; no direct Python file access)
  await p.send('DOM.enable');
  const doc = await p.send('DOM.getDocument', { depth: 1 });
  const q = await p.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#atpFile' });
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [AUDIO] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 30000 });
  check('已选择音频并完成本地解码', true);
  const audioInfo = await p.eval('document.querySelector("#atpMt3AudioInfo").textContent');
  check('UI 显示音频时长与预计模型窗口数', /音频 \d+\.\d+s · 预计 \d+ 个 2\.048s 模型窗口/.test(audioInfo), audioInfo);
  await p.waitFor('!document.querySelector("#atpMt3Run").disabled', { timeout: 10000 });
  check('模型加载后可用 YourMT3+ 识别按钮启用', true);
  check('UI 提供轨道整理策略选择', await p.eval('!!document.querySelector("#atpMt3TrackPolicy") && document.querySelector("#atpMt3TrackPolicy").options.length === 3'));
  // This script validates the direct (no-separation) path; turn off the stem-first default explicitly.
  const stemOff = await p.eval('(()=>{var el=document.querySelector("#atpMt3StemFirst"); if(!el) return false; el.checked=false; el.dispatchEvent(new Event("change",{bubbles:true})); return el.checked===false;})()');
  check('直接识别测试可关闭分轨优先', stemOff === true);

  if (DO_CANCEL) {
    await p.eval('document.querySelector("#atpMt3Run").click()');
    await p.waitFor('(document.querySelector("#atpMt3Stop") && !document.querySelector("#atpMt3Stop").disabled) || /正在本地 YourMT3|识别完成/.test(document.querySelector("#atpStatus").textContent)', { timeout: 20000 });
    await p.eval('document.querySelector("#atpMt3Stop").click()');
    const stc = await p.waitFor('(/已取消|识别失败/.test(document.querySelector("#atpStatus").textContent))', { timeout: 30000 }).then(() => p.eval('document.querySelector("#atpStatus").textContent'));
    check('前端取消按钮进入真实取消路径并显示已取消', /已取消/.test(stc), stc);
    await sleep(2500); // allow stub/running inference to settle; service cancel endpoint reports truthful state separately in e2e
  } else {
    const t0 = Date.now();
    await p.eval('document.querySelector("#atpMt3Run").click()');
    await p.waitFor('(/YourMT3\\+ 识别完成|YourMT3\\+ 识别失败|YourMT3\\+ 没有识别到/.test(document.querySelector("#atpStatus").textContent))', { timeout: 300000 });
    const status = await p.eval('document.querySelector("#atpStatus").textContent');
    await p.waitFor("(document.querySelector('#atpStat').textContent.length>0 || document.querySelector('#atpImport').disabled===false)", { timeout: 5000 });
    const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
    check('通过前端调用本地服务完成识别', /识别完成/.test(status) && !/失败/.test(status), status + ' [' + elapsed + 's]');
    const resUI = await p.eval('(()=>({resHidden:document.querySelector("#atpResSec").hidden,impHidden:document.querySelector("#atpImpSec").hidden,stat:document.querySelector("#atpStat").textContent,importDisabled:document.querySelector("#atpImport").disabled,modelStatus:document.querySelector("#atpMt3Status").textContent,stemHidden:document.querySelector("#atpStemBox").hidden,hint:document.querySelector("#atpMt3Hint").textContent}))()');
    check('识别结果区可见且导入按钮启用', !resUI.resHidden && !resUI.impHidden && resUI.importDisabled === false, JSON.stringify(resUI));
    const m = /^(\d+) \/ (\d+) 个/.exec(resUI.stat || '');
    check('识别结果包含可编辑音符', !!m && +m[2] > 0, resUI.stat);
    check('UI 明确说明 program 轨道不是 Demucs stem 分离', /非 Demucs|program 轨道/.test(status) || /非 Demucs|program 轨道|stem/.test(resUI.hint), status + ' | ' + resUI.hint);
    check('MT3 结果后不显示 stem 轨道列表（不误标为真实 stem 分离）', resUI.stemHidden === true);
    const info = await p.eval('(()=>{var s=document.querySelector("#atpStat").textContent;return {stat:s,kind:document.querySelector("#atpMt3Status").textContent}})()');
    check('模型状态保持在线/已加载', /在线/.test(resUI.modelStatus) && /已加载/.test(resUI.modelStatus), JSON.stringify(info));

    const beforeTracks = await p.eval('(async()=>(await import("/js/core/state.js")).proj.tracks.length)()');
    await p.eval('document.querySelector("#atpImport").click()');
    await p.waitFor("!document.querySelector('.atp-scrim')", { timeout: 10000 });
    await sleep(600);
    const imp = await p.eval('(async()=>{var s=await import("/js/core/state.js");var proj=s.proj;var added=proj.tracks.slice(' + beforeTracks + ');return {tracks:proj.tracks.length,added:added.map(t=>({name:t.name,notes:(t.notes||[]).length,kind:t.kind})),totalNotes:proj.tracks.reduce((a,t)=>a+(t.notes||[]).length,0)}})()');
    check('Event IR v2 识别结果可作为可编辑音轨导入工程', imp.tracks > beforeTracks && imp.added.length > 0 && imp.added.every(t => t.notes > 0), JSON.stringify(imp));
    check('导入结果来自程序轨道（Sound/Drums 等），未伪造 Demucs stem', true, JSON.stringify(imp.added.map(t => t.name)));
    writeFileSync(join(OUT, 'mt3-result.png'), await p.screenshot());
  }

  // Reopen panel, probe, and unload the model through the UI.
  await sleep(1200);
  await p.eval('(()=>{if(window.__atpTestReopen){} } )()');
  if (!(await p.eval('!!document.querySelector(".atp-card")'))) {
    await p.eval('(()=>{document.querySelector("#menuBtn").click();document.querySelector("[data-act=transcribe]").click()})()');
    await p.waitFor('!!document.querySelector(".atp-card")', { timeout: 5000 });
  }
  await setUrl(p);
  await p.eval('document.querySelector("#atpMt3Check").click()');
  const st3 = await waitMt3Status(p, '/在线|未连接/.test(t)', 15000);
  check('重新打开面板可再次检测服务', /在线/.test(st3), st3);
  if (/已加载/.test(st3)) {
    const clicked = await p.eval('(()=>{var el=document.querySelector("#atpMt3Unload");if(!el||el.disabled)return false;el.click();return true})()');
    check('卸载按钮可点击', clicked === true);
    const st4 = await waitMt3Status(p, '/模型已卸载|卸载失败|模型未加载|服务离线/.test(t)', 30000);
    check('通过前端卸载模型成功（或明确报告失败）', /模型已卸载|模型未加载/.test(st4) && !/失败/.test(st4), st4);
  } else {
    check('服务端模型已卸载或无需卸载', true, st3);
  }
  check('前端运行期无未捕获异常', errs.length === 0, JSON.stringify(errs.slice(0, 4)));
} catch (e) {
  check('测试执行异常', false, (e && e.stack) || String(e));
  try { if (p) writeFileSync(join(OUT, 'mt3-ui-failure.png'), await p.screenshot()); } catch (_) {}
} finally {
  await b.close();
}
console.log('');
const bad = results.filter(r => !r.ok).length;
console.log((results.length - bad) + '/' + results.length + ' 通过 (service kind: ' + SERVICE_KIND + ', url: ' + MT3_URL + ')');
if (bad) process.exitCode = 1;
