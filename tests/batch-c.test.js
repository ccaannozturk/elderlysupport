/**
 * Regression checks for Batch C (CI workflows, export/backup/audit scripts,
 * Service Worker / Firebase Hosting headers, and rules test configuration).
 *
 *   node tests/batch-c.test.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');

const { parseIcs } = require(path.join(ROOT, 'scripts', 'export-schedule.js'));
const { auditMatches, loadFunctionsRecapHelpers, normalizeBackupList } = require(path.join(ROOT, 'scripts', 'audit-recaps.js'));
const { buildExport } = require(path.join(ROOT, 'scripts', 'export-public.js'));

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

// 1. parseIcs ignores VALARM SUMMARY/DESCRIPTION inside VEVENT
check('parseIcs ignores VALARM SUMMARY/DESCRIPTION nested in VEVENT', () => {
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'X-WR-CALNAME:Elderly Support League',
    'BEGIN:VEVENT',
    'UID:match-alarm-test@esl',
    'DTSTART:20261216T193000Z',
    'DTEND:20261216T203000Z',
    'SUMMARY:Wednesday Futsal Session',
    'DESCRIPTION:Bring indoor shoes',
    'LOCATION:Sporthallen Zuid',
    'BEGIN:VALARM',
    'ACTION:DISPLAY',
    'TRIGGER:-PT30M',
    'SUMMARY:Alarm Reminder',
    'DESCRIPTION:This is an alarm notification',
    'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');

  const parsed = parseIcs(ics, new Date('2026-12-07T12:00:00Z'));
  assert.strictEqual(parsed.events.length, 1);
  assert.strictEqual(parsed.events[0].summary, 'Wednesday Futsal Session');
  assert.strictEqual(parsed.events[0].description, 'Bring indoor shoes');
  assert.strictEqual(parsed.events[0].location, 'Sporthallen Zuid');
});

// 2. normalizeBackupList + auditMatches unwraps backup-format timestamped docs
check('audit-recaps normalizeBackupList unwraps backup docs & detects inverted recap', () => {
  const helpers = loadFunctionsRecapHelpers();
  const backupMatches = [
    {
      id: 'm_bad',
      createTime: '2026-12-03T10:00:00Z',
      data: {
        date: { __type: 'timestamp', value: '2026-12-02T20:00:00Z' },
        type: 'Standard',
        recapAngle: 'rivalry_check',
        recap: 'Alphas cruised to a dominant 5-2 victory over Betas in a classic.',
        teams: [
          { teamName: 'Alphas', score: 2, players: ['can', 'tom'] },
          { teamName: 'Betas', score: 5, players: ['ole', 'enes'] }
        ]
      }
    }
  ];
  const backupPlayers = [
    { id: 'can', data: { displayName: 'Can' } },
    { id: 'tom', data: { displayName: 'Tom' } },
    { id: 'ole', data: { displayName: 'Ole' } },
    { id: 'enes', data: { displayName: 'Enes' } }
  ];

  const matches = normalizeBackupList(backupMatches);
  const players = normalizeBackupList(backupPlayers);
  assert.strictEqual(matches[0].date, '2026-12-02T20:00:00Z');
  assert.strictEqual(players[0].displayName, 'Can');

  const report = auditMatches(matches, players, helpers);
  assert.strictEqual(report.totalMatches, 1);
  assert.strictEqual(report.matchesWithRecaps, 1);
  assert.strictEqual(report.flagged.length, 1, 'Expected inverted backup recap to be flagged');
  assert.strictEqual(report.flagged[0].id, 'm_bad');
});

// 3. export-public buildExport: maxConsecutive on ironMen, no 0-loss nemesis, invalid date skipped, registry wired
check('export-public buildExport populates ironMen.maxConsecutive, enforces lost>0 nemesis, skips invalid dates', () => {
  const players = [
    { id: 'p1', data: { displayName: 'Alice', aliases: ['Ali'], active: true } },
    { id: 'p2', data: { displayName: 'Bob', aliases: [], active: true } },
    { id: 'p3', data: { displayName: 'Cara', aliases: [], active: true } },
    { id: 'p4', data: { displayName: 'Dan', aliases: [], active: true } }
  ];
  const matches = [
    {
      id: 'm1',
      data: {
        date: '2026-10-01T19:00:00Z',
        type: 'Standard',
        location: 'Zuid',
        teams: [
          { teamName: 'A', score: 4, players: ['p1', 'p2'] },
          { teamName: 'B', score: 1, players: ['p3', 'p4'] }
        ]
      }
    },
    {
      id: 'm2',
      data: {
        date: '2026-10-08T19:00:00Z',
        type: 'Standard',
        location: 'Zuid',
        teams: [
          { teamName: 'A', score: 3, players: ['p1', 'p2'] },
          { teamName: 'B', score: 2, players: ['p3', 'p4'] }
        ]
      }
    },
    {
      id: 'm3',
      data: {
        date: '2026-10-15T19:00:00Z',
        type: 'Standard',
        location: 'Zuid',
        teams: [
          { teamName: 'A', score: 2, players: ['p1', 'p2'] },
          { teamName: 'B', score: 2, players: ['p3', 'p4'] }
        ]
      }
    },
    {
      id: 'm_bad_date',
      data: {
        date: 'not-a-valid-date',
        type: 'Standard',
        location: 'Zuid',
        teams: [
          { teamName: 'A', score: 1, players: ['p1'] },
          { teamName: 'B', score: 0, players: ['p3'] }
        ]
      }
    }
  ];

  const exported = buildExport(matches, players);
  assert.strictEqual(exported.counts.matches, 3, 'Invalid date match should be excluded');
  assert.ok(exported.ironMen.length > 0, 'Expected ironMen entries');
  for (const im of exported.ironMen) {
    assert.strictEqual(typeof im.maxConsecutive, 'number');
    assert.ok(im.maxConsecutive >= 3, `Expected maxConsecutive >= 3, got ${im.maxConsecutive}`);
  }
  const alice = exported.players.find(p => p.name === 'Alice');
  assert.ok(alice, 'Expected Alice in exported players');
  assert.strictEqual(alice.nemesis, undefined, 'Alice never lost to Cara/Dan, so nemesis must be omitted');
});

// 4. Static CI, script, PWA & rules-test checks
check('GitHub workflows are hardened (checks, deploy-hosting, refresh-public-data)', () => {
  const checksYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'checks.yml'), 'utf8');
  assert.ok(/pull_request:/m.test(checksYml), 'checks.yml must run on pull_request');
  assert.ok(!/node --check "\$f"\s*&&/.test(checksYml), 'checks.yml must not chain node --check with && inside loop');
  assert.ok(checksYml.includes('scripts/export-public.js') && checksYml.includes('scripts/backup.js'));
  assert.ok(checksYml.includes('node tests/batch-a.test.js'));
  assert.ok(checksYml.includes('node tests/batch-b.test.js'));
  assert.ok(checksYml.includes('node tests/batch-c.test.js'));

  const deployYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'deploy-hosting.yml'), 'utf8');
  assert.ok(deployYml.includes("'.github/**'"));
  assert.ok(deployYml.includes('node --check "$f"'));
  assert.ok(deployYml.includes('node tests/batch-a.test.js'));

  const refreshYml = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'refresh-public-data.yml'), 'utf8');
  assert.ok(refreshYml.includes('continue-on-error: true'));
  assert.ok(refreshYml.includes("steps.export_public.outcome == 'failure'"));
  assert.ok(refreshYml.includes("steps.export_schedule.outcome == 'failure'"));
});

check('scripts/backup.js defaults to v2 collections', () => {
  const backupSrc = fs.readFileSync(path.join(ROOT, 'scripts', 'backup.js'), 'utf8');
  assert.ok(backupSrc.includes("'matches_v2,players_v2,locations'"));
});

check('firebase.json sets no-cache for root /', () => {
  const fb = JSON.parse(fs.readFileSync(path.join(ROOT, 'firebase.json'), 'utf8'));
  const headers = (fb.hosting && fb.hosting.headers) || [];
  const hasRoot = headers.some(h => h.source === '/' && (h.headers || []).some(kv => kv.key === 'Cache-Control' && kv.value === 'no-cache'));
  assert.ok(hasRoot, 'Expected hosting.headers entry for source "/" with Cache-Control: no-cache');
});

check('sw.js uses esl-static cache version, http guard, network-first same-origin JS, and 503 fallback', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  assert.ok(/const CACHE_NAME = 'esl-static-v\d+';/.test(swSrc));
  assert.ok(swSrc.includes("url.protocol.startsWith('http')"));
  assert.ok(swSrc.includes("url.origin === self.location.origin && url.pathname.endsWith('.js')"));
  assert.ok(swSrc.includes('status: 503'));
  assert.ok(swSrc.includes('LOCAL_SHELL_ASSETS') && swSrc.includes('CDN_ASSETS'));
});

check('tests/firestore-rules.test.js reads firestore.rules, uses FIRESTORE_EMULATOR_HOST, and expects deny on direct fixtures/roasts writes', () => {
  const rulesTestSrc = fs.readFileSync(path.join(ROOT, 'tests', 'firestore-rules.test.js'), 'utf8');
  assert.ok(!rulesTestSrc.includes('current.rules'), 'Must not reference missing current.rules');
  assert.ok(rulesTestSrc.includes("'firestore.rules'"));
  assert.ok(rulesTestSrc.includes('FIRESTORE_EMULATOR_HOST'));
  assert.ok(/fixtures[\s\S]*ORGANIZER create fixture[\s\S]*'deny'/.test(rulesTestSrc));
  assert.ok(/roasts[\s\S]*ORGANIZER publish roast[\s\S]*'deny'/.test(rulesTestSrc));
});

if (failures > 0) {
  console.log(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log('\nbatch-c: all checks passed');
