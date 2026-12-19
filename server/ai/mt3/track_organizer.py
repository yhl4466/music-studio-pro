#!/usr/bin/env python
"""Traceable post-processing of YourMT3+ program tracks.

YourMT3+ predicts one program category per note/channel and the upstream MIDI writer emits one
MIDI track per predicted program. That is NOT a source-separation result: when the model labels
a few notes of one source with another program (e.g. a solo piano phrase partly predicted as
Guitar), treating every program as an independent DAW track inflates the track list and changes
timbre. This module is an independent, configurable, traceable organizer between MIDI parsing
(midi_ir.py) and Event IR construction (scripts/midi-to-ir.mjs).

Policies:
  preserve     : keep every model program track exactly as produced.
  conservative : absorb only tiny embedded fragments with very strong structural evidence.
  automatic    : absorb embedded program fragments under slightly wider (still evidence-based)
                 thresholds; exact near-duplicate notes are removed only with provenance and only
                 inside tracks that were merged for strong fragment evidence.

Evidence is heuristic and is NOT ground truth source separation. All original track descriptors,
original note ids, merge decisions, note mappings and discarded duplicates are preserved in the
returned metadata; uncertain cases stay separate and are reported as diagnostics/warnings.
"""
import copy

POLICIES = ('preserve', 'conservative', 'automatic')
DEFAULT_POLICY = 'automatic'
STEM_IDS = ('vocals', 'drums', 'bass', 'other')
STEM_FORCE_NAMES = {'vocals': 'Singing Voice', 'drums': 'Drums', 'bass': 'Bass'}

THRESHOLDS = {
    'preserve': {
        'max_fragment_notes': 0, 'max_fragment_ratio': 0.0, 'max_fragment_span_ratio': 0.0,
        'min_pitch_match': 1.0, 'min_containment': 1.0, 'dedupe_duplicates': False,
        'min_duplicate_match': 1.1,
    },
    'conservative': {
        'max_fragment_notes': 4, 'max_fragment_ratio': 0.20, 'max_fragment_span_ratio': 0.35,
        'min_pitch_match': 0.90, 'min_containment': 0.90, 'dedupe_duplicates': False,
        'min_duplicate_match': 0.85,
    },
    'automatic': {
        'max_fragment_notes': 16, 'max_fragment_ratio': 0.25, 'max_fragment_span_ratio': 0.40,
        'min_pitch_match': 0.80, 'min_containment': 0.80, 'dedupe_duplicates': True,
        'min_duplicate_match': 0.60,
    },
}
DUPLICATE_ONSET_TOL_SEC = 0.04
DUPLICATE_OFFSET_TOL_SEC = 0.08


class TrackOrganizationError(Exception):
    def __init__(self, code, message, detail=None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.detail = detail or {}


def _track_id(track, index):
    if track.get('id'):
        return str(track['id'])
    return 'mt3-midi-%s-c%s-p%s-%d' % (track.get('midiTrack', index), track.get('channel', 0), track.get('program', 0), index)


def _note_origin(note, track, track_id, note_index):
    return {
        'originTrackId': track_id,
        'originNoteIndex': note_index,
        'midiTrack': track.get('midiTrack'),
        'channel': track.get('channel'),
        'program': track.get('program'),
        'instrumentHint': track.get('instrumentHint') or track.get('name') or '',
        'name': track.get('name') or '',
        'isDrum': bool(track.get('isDrum')),
    }


def _ensure_origins(track, index):
    track = copy.deepcopy(track)
    tid = _track_id(track, index)
    track['id'] = tid
    track.setdefault('instrumentHint', track.get('name') or '')
    track.setdefault('source', {})
    out = []
    for oi, n in enumerate(list(track.get('notes') or [])):
        n = dict(n)
        n.setdefault('originId', '%s-n%d' % (tid, oi))
        n['originTrackId'] = tid
        n['originNoteIndex'] = oi
        if n.get('origin') is None:
            n['origin'] = _note_origin(n, track, tid, oi)
        out.append(n)
    out.sort(key=lambda n: (float(n.get('onset', 0)), int(n.get('pitch', 0)), float(n.get('offset', 0))))
    track['notes'] = out
    return track


def _track_features(track):
    notes = track.get('notes') or []
    n = len(notes)
    if not n:
        return {'id': track.get('id'), 'n': 0, 'start': 0.0, 'end': 0.0, 'span': 0.0, 'pitchSet': set(), 'minPitch': None, 'maxPitch': None}
    starts = [float(x['onset']) for x in notes]
    ends = [float(x['offset']) for x in notes]
    pitches = [int(x['pitch']) for x in notes]
    return {
        'id': track.get('id'), 'n': n, 'start': min(starts), 'end': max(ends),
        'span': max(ends) - min(starts), 'pitchSet': set(pitches),
        'minPitch': min(pitches), 'maxPitch': max(pitches),
    }


def _descriptor(track, feat=None):
    f = feat or _track_features(track)
    return {
        'id': track.get('id'), 'midiTrack': track.get('midiTrack'),
        'name': track.get('name') or '', 'instrumentHint': track.get('instrumentHint') or track.get('name') or '',
        'program': track.get('program'), 'channel': track.get('channel'), 'isDrum': bool(track.get('isDrum')),
        'noteCount': f['n'], 'onsetSec': round(f['start'], 6), 'offsetSec': round(f['end'], 6),
        'spanSec': round(f['span'], 6),
        'pitchRange': [f['minPitch'], f['maxPitch']] if f['minPitch'] is not None else None,
    }


def _pitch_match(frag, host):
    if not frag['notes']:
        return 0.0
    host_pitches = {int(x['pitch']) for x in host['notes']}
    return sum(1 for x in frag['notes'] if int(x['pitch']) in host_pitches) / len(frag['notes'])


def _containment(frag, host, margin):
    if not frag['notes']:
        return 0.0
    h = _track_features(host)
    ok = 0
    for note in frag['notes']:
        if float(note['onset']) >= h['start'] - margin and float(note['offset']) <= h['end'] + margin:
            ok += 1
    return ok / len(frag['notes'])


def _evaluate(frag, host, th, policy):
    ff = _track_features(frag)
    hf = _track_features(host)
    reasons = []
    if ff['n'] == 0 or hf['n'] == 0:
        return None
    if ff['n'] >= hf['n']:
        reasons.append('fragment must be smaller than host')
    if th['max_fragment_notes'] and ff['n'] > th['max_fragment_notes']:
        reasons.append('fragment note count %d > %d' % (ff['n'], th['max_fragment_notes']))
    if ff['n'] / hf['n'] > th['max_fragment_ratio'] + 1e-9:
        reasons.append('fragment/host note ratio %.3f > %.3f' % (ff['n'] / hf['n'], th['max_fragment_ratio']))
    if hf['span'] > 0 and ff['span'] / hf['span'] > th['max_fragment_span_ratio'] + 1e-9:
        reasons.append('fragment/host span ratio %.3f > %.3f' % (ff['span'] / hf['span'], th['max_fragment_span_ratio']))
    pitch_match = _pitch_match(frag, host)
    if pitch_match < th['min_pitch_match'] - 1e-9:
        reasons.append('fragment pitch-set overlap %.2f < %.2f' % (pitch_match, th['min_pitch_match']))
    margin = max(0.1, min(0.5, 0.05 * hf['span']))
    containment = _containment(frag, host, margin)
    if containment < th['min_containment'] - 1e-9:
        reasons.append('fragment time containment %.2f < %.2f (margin %.2fs)' % (containment, th['min_containment'], margin))
    if frag.get('isDrum') or host.get('isDrum'):
        reasons.append('drum tracks are never merged with melodic tracks')
    if reasons:
        return {'ok': False, 'reasons': reasons, 'metrics': {
            'fragmentNotes': ff['n'], 'hostNotes': hf['n'], 'fragmentSpanSec': round(ff['span'], 6), 'hostSpanSec': round(hf['span'], 6),
            'pitchMatch': round(pitch_match, 4), 'containment': round(containment, 4), 'marginSec': round(margin, 4),
            'fragmentStartSec': round(ff['start'], 6), 'fragmentEndSec': round(ff['end'], 6),
            'hostStartSec': round(hf['start'], 6), 'hostEndSec': round(hf['end'], 6),
        }}
    score = pitch_match * containment * (hf['n'] / max(1, ff['n'])) + (1.0 - ff['n'] / hf['n'])
    return {'ok': True, 'reasons': [], 'metrics': {
        'fragmentNotes': ff['n'], 'hostNotes': hf['n'], 'fragmentSpanSec': round(ff['span'], 6), 'hostSpanSec': round(hf['span'], 6),
        'pitchMatch': round(pitch_match, 4), 'containment': round(containment, 4), 'marginSec': round(margin, 4),
        'fragmentStartSec': round(ff['start'], 6), 'fragmentEndSec': round(ff['end'], 6),
        'hostStartSec': round(hf['start'], 6), 'hostEndSec': round(hf['end'], 6),
    }, 'score': round(score, 4)}


def _duplicate_matches(frag_note, host_notes):
    return [
        h for h in host_notes
        if int(h['pitch']) == int(frag_note['pitch'])
        and abs(float(h['onset']) - float(frag_note['onset'])) <= DUPLICATE_ONSET_TOL_SEC
        and abs(float(h['offset']) - float(frag_note['offset'])) <= DUPLICATE_OFFSET_TOL_SEC
    ]


def _duplicate_fraction(frag, host):
    """Fraction of frag notes having a near-identical pitch/onset/offset note in host."""
    if not frag.get('notes'):
        return 0.0
    host_notes = host.get('notes') or []
    return sum(1 for fn in frag['notes'] if _duplicate_matches(fn, host_notes)) / len(frag['notes'])


def _evaluate_duplicate(frag, host, th, policy):
    ff = _track_features(frag)
    hf = _track_features(host)
    reasons = []
    if ff['n'] == 0 or hf['n'] == 0:
        return None
    if ff['n'] > hf['n']:
        reasons.append('fragment track must not be larger than host')
    if frag.get('isDrum') or host.get('isDrum'):
        reasons.append('drum tracks are never merged with melodic tracks')
    frac = _duplicate_fraction(frag, host)
    if frac < th.get('min_duplicate_match', 1.1) - 1e-9:
        reasons.append('near-identical note fraction %.2f < %.2f' % (frac, th.get('min_duplicate_match', 1.1)))
    if reasons:
        return {'ok': False, 'kind': 'duplicate', 'reasons': reasons, 'metrics': {
            'fragmentNotes': ff['n'], 'hostNotes': hf['n'], 'duplicateFraction': round(frac, 4),
        }}
    score = frac * 2.0 + (1.0 - ff['n'] / max(1, hf['n']))
    return {'ok': True, 'kind': 'duplicate', 'reasons': [], 'metrics': {
        'fragmentNotes': ff['n'], 'hostNotes': hf['n'], 'duplicateFraction': round(frac, 4),
    }, 'score': round(score, 4)}


def _merge_into(host, frag, policy, th, eval_info):
    host = copy.deepcopy(host)
    frag = copy.deepcopy(frag)
    host_notes = list(host.get('notes') or [])
    dropped = []
    mappings = []
    duplicate_pairs = []
    for fn in frag.get('notes') or []:
        dups = _duplicate_matches(fn, host_notes)
        dup_info = None
        if dups:
            dup_info = dups[0].get('originId')
            duplicate_pairs.append({'fragmentOriginId': fn.get('originId'), 'hostOriginId': dup_info,
                                    'pitch': fn.get('pitch'), 'onset': fn.get('onset'), 'offset': fn.get('offset')})
        kept = True
        if dups and th.get('dedupe_duplicates'):
            kept = False
            dropped.append({
                'originId': fn.get('originId'), 'origin': fn.get('origin'),
                'duplicateOf': dup_info, 'pitch': fn.get('pitch'), 'onset': fn.get('onset'), 'offset': fn.get('offset'),
                'reason': 'near-identical pitch+onset+offset note already present in host track; duplicate removed with provenance',
            })
        else:
            note = dict(fn)
            host_notes.append(note)
        mappings.append({
            'originId': fn.get('originId'), 'origin': fn.get('origin'),
            'pitch': fn.get('pitch'), 'onset': fn.get('onset'), 'offset': fn.get('offset'), 'kept': kept,
            'duplicateOf': dup_info,
        })
    host['notes'] = sorted(host_notes, key=lambda x: (float(x.get('onset', 0)), int(x.get('pitch', 0)), float(x.get('offset', 0))))
    for ni, note in enumerate(host['notes']):
        note.setdefault('originId', '%s-n%d' % (host.get('id'), ni))
        note.setdefault('origin', _note_origin(note, host, host.get('id'), ni))
    source = host.setdefault('source', {})
    merged_from = list(source.get('mergedFrom') or [])
    merged_from.append({
        'id': frag.get('id'), 'name': frag.get('name'), 'instrumentHint': frag.get('instrumentHint') or frag.get('name'),
        'midiTrack': frag.get('midiTrack'), 'channel': frag.get('channel'), 'program': frag.get('program'),
        'isDrum': bool(frag.get('isDrum')), 'noteCount': len(frag.get('notes') or []),
        'metrics': eval_info.get('metrics'), 'reason': 'embedded fragment under %s policy' % policy,
    })
    source['mergedFrom'] = merged_from
    source['originalTrackIds'] = sorted(set((source.get('originalTrackIds') or [host.get('id')]) + [frag.get('id')]))
    source['programs'] = sorted(set([p for p in (source.get('programs') or [host.get('program')]) if p is not None] + ([frag.get('program')] if frag.get('program') is not None else [])))
    source['channels'] = sorted(set([c for c in (source.get('channels') or [host.get('channel')]) if c is not None] + ([frag.get('channel')] if frag.get('channel') is not None else [])))
    kind = eval_info.get('kind', 'fragment')
    if kind == 'duplicate':
        reason = 'high note-level duplicate overlap under %s policy; evidence is heuristic (not source separation ground truth)' % policy
    elif kind == 'stem-force':
        reason = ('forced single-track merge for separated stem %s; origin metadata is preserved; this is a pipeline constraint, not source-separation ground truth' % (eval_info.get('stem') or ''))
    else:
        reason = 'embedded fragment under %s policy; evidence is heuristic (not source separation ground truth)' % policy
    merge_record = {
        'policy': policy, 'fromTrackId': frag.get('id'), 'intoTrackId': host.get('id'),
        'from': _descriptor(frag), 'into': _descriptor(host),
        'reason': reason,
        'kind': kind,
        'metrics': eval_info.get('metrics'), 'noteMappings': mappings,
        'droppedDuplicates': dropped, 'duplicatePairs': duplicate_pairs,
    }
    return host, merge_record


def _force_single_stem_track(tracks, policy, th, stem):
    """Force all non-empty program tracks into one track for a separated stem.

    This is deliberately NOT a heuristic merge: when the caller has already separated the
    audio into stems, a stem is the source unit. Known stems get their instrument name forced;
    'other' keeps the dominant model track's instrument (with a warning). Exact near-duplicate
    notes are still dropped only with provenance. Returns (tracks, merges).
    """
    if stem not in STEM_IDS:
        raise TrackOrganizationError('stem-invalid', 'Unknown stem: %s (use vocals/drums/bass/other)' % stem)
    nonempty = [i for i, t in enumerate(tracks) if t.get('notes')]
    if not nonempty:
        return tracks, []
    force_name = STEM_FORCE_NAMES.get(stem)
    melodic = [i for i in nonempty if not tracks[i].get('isDrum') and tracks[i].get('channel') != 9]
    if force_name:
        preferred = [i for i in nonempty if (tracks[i].get('name') or str(tracks[i].get('instrumentHint') or '')).lower() == force_name.lower()]
        if stem == 'drums':
            pool = preferred or nonempty
        else:
            pool = preferred or melodic or nonempty
    else:
        pool = melodic or nonempty
    target_idx = max(pool, key=lambda i: (len(tracks[i].get('notes') or []), str(tracks[i].get('id') or '')))
    host = tracks[target_idx]
    original_names = [tracks[i].get('name') for i in range(len(tracks))]
    host_orig_ids = [tracks[i].get('id') for i in range(len(tracks))]
    force_th = dict(th)
    force_th['dedupe_duplicates'] = True
    merges = []
    for i, frag in enumerate(tracks):
        if i == target_idx:
            continue
        ev = {
            'kind': 'stem-force', 'stem': stem,
            'metrics': {
                'fragmentNotes': len(frag.get('notes') or []), 'hostNotes': len(host.get('notes') or []),
                'forcedByStem': True, 'source': 'demucs-stem',
            },
        }
        host, rec = _merge_into(host, frag, policy, force_th, ev)
        merges.append(rec)
    if force_name:
        host['name'] = force_name
        host['instrumentHint'] = force_name
    if stem == 'drums':
        host['isDrum'] = True
        host['channel'] = 9
    else:
        # A non-drum stem may contain a small number of model-predicted drum notes
        # (e.g. bleed). The forced track must stay melodic; Node's converter must not
        # turn the whole stem into a drums track just because one merged note had isDrum/channel 9.
        host['isDrum'] = False
        if int(host.get('channel') or 0) == 9:
            host['channel'] = 0
    host.setdefault('source', {})['forcedStem'] = stem
    host['source']['originalNames'] = sorted(set(x for x in original_names if x))
    host['source']['originalTrackIds'] = sorted(set(x for x in host_orig_ids if x))
    host['source']['forceSingleTrack'] = True
    return [host], merges


def _stem_track_allowed(track, stem):
    """Conservative stem-aware program-family gate used by the optional strict mode.

    Demucs stems are not perfect: a bass stem can contain a few Electric Piano notes and the
    vocals stem can contain guitar/reed bleed. Force-merging every program into the stem's
    instrument turns that bleed into wrong melody notes. Strict mode keeps only programs that
    belong to the stem's semantic family; removed tracks/notes stay in provenance metadata.
    """
    name = str(track.get('name') or track.get('instrumentHint') or '').lower()
    instrument = str(track.get('instrumentHint') or track.get('name') or '').lower()
    prog = track.get('program')
    try:
        prog = int(prog) if prog is not None else None
    except Exception:
        prog = None
    is_drum = bool(track.get('isDrum')) or track.get('channel') == 9
    if stem == 'drums':
        return is_drum or ('drum' in name)
    if stem == 'vocals':
        return (not is_drum) and any(k in name or k in instrument for k in ('singing', 'vocal', 'voice', 'chorus'))
    if stem == 'bass':
        return (not is_drum) and ('bass' in name or 'bass' in instrument or (prog is not None and 32 <= prog <= 39))
    if stem == 'other':
        if is_drum or 'drum' in name:
            return False
        if any(k in name or k in instrument for k in ('singing', 'vocal', 'voice', 'chorus')):
            return False
        if 'bass' in name or 'bass' in instrument or (prog is not None and 32 <= prog <= 39):
            return False
        return True
    return True


def _filter_stem_programs(tracks, stem):
    kept, removed = [], []
    for t in tracks:
        if _stem_track_allowed(t, stem):
            kept.append(t)
        else:
            item = _descriptor(t)
            item['notes'] = [n.get('origin') for n in (t.get('notes') or [])]
            item['reason'] = 'program family does not match separated stem %s (bleed/misclassification)' % stem
            removed.append(item)
    return kept, removed


def _dedupe_cross_track(tracks):
    """Remove near-identical notes duplicated across different program tracks.

    Higher-note tracks are processed first (piano/strings dominance), so the extra program
    tracks keep only their non-duplicate notes. Every discarded note keeps its origin and the
    originId it duplicates; nothing is removed silently.
    """
    order = sorted(range(len(tracks)), key=lambda i: (-len(tracks[i].get('notes') or []), i))
    accepted = {}
    dropped = []
    for idx in order:
        t = tracks[idx]
        keep = []
        for n in (t.get('notes') or []):
            pitch = int(n.get('pitch'))
            onset = float(n.get('onset', 0.0))
            offset = float(n.get('offset', onset))
            match = None
            for cand in accepted.get(pitch, []):
                if abs(onset - float(cand.get('onset', 0.0))) <= DUPLICATE_ONSET_TOL_SEC and abs(offset - float(cand.get('offset', onset))) <= DUPLICATE_OFFSET_TOL_SEC:
                    match = cand
                    break
            if match is not None:
                dropped.append({
                    'originId': n.get('originId'), 'origin': n.get('origin'), 'trackId': t.get('id'),
                    'duplicateOf': match.get('originId'), 'duplicateTrackId': match.get('originTrackId'),
                    'pitch': pitch, 'onset': onset, 'offset': offset,
                    'reason': 'near-identical pitch/onset/offset note already kept in another program track',
                })
            else:
                accepted.setdefault(pitch, []).append(n)
                keep.append(n)
        t['notes'] = keep
    return tracks, dropped


def organize_tracks(summary, policy=DEFAULT_POLICY, force_stem=None, stem_hint=None,
                    stem_filter=False, min_track_notes=0, dedupe_cross_track=False):
    if policy is None:
        policy = DEFAULT_POLICY
    if policy not in POLICIES:
        raise TrackOrganizationError('track-policy-invalid', '未知轨道策略：%s（可选 preserve/conservative/automatic）' % policy)
    if force_stem is not None and force_stem not in STEM_IDS:
        raise TrackOrganizationError('stem-invalid', '未知 stem：%s（可选 vocals/drums/bass/other）' % force_stem)
    if stem_hint is not None and stem_hint not in STEM_IDS:
        raise TrackOrganizationError('stem-invalid', '未知 stem：%s（可选 vocals/drums/bass/other）' % stem_hint)
    out = copy.deepcopy(summary)
    th = dict(THRESHOLDS[policy])
    tracks = [_ensure_origins(t, i) for i, t in enumerate(out.get('tracks') or [])]
    input_tracks = [_descriptor(t) for t in tracks]
    warnings = list(out.get('warnings') or [])
    removed_tracks = []
    if stem_filter and stem_hint:
        filtered, removed = _filter_stem_programs(tracks, stem_hint)
        if removed:
            if filtered:
                removed_tracks = removed
                tracks = filtered
                warnings.append('stem-filter[%s]: removed %d incompatible program track(s), %d notes (bleed/misclassification); full origins are in source.trackOrganization.removedTracks.' % (stem_hint, len(removed), sum(len(x.get('notes') or []) for x in removed)))
            else:
                warnings.append('stem-filter[%s]: no program matched this stem; kept original tracks to avoid an empty result.' % stem_hint)
    merges = []
    unmerged = []
    if policy != 'preserve' and tracks:
        candidate_for = {}
        for i, frag in enumerate(tracks):
            if frag.get('isDrum'):
                continue
            best = None
            for j, host in enumerate(tracks):
                if i == j:
                    continue
                ev_frag = _evaluate(frag, host, th, policy)
                ev_dup = _evaluate_duplicate(frag, host, th, policy)
                for ev in (ev_frag, ev_dup):
                    if not ev:
                        continue
                    if ev['ok'] and ev.get('kind') == 'duplicate' and ev['metrics']['fragmentNotes'] >= ev['metrics']['hostNotes'] and not (j < i):
                        continue  # deterministic host for equal-size duplicate pairs
                    if ev['ok'] and (best is None or ev['score'] > best[1]['score']):
                        ev = dict(ev)
                        ev['kind'] = ev.get('kind') or 'fragment'
                        best = (j, ev)
            if best is not None:
                candidate_for[i] = best
        to_merge = {}
        for i, (j, ev) in candidate_for.items():
            if j in candidate_for:
                unmerged.append({
                    'trackId': tracks[i].get('id'), 'name': tracks[i].get('name'),
                    'reason': 'best host is itself a fragment candidate; kept separate to avoid unsafe chain',
                    'bestHost': tracks[j].get('id'), 'metrics': ev.get('metrics'),
                })
                continue
            to_merge.setdefault(j, []).append((i, ev))
        consumed = set()
        for host_idx, items in sorted(to_merge.items()):
            if host_idx in consumed:
                continue
            host = tracks[host_idx]
            for frag_idx, ev in sorted(items, key=lambda x: tracks[x[0]].get('id') or ''):
                if frag_idx in consumed:
                    continue
                host, merge_record = _merge_into(host, tracks[frag_idx], policy, th, ev)
                merges.append(merge_record)
                consumed.add(frag_idx)
            tracks[host_idx] = host
        tracks = [t for i, t in enumerate(tracks) if i not in consumed]
        if merges:
            warnings.append('track-organizer[%s]: merged %d program-fragment track(s); original tracking/provenance is in source.trackOrganization; heuristic only, not ground truth source separation.' % (policy, len(merges)))
        else:
            near = []
            for i, frag in enumerate(tracks):
                if frag.get('isDrum'):
                    continue
                ff = _track_features(frag)
                if ff['n'] == 0:
                    continue
                best_fail = None
                for j, host in enumerate(tracks):
                    if i == j or host.get('isDrum'):
                        continue
                    hf = _track_features(host)
                    if hf['n'] <= ff['n']:
                        continue
                    if ff['n'] / hf['n'] <= th['max_fragment_ratio'] and (hf['span'] <= 0 or ff['span'] / hf['span'] <= th['max_fragment_span_ratio']):
                        ev = _evaluate(frag, host, th, policy)
                        if ev and not ev['ok']:
                            if best_fail is None or ev['metrics'].get('pitchMatch', 0) > best_fail[1]['metrics'].get('pitchMatch', 0):
                                best_fail = (j, ev)
                if best_fail is not None:
                    near.append({'trackId': frag.get('id'), 'name': frag.get('name'),
                                 'possibleHost': tracks[best_fail[0]].get('id'),
                                 'possibleHostName': tracks[best_fail[0]].get('name'),
                                 'reasons': best_fail[1]['reasons'], 'metrics': best_fail[1]['metrics']})
            unmerged.extend(near[:20])
            if len(near) > 20:
                warnings.append('track-organizer[%s]: %d other fragment-like tracks kept separate (diagnostics truncated).' % (policy, len(near) - 20))
        if unmerged:
            warnings.append('track-organizer[%s]: %d fragment-like track(s) kept separate (see source.trackOrganization.unmergedCandidates).' % (policy, len(unmerged)))
    forced_merges = []
    if force_stem is not None and tracks:
        tracks, forced_merges = _force_single_stem_track(tracks, policy, th, force_stem)
        merges.extend(forced_merges)
        if force_stem == 'other':
            warnings.append('stem-force[other]: forced one track using the dominant model program instrument; if the other stem contains multiple instruments, use direct multi-track recognition instead.')
        warnings.append('stem-force[%s]: separated stem yielded one output track (forced); original program tracks and note origins are preserved; this does not prove source-separation accuracy.' % force_stem)
    pruned_tracks = []
    if min_track_notes and int(min_track_notes) > 0:
        keep = []
        for t in tracks:
            if len(t.get('notes') or []) < int(min_track_notes):
                item = _descriptor(t)
                item['notes'] = [n.get('origin') for n in (t.get('notes') or [])]
                item['reason'] = 'fewer than %d notes in this program track' % int(min_track_notes)
                pruned_tracks.append(item)
            else:
                keep.append(t)
        tracks = keep
        if pruned_tracks:
            warnings.append('track-organizer: removed %d tiny program track(s) (< %d notes), %d notes; full origins are in source.trackOrganization.prunedTracks.' % (len(pruned_tracks), int(min_track_notes), sum(len(x.get('notes') or []) for x in pruned_tracks)))
    cross_duplicates = []
    if dedupe_cross_track and len(tracks) > 1:
        tracks, cross_duplicates = _dedupe_cross_track(tracks)
        before_empty = len(tracks)
        tracks = [t for t in tracks if (t.get('notes') or [])]
        if cross_duplicates:
            warnings.append('track-organizer: removed %d cross-program duplicate note(s) (same pitch/time across instrument tracks); origins are in source.trackOrganization.crossTrackDuplicates.' % len(cross_duplicates))
    output_tracks = [_descriptor(t) for t in tracks]
    if policy != 'preserve':
        dedup = []
        for w in warnings:
            if w not in dedup:
                dedup.append(w)
        warnings = dedup
    out['tracks'] = tracks
    out['warnings'] = warnings
    out['trackOrganization'] = {
        'policy': policy, 'thresholds': th,
        'forceStem': force_stem, 'forceSingleTrack': bool(force_stem is not None),
        'stemHint': stem_hint, 'stemFilter': bool(stem_filter and stem_hint),
        'inputTracks': input_tracks, 'outputTracks': output_tracks,
        'removedTracks': removed_tracks, 'prunedTracks': pruned_tracks,
        'crossTrackDuplicates': cross_duplicates,
        'merges': merges, 'unmergedCandidates': unmerged,
        'stats': {
            'inputTracks': len(input_tracks), 'outputTracks': len(output_tracks),
            'mergedTracks': len(merges),
            'inputNotes': sum(x['noteCount'] for x in input_tracks),
            'outputNotes': sum(x['noteCount'] for x in output_tracks),
            'droppedDuplicateNotes': sum(len(m.get('droppedDuplicates') or []) for m in merges),
            'removedIncompatibleTracks': len(removed_tracks),
            'removedIncompatibleNotes': sum(len(x.get('notes') or []) for x in removed_tracks),
            'prunedTinyTracks': len(pruned_tracks),
            'prunedTinyNotes': sum(len(x.get('notes') or []) for x in pruned_tracks),
            'crossTrackDuplicateNotes': len(cross_duplicates),
        },
        'disclaimer': 'Track organization is a traceable heuristic over model program labels; it does not prove real sound-source separation or instrument classification accuracy.',
    }
    return out


def merge_record_targets(organized):
    out = {}
    for m in (organized.get('trackOrganization') or {}).get('merges') or []:
        out[m['fromTrackId']] = m['intoTrackId']
    return out
