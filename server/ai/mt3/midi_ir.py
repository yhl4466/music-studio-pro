#!/usr/bin/env python
"""MIDI (SMF type 0/1) -> neutral JSON -> Event IR v2 via existing JS converter.

Reuses the project's Event IR v2 / musicir contract through scripts/midi-to-ir.mjs:
  js/transcribe/eventir.js  (createEventIR, validateIR)
  js/transcribe/musicir.js  (normalizeInstrument, normalizeRole)
Python side uses mido to parse SMF notes/tempo/program/channel and computes second-based
times with the MIDI tempo map, then invokes the Node converter (Node >= 22.7 syntax detection;
tested Node 24.19). This script never silently drops a user-facing field: empty tracks,
unmatched note_on/off and clamped offsets are reported in warnings; invalid IR is an error.
"""
import json
import os
import shutil
import subprocess
from pathlib import Path
import mido

ROOT = Path(__file__).resolve().parents[3]
CONVERTER = ROOT / 'scripts' / 'midi-to-ir.mjs'

try:
    from track_organizer import organize_tracks, TrackOrganizationError, DEFAULT_POLICY, POLICIES
except Exception:  # allow importing when service sys.path is configured differently
    from .track_organizer import organize_tracks, TrackOrganizationError, DEFAULT_POLICY, POLICIES


class MidiConversionError(Exception):
    def __init__(self, code, message, detail=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail or {}


def _tempo_converter(tempos, ticks_per_beat):
    """tempos: sorted list of (tick, us_per_quarter). Returns (sec_of, initial_bpm, tempo_map, initial_meter?)."""
    tpb = max(1, int(ticks_per_beat or 480))
    ev = {}
    for tick, us in tempos:
        if tick is None or tick < 0 or not us or us <= 0:
            continue
        ev[int(tick)] = int(us)  # last event at same tick wins
    if not ev:
        ev[0] = 500000
    elif 0 not in ev:
        ev[0] = 500000
    ordered = sorted(ev.items())
    initial_bpm = round(60_000_000.0 / ordered[0][1], 3) if ordered else 120.0

    def sec_of(tick):
        tick = max(0, float(tick))
        sec = 0.0
        prev_tick = 0.0
        cur_us = 500000.0
        for t, us in ordered:
            if t > tick:
                break
            sec += (float(t) - prev_tick) * cur_us / 1_000_000.0 / tpb
            prev_tick = float(t)
            cur_us = float(us)
        sec += (tick - prev_tick) * cur_us / 1_000_000.0 / tpb
        return sec

    tempo_map = [{'time': round(sec_of(t), 6), 'bpm': round(60_000_000.0 / us, 3)} for t, us in ordered]
    if not any(abs(x['time']) < 1e-9 for x in tempo_map):
        tempo_map.insert(0, {'time': 0.0, 'bpm': 120.0})
    return sec_of, initial_bpm, tempo_map


def parse_midi_summary(path, meta=None):
    """Parse SMF into the neutral JSON consumed by scripts/midi-to-ir.mjs. Does not drop notes silently."""
    p = Path(path)
    if not p.is_file():
        raise MidiConversionError('midi-missing', 'MIDI file not found: ' + str(p))
    try:
        mid = mido.MidiFile(str(p))
    except Exception as e:
        raise MidiConversionError('midi-parse-failed', 'Cannot parse MIDI: ' + str(e), {'path': str(p)})
    if mid.type not in (0, 1):
        raise MidiConversionError('midi-type-unsupported', 'Only MIDI type 0/1 is supported (got type %d)' % mid.type)

    warnings = []
    tempo_events = []
    time_sig_events = []
    track_groups = {}  # (midiTrack, channel, program, isDrum) -> {midiTrack, name, channel, program, isDrum, notes}
    empty_tracks = []
    max_tick = 0
    last_tick_by_track = {}

    for ti, track in enumerate(mid.tracks):
        tick = 0
        name = ''
        channel_program = {}
        active = {}  # (channel, pitch) -> list of open note dicts
        note_count = 0
        last_tick = 0
        for msg in track:
            tick += int(getattr(msg, 'time', 0) or 0)
            last_tick = max(last_tick, tick)
            max_tick = max(max_tick, tick)
            t = getattr(msg, 'type', '')
            if t == 'set_tempo':
                tempo_events.append((tick, int(msg.tempo)))
            elif t == 'time_signature':
                time_sig_events.append({'tick': tick, 'numerator': int(msg.numerator), 'denominator': int(msg.denominator)})
            elif t == 'track_name':
                if not name and str(msg.name).strip():
                    name = str(msg.name).strip()
            elif t == 'program_change':
                ch = int(getattr(msg, 'channel', 0) or 0)
                channel_program[ch] = int(getattr(msg, 'program', 0) or 0)
            elif t == 'note_on' and int(getattr(msg, 'velocity', 0) or 0) > 0:
                ch = int(getattr(msg, 'channel', 0) or 0)
                pitch = int(msg.note)
                program = int(channel_program.get(ch, 0))
                is_drum = (ch == 9)
                key = (ch, pitch)
                active.setdefault(key, []).append({
                    'channel': ch, 'pitch': pitch, 'velocity': int(msg.velocity),
                    'program': program, 'isDrum': is_drum, 'onsetTick': tick,
                })
            elif t == 'note_off' or (t == 'note_on' and int(getattr(msg, 'velocity', 0) or 0) == 0):
                ch = int(getattr(msg, 'channel', 0) or 0)
                pitch = int(msg.note)
                key = (ch, pitch)
                stack = active.get(key)
                if not stack:
                    warnings.append('midi-track-%d: unmatched note_off channel=%d pitch=%d tick=%d' % (ti, ch, pitch, tick))
                else:
                    note = stack.pop(0)
                    gkey = (ti, note['channel'], note['program'], note['isDrum'])
                    grp = track_groups.setdefault(gkey, {'midiTrack': ti, 'name': name or '', 'channel': note['channel'], 'program': note['program'], 'isDrum': note['isDrum'], 'notes': []})
                    grp['notes'].append({
                        'onsetTick': note['onsetTick'], 'offsetTick': tick,
                        'pitch': note['pitch'], 'velocity': note['velocity'],
                        'channel': note['channel'], 'program': note['program'], 'isDrum': note['isDrum'],
                    })
                    note_count += 1
        # Any unmatched note_on: emit with warning at track end (do not silently drop).
        for key, stack in active.items():
            for note in stack:
                end_tick = max(last_tick, note['onsetTick'])
                warnings.append('midi-track-%d: unmatched note_on channel=%d pitch=%d tick=%d closed at tick=%d' % (ti, note['channel'], note['pitch'], note['onsetTick'], end_tick))
                gkey = (ti, note['channel'], note['program'], note['isDrum'])
                grp = track_groups.setdefault(gkey, {'midiTrack': ti, 'name': name or '', 'channel': note['channel'], 'program': note['program'], 'isDrum': note['isDrum'], 'notes': []})
                grp['notes'].append({
                    'onsetTick': note['onsetTick'], 'offsetTick': end_tick,
                    'pitch': note['pitch'], 'velocity': note['velocity'],
                    'channel': note['channel'], 'program': note['program'], 'isDrum': note['isDrum'],
                })
                note_count += 1
        last_tick_by_track[ti] = last_tick
        if note_count == 0:
            empty_tracks.append(ti)

    tempo_events.sort(key=lambda x: x[0])
    time_sig_events.sort(key=lambda x: x['tick'])
    sec_of, initial_bpm, tempo_map = _tempo_converter(tempo_events, mid.ticks_per_beat)
    time_sigs = [{'time': round(sec_of(x['tick']), 6), 'numerator': x['numerator'], 'denominator': x['denominator']} for x in time_sig_events]
    if not time_sigs:
        time_sigs = [{'time': 0.0, 'numerator': 4, 'denominator': 4}]

    out_tracks = []
    for gkey in sorted(track_groups.keys(), key=lambda x: (x[0], x[1], x[2], x[3])):
        grp = track_groups[gkey]
        notes = []
        for n in grp['notes']:
            onset = sec_of(n['onsetTick'])
            offset = sec_of(n['offsetTick'])
            if offset <= onset:
                offset = onset + 0.001
                warnings.append('midi-track-%d: zero/negative duration note pitch=%d clamped to 0.001s' % (grp['midiTrack'], n['pitch']))
            notes.append({
                'onset': round(onset, 6), 'offset': round(offset, 6),
                'pitch': int(n['pitch']), 'velocity': int(n['velocity']),
                'channel': int(n['channel']), 'program': int(n['program']), 'isDrum': bool(n['isDrum']),
            })
        tid = 'mt3-midi-%s-c%s-p%s' % (grp['midiTrack'], grp['channel'], grp['program'])
        out_tracks.append({
            'id': tid,
            'midiTrack': grp['midiTrack'], 'name': grp['name'],
            'instrumentHint': grp['name'],
            'channel': grp['channel'], 'program': grp['program'], 'isDrum': grp['isDrum'],
            'notes': notes,
        })

    note_end = 0.0
    for tr in out_tracks:
        for n in tr['notes']:
            if n['offset'] > note_end:
                note_end = n['offset']
    duration = max(note_end, round(sec_of(max_tick), 6))
    summary = {
        'type': mid.type, 'ticksPerBeat': mid.ticks_per_beat,
        'durationSec': round(duration, 6), 'initialBpm': initial_bpm,
        'tempoMap': tempo_map, 'timeSignatures': time_sigs,
        'tracks': out_tracks, 'emptyTracks': empty_tracks,
        'warnings': warnings, 'meta': dict(meta or {}),
    }
    return summary


def convert_midi_to_ir(midi_path, meta=None, node_bin=None, timeout=120, track_policy=DEFAULT_POLICY, stem=None, stem_mode='force',
                       stem_filter=False, min_track_notes=0, dedupe_cross_track=False):
    """Parse MIDI with mido, organize traceable program tracks, then build + validate Event IR v2.
    Returns (ir, warnings). Raises MidiConversionError with code + detail on any failure."""
    if track_policy is None:
        track_policy = DEFAULT_POLICY
    if track_policy not in POLICIES:
        raise MidiConversionError('track-policy-invalid', 'Unknown track policy: %s (use preserve/conservative/automatic)' % track_policy)
    summary = parse_midi_summary(midi_path, meta=meta)
    try:
        force_stem = stem if (stem and stem_mode != 'multi') else None
        summary = organize_tracks(summary, policy=track_policy, force_stem=force_stem,
                                  stem_hint=stem, stem_filter=stem_filter,
                                  min_track_notes=min_track_notes, dedupe_cross_track=dedupe_cross_track)
    except TrackOrganizationError as e:
        raise MidiConversionError(e.code, e.message, e.detail)
    node = node_bin or os.environ.get('MSP_NODE') or shutil.which('node')
    if not node:
        raise MidiConversionError('node-missing', 'Node.js not found (required to reuse eventir.js/musicir.js converter; set MSP_NODE)')
    if not CONVERTER.is_file():
        raise MidiConversionError('converter-missing', 'MIDI→IR converter not found: ' + str(CONVERTER))
    payload = json.dumps(summary, ensure_ascii=False)
    try:
        proc = subprocess.run([node, str(CONVERTER)], input=payload, text=True, encoding='utf-8', errors='replace',
                              capture_output=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise MidiConversionError('midi-convert-timeout', 'MIDI→Event IR converter timed out')
    except Exception as e:
        raise MidiConversionError('midi-convert-failed', 'MIDI→Event IR converter failed to start: ' + str(e))
    raw = (proc.stdout or '').strip()
    parsed = None
    try:
        parsed = json.loads(raw) if raw else None
    except Exception:
        parsed = None
    if proc.returncode != 0 or not parsed or not parsed.get('ok'):
        errors = []
        if parsed and isinstance(parsed.get('errors'), list):
            errors = [str(x) for x in parsed['errors']]
        elif proc.stderr:
            errors = [proc.stderr.strip()[-1500:]]
        else:
            errors = ['converter exited %s' % proc.returncode]
        raise MidiConversionError('midi-ir-invalid', 'MIDI → Event IR v2 conversion failed: ' + '; '.join(errors[:4]), {
            'errors': errors, 'converter_exit': proc.returncode, 'stderr': (proc.stderr or '')[-1500:], 'stdout': raw[-1500:],
        })
    ir = parsed.get('ir')
    if not isinstance(ir, dict) or ir.get('version') != 2:
        raise MidiConversionError('midi-ir-invalid', 'Converter returned no Event IR v2')
    warnings = parsed.get('warnings') or []
    return ir, warnings
