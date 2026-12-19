import json
import subprocess
import tempfile
import unittest
from pathlib import Path
import mido

ROOT = Path(__file__).resolve().parents[4]
import sys
sys.path.insert(0, str(ROOT / 'server' / 'ai' / 'mt3'))
from midi_ir import convert_midi_to_ir, MidiConversionError

NODE = 'node'


def write_type1_midi(path, include_empty=True, unmatched=False):
    mid = mido.MidiFile(type=1, ticks_per_beat=480)
    tr0 = mido.MidiTrack()
    mid.tracks.append(tr0)
    tr0.append(mido.MetaMessage('track_name', name='Conductor', time=0))
    tr0.append(mido.MetaMessage('set_tempo', tempo=500000, time=0))
    tr0.append(mido.MetaMessage('time_signature', numerator=3, denominator=4, time=0))
    tr0.append(mido.MetaMessage('set_tempo', tempo=1000000, time=960))
    specs = [
        ('Piano', 0, 0, [(0, 480, 60, 80), (480, 960, 64, 90)]),
        ('Drums', 9, 0, [(0, 240, 36, 100), (240, 480, 38, 70)]),
        ('Bass', 1, 32, [(0, 960, 40, 85)]),
    ]
    for name, ch, program, notes in specs:
        tr = mido.MidiTrack()
        mid.tracks.append(tr)
        tr.append(mido.MetaMessage('track_name', name=name, time=0))
        if name != 'Drums':
            tr.append(mido.Message('program_change', program=program, channel=ch, time=0))
        ev = []
        for onset, offset, pitch, vel in notes:
            ev.append((onset, 1, pitch, vel))
            ev.append((offset, 0, pitch, 0))
        if unmatched and name == 'Piano':
            ev.append((960, 1, 67, 60))
        ev.sort(key=lambda x: (x[0], x[1]))
        last = 0
        for tick, is_on, pitch, vel in ev:
            tr.append(mido.Message('note_on' if is_on else 'note_off', note=pitch, velocity=vel, channel=ch, time=tick - last))
            last = tick
        tr.append(mido.MetaMessage('end_of_track', time=0))
    if include_empty:
        tr = mido.MidiTrack()
        mid.tracks.append(tr)
        tr.append(mido.MetaMessage('track_name', name='Empty', time=0))
        tr.append(mido.MetaMessage('end_of_track', time=0))
    mid.save(str(path))


class MidiIrTests(unittest.TestCase):
    def setUp(self):
        rt = ROOT / 'models' / 'yourmt3plus' / 'runtime'
        rt.mkdir(parents=True, exist_ok=True)
        self.tmp = tempfile.TemporaryDirectory(dir=str(rt))
        self.addCleanup(self.tmp.cleanup)

    def test_type1_multiprogram_drums_tempo_empty(self):
        p = Path(self.tmp.name) / 'multi.mid'
        write_type1_midi(p)
        ir, warnings = convert_midi_to_ir(str(p), meta={'device': 'cpu', 'sourceRevision': 'rev-test'})
        self.assertEqual(ir['version'], 2)
        self.assertEqual([t['name'] for t in ir['tracks']], ['Piano', 'Drums', 'Bass'])
        by = {t['name']: t for t in ir['tracks']}
        self.assertEqual(by['Piano']['instrument'], 'piano')
        self.assertEqual(by['Piano']['kind'], 'mel')
        self.assertEqual(by['Drums']['instrument'], 'drums')
        self.assertEqual(by['Drums']['kind'], 'drum')
        self.assertEqual(by['Drums']['role'], 'drum')
        self.assertTrue(all(e['extra']['isDrum'] for e in by['Drums']['events']))
        self.assertTrue(all(e['channel'] == 9 for e in by['Drums']['events']))
        self.assertEqual(by['Bass']['instrument'], 'bass')
        self.assertEqual(by['Piano']['events'][0]['onset'], 0)
        self.assertAlmostEqual(by['Piano']['events'][0]['offset'], 0.5, places=6)
        self.assertAlmostEqual(by['Piano']['events'][1]['offset'], 1.0, places=6)
        self.assertEqual(by['Piano']['events'][0]['pitch'], 60)
        self.assertEqual(by['Piano']['events'][0]['velocity'], 80)
        self.assertEqual(ir['timeMap']['meterN'], 3)
        self.assertEqual(ir['timeMap']['tempoMap'][0]['bpm'], 120)
        self.assertEqual(ir['timeMap']['tempoMap'][1]['bpm'], 60)
        self.assertTrue(any('empty track' in w.lower() for w in warnings))
        self.assertEqual(ir['source']['sourceRevision'], 'rev-test')
        self.assertEqual(ir['source']['device'], 'cpu')
        irpath = Path(self.tmp.name) / 'ir.json'
        irpath.write_text(json.dumps(ir), encoding='utf-8')
        proc = subprocess.run([NODE, str(ROOT / 'scripts' / 'validate-ir.mjs'), str(irpath)], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        out = json.loads(proc.stdout)
        self.assertTrue(out['ok'])
        self.assertEqual(out['tracks'], 3)

    def test_unmatched_note_warning_not_silent(self):
        p = Path(self.tmp.name) / 'unmatched.mid'
        write_type1_midi(p, include_empty=False, unmatched=True)
        ir, warnings = convert_midi_to_ir(str(p))
        self.assertTrue(any('unmatched note_on' in w for w in warnings))
        piano_events = [e for t in ir['tracks'] if t['name'] == 'Piano' for e in t['events']]
        self.assertIn(67, [e['pitch'] for e in piano_events])

    def test_validate_ir_rejects_invalid_document(self):
        p = Path(self.tmp.name) / 'bad.json'
        p.write_text(json.dumps({'version': 2, 'tracks': 'not-an-array'}), encoding='utf-8')
        proc = subprocess.run([NODE, str(ROOT / 'scripts' / 'validate-ir.mjs'), str(p)], capture_output=True, text=True)
        self.assertNotEqual(proc.returncode, 0)
        out = json.loads(proc.stdout)
        self.assertFalse(out['ok'])
        self.assertTrue(out['errors'])

    def test_malformed_midi_error(self):
        p = Path(self.tmp.name) / 'bad.mid'
        p.write_bytes(b'this is not midi')
        with self.assertRaises(MidiConversionError) as cm:
            convert_midi_to_ir(str(p))
        self.assertEqual(cm.exception.code, 'midi-parse-failed')

    def test_unsupported_type_error(self):
        mid = mido.MidiFile(type=2, ticks_per_beat=480)
        p = Path(self.tmp.name) / 'type2.mid'
        mid.save(str(p))
        with self.assertRaises(MidiConversionError) as cm:
            convert_midi_to_ir(str(p))
        self.assertEqual(cm.exception.code, 'midi-type-unsupported')

    def test_empty_midi_gives_valid_empty_ir(self):
        mid = mido.MidiFile(type=1, ticks_per_beat=480)
        tr = mido.MidiTrack(); mid.tracks.append(tr)
        tr.append(mido.MetaMessage('end_of_track', time=0))
        p = Path(self.tmp.name) / 'empty.mid'
        mid.save(str(p))
        ir, warnings = convert_midi_to_ir(str(p))
        self.assertEqual(ir['version'], 2)
        self.assertEqual(ir['tracks'], [])
        self.assertTrue(any('empty track' in w.lower() for w in warnings))


if __name__ == '__main__':
    unittest.main()
