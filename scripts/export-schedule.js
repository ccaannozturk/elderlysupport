#!/usr/bin/env node
/**
 * Public schedule export — Elderly Support League
 *
 * Fetches the league's public Google Calendar iCal feed and produces
 * `public-data/schedule.json`, served by GitHub Pages with CORS so
 * elderlysupportfc.nl (and external consumers) can display upcoming games
 * with zero API keys or runtime secrets.
 *
 * Requires Node 18+ (for global fetch).
 *
 * Usage:
 *   node scripts/export-schedule.js
 *   node scripts/export-schedule.js --out public-data/schedule.json
 *   node scripts/export-schedule.js --in path/to/calendar.ics
 */

const fs = require('fs');
const path = require('path');

const CALENDAR_ID = '21quqd8ptmkdf23ok667emkb5o@group.calendar.google.com';
const ICS_URL = `https://calendar.google.com/calendar/ical/${encodeURIComponent(CALENDAR_ID)}/public/basic.ics`;
const SUBSCRIBE_URL = `https://calendar.google.com/calendar/render?cid=${encodeURIComponent(CALENDAR_ID)}`;
const TIMEZONE = 'Europe/Amsterdam';
const SCHEMA_VERSION = 1;

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
};

/* ---------- Timezone & Date Helpers ---------- */

const dtfCache = new Map();
function getDtf(timeZone) {
  if (!dtfCache.has(timeZone)) {
    dtfCache.set(timeZone, new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false
    }));
  }
  return dtfCache.get(timeZone);
}

/**
 * Formats a UTC Date in the target IANA timezone.
 */
function formatInZone(date, timeZone = TIMEZONE) {
  const parts = {};
  for (const p of getDtf(timeZone).formatToParts(date)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    time: `${hour}:${parts.minute}`,
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(hour),
    minute: Number(parts.minute),
    second: Number(parts.second)
  };
}

/**
 * Converts wall-clock components in an IANA timezone to a UTC Date.
 * Uses iterative offset refinement so CET/CEST DST transitions stay exact.
 */
function zonedToUtc(timeZone, year, month, day, hour = 0, minute = 0, second = 0) {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  let guess = targetAsUtc;
  for (let i = 0; i < 3; i++) {
    const f = formatInZone(new Date(guess), timeZone);
    const actualAsUtc = Date.UTC(f.year, f.month - 1, f.day, f.hour, f.minute, f.second);
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) break;
    guess += diff;
  }
  return new Date(guess);
}

function addDaysYmd(ymd, days) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function mondayOfIsoWeek(ymd) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay(); // 0=Sun..6=Sat
  const offset = dow === 0 ? -6 : 1 - dow;
  return addDaysYmd(ymd, offset);
}

/* ---------- ICS Parsing ---------- */

function unescapeIcsText(str) {
  if (!str) return '';
  return String(str)
    .replace(/\\n|\\N/g, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function parseIcsParams(rawKey) {
  const parts = rawKey.split(';');
  const name = parts[0].toUpperCase();
  const params = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq > 0) {
      params[parts[i].slice(0, eq).toUpperCase()] = parts[i].slice(eq + 1).replace(/^"|"$/g, '');
    }
  }
  return { name, params };
}

function parseIcsDateTime(val, params = {}, defaultTz = TIMEZONE) {
  if (!val) return null;
  const clean = val.trim();
  const isDateOnly = params.VALUE === 'DATE' || /^\d{8}$/.test(clean);
  if (isDateOnly) {
    const m = clean.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    return {
      allDay: true,
      tzid: params.TZID || defaultTz,
      ymd: `${m[1]}-${m[2]}-${m[3]}`,
      date: zonedToUtc(params.TZID || defaultTz, y, mo, d, 0, 0, 0),
      wall: { year: y, month: mo, day: d, hour: 0, minute: 0, second: 0 }
    };
  }

  const m = clean.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const h = Number(m[4]);
  const mi = Number(m[5]);
  const s = Number(m[6]);
  const isUtc = m[7] === 'Z';

  if (isUtc) {
    const dt = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
    const inDefault = formatInZone(dt, defaultTz);
    return {
      allDay: false,
      isUtc: true,
      tzid: defaultTz,
      date: dt,
      wall: {
        year: inDefault.year,
        month: inDefault.month,
        day: inDefault.day,
        hour: inDefault.hour,
        minute: inDefault.minute,
        second: inDefault.second
      }
    };
  }

  const tzid = params.TZID || defaultTz;
  return {
    allDay: false,
    isUtc: false,
    tzid,
    date: zonedToUtc(tzid, y, mo, d, h, mi, s),
    wall: { year: y, month: mo, day: d, hour: h, minute: mi, second: s }
  };
}

function parseRrule(str) {
  if (!str) return null;
  const out = {};
  for (const part of str.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      out[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).toUpperCase();
    }
  }
  return out;
}

const BYDAY_MAP = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

function expandWeeklyRrule(ev, overrideTimestamps, horizonDate) {
  const rule = parseRrule(ev.rrule);
  if (!rule || rule.FREQ !== 'WEEKLY' || ev.allDay) return [ev];

  const interval = Math.max(1, parseInt(rule.INTERVAL || '1', 10) || 1);
  const countLimit = rule.COUNT ? Math.max(1, parseInt(rule.COUNT, 10) || 1) : Infinity;
  let untilMs = horizonDate.getTime();
  if (rule.UNTIL) {
    const untilParsed = parseIcsDateTime(rule.UNTIL, {}, ev.dtstartInfo.tzid);
    if (untilParsed) untilMs = Math.min(untilMs, untilParsed.date.getTime());
  }

  const durationMs = Math.max(0, ev.dtend.getTime() - ev.dtstart.getTime());
  const startWall = ev.dtstartInfo.wall;
  const startYmd = `${String(startWall.year).padStart(4, '0')}-${String(startWall.month).padStart(2, '0')}-${String(startWall.day).padStart(2, '0')}`;
  const tzid = ev.dtstartInfo.tzid || TIMEZONE;

  const startDow = new Date(Date.UTC(startWall.year, startWall.month - 1, startWall.day)).getUTCDay();
  const byDays = rule.BYDAY
    ? rule.BYDAY.split(',').map(code => BYDAY_MAP[code.replace(/^[+-]?\d+/, '')]).filter(n => n !== undefined)
    : [startDow];
  const daySet = new Set(byDays);

  const exSet = new Set((ev.exdates || []).map(d => d.getTime()));
  const out = [];
  let emitted = 0;

  // Iterate week-by-week in wall-clock calendar days
  for (let weekIdx = 0; weekIdx < 500 && emitted < countLimit; weekIdx++) {
    const weekBaseYmd = addDaysYmd(startYmd, weekIdx * interval * 7);
    const baseDt = new Date(`${weekBaseYmd}T00:00:00Z`);
    const baseDow = baseDt.getUTCDay();

    // Check days within this week starting from Monday/Sunday relative to startYmd
    const candidates = [];
    for (let offset = 0; offset < 7; offset++) {
      const ymd = addDaysYmd(weekBaseYmd, offset);
      const dow = (baseDow + offset) % 7;
      if (!daySet.has(dow)) continue;
      if (ymd < startYmd) continue;
      candidates.push(ymd);
    }

    for (const ymd of candidates) {
      if (emitted >= countLimit) break;
      const [y, m, d] = ymd.split('-').map(Number);
      const occStart = zonedToUtc(tzid, y, m, d, startWall.hour, startWall.minute, startWall.second);
      const occMs = occStart.getTime();
      if (occMs > untilMs) return out;

      emitted++;
      if (exSet.has(occMs)) continue;
      if (overrideTimestamps && overrideTimestamps.has(occMs)) continue;

      out.push({
        ...ev,
        dtstart: occStart,
        dtend: new Date(occMs + durationMs)
      });
    }
  }
  return out;
}

/**
 * Parses raw RFC 5545 iCal text into normalized event instances.
 */
function parseIcs(raw, now = new Date()) {
  if (!raw || typeof raw !== 'string') return { calendarName: '', timezone: TIMEZONE, events: [] };

  const unfolded = raw.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);

  let calendarName = '';
  let calendarTimezone = TIMEZONE;
  let inEvent = false;
  let inAlarm = false;
  let cur = null;
  const rawEvents = [];

  for (const line of lines) {
    if (!line) continue;
    if (line === 'BEGIN:VEVENT') {
      inEvent = true;
      inAlarm = false;
      cur = { exdates: [] };
      continue;
    }
    if (line === 'END:VEVENT') {
      if (cur) rawEvents.push(cur);
      inEvent = false;
      inAlarm = false;
      cur = null;
      continue;
    }
    if (inEvent) {
      if (line === 'BEGIN:VALARM') {
        inAlarm = true;
        continue;
      }
      if (line === 'END:VALARM') {
        inAlarm = false;
        continue;
      }
      if (inAlarm) continue;
    }

    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const rawKey = line.slice(0, colon);
    const val = line.slice(colon + 1);
    const { name, params } = parseIcsParams(rawKey);

    if (!inEvent) {
      if (name === 'X-WR-CALNAME') calendarName = unescapeIcsText(val).trim();
      else if (name === 'X-WR-TIMEZONE' && val.trim()) calendarTimezone = val.trim();
      continue;
    }

    if (name === 'UID') cur.uid = val.trim();
    else if (name === 'SUMMARY') cur.summary = unescapeIcsText(val);
    else if (name === 'DESCRIPTION') cur.description = unescapeIcsText(val);
    else if (name === 'LOCATION') cur.location = unescapeIcsText(val);
    else if (name === 'STATUS') cur.status = val.trim().toUpperCase();
    else if (name === 'RRULE') cur.rrule = val.trim();
    else if (name === 'DTSTART') cur.dtstartRaw = { val, params };
    else if (name === 'DTEND') cur.dtendRaw = { val, params };
    else if (name === 'RECURRENCE-ID') cur.recurrenceIdRaw = { val, params };
    else if (name === 'EXDATE') {
      for (const item of val.split(',')) {
        const parsed = parseIcsDateTime(item, params, calendarTimezone);
        if (parsed) cur.exdates.push(parsed.date);
      }
    }
  }

  const parsedEvents = [];
  const overridesByUid = new Map();

  for (const rawEv of rawEvents) {
    if (!rawEv.dtstartRaw) continue;
    const startInfo = parseIcsDateTime(rawEv.dtstartRaw.val, rawEv.dtstartRaw.params, calendarTimezone);
    if (!startInfo) continue;

    let endDate;
    if (rawEv.dtendRaw) {
      const endInfo = parseIcsDateTime(rawEv.dtendRaw.val, rawEv.dtendRaw.params, calendarTimezone);
      endDate = endInfo ? endInfo.date : new Date(startInfo.date.getTime() + 60 * 60 * 1000);
    } else {
      endDate = new Date(startInfo.date.getTime() + (startInfo.allDay ? 24 : 1) * 60 * 60 * 1000);
    }

    let recurrenceId = null;
    if (rawEv.recurrenceIdRaw) {
      const recInfo = parseIcsDateTime(rawEv.recurrenceIdRaw.val, rawEv.recurrenceIdRaw.params, calendarTimezone);
      if (recInfo) {
        recurrenceId = recInfo.date;
        if (rawEv.uid) {
          if (!overridesByUid.has(rawEv.uid)) overridesByUid.set(rawEv.uid, new Set());
          overridesByUid.get(rawEv.uid).add(recInfo.date.getTime());
        }
      }
    }

    parsedEvents.push({
      uid: rawEv.uid || '',
      summary: (rawEv.summary || '').trim(),
      description: (rawEv.description || '').trim(),
      location: (rawEv.location || '').trim(),
      status: rawEv.status || 'CONFIRMED',
      allDay: startInfo.allDay,
      dtstart: startInfo.date,
      dtend: endDate,
      dtstartInfo: startInfo,
      rrule: rawEv.rrule || null,
      exdates: rawEv.exdates || [],
      recurrenceId
    });
  }

  const horizon = new Date(now.getTime() + 550 * 24 * 60 * 60 * 1000); // ~18 months
  const expanded = [];
  for (const ev of parsedEvents) {
    if (ev.rrule) {
      const overrideSet = ev.uid ? overridesByUid.get(ev.uid) : null;
      expanded.push(...expandWeeklyRrule(ev, overrideSet, horizon));
    } else {
      expanded.push(ev);
    }
  }

  return {
    calendarName,
    timezone: calendarTimezone,
    events: expanded
  };
}

/* ---------- Game Filtering & Venue Normalization ---------- */

const NON_GAME_RE = /\b(bd|bday|birthday|elections?|anniversary|dinner|drinks|party|borrel)\b/i;
const GAME_SUMMARY_RE = /\b(football|futsal|futbol|soccer|match|tournament|footy|indoor|outdoor|game|kickoff)\b|⚽/i;
const GAME_LOCATION_RE = /\b(sporthal|sportgebouw|sportpark|sporthallen|europaboulevard|calvijn|bajeskwartier|wenckebachweg|bibian mentel|dillemastraat|zeeburgereiland|oostenburg|footy|ijburg)\b/i;

function isGameEvent(ev) {
  if (!ev) return false;
  if (ev.status === 'CANCELLED') return false;
  if (ev.allDay) return false;
  const summary = (ev.summary || '').trim();
  const location = (ev.location || '').trim();
  if (NON_GAME_RE.test(summary)) return false;
  return GAME_SUMMARY_RE.test(summary) || GAME_LOCATION_RE.test(location);
}

function stripTrailingCountry(str) {
  return str.replace(/,\s*(the\s+)?netherlands\s*$/i, '').replace(/,\s*nederland\s*$/i, '').trim();
}

function cleanAddress(str) {
  return stripTrailingCountry(
    String(str || '')
      .replace(/\s+/g, ' ')
      .replace(/^[,;\s]+|[,;\s]+$/g, '')
  );
}

function parseVenue(rawLocation, rawSummary = '') {
  const locNorm = String(rawLocation || '')
    .replace(/\r?\n/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/,\s*,+/g, ',')
    .trim();

  // Extract optional court/hall note from summary like "Indoor football, hall 3"
  let title = String(rawSummary || '').replace(/\s+/g, ' ').trim() || 'Football';
  let note = null;
  const commaIdx = title.indexOf(',');
  if (commaIdx > 0) {
    const head = title.slice(0, commaIdx).trim();
    const tail = title.slice(commaIdx + 1).trim();
    if (tail) {
      title = head;
      note = tail;
    }
  }

  let venue = '';
  let address = '';

  if (/europaboulevard/i.test(locNorm)) {
    venue = 'Sporthal Europaboulevard';
    const m = locNorm.match(/(Europaboulevard\s+\d+.*)$/i);
    address = m ? cleanAddress(m[1]) : 'Europaboulevard 13, 1079 PC Amsterdam';
  } else if (/bajeskwartier|wenckebachweg/i.test(locNorm)) {
    venue = 'Sporthal Bajeskwartier';
    const m = locNorm.match(/(H\.?J\.?E\.?\s*Wenckebachweg.*)$/i);
    address = m ? cleanAddress(m[1]) : 'H.J.E. Wenckebachweg 40, 1096 DC Amsterdam';
  } else if (/calvijn|pieter calandlaan/i.test(locNorm)) {
    venue = 'Sporthal Calvijn';
    const m = locNorm.match(/(Pieter Calandlaan.*)$/i);
    address = m ? cleanAddress(m[1]) : 'Pieter Calandlaan 3, 1068 SN Amsterdam';
  } else if (/bibian mentel|foekje dillemastraat\s*118/i.test(locNorm)) {
    venue = 'Sportgebouw Bibian Mentel';
    const m = locNorm.match(/(Foekje Dillemastraat.*)$/i);
    address = m ? cleanAddress(m[1]) : 'Foekje Dillemastraat 118, 1095 Amsterdam';
  } else if (/sporthallen zuid|burgerweeshuispad/i.test(locNorm)) {
    venue = 'Sporthallen Zuid';
    const m = locNorm.match(/(Burgerweeshuispad.*)$/i);
    address = m ? cleanAddress(m[1]) : 'Burgerweeshuispad 54, 1076 EP Amsterdam';
  } else if (/zeeburgereiland|eef kamerbeekstraat|foekje dillemastraat\s*[15]\b/i.test(locNorm)) {
    venue = 'Zeeburgereiland - Outdoor';
    const m = locNorm.match(/((?:Eef Kamerbeekstraat|Foekje Dillemastraat).*)$/i);
    address = m ? cleanAddress(m[1]) : cleanAddress(locNorm);
  } else if (locNorm) {
    const firstComma = locNorm.indexOf(',');
    if (firstComma > 0) {
      venue = locNorm.slice(0, firstComma).trim();
      address = cleanAddress(locNorm.slice(firstComma + 1));
    } else {
      venue = cleanAddress(locNorm);
      address = '';
    }
  } else {
    venue = 'Venue TBA';
    address = '';
  }

  let mapQuery = '';
  if (venue && venue !== 'Venue TBA') {
    if (address && !address.toLowerCase().includes(venue.toLowerCase())) {
      mapQuery = `${venue}, ${address}, Netherlands`;
    } else if (address) {
      mapQuery = `${address}, Netherlands`;
    } else {
      mapQuery = `${venue}, Amsterdam, Netherlands`;
    }
  }
  const mapsUrl = mapQuery
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapQuery)}`
    : '';

  return { title, note, venue, address, mapQuery, mapsUrl };
}

/* ---------- Export Builder ---------- */

function buildScheduleExport(rawIcs, now = new Date()) {
  const parsed = parseIcs(rawIcs, now);
  const tz = TIMEZONE;
  const todayLocal = formatInZone(now, tz).date;
  const windowStartYmd = mondayOfIsoWeek(todayLocal);
  const windowEndMs = now.getTime() + 365 * 24 * 60 * 60 * 1000;

  const gameEvents = parsed.events.filter(isGameEvent);
  const seen = new Set();
  const events = [];

  for (const ev of gameEvents) {
    const startMs = ev.dtstart.getTime();
    if (startMs > windowEndMs) continue;

    const startLocal = formatInZone(ev.dtstart, tz);
    if (startLocal.date < windowStartYmd) continue;

    const endLocal = formatInZone(ev.dtend, tz);
    const { title, note, venue, address, mapQuery, mapsUrl } = parseVenue(ev.location, ev.summary);

    const startIso = ev.dtstart.toISOString();
    const dedupKey = `${startIso}|${venue}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    events.push({
      id: `${startLocal.date}_${startLocal.time.replace(':', '')}_${venue.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`,
      title,
      note,
      start: startIso,
      end: ev.dtend.toISOString(),
      date: startLocal.date,
      weekday: startLocal.weekday,
      startLocal: startLocal.time,
      endLocal: endLocal.time,
      venue,
      address,
      mapQuery,
      mapsUrl
    });
  }

  events.sort((a, b) => a.start.localeCompare(b.start));

  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    calendarId: CALENDAR_ID,
    calendarName: parsed.calendarName || 'elderly support group',
    timezone: tz,
    subscribeUrl: SUBSCRIBE_URL,
    icsUrl: ICS_URL,
    counts: { upcoming: events.length },
    events
  };
}

module.exports = {
  parseIcs,
  parseVenue,
  isGameEvent,
  buildScheduleExport,
  zonedToUtc,
  formatInZone
};

/* ---------- CLI ---------- */

if (require.main === module) {
  (async () => {
    const outRel = flag('out', 'public-data/schedule.json');
    const inFile = flag('in', null);
    try {
      let rawIcs;
      if (inFile) {
        const resolvedIn = path.resolve(inFile);
        process.stdout.write(`Reading ${resolvedIn} ... `);
        rawIcs = fs.readFileSync(resolvedIn, 'utf8');
        console.log(`${Math.round(rawIcs.length / 1024)} KB`);
      } else {
        process.stdout.write('Fetching Google Calendar iCal feed ... ');
        const res = await fetch(ICS_URL);
        if (!res.ok) {
          throw new Error(`GET iCal failed: ${res.status} ${res.statusText}`);
        }
        rawIcs = await res.text();
        console.log(`${Math.round(rawIcs.length / 1024)} KB`);
      }

      const out = buildScheduleExport(rawIcs);
      const file = path.join(__dirname, '..', outRel);
      fs.mkdirSync(path.dirname(file), { recursive: true });

      const json = JSON.stringify(out);

      // Skip the write when nothing but generatedAt changed so the scheduled
      // workflow does not produce empty commits.
      if (fs.existsSync(file)) {
        try {
          const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
          const strip = (o) => { const c = { ...o }; delete c.generatedAt; return JSON.stringify(c); };
          if (strip(prev) === strip(out)) {
            console.log(`\nNo change since the last export — ${outRel} left untouched.`);
            return;
          }
        } catch (e) { /* unreadable or malformed: fall through and rewrite */ }
      }

      fs.writeFileSync(file, json, 'utf8');
      const kb = Math.max(1, Math.round(fs.statSync(file).size / 1024));
      console.log(`\nWrote ${out.counts.upcoming} schedule events to ${outRel} (${kb} KB)`);
      if (out.events.length > 0) {
        console.log(`Window: ${out.events[0].date} to ${out.events[out.events.length - 1].date}`);
      }
    } catch (err) {
      console.error('\nSchedule export failed:', err.message);
      process.exitCode = 1;
    }
  })();
}
