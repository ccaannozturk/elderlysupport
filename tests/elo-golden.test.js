#!/usr/bin/env node
/**
 * Golden Output Assertions: Elo & Power Ranking Engine
 *
 * Uses stats-core.js directly against a 5-match hand-calculated fixture
 * containing standard wins, draws, newcomer K (48), regular K (32),
 * a 3-way tournament, and provisional status checks against MIN_GAMES_RANKED_ELO.
 *
 *   node tests/elo-golden.test.js
 */
const assert = require('assert');
const path = require('path');

const core = require(path.join(__dirname, '..', 'stats-core.js'));
core.setNameResolver(x => x);

const fixtureMatches = [
  // Match 1: Standard win, all fresh players (K=48)
  {
    id: 'm1',
    date: '2026-01-01T00:00:00Z',
    type: 'Standard',
    teams: [
      { score: 5, players: ['p1', 'p2'] },
      { score: 3, players: ['p3', 'p4'] }
    ]
  },
  // Match 2: Standard draw (4 - 4)
  {
    id: 'm2',
    date: '2026-01-02T00:00:00Z',
    type: 'Standard',
    teams: [
      { score: 4, players: ['p1', 'p3'] },
      { score: 4, players: ['p2', 'p4'] }
    ]
  },
  // Match 3: Standard win with newcomers p5, p6 (2 - 4)
  {
    id: 'm3',
    date: '2026-01-03T00:00:00Z',
    type: 'Standard',
    teams: [
      { score: 2, players: ['p1', 'p5'] },
      { score: 4, players: ['p3', 'p6'] }
    ]
  },
  // Match 4: 3-Way Tournament
  {
    id: 'm4',
    date: '2026-01-04T00:00:00Z',
    type: 'Tournament',
    teams: [
      { rank: 1, players: ['p1', 'p2'] },
      { rank: 2, players: ['p3', 'p5'] },
      { rank: 3, players: ['p4', 'p6'] }
    ]
  },
  // Match 5: Standard win involving veteran p7 (10 prior dummy matches, K=32) vs p1 (K=48)
  {
    id: 'm5',
    date: '2026-01-05T00:00:00Z',
    type: 'Standard',
    teams: [
      { score: 3, players: ['p1'] },
      { score: 1, players: ['p7'] }
    ]
  }
];

// 10 prior dummy draws on 2025-12-01..10 so p7 starts Match 5 with count=10, rating=1200
const fullFixture = [];
for (let i = 1; i <= 10; i++) {
  fullFixture.push({
    id: `dummy_${i}`,
    date: `2025-12-${String(i).padStart(2, '0')}T00:00:00Z`,
    type: 'Standard',
    teams: [
      { score: 0, players: ['p7'] },
      { score: 0, players: ['p8'] }
    ]
  });
}
fullFixture.push(...fixtureMatches);

const result = core.computeEloRatings(fullFixture, { updateGlobal: false });

const expected = {
  p1: 1243.727496,
  p2: 1246.843790,
  p3: 1202.897117,
  p4: 1151.914325,
  p5: 1175.586653,
  p6: 1201.569557,
  p7: 1184.974042,
  p8: 1200.000000
};

for (const [p, expVal] of Object.entries(expected)) {
  const actualVal = result.ratings[p];
  const diff = Math.abs(actualVal - expVal);
  assert.ok(diff < 0.001, `Player ${p}: expected ${expVal.toFixed(6)}, got ${actualVal.toFixed(6)} (diff=${diff.toFixed(6)})`);
}

// Verify provisional threshold uses core.MIN_GAMES_RANKED_ELO (10)
assert.strictEqual(core.MIN_GAMES_RANKED_ELO, 10, 'MIN_GAMES_RANKED_ELO must be 10');
assert.strictEqual(result.eloMap.get('p7').isProvisional, false, 'p7 has 11 matches -> not provisional');
assert.strictEqual(result.eloMap.get('p8').isProvisional, false, 'p8 has 10 matches -> not provisional');
assert.strictEqual(result.eloMap.get('p1').isProvisional, true, 'p1 has 5 matches -> provisional');
assert.strictEqual(result.eloMap.get('p2').isProvisional, true, 'p2 has 3 matches -> provisional');

console.log('elo-golden: all checks passed');
