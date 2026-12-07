/**
 * Regression test suite for Batch A (Stats, Monthly Awards, Chemistry Matrix,
 * Match Entry & Admin UI fixes).
 *
 *   node tests/batch-a.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const core = require(path.join(ROOT, 'stats-core.js'));
const appSrc = fs.readFileSync(path.join(ROOT, 'app.js'), 'utf8').replace(/\r\n/g, '\n');
const indexSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8').replace(/\r\n/g, '\n');

function extractFn(name) {
  const start = appSrc.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in app.js`);
  const end = appSrc.indexOf('\n}\n', start);
  if (end < 0) throw new Error(`unclosed function ${name} in app.js`);
  return appSrc.slice(start, end + 2);
}

function extractWindowFn(name) {
  const start = appSrc.indexOf(`window.${name} =`);
  if (start < 0) throw new Error(`window.${name} not found in app.js`);
  const end = appSrc.indexOf('\n};\n', start);
  if (end < 0) throw new Error(`unclosed window.${name} in app.js`);
  return appSrc.slice(start, end + 3);
}

const oneLine = n => appSrc.split('\n').find(l => l.startsWith(`function ${n}(`));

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

/* 1. latestEloMap is not overwritten when updateGlobal: false (Weekly Power Rankings) */
check('computeEloRatings({ updateGlobal: false }) and computeWeeklyPowerRankings preserve latestEloMap', () => {
  const registry = new Map([
    ['can', { id: 'can', displayName: 'Can', aliases: ['can'], active: true }],
    ['mark', { id: 'mark', displayName: 'Mark', aliases: ['mark'], active: true }],
    ['newbie', { id: 'newbie', displayName: 'Newbie', aliases: ['newbie'], active: true }]
  ]);
  core.setPlayerRegistry(registry);
  core.setNameResolver(id => registry.get(id)?.displayName || id);

  const oldMatch = {
    id: 'm1',
    type: 'Standard',
    date: new Date('2026-11-01T18:00:00Z'),
    teams: [
      { teamName: 'A', score: 5, players: ['can'] },
      { teamName: 'B', score: 2, players: ['mark'] }
    ]
  };
  const recentMatch = {
    id: 'm2',
    type: 'Standard',
    date: new Date('2026-12-05T18:00:00Z'),
    teams: [
      { teamName: 'A', score: 6, players: ['mark', 'newbie'] },
      { teamName: 'B', score: 2, players: ['can'] }
    ]
  };
  const allMatches = [oldMatch, recentMatch];

  const fullRes = core.computeEloRatings(allMatches);
  const fullCanRating = globalThis.latestEloMap.get('can').rating;
  assert.ok(globalThis.latestEloMap.has('newbie'));

  // Calling with updateGlobal: false must not clobber global latestEloMap
  core.computeEloRatings([oldMatch], { updateGlobal: false });
  assert.strictEqual(globalThis.latestEloMap.get('can').rating, fullCanRating);
  assert.ok(globalThis.latestEloMap.has('newbie'));

  // Run computeWeeklyPowerRankings from app.js
  const ctx = {
    STARTING_ELO: core.STARTING_ELO,
    MIN_GAMES_RANKED_ELO: core.MIN_GAMES_RANKED_ELO,
    computeEloRatings: core.computeEloRatings,
    getPlayerDisplayName: id => registry.get(id)?.displayName || id,
    formatDate: d => d.toISOString().slice(0, 10),
    Date, Map, Set, Math, Array, Object
  };
  vm.createContext(ctx);
  vm.runInContext(extractFn('computeWeeklyPowerRankings'), ctx);
  ctx.computeWeeklyPowerRankings(allMatches);

  assert.strictEqual(globalThis.latestEloMap.get('can').rating, fullCanRating, 'latestEloMap should still match full allMatches');
  assert.strictEqual(globalThis.latestEloMap.get('can').matches, 2);
  assert.ok(globalThis.latestEloMap.has('newbie'), 'recent debutant must remain in latestEloMap');
  assert.strictEqual(fullRes.eloMap.get('can').rating, fullCanRating);
});

/* 2. setTournRank maintains unique {1,2,3} permutation across 2-tap transitions */
check('setTournRank avoids duplicate ranks across repeated rank swaps', () => {
  const inputs = {
    rankTournA: { value: '1' }, ptsTournA: { value: '3' },
    rankTournB: { value: '2' }, ptsTournB: { value: '1' },
    rankTournC: { value: '3' }, ptsTournC: { value: '0' }
  };
  const ctx = {
    window: {},
    document: { getElementById: id => inputs[id] || null },
    Set, Array, parseInt
  };
  vm.createContext(ctx);
  vm.runInContext(extractWindowFn('setTournRank'), ctx);
  const setRank = ctx.window.setTournRank;

  setRank('TournB', 3); // A=1, B=3, C=2
  setRank('TournB', 1); // previously produced A=2, B=1, C=2!
  const ranks = [Number(inputs.rankTournA.value), Number(inputs.rankTournB.value), Number(inputs.rankTournC.value)];
  assert.deepStrictEqual([...ranks].sort((a, b) => a - b), [1, 2, 3], `Expected permutation of [1,2,3], got ${ranks}`);
  assert.strictEqual(Number(inputs.rankTournB.value), 1);
  assert.strictEqual(Number(inputs.ptsTournB.value), 3);

  // Additional arbitrary sequence
  setRank('TournC', 1);
  setRank('TournA', 2);
  const ranks2 = [Number(inputs.rankTournA.value), Number(inputs.rankTournB.value), Number(inputs.rankTournC.value)];
  assert.deepStrictEqual([...ranks2].sort((a, b) => a - b), [1, 2, 3]);
});

/* 3. computeMonthlyAwards: Ghost excludes post-month debutants, Cold Duo includes Tournaments, works with JS Date */
check('computeMonthlyAwards excludes pre-debut Ghosts, includes Tournament duos, and handles JS Dates', () => {
  const names = { can: 'Can', hector: 'Hector', gustavo: 'Gustavo', mark: 'Mark', sam: 'Sam' };
  const matches = [
    // Jan 2026: Tournament only (Can & Hector 2nd place = 1pt, Mark & Sam 1st = 3pts)
    {
      id: 'jan1',
      type: 'Tournament',
      date: new Date('2026-01-10T10:00:00Z'),
      teams: [
        { teamName: 'Y', rank: 1, points: 3, players: ['mark', 'sam'] },
        { teamName: 'B', rank: 2, players: ['can', 'hector'] }, // test rank=2 fallback without .points
        { teamName: 'R', rank: 3, points: 0, players: [] }
      ]
    },
    // Feb–Nov 2026: Gustavo plays 10 games (high career caps, 0 in Jan!)
    ...Array.from({ length: 10 }, (_, i) => ({
      id: `feb_${i}`,
      type: 'Standard',
      date: new Date(Date.UTC(2026, 1 + Math.floor(i / 2), 1 + (i % 2) * 7, 18, 0, 0)),
      teams: [
        { teamName: 'A', score: 5, players: ['gustavo', 'can'] },
        { teamName: 'B', score: 3, players: ['hector'] }
      ]
    }))
  ];

  const ctx = {
    MIN_APPEARANCES_PPG: core.MIN_APPEARANCES_PPG,
    MIN_GAMES_IMPROVED: 3,
    MIN_GAMES_PAIR: core.MIN_GAMES_PAIR,
    getPlayerDisplayName: id => names[id] || id,
    Date, Math, Array, Object, String, Number, parseInt, isNaN
  };
  vm.createContext(ctx);
  vm.runInContext([extractFn('matchesFilter'), extractFn('computeMonthlyAwards')].join('\n\n'), ctx);

  const jan = ctx.computeMonthlyAwards(matches, '2026', '0');
  assert.strictEqual(jan.hasMatches, true, 'matchesFilter must accept JS Date objects');
  assert.ok(jan.worstDuo && jan.worstDuo.p1, 'Cold Duo must include Tournament matches');
  assert.strictEqual(`${jan.worstDuo.p1} & ${jan.worstDuo.p2}`, 'Can & Hector');
  assert.ok(!jan.ghost || jan.ghost.id !== 'gustavo', 'Gustavo debuted in Feb 2026 and must NOT be Jan 2026 Ghost');

  const careerCan = matches.filter(m => m.teams.some(t => t.players.includes('can'))).length;
  assert.strictEqual(careerCan, 11);
});

/* 4. resolvePlayerInput supports isolated placedIdsOverride */
check('resolvePlayerInput with placedIdsOverride ignores Match Entry selectedPlayers', () => {
  const registry = new Map([
    ['alex', { id: 'alex', displayName: 'Alex', aliases: ['alex'], active: true }],
    ['mark', { id: 'mark', displayName: 'Mark', aliases: ['mark'], active: true }]
  ]);
  const ctx = {
    playersRegistry: registry,
    selectedPlayers: { A: [{ status: 'resolved', id: 'alex', displayName: 'Alex' }], B: [], TournA: [], TournB: [], TournC: [] },
    Set, Array, Math
  };
  vm.createContext(ctx);
  vm.runInContext([
    oneLine('esc'),
    oneLine('jsq'),
    extractFn('levenshteinDistance'),
    extractFn('getCurrentlyPlacedPlayerIds'),
    extractFn('getPlacedTeamForPlayer'),
    extractFn('resolvePlayerInput')
  ].join('\n\n'), ctx);

  // In Match Entry, Alex is placed
  const inMatch = ctx.resolvePlayerInput('Alex', 'B');
  assert.strictEqual(inMatch.status, 'placed');

  // In Fixture Paste with empty fixturePlacedIds, Alex resolves cleanly
  const fixturePlaced = new Set();
  const inFixture = ctx.resolvePlayerInput('Alex', 'B', fixturePlaced);
  assert.strictEqual(inFixture.status, 'resolved');
  assert.strictEqual(inFixture.id, 'alex');

  // Once added to fixturePlaced, duplicate Alex inside the fixture is flagged as placed
  fixturePlaced.add('alex');
  const dupFixture = ctx.resolvePlayerInput('Alex', 'B', fixturePlaced);
  assert.strictEqual(dupFixture.status, 'placed');
});

/* 5. fallbackLocalParser assigns yellow, blue, red to 3 unnamed tournament teams */
check('fallbackLocalParser assigns yellow, blue, red to 3 uncolored tournament teams', () => {
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(extractFn('fallbackLocalParser'), ctx);

  const parsed = ctx.fallbackLocalParser([
    'Alpha',
    'Can, Hector, Jure',
    'Bravo',
    'Mark, Sam, Ole',
    'Charlie',
    'Enes, Malaz, Gustavo'
  ].join('\n'));
  assert.strictEqual(parsed.matchType, 'Tournament');
  assert.deepStrictEqual(Array.from(parsed.teams, t => t.color), ['yellow', 'blue', 'red']);
});

/* 6. Chemistry Matrix mobile list & sort respect PPG and Together metrics */
check('chemSortedIds and chemPlayerListHtml respect PPG and Together metrics', () => {
  const chemData = {
    allDuos: {
      a__b: { p1: 'a', p2: 'b', played: 5, won: 5, drawn: 0, lost: 0, pts: 15 },
      a__c: { p1: 'a', p2: 'c', played: 10, won: 4, drawn: 0, lost: 6, pts: 12 },
      b__c: { p1: 'b', p2: 'c', played: 4, won: 1, drawn: 0, lost: 3, pts: 3 }
    }
  };
  const ctx = {
    CHEM_METRICS: {
      wr: { label: 'Win rate %' },
      ppg: { label: 'Points per game' },
      games: { label: 'Games together' }
    },
    chemState: { minGames: 3, metric: 'ppg', sort: 'chem', focusPlayer: null, forceGrid: false },
    chemContext: { chemData, regularIds: ['a', 'b', 'c'], eloOrder: ['a', 'b', 'c'] },
    getPlayerDisplayName: id => ({ a: 'Alice', b: 'Bob', c: 'Carl' }[id] || id),
    Math, Array, String
  };
  vm.createContext(ctx);
  vm.runInContext([
    oneLine('esc'),
    extractFn('chemPairKey'),
    extractFn('chemPlayerSummary'),
    extractFn('chemSortedIds'),
    extractFn('chemPlayerListHtml')
  ].join('\n\n'), ctx);

  const htmlPpg = ctx.chemPlayerListHtml();
  assert.ok(htmlPpg.toLowerCase().includes('average points per game'), 'should show PPG caption');
  assert.ok(/\d+\.\d{2}/.test(htmlPpg), 'should render decimal PPG values instead of %');
  assert.ok(!htmlPpg.includes('%'), 'PPG list should not display %');

  ctx.chemState.metric = 'games';
  const sortedByGames = Array.from(ctx.chemSortedIds());
  assert.strictEqual(sortedByGames[0], 'a', 'Alice has most partner games (15)');
  const htmlGames = ctx.chemPlayerListHtml();
  assert.ok(htmlGames.includes('>15<'), 'Together metric should render raw game counts');
});

/* 7. computeMostImproved excludes negative deltas */
check('computeMostImproved filters out negative deltas (no +-X.XX PPG)', () => {
  const matches = [
    // Career: 3 wins in Jan (3.00 PPG)
    ...Array.from({ length: 3 }, (_, i) => ({
      id: `j${i}`, type: 'Standard', date: new Date(`2026-01-0${i+1}T18:00:00Z`),
      teams: [{ score: 5, players: ['can'] }, { score: 1, players: ['mark'] }]
    })),
    // Feb: 3 losses (0.00 PPG -> negative delta)
    ...Array.from({ length: 3 }, (_, i) => ({
      id: `f${i}`, type: 'Standard', date: new Date(`2026-02-0${i+1}T18:00:00Z`),
      teams: [{ score: 1, players: ['can'] }, { score: 5, players: ['mark'] }]
    }))
  ];
  const ctx = {
    MIN_GAMES_IMPROVED: 3,
    getPlayerDisplayName: id => id,
    latestYearInMatches: () => '2026',
    Date, Array, Object, parseInt, isNaN
  };
  vm.createContext(ctx);
  vm.runInContext(extractFn('computeMostImproved'), ctx);

  const febRes = ctx.computeMostImproved(matches, '2026', '1');
  assert.strictEqual(febRes.candidates.some(c => c.id === 'can'), false, 'declining player must not appear in Most Improved');
  assert.strictEqual(febRes.candidates.some(c => c.id === 'mark'), true, 'improving player should appear');
});

/* 8. Source wiring sanity checks for UI/DOM Batch A fixes */
check('index.html & app.js source checks pass for Batch A UI fixes', () => {
  assert.ok(!appSrc.includes('.slice(0, 26)'), 'Chemistry Matrix must not slice(0, 26)');
  assert.ok(appSrc.includes('${d.won}W – ${d.drawn}D – ${d.lost}L'), 'Duo list must show W-D-L');
  assert.ok(appSrc.includes('eloData.sortedList.filter(p => !p.isProvisional).slice(0, 10)'), 'Stats Top 10 must exclude provisional players');
  assert.ok(appSrc.includes("e.target.closest('.player-pill[data-player-id]')"), 'Community handler must wire .player-pill clicks');
  assert.ok(appSrc.includes("const mode = isOrganizer(currentUser) ? 'admin' : 'public'"), 'Community listeners must include second organizer');
  assert.ok(appSrc.includes('roastSettingsLoaded = true;\n                loadRoastSettingsUI()'), 'Roast settings UI must re-render after async load');
  assert.ok(appSrc.includes('toggleMatchType();\n    renderRosterGrid();'), 'cancelEditMode must call toggleMatchType()');
  assert.ok(indexSrc.indexOf('id="disambiguateModal"') > indexSrc.indexOf('id="roastStudioModal"'), '#disambiguateModal must come after #roastStudioModal in DOM');
});

if (failures > 0) {
  process.exitCode = 1;
} else {
  console.log('batch-a: all checks passed');
}
