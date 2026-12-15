/* [midi.js] source: Pro.html 2496-2787（SMF 格式 1 导出 / 导入） */
import { proj, meterN, meterD } from '../core/state.js';
import { KIT, SCALES, ROLES } from '../core/theory.js';
import { newDawTrack, newNote, ensureProjectDuration } from '../core/daw-state.js';
import { toast, downloadBlob, UI, hooks } from '../core/util.js';
import { beginEdit, commitEdit, markDirtyUI, setPendingPre } from './project.js';
import { rebuildEvents } from '../audio/engine.js';

/* 最近一次导出的 MIDI 字节（原 window.__lastMidi → 模块内私有） */
let lastMidiBlob=null;
/* =========================================================================
   6d. MIDI 导出 / 导入（标准 SMF 格式 1）
   ========================================================================= */
export const GM_DRUMS={36:0,35:0,38:1,40:1,39:2,42:3,44:3,54:3,46:4,26:4,37:6,41:5,43:5,45:5,47:5,48:5,50:5,49:7,57:7,51:7,55:7};
export const KIT_MIDI={0:36,1:38,2:39,3:42,4:46,5:45,6:37,7:49};
/* 收集一轨的 MIDI 事件：[tick,note,status,vel]（schema v2：直接来自 track.notes）
   ppq = 每四分音符的 tick 数（导出传 480）；120 BPM × 480 PPQ = 960 ticks/s。 */
export function notesOfTrack(t,ti,ppq){
  const out = [];
  const bpm = Math.max(20, +proj.bpm || 120);
  const tickPerSec = Math.max(1, +ppq || 480) * (bpm / 60);
  const velOf = v => Math.max(1, Math.min(127, Math.round((v == null ? .8 : v) * 127)));
  for (const n of (t.notes || [])){
    if (!n || !(n.dur > 0)) continue;
    const st = Math.round((+n.start || 0) * tickPerSec);
    const ed = Math.max(st + 1, Math.round(((+n.start || 0) + (+n.dur || 0)) * tickPerSec));
    const pitch = Math.max(0, Math.min(127, Math.round(+n.pitch || 60)));
    out.push([st, pitch, 90, velOf(n.vel)]);
    out.push([ed, pitch, 80, 0]);
  }
  return out;
}
export function exportMidiUI(){
  try{
    if(!proj.tracks.length){toast('没有可导出的音符','err');return}
    rebuildEvents();
    const PPQ=480;
    const tb=tempoBytes();
    // 指挥轨：tempo + 4/4 拍号
    const cond=[];
    pushME(cond,0,0xff,0x51,3,tb[0],tb[1],tb[2]);
    // 拍号：nn dd（2 的幂）cc（每拍 MIDI 时钟）bb（每四分音符的 32 分音符数=8）
    const denExp=Math.round(Math.log2(meterD()));
    const clocks=Math.round(24*(4/meterD()));
    pushME(cond,0,0xff,0x58,4,meterN(),denExp,clocks,8);
    cond.push(0,0xff,0x2f,0);
    const tracks=[cond];
    // 各轨：鼓合并到通道9，旋律按轨分通道
    const merged={};
    proj.tracks.forEach((t,ti)=>{
      const ch=(t.kind==='drum')?9:(ti%9);
      const key=(t.kind==='drum')?'d9':'m'+ch;
      merged[key]=merged[key]||{ch,events:[],role:(t.kind==='drum'?'drumkit':(t.role||'lead'))};
      const ev=merged[key].events;
      notesOfTrack(t,ti,PPQ).forEach(n=>ev.push(n));
    });
    for(const key in merged){
      const m=merged[key];
      m.events.sort((a,b)=>a[0]-b[0]||((a[2]&0xf0)-(b[2]&0xf0)));
      const data=[];
      // 轨道名元数据：role:bass / role:pad / role:drumkit … 便于导入还原与宿主显示
      const nm=strBytes('role:'+(m.role||'custom')+';key:'+proj.key+';mode:'+proj.mode+';oct:'+proj.keyOct);
      pushME(data,0,0xff,0x03,nm.length,...nm);
      let last=0;
      m.events.forEach(ev=>{
        const dt=Math.max(0,ev[0]-last);last=ev[0];
        pushVLQ(data,dt);
        data.push((ev[2]===90?0x90:0x80)|m.ch,ev[1],ev[3]);
      });
      data.push(0,0xff,0x2f,0);
      tracks.push(data);
    }
    const blob=new Blob([buildMidi(tracks)],{type:'audio/midi'});
    lastMidiBlob=buildMidi(tracks);
    downloadBlob(blob,(proj.name||'song').replace(/[\\/:*?"<>|]/g,'_')+'.mid');
    toast('已导出 MIDI（'+(Object.keys(merged).length)+' 轨）','ok');
  }catch(e){toast('MIDI 导出失败：'+e.message,'err')}
}
export function tempoBytes(){
  const us=Math.round(60000000/Math.max(20, proj.bpm || 120));
  return [(us>>>16)&255,(us>>>8)&255,us&255];
}
export function strBytes(s){return Array.from(s).map(c=>c.charCodeAt(0)&0xff)}
export function pushME(d,dt,...msg){
  pushVLQ(d,dt);msg.forEach(b=>d.push(b));
}
export function pushVLQ(d,v){
  let arr=[v&0x7f];v>>>=7;
  while(v>0){arr.unshift((v&0x7f)|0x80);v>>>=7}
  arr.forEach(b=>d.push(b));
}
export function buildMidi(tracks){
  const ntr=tracks.length;
  const parts=[];
  let trackData=[];
  trackData.push(0x4d,0x54,0x68,0x64,0x00,0x00,0x00,0x06,0x00,0x01,0x00,ntr,0x01,0xe0);
  parts.push(...trackData);
  tracks.forEach(t=>{
    parts.push(0x4d,0x54,0x72,0x6b);
    const len=t.length;
    parts.push((len>>>24)&0xff,(len>>>16)&0xff,(len>>>8)&0xff,len&0xff);
    parts.push(...t);
  });
  return new Uint8Array(parts);
}
export function importMidiUI(file){
  const rd=new FileReader();
  rd.onload=()=>{
    try{
      const m=parseMidi(new Uint8Array(rd.result));
      if(!m||!m.events.length)throw new Error('无音符');
      const noteCount=noteRuns(m.events).length;
      importMidiData(m);
      toast('已导入 MIDI：'+noteCount+' 个音符','ok');
    }catch(e){toast('MIDI 导入失败：'+(e.message||e),'err')}
  };
  rd.readAsArrayBuffer(file);
}
export function parseMidi(bytes){
  const res={events:[],bpm:120,names:[],tempos:[],timeSigs:[]};
  let p=0;
  const rd8=()=>bytes[p++];
  const rd32=()=>(((rd8()<<24)|(rd8()<<16)|(rd8()<<8)|rd8())>>>0);
  if(rd8()!==0x4d||rd8()!==0x54||rd8()!==0x68||rd8()!==0x64)throw new Error('非 MIDI 文件');
  rd32(); // header len
  rd16(); // format
  const ntr=rd16();
  const tickDiv=rd16()||480;
  res.noteTicks=Math.max(1,Math.round(tickDiv/4));
  for(let ti=0;ti<ntr;ti++){
    // MTrk
    if(rd8()!==0x4d||rd8()!==0x54||rd8()!==0x72||rd8()!==0x6b)throw new Error('轨道头损坏');
    const len=rd32();
    const end=p+len;
    let cur=0,ch=0,lastStatus=0,name='';
    while(p<end){
      cur+=readVLQ();
      let st=rd8();
      if(st===0xff){
        const type=rd8();
        const l=readVLQ();
        if(type===0x51&&l===3){
          const us=((rd8()<<16)|(rd8()<<8)|rd8());
          if(us>0) res.tempos.push({tick:cur,usPerQuarter:us});
        }else if(type===0x03){ // 轨道名
          let s='';
          for(let i=0;i<l;i++)s+=String.fromCharCode(rd8());
          name=s;
        }else if(type===0x58&&l===4){
          const nn=rd8(),dd=rd8(),cc=rd8(),bb=rd8();
          if(nn>=1&&nn<=16&&dd>=0&&dd<=4) res.timeSigs.push({tick:cur,numerator:nn,denominator:1<<dd,clocks:cc,thirtySeconds:bb});
        }else if(type===0x2f){p+=l}
        else p+=l;
      }else if(st===0xf0||st===0xf7){
        const l=readVLQ();p+=l;
      }else{
        if(st&0x80){lastStatus=st;ch=st&0x0f;st&=0xf0}
        else{st=lastStatus&0xf0}
        if(st===0x90||st===0x80){
          const note=rd8();const vel=rd8();
          const on=(st===0x90&&vel>0);
          res.events.push({tick:cur,type:on?'on':'off',note,vel,ch,trk:ti});
        }else{
          // 控制类事件按数据字节数正确消费，避免干扰音符解析
          if(st===0xc0||st===0xd0){rd8();}            // Program / Channel Pressure：1 字节
          else if(st===0xa0||st===0xb0||st===0xe0){rd8();rd8();} // Poly / CC / Pitch Bend：2 字节
          else rd8(); // 其它未知通道事件：保守消费 1 字节
        }
      }
    }
    res.names[ti]=name;
  }
  /* Tempo 事件按 tick 排序；文件开头没有 tempo 时按 MIDI 默认 120 BPM 处理。
     res.bpm 保留读取到的初始速度（供工程 BPM/标尺使用），完整速度表见 res.tempos。 */
  res.tempos.sort((a,b)=>a.tick-b.tick);
  res.timeSigs.sort((a,b)=>a.tick-b.tick);
  const first0=res.tempos.find(e=>e.tick===0);
  if(first0) res.bpm=Math.max(20,Math.min(400,Math.round(60000000/first0.usPerQuarter)));
  return res;
  function rd16(){return (rd8()<<8)|rd8()}
  function readVLQ(){let v=0;for(;;){const b=rd8();v=(v<<7)|(b&0x7f);if(!(b&0x80))return v}}
}
export const ROLE_FALLBACK=['lead','bass','pad','chord','arp','lead','bass','pad','chord'];
export function metaFromName(n){
  const o={};
  String(n||'').split(';').forEach(p=>{
    const i=p.indexOf(':');
    if(i>0)o[p.slice(0,i).trim()]=p.slice(i+1).trim();
  });
  return o;
}
export function roleFromName(n){
  const r=metaFromName(n).role;
  return r||null;
}
/* 把 on/off 配对成音符，还原真实持续时间（长音不再变成 16 分短音） */
export function noteRuns(evs){
  const sorted=evs.slice().sort((a,b)=>a.tick-b.tick||(a.type==='on'?1:-1));
  const open={},runs=[];
  sorted.forEach(e=>{
    const key=e.trk+'|'+e.ch+'|'+e.note;
    if(e.type==='on'){if(!open[key])open[key]={trk:e.trk,ch:e.ch,note:e.note,on:e.tick,vel:e.vel}}
    else if(open[key]){
      const o=open[key];
      runs.push({trk:o.trk,ch:o.ch,note:o.note,on:o.on,off:e.tick,vel:o.vel});
      delete open[key];
    }
  });
  for(const key in open){const o=open[key];runs.push({trk:o.trk,ch:o.ch,note:o.note,on:o.on,off:o.on+1,vel:o.vel});}
  return runs;
}
/* 把 MIDI 的 tick 映射成秒（完整 Tempo Map；一个四分音符 = tickDiv 个 tick）。
   没有 Tempo 事件时沿用默认 120 BPM；中途变速时按每个区间各自的 us/四分音符累计。 */
export function buildMidiTimeMap(m, tickDiv){
  const div = Math.max(1, +tickDiv || 480);
  const DEFAULT_US = 500000;
  let list = Array.isArray(m && m.tempos) ? m.tempos.filter(e => e && !Number.isNaN(+e.tick) && +e.usPerQuarter > 0).slice() : [];
  if (!list.length){
    const bpm = Math.max(20, Math.min(400, +(m && m.bpm) || 120));
    list = [{ tick: 0, usPerQuarter: Math.round(60000000 / bpm) }];
  }
  list.sort((a, b) => (+a.tick) - (+b.tick));
  /* 同一 tick 多个 tempo：最后一个生效 */
  const map = [];
  for (const e of list){
    const tick = Math.max(0, Math.round(+e.tick || 0));
    const us = Math.max(1000, Math.min(60000000, Math.round(+e.usPerQuarter || DEFAULT_US)));
    if (map.length && map[map.length - 1].tick === tick) map[map.length - 1].usPerQuarter = us;
    else map.push({ tick, usPerQuarter: us });
  }
  if (!map.length || map[0].tick > 0) map.unshift({ tick: 0, usPerQuarter: DEFAULT_US });
  const segs = [];
  let prevTick = 0, curUs = DEFAULT_US, sec = 0;
  for (const e of map){
    if (e.tick > prevTick) sec += (e.tick - prevTick) / div * (curUs / 1e6);
    prevTick = e.tick; curUs = e.usPerQuarter;
    segs.push({ tick: e.tick, sec, usPerQuarter: curUs });
  }
  function secOf(tick){
    const t = Math.max(0, +tick || 0);
    let lo = 0, hi = segs.length - 1;
    while (lo < hi){ const mid = (lo + hi + 1) >> 1; if (segs[mid].tick <= t) lo = mid; else hi = mid - 1; }
    const s = segs[lo];
    return s.sec + (t - s.tick) / div * (s.usPerQuarter / 1e6);
  }
  return { secOf, segments: segs, tickDiv: div };
}
export function importMidiData(m){
  beginEdit();
  const beatTicks = Math.max(1, Math.round((m.noteTicks || 120) * 4));   // 每四分音符 tick 数（PPQ）
  const bpm = Math.max(20, Math.min(400, +m.bpm || 120));
  const timeMap = buildMidiTimeMap(m, beatTicks);
  const secOf = timeMap.secOf;
  const names = m.names || [];
  proj.bpm = bpm;
  for (let i = 0; i < names.length; i++){
    const mt = metaFromName(names[i]);
    if (mt.key && SCALES[mt.mode]){ proj.key = mt.key; proj.mode = mt.mode; proj.keyOct = parseInt(mt.oct) || 4; break; }
  }
  const roleFor = e => {
    if (e.ch === 9) return null;
    const r = roleFromName(names[e.trk]);
    if (r && ROLES[r] && r !== 'drum') return r;
    return ROLE_FALLBACK[e.ch % ROLE_FALLBACK.length] || 'lead';
  };
  const runs = noteRuns(m.events);
  /* 拍号：取文件开头（tick=0）的拍号；没有则回退 4/4 */
  const ts0 = (m.timeSigs || []).filter(s => s && s.tick === 0)[0];
  const sigN = ts0 ? Math.max(1, Math.min(16, Math.round(ts0.numerator))) : 4;
  const sigD = ts0 ? [1, 2, 4, 8, 16].indexOf(Math.round(ts0.denominator)) >= 0 ? Math.round(ts0.denominator) : 4 : 4;
  proj.meterN = sigN; proj.meterD = sigD;
  proj.tracks = [];
  let maxEnd = 0;
  const drumsOn = runs.filter(r => r.ch === 9);
  if (drumsOn.length){
    const dt = newDawTrack('drum', 'drum', { name: '鼓组' });
    for (const r of drumsOn){
      const kit = GM_DRUMS[r.note];
      const pitch = (kit != null && KIT_MIDI[kit] != null) ? KIT_MIDI[kit] : Math.max(0, Math.min(127, r.note));
      const st = Math.max(0, secOf(r.on)), du = Math.max(0.02, secOf(r.off) - secOf(r.on));
      dt.notes.push(newNote({ start: st, dur: du, pitch, vel: Math.max(0.05, Math.min(1, r.vel / 127)) }));
      maxEnd = Math.max(maxEnd, st + du);
    }
    if (dt.notes.length) proj.tracks.push(dt);
  }
  const groups = {};
  for (const r of runs){
    if (r.ch === 9) continue;
    const role = roleFor(r);
    (groups[role] = groups[role] || []).push(r);
  }
  for (const role in groups){
    const tr = newDawTrack('mel', (role in ROLES) ? role : 'custom', { name: (role in ROLES) ? ROLES[role].name : ('导入·' + role) });
    for (const r of groups[role]){
      const st = Math.max(0, secOf(r.on)), du = Math.max(0.02, secOf(r.off) - secOf(r.on));
      tr.notes.push(newNote({ start: st, dur: du, pitch: Math.max(0, Math.min(127, r.note)), vel: Math.max(0.05, Math.min(1, r.vel / 127)) }));
      maxEnd = Math.max(maxEnd, st + du);
    }
    tr.notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    proj.tracks.push(tr);
  }
  if (!proj.tracks.length){ const lt = newDawTrack('mel', 'lead', { name: '主旋律' }); proj.tracks.push(lt); }
  proj.duration = Math.max(4, maxEnd + 0.5);
  proj.sel = 0;
  ensureProjectDuration(proj, 0);
  commitEdit();
  hooks.ui?.structural?.(true); rebuildEvents(); markDirtyUI(); hooks.inspector?.render?.();
  hooks.ui?.syncBpmUI?.(); hooks.ui?.buildKeyBar?.();
}
