// Merkt sich den Belegungsplan und meldet jede Änderung im Laufprotokoll (Zeilen mit 📝).
// Der Stand liegt verschlüsselt in plan.enc, weil dieses Repo öffentlich ist. Notizen und Preise werden nie ausgegeben.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash, createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
const FILE = new URL('./plan.enc', import.meta.url);
const key = () => createHash('sha256').update('plan|' + process.env.DANFOSS_SECRET).digest();
const FELDER = { title: 'Titel', room: 'Raum', date: 'Datum', endDate: 'Enddatum', start: 'Beginn', end: 'Ende', recurrence: 'Wiederholung', exceptions: 'Ausnahmen', continuous: 'durchgehend' };
const STILL = { note: 'Notiz', price: 'Preis' };
const norm = v => Array.isArray(v) ? [...v].sort().join(', ') : v == null || v === false || v === 'none' ? '' : String(v);
const bild = e => Object.fromEntries([...Object.keys(FELDER), ...Object.keys(STILL)].map(k => [k, norm(e[k])]));
const kurz = b => `«${b.title}» ${b.room} · ${b.date}${b.endDate && b.endDate !== b.date ? ' bis ' + b.endDate : ''} · ${b.start}–${b.end}${b.recurrence ? ' · ' + b.recurrence : ''}`;
const zeit = t => t ? new Date(t).toLocaleString('de-CH', { timeZone: 'Europe/Zurich' }) : '?';

function lade() {
  if (!existsSync(FILE)) return null;
  try {
    const b = Buffer.from(readFileSync(FILE, 'utf8'), 'base64');
    const d = createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString());
  } catch (e) { console.log('⚠️ Planstand nicht lesbar, wird neu angelegt: ' + e.message); return null; }
}
function speichere(o) {
  const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key(), iv);
  const x = Buffer.concat([c.update(JSON.stringify(o)), c.final()]);
  writeFileSync(FILE, Buffer.concat([iv, c.getAuthTag(), x]).toString('base64') + '\n');
}
export function planAenderungen(events) {
  const neu = Object.fromEntries(events.map(e => [e.id, bild(e)])), wann = Object.fromEntries(events.map(e => [e.id, e._geaendert]));
  const alt = lade();
  if (!alt) {
    console.log(`📝 Planstand angelegt: ${events.length} Einträge`);
    const seit = new Date(Date.now() - 48 * 3600e3).toISOString();
    for (const e of events.filter(e => e._geaendert >= seit)) console.log(`📝 ZULETZT GEÄNDERT ${zeit(e._geaendert)}: ${kurz(neu[e.id])}`);
    return speichere(neu);
  }
  let n = 0;
  for (const id of Object.keys(neu)) {
    if (!alt[id]) { n++; console.log(`📝 NEU ${zeit(wann[id])}: ${kurz(neu[id])}`); continue; }
    const d = [...Object.entries(FELDER).filter(([k]) => alt[id][k] !== neu[id][k]).map(([k, t]) => `${t}: ${alt[id][k] || '–'} → ${neu[id][k] || '–'}`),
      ...Object.entries(STILL).filter(([k]) => alt[id][k] !== neu[id][k]).map(([, t]) => `${t} geändert`)];
    if (d.length) { n++; console.log(`📝 GEÄNDERT ${zeit(wann[id])}: ${kurz(neu[id])} | ${d.join('; ')}`); }
  }
  for (const id of Object.keys(alt)) if (!neu[id]) { n++; console.log(`📝 GELÖSCHT: ${kurz(alt[id])}`); }
  if (n) speichere(neu);
}
