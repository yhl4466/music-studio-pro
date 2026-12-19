import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
import mido

ROOT = Path(__file__).resolve().parents[4]
sys.path.insert(0, str(ROOT / 'server' / 'ai' / 'mt3'))
from midi_ir import convert_midi_to_ir, parse_midi_summary, MidiConversionError
from track_organizer import organize_tracks, TrackOrganizationError, POLICIES, STEM_IDS


def note(t, off, p, v=100, ch=0, prog=0, drum=False):
    return {'onset': t, 'offset': off, 'pitch': p, 'velocity': v, 'channel': ch, 'program': prog, 'isDrum': drum}


def track(tid, name, notes, prog=0, ch=0, mt=1, drum=False, hint=None):
    return {'id': tid, 'name': name, 'instrumentHint': hint or name, 'program': prog, 'channel': ch, 'midiTrack': mt, 'isDrum': drum, 'notes': notes}


def summary(tracks):
    return {'type': 1, 'ticksPerBeat': 480, 'durationSec': 5.2, 'initialBpm': 120,
            'tempoMap': [{'time': 0, 'bpm': 120}], 'timeSignatures': [{'time': 0, 'numerator': 4, 'denominator': 4}],
            'tracks': tracks, 'emptyTracks': [], 'warnings': [], 'meta': {}}


def chords_summary():
    ep = [
        note(0.1, 1.48, 60), note(0.1, 1.48, 64), note(0.1, 1.48, 67),
        note(1.7, 3.07, 53), note(1.7, 3.07, 57), note(1.7, 3.07, 60),
        note(3.2, 4.68, 55), note(3.2, 4.68, 59), note(3.2, 4.68, 62),
        note(0.3, 0.85, 72), note(0.9, 1.45, 74), note(1.9, 2.45, 76), note(4.1, 4.65, 71),
    ]
    gtr = [note(2.5, 3.05, 74, ch=1, prog=24), note(3.5, 4.05, 72, ch=1, prog=24)]
    return summary([track('ep', 'Electric Piano', ep, prog=2, ch=0, mt=1), track('gtr', 'Guitar (clean)', gtr, prog=24, ch=1, mt=2)])


class TrackOrganizerTests(unittest.TestCase):
    def test_preserve_keeps_original_program_tracks(self):
        s = chords_summary()
        o = organize_tracks(s, 'preserve')
        self.assertEqual([t['id'] for t in o['tracks']], ['ep', 'gtr'])
        self.assertEqual(o['trackOrganization']['stats']['inputTracks'], 2)
        self.assertEqual(o['trackOrganization']['stats']['mergedTracks'], 0)
        # Input summary itself is not mutated
        self.assertEqual(len(s['tracks']), 2)

    def test_conservative_and_automatic_absorb_embedded_fragment(self):
        for policy in ('conservative', 'automatic'):
            o = organize_tracks(chords_summary(), policy)
            self.assertEqual(len(o['tracks']), 1, policy)
            self.assertEqual([t['id'] for t in o['tracks']], ['ep'])
            self.assertEqual(len(o['tracks'][0]['notes']), 15, policy)
            self.assertEqual(sum(len(t['notes']) for t in o['tracks']), 15)
            org = o['trackOrganization']
            self.assertEqual(org['stats']['mergedTracks'], 1)
            m = org['merges'][0]
            self.assertEqual((m['fromTrackId'], m['intoTrackId']), ('gtr', 'ep'))
            self.assertEqual(m['kind'], 'fragment')
            self.assertEqual(m['metrics']['pitchMatch'], 1.0)
            self.assertEqual(m['metrics']['containment'], 1.0)
            self.assertEqual(len(m['noteMappings']), 2)
            self.assertTrue(all(x['kept'] for x in m['noteMappings']))
            self.assertIn('mergedFrom', o['tracks'][0]['source'])
            self.assertEqual({n['originTrackId'] for n in o['tracks'][0]['notes']}, {'ep', 'gtr'})
            # Notes retain their original times/pitches/velocities (no note lost)
            self.assertTrue(any(n['originTrackId'] == 'gtr' and n['pitch'] == 74 and n['onset'] == 2.5 for n in o['tracks'][0]['notes']))

    def test_true_multi_instrument_structure_is_preserved(self):
        tracks = [
            track('piano', 'Acoustic Piano', [note(0.1 + i * 0.2, 0.25 + i * 0.2, 60 + (i % 5)) for i in range(8)], prog=0, ch=0),
            track('bass', 'Bass', [note(0.1 + i * 0.4, 0.3 + i * 0.4, 36 + (i % 4)) for i in range(6)], prog=33, ch=1),
            track('drums', 'Drums', [note(0.2 + i * 0.5, 0.3 + i * 0.5, 36, ch=9, drum=True) for i in range(5)], prog=0, ch=9, drum=True),
            track('violin', 'Strings', [note(1.0 + i * 0.5, 1.4 + i * 0.5, 69, ch=2) for i in range(4)], prog=48, ch=2),
        ]
        o = organize_tracks(summary(tracks), 'automatic')
        self.assertEqual([t['id'] for t in o['tracks']], ['piano', 'bass', 'drums', 'violin'])
        self.assertEqual(o['trackOrganization']['stats']['mergedTracks'], 0)

    def test_ambiguous_fragment_is_kept_with_warning(self):
        host = track('host', 'Piano', [note(0.1 + i * 0.3, 0.3 + i * 0.3, 60 + i) for i in range(10)], prog=0, mt=1)
        # embedded and small, but pitch 90 is not in host's pitch set
        frag = track('brass', 'Brass', [note(1.0, 1.4, 90), note(1.6, 2.0, 91)], prog=56, mt=2)
        o = organize_tracks(summary([host, frag]), 'automatic')
        self.assertEqual([t['id'] for t in o['tracks']], ['host', 'brass'])
        self.assertEqual(o['trackOrganization']['stats']['mergedTracks'], 0)
        self.assertTrue(o['trackOrganization']['unmergedCandidates'])
        self.assertTrue(any('pitch-set overlap' in r for c in o['trackOrganization']['unmergedCandidates'] for r in c['reasons']))
        self.assertTrue(any('track-organizer' in w for w in o['warnings']))

    def test_drums_never_merge_with_melodic(self):
        host = track('piano', 'Piano', [note(0.1 + i * 0.2, 0.3 + i * 0.2, 60) for i in range(8)], prog=0, mt=1)
        drums = track('drums', 'Drums', [note(0.2, 0.25, 60, ch=9, drum=True)], prog=0, ch=9, mt=2, drum=True)
        o = organize_tracks(summary([host, drums]), 'automatic')
        self.assertEqual([t['id'] for t in o['tracks']], ['piano', 'drums'])
        self.assertEqual(o['trackOrganization']['stats']['mergedTracks'], 0)

    def test_automatic_duplicate_track_merge_is_traceable(self):
        notes = [note(0.1 + i * 0.5, 0.4 + i * 0.5, 60 + i) for i in range(5)]
        s = summary([track('a', 'Piano', notes, prog=0, mt=1), track('b', 'Guitar (clean)', [dict(n, channel=1, program=24) for n in notes], prog=24, ch=1, mt=2)])
        o = organize_tracks(s, 'automatic')
        self.assertEqual(len(o['tracks']), 1)
        org = o['trackOrganization']
        self.assertEqual(org['stats']['outputNotes'], 5)
        self.assertEqual(org['stats']['droppedDuplicateNotes'], 5)
        m = org['merges'][0]
        self.assertEqual(m['kind'], 'duplicate')
        self.assertEqual(len(m['droppedDuplicates']), 5)
        self.assertEqual({x['originId'] for x in m['noteMappings']}, {'b-n0', 'b-n1', 'b-n2', 'b-n3', 'b-n4'})
        self.assertTrue(all('duplicateOf' in x for x in m['noteMappings']))

    def test_invalid_policy_raises(self):
        with self.assertRaises(TrackOrganizationError):
            organize_tracks(chords_summary(), 'bogus')

    def test_force_stem_single_track_preserves_origin_and_dedupes(self):
        s = chords_summary()
        o = organize_tracks(s, 'preserve', force_stem='other')
        self.assertEqual(len(o['tracks']), 1, 'stem-first must not split into multiple output tracks')
        self.assertEqual(len(o['tracks'][0]['notes']), 15)
        self.assertTrue(o['trackOrganization']['forceSingleTrack'])
        self.assertEqual(o['trackOrganization']['forceStem'], 'other')
        self.assertTrue(o['trackOrganization']['merges'])
        self.assertTrue(any(m['kind'] == 'stem-force' for m in o['trackOrganization']['merges']))
        # program tracks remain in provenance
        self.assertEqual(sorted(o['tracks'][0]['source']['originalTrackIds']), ['ep', 'gtr'])
        self.assertEqual({n['originTrackId'] for n in o['tracks'][0]['notes']}, {'ep', 'gtr'})
        # duplicate notes are still only removed with provenance
        dup = [note(0.2, 0.5, 60), note(0.8, 1.1, 64)]
        s2 = summary([track('a', 'Piano', dup, prog=0, mt=1), track('b', 'Guitar (clean)', [dict(n, channel=1, program=24) for n in dup], prog=24, ch=1, mt=2)])
        o2 = organize_tracks(s2, 'automatic', force_stem='other')
        self.assertEqual(len(o2['tracks']), 1)
        self.assertEqual(o2['trackOrganization']['stats']['outputNotes'], 2)
        self.assertEqual(o2['trackOrganization']['stats']['droppedDuplicateNotes'], 2)

    def test_force_stem_vocals_renames_and_invalid_stem_raises(self):
        s = summary([track('a', 'Reed', [note(0.1, 0.4, 69)], prog=64, mt=1), track('b', 'Singing Voice', [note(0.5, 0.9, 72, ch=1)], prog=65, ch=1, mt=2)])
        o = organize_tracks(s, 'automatic', force_stem='vocals')
        self.assertEqual([t['id'] for t in o['tracks']], ['b'])
        self.assertEqual(o['tracks'][0]['name'], 'Singing Voice')
        self.assertEqual(o['tracks'][0]['instrumentHint'], 'Singing Voice')
        self.assertEqual(len(o['tracks'][0]['notes']), 2)
        with self.assertRaises(TrackOrganizationError):
            organize_tracks(s, 'automatic', force_stem='bogus')

    def test_forced_non_drum_stem_with_stray_drum_notes_stays_melodic(self):
        # Regression: Node previously treated the whole forced stem as drums when any merged
        # note had isDrum/channel 9 (e.g. a stray Drums prediction in Bass/Vocals/Other stem).
        m = mido.MidiFile(type=1, ticks_per_beat=480)
        c = mido.MidiTrack(); m.tracks.append(c)
        c.append(mido.MetaMessage('track_name', name='Conductor', time=0))
        c.append(mido.MetaMessage('set_tempo', tempo=500000, time=0))

        def add(name, ch, program, notes, drum=False):
            tr = mido.MidiTrack(); m.tracks.append(tr)
            tr.append(mido.MetaMessage('track_name', name=name, time=0))
            if not drum:
                tr.append(mido.Message('program_change', program=program, channel=ch, time=0))
            ev = []
            for on, off, pitch in notes:
                ev.append((on, 1, pitch)); ev.append((off, 0, pitch))
            ev.sort(key=lambda x: (x[0], x[1]))
            last = 0
            for tick, ison, pitch in ev:
                tr.append(mido.Message('note_on' if ison else 'note_off', note=pitch, velocity=100 if ison else 0, channel=ch, time=tick - last)); last = tick
            tr.append(mido.MetaMessage('end_of_track', time=0))

        add('Bass', 0, 33, [(0, 480, 48), (480, 960, 50)])
        add('Drums', 9, 0, [(0, 120, 36)], drum=True)
        base = ROOT / 'models' / 'yourmt3plus' / 'runtime'
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=str(base)) as td:
            path = Path(td) / 'bass_with_stray_drums.mid'
            m.save(str(path))
            ir, warnings = convert_midi_to_ir(str(path), track_policy='preserve', stem='bass')
        self.assertEqual(len(ir['tracks']), 1)
        t = ir['tracks'][0]
        self.assertEqual(t['name'], 'Bass')
        self.assertEqual(t['instrument'], 'bass')
        self.assertEqual(t['kind'], 'mel')
        self.assertNotEqual(t['role'], 'drum')
        self.assertEqual(len(t['events']), 3)
        self.assertEqual(ir['source']['trackOrganization']['forceStem'], 'bass')

    def test_stem_mode_multi_preserves_program_tracks_for_other(self):
        m = mido.MidiFile(type=1, ticks_per_beat=480)
        c = mido.MidiTrack(); m.tracks.append(c)
        c.append(mido.MetaMessage('track_name', name='Conductor', time=0))
        c.append(mido.MetaMessage('set_tempo', tempo=500000, time=0))

        def add(name, ch, program, notes):
            tr = mido.MidiTrack(); m.tracks.append(tr)
            tr.append(mido.MetaMessage('track_name', name=name, time=0))
            tr.append(mido.Message('program_change', program=program, channel=ch, time=0))
            ev = []
            for on, off, pitch in notes:
                ev.append((on, 1, pitch)); ev.append((off, 0, pitch))
            ev.sort(key=lambda x: (x[0], x[1]))
            last = 0
            for tick, ison, pitch in ev:
                tr.append(mido.Message('note_on' if ison else 'note_off', note=pitch, velocity=100 if ison else 0, channel=ch, time=tick - last)); last = tick
            tr.append(mido.MetaMessage('end_of_track', time=0))

        add('Acoustic Piano', 0, 0, [(0, 480, 60), (480, 960, 64)])
        add('Strings', 1, 48, [(0, 960, 67), (480, 960, 72)])
        base = ROOT / 'models' / 'yourmt3plus' / 'runtime'
        base.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=str(base)) as td:
            path = Path(td) / 'other_multi.mid'
            m.save(str(path))
            ir, warnings = convert_midi_to_ir(str(path), track_policy='preserve', stem='other', stem_mode='multi')
            forced, _ = convert_midi_to_ir(str(path), track_policy='preserve', stem='other', stem_mode='force')
        self.assertEqual(len(ir['tracks']), 2)
        self.assertEqual(sorted(t['name'] for t in ir['tracks']), ['Acoustic Piano', 'Strings'])
        self.assertTrue(all(t['kind'] == 'mel' for t in ir['tracks']))
        self.assertIsNone(ir['source']['trackOrganization'].get('forceStem'))
        self.assertEqual(len(forced['tracks']), 1)
        self.assertEqual(forced['source']['trackOrganization']['forceStem'], 'other')

    def test_strict_stem_filter_removes_bleed_from_vocals(self):
        s = summary([
            track('sing', 'Singing Voice', [note(0.1 + i * 0.1, 0.2 + i * 0.1, 60 + i) for i in range(5)], prog=65, ch=0, mt=1),
            track('gtr', 'Guitar (clean)', [note(0.2, 0.5, 64), note(0.8, 1.0, 65), note(1.2, 1.4, 67), note(1.6, 1.8, 69)], prog=24, ch=1, mt=2),
        ])
        o = organize_tracks(s, 'preserve', force_stem='vocals', stem_hint='vocals', stem_filter=True)
        self.assertEqual(len(o['tracks']), 1)
        self.assertEqual(o['tracks'][0]['name'], 'Singing Voice')
        self.assertEqual(len(o['tracks'][0]['notes']), 5)
        org = o['trackOrganization']
        self.assertEqual(org['stats']['removedIncompatibleTracks'], 1)
        self.assertEqual(org['stats']['removedIncompatibleNotes'], 4)
        self.assertEqual(org['removedTracks'][0]['name'], 'Guitar (clean)')
        self.assertEqual(len(org['removedTracks'][0]['notes']), 4)
        self.assertTrue(any('stem-filter[vocals]' in w for w in o['warnings']))

    def test_other_strict_prunes_tiny_tracks_and_cross_program_duplicates(self):
        piano_notes = [note(0.2 + i * 0.25, 0.4 + i * 0.25, 60 + i) for i in range(12)]
        strings_notes = [dict(n, channel=1, program=48) for n in piano_notes]
        s = summary([
            track('piano', 'Acoustic Piano', piano_notes, prog=0, ch=0, mt=1),
            track('strings', 'Strings', strings_notes, prog=48, ch=1, mt=2),
            track('brass', 'Brass', [note(0.1, 0.2, 50), note(0.4, 0.5, 52), note(0.7, 0.8, 54)], prog=56, ch=2, mt=3),
            track('vocal', 'Singing Voice', [note(0.3, 0.6, 67, ch=3)], prog=65, ch=3, mt=4),
        ])
        o = organize_tracks(s, 'preserve', stem_hint='other', stem_filter=True, min_track_notes=10, dedupe_cross_track=True)
        self.assertEqual([t['id'] for t in o['tracks']], ['piano'])
        self.assertEqual(len(o['tracks'][0]['notes']), 12)
        org = o['trackOrganization']
        self.assertEqual(org['stats']['removedIncompatibleTracks'], 1)
        self.assertEqual(org['stats']['removedIncompatibleNotes'], 1)
        self.assertEqual(org['stats']['prunedTinyTracks'], 1)
        self.assertEqual(org['stats']['prunedTinyNotes'], 3)
        self.assertEqual(org['stats']['crossTrackDuplicateNotes'], 12)
        self.assertEqual(len(org['crossTrackDuplicates']), 12)
        self.assertEqual(org['prunedTracks'][0]['name'], 'Brass')
        self.assertTrue(any('cross-program duplicate' in w for w in o['warnings']))

    def test_convert_midi_to_ir_preserves_origin_and_validation(self):
        mid = mido.MidiFile(type=1, ticks_per_beat=480)
        tr0 = mido.MidiTrack(); mid.tracks.append(tr0)
        tr0.append(mido.MetaMessage('set_tempo', tempo=500000, time=0))
        # MIDI track 1: Electric Piano notes (program 2), cannot actually have program 2 as piano? MIDI allows.
        tr1 = mido.MidiTrack(); mid.tracks.append(tr1)
        tr1.append(mido.MetaMessage('track_name', name='Electric Piano', time=0))
        tr1.append(mido.Message('program_change', program=2, channel=0, time=0))
        for onset, offset, p in [(0, 480, 60), (480, 960, 64), (960, 1440, 67), (1440, 1920, 72)]:
            tr1.append(mido.Message('note_on', note=p, velocity=100, channel=0, time=0))
            tr1.append(mido.Message('note_off', note=p, velocity=0, channel=0, time=offset - onset))
        tr1.append(mido.Message('note_on', note=74, velocity=100, channel=0, time=480))
        tr1.append(mido.Message('note_off', note=74, velocity=0, channel=0, time=240))
        # Simpler construct with delta times using mido.merge_tracks? use provided notes via separate MIDI build below
        # Track 2: Guitar (clean) fragments
        tr2 = mido.MidiTrack(); mid.tracks.append(tr2)
        tr2.append(mido.MetaMessage('track_name', name='Guitar (clean)', time=0))
        tr2.append(mido.Message('program_change', program=24, channel=1, time=0))
        # fragment notes at 1.5s (tick 1440) and 2.5s (tick 2400); host has notes across 0..? make host span to 5s
        # Current host ends at 2.0s; append more host notes later in track1? Better build clean synthetic MIDI separately.
        p = tempfile.TemporaryDirectory(dir=str(ROOT / 'models' / 'yourmt3plus' / 'runtime'))
        self.addCleanup(p.cleanup)
        path = Path(p.name) / 'organizer_test.mid'
        # Rebuild clean type-1 MIDI with explicit delta times
        m2 = mido.MidiFile(type=1, ticks_per_beat=480)
        c = mido.MidiTrack(); m2.tracks.append(c)
        c.append(mido.MetaMessage('track_name', name='Conductor', time=0))
        c.append(mido.MetaMessage('set_tempo', tempo=500000, time=0))
        def add_track(name, ch, program, notes, drum=False):
            t = mido.MidiTrack(); m2.tracks.append(t)
            t.append(mido.MetaMessage('track_name', name=name, time=0))
            if not drum: t.append(mido.Message('program_change', program=program, channel=ch, time=0))
            ev = []
            for on, off, pitch in notes:
                ev.append((on, 1, pitch)); ev.append((off, 0, pitch))
            ev.sort(key=lambda x: (x[0], x[1]))
            last = 0
            for tick, ison, pitch in ev:
                t.append(mido.Message('note_on' if ison else 'note_off', note=pitch, velocity=100 if ison else 0, channel=ch, time=tick - last)); last = tick
            t.append(mido.MetaMessage('end_of_track', time=0))
        host_notes = [(0, 480, 60), (480, 960, 64), (960, 1440, 67), (1440, 1920, 72), (1920, 2400, 71), (2400, 2880, 69)]
        host_notes.append((480, 960, 74))
        # fragment notes must be embedded in host span and pitches in host set; present in host pitch set but host does not have same times
        add_track('Electric Piano', 0, 2, host_notes)
        add_track('Guitar (clean)', 1, 24, [(2400, 2880, 74), (2880, 3360, 72)])
        # extend host track to 4.0s with more notes? Existing host span 0-3.0s, fragment 2.5-3.5s partly outside -> add host notes at end
        # Simpler: use guitar notes inside 1.0-2.0s: (960,1440,74) overlaps host span
        m2.save(str(path))
        # Instead test direct organizer conversion with a summary-like MIDI is enough to verify provenance/validation;
        # use track policy preserve to assert origin fields and automatic on this MIDI should keep because fragment not contained.
        ir_preserve, _ = convert_midi_to_ir(str(path), track_policy='preserve')
        self.assertEqual(len(ir_preserve['tracks']), 2)
        ir_auto, _ = convert_midi_to_ir(str(path), track_policy='automatic')
        self.assertEqual(ir_auto['source']['trackOrganization']['policy'], 'automatic')
        self.assertTrue(ir_auto['source']['trackOrganization']['stats']['inputTracks'] >= 2)
        self.assertTrue(all(e.get('source') and e['source'].get('originTrackId') for t in ir_auto['tracks'] for e in t['events']))
        # Independent validateIR CLI
        ip = Path(p.name) / 'ir.json'; ip.write_text(json.dumps(ir_auto), encoding='utf-8')
        proc = subprocess.run(['node', str(ROOT / 'scripts' / 'validate-ir.mjs'), str(ip)], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(json.loads(proc.stdout)['ok'])
        with self.assertRaises(MidiConversionError) as cm:
            convert_midi_to_ir(str(path), track_policy='bogus')
        self.assertEqual(cm.exception.code, 'track-policy-invalid')


if __name__ == '__main__':
    unittest.main()
