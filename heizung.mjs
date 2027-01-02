// Heizung Brunnmatt – steuert die Danfoss-Ally-Thermostate im Saal ("Kapelle") und im Gemeinschaftsraum
// anhand der Termine im Belegungsplan Brunnmattstrasse 50.
//
// Modi (Umgebungsvariable MODE):
//   test  – liest nur: Danfoss-Geräte + Status, Saal-Termine, was es tun WÜRDE. Ändert nichts.
//   run   – setzt die Solltemperatur und lernt die Aufheizgeschwindigkeit (state.json).
//
// Benötigte Secrets (GitHub → Settings → Secrets and variables → Actions):
//   DANFOSS_KEY, DANFOSS_SECRET, FIREBASE_EMAIL, FIREBASE_PASSWORD
// Optionale Variable HEIZUNG_REGELN (JSON), siehe README.

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { planAenderungen } from './plan.mjs';
import { buildWeekList, sendMail, mondayOf, dayTimes } from './liste.mjs';

process.env.TZ = 'Europe/Zurich';
const MODE = (process.env.MODE || 'test').toLowerCase();
const STATE_FILE = new URL('./state.json', import.meta.url);

// ── Einstellungen ────────────────────────────────────────────────
const DEFAULTS = {
  raum: 'Saal',                       // Raum im Belegungsplan
  geraete: [],                        // leer = alle Heizkörper-Thermostate; sonst Liste der Namen
  standard: 21.0,                     // °C bei Belegung
  absenkung: 15.0,                    // °C ohne Belegung
  vorheizenStartMin: 110,             // Vorheizen für 6 °C Unterschied, bis genug gelernt ist (Erfahrung: 15→21,5 °C in ca. 2 Std.)
  vorheizenMinMin: 45,                // nie kürzer als das
  vorheizenMaxMin: 240,               // nie länger als das
  pufferMin: 20,                      // Sicherheitspuffer (GitHub-Verspätung)
  nachlaufMin: 0,                     // nach Terminende noch warm halten
  frueherAbsenkenMin: 15,             // so viele Minuten vor Terminende schon absenken (Restwärme reicht)
  regeln: [                           // Stichwort im Titel oder in der Notiz → Temperatur
    { stichwort: 'Geigenunterricht', temp: 22.0, frueherAbsenkenMin: 30 },
    { stichwort: 'Falvai', temp: 22.0, frueherAbsenkenMin: 30 },
    { stichwort: 'Ballett', temp: 18.0 },
  ],
  // Termine, die im Belegungsplan früher beginnen, als es warm sein muss (wochentag: 0 = Sonntag)
  warmAb: [
    { wochentag: 0, beginn: '09:00', warmAb: '10:30' },   // Sonntag-Gottesdienst: Termin ab 9:00, Gottesdienst erst 10:30
  ],
  // Termine, bei denen früher abgeschaltet werden soll, als sie im Belegungsplan enden
  // Temperatur nach Wochentag und Tageszeit (gilt, wenn im Termin keine Temperatur steht)
  tempNachTag: [
    { wochentag: 3, abStunde: 17, temp: 22.0 },   // Mittwochabend: wenige Leute → 22 °C
  ],
  warmBis: [
    { wochentag: 0, beginn: '14:30', warmBis: '17:00' },  // alter Sonntagnachmittag-Termin (14:30–18:30), bis er gelöscht ist
    { wochentag: 0, beginn: '15:00', warmBis: '17:00' },  // Koreaner im Saal So 15:00–17:30: Heizung nur bis 17:00 (Restwärme)
  ],
};
let CFG = { ...DEFAULTS };   // Einstellungen des Raums, der gerade bearbeitet wird
if (process.env.HEIZUNG_REGELN) {
  try { CFG = { ...CFG, ...JSON.parse(process.env.HEIZUNG_REGELN) }; }
  catch (e) { console.log('⚠️ HEIZUNG_REGELN ist kein gültiges JSON – Standardwerte werden verwendet.'); }
}

// ── Räume ────────────────────────────────────────────────────────
// Jeder Raum hat eigene Termine, eigene Heizkörper und einen eigenen Lernstand.
// HEIZUNG_REGELN gilt nur für die Kapelle.
const istGemeinschaft = n => /gemeinschaft/i.test(String(n));
const RAEUME = [
  { name: 'Kapelle', key: null, geraet: n => !istGemeinschaft(n), cfg: CFG },   // Lernstand direkt in state.json
  { name: 'Gemeinschaftsraum', key: 'gemeinschaftsraum', geraet: istGemeinschaft, // Lernstand in state.json → raeume.gemeinschaftsraum
    cfg: { ...DEFAULTS, raum: 'Gemeinschaftsraum', regeln: [], tempNachTag: [],
      schubSoll: 21.0,                  // kein Schub auf 24 °C: Heizkörper nie über das Ziel stellen (1.1.2027: «klein» wurde 25 °C warm)
      vorheizenStartMin: 80,            // heizt schneller als die Kapelle (24.12.2026: 16,1 → 20,8 °C in 45 Min.)
      absenkung: 15.0,                  // Nacht: Grundtemperatur ohne Belegung
      tagTemp: { von: '07:00', bis: '19:00', temp: 19.0 },   // Tag: Grundtemperatur ohne Belegung (täglich)
      warmAb: [
        { datum: '2026-12-24', titel: 'Stalder', warmAb: '14:00' },                 // Weihnachtsfest Stalder: Termin ab 6:00, warm ab 14:00
        { wochentag: 0, beginn: '09:00', titel: 'Immanuel', warmAb: '10:30' },
      ],
      warmBis: [
        { wochentag: 0, beginn: '09:00', titel: 'Immanuel', warmBis: '12:30', exakt: true },
        { wochentag: 0, beginn: '14:30', titel: 'Koreaner', warmBis: '17:00', exakt: true },
      ],
      // Ganztägig gebucht, aber niemand schläft dort: nachts absenken. Vorheizen ab ca. 6:00, um 7:00 warm.
      nachtruhe: [{ datum: '2026-12-31', titel: 'Holländer', ab: '24:00', warm: '07:00', temp: 17 },   // Silvester: bis Mitternacht warm
        { titel: 'Holländer', ab: '23:00', warm: '07:00', temp: 19 }],
      durchheizen: [{ wochentag: 0, maxLueckeMin: 120 }],   // Sonntag: Pause zwischen zwei Anlässen warm lassen
    } },
];

// Grundtemperatur ohne Belegung: tagsüber (cfg.tagTemp) anders als nachts (cfg.absenkung)
function grundTemp(cfg, now) {
  const t = cfg.tagTemp;
  if (!t) return cfg.absenkung;
  const min = s => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
  const jetzt = now.getHours() * 60 + now.getMinutes();
  return jetzt >= min(t.von) && jetzt < min(t.bis) ? t.temp : cfg.absenkung;
}

// ── Firebase (Belegungsplan) ─────────────────────────────────────
const FB_API_KEY = 'AIzaSyAMn_FOZbcCyX4jptdwsuTkivDW_bw4T5o'; // öffentlicher Web-Key aus der Belegungs-App
const FB_PROJECT = 'brunnmatt-belegung';
const FS_COLLECTION = 'belegung_events';

async function firebaseLogin() {
  const r = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FB_API_KEY}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: need('FIREBASE_EMAIL'), password: need('FIREBASE_PASSWORD'), returnSecureToken: true }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Firebase-Login fehlgeschlagen: ' + (j.error?.message || r.status));
  return j.idToken;
}

function fsValue(v) {
  if (v == null) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fsValue);
  if ('mapValue' in v) return Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, fsValue(x)]));
  return null;
}

async function loadEvents(token) {
  const out = [];
  let pageToken = '';
  do {
    const url = `https://firestore.googleapis.com/v1/projects/${FB_PROJECT}/databases/(default)/documents/${FS_COLLECTION}?pageSize=300${pageToken ? '&pageToken=' + pageToken : ''}`;
    const r = await fetch(url, { headers: { Authorization: 'Bearer ' + token } });
    const j = await r.json();
    if (!r.ok) throw new Error('Firestore-Lesefehler: ' + (j.error?.message || r.status));
    for (const d of j.documents || []) {
      const ev = Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, fsValue(v)]));
      ev.id = d.name.split('/').pop(); ev._geaendert = d.updateTime;
      out.push(ev);
    }
    pageToken = j.nextPageToken || '';
  } while (pageToken);
  return out;
}

// ── Wiederholungen (gleiche Logik wie im Belegungsplan) ─────────
const p2 = n => String(n).padStart(2, '0');
const isoDate = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const parseDate = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
function nthWeekdayOfMonth(year, month, weekday, n) {
  const d = new Date(year, month, 1); let c = 0;
  while (d.getMonth() === month) { if (d.getDay() === weekday && ++c === n) return new Date(d); d.setDate(d.getDate() + 1); }
  return null;
}
function occursOn(ev, date) {
  const ds = isoDate(date);
  const rec = ev.recurrence || 'none';
  if (Array.isArray(ev.exceptions) && ev.exceptions.includes(ds)) return false;
  if (rec !== 'none' && ds < ev.date) return false;
  if (rec === 'none') return ev.endDate && ev.endDate > ev.date ? (ds >= ev.date && ds <= ev.endDate) : ev.date === ds;
  if (rec === 'weekly') return date.getDay() === parseDate(ev.date).getDay();
  if (rec.startsWith('monthly-')) {
    const n = +rec.split('-')[1];
    const nth = nthWeekdayOfMonth(date.getFullYear(), date.getMonth(), parseDate(ev.date).getDay(), n);
    return !!nth && isoDate(nth) === ds;
  }
  return false;
}

function tempFor(ev) {
  const text = `${ev.title || ''} ${ev.note || ''}`.toLowerCase();
  // Temperatur direkt im Termin, z.B. "18 Grad", "18°", "21,5 °C"
  const m = text.match(/(\d{2}(?:[.,]5)?)\s*(?:°|grad)/);
  if (m) { const t = parseFloat(m[1].replace(',', '.')); if (t >= 10 && t <= 25) return { temp: t, label: 'im Termin angegeben', frueher: CFG.frueherAbsenkenMin }; }
  for (const r of CFG.regeln || []) if (text.includes(String(r.stichwort).toLowerCase())) return { temp: r.temp, label: r.stichwort, frueher: r.frueherAbsenkenMin ?? CFG.frueherAbsenkenMin };
  return { temp: CFG.standard, label: 'Standard', frueher: CFG.frueherAbsenkenMin };
}

// Passt eine warmAb-/warmBis-Regel? Alle angegebenen Felder müssen stimmen (datum, wochentag, beginn, titel).
const regelPasst = (x, ev, day, beginn) =>
  (x.datum == null || x.datum === isoDate(day)) && (x.wochentag == null || x.wochentag === day.getDay()) &&
  (x.beginn == null || x.beginn === beginn) && (x.titel == null || String(ev.title || '').toLowerCase().includes(x.titel.toLowerCase()));

// Alle Belegungen des aktuellen Raums (CFG.raum) von gestern bis in 8 Tagen als konkrete Zeitfenster
function raumSlots(events, now) {
  const slots = [];
  for (let i = -1; i <= 8; i++) {
    const day = new Date(now); day.setHours(0, 0, 0, 0); day.setDate(day.getDate() + i);
    for (const ev of [...events, ...ZUSATZTERMINE]) {
      const rooms = String(ev.room || '').split(',').map(s => s.trim());
      if (!rooms.includes(CFG.raum) || !ev.start || !ev.end || !ev.date) continue;
      if (!occursOn(ev, day)) continue;
      const t = dayTimes(ev, isoDate(day));
      const [sh, sm] = t.start.split(':').map(Number), [eh, em] = t.end.split(':').map(Number);
      const start = new Date(day); start.setHours(sh, sm, 0, 0);
      const w = (CFG.warmAb || []).find(x => regelPasst(x, ev, day, t.start));
      if (w) { const [wh, wm] = w.warmAb.split(':').map(Number); start.setHours(wh, wm, 0, 0); }
      const end = new Date(day); end.setHours(eh, em, 0, 0);
      const wb = (CFG.warmBis || []).find(x => regelPasst(x, ev, day, t.start));
      if (wb) { const [bh, bm] = wb.warmBis.split(':').map(Number); end.setHours(bh, bm, 0, 0); }
      if (end <= start) end.setDate(end.getDate() + 1);
      const tf = tempFor(ev);
      if (wb?.exakt || ev.exakt) tf.frueher = 0;   // genau bis zur angegebenen Zeit
      const tt = (CFG.tempNachTag || []).find(x => x.wochentag === day.getDay() && sh >= (x.abStunde ?? 0));
      if (tt && tf.label !== 'im Termin angegeben') { tf.temp = tt.temp; tf.label = `${tf.label} · ${['So','Mo','Di','Mi','Do','Fr','Sa'][tt.wochentag]}abend ${tt.temp} °C`; }
      tf.temp = Math.min(tf.temp, Number(CFG.maxTemp ?? 21.5));   // nie über die Obergrenze planen (sonst gilt der Termin immer als «zu kalt»)
      const basis = { titel: ev.title || '', id: ev.id };
      if (AUSFALL.some(x => x.datum === isoDate(day) && x.id === ev.id)) continue;   // fällt aus, nicht heizen
      const nr = (CFG.nachtruhe || []).find(x => regelPasst(x, ev, day, t.start));
      if (nr) {
        const um = hm => { const [h, m] = hm.split(':').map(Number); const d = new Date(day); d.setHours(h, m, 0, 0); return d; };
        const warm = um(nr.warm), ab = um(nr.ab), nacht = { ...basis, temp: nr.temp, label: 'Nachtabsenkung', frueher: 0, nacht: true };
        if (start < warm) slots.push({ start, end: new Date(Math.min(warm, end)), ...nacht });
        if (end > ab) slots.push({ start: new Date(Math.max(ab, start)), end, ...nacht });
        const a = new Date(Math.max(start, warm)), b = new Date(Math.min(end, ab));
        if (b > a) slots.push({ start: a, end: b, ...basis, ...tf, frueher: 0 });
        continue;
      }
      slots.push({ start, end, ...basis, ...tf });
    }
  }
  slots.sort((a, b) => a.start - b.start);
  // Kurze Pausen zwischen zwei Anlässen durchheizen
  for (let i = 0; i + 1 < slots.length; i++) {
    const a = slots[i], b = slots[i + 1], luecke = (b.start - a.end) / 60000;
    const d = (CFG.durchheizen || []).find(x => x.wochentag === a.start.getDay());
    if (d && isoDate(a.start) === isoDate(b.start) && luecke >= 0 && luecke <= d.maxLueckeMin) { a.end = new Date(b.start); a.frueher = 0; }
  }
  return slots;
}

// ── Danfoss Ally ─────────────────────────────────────────────────
const ALLY = 'https://api.danfoss.com/ally';
async function danfossToken() {
  const basic = Buffer.from(`${need('DANFOSS_KEY')}:${need('DANFOSS_SECRET')}`).toString('base64');
  const r = await fetch('https://api.danfoss.com/oauth2/token', {
    method: 'POST',
    headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: 'grant_type=client_credentials',
  });
  const j = await r.json().catch(() => ({}));
  if (r.ok && j.access_token) return j.access_token;
  // Zweiter Versuch: Zugangsdaten im Formular statt im Header
  const r2 = await fetch('https://api.danfoss.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: need('DANFOSS_KEY'), client_secret: need('DANFOSS_SECRET') }).toString(),
  });
  const j2 = await r2.json().catch(() => ({}));
  if (r2.ok && j2.access_token) return j2.access_token;
  const why = j.error_description || j.error || j.fault?.faultstring || j2.error_description || j2.error || '';
  throw new Error(`Danfoss-Login fehlgeschlagen (HTTP ${r.status}/${r2.status}${why ? ': ' + why : ''}). Key/Secret prüfen.`);
}
// Danfoss hat ab und zu kurze Serverfehler (HTTP 500/502/503/504, 429) – dann bis zu 2× wiederholen (nach 5 und 15 Sek.).
// Befehle sind gefahrlos wiederholbar: es wird immer derselbe Sollwert gesetzt.
const sleep = ms => new Promise(res => setTimeout(res, ms));
async function ally(token, path, opts = {}) {
  const waits = [5000, 15000];
  for (let i = 0; ; i++) {
    let r, txt, netErr = null;
    try {
      r = await fetch(ALLY + path, { ...opts, headers: { Authorization: 'Bearer ' + token, Accept: 'application/json', 'Content-Type': 'application/json', ...(opts.headers || {}) } });
      txt = await r.text();
    } catch (e) { netErr = e; }
    const retryable = netErr || r.status === 429 || r.status >= 500;
    if (!netErr && r.ok) { try { return JSON.parse(txt); } catch { return { raw: txt }; } }
    const msg = netErr ? `Netzwerkfehler: ${netErr.message}` : `HTTP ${r.status} ${String(txt).slice(0, 200)}`;
    if (retryable && i < waits.length) {
      console.log(`↻ Danfoss ${opts.method || 'GET'} ${path}: ${netErr ? 'Netzwerkfehler' : 'HTTP ' + r.status} – neuer Versuch in ${waits[i] / 1000} Sek.`);
      await sleep(waits[i]); continue;
    }
    throw new Error(`Danfoss ${opts.method || 'GET'} ${path}: ${msg}`);
  }
}
const statusMap = list => Object.fromEntries((list || []).map(s => [s.code, s.value]));

async function findThermostats(token) {
  const devices = (await ally(token, '/devices')).result || [];
  return { devices, thermos: devices.filter(d => /thermostat/i.test(d.device_type || '')) };
}
function thermosFuer(raum, thermos) {
  const names = (CFG.geraete || []).map(n => String(n).toLowerCase());
  return thermos.filter(d => names.length ? names.includes(String(d.name || '').toLowerCase()) : raum.geraet(d.name));
}
const median = a => { const b = a.filter(x => x != null).sort((x, y) => x - y); if (!b.length) return null; const m = Math.floor(b.length / 2); return Math.round((b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2) * 10) / 10; };

// ── Lernen der Aufheizgeschwindigkeit ───────────────────────────
function loadState() {
  if (!existsSync(STATE_FILE)) return { rate: null, samples: 0, phase: null, lastSet: null };
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return { rate: null, samples: 0, phase: null, lastSet: null }; }
}
// ── Aussentemperatur Bern (Open-Meteo, kostenlos, ohne Schlüssel) ──
let AUSSEN = null;
async function loadOutside() {
  try {
    const r = await fetch('https://api.open-meteo.com/v1/forecast?latitude=46.94&longitude=7.43&current=temperature_2m&timezone=Europe%2FZurich');
    const j = await r.json();
    const t = j?.current?.temperature_2m;
    if (typeof t === 'number') AUSSEN = t;
  } catch { /* ohne Aussentemperatur weiter */ }
  return AUSSEN;
}
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));

// Aufheizgeschwindigkeit (°C/h) für die aktuelle Aussentemperatur
// Vorsichtig gerechnet: nie mehr als das 35-%-Quantil aller Messungen (die Messungen streuen stark,
// ein optimistischer Wert macht den Saal zu spät warm – z. B. So 20.12.2026: geplant 5,5 °C/h, real ~3 °C/h).
function quantil(arr, q) {
  const a = [...arr].sort((x, y) => x - y);
  const i = (a.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return a[lo] + (a[hi] - a[lo]) * (i - lo);
}
function rateModel(ms, tOut) {
  const withT = ms.filter(m => typeof m.aussen === 'number');
  if (tOut != null && withT.length >= 4) {
    const xs = withT.map(m => m.aussen), ys = withT.map(m => m.rate);
    const mx = xs.reduce((a, b) => a + b) / xs.length, my = ys.reduce((a, b) => a + b) / ys.length;
    const spread = Math.max(...xs) - Math.min(...xs);
    const sxx = xs.reduce((a, x) => a + (x - mx) ** 2, 0);
    const b = sxx ? xs.reduce((a, x, i) => a + (x - mx) * (ys[i] - my), 0) / sxx : 0;
    if (spread >= 4 && b > 0) return clamp(my + b * (tOut - mx), my * 0.4, my * 1.6); // echte Messkurve
    return my * clamp(1 + 0.03 * (tOut - mx), 0.6, 1.3);                               // Mittel + Faustregel
  }
  const recent = ms.slice(-6);
  return recent.reduce((a, m) => a + m.rate, 0) / recent.length;
}
function rateFor(state, tOut) {
  const ms = (state.messungen || []).filter(m => m.rate > 0);
  if (ms.length < 3) return null;
  const vorsichtig = quantil(ms.map(m => m.rate), CFG.rateQuantil ?? 0.35);
  return clamp(Math.min(rateModel(ms, tOut), vorsichtig), 1.5, 10);
}

function leadMinutes(state, current, target) {
  const need = Math.max(0, target - (current ?? CFG.absenkung));
  const rate = rateFor(state, AUSSEN);
  if (!rate || current == null) {
    // Noch nicht genug gelernt: Startwert für 6 °C Unterschied, kälter draussen → länger (3 % pro °C unter 5 °C)
    const kaelte = AUSSEN == null ? 1 : clamp(1 + 0.03 * (5 - AUSSEN), 0.8, 1.5);
    const m = CFG.vorheizenStartMin * Math.min(1, need / 6) * kaelte + (state.extraPuffer || 0);
    return Math.round(clamp(m, CFG.vorheizenMinMin, CFG.vorheizenMaxMin));
  }
  const gelernt = (need / rate) * 60 + CFG.pufferMin;
  const minimum = CFG.vorheizenStartMin * Math.min(1, need / 6);   // Erfahrungswert: 6 °C ≈ 110 Min.
  const m = Math.max(gelernt, minimum) + (state.extraPuffer || 0);
  return Math.round(clamp(m, CFG.vorheizenMinMin, CFG.vorheizenMaxMin));
}

function decide(slots, now, state, current) {
  let target = CFG.absenkung, reason = 'keine Belegung', chosen = null;
  for (const s of slots) {
    const lead = leadMinutes(state, current, s.temp);
    // Hat das Vorheizen für diesen Termin schon begonnen, bleibt es an (sonst schaltet es ab, sobald der Raum wärmer wird)
    const already = state.heizenFuer === s.start.toISOString();
    const from = already ? new Date(0) : new Date(s.start.getTime() - lead * 60000);
    const early = (s.end - s.start) > 60 * 60000 ? (s.frueher || 0) : 0; // nur bei Terminen über 1 Std.
    const to = new Date(s.end.getTime() + (CFG.nachlaufMin - early) * 60000);
    if (now >= from && now < to && s.temp > target - 0.01) {
      target = s.temp; chosen = s;
      reason = now < s.start ? `Vorheizen (${lead} Min.) für ${fmtT(s.start)} [${s.label}]` : `Belegung bis ${fmtT(s.end)} [${s.label}]`;
    }
  }
  return { target, reason, chosen };
}

const fmtT = d => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
const fmtD = d => d.toLocaleDateString('de-CH', { weekday: 'short', day: 'numeric', month: 'numeric' });
function need(k) { const v = (process.env[k] || '').trim(); if (!v) throw new Error(`Secret ${k} fehlt.`); return v; }
const tenth = v => (typeof v === 'number' ? v / 10 : null);

// ── Hauptprogramm ───────────────────────────────────────────────
// ── Batterie-Warnung (öffnet ein GitHub-Issue → E-Mail an den Besitzer) ──
const BATT_LIMIT = Number(CFG.batterieWarnung ?? 20);
function batteryOf(d) {
  const st = statusMap(d.status);
  for (const [k, v] of Object.entries(st)) if (/batt/i.test(k) && typeof v === 'number') return v;
  return null;
}
async function batteryCheck(devices) {
  const low = devices.map(d => ({ d, b: batteryOf(d) })).filter(x => x.b != null && x.b <= BATT_LIMIT);
  for (const d of devices) if (MODE === 'test') {
    const b = batteryOf(d); console.log(`  🔋 ${d.name}: ${b == null ? 'keine Batterieangabe' : b + '%'}`);
  }
  if (!low.length || MODE !== 'run') return;
  const repo = process.env.GITHUB_REPOSITORY, token = process.env.GITHUB_TOKEN;
  if (!repo || !token) { for (const { d, b } of low) console.log(`⚠️ Batterie tief: ${d.name} ${b}%`); return; }
  const gh = (path, opts = {}) => fetch('https://api.github.com/repos/' + repo + path, { ...opts, headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', ...(opts.headers || {}) } }).then(r => r.json());
  const open = await gh('/issues?state=open&labels=batterie&per_page=100');
  for (const { d, b } of low) {
    const title = `🔋 Batterie tief: ${d.name}`;
    if (Array.isArray(open) && open.some(i => i.title === title)) continue;
    await gh('/issues', { method: 'POST', body: JSON.stringify({ title, labels: ['batterie'],
      body: `Die Batterie von **${d.name}** (${d.device_type || 'Gerät'}) steht bei **${b}%** (Warnschwelle ${BATT_LIMIT}%).\n\nBitte Batterie wechseln und dieses Issue danach schliessen.` }) });
    console.log(`⚠️ Batterie-Warnung erstellt: ${d.name} ${b}%`);
  }
}

// ── Heizkörper, die wiederholt nicht warm werden (GitHub-Issue → E-Mail) ──
async function meldeNachzuegler(liste) {
  const repo = process.env.GITHUB_REPOSITORY, token = process.env.GITHUB_TOKEN;
  if (!repo || !token) return;
  const gh = (path, opts = {}) => fetch('https://api.github.com/repos/' + repo + path, { ...opts, headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', ...(opts.headers || {}) } }).then(r => r.json());
  const open = await gh('/issues?state=open&labels=heizkoerper&per_page=100');
  for (const { name, e } of liste) {
    const title = `🥶 Heizkörper wird nicht warm: ${name}`;
    if (Array.isArray(open) && open.some(i => i.title === title)) continue;
    await gh('/issues', { method: 'POST', body: JSON.stringify({ title, labels: ['heizkoerper'],
      body: `**${name}** war zu Terminbeginn ${e.mal}× in Folge deutlich kälter als die anderen Heizkörper auf dem gleichen Stockwerk:\n\n${e.werte.map(w => '- ' + w).join('\n')}\n\nBitte prüfen: Wird der Heizkörper warm? Ventil klemmt? Thermostat richtig montiert? Fenster/Tür in der Nähe?\nDanach dieses Issue schliessen.` }) });
    console.log(`⚠️ Nachzügler-Meldung erstellt: ${name}`);
  }
}

// Einzelne Termine, die ausfallen, aber noch im Belegungsplan stehen
// Zusätzliche Belegungen nur für die Heizung (kurzfristig gemeldet, stehen so nicht im Belegungsplan)
const ZUSATZTERMINE = [
  { id: 'zusatz_glory_0301', title: 'Glory (Verlängerung)', room: 'Saal', date: '2027-01-03', start: '00:00', end: '08:00', exakt: true },   // Ivan, 2.1.2027
  { id: 'zusatz_hollaender_0301', title: 'Holländer > Gloryfescht (Verlängerung)', room: 'Gemeinschaftsraum', date: '2027-01-03', start: '00:00', end: '08:00', exakt: true },
];
const AUSFALL = [{ datum: '2026-12-30', id: 't3' }];   // Immanuel Gemeinde Mi 30.12., 19:30 (Ivan, 24.12.)

async function alarm(title, body) {
  console.log(`🚨 ${title} – ${body}`);
  const repo = process.env.GITHUB_REPOSITORY, token = process.env.GITHUB_TOKEN;
  if (!repo || !token) return;
  const gh = (path, opts = {}) => fetch('https://api.github.com/repos/' + repo + path, { ...opts, headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' } }).then(r => r.json());
  const open = await gh('/issues?state=open&labels=alarm&per_page=100');
  if (Array.isArray(open) && open.some(i => i.title === title)) return;
  await gh('/issues', { method: 'POST', body: JSON.stringify({ title, labels: ['alarm'], body: body + '\n\nDanach dieses Issue schliessen.' }) });
}
// Nur noch ins Protokoll, keine Mail (Ivan, 2.1.2027: keine Störungsmails). Die Wochenliste am Montag bleibt.
async function alarmMail(title, body) {
  console.log(`🚨 ${title} – ${body}`);
}

async function main() {
  const now = new Date();
  console.log(`Heizung Brunnmatt – Modus: ${MODE.toUpperCase()} – ${now.toLocaleString('de-CH')}`);

  // 1) Belegung
  const fbToken = await firebaseLogin();
  const events = await loadEvents(fbToken);

  // Wochenliste: montags ab 8:45 einmal per E-Mail (oder sofort mit MODE=liste)
  if (MODE === 'liste' || MODE === 'run') {
    const st0 = loadState();
    const wk = isoDate(mondayOf(now));
    const due = now.getDay() === 1 && (now.getHours() * 60 + now.getMinutes()) >= 8 * 60 + 45 && st0.lastListe !== wk;
    if (MODE === 'liste' || due) {
      try {
        const mail = buildWeekList(events, occursOn, now);
        await sendMail(mail);
        console.log(`📧 Wochenliste verschickt (${mail.count} Belegungen).`);
        if (MODE === 'run') { st0.lastListe = wk; writeFileSync(STATE_FILE, JSON.stringify(st0, null, 2) + '\n'); }
      } catch (e) { console.log('⚠️ Wochenliste: ' + e.message); }
    }
    if (MODE === 'liste') return;
  }
  console.log(`✅ Belegungsplan gelesen: ${events.length} Einträge`);
  if (MODE === 'run') { try { planAenderungen(events); } catch (e) { console.log('⚠️ Planvergleich: ' + e.message); } }
  if (MODE === 'test') for (const e of events.filter(e => /Saal/.test(e.room || '') && ((e.recurrence || 'none') !== 'none' || (e.endDate || e.date) >= isoDate(new Date(now - 2 * 864e5))))) {
    const { note, contact, email, phone, ...rest } = e;   // keine Kontaktdaten ins Protokoll
    console.log('  📄 ' + JSON.stringify(Object.fromEntries(Object.entries(rest).filter(([k]) => /^(id|title|room|date|endDate|start|end|recurrence|exceptions|updated.*|until|deleted|status|cancel.*|_geaendert)$/i.test(k)))) + ' Felder: ' + Object.keys(e).join(','));
  }
  if (MODE === 'test') console.log('  Räume im Plan: ' + [...new Set(events.flatMap(e => String(e.room || '').split(',').map(s => s.trim())).filter(Boolean))].join(' | '));

  // 2) Danfoss
  const dToken = await danfossToken();
  let { devices, thermos } = await findThermostats(dToken);
  for (let n = 0; !thermos.length && n < 3; n++) { console.log('↻ Danfoss liefert keine Thermostate, neuer Versuch'); await sleep(Number(process.env.LISTE_PAUSE_MS || 15000)); ({ devices, thermos } = await findThermostats(dToken)); }
  console.log(`✅ Danfoss verbunden: ${thermos.length} Thermostat(e)`);
  if (MODE === 'test') console.log('\n── Batterien ──');
  try { await batteryCheck(devices); } catch (e) { console.log('⚠️ Batterieprüfung: ' + e.message); }
  if (!thermos.length) throw new Error('Keine Thermostate gefunden.');
  await loadOutside();
  console.log(`  → Aussentemperatur Bern: ${AUSSEN ?? '?'} °C`);

  // 3) Räume einzeln steuern – ein Fehler in einem Raum hält den anderen nicht auf
  let fehler = 0;
  for (const raum of RAEUME) {
    CFG = { ...raum.cfg, absenkung: grundTemp(raum.cfg, now) };   // Tag-/Nacht-Grundtemperatur
    console.log(`\n════ ${raum.name} ════`);
    try { fehler += await steuereRaum(raum, { now, events, thermos: thermosFuer(raum, thermos), dToken }); }
    catch (e) { fehler++; console.log(`❌ ${raum.name}: ${e.message}`); }
  }
  if (fehler) process.exit(1);
}

async function steuereRaum(raum, { now, events, thermos, dToken }) {
  const slots = raumSlots(events, now);
  console.log(`${slots.length} Termine (gestern bis +8 Tage), ${thermos.length} Heizkörper`);
  if (!thermos.length) throw new Error('Keine Thermostate gefunden.');

  const sts = [];
  for (const d of thermos) {
    let st = statusMap(d.status);
    try { st = { ...st, ...statusMap((await ally(dToken, `/devices/${d.id}/status`)).result) }; } catch { /* Liste genügt */ }
    sts.push({ d, st });
  }
  // Massgebend ist das EG (dort sitzen die Leute); das 1.OG ist wegen aufsteigender Wärme immer wärmer.
  const istEG = n => /^\s*EG\b/i.test(String(n));
  const egWerte = sts.filter(x => istEG(x.d.name)).map(x => tenth(x.st.temp_current)).filter(v => v != null);
  const alleMedian = median(sts.map(x => tenth(x.st.temp_current)));
  const current = (CFG.massgebend ?? 'EG') === 'EG' && egWerte.length ? median(egWerte) : alleMedian;
  const root = loadState();
  const state = raum.key ? ((root.raeume ||= {})[raum.key] ||= {}) : root;
  let { target, reason, chosen } = decide(slots, now, state, current);
  // Zusatz von Hand (state.json → "zusatz"), gilt nur während Belegung/Vorheizen:
  //   { "grad": 1.5, "bis": "…" }  → Standardwert + 1,5 °C
  //   { "temp": 22, "von": "…", "bis": "…" } → fix 22 °C
  //   zusätzlich "max": 20 → Heizkörper ganz zu, sobald ein Stockwerk 20 °C erreicht
  // Auch als Liste möglich: [{ "temp": 18, "bis": "…" }, { "temp": 15, "von": "…", "bis": "…" }] – es gilt der erste aktive Eintrag.
  let zl = Array.isArray(state.zusatz) ? state.zusatz : (state.zusatz ? [state.zusatz] : []);
  const vorher = zl.length;
  zl = zl.filter(x => !(x && x.bis && now >= new Date(x.bis)));
  if (zl.length < vorher) console.log('ℹ️ Zusatz abgelaufen und entfernt.');
  if (zl.length) state.zusatz = Array.isArray(state.zusatz) ? zl : zl[0]; else delete state.zusatz;
  const z = zl.find(x => x && (!x.von || now >= new Date(x.von)));
  if (z && target > CFG.absenkung) {
    const f = { timeZone: 'Europe/Zurich', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' };
    if (z.temp != null) { target = Math.min(25, Number(z.temp)); reason += ` · von Hand ${z.temp} °C`; }
    else { target = Math.min(25, +(target + Number(z.grad || 0)).toFixed(1)); reason += ` · Zusatz ${z.grad > 0 ? '+' : ''}${z.grad} °C`; }
    if (z.bis) reason += ' bis ' + new Date(z.bis).toLocaleString('de-CH', f);
  }
  if (MODE === 'run') state.heizenFuer = chosen ? chosen.start.toISOString() : null;
  // Selbstkontrolle: War es zu Terminbeginn warm genug? Danach Puffer anpassen.
  if (MODE === 'run' && current != null && !z) {  // nicht bei Zusatz von Hand (Soll weicht vom Termin ab)
    const started = slots.find(x => !x.nacht && now >= x.start && now - x.start < 20 * 60000 && x.temp > CFG.absenkung);
    if (started && state.kontrolliert !== started.start.toISOString()) {
      state.kontrolliert = started.start.toISOString();
      const diff = +(current - started.temp).toFixed(1);
      const old = state.extraPuffer || 0;
      const vorgeheizt = state.phase && started.start.getTime() - state.phase.startTime >= 30 * 60000;
      if (!vorgeheizt) console.log('ℹ️ Kurzfristiger Termin ohne Vorheizen – Puffer bleibt unverändert.');
      else if (state.phase.done && state.phase.doneAt) {
        // (über 120 Min. = Raum war noch vom vorigen Anlass warm → nichts daraus lernen)
        // Ziel wurde vor Beginn schon erreicht → nie früher starten; war es deutlich zu früh warm, nächstes Mal später
        const frueh = (started.start.getTime() - state.phase.doneAt) / 60000;
        if (frueh > 25 && frueh <= 120 && diff >= -0.7) state.extraPuffer = Math.max(-40, old - (frueh > 45 ? 10 : 5));
        console.log(`ℹ️ Ziel war ${Math.round(frueh)} Min. vor Beginn erreicht.`);
      }
      else if (diff < -0.5) state.extraPuffer = Math.min(40, old + 10);       // zu kalt → nächstes Mal früher
      else if (diff > -0.2) state.extraPuffer = Math.max(-15, old - 5);  // warm genug → nächstes Mal etwas später
      state.kontrollen = [...(state.kontrollen || []), { termin: fmtT(started.start), datum: isoDate(started.start), soll: started.temp, ist: current }].slice(-20);
      console.log(`🎯 Kontrolle Terminbeginn ${fmtT(started.start)}: ${current} °C bei Soll ${started.temp} °C → Zusatzpuffer ${old} → ${state.extraPuffer ?? old} Min.`);
      // Einzelne Heizkörper, die zu Terminbeginn deutlich kälter sind als der Rest → beobachten
      const nz = state.nachzuegler || {};
      const zuKalt = [];
      // Vergleich nur innerhalb des gleichen Stockwerks (EG ist immer kühler als 1.OG – Wärme steigt nach oben)
      const stock = n => (String(n).match(/^\s*(EG|\d+\.?\s*OG|UG)/i)?.[1] || '').toUpperCase().replace(/\s/g, '');
      const gruppe = {};
      for (const { d, st } of sts) { const t = tenth(st.temp_current); if (t != null) (gruppe[stock(d.name)] ||= []).push(t); }
      for (const { d, st } of sts) {
        const t = tenth(st.temp_current); if (t == null) continue;
        const ref = median(gruppe[stock(d.name)]);
        const e = nz[d.name] || { mal: 0, werte: [] };
        if (gruppe[stock(d.name)].length >= 2 && t < Math.min(ref, started.temp) - 1.5) {
          e.mal++; e.werte = [...e.werte, `${isoDate(started.start)} ${fmtT(started.start)}: ${t} °C (gleiches Stockwerk ${ref} °C)`].slice(-5);
          zuKalt.push({ name: d.name, t, e });
        } else { e.mal = 0; e.werte = []; }
        nz[d.name] = e;
      }
      state.nachzuegler = nz;
      for (const { name, t, e } of zuKalt) console.log(`🥶 Nachzügler: ${name} ${t} °C (Raum-Median ${current} °C) (${e.mal}× in Folge)`);
      const melden = zuKalt.filter(x => x.e.mal >= (CFG.nachzueglerMeldenAb ?? 2));
      if (melden.length) { try { await meldeNachzuegler(melden); } catch (err) { console.log('⚠️ Nachzügler-Meldung: ' + err.message); } }
    }
  }
  const want = Math.round(target * 10);

  console.log('\n── Thermostate ──');
  for (const { d, st } of sts) console.log(`  ${d.name.padEnd(20)} Raum ${tenth(st.temp_current) ?? '?'} °C | Soll ${tenth(st.temp_set) ?? '?'} °C | Manuell-Soll ${tenth(st.manual_mode_fast) ?? '?'} °C | Wirklich ${typeof st.OccupiedSetpoint === 'number' ? st.OccupiedSetpoint / 100 : '?'} °C | Ventil ${st.pi_heating_demand ?? '?'}% ${st.work_state ?? ''} | Modus ${st.mode} (${st.SetpointChangeSource ?? '?'}) | Batterie ${st.battery_percentage ?? '?'}% | ${d.online ? 'online' : 'OFFLINE'}`);
  console.log(`  → Raumtemperatur massgebend${egWerte.length ? ' (EG)' : ''}: ${current ?? '?'} °C | alle ${sts.length}: ${alleMedian ?? '?'} °C`);

  if (MODE === 'test') {
    console.log('\n── Termine ab heute ──');
    const today = new Date(now); today.setHours(0, 0, 0, 0);
    for (const s of slots.filter(s => s.end >= today)) console.log(`  ${fmtD(s.start)} ${fmtT(s.start)}–${fmtT(s.end)} → ${s.temp} °C [${s.label}] «${s.titel}» (${s.id})${s.frueher ? ` · Absenkung ${s.frueher} Min. vor Ende` : ''}`);
    console.log(`\n── Entscheidung jetzt ──\n  Würde setzen: ${target} °C (${reason})`);
    console.log('\nTESTMODUS: Es wurde nichts verändert.');
    return 0;
  }

  // Alarm (GitHub-Issue → E-Mail), wenn trotz Heizen nichts passiert oder Thermostate länger offline sind
  try {
    const off = sts.filter(x => !x.d.online).length;
    state.offlineLaeufe = off ? (state.offlineLaeufe || 0) + 1 : 0;
    if (state.offlineLaeufe === 4) await alarm(`📡 Thermostate offline: ${raum.name}`, `${off} von ${sts.length} Thermostaten sind seit rund 1 Stunde offline. Bitte Danfoss-Gateway und Internet prüfen.`);
    const ph = state.phase;
    if (ph && !ph.done && !ph.alarm && ph.target - ph.startTemp >= 3 && target > CFG.absenkung && now - ph.startTime >= 60 * 60000 && current != null && current - ph.startTemp < 1.5) {
      ph.alarm = true;
      await alarm(`🥶 ${raum.name} wird nicht warm`, `Seit ${Math.round((now - ph.startTime) / 60000)} Minuten wird geheizt, aber es wurde nur ${(current - ph.startTemp).toFixed(1)} °C wärmer (jetzt ${current} °C, Ziel ${target} °C). Bitte Heizkessel, Pumpe und Fenster prüfen.`);
    }
  } catch (e) { console.log('⚠️ Alarm: ' + e.message); }
  // Alle offline: gemeldete Werte sind veraltet und Befehle kommen nicht an → nichts senden, nichts lernen.
  // (1.1.2027: 13 Std. offline; vorher galt jeder dieser Läufe als Fehler und löste eine GitHub-Mail aus.)
  if (sts.every(x => !x.d.online)) {
    console.log(`📡 ${raum.name}: alle ${sts.length} Thermostate offline, angezeigte Temperaturen sind veraltet. Es wird nichts gesendet; sobald sie online sind, geht es automatisch weiter.`);
    delete state.kaltSeit; delete state.phase;
    writeFileSync(STATE_FILE, JSON.stringify(root, null, 2) + '\n');
    return 0;
  }
  // Zu kalt während eines Termins: seit 60 Min. mehr als 2 °C unter dem Ziel → eine Mail pro Termin und Tag
  try {
    const jetztTermin = slots.find(x => !x.nacht && now >= x.start && now < x.end);
    if (jetztTermin && target > CFG.absenkung && current != null && current < target - 2) {
      state.kaltSeit ||= now.getTime();
      const key = `${jetztTermin.id}|${isoDate(now)}`;
      if (now - state.kaltSeit >= 60 * 60000 && state.kaltGemeldet !== key) {
        await alarmMail(`🥶 ${raum.name} zu kalt: ${current} °C statt ${target} °C`, `«${jetztTermin.titel}» läuft, aber seit ${Math.round((now - state.kaltSeit) / 60000)} Minuten ist es mehr als 2 °C zu kalt (jetzt ${current} °C, Ziel ${target} °C). Bitte Heizkessel (Nachtabsenkung?), Pumpe und Fenster prüfen.`);
        state.kaltGemeldet = key;
      }
    } else delete state.kaltSeit;
  } catch (e) { console.log('⚠️ Alarm-Mail: ' + e.message); }

  // ── RUN: lernen ──
  if (current != null) {
    if (target > CFG.absenkung && (!state.phase || state.phase.target !== target)) {
      state.phase = { target, startTemp: current, startTime: now.getTime(), done: false, aussen: AUSSEN };
    } else if (state.phase && !state.phase.done && current >= state.phase.target - 0.3) {
      const hours = (now.getTime() - state.phase.startTime) / 3600000;
      const delta = current - state.phase.startTemp;
      // Nur lernen, wenn der vorige Lauf kurz zuvor war – sonst wissen wir nicht, WANN das Ziel erreicht wurde
      const gapMin = state.lastRunAt ? (now.getTime() - state.lastRunAt) / 60000 : 999;
      if (gapMin > 25) console.log(`ℹ️ Ziel erreicht, aber letzter Lauf vor ${Math.round(gapMin)} Min. – keine Messung.`);
      else if (hours > 0.25 && delta >= 2) {   // kleine Anstiege nahe am Ziel sind viel langsamer und verfälschen das Lernen
        const r = delta / hours;
        state.rate = state.rate ? +(0.7 * state.rate + 0.3 * r).toFixed(2) : +r.toFixed(2);
        state.samples = (state.samples || 0) + 1;
        const aussen = state.phase.aussen ?? AUSSEN;
        state.messungen = [...(state.messungen || []), { datum: isoDate(now), rate: +r.toFixed(2), aussen, von: state.phase.startTemp, bis: current }].slice(-30);
        console.log(`📈 Gelernt: ${r.toFixed(2)} °C/h bei ${aussen ?? '?'} °C aussen (${state.samples} Messungen)`);
      }
      state.phase.done = true; state.phase.doneAt = now.getTime();
    }
    if (target <= CFG.absenkung) state.phase = null;
  }

  // ── RUN: setzen (nur wo nötig, schont die Batterien) ──
  let changed = 0, errors = 0;
  const egZuschlag = Number(CFG.egZuschlag ?? 0.5);   // EG während Belegung etwas wärmer stellen
  // Obergrenze: Wird es zu warm (viele Leute, Restwärme), Heizkörper ganz zudrehen, bis es wieder abkühlt.
  const zMax = z?.max != null && target > CFG.absenkung ? Number(z.max) : null;   // Obergrenze von Hand (state.json → zusatz.max)
  const maxTemp = zMax ?? Number(CFG.maxTemp ?? 21.5), deckelAus = zMax != null ? zMax - 0.3 : Number(CFG.deckelAus ?? 21.2), deckelSoll = Number(CFG.deckelSoll ?? 17);
  // Pro Stockwerk einzeln: Das 1.OG ist viel schneller warm und darf das kühlere EG nicht mit abschalten (Mi 23.12.2026: EG nur 19,9 °C).
  const stockVon = n => (String(n).match(/^\s*(EG|\d+\.?\s*OG|UG)/i)?.[1] || 'Raum').toUpperCase().replace(/\s/g, '');
  const alt = state.deckel && typeof state.deckel === 'object' ? state.deckel : {};
  const deckel = {};
  for (const stock of new Set(sts.map(x => stockVon(x.d.name)))) {
    const heiss = median(sts.filter(x => stockVon(x.d.name) === stock).map(x => tenth(x.st.temp_current)));
    deckel[stock] = target > CFG.absenkung && heiss != null && (alt[stock] ? heiss > deckelAus : heiss >= maxTemp);
    if (deckel[stock]) console.log(`🧊 Obergrenze ${stock}: ${heiss} °C → Heizkörper auf ${deckelSoll} °C, bis wieder ${deckelAus} °C`);
  }
  state.deckel = deckel;
  // Energie sparen: Beim Vorheizen startet zuerst nur das EG (braucht ca. 2 Std.), das 1.OG erst 60 Min. vor dem Termin.
  const ogVorlaufMin = Number(CFG.ogVorlaufMin ?? 60);
  // Thermostate drosseln schon ab ca. 2 °C unter dem Sollwert → die letzten Grade dauern sehr lange.
  // Darum beim Aufheizen Ventile mit höherem Sollwert (Schub) offen halten, bis das Ziel fast erreicht ist.
  const schubSoll = Number(CFG.schubSoll ?? 24);
  // Ein: mehr als 1,2 °C unter Ziel. Aus: 0,6 °C unter Ziel (ab Terminbeginn schon 1 °C darunter – Personen heizen mit; So 27.12.2026: sonst 22,2 °C). Dazwischen bleibt es, wie es ist (schont Batterien).
  const laeuft = slots.some(x => now >= x.start && now < x.end);
  const schubAlt = state.schub || {}, schub = {};
  for (const stock of Object.keys(deckel)) {
    const t = median(sts.filter(x => stockVon(x.d.name) === stock).map(x => tenth(x.st.temp_current)));
    schub[stock] = target > CFG.absenkung && t != null && (schubAlt[stock] ? t < target - (laeuft ? 1.0 : 0.6) : t < target - 1.2);
  }
  state.schub = schub;
  const ogAbschlag = Number(CFG.ogAbschlag ?? 1.5);   // 1.OG der Kapelle wird immer 1,5–3 °C wärmer als eingestellt
  const ogWartet = egWerte.length > 0 && target > CFG.absenkung && !!chosen && !laeuft && chosen.start - now > ogVorlaufMin * 60000;
  if (ogWartet) console.log(`⏳ Obergeschoss wartet noch (startet ${ogVorlaufMin} Min. vor ${fmtT(chosen.start)}), nur das EG heizt vor`);
  const plan = sts.map(({ d, st }) => {
    const want = ogWartet && !istEG(d.name) ? Math.round(CFG.absenkung * 10)
      : deckel[stockVon(d.name)] ? Math.round(deckelSoll * 10)
      : target <= CFG.absenkung ? Math.round(target * 10)
      : egWerte.length && !istEG(d.name) ? Math.round((target - ogAbschlag) * 10)
      : schub[stockVon(d.name)] && tenth(st.temp_current) < maxTemp ? Math.round(Math.max(schubSoll, Math.min(maxTemp, target)) * 10)
      : Math.round(Math.min(maxTemp, target + (istEG(d.name) ? egZuschlag : 0)) * 10);
    const isManual = st.mode === 'manual';
    // OccupiedSetpoint = was das Thermostat WIRKLICH einhält (1/100 °C). Das eigene Ally-Zeitprogramm kann ihn verstellen,
    // ohne dass manual_mode_fast sich ändert (30.12.2026: gemeldet 24 °C, in Wirklichkeit 15 °C → Kapelle kalt).
    const echt = typeof st.OccupiedSetpoint === 'number' ? Math.round(st.OccupiedSetpoint / 10) : null;
    const verstellt = isManual && st.manual_mode_fast === want && echt != null && echt !== want;
    return { d, want, isManual, verstellt: verstellt && d.online, echt, ok: !d.online || (isManual && st.manual_mode_fast === want && !verstellt) };
  });
  // Verstellte Thermostate: zuerst kurz einen anderen Wert senden, damit sie den richtigen danach sicher übernehmen
  const verstellte = plan.filter(x => x.verstellt);
  for (const { d, want, echt } of verstellte) {
    console.log(`  🔧 ${d.name}: hält in Wirklichkeit ${echt / 10} °C statt ${want / 10} °C → Befehl wird neu gesendet`);
    try { await ally(dToken, `/devices/${d.id}/commands`, { method: 'POST', body: JSON.stringify({ commands: [{ code: 'manual_mode_fast', value: want - 10 }] }) }); }
    catch (e) { console.log(`  ⚠️ ${d.name}: ${e.message}`); }
  }
  if (verstellte.length) await sleep(Number(process.env.KORREKTUR_PAUSE_MS || 30000));
  for (const { d, want, isManual, verstellt, ok } of plan) {
    if (ok) continue;
    const commands = isManual && !verstellt
      ? [{ code: 'manual_mode_fast', value: want }]
      : [{ code: 'mode', value: 'manual' }, { code: 'manual_mode_fast', value: want }];
    try {
      const res = await ally(dToken, `/devices/${d.id}/commands`, { method: 'POST', body: JSON.stringify({ commands }) });
      console.log(`  → ${d.name}: ${JSON.stringify(commands.map(c => c.code + '=' + c.value))} Antwort ${JSON.stringify(res).slice(0, 120)}`);
      changed++;
    } catch (e) { errors++; console.log(`  ⚠️ ${d.name}: ${e.message}`); }
  }
  console.log(changed ? `\n🔥 ${changed} Thermostat(e) auf ${Object.values(deckel).some(Boolean) ? target + ' °C, zu warmes Stockwerk ' + deckelSoll + ' °C' : target + ' °C' + (egWerte.length ? ' (EG +' + egZuschlag + ')' : '')} gesetzt – ${reason}` : `\n= Alle bereits auf ${target} °C – ${reason}`);
  if (changed) state.lastSet = { target, reason, at: now.toISOString(), raum: current };
  state.lastRunAt = now.getTime();
  writeFileSync(STATE_FILE, JSON.stringify(root, null, 2) + '\n');
  return errors;
}

main().catch(e => { console.error('❌ ' + e.message); process.exit(1); });
