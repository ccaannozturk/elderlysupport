/**
 * Regression test suite for Batch B (Cloud Functions, Tournaments,
 * Roast Opt-Out Enforcement, Fixture Prediction, and Firestore Rules).
 *
 *   node tests/batch-b.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const fnSrc = fs.readFileSync(path.join(ROOT, 'functions', 'index.js'), 'utf8').replace(/\r\n/g, '\n');
const rulesSrc = fs.readFileSync(path.join(ROOT, 'firestore.rules'), 'utf8').replace(/\r\n/g, '\n');

function grab(name) {
  const start = fnSrc.indexOf(`\nfunction ${name}(`);
  if (start < 0) throw new Error(`functions/index.js missing function ${name}`);
  const end = fnSrc.indexOf('\n}\n', start);
  if (end < 0) throw new Error(`functions/index.js unclosed function ${name}`);
  return fnSrc.slice(start + 1, end + 2);
}

const constsMatch = fnSrc.match(/const STARTING_ELO[\s\S]*?const RECAP_SILENCE_THRESHOLD\s*=\s*\d+;/);
if (!constsMatch) throw new Error('functions/index.js missing Elo/recap constants');

const ctx = {
  ROAST_THRESHOLD: 0.60,
  Map, Set, Date, Math, Array, Object, String, Number, RegExp, JSON
};
vm.createContext(ctx);
vm.runInContext([
  constsMatch[0],
  grab('parseJsonObject'),
  grab('getMatchTime'),
  grab('getMatchDate'),
  grab('computeExpectedScore'),
  grab('computeEloRatings'),
  grab('computePlayerStreaksAndForm'),
  grab('computeNemesisAndRivalry'),
  grab('computeMatchAngles'),
  grab('computeRoastAngles'),
  grab('isTargetOptedOut'),
  grab('computeThreeWayWinProb'),
  grab('evaluateFixturePrediction'),
  grab('hasExportedMatchChanged')
].join('\n\n'), ctx);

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

/* 1. Tournament support & 2nd-place draw in computeMatchAngles */
check('computeMatchAngles handles Tournament matches (non-goal only) and preserves unbeaten streak on 2nd place', () => {
  const names = { can: 'Can', mark: 'Mark', sam: 'Sam', hector: 'Hector', jure: 'Jure', enes: 'Enes' };
  const getName = id => names[id] || id;
  const matches = [
    // Prior 4-win streak for Can
    ...Array.from({ length: 4 }, (_, i) => ({
      id: `std_${i}`,
      type: 'Standard',
      location: 'Sporthal Calvijn',
      date: new Date(Date.UTC(2026, 5, 1 + i * 3, 18, 0, 0)),
      teams: [
        { teamName: 'A', score: 12, players: ['can', 'mark'] },
        { teamName: 'B', score: 1, players: ['hector', 'enes'] }
      ]
    })),
    // Tournament: Can finishes 2nd (Draw) -> winning streak ends, unbeaten streak survives!
    // Mark plays on 1st place -> extends 5th consecutive win & upsets higher Elo if any
    {
      id: 'tourn_1',
      type: 'Tournament',
      location: 'Sporthal Calvijn',
      date: new Date(Date.UTC(2026, 6, 1, 18, 0, 0)),
      teams: [
        { teamName: 'Yellow', rank: 1, points: 3, players: ['hector', 'sam'] },
        { teamName: 'Blue', rank: 2, points: 1, players: ['can', 'mark'] },
        { teamName: 'Red', rank: 3, points: 0, players: ['enes', 'jure'] }
      ]
    },
    // Next match: Can finishes 3rd -> 5-game unbeaten streak snapped (proving 2nd place kept unbeaten streak alive!)
    {
      id: 'tourn_2',
      type: 'Tournament',
      location: 'Sporthal Calvijn',
      date: new Date(Date.UTC(2026, 6, 8, 18, 0, 0)),
      teams: [
        { teamName: 'Yellow', rank: 1, points: 3, players: ['hector', 'sam'] },
        { teamName: 'Blue', rank: 2, points: 1, players: ['enes', 'jure'] },
        { teamName: 'Red', rank: 3, points: 0, players: ['can', 'mark'] }
      ]
    }
  ];

  const t1 = ctx.computeMatchAngles(matches, 'tourn_1', getName);
  assert.strictEqual(t1.isSilent, false, 'Tournament match must generate recap angle');
  assert.strictEqual(t1.allCandidates.some(c => c.type === 'blowout' || c.type === 'high_scoring'), false, 'No goal-based angles for Tournament');
  assert.ok(t1.allCandidates.some(c => c.type === 'streak_broken' && c.playerId === 'can' && c.streakType === 'winning run'));
  assert.ok(t1.allCandidates.some(c => c.type === 'upset' && c.winnerTeamName === 'Yellow'), 'Lower-Elo Yellow upsetting in Tournament should produce upset angle');

  const t2 = ctx.computeMatchAngles(matches, 'tourn_2', getName);
  const unbrokenBroken = t2.allCandidates.find(c => c.type === 'streak_broken' && c.playerId === 'can' && c.streakType === 'unbeaten run');
  assert.ok(unbrokenBroken && unbrokenBroken.streakLength === 5, '2nd place in tourn_1 must preserve Can unbeaten streak to 5');
});

/* 2. Tournament 2nd place = draw, Tournament duos, ISO ghost date & W-D-L in computeRoastAngles */
check('computeRoastAngles treats Tournament 2nd place as draw, tracks Tournament duos, and formats ISO/W-D-L', () => {
  const players = [
    { id: 'can', displayName: 'Can' },
    { id: 'mark', displayName: 'Mark' },
    { id: 'hector', displayName: 'Hector' },
    { id: 'sam', displayName: 'Sam' },
    { id: 'enes', displayName: 'Enes' },
    { id: 'jure', displayName: 'Jure' }
  ];
  const matches = [
    // Enes played 8 matches in Dec 2025 before losing 4 straight in Jan tournaments
    ...Array.from({ length: 8 }, (_, i) => ({
      id: `s_${i}`,
      type: 'Standard',
      date: new Date(Date.UTC(2025, 11, 1 + i * 2, 18, 0, 0)),
      teams: [
        { teamName: 'A', score: 5, players: ['hector', 'enes'] },
        { teamName: 'B', score: 2, players: ['sam'] }
      ]
    })),
    // Can & Mark finish 2nd in 4 consecutive tournaments (draws, NOT losses!), Enes finishes 3rd (4 losses)
    ...Array.from({ length: 4 }, (_, i) => ({
      id: `t_${i}`,
      type: 'Tournament',
      date: new Date(Date.UTC(2026, 0, 1 + i * 7, 18, 0, 0)),
      teams: [
        { teamName: 'Y', rank: 1, points: 3, players: ['hector', 'sam'] },
        { teamName: 'B', rank: 2, points: 1, players: ['can', 'mark'] },
        { teamName: 'R', rank: 3, points: 0, players: ['enes', 'jure'] }
      ]
    })),
    {
      id: 'late',
      type: 'Standard',
      date: new Date(Date.UTC(2026, 4, 15, 18, 0, 0)),
      teams: [
        { teamName: 'A', score: 5, players: ['hector'] },
        { teamName: 'B', score: 2, players: ['sam'] }
      ]
    }
  ];

  const cands = ctx.computeRoastAngles(matches, players, []);
  assert.strictEqual(cands.some(c => c.angleType === 'losing_streak' && c.targetPlayerId === 'can'), false, 'Tournament 2nd place must NOT create losing_streak roast');
  assert.ok(cands.some(c => c.angleType === 'losing_streak' && c.targetPlayerId === 'enes'), 'Tournament 3rd place counts toward losing streak');

  const duo = cands.find(c => c.angleType === 'worst_duo' && c.targetPlayerId === 'can__mark');
  assert.ok(duo, 'Tournament matches must be tracked in duoRecords');
  assert.strictEqual(duo.rawMetric, '0W-4D-0L (0%)', 'worst_duo rawMetric must show W-D-L cleanly');

  const ghost = cands.find(c => c.angleType === 'ghost' && c.targetPlayerId === 'enes');
  assert.ok(ghost && /\d{4}-\d{2}-\d{2}/.test(ghost.facts), 'ghost angle must use ISO YYYY-MM-DD date');
});

/* 3. computeNemesisAndRivalry requires lost > 0 */
check('computeNemesisAndRivalry returns null when opponent has 0 wins over player', () => {
  const matches = Array.from({ length: 3 }, (_, i) => ({
    id: `m_${i}`,
    type: 'Standard',
    teams: [
      { score: i === 0 ? 5 : 4, players: ['ivan'] },
      { score: i === 0 ? 3 : 4, players: ['antraniek'] }
    ]
  }));
  const res = ctx.computeNemesisAndRivalry(matches, 'ivan', new Map(), id => id);
  assert.strictEqual(res.nemesis, null, '0 losses against opponent must not yield a nemesis');
});

/* 4. isTargetOptedOut catches IDs, duo IDs, and display names */
check('isTargetOptedOut blocks single IDs, duo IDs, and display names', () => {
  const names = new Map([['mark', 'Mark'], ['can', 'Can']]);
  assert.strictEqual(ctx.isTargetOptedOut('mark', 'Mark', ['mark'], names), true);
  assert.strictEqual(ctx.isTargetOptedOut('can__mark', 'Can & Mark', ['mark'], names), true);
  assert.strictEqual(ctx.isTargetOptedOut('', 'Mark', ['mark'], names), true);
  assert.strictEqual(ctx.isTargetOptedOut('', 'Can & Mark', ['mark'], names), true);
  assert.strictEqual(ctx.isTargetOptedOut('can', 'Can', ['mark'], names), false);
});

/* 5. parseJsonObject extracts JSON wrapped in fences/prose and throws on junk */
check('parseJsonObject extracts outermost JSON object cleanly and throws on invalid text', () => {
  const wrapped = 'Sure! Here is your JSON:\n```json\n{"answer": "Hello"}\n```\nHope that helps!';
  assert.strictEqual(ctx.parseJsonObject(wrapped).answer, 'Hello');
  assert.throws(() => ctx.parseJsonObject('Not json at all'));
});

/* 6. computeThreeWayWinProb */
check('computeThreeWayWinProb returns 33% for equal teams and scales with Elo advantage', () => {
  assert.strictEqual(ctx.computeThreeWayWinProb([1200, 1200, 1200]), 33);
  assert.ok(ctx.computeThreeWayWinProb([1400, 1200, 1200]) > 50);
});

/* 7. evaluateFixturePrediction matches by player-ID overlap across renamed teams */
check('evaluateFixturePrediction scores correct via player overlap even if team was renamed', () => {
  const fixture = {
    predictedWinner: 'Squad A',
    squads: [
      { name: 'Squad A', players: ['can', 'mark', 'sam'] },
      { name: 'Squad B', players: ['hector', 'jure', 'enes'] }
    ]
  };
  const renamedWinMatch = {
    type: 'Standard',
    teams: [
      { teamName: 'Elderly Ballers', score: 7, players: ['can', 'mark', 'sam'] },
      { teamName: 'Young Guns', score: 4, players: ['hector', 'jure', 'enes'] }
    ]
  };
  const evalWin = ctx.evaluateFixturePrediction(fixture, renamedWinMatch);
  assert.strictEqual(evalWin.predictionResult, 'correct');
  assert.strictEqual(evalWin.actualWinner, 'Elderly Ballers');

  const drawMatch = {
    type: 'Standard',
    teams: [
      { teamName: 'Elderly Ballers', score: 5, players: ['can', 'mark', 'sam'] },
      { teamName: 'Young Guns', score: 5, players: ['hector', 'jure', 'enes'] }
    ]
  };
  assert.strictEqual(ctx.evaluateFixturePrediction(fixture, drawMatch).predictionResult, 'wrong');
});

/* 8. hasExportedMatchChanged skips recap/prediction-only writes */
check('hasExportedMatchChanged returns false for recap/prediction metadata updates and true for match changes', () => {
  const base = {
    date: { _seconds: 1700000000 },
    location: 'Sporthal Calvijn',
    type: 'Standard',
    youtubeLink: null,
    teams: [{ teamName: 'A', score: 5, players: ['can'] }, { teamName: 'B', score: 3, players: ['mark'] }]
  };
  const withRecap = { ...base, recap: 'Great win!', recapAngle: 'upset', predictionResult: 'correct' };
  assert.strictEqual(ctx.hasExportedMatchChanged(base, withRecap), false);

  const editedScore = {
    ...withRecap,
    teams: [{ teamName: 'A', score: 6, players: ['can'] }, { teamName: 'B', score: 3, players: ['mark'] }]
  };
  assert.strictEqual(ctx.hasExportedMatchChanged(withRecap, editedScore), true);
});

/* 9. Security & Firestore rules static checks */
check('firestore.rules & performFirestoreBackup enforce security hardening', () => {
  assert.ok(fnSrc.includes("const safeConfigDocs = ['gemini_meta', 'roast_settings'];"), 'Backup must exclude config/gemini');
  assert.ok(!fnSrc.includes("'awards'"), 'Retired awards collection must not be backed up');
  assert.ok(!fnSrc.includes('Storage save fallback'), 'Backup must not swallow Cloud Storage errors');

  assert.ok(rulesSrc.includes("d.type == 'Standard' && d.teams.size() == 2"), 'validMatch must require 2 teams for Standard');
  assert.ok(rulesSrc.includes("d.type == 'Tournament' && d.teams.size() == 3"), 'validMatch must require 3 teams for Tournament');
  assert.ok(rulesSrc.includes('match /locations/{locId}') && rulesSrc.includes('allow create, update: if isOrganizer();\n      allow delete: if isOwner();'), 'locations delete must be owner-only');
  const fixturesAndRoastsBlock = rulesSrc.slice(rulesSrc.indexOf('match /fixtures/{fixtureId}'));
  assert.ok(!fixturesAndRoastsBlock.includes('allow create, update: if isOrganizer();'), 'fixtures and roasts must deny direct client create/update');
});

if (failures > 0) {
  process.exitCode = 1;
} else {
  console.log('batch-b: all checks passed');
}
