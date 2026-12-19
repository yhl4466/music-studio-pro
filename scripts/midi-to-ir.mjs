#!/usr/bin/env node
/* [scripts/midi-to-ir.mjs] Convert a neutral parsed-MIDI JSON (from Python mido) into Event IR v2.
 *
 * Input (stdin JSON):
 *   { type, ticksPerBeat, durationSec, initialBpm, tempoMap:[{time,bpm}], timeSignatures:[...],
 *     tracks:[{midiTrack,name,channel,program,isDrum,notes:[{onset,offset,pitch,velocity,channel,program,isDrum}]}],
 *     emptyTracks:[...], warnings:[...], meta:{modelVersion,device,sourceRevision,...} }
 * Uses the project's existing Event IR v2 / musicir contract:
 *   js/transcribe/eventir.js (createEventIR, validateIR)
 *   js/transcribe/musicir.js (normalizeInstrument, normalizeRole, INSTRUMENTS)
 * Output (stdout JSON): { ok:true, ir, warnings } or { ok:false, errors:[...] }.
 *
 * Requirement: Node >= 22.7+ (tested Node 24.19) for ESM syntax detection of .js without package.json.
 */
import process from 'node:process';
import { createEventIR, validateIR } from '../js/transcribe/eventir.js';
import { normalizeInstrument, normalizeRole, INSTRUMENTS } from '../js/transcribe/musicir.js';

function readStdin(){
  return new Promise((resolve, reject) => {
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => s += d);
    process.stdin.on('end', () => resolve(s));
    process.stdin.on('error', reject);
  });
}

const ROLE_BY_INSTRUMENT = {
  drums: 'drum', bass: 'bass', piano: 'pad', strings: 'pad', guitar: 'lead', vocals: 'lead',
  synth: 'lead', brass: 'lead', woodwind: 'lead', organ: 'pad', unknown: 'lead'
};

function gmInstrument(program){
  const p = Math.max(0, Math.min(127, Math.round(+program || 0)));
  if (p <= 7) return 'piano';
  if (p <= 15) return 'synth';
  if (p <= 23) return 'organ';
  if (p <= 31) return 'guitar';
  if (p <= 39) return 'bass';
  if (p <= 47) return 'strings';
  if (p <= 55) return 'strings';
  if (p <= 63) return 'brass';
  if (p <= 71) return 'woodwind';
  if (p <= 79) return 'woodwind';
  if (p <= 103) return 'synth';
  if (p <= 111) return 'strings';
  if (p <= 119) return 'strings';
  return 'synth';
}

function canonicalInstrument(hint, track){
  if (track.isDrum) return 'drums';
  let id = 'unknown';
  if (hint){
    id = normalizeInstrument(hint);
    if (typeof id === 'string' && id && id !== 'unknown' && id in INSTRUMENTS) return id;
  }
  if (track.name){
    const n = normalizeInstrument(track.name);
    if (typeof n === 'string' && n && n !== 'unknown' && n in INSTRUMENTS) return n;
  }
  return gmInstrument(track.program);
}

function programLabel(program, isDrum){
  if (isDrum) return 'Drums';
  const names = {
    piano: 'Piano', guitar: 'Guitar', bass: 'Bass', strings: 'Strings', brass: 'Brass',
    woodwind: 'Woodwind', synth: 'Synth', organ: 'Organ', vocals: 'Vocals'
  };
  return (names[gmInstrument(program)] || 'Program') + ' (GM ' + (Math.round(+program || 0) + 1) + ')';
}

function main(parsed){
  if (!parsed || typeof parsed !== 'object') throw new Error('MIDI summary must be an object');
  if (parsed.type != null && parsed.type !== 0 && parsed.type !== 1) throw new Error('Only MIDI type 0/1 is supported (got ' + parsed.type + ')');
  const warnings = [];
  if (Array.isArray(parsed.warnings)) warnings.push(...parsed.warnings.map(String));
  if (Array.isArray(parsed.emptyTracks) && parsed.emptyTracks.length){
    warnings.push('MIDI empty track(s) skipped: ' + parsed.emptyTracks.join(', '));
  }
  const inputTracks = Array.isArray(parsed.tracks) ? parsed.tracks : [];
  const tracks = [];
  inputTracks.forEach((tr, idx) => {
    const notes = Array.isArray(tr.notes) ? tr.notes.filter(n => n && isFinite(n.onset) && isFinite(n.offset) && isFinite(n.pitch)) : [];
    if (!notes.length) return;
    // Track-level drum flag wins. Only when every note is a drum note do we infer a drum track;
    // otherwise a forced single stem track containing one stray predicted drum note would be
    // misclassified as Drums and all melodic notes would be mapped to drum-kit pitches.
    const isDrum = !!(tr.isDrum || tr.channel === 9 || notes.every(n => n.isDrum || n.channel === 9));
    const instrument = canonicalInstrument(tr.instrumentHint || '', { name: tr.name || '', isDrum, program: tr.program });
    const kind = isDrum ? 'drum' : 'mel';
    const role = normalizeRole(ROLE_BY_INSTRUMENT[instrument] || 'lead', kind);
    const events = notes.map(n => {
      const ev = {
        type: 'note',
        onset: Math.max(0, +n.onset),
        offset: Math.max(Math.max(0, +n.onset) + 0.001, +n.offset),
        pitch: Math.max(0, Math.min(127, Math.round(+n.pitch))),
        velocity: Math.max(1, Math.min(127, Math.round(+n.velocity || 80))),
        confidence: 1
      };
      if (n.channel != null) ev.channel = n.channel;
      if (n.isDrum != null) ev.extra = Object.assign({}, ev.extra || {}, { isDrum: !!n.isDrum });
      // Traceability: every final note keeps its original program/MIDI-track origin.
      if (n.originId || n.origin){
        ev.source = Object.assign({}, n.origin || {}, n.originId ? { originId: n.originId } : {});
      }
      return ev;
    });
    const name = (tr.name && String(tr.name).trim()) || programLabel(tr.program, isDrum);
    const source = Object.assign({
      backend: 'yourmt3plus', midiTrack: tr.midiTrack != null ? tr.midiTrack : idx,
      program: tr.program != null ? tr.program : null, channel: tr.channel != null ? tr.channel : null,
      instrumentHint: tr.instrumentHint || '', isDrum
    }, tr.source && typeof tr.source === 'object' ? tr.source : {});
    tracks.push({
      id: tr.id || ('mt3-midi-' + (tr.midiTrack != null ? tr.midiTrack : idx) + '-' + idx),
      name: name, instrument, kind, role, sourceRole: 'yourmt3plus',
      source, events
    });
  });

  const timeMap = {
    bpm: parsed.initialBpm && +parsed.initialBpm > 0 ? +parsed.initialBpm : 120,
    meterN: 4, meterD: 4, beats: [], source: 'midi',
    tempoMap: Array.isArray(parsed.tempoMap) ? parsed.tempoMap.filter(x => x && isFinite(x.time) && +x.bpm > 0).map(x => ({ time: Math.max(0, +x.time), bpm: +x.bpm })) : []
  };
  const ts = Array.isArray(parsed.timeSignatures) ? parsed.timeSignatures.find(x => x && +x.time <= 0.001) : null;
  if (ts){ timeMap.meterN = Math.max(1, Math.min(16, Math.round(+ts.numerator || 4))); timeMap.meterD = Math.max(1, Math.round(+ts.denominator || 4)); }
  const meta = parsed.meta && typeof parsed.meta === 'object' ? parsed.meta : {};
  const org = parsed.trackOrganization && typeof parsed.trackOrganization === 'object' ? parsed.trackOrganization : null;
  const source = {
    backend: 'yourmt3plus', model: 'yourmt3plus',
    modelVersion: meta.modelVersion || '', device: meta.device || 'cpu',
    createdAt: new Date().toISOString(),
    sourceRevision: meta.sourceRevision || '',
    conversion: 'midi-to-ir.mjs',
    midi: { type: parsed.type != null ? parsed.type : 1, ticksPerBeat: parsed.ticksPerBeat || 480, inputTracks: inputTracks.length, emptyTracks: Array.isArray(parsed.emptyTracks) ? parsed.emptyTracks.length : 0,
            originalTracks: org ? (org.stats && org.stats.inputTracks) : inputTracks.length }
  };
  if (org) source.trackOrganization = org;
  const ir = createEventIR({
    duration: Math.max(0, +parsed.durationSec || 0),
    source,
    timeMap, tracks,
    warnings,
    provenance: { source: 'yourmt3plus', conversion: 'midi-to-ir.mjs', midiType: parsed.type != null ? parsed.type : 1,
                  trackPolicy: org ? org.policy : 'preserve' }
  });
  const chk = validateIR(ir);
  if (!chk.ok) return { ok: false, errors: chk.errors, warnings: (chk.warnings || []).concat(warnings) };
  return { ok: true, ir, warnings: (chk.warnings || []).concat(warnings) };
}

try {
  const raw = await readStdin();
  if (!raw.trim()) throw new Error('empty MIDI summary on stdin');
  const parsed = JSON.parse(raw);
  const out = main(parsed);
  process.stdout.write(JSON.stringify(out));
  process.exit(out.ok ? 0 : 1);
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, errors: [String(e && e.message ? e.message : e)] }));
  process.exit(1);
}
