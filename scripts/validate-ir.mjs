#!/usr/bin/env node
/* Validate an Event IR JSON from stdin or a file using the project's own validateIR().
 * Usage: node scripts/validate-ir.mjs [path/to/ir.json]
 * stdout: {"ok":true|false,"errors":[...],"warnings":[...],"tracks":N,"events":M}
 */
import fs from 'node:fs';
import process from 'node:process';
import { validateIR } from '../js/transcribe/eventir.js';

let raw = '';
try {
  const p = process.argv[2];
  raw = p ? fs.readFileSync(p, 'utf8') : fs.readFileSync(0, 'utf8');
  const ir = JSON.parse(raw);
  const chk = validateIR(ir);
  const tracks = Array.isArray(ir.tracks) ? ir.tracks : [];
  const events = tracks.reduce((a, t) => a + ((t && Array.isArray(t.events)) ? t.events.length : 0), 0);
  process.stdout.write(JSON.stringify({ ok: !!chk.ok, errors: chk.errors || [], warnings: chk.warnings || [], tracks: tracks.length, events }));
  process.exit(chk.ok ? 0 : 1);
} catch (e) {
  process.stdout.write(JSON.stringify({ ok: false, errors: [String(e && e.message ? e.message : e)], warnings: [], tracks: 0, events: 0 }));
  process.exit(1);
}
