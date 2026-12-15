// [test/audio-daw/perf-check.mjs] 4 分钟密集工程播放性能回归（静态层缓存 + 播放头层）
// 前置：node test/audio-transcribe/serve.mjs 8098
import { launch } from '../audio-transcribe/cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, detail){ results.push({name, ok:!!ok, detail}); console.log((ok?'PASS ':'FAIL ')+name+(detail?' -- '+detail:'')); if(!ok) process.exitCode=1; }
const b = await launch({ width: 1500, height: 900, extraArgs: ['--mute-audio','--autoplay-policy=no-user-gesture-required'] });
let p;
try {
  p = await b.newPage(BASE + '/index.html#demo');
  await p.send('Runtime.enable');
  const errs = [];
  p.conn.on('Runtime.exceptionThrown', d => errs.push(String(d.exceptionDetails.exception && d.exceptionDetails.exception.description || d.exceptionDetails.text).slice(0, 300)));
  await p.waitFor('!!window.__bootOk', { timeout: 30000 });
  await sleep(500);
  await p.eval(`(async()=>{
    const N = await import('/js/core/daw-state.js'), P = await import('/js/io/project.js');
    function mk(kind, role, name, n, noteFn){ const t = N.newDawTrack(kind, role, { name }); for (let i = 0; i < n; i++) t.notes.push(noteFn(i)); return t; }
    const kits = [36, 38, 39, 42, 46, 45, 37, 49];
    const tracks = [
      mk('drum', 'drum', '鼓组', 1600, i => N.newNote({ start:i*0.15, dur:.08, pitch:kits[i%8], vel:.8 })),
      mk('mel', 'lead', '主旋律', 900, i => N.newNote({ start:i*0.26, dur:.4, pitch:60+(i%24), vel:.8 })),
      mk('mel', 'bass', '贝斯', 1200, i => N.newNote({ start:i*0.2, dur:.18, pitch:36+(i%12), vel:.8 })),
      mk('mel', 'pad', '和弦垫', 480, i => N.newNote({ start:i*0.5, dur:1.6, pitch:48+(i%12), vel:.6 }))
    ];
    P.applyProjectData({ schema:2, name:'4分钟性能测试', bpm:120, swing:0, meterN:4, meterD:4, masterVol:1, key:'C', mode:'major', keyOct:4, duration:240, tracks });
    P.afterLoad(); await new Promise(r => setTimeout(r, 400));
  })()`);
  /* 1) 稳定的纯绘制指标：120 次播放头推进，不应重新遍历/绘制 4000+ 音符 */
  const overlay = await p.eval(`(async()=>{ const H = (await import('/js/core/util.js')).hooks; for (let i = 0; i < 5; i++) H.view.onTime(i * .2); const t0 = performance.now(); for (let i = 0; i < 120; i++) H.view.onTime(1 + (i * .05) % 230); const ms = performance.now() - t0; return JSON.stringify({ avgMs: +(ms / 120).toFixed(3), totalMs: +ms.toFixed(1) }); })()`);
  const ov = JSON.parse(overlay);
  check('4 分钟工程逐帧播放头开销 < 2ms（静态层缓存）', ov.avgMs < 2, JSON.stringify(ov));
  /* 2) 真实播放：用可信点击唤醒音频并采样帧间隔/长任务 */
  const pr = JSON.parse(await p.eval(`JSON.stringify(document.getElementById('playBtn').getBoundingClientRect().toJSON())`));
  const cx = pr.x + pr.width / 2, cy = pr.y + pr.height / 2;
  const click = async () => {
    await p.send('Input.dispatchMouseEvent', { type:'mousePressed', x:cx, y:cy, button:'left', buttons:1, clickCount:1 });
    await p.send('Input.dispatchMouseEvent', { type:'mouseReleased', x:cx, y:cy, button:'left', buttons:0, clickCount:1 });
  };
  /* 预热音频服务 */
  await click(); await sleep(700);
  await p.eval(`(async()=>{ const E = await import('/js/audio/engine.js'); E.stopPlay(); })()`); await sleep(350);
  let perf = null;
  for (let attempt = 0; attempt < 2 && !perf; attempt++){
    await p.eval(`(()=>{
      if (window.__perfObs) { try { window.__perfObs.disconnect(); } catch(e){} }
      window.__perf = { frames: [], longs: [], last: performance.now(), on: true };
      const raf = () => { if (!window.__perf.on) return; const n = performance.now(); window.__perf.frames.push(n - window.__perf.last); window.__perf.last = n; requestAnimationFrame(raf); };
      requestAnimationFrame(raf);
      try { window.__perfObs = new PerformanceObserver(list => { for (const e of list.getEntries()) window.__perf.longs.push(e.duration); }); window.__perfObs.observe({ entryTypes:['longtask'] }); } catch(e){}
    })()`);
    await click(); await sleep(3200);
    const raw = await p.eval(`(async()=>{ const E = await import('/js/audio/engine.js'), S = await import('/js/core/state.js'); window.__perf.on = false; if (window.__perfObs) { try { window.__perfObs.disconnect(); window.__perfObs = null; } catch(e){} } const f = window.__perf.frames.slice().sort((a,b)=>a-b); const pct = q => f.length ? +f[Math.min(f.length-1, Math.floor(f.length*q))].toFixed(1) : 0; const longs = window.__perf.longs.slice(); const out = { frames: f.length, avg: +(f.reduce((a,b)=>a+b,0) / Math.max(1,f.length)).toFixed(1), p50: pct(.5), p95: pct(.95), p99: pct(.99), max: +(f[f.length-1] || 0).toFixed(1), longCount: longs.length, longSum: +longs.reduce((a,b)=>a+b,0).toFixed(0), longMax: +longs.reduce((a,b)=>Math.max(a,b),0).toFixed(0), time: +E.Play.time.toFixed(2), playing: E.Play.playing, actx: S.actx ? +S.actx.currentTime.toFixed(2) : null, state: S.actx ? S.actx.state : null }; E.stopPlay(); return JSON.stringify(out); })()`);
    const r = JSON.parse(raw);
    if (r.playing && r.time > 0.6) perf = r;
    else { await p.eval(`(async()=>{ const E = await import('/js/audio/engine.js'); E.stopPlay(); })()`); await sleep(300); }
  }
  check('4 分钟密集工程可正常起播', !!perf, JSON.stringify(perf));
  if (perf){
    check('播放帧间隔平滑（p95 < 90ms，无长时间长任务）', perf.p95 < 90 && perf.longMax < 400 && perf.longSum < 1200, JSON.stringify(perf));
  }
  console.log('ERRS', JSON.stringify(errs.slice(0, 8)));
  check('运行期无未捕获异常', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
} finally { await b.close(); }
const bad = results.filter(r => !r.ok).length;
console.log(''); console.log((results.length - bad) + '/' + results.length + ' 通过');
