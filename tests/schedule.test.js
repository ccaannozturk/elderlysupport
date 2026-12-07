/**
 * Unit tests for scripts/export-schedule.js and bucketScheduleEvents in app.js.
 *
 *   node tests/schedule.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const {
  parseIcs,
  parseVenue,
  isGameEvent,
  buildScheduleExport,
  zonedToUtc
} = require('../scripts/export-schedule.js');

// Extract pure scheduling helpers from app.js using the same vm pattern as player-resolve.test.js
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8').replace(/\r\n/g, '\n');
function extractAppFn(name) {
  const start = appSrc.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in app.js`);
  const end = appSrc.indexOf('\n}\n', start);
  return appSrc.slice(start, end + 2);
}
const appCtx = {};
vm.createContext(appCtx);
vm.runInContext(
  ['scheduleAddDaysYmd', 'scheduleMondayOfIsoWeek', 'scheduleTodayYmd', 'scheduleWeekdayShort', 'bucketScheduleEvents']
    .map(extractAppFn)
    .join('\n\n'),
  appCtx
);
const bucketScheduleEvents = appCtx.bucketScheduleEvents;

let failures = 0;
function check(label, fn) {
  try {
    fn();
    console.log(`ok   ${label}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${label}\n     ${err.stack || err.message}`);
  }
}

/* 1. parseIcs */
check('parseIcs handles folded lines, text unescaping, UTC, and CET/CEST DST', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'X-WR-CALNAME:elderly support group',
    'X-WR-TIMEZONE:Europe/Amsterdam',
    'BEGIN:VEVENT',
    'UID:evt-winter@google.com',
    'DTSTART;TZID=Europe/Amsterdam:20261209T180000',
    'DTEND;TZID=Europe/Amsterdam:20261209T190000',
    'SUMMARY:Indoor football\\, hall 3',
    'LOCATION:Sporthal Europaboulevard\\, Europaboulevard 13\\,',
    '  1079 PC Amsterdam',
    'DESCRIPTION:Bring indoor shoes\\nNo studs',
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:evt-summer@google.com',
    'DTSTART;TZID=Europe/Amsterdam:20260708T180000',
    'DTEND;TZID=Europe/Amsterdam:20260708T190000',
    'SUMMARY:Indoor football',
    'LOCATION:Sporthal Europaboulevard\\, Europaboulevard 13\\, 1079 PC Amsterdam',
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:evt-utc@google.com',
    'DTSTART:20261212T090000Z',
    'DTEND:20261212T100000Z',
    'SUMMARY:Indoor football',
    'LOCATION:Sporthal Calvijn\\, Pieter Calandlaan 3\\, 1068 SN Amsterdam',
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  const parsed = parseIcs(ics, new Date('2026-12-07T12:00:00Z'));
  assert.strictEqual(parsed.calendarName, 'elderly support group');
  assert.strictEqual(parsed.events.length, 3);

  const winter = parsed.events[0];
  assert.strictEqual(winter.summary, 'Indoor football, hall 3');
  assert.strictEqual(winter.location, 'Sporthal Europaboulevard, Europaboulevard 13, 1079 PC Amsterdam');
  assert.strictEqual(winter.description, 'Bring indoor shoes\nNo studs');
  assert.strictEqual(winter.dtstart.toISOString(), '2026-12-09T17:00:00.000Z'); // CET = UTC+1

  const summer = parsed.events[1];
  assert.strictEqual(summer.dtstart.toISOString(), '2026-07-08T16:00:00.000Z'); // CEST = UTC+2

  const utcEv = parsed.events[2];
  assert.strictEqual(utcEv.dtstart.toISOString(), '2026-12-12T09:00:00.000Z');
});

check('parseIcs expands weekly RRULE with EXDATE and RECURRENCE-ID override across DST', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'X-WR-TIMEZONE:Europe/Amsterdam',
    'BEGIN:VEVENT',
    'UID:weekly-1@google.com',
    'DTSTART;TZID=Europe/Amsterdam:20270317T180000',
    'DTEND;TZID=Europe/Amsterdam:20270317T190000',
    'RRULE:FREQ=WEEKLY;COUNT=4;BYDAY=WE',
    'EXDATE;TZID=Europe/Amsterdam:20270324T180000',
    'SUMMARY:Indoor football',
    'LOCATION:Sporthal Europaboulevard',
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:weekly-1@google.com',
    'RECURRENCE-ID;TZID=Europe/Amsterdam:20270331T180000',
    'DTSTART;TZID=Europe/Amsterdam:20270331T193000',
    'DTEND;TZID=Europe/Amsterdam:20270331T203000',
    'SUMMARY:Indoor football, hall 2',
    'LOCATION:Sporthal Calvijn',
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  const parsed = parseIcs(ics, new Date('2027-03-01T00:00:00Z'));
  // Mar 17 (CET 17:00Z), Mar 24 skipped via EXDATE, Mar 31 overridden (CEST 17:30Z), Apr 7 (CEST 16:00Z)
  const sorted = [...parsed.events].sort((a, b) => a.dtstart - b.dtstart);
  assert.strictEqual(sorted.length, 3);
  assert.strictEqual(sorted[0].dtstart.toISOString(), '2027-03-17T17:00:00.000Z');
  assert.strictEqual(sorted[1].dtstart.toISOString(), '2027-03-31T17:30:00.000Z');
  assert.strictEqual(sorted[1].summary, 'Indoor football, hall 2');
  assert.strictEqual(sorted[2].dtstart.toISOString(), '2027-04-07T16:00:00.000Z');
});

/* 2. isGameEvent */
check('isGameEvent accepts football games and rejects birthdays, socials, and cancelled events', () => {
  assert.strictEqual(isGameEvent({ status: 'CONFIRMED', allDay: false, summary: 'Indoor football', location: 'Sporthal Calvijn' }), true);
  assert.strictEqual(isGameEvent({ status: 'CONFIRMED', allDay: false, summary: 'Indoor futbol', location: 'H.J.E. Wenckebachweg 40' }), true);
  assert.strictEqual(isGameEvent({ status: 'CONFIRMED', allDay: false, summary: '⚽ Outdoor Zeeburgereiland', location: '' }), true);
  assert.strictEqual(isGameEvent({ status: 'CONFIRMED', allDay: false, summary: 'Tournament', location: 'Sporthallen Zuid' }), true);

  assert.strictEqual(isGameEvent({ status: 'CONFIRMED', allDay: true, summary: 'Tom bd', location: '' }), false);
  assert.strictEqual(isGameEvent({ status: 'CONFIRMED', allDay: false, summary: 'Gustavo BD', location: 'Sporthal Calvijn' }), false);
  assert.strictEqual(isGameEvent({ status: 'CONFIRMED', allDay: false, summary: 'Elderly dinner ', location: '' }), false);
  assert.strictEqual(isGameEvent({ status: 'CONFIRMED', allDay: false, summary: 'Brazilian Elections', location: '' }), false);
  assert.strictEqual(isGameEvent({ status: 'CONFIRMED', allDay: false, summary: 'Elderly 5 year anniversary', location: '' }), false);
  assert.strictEqual(isGameEvent({ status: 'CANCELLED', allDay: false, summary: 'Indoor football', location: 'Sporthal Calvijn' }), false);
});

/* 3. parseVenue */
check('parseVenue normalizes Amsterdam halls, missing-comma variants, and court notes', () => {
  const euro = parseVenue('Sporthal Europaboulevard, Europaboulevard 13, 1079 PC Amsterdam', 'Indoor football ');
  assert.strictEqual(euro.venue, 'Sporthal Europaboulevard');
  assert.strictEqual(euro.address, 'Europaboulevard 13, 1079 PC Amsterdam');
  assert.ok(euro.mapsUrl.startsWith('https://www.google.com/maps/search/?api=1&query='));

  const bajesNoComma = parseVenue('Sporthal Bajeskwartier H.J.E. Wenckebachweg 40, 1096 DC Amsterdam', 'Indoor football');
  assert.strictEqual(bajesNoComma.venue, 'Sporthal Bajeskwartier');
  assert.strictEqual(bajesNoComma.address, 'H.J.E. Wenckebachweg 40, 1096 DC Amsterdam');

  const bajesBare = parseVenue('H.J.E. Wenckebachweg 40, 1096 DC Amsterdam, Netherlands', 'Indoor futbol');
  assert.strictEqual(bajesBare.venue, 'Sporthal Bajeskwartier');
  assert.strictEqual(bajesBare.address, 'H.J.E. Wenckebachweg 40, 1096 DC Amsterdam');

  const calvijn = parseVenue('Sporthal Calvijn, Pieter Calandlaan 3, 1068 SN Amsterdam, Netherlands', 'Indoor football, hall 3');
  assert.strictEqual(calvijn.venue, 'Sporthal Calvijn');
  assert.strictEqual(calvijn.address, 'Pieter Calandlaan 3, 1068 SN Amsterdam');
  assert.strictEqual(calvijn.title, 'Indoor football');
  assert.strictEqual(calvijn.note, 'hall 3');

  const mentel = parseVenue('Sportgebouw Bibian Mentel, Foekje Dillemastraat 118, 1095 Amsterdam, Netherlands', 'Indoor football');
  assert.strictEqual(mentel.venue, 'Sportgebouw Bibian Mentel');
  assert.strictEqual(mentel.address, 'Foekje Dillemastraat 118, 1095 Amsterdam');

  const generic = parseVenue('Footy Park, Spieringhorn 10, Amsterdam', 'Football');
  assert.strictEqual(generic.venue, 'Footy Park');
  assert.strictEqual(generic.address, 'Spieringhorn 10, Amsterdam');
});

/* 4. buildScheduleExport */
check('buildScheduleExport keeps current week Monday onwards, excludes past weeks and birthdays', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'X-WR-CALNAME:elderly support group',
    'X-WR-TIMEZONE:Europe/Amsterdam',
    // Last week Sat (Dec 5) -> excluded when now is Mon Dec 7
    'BEGIN:VEVENT',
    'DTSTART:20261205T090000Z',
    'DTEND:20261205T100000Z',
    'SUMMARY:Indoor futbol',
    'LOCATION:H.J.E. Wenckebachweg 40\\, 1096 DC Amsterdam\\, Netherlands',
    'END:VEVENT',
    // Current week Wed (Dec 9) -> included even if checked on Thu Dec 10!
    'BEGIN:VEVENT',
    'DTSTART:20261209T170000Z',
    'DTEND:20261209T180000Z',
    'SUMMARY:Indoor football',
    'LOCATION:Sporthal Europaboulevard\\, Europaboulevard 13\\, 1079 PC Amsterdam',
    'END:VEVENT',
    // Birthday in same week -> excluded
    'BEGIN:VEVENT',
    'DTSTART;VALUE=DATE:20261210',
    'DTEND;VALUE=DATE:20261211',
    'SUMMARY:Test BD',
    'END:VEVENT',
    // Current week Sat (Dec 12) -> included
    'BEGIN:VEVENT',
    'DTSTART:20261212T090000Z',
    'DTEND:20261212T100000Z',
    'SUMMARY:Indoor football',
    'LOCATION:Sporthal Bajeskwartier H.J.E. Wenckebachweg 40\\, 1096 DC Amsterdam',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  // Now = Thu 10 Dec 2026 12:00 Amsterdam (still same week as Wed Dec 9!)
  const now = zonedToUtc('Europe/Amsterdam', 2026, 12, 10, 12, 0, 0);
  const out = buildScheduleExport(ics, now);

  assert.strictEqual(out.schemaVersion, 1);
  assert.strictEqual(out.counts.upcoming, 2);
  assert.strictEqual(out.events[0].date, '2026-12-09');
  assert.strictEqual(out.events[0].weekday, 'Wed');
  assert.strictEqual(out.events[0].startLocal, '18:00');
  assert.strictEqual(out.events[1].date, '2026-12-12');
  assert.strictEqual(out.events[1].weekday, 'Sat');
  assert.strictEqual(out.events[1].startLocal, '10:00');
  assert.ok(out.events[1].mapsUrl.includes('Sporthal%20Bajeskwartier'));
});

/* 5. bucketScheduleEvents (from app.js) */
check('bucketScheduleEvents groups This Week, Next Week, Later, missing slots, and live nextGame', () => {
  const sampleEvents = [
    { id: 'w1-wed', date: '2026-12-09', weekday: 'Wed', start: '2026-12-09T17:00:00.000Z', end: '2026-12-09T18:00:00.000Z' },
    { id: 'w1-sat', date: '2026-12-12', weekday: 'Sat', start: '2026-12-12T09:00:00.000Z', end: '2026-12-12T10:00:00.000Z' },
    // Next week has Wed + extra Sun tournament, but NO Sat game
    { id: 'w2-wed', date: '2026-12-16', weekday: 'Wed', start: '2026-12-16T17:00:00.000Z', end: '2026-12-16T18:00:00.000Z' },
    { id: 'w2-sun', date: '2026-12-20', weekday: 'Sun', start: '2026-12-20T11:00:00.000Z', end: '2026-12-20T13:00:00.000Z' },
    // Later week
    { id: 'w4-wed', date: '2027-01-06', weekday: 'Wed', start: '2027-01-06T17:00:00.000Z', end: '2027-01-06T18:00:00.000Z' }
  ];

  // Check during live Wed game (18:30 Amsterdam = 17:30Z)
  const duringWed = new Date('2026-12-09T17:30:00.000Z');
  const b1 = bucketScheduleEvents(sampleEvents, duringWed);
  assert.strictEqual(b1.todayYmd, '2026-12-09');
  assert.strictEqual(b1.nextGame.id, 'w1-wed', 'live game stays as nextGame until end');
  assert.strictEqual(b1.thisWeek.wed.length, 1);
  assert.strictEqual(b1.thisWeek.sat.length, 1);
  assert.strictEqual(b1.nextWeek.wed.length, 1);
  assert.strictEqual(b1.nextWeek.sat.length, 0);
  assert.strictEqual(b1.nextWeek.other.length, 1);
  assert.strictEqual(b1.later.length, 1);

  // Check on Thu Dec 10 -> nextGame advances to Sat Dec 12, Wed Dec 9 stays in thisWeek
  const thu = new Date('2026-12-10T10:00:00.000Z');
  const b2 = bucketScheduleEvents(sampleEvents, thu);
  assert.strictEqual(b2.nextGame.id, 'w1-sat');
  assert.strictEqual(b2.thisWeek.wed[0].id, 'w1-wed');
});

if (failures > 0) {
  process.exitCode = 1;
} else {
  console.log('schedule: all checks passed');
}
