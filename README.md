# Heizung Kapelle

Steuert das Danfoss-Ally-Thermostat **«Kapelle»** (Saal, Brunnmattstrasse 50) automatisch nach dem Belegungsplan.

- **Belegung:** Temperatur je nach Termin (Stichwort im Titel oder in der Notiz)
- **Keine Belegung:** Absenkung auf 15 °C; bei Terminen über 1 Std. schon 15 Min. vor Ende (ausser Geigenunterricht)
- **Vorheizen:** am Anfang ca. 110 Minuten für 6 °C Unterschied (weniger Unterschied → kürzer); danach lernt das Skript, wie schnell der Saal aufheizt (`state.json`), und passt den Vorlauf an (mind. 45 Min., max. 4 Std., plus 20 Min. Puffer).

| Termin (Stichwort) | Temperatur |
|---|---|
| Geigenunterricht | 21,5 °C, warm bis Terminende |
| Ballett | 18 °C |
| Temperatur im Termin, z.B. «18 Grad» | dieser Wert |
| alle anderen Saal-Termine | 21 °C |
| ohne Termin | 15 °C |

## Räume

| Raum im Belegungsplan | Heizkörper in der Ally-App |
|---|---|
| Saal («Kapelle») | alle ausser «Gemeinschaft …» |
| Gemeinschaftsraum | alle mit «Gemeinschaft» im Namen |

Jeder Raum hat eigene Termine und einen eigenen Lernstand. Der Gemeinschaftsraum heizt bei Belegung auf 21 °C, ohne Belegung täglich 7–19 Uhr auf 19 °C und nachts auf 15 °C (`tagTemp`/`absenkung`); sonntags durchgehend 10:30–17:00 (Immanuel Gemeinde und Koreaner); eine Temperatur im Termin («18 Grad») geht auch dort. Die Stichwort- und Wochentagsregeln und `HEIZUNG_REGELN` gelten nur für die Kapelle.

## Lernen

- **Aufheizgeschwindigkeit:** Jede Aufheizphase wird gemessen (°C pro Stunde) und zusammen mit der **Aussentemperatur Bern** (Open-Meteo) gespeichert (`state.json` → `messungen`). Ab 3 Messungen rechnet das Skript damit; ab 4 Messungen mit genug Unterschied draussen ermittelt es, wie stark Kälte das Aufheizen bremst.
- **Selbstkontrolle:** Kurz nach Terminbeginn prüft es, ob die Zieltemperatur erreicht ist. Zu kalt → nächstes Mal 10 Min. früher; warm genug → 5 Min. später.

## Einrichtung

**Settings → Secrets and variables → Actions → Secrets** (geschützt, für niemanden sichtbar):

| Name | Inhalt |
|---|---|
| `DANFOSS_KEY` | Consumer Key der App «Heizung Kapelle» auf developer.danfoss.com |
| `DANFOSS_SECRET` | Consumer Secret derselben App |
| `FIREBASE_EMAIL` | Login des Heizungs-Benutzers im Belegungsplan |
| `FIREBASE_PASSWORD` | Passwort dieses Benutzers |

**Optional – Variables** → `HEIZUNG_REGELN` (JSON), überschreibt die Standardwerte, z.B.:

```json
{
  "standard": 21,
  "absenkung": 15,
  "vorheizenStartMin": 90,
  "regeln": [
    { "stichwort": "Geigenunterricht", "temp": 21.5 },
    { "stichwort": "Ballett", "temp": 18 }
  ]
}
```

## Betrieb

- **Test:** Actions → «Heizung Kapelle» → *Run workflow* → Modus `test`. Liest nur, ändert nichts.
- **Automatisch:** läuft alle 15 Minuten (Zeitplan in `.github/workflows/heizung.yml`). Stoppen: Actions → «Heizung Kapelle» → «…» → *Disable workflow*.

In der Ally-App darf für die Kapelle kein eigener Zeitplan aktiv sein, sonst überschreiben sich App und Skript gegenseitig.

## Regelung seit 24.12.2026

- **Kapelle:** Das EG heizt zuerst (ca. 2 Std. vorher), das 1.OG erst 60 Min. vor dem Termin und 1,5 °C tiefer eingestellt (es wird immer wärmer als eingestellt).
- **Schub:** Liegt ein Stockwerk mehr als 1,2 °C unter dem Ziel, stehen die Thermostate auf 24 °C, damit die Ventile ganz offen bleiben. Kurz vor dem Ziel geht es auf den normalen Wert zurück.
- **Obergrenze 21,5 °C** gilt pro Stockwerk. Termine mit 22 °C werden auf 21,5 °C begrenzt.
- **Lernen:** Wurde das Ziel vor Beginn erreicht, startet es nächstes Mal nie früher. Kurzfristige Termine ohne Vorheizen zählen nicht.
- **Alarm per GitHub-Issue (E-Mail):** Raum wird trotz 1 Std. Heizen nicht warm, oder Thermostate sind rund 1 Std. offline.
