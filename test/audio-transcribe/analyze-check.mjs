import { launch } from './cdp.mjs';
const BASE = process.argv[2] || 'http://127.0.0.1:8099';
const b = await launch({ width: 1400, height: 900 });
try {
  const p = await b.newPage(BASE + '/index.html');
  await p.waitFor("!!document.querySelector('#trackList')", { timeout: 20000 });
  const out = await p.eval(`(async()=>{
    const mod = await import('/js/audio/transcribe/index.js');
    const expected = await (await fetch('/test/audio-transcribe/fixtures/expected.json')).json();
    const blob = await (await fetch('/test/audio-transcribe/fixtures/melody.wav')).blob();
    const dec = await mod.decodeAudioFile(new File([blob],'melody.wav'));
    const runs = [];
    for (let k=0;k<3;k++){
      const t=performance.now();
      const s=mod.startAnalysis(dec,{},{});
      const r=await s.promise;
      runs.push({ms:Math.round(performance.now()-t), notes:r.notes.length, bpm:r.tempo.bpm});
      if(k===2) var result=r;
    }
    const exp = expected.notes;
    const diffs = result.notes.map((n,i)=>({
      i, midi:n.midi, expMidi:exp[i]?exp[i].midi:null,
      start:+n.start.toFixed(3), expStart:exp[i]?+exp[i].start.toFixed(3):null,
      dStart:exp[i]?+(n.start-exp[i].start).toFixed(3):null,
      dur:+n.dur.toFixed(3), expDur:exp[i]?+exp[i].dur.toFixed(3):null
    }));
    return {runs, bpm:result.tempo, diffs, count:result.notes.length};
  })()`, { timeout: 120000 });
  console.log(JSON.stringify(out, null, 1));
} finally { await b.close(); }
