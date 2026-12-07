#!/usr/bin/env node
/**
 * Read-only audit of stored match recaps against actual match outcomes.
 *
 * Uses the exact same zero-credential public Firestore REST API as
 * scripts/export-public.js (or --in <backup.json> for offline inspection),
 * and extracts the outcome validator directly from functions/index.js.
 *
 * Usage:
 *   node scripts/audit-recaps.js
 *   node scripts/audit-recaps.js --in backups/backup-2026-08-21T07-33-08.json
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PROJECT_ID = 'elderly-support-league';
const API_KEY = 'AIzaSyA7_V8m4sKxU-gGffeV3Uoa-deDieeu9rc'; // public by design
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i !== -1 && argv[i + 1] ? argv[i + 1] : fallback;
};

/* ---------- Extract validator & angle engine from functions/index.js ---------- */

function loadFunctionsRecapHelpers() {
  const fnSrc = fs.readFileSync(path.join(__dirname, '..', 'functions', 'index.js'), 'utf8').replace(/\r\n/g, '\n');
  const grab = (name) => {
    const start = fnSrc.indexOf(`\nfunction ${name}(`);
    if (start < 0) throw new Error(`functions/index.js missing function ${name}`);
    const end = fnSrc.indexOf('\n}\n', start);
    if (end < 0) throw new Error(`functions/index.js unclosed function ${name}`);
    return fnSrc.slice(start + 1, end + 2);
  };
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
    grab('validateRecapOutcome')
  ].join('\n\n'), ctx);
  return ctx;
}

/* ---------- Public Firestore REST decoding ---------- */

function decode(value) {
  if (value === null || value === undefined) return null;
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('timestampValue' in value) return value.timestampValue;
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decode);
  if ('mapValue' in value) return decodeFields(value.mapValue.fields || {});
  return null;
}

function decodeFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields)) out[k] = decode(v);
  return out;
}

async function fetchCollection(name) {
  const docs = [];
  let pageToken = null;
  do {
    const url = new URL(`${BASE}/${name}`);
    url.searchParams.set('key', API_KEY);
    url.searchParams.set('pageSize', '300');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const res = await fetch(url);
    if (!res.ok) {
      throw new Error(`GET ${name} failed: ${res.status} ${res.statusText}`);
    }
    const json = await res.json();
    for (const d of json.documents || []) {
      docs.push({ id: d.name.split('/').pop(), ...decodeFields(d.fields || {}) });
    }
    pageToken = json.nextPageToken || null;
  } while (pageToken);
  return docs;
}

function formatOutcomeSummary(m, outcome) {
  const teams = Array.isArray(m.teams) ? m.teams : [];
  if (m.type === 'Standard' && teams.length >= 2) {
    const tA = teams[0], tB = teams[1];
    const scoreStr = `${tA.teamName || 'Team A'} ${tA.score ?? 0}-${tB.score ?? 0} ${tB.teamName || 'Team B'}`;
    if (outcome.isDraw) return `DRAW (${scoreStr})`;
    return `WIN: ${outcome.winnerTeamName} over ${outcome.loserTeamName} (${scoreStr})`;
  }
  if (m.type === 'Tournament' && teams.length >= 3) {
    return `TOURNAMENT WIN: ${outcome.winnerTeamName}`;
  }
  return m.type || 'Unknown';
}

function auditMatches(matches, players, helpers) {
  const nameMap = new Map();
  for (const p of players) {
    nameMap.set(p.id, p.displayName || p.id);
  }
  const getName = (id) => nameMap.get(id) || id;

  const sorted = [...matches].sort((a, b) => helpers.getMatchTime(b) - helpers.getMatchTime(a));
  const withRecaps = sorted.filter(m => typeof m.recap === 'string' && m.recap.trim().length > 0);
  const flagged = [];

  for (const m of withRecaps) {
    let topAngle = m.recapAngle ? { type: m.recapAngle } : null;
    if (m.recapAngle === 'nemesis_broken') {
      const angleRes = helpers.computeMatchAngles(matches, m.id, getName);
      if (angleRes && angleRes.topAngle) topAngle = angleRes.topAngle;
    }
    const outcome = helpers.buildMatchOutcomeContext(m, topAngle, getName);
    const check = helpers.validateRecapOutcome(m.recap, outcome, topAngle);
    if (!check.valid) {
      const dt = helpers.getMatchDate(m);
      flagged.push({
        id: m.id,
        date: isNaN(dt.getTime()) ? 'unknown' : dt.toISOString().slice(0, 10),
        angle: m.recapAngle || 'unknown',
        actual: formatOutcomeSummary(m, outcome),
        recap: m.recap,
        reason: check.reason
      });
    }
  }

  return {
    totalMatches: matches.length,
    matchesWithRecaps: withRecaps.length,
    flagged
  };
}

function normalizeBackupList(objOrArr) {
  const rawList = Array.isArray(objOrArr)
    ? objOrArr
    : Object.entries(objOrArr || {}).map(([id, data]) => ({ id, ...(data || {}) }));
  return rawList.map((doc) => {
    const out = (doc && doc.data && typeof doc.data === 'object')
      ? { id: doc.id, ...doc.data }
      : { ...(doc || {}) };
    if (out.date && typeof out.date === 'object' && out.date.__type === 'timestamp' && typeof out.date.value === 'string') {
      out.date = out.date.value;
    }
    return out;
  });
}

module.exports = { auditMatches, loadFunctionsRecapHelpers, normalizeBackupList };

if (require.main === module) {
  (async () => {
    const inFile = flag('in', null);
    try {
      const helpers = loadFunctionsRecapHelpers();
      let matches;
      let players;

      if (inFile) {
        const raw = JSON.parse(fs.readFileSync(path.resolve(inFile), 'utf8'));
        const col = raw.collections || raw;
        matches = normalizeBackupList(col.matches_v2 || col.matches || []);
        players = normalizeBackupList(col.players_v2 || col.players || []);
      } else {
        process.stdout.write('Fetching matches_v2 and players_v2 (read-only public REST) ... ');
        [matches, players] = await Promise.all([
          fetchCollection('matches_v2'),
          fetchCollection('players_v2')
        ]);
        console.log(`${matches.length} matches, ${players.length} players`);
      }

      const report = auditMatches(matches, players, helpers);
      console.log(`\nMatches audited: ${report.totalMatches} total, ${report.matchesWithRecaps} with recaps`);
      console.log(`Flagged recaps:  ${report.flagged.length}\n`);

      if (report.flagged.length === 0) {
        console.log('No contradictory recaps found.');
        return;
      }

      report.flagged.forEach((item, idx) => {
        console.log(`${idx + 1}. [${item.date}] ${item.id} (${item.angle})`);
        console.log(`   Actual: ${item.actual}`);
        console.log(`   Recap:  "${item.recap}"`);
        console.log(`   Reason: ${item.reason}\n`);
      });
    } catch (err) {
      console.error('Audit failed:', err.message);
      process.exitCode = 1;
    }
  })();
}
