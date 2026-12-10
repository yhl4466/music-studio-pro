import { launch } from './cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8099';
const b = await launch({ width: 900, height: 600 });
try {
  const p = await b.newPage(BASE + '/index.html');
  await p.waitFor("!!document.querySelector('#trackList')", { timeout: 20000 });
  const out = await p.eval(`(async()=>{
    const mod = await import('/js/audio/transcribe/index.js');
    const rows=[];
    for (const name of ['melody.wav','melody.mp3','melody.flac','melody.m4a','broken.wav','notes.txt']) {
      const t0=performance.now();
      try{
        const blob=await (await fetch('/test/audio-transcribe/fixtures/'+name)).blob();
        const file=new File([blob],name);
        const dec=await mod.decodeAudioFile(file);
        const s=mod.startAnalysis(dec,{},{});
        const r=await s.promise;
        rows.push({name,ok:true,ms:Math.round(performance.now()-t0),
          duration:+dec.buffer.duration.toFixed(2), sr:dec.buffer.sampleRate, native:dec.native,
          notes:r.notes.length, bpm:r.tempo.bpm, first:r.notes[0]?r.notes[0].midi:null});
      }catch(e){
        rows.push({name,ok:false,code:e.code||'?',msg:(e.message||String(e)).slice(0,160)});
      }
    }
    return rows;
  })()`, { timeout: 180000 });
  for (const r of out) console.log(JSON.stringify(r));
} finally { await b.close(); }
