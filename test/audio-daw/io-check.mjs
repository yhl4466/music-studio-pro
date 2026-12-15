// [test/audio-daw/io-check.mjs] 保存/MIDI/JSON 导入导出/WAV 导出/分享链接/新模型修复回归
// 前置：node test/audio-transcribe/serve.mjs 8098
import { launch } from '../audio-transcribe/cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8098';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
function check(name, ok, detail){ results.push({name, ok:!!ok, detail}); console.log((ok?'PASS ':'FAIL ')+name+(detail?' -- '+detail:'')); if(!ok) process.exitCode=1; }
const near = (a,b,eps=0.011) => Math.abs(a-b) <= eps;
const b = await launch({ width: 1400, height: 900, extraArgs: ['--mute-audio','--autoplay-policy=no-user-gesture-required'] });
let p;
try {
  p = await b.newPage(BASE + '/index.html#demo');
  await p.send('Runtime.enable');
  const errs = [];
  p.conn.on('Runtime.exceptionThrown', d => errs.push(String(d.exceptionDetails.exception && d.exceptionDetails.exception.description || d.exceptionDetails.text).slice(0, 300)));
  await p.waitFor('!!window.__bootOk', { timeout: 30000 });
  await sleep(600);
  /* 捕获 downloadBlob 的 Blob（不真正落盘），后面按扩展名读出来验证 */
  await p.eval(`(()=>{
    window.__downloads=[];
    const origCreate=URL.createObjectURL.bind(URL);
    URL.createObjectURL=function(b){ window.__lastBlob=b; return origCreate(b); };
    const origClick=HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click=function(){
      if(this.download){ const blob=window.__lastBlob; if(blob){ window.__downloads.push({name:this.download,blob}); window.__lastBlob=null; } return; }
      return origClick.apply(this,arguments);
    };
  })()`);
  const setup = JSON.parse(await p.eval(`(async()=>{
    const N=await import('/js/core/daw-state.js'), P=await import('/js/io/project.js');
    const t=N.newDawTrack('mel','lead',{name:'主旋律'});
    t.color='#7c6cff';
    t.notes=[N.newNote({start:1,dur:.5,pitch:60,vel:.8}),N.newNote({start:2,dur:.75,pitch:64,vel:.7})];
    P.applyProjectData({schema:2,name:'IO 测试',bpm:120,swing:0,meterN:3,meterD:4,masterVol:1,key:'C',mode:'major',keyOct:4,duration:6,tracks:[t]});
    P.afterLoad();
    return JSON.stringify({tracks:1,notes:2,bpm:120,meterN:3,meterD:4,dur:6});
  })()`));
  check('准备测试工程（1 轨 2 个音符 / 3/4 拍 / 120BPM）', setup.notes === 2 && setup.meterN === 3, JSON.stringify(setup));
  /* 导出 JSON / MIDI / WAV */
  await p.eval(`(async()=>{const P=await import('/js/io/project.js');P.saveProjectFile();await new Promise(r=>setTimeout(r,30));})()`);
  await p.eval(`(async()=>{const M=await import('/js/io/midi.js');M.exportMidiUI();await new Promise(r=>setTimeout(r,30));})()`);
  await p.eval(`(async()=>{const W=await import('/js/io/wav.js');await W.exportWavUI();})()`);
  await p.waitFor('window.__downloads.length>=3', { timeout: 30000 });
  await sleep(120);
  const dl = JSON.parse(await p.eval(`(async()=>{const out=[];for(const d of window.__downloads){const buf=await d.blob.arrayBuffer();const u=new Uint8Array(buf);out.push({name:d.name,size:buf.byteLength,head:Array.from(u.slice(0,4))});}return JSON.stringify(out)})()`));
  check('可同时导出工程 JSON / MIDI / WAV', dl.length === 3 && dl.some(d=>d.name.endsWith('.mpjson')) && dl.some(d=>d.name.endsWith('.mid')) && dl.some(d=>d.name.endsWith('.wav')), JSON.stringify(dl.map(d=>d.name)));
  /* JSON 内容 */
  const jsonInfo = JSON.parse(await p.eval(`(async()=>{const d=window.__downloads.find(x=>x.name.endsWith('.mpjson'));const j=JSON.parse(await d.blob.text());return JSON.stringify({schema:j.schema,name:j.name,bpm:j.bpm,meterN:j.meterN,meterD:j.meterD,duration:j.duration,notes:j.tracks[0].notes.map(n=>({s:n.start,d:n.dur,p:n.pitch})),hasStep:('steps' in j),hasPat:j.tracks.some(t=>Array.isArray(t.pat))})})()`));
  check('工程 JSON 导出为 schema v2 notes（无网格字段）', jsonInfo.schema===2 && jsonInfo.name==='IO 测试' && jsonInfo.notes.length===2 && !jsonInfo.hasStep && !jsonInfo.hasPat, JSON.stringify(jsonInfo));
  /* MIDI 导出内容：PPQ=480、120BPM → 960 ticks/s；1s/0.5s → 960/1440 */
  const midiInfo = JSON.parse(await p.eval(`(async()=>{const M=await import('/js/io/midi.js');const d=window.__downloads.find(x=>x.name.endsWith('.mid'));const m=M.parseMidi(new Uint8Array(await d.blob.arrayBuffer()));const runs=M.noteRuns(m.events);return JSON.stringify({noteTicks:m.noteTicks,bpm:m.bpm,tempos:m.tempos,timeSigs:m.timeSigs,runs:runs.map(r=>({p:r.note,on:r.on,off:r.off}))})})()`));
  const run60 = (midiInfo.runs||[]).find(r=>r.p===60), run64 = (midiInfo.runs||[]).find(r=>r.p===64);
  check('MIDI 导出时值正确：PPQ=480、120BPM → 960 ticks/s', !!run60 && run60.on===960 && run60.off===1440 && !!run64 && run64.on===1920 && run64.off===2640, JSON.stringify(midiInfo));
  check('MIDI 导出保留 3/4 拍号', Array.isArray(midiInfo.timeSigs) && midiInfo.timeSigs[0] && midiInfo.timeSigs[0].numerator===3 && midiInfo.timeSigs[0].denominator===4, JSON.stringify(midiInfo.timeSigs));
  /* WAV 内容 */
  const wavInfo = JSON.parse(await p.eval(`(async()=>{const d=window.__downloads.find(x=>x.name.endsWith('.wav'));const buf=await d.blob.arrayBuffer();const u=new Uint8Array(buf);const v=new DataView(buf);return JSON.stringify({name:d.name,size:buf.byteLength,riff:String.fromCharCode(u[0],u[1],u[2],u[3]),wave:String.fromCharCode(u[8],u[9],u[10],u[11]),ch:v.getUint16(22,true),sr:v.getUint32(24,true),dataBytes:v.getUint32(40,true)})})()`));
  check('WAV 导出为有效 RIFF/WAVE（44.1kHz、双声道）', wavInfo.riff==='RIFF' && wavInfo.wave==='WAVE' && wavInfo.ch===2 && wavInfo.sr===44100 && wavInfo.dataBytes>0, JSON.stringify(wavInfo));
  /* JSON 导入：先破坏当前工程，再从真实文件输入导入 */
  await p.eval(`(async()=>{const S=await import('/js/core/state.js');S.proj.name='临时';S.proj.tracks[0].notes=[]})()`);
  await p.eval(`(async()=>{const d=window.__downloads.find(x=>x.name.endsWith('.mpjson'));const f=new File([d.blob],'roundtrip.mpjson',{type:'application/json'});const dt=new DataTransfer();dt.items.add(f);const inp=document.getElementById('fileIn');inp.files=dt.files;inp.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await p.waitFor(`(async()=>{const S=await import('/js/core/state.js');return S.proj.name==='IO 测试' && S.proj.tracks.length===1 && S.proj.tracks[0].notes.length===2})()`, { timeout: 8000 });
  const jsonImp = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');return JSON.stringify({name:S.proj.name,n:S.proj.tracks[0].notes.length,notes:S.proj.tracks[0].notes.map(n=>({s:n.start,d:n.dur,p:n.pitch})),meterN:S.proj.meterN})})()`));
  check('JSON 文件导入还原工程（notes/拍号）', jsonImp.name==='IO 测试' && jsonImp.n===2 && jsonImp.meterN===3 && near(jsonImp.notes[0].s,1) && near(jsonImp.notes[1].d,.75), JSON.stringify(jsonImp));
  /* MIDI 导入（导出文件原样导入，验证秒位置/时值往返 + 拍号） */
  await p.eval(`(async()=>{const S=await import('/js/core/state.js');S.proj.bpm=100;S.proj.meterN=4;S.proj.meterD=4})()`);
  await p.eval(`(async()=>{const d=window.__downloads.find(x=>x.name.endsWith('.mid'));const b=await d.blob.arrayBuffer();const f=new File([b],'roundtrip.mid',{type:'audio/midi'});const dt=new DataTransfer();dt.items.add(f);const inp=document.getElementById('midiFileIn');inp.files=dt.files;inp.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await p.waitFor(`(async()=>{const S=await import('/js/core/state.js');const n=S.proj.tracks.flatMap(t=>t.notes);return S.proj.bpm===120 && S.proj.meterN===3 && n.length===2})()`, { timeout: 8000 });
  const midiImp = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');const n=S.proj.tracks.flatMap(t=>t.notes).sort((a,b)=>a.start-b.start);return JSON.stringify({bpm:S.proj.bpm,meterN:S.proj.meterN,meterD:S.proj.meterD,notes:n.map(x=>({s:+x.start.toFixed(3),d:+x.dur.toFixed(3),p:x.pitch})),hasPat:S.proj.tracks.some(t=>t.pat)})})()`));
  check('MIDI 文件导入往返：秒位置/时值/拍号一致', midiImp.meterN===3 && midiImp.notes.length===2 && near(midiImp.notes[0].s,1) && near(midiImp.notes[0].d,.5) && near(midiImp.notes[1].s,2) && near(midiImp.notes[1].d,.75), JSON.stringify(midiImp));
  /* 变速 MIDI 导入：480 PPQ；0~480 tick 用 120BPM，480 tick 之后改 240BPM；3/4 拍 */
  const tempoInfo = JSON.parse(await p.eval(`(async()=>{
    const M=await import('/js/io/midi.js');
    const d=[];
    M.pushME(d,0,0xff,0x51,0x03,0x07,0xa1,0x20);
    M.pushME(d,0,0xff,0x58,4,3,2,24,8);
    M.pushME(d,0,0xff,0x03,5,0x50,0x69,0x61,0x6e,0x6f);
    M.pushVLQ(d,0); d.push(0x90,60,100);
    M.pushVLQ(d,480); d.push(0xff,0x51,0x03,0x03,0xd0,0x90);
    M.pushVLQ(d,0); d.push(0x80,60,0);
    M.pushVLQ(d,0); d.push(0x90,64,100);
    M.pushVLQ(d,480); d.push(0x80,64,0);
    M.pushVLQ(d,0); d.push(0x90,67,100);
    M.pushVLQ(d,480); d.push(0x80,67,0);
    M.pushVLQ(d,0); d.push(0,0xff,0x2f,0);
    const bytes=M.buildMidi([d]);
    window.__tempoMidi=Array.from(bytes);
    const parsed=M.parseMidi(bytes);
    const map=M.buildMidiTimeMap(parsed, (parsed.noteTicks||120)*4);
    return JSON.stringify({tempos:parsed.tempos,bpm:parsed.bpm,timeSigs:parsed.timeSigs,map:map.segments,sec:map.secOf(1440)})
  })()`));
  check('parseMidi 保留完整 Tempo Map（不再只有最后 BPM）', tempoInfo.tempos.length===2 && tempoInfo.bpm===120 && tempoInfo.tempos[0].usPerQuarter===500000 && tempoInfo.tempos[1].usPerQuarter===250000 && near(tempoInfo.sec,1.0,0.001), JSON.stringify(tempoInfo));
  await p.eval(`(async()=>{const f=new File([new Uint8Array(window.__tempoMidi)],'tempo.mid',{type:'audio/midi'});const dt=new DataTransfer();dt.items.add(f);const inp=document.getElementById('midiFileIn');inp.files=dt.files;inp.dispatchEvent(new Event('change',{bubbles:true}))})()`);
  await p.waitFor(`(async()=>{const S=await import('/js/core/state.js');const n=S.proj.tracks.flatMap(t=>t.notes);return n.length===3 && n.some(x=>x.pitch===60) && n.some(x=>x.pitch===64) && n.some(x=>x.pitch===67)})()`, { timeout: 8000 });
  const tempoImp = JSON.parse(await p.eval(`(async()=>{const S=await import('/js/core/state.js');const n=S.proj.tracks.flatMap(t=>t.notes).sort((a,b)=>a.start-b.start);return JSON.stringify({bpm:S.proj.bpm,meterN:S.proj.meterN,notes:n.map(x=>({s:+x.start.toFixed(3),d:+x.dur.toFixed(3),p:x.pitch})),hasPat:S.proj.tracks.some(t=>t.pat)})})()`));
  const byP = {}; for(const n of tempoImp.notes) byP[n.p] = n;
  check('变速 MIDI 导入：各音符按所在 Tempo 段换算为正确秒位置/时值', tempoImp.bpm===120 && tempoImp.meterN===3 && byP[60] && near(byP[60].s,0,0.01) && near(byP[60].d,.5) && byP[64] && near(byP[64].s,.5) && near(byP[64].d,.25) && byP[67] && near(byP[67].s,.75) && near(byP[67].d,.25), JSON.stringify(tempoImp));
  /* 自动保存/读取 */
  const auto = JSON.parse(await p.eval(`(async()=>{const P=await import('/js/io/project.js'),S=await import('/js/core/state.js'),ST=await import('/js/core/storage.js');const r=P.autosaveNow({forceArchive:true});const raw=localStorage.getItem(ST.LS_KEY);const saved=JSON.parse(raw);S.proj.name='被修改';const ok=P.loadAutosave();P.afterLoad();return JSON.stringify({saveOk:r.ok,schema:saved.schema,name:saved.name,savedNotes:saved.tracks.reduce((a,t)=>a+t.notes.length,0),loadOk:ok,restored:S.proj.name})})()`));
  check('自动保存 / 读取工程（schema v2 notes）', auto.saveOk && auto.schema===2 && auto.name==='IO 测试' && auto.savedNotes===3 && auto.loadOk && auto.restored==='IO 测试', JSON.stringify(auto));
  /* 分享链接往返 */
  const share = JSON.parse(await p.eval(`(async()=>{const SH=await import('/js/io/share.js'),S=await import('/js/core/state.js');const h=await SH.buildShareHash();const before=S.proj.tracks.reduce((a,t)=>a+t.notes.length,0);location.hash=h.hash;const ok=await SH.loadShareFromHash();const after=S.proj.tracks.reduce((a,t)=>a+t.notes.length,0);return JSON.stringify({ok,codec:h.codec,kb:+h.kb.toFixed(1),before,after,schema:S.proj.schema,name:S.proj.name})})()`));
  check('分享链接编码 → 解码还原工程', share.ok && share.schema===2 && share.before===3 && share.after===3 && share.name==='IO 测试', JSON.stringify(share));
  /* 作品库：侧栏「保存当前工程」（此前 uid 未导入会报 uid is not defined） */
  const lib = JSON.parse(await p.eval(`(async()=>{
    const ST=await import('/js/core/storage.js');
    document.querySelector('.stab[data-tab="lib"]').click();
    await new Promise(r=>setTimeout(r,200));
    const body=document.getElementById('sideBody');
    const btn=body ? Array.from(body.querySelectorAll('button')).find(b=>/保存当前工程/.test(b.textContent)) : null;
    const before=ST.libRead().length;
    if(btn) btn.click();
    await new Promise(r=>setTimeout(r,250));
    const list=ST.libRead();
    const top=list[0];
    let schema=null; try{ schema=top ? JSON.parse(top.data).schema : null; }catch(e){}
    return JSON.stringify({before, after:list.length, name:top && top.name, hasId:!!(top && top.id), schema, toast:document.getElementById('toasts').textContent.slice(-140), btn:!!btn});
  })()`));
  check('作品库「保存当前工程」不再报 uid 未定义', lib.btn===true && lib.after===lib.before+1 && lib.hasId && lib.schema===2 && lib.name==='IO 测试' && !/保存失败/.test(lib.toast), JSON.stringify(lib));
  /* 新模型修复：长工程声部上限 & 节拍器独立排程 */
  const fixes = JSON.parse(await p.eval(`(async()=>{const SY=await import('/js/audio/synth.js'),E=await import('/js/audio/engine.js');const many=Array.from({length:1024},()=>({start:0,dur:.1,pitch:60,vel:.8}));return JSON.stringify({longDur:SY.voiceLimit({duration:200,tracks:[]}),short:SY.voiceLimit({duration:20,tracks:[]}),manyNotes:SY.voiceLimit({duration:20,tracks:[{notes:many}]}),fewNotes:SY.voiceLimit({duration:20,tracks:[{notes:many.slice(0,20)}]}),metro1:E.nextMetroBeats(0,0,1.3,.5),metro2:E.nextMetroBeats(0,.3,1.0,.5)})})()`));
  check('长工程声部上限按 duration≥120s 或 notes≥1024 触发 64', fixes.longDur===64 && fixes.short===48 && fixes.manyNotes===64 && fixes.fewNotes===48, JSON.stringify(fixes));
  check('节拍器排程独立于音符调度进度（_metroNext 自身推进）', JSON.stringify(fixes.metro1.beats)===JSON.stringify([0,.5,1]) && fixes.metro1.next===1.5 && JSON.stringify(fixes.metro2.beats)===JSON.stringify([.5]) && fixes.metro2.next===1, JSON.stringify({m1:fixes.metro1,m2:fixes.metro2}));
  console.log('ERRS', JSON.stringify(errs.slice(0, 8)));
  check('运行期无未捕获异常', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
} finally { await b.close(); }
const bad = results.filter(r => !r.ok).length;
console.log(''); console.log((results.length - bad) + '/' + results.length + ' 通过');
