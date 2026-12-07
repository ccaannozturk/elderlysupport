/**
 * Unit tests for match recap outcome grounding, post-generation validation,
 * team-aware angle facts, and sentence splitting in functions/index.js.
 *
 *   node tests/recap-outcome.test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const fnSrc = fs.readFileSync(path.join(__dirname, '..', 'functions', 'index.js'), 'utf8').replace(/\r\n/g, '\n');

function grab(name) {
  const start = fnSrc.indexOf(`\nfunction ${name}(`);
  if (start < 0) throw new Error(`functions/index.js missing function ${name}`);
  const end = fnSrc.indexOf('\n}\n', start);
  if (end < 0) throw new Error(`functions/index.js unclosed function ${name}`);
  return fnSrc.slice(start + 1, end + 2);
}

const constsMatch = fnSrc.match(/const STARTING_ELO[\s\S]*?const RECAP_SILENCE_THRESHOLD\s*=\s*\d+;/);
if (!constsMatch) throw new Error('functions/index.js missing Elo/recap constants');

const ctx = { Map, Set, Date, Math, Array, Object, String, Number, RegExp };
vm.createContext(ctx);
vm.runInContext([
  constsMatch[0],
  grab('getMatchTime'),
  grab('getMatchDate'),
  grab('computeExpectedScore'),
  grab('computeEloRatings'),
  grab('computeMatchAngles'),
  grab('normalizeRecapTextForMatch'),
  grab('buildMatchOutcomeContext'),
  grab('findEntityOccurrences'),
  grab('validateRecapOutcome'),
  grab('parseRecapResponse')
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

/* 1. Exact user-reported inverted recap */
check('rejects user-reported swapped winner/loser recap and accepts corrected version', () => {
  const match = {
    id: 'm1',
    type: 'Standard',
    teams: [
      { teamName: 'Gus is Captain', score: 3, players: ['can'] },
      { teamName: "Ballon d'Gor", score: 6, players: ['mark'] }
    ]
  };
  const angle = {
    type: 'nemesis_broken',
    winnerName: 'Mark',
    loserName: 'Can'
  };
  const outcome = ctx.buildMatchOutcomeContext(match, angle, id => ({ can: 'Can', mark: 'Mark' }[id] || id));
  assert.strictEqual(outcome.isDraw, false);
  assert.strictEqual(outcome.winnerTeamName, "Ballon d'Gor");
  assert.strictEqual(outcome.loserTeamName, 'Gus is Captain');
  assert.ok(outcome.promptBlock.includes("Winning team: Ballon d'Gor"));
  assert.ok(outcome.promptBlock.includes('Losing team: Gus is Captain'));
  assert.ok(outcome.promptBlock.includes("Mark played for Ballon d'Gor (WINNERS)"));
  assert.ok(outcome.promptBlock.includes('Can played for Gus is Captain (LOSERS)'));

  const badRecap = "After enduring four straight losses against Can, Mark finally tasted sweet victory as Gus is Captain triumphed over Ballon d'Gor in a stunning reversal of fortune.";
  const resBad = ctx.validateRecapOutcome(badRecap, outcome, angle);
  assert.strictEqual(resBad.valid, false);

  const goodRecap = "After enduring four straight losses against Can, Mark finally tasted sweet victory as Ballon d'Gor triumphed over Gus is Captain in a stunning reversal of fortune.";
  const resGood = ctx.validateRecapOutcome(goodRecap, outcome, angle);
  assert.strictEqual(resGood.valid, true);
});

/* 2. Emoji, flag, geometric symbol, and curly apostrophe stripping */
check('strips flags, geometric symbols, and curly apostrophes when validating outcomes', () => {
  const match1 = {
    type: 'Standard',
    teams: [
      { teamName: 'Skid Marks 🏎‍🟀💩', score: 3, players: [] },
      { teamName: 'Antramos Señor 👏🙏', score: 5, players: ['marco'] }
    ]
  };
  const out1 = ctx.buildMatchOutcomeContext(match1, null, x => x);
  const bad1 = "The Skid Marks kept their spotless run alive by defeating Antramos Señor, marking Marco's incredible sixth consecutive victory in the league.";
  assert.strictEqual(ctx.validateRecapOutcome(bad1, out1).valid, false);

  const match2 = {
    type: 'Standard',
    teams: [
      { teamName: 'Nino Espirito Santo🧔🏽♂️✝️', score: 3, players: [] },
      { teamName: 'Mariachis🇲🇽', score: 2, players: ['hector'] }
    ]
  };
  const out2 = ctx.buildMatchOutcomeContext(match2, null, x => x);
  const bad2 = "The Mariachis🇲🇽 finally brought Hector's five-game unbeaten streak to a grinding halt, proving that even Nino Espirito Santo🧔🏽♂️✝️ isn't invincible on the pitch.";
  assert.strictEqual(ctx.validateRecapOutcome(bad2, out2).valid, false);

  const match3 = {
    type: 'Standard',
    teams: [
      { teamName: "Ballon d’Gor 🏆", score: 6, players: [] },
      { teamName: 'Gus is Captain', score: 3, players: [] }
    ]
  };
  const out3 = ctx.buildMatchOutcomeContext(match3, null, x => x);
  assert.strictEqual(ctx.validateRecapOutcome("Ballon d'Gor fell to Gus is Captain.", out3).valid, false);
  assert.strictEqual(ctx.validateRecapOutcome("Gus is Captain fell to Ballon d'Gor.", out3).valid, true);
});

/* 3. Passive reversals, "humble", and single-team attribution */
check('catches passive voice reversals, humble phrasing, and single-team attribution', () => {
  const match = {
    type: 'Standard',
    teams: [
      { teamName: 'La Manu de Dios 🖖', score: 4, players: [] },
      { teamName: 'Marco Polo 👕', score: 6, players: [] }
    ]
  };
  const out = ctx.buildMatchOutcomeContext(match, null, x => x);
  assert.strictEqual(ctx.validateRecapOutcome('La Manu de Dios finally navigated the pitch to humble Marco Polo.', out).valid, false);
  assert.strictEqual(ctx.validateRecapOutcome('La Manu de Dios celebrated a win tonight.', out).valid, false);
  assert.strictEqual(ctx.validateRecapOutcome('Marco Polo suffered a defeat tonight.', out).valid, false);
  assert.strictEqual(ctx.validateRecapOutcome('Marco Polo defeated La Manu de Dios in a lively clash.', out).valid, true);
});

/* 4. Draw matches */
check('flags draw recaps that falsely claim a winner and allows neutral draw phrasing', () => {
  const drawMatch = {
    type: 'Standard',
    teams: [
      { teamName: 'Totally Naked FC', score: 5, players: ['hector'] },
      { teamName: 'Spaanse zigeuner', score: 5, players: [] }
    ]
  };
  const out = ctx.buildMatchOutcomeContext(drawMatch, { type: 'streak_broken', playerName: 'Hector' }, x => x);
  assert.strictEqual(out.isDraw, true);
  assert.ok(out.promptBlock.includes('DRAW'));
  assert.strictEqual(ctx.validateRecapOutcome('Totally Naked FC triumphed over Spaanse zigeuner.', out).valid, false);
  assert.strictEqual(ctx.validateRecapOutcome('Spaanse zigeuner won in thrilling fashion.', out).valid, false);
  assert.strictEqual(ctx.validateRecapOutcome("Hector's three-game winning streak ended following the clash between Totally Naked FC and Spaanse zigeuner.", out).valid, true);
});

/* 5. parseRecapResponse preserves team names containing "." or "?" */
check('parseRecapResponse does not truncate mid-team-name on abbreviations or question marks', () => {
  const cfJson = JSON.stringify({
    recap: 'In a frantic, high-scoring spectacle, C.F. Estrela da Antradora defeated Big Sam boys.'
  });
  assert.strictEqual(
    ctx.parseRecapResponse(cfJson, ['Big Sam boys', 'C.F. Estrela da Antradora']),
    'In a frantic, high-scoring spectacle, C.F. Estrela da Antradora defeated Big Sam boys.'
  );

  const qJson = JSON.stringify({
    recap: 'After four losses to Marco, Can Jure Mark a goal?⚽ finally defeated Tutankdamoun 🔱. Extra second sentence.'
  });
  assert.strictEqual(
    ctx.parseRecapResponse(qJson, ['Can Jure Mark a goal?⚽', 'Tutankdamoun 🔱']),
    'After four losses to Marco, Can Jure Mark a goal?⚽ finally defeated Tutankdamoun 🔱.'
  );
});

/* 6. computeMatchAngles enriches player-level facts with team names & accurate nemesis phrasing */
check('computeMatchAngles embeds team names and accurate prior-win phrasing in facts', () => {
  const names = { mark: 'Mark', can: 'Can', p3: 'Jure', p4: 'Sam' };
  const makeStd = (id, daysAgo, sA, sB, teamA = 'Winners FC', teamB = 'Losers FC') => ({
    id,
    type: 'Standard',
    location: 'Sporthal Calvijn',
    date: new Date(Date.now() - daysAgo * 86400000).toISOString(),
    teams: [
      { teamName: teamA, score: sA, players: ['mark', 'p3'] },
      { teamName: teamB, score: sB, players: ['can', 'p4'] }
    ]
  });

  // 1 prior win, then 4 losses, then Mark wins in Ballon d'Gor vs Gus is Captain
  const matches = [
    makeStd('m0', 40, 5, 2),
    makeStd('m1', 30, 2, 5),
    makeStd('m2', 25, 2, 5),
    makeStd('m3', 20, 2, 5),
    makeStd('m4', 15, 2, 5),
    {
      id: 'm5',
      type: 'Standard',
      location: 'Sporthal Calvijn',
      date: new Date(Date.now() - 5 * 86400000).toISOString(),
      teams: [
        { teamName: 'Gus is Captain', score: 3, players: ['can', 'p4'] },
        { teamName: "Ballon d'Gor", score: 6, players: ['mark', 'p3'] }
      ]
    }
  ];

  const res = ctx.computeMatchAngles(matches, 'm5', id => names[id] || id);
  const nem = res.allCandidates.find(c => c.type === 'nemesis_broken' && c.winnerName === 'Mark' && c.loserName === 'Can');
  assert.ok(nem, 'expected nemesis_broken candidate for Mark over Can');
  assert.strictEqual(nem.winnerTeamName, "Ballon d'Gor");
  assert.strictEqual(nem.loserTeamName, 'Gus is Captain');
  assert.ok(nem.facts.includes("Ballon d'Gor"), 'facts should name winning team');
  assert.ok(nem.facts.includes('Gus is Captain'), 'facts should name losing team');
  assert.ok(nem.facts.includes('snapped a 4-game losing streak'), 'should not claim first victory when prior win exists');
});

if (failures > 0) {
  process.exitCode = 1;
} else {
  console.log('recap-outcome: all checks passed');
}
