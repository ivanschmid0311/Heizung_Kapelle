// Wochenliste Belegung Brunnmattstrasse 50 – wird montags einmal per E-Mail verschickt.
// Wird von heizung.mjs aufgerufen (nutzt dieselben Termine und denselben 15-Minuten-Takt).

const DAYS = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
const MONTHS = ['Jan.', 'Feb.', 'März', 'Apr.', 'Mai', 'Juni', 'Juli', 'Aug.', 'Sept.', 'Okt.', 'Nov.', 'Dez.'];
const p2 = n => String(n).padStart(2, '0');
const isoDate = d => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const fmtDay = d => `${DAYS[d.getDay()]}, ${d.getDate()}. ${MONTHS[d.getMonth()]}`;
const fmtShort = d => `${d.getDate()}. ${MONTHS[d.getMonth()]}`;
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// Zeiten an einem Tag (mehrtägig «durchgehend»: erster Tag ab Start, letzter Tag bis Ende, dazwischen ganztägig)
export function dayTimes(ev, ds) {
  if (!(ev.continuous && (ev.recurrence || 'none') === 'none' && ev.endDate && ev.endDate > ev.date)) return { start: ev.start, end: ev.end };
  if (ds === ev.date) return { start: ev.start, end: '24:00' };
  if (ds === ev.endDate) return { start: '00:00', end: ev.end };
  return { start: '00:00', end: '24:00' };
}

export function mondayOf(now) {
  const d = new Date(now); d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

// Alle Belegungen (alle Räume) zwischen from (inkl.) und to (exkl.)
function allSlots(events, occursOn, from, to) {
  const out = [];
  for (let day = new Date(from); day < to; day.setDate(day.getDate() + 1)) {
    for (const ev of events) {
      if (!ev.date || !ev.start || !ev.end || !occursOn(ev, day)) continue;
      out.push({
        day: new Date(day), ...dayTimes(ev, isoDate(day)),
        rooms: String(ev.room || '').split(',').map(s => s.trim()).filter(Boolean),
        title: ev.title || '(ohne Titel)', note: ev.note || '',
      });
    }
  }
  return out.sort((a, b) => a.day - b.day || a.start.localeCompare(b.start));
}

function overlaps(slots) {
  const warn = [];
  for (let i = 0; i < slots.length; i++) for (let j = i + 1; j < slots.length; j++) {
    const a = slots[i], b = slots[j];
    if (isoDate(a.day) !== isoDate(b.day)) continue;
    if (a.title === b.title) continue;
    const shared = a.rooms.filter(r => b.rooms.includes(r));
    if (shared.length && a.start < b.end && b.start < a.end)
      warn.push(`${fmtDay(a.day)}: ${a.title} (${a.start}–${a.end}) und ${b.title} (${b.start}–${b.end}) im ${shared.join(', ')}`);
  }
  return warn;
}

export function buildWeekList(events, occursOn, now) {
  const mon = mondayOf(now);
  const nextMon = new Date(mon); nextMon.setDate(mon.getDate() + 7);
  const after = new Date(mon); after.setDate(mon.getDate() + 14);
  const sun = new Date(mon); sun.setDate(mon.getDate() + 6);
  const week = allSlots(events, occursOn, mon, nextMon);
  const next = allSlots(events, occursOn, nextMon, after);
  const subject = `🏠 Belegung Brunnmatt 50 – ${fmtShort(mon)} bis ${fmtShort(sun)}`;

  let html = `<div style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;color:#222;max-width:640px">`;
  html += `<h2 style="margin:0 0 12px">${esc(subject)}</h2>`;
  let text = subject + '\n\n';
  const busy = {};
  for (let i = 0; i < 7; i++) {
    const d = new Date(mon); d.setDate(mon.getDate() + i);
    const items = week.filter(s => isoDate(s.day) === isoDate(d));
    busy[fmtDay(d)] = items.length;
    html += `<h3 style="margin:16px 0 4px;font-size:15px">${esc(fmtDay(d))}</h3>`;
    text += fmtDay(d) + '\n';
    if (!items.length) { html += `<div style="color:#888">– frei –</div>`; text += '  – frei –\n'; continue; }
    html += '<ul style="margin:0;padding-left:18px">';
    for (const s of items) {
      const note = s.note ? ` <span style="color:#777">(${esc(s.note)})</span>` : '';
      html += `<li><b>${esc(s.start)}–${esc(s.end)}</b> · ${esc(s.rooms.join(', '))} · ${esc(s.title)}${note}</li>`;
      text += `  ${s.start}–${s.end} · ${s.rooms.join(', ')} · ${s.title}${s.note ? ' (' + s.note + ')' : ''}\n`;
    }
    html += '</ul>';
  }
  if (!week.length) { html += '<p>Diese Woche sind keine Belegungen eingetragen.</p>'; text += '\nDiese Woche sind keine Belegungen eingetragen.\n'; }

  const prev = next.slice(0, 5);
  if (prev.length) {
    html += `<h3 style="margin:20px 0 4px;font-size:15px">Vorschau nächste Woche</h3><ul style="margin:0;padding-left:18px">`;
    text += '\nVorschau nächste Woche:\n';
    for (const s of prev) {
      html += `<li>${esc(fmtDay(s.day))} · ${esc(s.start)} · ${esc(s.rooms.join(', '))} · ${esc(s.title)}</li>`;
      text += `  ${fmtDay(s.day)} · ${s.start} · ${s.rooms.join(', ')} · ${s.title}\n`;
    }
    if (next.length > 5) { html += `<li style="color:#777">… und ${next.length - 5} weitere</li>`; text += `  … und ${next.length - 5} weitere\n`; }
    html += '</ul>';
  }

  const hints = [];
  const ov = overlaps(week);
  if (ov.length) hints.push('⚠️ Überschneidungen: ' + ov.join('; '));
  const full = Object.entries(busy).filter(([, n]) => n >= 4).map(([d]) => d);
  if (full.length) hints.push('Volle Tage: ' + full.join(', '));
  if (!ov.length) hints.push('Keine Doppelbelegungen.');
  html += `<p style="margin-top:20px;color:#444">${esc(hints.join(' · '))}</p>`;
  html += `<p style="color:#999;font-size:12px">Automatisch erstellt aus dem Belegungsplan (brunnmattstr-50.github.io/Belegung).</p></div>`;
  text += '\n' + hints.join('\n') + '\n';
  return { subject, html, text, count: week.length };
}

export async function sendMail({ subject, html, text }) {
  const user = (process.env.GMAIL_USER || '').trim();
  const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '');
  const to = (process.env.LISTE_EMPFAENGER || user).trim();
  if (!user || !pass) throw new Error('Secrets GMAIL_USER / GMAIL_APP_PASSWORD fehlen.');
  const nodemailer = (await import('nodemailer')).default;
  const t = nodemailer.createTransport({ service: 'gmail', auth: { user, pass } });
  await t.sendMail({ from: user, to, subject, html, text });
}
