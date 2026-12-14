// [test/audio-transcribe/regress-check.mjs] 原有功能回归 + 新面板与主题共存
import { launch } from './cdp.mjs';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
mkdirSync('test/audio-transcribe/out', { recursive: true });
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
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

  // 1. 帮助弹窗（本次改过文案）能打开，且包含新章节
  const help = await p.eval('(()=>{document.querySelector("#menuBtn").click();document.querySelector("[data-act=help]").click();var c=document.querySelector(".modal-card");return {open:!!c,txt:c?c.textContent:""}})()');
  check('帮助弹窗可打开', help.open === true);
  check('帮助里有「从音频识别乐谱」章节', /从音频识别乐谱/.test(help.txt));
  await p.eval('(()=>{var e=document.querySelector("#helpClose");if(e)e.click();else document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape"}))})()');
  await sleep(500);

  // 2. 侧栏三个 tab 都能渲染
  const tabs = await p.eval('(()=>{var out={};document.querySelectorAll(".stab").forEach(function(b){b.click();var body=document.querySelector("#sideBody");out[b.dataset.tab]=body?body.children.length:0});return out})()');
  check('侧栏 AI / 轨道 / 作品库 三个 tab 正常渲染', tabs.ai > 0 && tabs.track > 0 && tabs.lib > 0, JSON.stringify(tabs));

  // 3. 添加音轨 / 撤销
  const add = await p.eval('(async()=>{var s=await import("/js/core/state.js");var P=await import("/js/io/project.js");var n0=s.proj.tracks.length;document.querySelector("#menuBtn").click();document.querySelector("[data-act=addLead]").click();await new Promise(function(r){setTimeout(r,150)});var n1=s.proj.tracks.length;P.doUndo();await new Promise(function(r){setTimeout(r,150)});return {n0:n0,n1:n1,n2:s.proj.tracks.length}})()');
  check('菜单添加音轨 + 撤销仍正常', add.n1 === add.n0 + 1 && add.n2 === add.n0, JSON.stringify(add));

  // 4. MIDI 导出流程（不下载到磁盘，只验证生成与提示）
  const midi = await p.eval('(async()=>{var M=await import("/js/io/midi.js");var ok=true,err="";try{M.exportMidiUI()}catch(e){ok=false;err=String(e)}var toastEl=document.querySelector("#toasts");return {ok:ok,err:err,toast:toastEl?toastEl.textContent.slice(0,40):""}})()');
  check('MIDI 导出仍可执行且无异常', midi.ok === true && /已导出 MIDI/.test(midi.toast), JSON.stringify(midi));

  // 5. 浅色主题（cream）下打开识别面板：卡片/画布仍按主题取色
  const panel = await p.eval('(()=>{document.documentElement.dataset.theme="cream";document.querySelector("#menuBtn").click();document.querySelector("[data-act=transcribe]").click();var c=document.querySelector(".atp-card");if(!c)return {open:false};var cs=getComputedStyle(c);var accent=getComputedStyle(document.documentElement).getPropertyValue("--acc").trim();return {open:true,bg:cs.backgroundColor,accent:accent}})()');
  await sleep(400);
  check('浅色主题下能打开识别面板', panel.open === true, JSON.stringify(panel));
  check('面板底色跟随主题（浅色）', /rgb\(2[0-9][0-9], 2[0-9][0-9], 2[0-9][0-9]\)/.test(panel.bg || ''), panel.bg);
  // 在浅色主题里载入音频并识别，确认画布用主题色画出内容
  await p.send('DOM.enable');
  const doc = await p.send('DOM.getDocument', { depth: 1 });
  const q = await p.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#atpFile' });
  await p.send('DOM.setFileInputFiles', { nodeId: q.nodeId, files: [process.cwd() + '/test/audio-transcribe/fixtures/melody.wav'] });
  await p.waitFor("document.querySelector('#atpInfo').textContent.includes('时长')", { timeout: 20000 });
  /* 主题/画布只验证 UI 取色，用最快的兜底后端即可（模型推理在 e2e 里覆盖） */
  await p.eval('(()=>{var s=document.querySelector("#atpBackend");s.value="mono-dsp";s.dispatchEvent(new Event("change",{bubbles:true}))})()');
  await p.eval('document.querySelector("#atpRun").click()');
  await p.waitFor("!document.querySelector('#atpResSec').hidden", { timeout: 120000 });
  const lightPaint = await p.eval('(()=>{var c=document.querySelector("#atpWave");var d=c.getContext("2d").getImageData(0,0,c.width,c.height).data;var n=0;for(var i=0;i<d.length;i+=4){if(d[i+3]>0)n++}var r=document.querySelector("#atpRoll");var d2=r.getContext("2d").getImageData(0,0,r.width,r.height).data;var n2=0;for(var k=0;k<d2.length;k+=4){if(d2[k+3]>0)n2++}return {wave:n,roll:n2}})()');
  check('浅色主题下波形与钢琴卷帘都有内容', lightPaint.wave > 5000 && lightPaint.roll > 5000, JSON.stringify(lightPaint));
  await p.eval('document.querySelector("#atpClose").click()');
  await sleep(500);

  // 6. 取消分析
  const cancel = await p.eval('(async()=>{document.querySelector("#menuBtn").click();document.querySelector("[data-act=transcribe]").click();return !!document.querySelector(".atp-card")})()');
  check('面板可重复打开', cancel === true);
  await p.eval('document.querySelector("#menuBtn").click()');
  await p.eval('document.querySelector("[data-act=transcribe]").click()');
  await sleep(300);
  writeFileSync(join('test/audio-transcribe/out', '06-light-theme.png'), await p.screenshot());
  await p.eval('document.querySelector("#atpClose").click()');
  await sleep(400);
} finally {
  await b.close();
}
const bad = results.filter(r => !r.ok).length;
console.log('');
console.log((results.length - bad) + '/' + results.length + ' 通过');
if (bad) process.exitCode = 1;