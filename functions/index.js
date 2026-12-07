const functions = require('firebase-functions');
const admin = require('firebase-admin');

admin.initializeApp();
const db = admin.firestore();

// TWO TIERS — mirrors firestore.rules. This list IS the permission model;
// there is no role system.
const OWNER_EMAIL = 'can.ozturk1907@gmail.com';
const ORGANIZER_EMAILS = [
  OWNER_EMAIL,
  'elderly.group.futsal@gmail.com'
];

// Retained: existing call sites read as "owner only".
const ADMIN_EMAIL = OWNER_EMAIL;

// Ordered by preference. Free-tier eligibility changes without notice —
// each entry is tried in order until one succeeds.
const MODEL_FALLBACK_CHAIN = [
  'gemini-3.5-flash',       // primary: free tier as of mid-2026
  'gemini-3.1-flash-lite',  // free tier, higher RPM, lower capability
  'gemini-2.5-flash',       // long-standing free tier workhorse
  'gemini-2.5-flash-lite',  // last resort
];
exports.MODEL_FALLBACK_CHAIN = MODEL_FALLBACK_CHAIN;

// Explicit paid models list — must never be in MODEL_FALLBACK_CHAIN
const KNOWN_PAID_MODELS = [
  'gemini-3.6-flash',
  'gemini-3.7-flash',
  'gemini-1.5-pro',
  'gemini-2.0-pro',
  'gemini-2.5-pro',
  'gemini-3.0-pro',
  'gemini-3.5-pro',
  'gemini-3.7-pro'
];
exports.KNOWN_PAID_MODELS = KNOWN_PAID_MODELS;

function isPaidModel(modelId) {
  if (!modelId) return false;
  const id = String(modelId).toLowerCase().trim();
  if (KNOWN_PAID_MODELS.some(p => id === p || id.endsWith('/' + p))) return true;
  if (id.includes('-pro') || id.includes('pro-') || id.includes('ultra') || id.includes('advanced')) return true;
  if (id === 'gemini-3.6-flash' || id === 'gemini-3.7-flash') return true;
  return false;
}
exports.isPaidModel = isPaidModel;

function callerEmail(context) {
  return (context && context.auth && context.auth.token && context.auth.token.email)
    ? String(context.auth.token.email).toLowerCase()
    : null;
}

/** Owner only: the Gemini key and model (billing), and roast safety settings. */
function assertAdmin(context) {
  if (callerEmail(context) !== OWNER_EMAIL.toLowerCase()) {
    throw new functions.https.HttpsError('permission-denied', 'Owner access required.');
  }
}

/** Owner or a trusted organizer: everything needed to run the league. */
function assertOrganizer(context) {
  const email = callerEmail(context);
  if (!email || !ORGANIZER_EMAILS.some(e => e.toLowerCase() === email)) {
    throw new functions.https.HttpsError('permission-denied', 'Organizer access required.');
  }
}

function parseJsonObject(rawText) {
  const cleaned = String(rawText || '').replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
  const first = cleaned.search(/[[{]/);
  const last = Math.max(cleaned.lastIndexOf('}'), cleaned.lastIndexOf(']'));
  const slice = (first >= 0 && last > first) ? cleaned.slice(first, last + 1) : cleaned;
  return JSON.parse(slice);
}

/**
 * Core model execution engine with strict error-discriminated fallback chain.
 *
 * Fallback triggers: 404 (model not found), 403 on model, 400 (unsupported parameters / deprecated).
 * DO NOT fallback on: 429 (rate limit), missing/invalid API key, network timeout, safety blocks.
 */
async function callGeminiWithFallback(apiKey, prompt, preferredModel, responseMimeType = 'application/json') {
  const candidates = [];
  if (preferredModel && typeof preferredModel === 'string' && preferredModel.trim()) {
    candidates.push(preferredModel.trim());
  }
  for (const m of MODEL_FALLBACK_CHAIN) {
    if (!candidates.includes(m)) {
      candidates.push(m);
    }
  }

  const attempts = [];
  let lastUsedModel = null;
  let fellBackFrom = null;

  for (let i = 0; i < candidates.length; i++) {
    const candidateModel = candidates[i];
    const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(candidateModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const generationConfig = responseMimeType ? { responseMimeType } : {};

    let res;
    try {
      res = await fetch(geminiUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig
        })
      });
    } catch (netErr) {
      throw new functions.https.HttpsError('unavailable', `Network error contacting Gemini API: ${netErr.message}`);
    }

    if (res.ok) {
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (!text) {
        const blockReason = data?.candidates?.[0]?.finishReason || 'empty response';
        throw new functions.https.HttpsError('internal', `Gemini returned empty response (${blockReason}).`);
      }

      lastUsedModel = candidateModel;
      if (preferredModel && candidateModel !== preferredModel) {
        fellBackFrom = preferredModel;
      }

      try {
        await db.collection('config').doc('gemini_meta').set({
          lastUsedModel: candidateModel,
          lastFallbackFrom: fellBackFrom || null,
          lastCallTimestamp: admin.firestore.FieldValue.serverTimestamp()
        }, { merge: true });
      } catch (metaErr) {
        console.warn('Failed to update gemini_meta lastUsedModel:', metaErr.message);
      }

      return {
        text,
        modelUsed: candidateModel,
        fellBackFrom,
        attempts
      };
    }

    const status = res.status;
    const errBody = await res.text();
    const errLower = errBody.toLowerCase();

    // 1. Rate Limit (429): DO NOT WALK CHAIN
    if (status === 429) {
      throw new functions.https.HttpsError(
        'resource-exhausted',
        `Gemini rate limit reached on model "${candidateModel}" (HTTP 429). Please wait a moment and try again.`
      );
    }

    // 2. Invalid API Key: DO NOT WALK CHAIN (across 400/401/403)
    if (
      status === 401 ||
      ((status === 400 || status === 403) && (errLower.includes('api_key_invalid') || errLower.includes('api key not valid')))
    ) {
      throw new functions.https.HttpsError(
        'unauthenticated',
        'Gemini API key is invalid or rejected by Google AI Studio. Please re-enter your API key in Settings.'
      );
    }

    // 3. Model-level failures: 404 (not found), 403 (model-specific permissions), 400 (deprecated / parameter reject)
    const isModelError = status === 404 || status === 403 || status === 400 || (status >= 500 && status < 600);
    if (isModelError) {
      attempts.push({ model: candidateModel, status, reason: errBody.slice(0, 300) });
      console.warn(`Gemini model "${candidateModel}" failed with HTTP ${status} (falling back): ${errBody.slice(0, 200)}`);
      continue;
    }

    attempts.push({ model: candidateModel, status, reason: errBody.slice(0, 300) });
    throw new functions.https.HttpsError('internal', `Gemini API error (${status}) on model "${candidateModel}": ${errBody}`);
  }

  const failureSummary = attempts.map(a => `[${a.model}: HTTP ${a.status}]`).join(', ');
  throw new functions.https.HttpsError(
    'failed-precondition',
    `All Gemini models in fallback chain failed (${failureSummary}). Please check Google AI Studio service status or update settings.`
  );
}
exports.callGeminiWithFallback = callGeminiWithFallback;

/** 1. Set Gemini API Key */
exports.setGeminiKey = functions.https.onCall(async (data, context) => {
  assertAdmin(context);

  const apiKey = (data && data.apiKey ? String(data.apiKey).trim() : '');
  if (!apiKey || apiKey.length < 10) {
    throw new functions.https.HttpsError('invalid-argument', 'Valid Gemini API key is required.');
  }

  const testUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
  let testRes;
  try {
    testRes = await fetch(testUrl);
  } catch (err) {
    throw new functions.https.HttpsError('unavailable', `Network error validating key with Google AI Studio: ${err.message}`);
  }

  if (!testRes.ok) {
    let errMessage = 'Invalid API key.';
    if (testRes.status === 400 || testRes.status === 403 || testRes.status === 401) {
      errMessage = 'Google AI Studio rejected this API key. Please check the key and try again.';
    } else if (testRes.status === 429) {
      errMessage = 'Quota / rate limit reached on Google AI Studio. Please try again shortly.';
    }
    throw new functions.https.HttpsError('invalid-argument', errMessage);
  }

  const last4 = apiKey.slice(-4);
  const now = admin.firestore.FieldValue.serverTimestamp();

  await db.collection('config').doc('gemini').set({
    apiKey: apiKey,
    updatedAt: now,
    updatedBy: ADMIN_EMAIL
  });

  const metaDoc = await db.collection('config').doc('gemini_meta').get();
  const existingModel = metaDoc.exists ? metaDoc.data().selectedModel : null;

  await db.collection('config').doc('gemini_meta').set({
    last4: last4,
    updatedAt: now,
    selectedModel: existingModel || MODEL_FALLBACK_CHAIN[0]
  }, { merge: true });

  return { ok: true, last4: last4 };
});

/** 2. Test Gemini Connection & Fetch Filtered Available Models */
exports.testGeminiConnection = functions.https.onCall(async (data, context) => {
  assertAdmin(context);

  const keyDoc = await db.collection('config').doc('gemini').get();
  if (!keyDoc.exists || !keyDoc.data().apiKey) {
    throw new functions.https.HttpsError('not-found', 'No Gemini API key stored in settings. Please add an API key first.');
  }

  const apiKey = keyDoc.data().apiKey;
  const startTime = Date.now();
  const testUrl = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;

  let res;
  try {
    res = await fetch(testUrl);
  } catch (err) {
    throw new functions.https.HttpsError('unavailable', `Connection failed: ${err.message}`);
  }

  if (!res.ok) {
    let msg = `Gemini API error (${res.status}): ${res.statusText}`;
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      msg = 'API key rejected by Google AI Studio (401/403). Please re-enter your API key.';
    } else if (res.status === 429) {
      msg = 'Quota exhausted / rate limit (429) on Google AI Studio. Please wait a moment.';
    }
    throw new functions.https.HttpsError('unavailable', msg);
  }

  const json = await res.json();
  const rawModels = json.models || [];
  
  const excludedKeywords = ['embedding', 'aqa', 'imagen', 'banana', 'lyria', 'tts', 'audio', 'robotics', 'computer'];
  const models = rawModels
    .filter(m => {
      const methods = m.supportedGenerationMethods || [];
      const id = (m.name || '').toLowerCase();
      if (!methods.includes('generateContent')) return false;
      if (excludedKeywords.some(kw => id.includes(kw))) return false;
      return true;
    })
    .map(m => {
      const id = m.name.replace(/^models\//, '');
      return {
        id,
        displayName: m.displayName || id,
        inputTokenLimit: m.inputTokenLimit || 0,
        isPaid: isPaidModel(id)
      };
    });

  const metaDoc = await db.collection('config').doc('gemini_meta').get();
  const preferredModel = (metaDoc.exists && metaDoc.data().selectedModel) ? metaDoc.data().selectedModel : MODEL_FALLBACK_CHAIN[0];

  let probeResult;
  try {
    probeResult = await callGeminiWithFallback(apiKey, 'Return JSON: {"status":"ok"}', preferredModel);
  } catch (probeErr) {
    throw new functions.https.HttpsError('unavailable', `Model test failed: ${probeErr.message}`);
  }

  const latencyMs = Date.now() - startTime;

  return {
    ok: true,
    latencyMs,
    models,
    testedModel: probeResult.modelUsed,
    fellBackFrom: probeResult.fellBackFrom || null
  };
});

/** 3. Set Selected Gemini Model */
exports.setGeminiModel = functions.https.onCall(async (data, context) => {
  assertAdmin(context);

  const modelId = data && data.modelId ? String(data.modelId).trim() : '';
  if (!modelId) {
    throw new functions.https.HttpsError('invalid-argument', 'Model ID is required.');
  }

  await db.collection('config').doc('gemini_meta').set({
    selectedModel: modelId,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  }, { merge: true });

  return { ok: true, selectedModel: modelId };
});

/** 4. AI Magic Lineup Parser */
// 120s: a full-roster prompt on a thinking model can outlast the 60s default
exports.parseLineup = functions.runWith({ timeoutSeconds: 120 }).https.onCall(async (data, context) => {
  assertOrganizer(context);

  const rawText = data && data.rawText ? String(data.rawText).trim() : '';
  if (!rawText) {
    throw new functions.https.HttpsError('invalid-argument', 'Lineup message text is empty.');
  }

  if (rawText.length > 5000) {
    throw new functions.https.HttpsError('invalid-argument', 'Message exceeds 5,000 characters limit.');
  }

  const keyDoc = await db.collection('config').doc('gemini').get();
  if (!keyDoc.exists || !keyDoc.data().apiKey) {
    throw new functions.https.HttpsError('failed-precondition', 'Gemini API key is not configured. Please add an API key in Admin Settings.');
  }
  const apiKey = keyDoc.data().apiKey;

  const metaDoc = await db.collection('config').doc('gemini_meta').get();
  const selectedModel = (metaDoc.exists && metaDoc.data().selectedModel) ? metaDoc.data().selectedModel : MODEL_FALLBACK_CHAIN[0];

  const [playersSnap, locationsSnap] = await Promise.all([
    db.collection('players_v2').get(),
    db.collection('locations').get()
  ]);
  const knownPlayersMap = new Map();
  const rosterContext = [];

  playersSnap.forEach(doc => {
    const pData = doc.data();
    const id = doc.id;
    const displayName = pData.displayName || id;
    const aliases = Array.isArray(pData.aliases) ? pData.aliases : [displayName.toLowerCase()];
    knownPlayersMap.set(id, { id, displayName, aliases });
    if (pData.active !== false) {
      rosterContext.push({ id, displayName, aliases });
    }
  });

  const knownVenues = new Set([
    'Sporthal ROC Europaboulevard',
    'Sporthal Calvijn',
    'Sportgebouw Bibian Mentel',
    'Sporthallen Zuid',
    'Zeeburgereiland - Outdoor'
  ]);
  locationsSnap.forEach(doc => {
    const d = doc.data();
    const vName = (d && d.name) ? String(d.name).trim() : doc.id;
    if (vName) knownVenues.add(vName);
  });

  const prompt = `You are an expert football match lineup parser for the Elderly Support League in Amsterdam.
Parse the following raw match announcement / WhatsApp lineup message into strict JSON.

AUTHORITATIVE PLAYER REGISTRY:
${JSON.stringify(rosterContext)}

PARSING INSTRUCTIONS & EXAMPLES:
1. "matchType": "Standard" (2 teams, goals scored) or "Tournament" (3 teams, ranked 1st/2nd/3rd with 3/1/0 points).
2. "date": Extract match date in YYYY-MM-DD format if mentioned, otherwise null.
3. "venue": Extract match location if mentioned (one of: ${Array.from(knownVenues).map(v => JSON.stringify(v)).join(', ')}), otherwise null.
4. "teams": Array of team objects with:
   - "name": Clean team name (remove color mentions like "in 🔴:", "in 🔵:", "in 🟡:", "(red)", "[blue]", "in yellow", "team red", etc., trailing colons). E.g. "The Fifantinos 🤑 in 🔴:" -> "The Fifantinos 🤑", "Neymark Senior 🇸🇦👴 in 🔴:" -> "Neymark Senior 🇸🇦👴".
   - "color": "red" | "blue" | "yellow" | null.
     CRITICAL: Use your AI reasoning to detect the team color from ANY format:
     * Color emojis: 🔴, 🟥, 🛑, ❤️, 🍎, 🌹, 🚨, 🔻, 🔺, 🩸, 🍷, 🌶️, 🥊, 🍒, ♦️, 🎈, 🚩 (RED); 🔵, 🟦, 💙, 🔹, 🔷, 🐬, 🌊, 🫐, 👖, 🥶, 🧊, 🧢, 🌐 (BLUE); 🟡, 🟨, 💛, ☀️, ⭐, 🌟, 🍌, 🍋, 🧀, 🐣, 🐥, 🌻, 🔸, 🔶, 🌕, 👑, ⚡, 🎗️ (YELLOW).
     * Color words in any language: "in red", "the reds", "red team", "rood", "rode", "rojo", "rouge", "vermelho", "in blue", "the blues", "blue team", "blauw", "blauwe", "azul", "bleu", "in yellow", "the yellows", "yellow team", "geel", "gele", "amarillo", "jaune", "amarelo".
     * Any wrapper format: "(red)", "[blue]", "{yellow}", "in: 🔴", "- Red -", etc.
     * In a 3-team tournament, if colors are distinguishable, map each squad to its corresponding color ("red", "blue", or "yellow").
   - "score": integer goals scored for Standard match, otherwise null.
   - "rank": 1, 2, or 3 for Tournament match, otherwise null.
   - "players": Array of player objects:
     - "rawName": cleaned player name (strip role tags like "(Ref)", "(GK)", "(c)"). E.g. "Patrick (Ref)" -> "Patrick".
     - "playerId": exact matching "id" from the Authoritative Player Registry if confident, otherwise null. NEVER invent player IDs.
     - "confidence": number from 0.0 to 1.0 (1.0 = exact hit in registry/aliases, 0.95 = clear initial/nickname match, 0.0 = unknown).
5. PLAYER NICKNAME & INITIAL RULES:
   - "Antra" -> antraniek
   - "Gus" -> gustavo
   - "Dani G" or "Daniel G" -> daniel_gomez
   - "Dani M" or "Daniel M" -> daniel_muller
   - "Javi F" -> javi_farres
   - "Javi B" / "Javi Garcia" / "Javi Garcia Bernardo" -> javi_bernardo
   - "Anderson B" -> anderson_brazil
   - "Alex Chavista" / "Alex Venezuela" -> alex_chavista
   - "Gui" / "Guillermo" -> guille
   - "Pat" -> patrick
   - Suffixes like "(R)", "(Ref)", "(Referee)", "(GK)", "(Keeper)", "(c)", "(Captain)" are roles and MUST be removed from rawName.
6. SEPARATORS & VS LINES:
   - Standalone lines containing "Vs", "VS", "vs.", "versus", or "/" are team separators and NOT team names or players.
7. SCORE & OUTCOME RULES:
   - Natural language outcomes like "red team won 3-2" or "Fifantinos won 3-2" mean the red/winning team scored 3 goals, and the other team scored 2 goals. Assign scores to respective teams accordingly.
8. "unparsed": Array of raw lines from the input that could not be parsed as team headers, scores, or players.
9. FORMAT VARIES EVERY WEEK — work from meaning, not layout:
   - The team name and its players may be on one line or on separate lines; blank lines carry no meaning.
   - WhatsApp *bold* / _italic_ markers are formatting: strip the * and _ characters from names.
   - Emojis next to a team name are part of the name unless they are a color marker; e.g. "*Ejackulators* 💦🥵 Can, Jack 🔵 (blue shirts)" -> name "Ejackulators 💦🥵", color "blue", players Can, Jack.
   - "(blue shirts)", "in blue", "wearing yellow" etc. set the team color and are not part of the name or a player.
10. Return ONE JSON object (not an array) with keys matchType, date, venue, teams, unparsed.

RAW INPUT:
"""
${rawText}
"""
`;

  const geminiRes = await callGeminiWithFallback(apiKey, prompt, selectedModel);
  const rawOutputText = geminiRes.text;

  let parsed;
  try {
    // Tolerate code fences or chatter around the JSON: take the outermost {...}
    const cleanedText = rawOutputText.replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
    const first = cleanedText.search(/[[{]/);
    const last = Math.max(cleanedText.lastIndexOf('}'), cleanedText.lastIndexOf(']'));
    parsed = JSON.parse(first >= 0 && last > first ? cleanedText.slice(first, last + 1) : cleanedText);
    if (Array.isArray(parsed)) parsed = parsed.find(x => x && Array.isArray(x.teams)) || { teams: parsed };
  } catch (parseErr) {
    throw new functions.https.HttpsError('internal', `Failed to parse AI output as JSON (${geminiRes.modelUsed}): ${parseErr.message}. Output started: ${rawOutputText.slice(0, 120)}`);
  }

  const validatedTeams = [];
  for (const t of (parsed.teams || [])) {
    const validatedPlayers = [];
    for (const rawP of (t.players || [])) {
      const p = typeof rawP === 'string' ? { rawName: rawP, playerId: null, confidence: 0.5 } : (rawP || {});
      let rawName = String(p.rawName || '').replace(/\s*\((?:r|ref|referee|gk|keeper|c|captain|sub)\)/gi, '').trim();
      let pId = p.playerId;
      let conf = typeof p.confidence === 'number' ? p.confidence : 0.5;

      if (pId && !knownPlayersMap.has(pId)) {
        pId = null;
        conf = 0.4;
      }

      validatedPlayers.push({
        rawName: rawName || p.rawName || '',
        playerId: pId,
        confidence: conf
      });
    }

    let teamColor = null;
    if (t.color) {
      const s = String(t.color).toLowerCase().trim();
      if (/red|rood|rode|rojo|roja|rouge|vermelho|🔴|🟥|🛑|❤️|🍎|🌹|🚨|🔻|🔺|🩸|🍷|🌶️|🥊|🍒|♦️|🎈|🚩/i.test(s)) teamColor = 'red';
      else if (/blue|blauw|blauwe|azul|bleu|🔵|🟦|💙|🔹|🔷|🐬|🌊|🫐|👖|🥶|🧊|🧢|🌐/i.test(s)) teamColor = 'blue';
      else if (/yellow|geel|gele|amarillo|amarilla|jaune|amarelo|🟡|🟨|💛|☀️|⭐|🌟|🍌|🍋|🧀|🐣|🐥|🌻|🔸|🔶|🌕|👑|⚡|🎗️/i.test(s)) teamColor = 'yellow';
    }

    validatedTeams.push({
      name: t.name || null,
      color: teamColor,
      score: typeof t.score === 'number' ? t.score : null,
      rank: typeof t.rank === 'number' ? t.rank : null,
      players: validatedPlayers
    });
  }

  return {
    matchType: parsed.matchType === 'Tournament' ? 'Tournament' : 'Standard',
    date: parsed.date || null,
    venue: parsed.venue || null,
    teams: validatedTeams,
    unparsed: Array.isArray(parsed.unparsed) ? parsed.unparsed : [],
    modelUsed: geminiRes.modelUsed,
    fellBackFrom: geminiRes.fellBackFrom || null
  };
});

const STARTING_ELO = 1200;
const K_STANDARD_REG = 32;
const K_STANDARD_NEW = 48;
const K_TOURN_REG = 16;
const K_TOURN_NEW = 24;
const MIN_GAMES_RANKED_ELO = 10;
const MIN_GAMES_PAIR = 3;
const RECAP_SILENCE_THRESHOLD = 65;

function getMatchTime(m) {
  if (!m || !m.date) return 0;
  if (typeof m.date === 'number') return m.date;
  if (m.date.value) {
    const t = new Date(m.date.value).getTime();
    if (!isNaN(t)) return t;
  }
  if (typeof m.date.toMillis === 'function') {
    try { return m.date.toMillis(); } catch (e) {}
  }
  if (typeof m.date.toDate === 'function') {
    try { return m.date.toDate().getTime(); } catch (e) {}
  }
  if (typeof m.date._seconds === 'number') {
    return m.date._seconds * 1000 + Math.round((m.date._nanoseconds || 0) / 1000000);
  }
  if (typeof m.date.seconds === 'number') {
    return m.date.seconds * 1000 + Math.round((m.date.nanoseconds || 0) / 1000000);
  }
  const t = new Date(m.date).getTime();
  return isNaN(t) ? 0 : t;
}

function getMatchDate(m) {
  const ms = getMatchTime(m);
  return new Date(ms);
}

function computeExpectedScore(rA, rB) {
  return 1 / (1 + Math.pow(10, (rB - rA) / 400));
}

function computeEloRatings(matchList) {
  const sorted = [...matchList].sort((a, b) => {
    const tA = getMatchTime(a);
    const tB = getMatchTime(b);
    if (tA !== tB) return tA - tB;
    return (a.id || '').localeCompare(b.id || '');
  });

  const ratings = {};
  const matchCounts = {};

  const getRating = (p) => ratings[p] !== undefined ? ratings[p] : STARTING_ELO;
  const getCount = (p) => matchCounts[p] !== undefined ? matchCounts[p] : 0;

  for (const m of sorted) {
    if (!m.teams || m.teams.length < 2) continue;

    if (m.type === 'Standard') {
      const tA = m.teams[0], tB = m.teams[1];
      const pA = tA.players || [], pB = tB.players || [];
      const avgA = pA.length ? (pA.reduce((sum, p) => sum + getRating(p), 0) / pA.length) : STARTING_ELO;
      const avgB = pB.length ? (pB.reduce((sum, p) => sum + getRating(p), 0) / pB.length) : STARTING_ELO;
      const expA = computeExpectedScore(avgA, avgB);
      const expB = 1 - expA;
      let actA = 0.5, actB = 0.5;
      const sA = tA.score || 0, sB = tB.score || 0;
      if (sA > sB) { actA = 1; actB = 0; }
      else if (sB > sA) { actA = 0; actB = 1; }

      for (const p of pA) {
        const k = getCount(p) < 10 ? K_STANDARD_NEW : K_STANDARD_REG;
        ratings[p] = getRating(p) + k * (actA - expA);
        matchCounts[p] = getCount(p) + 1;
      }
      for (const p of pB) {
        const k = getCount(p) < 10 ? K_STANDARD_NEW : K_STANDARD_REG;
        ratings[p] = getRating(p) + k * (actB - expB);
        matchCounts[p] = getCount(p) + 1;
      }
    } else if (m.type === 'Tournament' && m.teams.length >= 3) {
      const r1 = m.teams.find(t => t.rank === 1) || m.teams[0];
      const r2 = m.teams.find(t => t.rank === 2) || m.teams[1];
      const r3 = m.teams.find(t => t.rank === 3) || m.teams[2];

      const p1 = r1.players || [], p2 = r2.players || [], p3 = r3.players || [];
      const avg1 = p1.length ? (p1.reduce((sum, p) => sum + getRating(p), 0) / p1.length) : STARTING_ELO;
      const avg2 = p2.length ? (p2.reduce((sum, p) => sum + getRating(p), 0) / p2.length) : STARTING_ELO;
      const avg3 = p3.length ? (p3.reduce((sum, p) => sum + getRating(p), 0) / p3.length) : STARTING_ELO;

      const pairs = [
        { teamA: p1, teamB: p2, avgA: avg1, avgB: avg2, actA: 1, actB: 0 },
        { teamA: p1, teamB: p3, avgA: avg1, avgB: avg3, actA: 1, actB: 0 },
        { teamA: p2, teamB: p3, avgA: avg2, avgB: avg3, actA: 1, actB: 0 }
      ];

      const deltas = {};
      for (const { teamA, teamB, avgA, avgB, actA, actB } of pairs) {
        const expA = computeExpectedScore(avgA, avgB);
        const expB = 1 - expA;
        for (const p of teamA) {
          const k = getCount(p) < 10 ? K_TOURN_NEW : K_TOURN_REG;
          deltas[p] = (deltas[p] || 0) + k * (actA - expA);
        }
        for (const p of teamB) {
          const k = getCount(p) < 10 ? K_TOURN_NEW : K_TOURN_REG;
          deltas[p] = (deltas[p] || 0) + k * (actB - expB);
        }
      }

      for (const p of [...p1, ...p2, ...p3]) {
        ratings[p] = getRating(p) + (deltas[p] || 0);
        matchCounts[p] = getCount(p) + 1;
      }
    }
  }

  return { ratings, matchCounts };
}

function computePlayerStreaksAndForm(matches, targetIdOrName, playersRegistry = new Map()) {
  const sorted = [...matches].sort((a, b) => {
    const tA = getMatchTime(a);
    const tB = getMatchTime(b);
    if (tA !== tB) return tA - tB;
    return (a.id || '').localeCompare(b.id || '');
  });

  const isMatchPlayer = (p) => {
    if (!p) return false;
    if (p === targetIdOrName) return true;
    if (playersRegistry && typeof playersRegistry.has === 'function' && playersRegistry.has(targetIdOrName)) {
      const reg = playersRegistry.get(targetIdOrName);
      if (p === reg.id || p.toLowerCase() === (reg.displayName || '').toLowerCase()) return true;
      if ((reg.aliases || []).map(a => a.toLowerCase()).includes(p.toLowerCase())) return true;
    }
    return p.toLowerCase() === targetIdOrName.toLowerCase();
  };

  let curW = 0, maxW = 0;
  let curL = 0, maxL = 0;
  let curU = 0, maxU = 0;
  const history = [];

  for (const m of sorted) {
    let participated = false;
    let result = 'L';
    let pts = 0;

    if (m.type === 'Standard') {
      const tA = m.teams[0], tB = m.teams[1];
      const inA = (tA.players || []).some(isMatchPlayer);
      const inB = (tB.players || []).some(isMatchPlayer);
      if (inA || inB) {
        participated = true;
        const myS = inA ? tA.score : tB.score;
        const opS = inA ? tB.score : tA.score;
        if (myS > opS) { result = 'W'; pts = 3; }
        else if (myS === opS) { result = 'D'; pts = 1; }
        else { result = 'L'; pts = 0; }
      }
    } else if (m.type === 'Tournament') {
      const myTeam = (m.teams || []).find(t => (t.players || []).some(isMatchPlayer));
      if (myTeam) {
        participated = true;
        pts = myTeam.points !== undefined ? myTeam.points : (myTeam.rank === 1 ? 3 : (myTeam.rank === 2 ? 1 : 0));
        if (pts >= 3) result = 'W';
        else if (pts === 1) result = 'D';
        else result = 'L';
      }
    }

    if (participated) {
      history.push({ result, pts, date: m.date, matchId: m.id });

      if (result === 'W') { curW++; if (curW > maxW) maxW = curW; }
      else { curW = 0; }

      if (result === 'L') { curL++; if (curL > maxL) maxL = curL; }
      else { curL = 0; }

      if (result === 'W' || result === 'D') { curU++; if (curU > maxU) maxU = curU; }
      else { curU = 0; }
    }
  }

  const rollingPpgHistory = [];
  for (let i = 0; i < history.length; i++) {
    const windowStart = Math.max(0, i - 4);
    const windowSlice = history.slice(windowStart, i + 1);
    const sumPts = windowSlice.reduce((sum, h) => sum + h.pts, 0);
    const ppg = sumPts / windowSlice.length;
    const dObj = history[i].date ? (history[i].date.toDate ? history[i].date.toDate() : new Date(history[i].date)) : null;
    const dateStr = dObj ? `${dObj.getDate()}/${dObj.getMonth() + 1}` : `Match ${i + 1}`;
    rollingPpgHistory.push({ index: i + 1, ppg, dateStr });
  }

  const form5 = history.slice(-5).map(h => h.result);

  return {
    curW, maxW,
    curL, maxL,
    curU, maxU,
    form5,
    rollingPpgHistory,
    history
  };
}

function computeNemesisAndRivalry(matches, targetIdOrName, playersRegistry = new Map(), nameResolver = id => id) {
  const isMatchPlayer = (p) => {
    if (!p) return false;
    if (p === targetIdOrName) return true;
    if (playersRegistry && typeof playersRegistry.has === 'function' && playersRegistry.has(targetIdOrName)) {
      const reg = playersRegistry.get(targetIdOrName);
      if (p === reg.id || p.toLowerCase() === (reg.displayName || '').toLowerCase()) return true;
      if ((reg.aliases || []).map(a => a.toLowerCase()).includes(p.toLowerCase())) return true;
    }
    return p.toLowerCase() === targetIdOrName.toLowerCase();
  };

  const opposed = {};
  const teammates = {};

  for (const m of matches) {
    if (m.type === 'Standard') {
      const tA = m.teams[0], tB = m.teams[1];
      const inA = (tA.players || []).some(isMatchPlayer);
      const inB = (tB.players || []).some(isMatchPlayer);
      if (!inA && !inB) continue;

      const myTeam = inA ? tA : tB;
      const oppTeam = inA ? tB : tA;
      const isWin = myTeam.score > oppTeam.score;
      const isDraw = myTeam.score === oppTeam.score;
      const isLoss = myTeam.score < oppTeam.score;

      (myTeam.players || []).forEach(p => {
        if (!isMatchPlayer(p)) {
          if (!teammates[p]) teammates[p] = { played: 0, won: 0, drawn: 0, lost: 0 };
          teammates[p].played++;
          if (isWin) teammates[p].won++;
          else if (isDraw) teammates[p].drawn++;
          else teammates[p].lost++;
        }
      });

      (oppTeam.players || []).forEach(p => {
        if (!opposed[p]) opposed[p] = { played: 0, won: 0, drawn: 0, lost: 0 };
        opposed[p].played++;
        if (isWin) opposed[p].won++;
        else if (isDraw) opposed[p].drawn++;
        else opposed[p].lost++;
      });
    } else if (m.type === 'Tournament') {
      const myTeam = (m.teams || []).find(t => (t.players || []).some(isMatchPlayer));
      if (!myTeam) continue;

      const myRank = myTeam.rank !== undefined ? myTeam.rank : 2;

      (myTeam.players || []).forEach(p => {
        if (!isMatchPlayer(p)) {
          if (!teammates[p]) teammates[p] = { played: 0, won: 0, drawn: 0, lost: 0 };
          teammates[p].played++;
          if (myRank === 1) teammates[p].won++;
          else if (myRank === 2) teammates[p].drawn++;
          else teammates[p].lost++;
        }
      });

      (m.teams || []).forEach(otherTeam => {
        if (otherTeam === myTeam) return;
        const oppRank = otherTeam.rank !== undefined ? otherTeam.rank : 2;
        const isWin = myRank < oppRank;
        const isDraw = myRank === oppRank;
        const isLoss = myRank > oppRank;

        (otherTeam.players || []).forEach(p => {
          if (!opposed[p]) opposed[p] = { played: 0, won: 0, drawn: 0, lost: 0 };
          opposed[p].played++;
          if (isWin) opposed[p].won++;
          else if (isDraw) opposed[p].drawn++;
          else opposed[p].lost++;
        });
      });
    }
  }

  let nemesis = null;
  Object.entries(opposed).forEach(([oppId, rec]) => {
    if (rec.played >= MIN_GAMES_PAIR && rec.lost > 0) {
      if (!nemesis || rec.lost > nemesis.lost || (rec.lost === nemesis.lost && rec.played > nemesis.played)) {
        nemesis = {
          id: oppId,
          name: nameResolver(oppId),
          ...rec
        };
      }
    }
  });

  const allRivals = new Set([...Object.keys(teammates), ...Object.keys(opposed)]);
  const duoSplits = [];
  allRivals.forEach(id => {
    const t = teammates[id] || { played: 0, won: 0, drawn: 0, lost: 0 };
    const o = opposed[id] || { played: 0, won: 0, drawn: 0, lost: 0 };
    const showTogether = t.played >= MIN_GAMES_PAIR;
    const showOpposed = o.played >= MIN_GAMES_PAIR;

    if (showTogether || showOpposed) {
      duoSplits.push({
        id,
        name: nameResolver(id),
        together: {
          ...t,
          winRate: t.played > 0 ? Math.round((t.won / t.played) * 100) : 0,
          ppg: t.played > 0 ? ((t.won * 3 + t.drawn) / t.played).toFixed(2) : '0.00'
        },
        opposed: {
          ...o,
          winRate: o.played > 0 ? Math.round((o.won / o.played) * 100) : 0,
          lossRate: o.played > 0 ? Math.round((o.lost / o.played) * 100) : 0
        }
      });
    }
  });

  duoSplits.sort((a, b) => (b.together.played + b.opposed.played) - (a.together.played + a.opposed.played));

  return { nemesis, duoSplits, opposed, teammates };
}

function computeMatchAngles(allMatches, targetMatchId, nameResolver = (id) => id) {
  const sorted = [...allMatches].sort((a, b) => {
    const tA = getMatchTime(a);
    const tB = getMatchTime(b);
    if (tA !== tB) return tA - tB;
    return (a.id || '').localeCompare(b.id || '');
  });

  const targetIndex = sorted.findIndex(m => m.id === targetMatchId);
  if (targetIndex === -1) return { topAngle: null, highestScore: 0, isSilent: true, silenceReason: "Match not found" };

  const targetMatch = sorted[targetIndex];
  const priorMatches = sorted.slice(0, targetIndex);

  const preEloData = computeEloRatings(priorMatches);
  const getPreElo = (pId) => (preEloData.ratings && preEloData.ratings[pId]) ? preEloData.ratings[pId] : STARTING_ELO;

  const preCaps = {};
  const preStreaks = {};
  const lastPlayedDate = {};
  const venueStats = {};
  const duoRecords = {};
  const h2hHistory = {};

  for (const m of priorMatches) {
    const mDate = getMatchDate(m);
    const mVenue = m.location || '';
    if (!m.teams || m.teams.length < 2) continue;

    if (m.type === 'Standard') {
      const tA = m.teams[0], tB = m.teams[1];
      const pA = tA.players || [], pB = tB.players || [];
      const sA = tA.score || 0, sB = tB.score || 0;
      const resA = sA > sB ? 'W' : (sA === sB ? 'D' : 'L');
      const resB = sB > sA ? 'W' : (sB === sA ? 'D' : 'L');

      [...pA, ...pB].forEach(p => {
        preCaps[p] = (preCaps[p] || 0) + 1;
        lastPlayedDate[p] = mDate;
      });

      pA.forEach(p => {
        if (!venueStats[p]) venueStats[p] = {};
        if (!venueStats[p][mVenue]) venueStats[p][mVenue] = { played: 0, won: 0 };
        venueStats[p][mVenue].played++;
        if (resA === 'W') venueStats[p][mVenue].won++;
      });
      pB.forEach(p => {
        if (!venueStats[p]) venueStats[p] = {};
        if (!venueStats[p][mVenue]) venueStats[p][mVenue] = { played: 0, won: 0 };
        venueStats[p][mVenue].played++;
        if (resB === 'W') venueStats[p][mVenue].won++;
      });

      pA.forEach(p => {
        if (!preStreaks[p]) preStreaks[p] = { w: 0, u: 0 };
        if (resA === 'W') { preStreaks[p].w++; preStreaks[p].u++; }
        else if (resA === 'D') { preStreaks[p].w = 0; preStreaks[p].u++; }
        else { preStreaks[p].w = 0; preStreaks[p].u = 0; }
      });
      pB.forEach(p => {
        if (!preStreaks[p]) preStreaks[p] = { w: 0, u: 0 };
        if (resB === 'W') { preStreaks[p].w++; preStreaks[p].u++; }
        else if (resB === 'D') { preStreaks[p].w = 0; preStreaks[p].u++; }
        else { preStreaks[p].w = 0; preStreaks[p].u = 0; }
      });

      [ { team: pA, res: resA }, { team: pB, res: resB } ].forEach(({ team, res }) => {
        const sortedP = [...team].sort();
        for (let i = 0; i < sortedP.length; i++) {
          for (let j = i + 1; j < sortedP.length; j++) {
            const key = `${sortedP[i]}__${sortedP[j]}`;
            if (!duoRecords[key]) duoRecords[key] = { played: 0, won: 0 };
            duoRecords[key].played++;
            if (res === 'W') duoRecords[key].won++;
          }
        }
      });

      pA.forEach(p1 => {
        pB.forEach(p2 => {
          const key1 = `${p1}__${p2}`;
          const key2 = `${p2}__${p1}`;
          if (!h2hHistory[key1]) h2hHistory[key1] = [];
          if (!h2hHistory[key2]) h2hHistory[key2] = [];
          h2hHistory[key1].push(resA);
          h2hHistory[key2].push(resB);
        });
      });
    } else if (m.type === 'Tournament') {
      m.teams.forEach((t, tIdx) => {
        const pts = t.points !== undefined ? t.points : (t.rank === 1 ? 3 : (t.rank === 2 ? 1 : 0));
        const res = pts >= 3 ? 'W' : (pts === 1 ? 'D' : 'L');
        const pList = t.players || [];

        pList.forEach(p => {
          preCaps[p] = (preCaps[p] || 0) + 1;
          lastPlayedDate[p] = mDate;

          if (!venueStats[p]) venueStats[p] = {};
          if (!venueStats[p][mVenue]) venueStats[p][mVenue] = { played: 0, won: 0 };
          venueStats[p][mVenue].played++;
          if (res === 'W') venueStats[p][mVenue].won++;

          if (!preStreaks[p]) preStreaks[p] = { w: 0, u: 0 };
          if (res === 'W') { preStreaks[p].w++; preStreaks[p].u++; }
          else if (res === 'D') { preStreaks[p].w = 0; preStreaks[p].u++; }
          else { preStreaks[p].w = 0; preStreaks[p].u = 0; }
        });

        const sortedP = [...pList].sort();
        for (let i = 0; i < sortedP.length; i++) {
          for (let j = i + 1; j < sortedP.length; j++) {
            const key = `${sortedP[i]}__${sortedP[j]}`;
            if (!duoRecords[key]) duoRecords[key] = { played: 0, won: 0 };
            duoRecords[key].played++;
            if (res === 'W') duoRecords[key].won++;
          }
        }

        const myRank = t.rank !== undefined ? t.rank : (pts >= 3 ? 1 : (pts === 1 ? 2 : 3));
        m.teams.forEach((otherT, oIdx) => {
          if (oIdx === tIdx) return;
          const oppPts = otherT.points !== undefined ? otherT.points : (otherT.rank === 1 ? 3 : (otherT.rank === 2 ? 1 : 0));
          const oppRank = otherT.rank !== undefined ? otherT.rank : (oppPts >= 3 ? 1 : (oppPts === 1 ? 2 : 3));
          const h2hRes = myRank < oppRank ? 'W' : (myRank === oppRank ? 'D' : 'L');
          pList.forEach(p1 => {
            (otherT.players || []).forEach(p2 => {
              const k1 = `${p1}__${p2}`;
              if (!h2hHistory[k1]) h2hHistory[k1] = [];
              h2hHistory[k1].push(h2hRes);
            });
          });
        });
      });
    }
  }

  const candidates = [];
  const targetDate = getMatchDate(targetMatch);
  const targetVenue = targetMatch.location || '';
  const isStd = targetMatch.type === 'Standard';

  if (isStd && targetMatch.teams && targetMatch.teams.length >= 2) {
    const tA = targetMatch.teams[0];
    const tB = targetMatch.teams[1];
    const teamAName = (tA.teamName || 'Team A').trim();
    const teamBName = (tB.teamName || 'Team B').trim();
    const pA = tA.players || [];
    const pB = tB.players || [];
    const sA = tA.score || 0;
    const sB = tB.score || 0;
    const resA = sA > sB ? 'W' : (sA === sB ? 'D' : 'L');
    const resB = sB > sA ? 'W' : (sB === sA ? 'D' : 'L');
    const isDraw = sA === sB;
    const formatResultClause = (teamName, oppName, res) => {
      if (res === 'W') return `as ${teamName} defeated ${oppName}`;
      if (res === 'D') return `in a draw between ${teamName} and ${oppName}`;
      return `in a loss to ${oppName}`;
    };

    const avgEloA = pA.length ? Math.round(pA.reduce((sum, p) => sum + getPreElo(p), 0) / pA.length) : STARTING_ELO;
    const avgEloB = pB.length ? Math.round(pB.reduce((sum, p) => sum + getPreElo(p), 0) / pB.length) : STARTING_ELO;

    // Angle 1: Upset
    if (!isDraw) {
      const winningTeam = resA === 'W' ? tA : tB;
      const losingTeam = resA === 'W' ? tB : tA;
      const winElo = resA === 'W' ? avgEloA : avgEloB;
      const loseElo = resA === 'W' ? avgEloB : avgEloA;
      const eloGap = loseElo - winElo;

      if (eloGap >= 25) {
        const score = Math.min(100, Math.round(45 + eloGap * 0.6));
        candidates.push({
          type: 'upset',
          score,
          winnerTeamName: winningTeam.teamName || 'Underdog',
          loserTeamName: losingTeam.teamName || 'Favorites',
          winnerElo: winElo,
          loserElo: loseElo,
          eloGap,
          winnerScore: winningTeam.score,
          loserScore: losingTeam.score,
          facts: `${winningTeam.teamName || 'Underdog'} (${winElo} Elo) defeated higher-rated ${losingTeam.teamName || 'Opponents'} (${loseElo} Elo, gap: ${eloGap} points)`
        });
      }
    }

    // Angle 2: Blowout (Margin >= 5)
    const margin = Math.abs(sA - sB);
    if (margin >= 5) {
      const winningTeam = sA > sB ? tA : tB;
      const losingTeam = sA > sB ? tB : tA;
      const score = Math.min(95, 45 + (margin - 4) * 15);
      candidates.push({
        type: 'blowout',
        score,
        winnerTeamName: winningTeam.teamName || 'Winners',
        loserTeamName: losingTeam.teamName || 'Losers',
        winnerScore: winningTeam.score,
        loserScore: losingTeam.score,
        margin,
        facts: `${winningTeam.teamName || 'Winners'} won by a commanding ${margin}-goal margin (${winningTeam.score}-${losingTeam.score})`
      });
    }

    // Angle 3: High Scoring (Combined Goals >= 12)
    const totalGoals = sA + sB;
    if (totalGoals >= 12) {
      const score = Math.min(95, 50 + (totalGoals - 11) * 12);
      candidates.push({
        type: 'high_scoring',
        score,
        totalGoals,
        teamAName: tA.teamName || 'Team A',
        teamBName: tB.teamName || 'Team B',
        scoreA: sA,
        scoreB: sB,
        facts: `High-scoring encounter featuring ${totalGoals} combined goals (${tA.teamName || 'Team A'} ${sA}-${sB} ${tB.teamName || 'Team B'})`
      });
    }

    // Angle 4: Streaks Broken & Extended
    [ { team: pA, res: resA, teamName: teamAName, oppName: teamBName }, { team: pB, res: resB, teamName: teamBName, oppName: teamAName } ].forEach(({ team, res, teamName, oppName }) => {
      team.forEach(p => {
        const prior = preStreaks[p] || { w: 0, u: 0 };
        const pName = nameResolver(p);

        if (res !== 'W' && prior.w >= 3) {
          const score = Math.min(100, 45 + prior.w * 12);
          const endReason = res === 'D' ? `in a draw with ${oppName}` : `as ${oppName} defeated ${teamName}`;
          candidates.push({
            type: 'streak_broken',
            score,
            playerName: pName,
            playerId: p,
            teamName,
            oppTeamName: oppName,
            streakLength: prior.w,
            streakType: 'winning run',
            facts: `${pName} (${teamName}) saw their ${prior.w}-game winning streak end (${endReason})`
          });
        } else if (res === 'L' && prior.u >= 4) {
          const score = Math.min(100, 45 + prior.u * 10);
          candidates.push({
            type: 'streak_broken',
            score,
            playerName: pName,
            playerId: p,
            teamName,
            oppTeamName: oppName,
            streakLength: prior.u,
            streakType: 'unbeaten run',
            facts: `${pName} (${teamName}) saw their ${prior.u}-game unbeaten streak snapped as ${oppName} defeated ${teamName}`
          });
        }

        if (res === 'W' && (prior.w + 1) >= 4) {
          const newLen = prior.w + 1;
          const score = Math.min(95, 40 + newLen * 10);
          candidates.push({
            type: 'streak_extended',
            score,
            playerName: pName,
            playerId: p,
            teamName,
            oppTeamName: oppName,
            streakLength: newLen,
            streakType: 'consecutive wins',
            facts: `${pName} (${teamName}) won their ${newLen}th consecutive match as ${teamName} defeated ${oppName}`
          });
        }
      });
    });

    // Angle 5: Milestones Hit
    [ { team: pA, res: resA, teamName: teamAName, oppName: teamBName }, { team: pB, res: resB, teamName: teamBName, oppName: teamAName } ].forEach(({ team, res, teamName, oppName }) => {
      team.forEach(p => {
        const priorC = preCaps[p] || 0;
        const currentC = priorC + 1;
        const pName = nameResolver(p);
        const won = res === 'W';

        if (currentC % 25 === 0) {
          const baseScore = currentC === 100 ? 95 : (currentC === 50 ? 85 : 75);
          const score = won ? baseScore + 5 : baseScore;
          const capContext = won
            ? `celebrating a win as ${teamName} defeated ${oppName}`
            : (res === 'D' ? `in a draw against ${oppName}` : `in a loss to ${oppName}`);
          candidates.push({
            type: 'milestone_hit',
            score,
            playerName: pName,
            playerId: p,
            teamName,
            oppTeamName: oppName,
            caps: currentC,
            won,
            facts: `${pName} (${teamName}) reached ${currentC} career caps (${capContext})`
          });
        }
      });
    });

    // Angle 6: Nemesis Broken
    [ { team: pA, oppTeam: pB, res: resA, teamName: teamAName, oppName: teamBName }, { team: pB, oppTeam: pA, res: resB, teamName: teamBName, oppName: teamAName } ].forEach(({ team, oppTeam, res, teamName, oppName }) => {
      if (res === 'W') {
        team.forEach(p1 => {
          oppTeam.forEach(p2 => {
            const h2h = h2hHistory[`${p1}__${p2}`] || [];
            let trailingLosses = 0;
            for (let i = h2h.length - 1; i >= 0; i--) {
              if (h2h[i] === 'L') trailingLosses++;
              else break;
            }
            if (trailingLosses >= 3) {
              const hadPriorWin = h2h.includes('W');
              const streakPhrase = hadPriorWin
                ? `snapped a ${trailingLosses}-game losing streak against`
                : 'earned their first victory over';
              const score = Math.min(95, 50 + trailingLosses * 12);
              candidates.push({
                type: 'nemesis_broken',
                score,
                winnerName: nameResolver(p1),
                loserName: nameResolver(p2),
                winnerTeamName: teamName,
                loserTeamName: oppName,
                priorLosses: trailingLosses,
                facts: `${nameResolver(p1)} (${teamName}) ${streakPhrase} ${nameResolver(p2)} (${oppName}) as ${teamName} defeated ${oppName}`
              });
            }
          });
        });
      }
    });

    // Angle 7: Notable Duo
    [ { team: pA, res: resA, teamName: teamAName, oppName: teamBName }, { team: pB, res: resB, teamName: teamBName, oppName: teamAName } ].forEach(({ team, res, teamName, oppName }) => {
      const sortedP = [...team].sort();
      for (let i = 0; i < sortedP.length; i++) {
        for (let j = i + 1; j < sortedP.length; j++) {
          const key = `${sortedP[i]}__${sortedP[j]}`;
          const prior = duoRecords[key] || { played: 0, won: 0 };
          const newPlayed = prior.played + 1;
          const newWon = prior.won + (res === 'W' ? 1 : 0);

          if (newPlayed >= 4) {
            const winRate = Math.round((newWon / newPlayed) * 100);
            if (winRate >= 80 && res === 'W') {
              const score = Math.min(90, 45 + newPlayed * 7);
              candidates.push({
                type: 'duo_notable',
                score,
                player1Name: nameResolver(sortedP[i]),
                player2Name: nameResolver(sortedP[j]),
                teamName,
                oppTeamName: oppName,
                played: newPlayed,
                won: newWon,
                winRatePct: winRate,
                status: 'dominant partners',
                facts: `${nameResolver(sortedP[i])} and ${nameResolver(sortedP[j])} (${teamName}) have now won ${newWon} of their ${newPlayed} matches as teammates (${winRate}%) as ${teamName} defeated ${oppName}`
              });
            }
          }
        }
      }
    });

    // Angle 8: Return after Long Absence
    [ { team: pA, res: resA, teamName: teamAName, oppName: teamBName }, { team: pB, res: resB, teamName: teamBName, oppName: teamAName } ].forEach(({ team, res, teamName, oppName }) => {
      team.forEach(p => {
        const caps = preCaps[p] || 0;
        const lastDate = lastPlayedDate[p];
        if (caps >= 5 && lastDate && targetDate) {
          const diffMs = targetDate.getTime() - lastDate.getTime();
          const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
          if (diffDays >= 60) {
            const months = Math.round(diffDays / 30);
            const score = Math.min(90, 40 + Math.round(diffDays / 20) * 6);
            candidates.push({
              type: 'return',
              score,
              playerName: nameResolver(p),
              teamName,
              oppTeamName: oppName,
              daysAbsent: diffDays,
              monthsAbsent: months,
              facts: `${nameResolver(p)} (${teamName}) returned to the league after ${diffDays} days (${months} months) since their last match ${formatResultClause(teamName, oppName, res)}`
            });
          }
        }
      });
    });

    // Angle 9: First Time Teammates (Both >= 10 caps, 0 prior games together)
    [ { team: pA, res: resA, teamName: teamAName, oppName: teamBName }, { team: pB, res: resB, teamName: teamBName, oppName: teamAName } ].forEach(({ team, res, teamName, oppName }) => {
      const sortedP = [...team].sort();
      for (let i = 0; i < sortedP.length; i++) {
        for (let j = i + 1; j < sortedP.length; j++) {
          const p1 = sortedP[i], p2 = sortedP[j];
          const c1 = preCaps[p1] || 0, c2 = preCaps[p2] || 0;
          const key = `${p1}__${p2}`;
          const prior = duoRecords[key] || { played: 0, won: 0 };
          if (c1 >= 10 && c2 >= 10 && prior.played === 0) {
            const score = Math.min(85, 45 + Math.min(c1, c2) * 1.5);
            candidates.push({
              type: 'first_together',
              score: Math.round(score),
              player1Name: nameResolver(p1),
              player2Name: nameResolver(p2),
              teamName,
              oppTeamName: oppName,
              p1Caps: c1 + 1,
              p2Caps: c2 + 1,
              facts: `Veterans ${nameResolver(p1)} (${c1 + 1} caps) and ${nameResolver(p2)} (${c2 + 1} caps) shared a team (${teamName}) for the first time in league history ${formatResultClause(teamName, oppName, res)}`
            });
          }
        }
      }
    });

    // Angle 10: Venue Mastery
    [ { team: pA, res: resA, teamName: teamAName, oppName: teamBName }, { team: pB, res: resB, teamName: teamBName, oppName: teamAName } ].forEach(({ team, res, teamName, oppName }) => {
      if (res === 'W' && targetVenue) {
        team.forEach(p => {
          const vData = (venueStats[p] && venueStats[p][targetVenue]) ? venueStats[p][targetVenue] : { played: 0, won: 0 };
          const newPlayed = vData.played + 1;
          const newWon = vData.won + 1;
          if (newPlayed >= 4) {
            const rate = Math.round((newWon / newPlayed) * 100);
            if (rate >= 80) {
              const score = Math.min(85, 40 + newWon * 8);
              candidates.push({
                type: 'venue',
                score,
                playerName: nameResolver(p),
                teamName,
                oppTeamName: oppName,
                venueName: targetVenue,
                venueWins: newWon,
                venuePlayed: newPlayed,
                venueWinRatePct: rate,
                facts: `${nameResolver(p)} (${teamName}) has won ${newWon} of ${newPlayed} games at ${targetVenue} (${rate}% win rate) as ${teamName} defeated ${oppName}`
              });
            }
          }
        });
      }
    });
  } else if (targetMatch.type === 'Tournament' && targetMatch.teams && targetMatch.teams.length >= 3) {
    // Non-goal angles for 3-team Tournaments (never blowout or high_scoring)
    const sortedTeams = [...targetMatch.teams].sort((a, b) => (a.rank || 99) - (b.rank || 99));
    const winTeam = sortedTeams[0];
    const winTeamName = (winTeam.teamName || '1st Place').trim();
    const otherNames = sortedTeams.slice(1).map((t, i) => (t.teamName || `Team ${i + 2}`).trim());

    const teamInfo = sortedTeams.map((t, i) => {
      const pts = t.points !== undefined ? t.points : (t.rank === 1 ? 3 : (t.rank === 2 ? 1 : 0));
      const res = pts >= 3 ? 'W' : (pts === 1 ? 'D' : 'L');
      const pList = t.players || [];
      const avgElo = pList.length ? Math.round(pList.reduce((sum, p) => sum + getPreElo(p), 0) / pList.length) : STARTING_ELO;
      return {
        team: t,
        name: (t.teamName || `Team ${i + 1}`).trim(),
        pts,
        res,
        players: pList,
        avgElo
      };
    });

    // Angle 1: Tournament Upset (1st place team avg Elo >= 25 below average of other two teams)
    const winInfo = teamInfo[0];
    const otherAvgElo = Math.round((teamInfo[1].avgElo + teamInfo[2].avgElo) / 2);
    const eloGap = otherAvgElo - winInfo.avgElo;
    if (eloGap >= 25) {
      const score = Math.min(100, Math.round(45 + eloGap * 0.6));
      candidates.push({
        type: 'upset',
        score,
        winnerTeamName: winInfo.name,
        loserTeamName: otherNames[0],
        winnerElo: winInfo.avgElo,
        loserElo: otherAvgElo,
        eloGap,
        facts: `${winInfo.name} (${winInfo.avgElo} Elo) won the 3-team tournament ahead of higher-rated rivals (${otherAvgElo} avg Elo, gap: ${eloGap} points)`
      });
    }

    // Angles 4-10 across Tournament teams
    teamInfo.forEach((ti, idx) => {
      const { name: teamName, res, players } = ti;
      const tournClause = res === 'W'
        ? `as ${teamName} won the 3-team tournament`
        : (res === 'D' ? `as ${teamName} finished 2nd behind ${winTeamName}` : `as ${winTeamName} won the 3-team tournament`);

      players.forEach(p => {
        const prior = preStreaks[p] || { w: 0, u: 0 };
        const pName = nameResolver(p);

        if (res !== 'W' && prior.w >= 3) {
          const score = Math.min(100, 45 + prior.w * 12);
          candidates.push({
            type: 'streak_broken',
            score,
            playerName: pName,
            playerId: p,
            teamName,
            streakLength: prior.w,
            streakType: 'winning run',
            facts: `${pName} (${teamName}) saw their ${prior.w}-game winning streak end ${tournClause}`
          });
        } else if (res === 'L' && prior.u >= 4) {
          const score = Math.min(100, 45 + prior.u * 10);
          candidates.push({
            type: 'streak_broken',
            score,
            playerName: pName,
            playerId: p,
            teamName,
            streakLength: prior.u,
            streakType: 'unbeaten run',
            facts: `${pName} (${teamName}) saw their ${prior.u}-game unbeaten streak snapped ${tournClause}`
          });
        }

        if (res === 'W' && (prior.w + 1) >= 4) {
          const newLen = prior.w + 1;
          const score = Math.min(95, 40 + newLen * 10);
          candidates.push({
            type: 'streak_extended',
            score,
            playerName: pName,
            playerId: p,
            teamName,
            streakLength: newLen,
            streakType: 'consecutive wins',
            facts: `${pName} (${teamName}) won their ${newLen}th consecutive match ${tournClause}`
          });
        }

        const currentC = (preCaps[p] || 0) + 1;
        if (currentC % 25 === 0) {
          const baseScore = currentC === 100 ? 95 : (currentC === 50 ? 85 : 75);
          const score = res === 'W' ? baseScore + 5 : baseScore;
          candidates.push({
            type: 'milestone_hit',
            score,
            playerName: pName,
            playerId: p,
            teamName,
            caps: currentC,
            won: res === 'W',
            facts: `${pName} (${teamName}) reached ${currentC} career caps (${tournClause})`
          });
        }

        const caps = preCaps[p] || 0;
        const lastDate = lastPlayedDate[p];
        if (caps >= 5 && lastDate && targetDate) {
          const diffDays = Math.round((targetDate.getTime() - lastDate.getTime()) / (1000 * 60 * 60 * 24));
          if (diffDays >= 60) {
            const months = Math.round(diffDays / 30);
            const score = Math.min(90, 40 + Math.round(diffDays / 20) * 6);
            candidates.push({
              type: 'return',
              score,
              playerName: pName,
              teamName,
              daysAbsent: diffDays,
              monthsAbsent: months,
              facts: `${pName} (${teamName}) returned to the league after ${diffDays} days (${months} months) ${tournClause}`
            });
          }
        }

        if (res === 'W' && targetVenue) {
          const vData = (venueStats[p] && venueStats[p][targetVenue]) ? venueStats[p][targetVenue] : { played: 0, won: 0 };
          const newPlayed = vData.played + 1;
          const newWon = vData.won + 1;
          if (newPlayed >= 4) {
            const rate = Math.round((newWon / newPlayed) * 100);
            if (rate >= 80) {
              const score = Math.min(85, 40 + newWon * 8);
              candidates.push({
                type: 'venue',
                score,
                playerName: pName,
                teamName,
                venueName: targetVenue,
                venueWins: newWon,
                venuePlayed: newPlayed,
                venueWinRatePct: rate,
                facts: `${pName} (${teamName}) has won ${newWon} of ${newPlayed} games at ${targetVenue} (${rate}% win rate) ${tournClause}`
              });
            }
          }
        }
      });

      // Duos & First-time teammates
      const sortedP = [...players].sort();
      for (let i = 0; i < sortedP.length; i++) {
        for (let j = i + 1; j < sortedP.length; j++) {
          const p1 = sortedP[i], p2 = sortedP[j];
          const key = `${p1}__${p2}`;
          const prior = duoRecords[key] || { played: 0, won: 0 };
          const newPlayed = prior.played + 1;
          const newWon = prior.won + (res === 'W' ? 1 : 0);

          if (newPlayed >= 4 && res === 'W') {
            const winRate = Math.round((newWon / newPlayed) * 100);
            if (winRate >= 80) {
              const score = Math.min(90, 45 + newPlayed * 7);
              candidates.push({
                type: 'duo_notable',
                score,
                player1Name: nameResolver(p1),
                player2Name: nameResolver(p2),
                teamName,
                played: newPlayed,
                won: newWon,
                winRatePct: winRate,
                status: 'dominant partners',
                facts: `${nameResolver(p1)} and ${nameResolver(p2)} (${teamName}) have now won ${newWon} of their ${newPlayed} matches as teammates (${winRate}%) ${tournClause}`
              });
            }
          }

          const c1 = preCaps[p1] || 0, c2 = preCaps[p2] || 0;
          if (c1 >= 10 && c2 >= 10 && prior.played === 0) {
            const score = Math.min(85, 45 + Math.min(c1, c2) * 1.5);
            candidates.push({
              type: 'first_together',
              score: Math.round(score),
              player1Name: nameResolver(p1),
              player2Name: nameResolver(p2),
              teamName,
              p1Caps: c1 + 1,
              p2Caps: c2 + 1,
              facts: `Veterans ${nameResolver(p1)} (${c1 + 1} caps) and ${nameResolver(p2)} (${c2 + 1} caps) shared a team (${teamName}) for the first time in league history ${tournClause}`
            });
          }
        }
      }

      // Nemesis broken for Tournament 1st place vs 2nd/3rd opponents
      if (idx === 0) {
        teamInfo.slice(1).forEach(oppTi => {
          players.forEach(p1 => {
            oppTi.players.forEach(p2 => {
              const h2h = h2hHistory[`${p1}__${p2}`] || [];
              let trailingLosses = 0;
              for (let k = h2h.length - 1; k >= 0; k--) {
                if (h2h[k] === 'L') trailingLosses++;
                else break;
              }
              if (trailingLosses >= 3) {
                const hadPriorWin = h2h.includes('W');
                const streakPhrase = hadPriorWin ? `snapped a ${trailingLosses}-game losing streak against` : 'earned their first victory over';
                const score = Math.min(95, 50 + trailingLosses * 12);
                candidates.push({
                  type: 'nemesis_broken',
                  score,
                  winnerName: nameResolver(p1),
                  loserName: nameResolver(p2),
                  winnerTeamName: teamName,
                  loserTeamName: oppTi.name,
                  priorLosses: trailingLosses,
                  facts: `${nameResolver(p1)} (${teamName}) ${streakPhrase} ${nameResolver(p2)} (${oppTi.name}) ${tournClause}`
                });
              }
            });
          });
        });
      }
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const topAngle = candidates.length > 0 ? candidates[0] : null;
  const isSilent = !topAngle || topAngle.score < RECAP_SILENCE_THRESHOLD;

  return {
    matchId: targetMatchId,
    date: targetDate,
    topAngle: isSilent ? null : topAngle,
    highestScore: topAngle ? topAngle.score : 0,
    isSilent,
    silenceReason: isSilent ? (topAngle ? `Highest angle score (${topAngle.score} for ${topAngle.type}) below silence threshold (${RECAP_SILENCE_THRESHOLD})` : 'No qualifying angles detected') : null,
    allCandidates: candidates
  };
}

function normalizeRecapTextForMatch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[^\p{L}\p{N}\s'".,!?:/&-]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildMatchOutcomeContext(targetMatch, topAngle, nameResolver = (id) => id) {
  const teams = Array.isArray(targetMatch && targetMatch.teams) ? targetMatch.teams : [];
  const isTournament = targetMatch && targetMatch.type === 'Tournament';

  let isDraw = false;
  let winnerTeamName = null;
  let loserTeamName = null;
  let loserTeamNames = [];
  let teamNames = [];
  const teamRoles = new Map();

  if (isTournament && teams.length >= 3) {
    const sorted = [...teams].sort((a, b) => (a.rank || 99) - (b.rank || 99));
    const winTeam = sorted[0];
    winnerTeamName = (winTeam.teamName || '1st Place').trim();
    teamRoles.set(winTeam, 'WINNERS (1st)');
    loserTeamNames = sorted.slice(1).map((t, i) => {
      const n = (t.teamName || `Team ${i + 2}`).trim();
      teamRoles.set(t, `finished #${t.rank || (i + 2)}`);
      return n;
    });
    loserTeamName = loserTeamNames[0] || null;
    teamNames = sorted.map((t, i) => (t.teamName || `Team ${i + 1}`).trim());
  } else if (teams.length >= 2) {
    const tA = teams[0];
    const tB = teams[1];
    const nameA = (tA.teamName || 'Team A').trim();
    const nameB = (tB.teamName || 'Team B').trim();
    const sA = Number(tA.score) || 0;
    const sB = Number(tB.score) || 0;
    teamNames = [nameA, nameB];

    if (sA === sB) {
      isDraw = true;
      teamRoles.set(tA, 'DREW');
      teamRoles.set(tB, 'DREW');
    } else if (sA > sB) {
      winnerTeamName = nameA;
      loserTeamName = nameB;
      loserTeamNames = [nameB];
      teamRoles.set(tA, 'WINNERS');
      teamRoles.set(tB, 'LOSERS');
    } else {
      winnerTeamName = nameB;
      loserTeamName = nameA;
      loserTeamNames = [nameA];
      teamRoles.set(tB, 'WINNERS');
      teamRoles.set(tA, 'LOSERS');
    }
  }

  // Map any players named by the angle to their actual team and outcome
  const playerTeams = [];
  if (topAngle && teams.length > 0) {
    const seen = new Set();
    const candidateNames = [
      topAngle.playerName,
      topAngle.winnerName,
      topAngle.loserName,
      topAngle.player1Name,
      topAngle.player2Name
    ].filter(Boolean);

    for (const targetName of candidateNames) {
      const targetNorm = normalizeRecapTextForMatch(targetName);
      if (!targetNorm || seen.has(targetNorm)) continue;
      for (let i = 0; i < teams.length; i++) {
        const t = teams[i];
        const tName = (t.teamName || `Team ${i + 1}`).trim();
        const role = teamRoles.get(t) || '';
        const found = (t.players || []).some(pid => {
          const resolved = nameResolver(pid);
          return normalizeRecapTextForMatch(resolved) === targetNorm || normalizeRecapTextForMatch(pid) === targetNorm;
        });
        if (found) {
          seen.add(targetNorm);
          playerTeams.push({ playerName: targetName, teamName: tName, role });
          break;
        }
      }
    }
  }

  const lines = [];
  if (isDraw) {
    lines.push(`- Result: DRAW (${teamNames[0]} vs ${teamNames[1]}) — NEITHER team won`);
  } else if (isTournament && winnerTeamName) {
    lines.push(`- Result: TOURNAMENT WIN`);
    lines.push(`- Winning team (1st place): ${winnerTeamName}`);
    if (loserTeamNames.length > 0) {
      lines.push(`- Other teams: ${loserTeamNames.join(', ')} (did NOT win)`);
    }
  } else if (winnerTeamName && loserTeamName) {
    lines.push(`- Result: WIN`);
    lines.push(`- Winning team: ${winnerTeamName}`);
    lines.push(`- Losing team: ${loserTeamName}`);
  } else {
    lines.push(`- Teams: ${teamNames.join(' vs ')}`);
  }

  if (playerTeams.length > 0) {
    lines.push('- Players in this angle:');
    for (const pt of playerTeams) {
      lines.push(`  * ${pt.playerName} played for ${pt.teamName}${pt.role ? ` (${pt.role})` : ''}`);
    }
  }

  return {
    isDraw,
    matchType: targetMatch ? targetMatch.type : 'Standard',
    winnerTeamName,
    loserTeamName,
    loserTeamNames,
    teamNames,
    playerTeams,
    promptBlock: `VERIFIED MATCH OUTCOME (GROUND TRUTH — NEVER CONTRADICT):\n${lines.join('\n')}`
  };
}

function findEntityOccurrences(normText, normEntity) {
  if (!normText || !normEntity || normEntity.length < 3) return [];
  const positions = [];
  let idx = normText.indexOf(normEntity);
  while (idx !== -1) {
    const before = idx === 0 ? ' ' : normText[idx - 1];
    const afterIdx = idx + normEntity.length;
    const after = afterIdx >= normText.length ? ' ' : normText[afterIdx];
    const okBefore = !/[a-z0-9]/.test(before);
    const okAfter = !/[a-z0-9]/.test(after);
    if (okBefore && okAfter) {
      positions.push(idx);
    }
    idx = normText.indexOf(normEntity, idx + 1);
  }
  return positions;
}

function validateRecapOutcome(recapText, outcome, topAngle = null) {
  if (!recapText || typeof recapText !== 'string') {
    return { valid: false, reason: 'Empty recap text' };
  }
  if (!outcome) return { valid: true, reason: null };

  const normRecap = normalizeRecapTextForMatch(recapText);
  const ACTIVE_WIN_RE = /\b(beat|beats|beating|defeated|defeats|defeating|triumphed over|triumphs over|edged|edged past|edged out|overcame|overcomes|topped|tops|bested|bests|routed|crushed|cruised past|dispatched|downed|downs|outlasted|outlasts|prevailed over|prevails over|overpowered|overpowers|conquered|conquers|got the better of|took down|ran past|outplayed|outclassed|humbled|humbles|humble|silenced|silences|halted|halts|stopped|stops|stunned|stuns|shocked|shocks|upset|upsets|sank|spoiled|spoils)\b|\b(?:victory|win|triumph|triumphed|prevailed|success|revenge)\s+over\b/;
  const PASSIVE_LOSS_RE = /\b(lost to|loses to|fell to|falls to|succumbed to|succumbs to|bowed to|bows to|yielded to|was defeated by|were defeated by|was beaten by|were beaten by|defeated by|beaten by|edged by|topped by|outlasted by|bested by|crushed by|routed by|downed by|fell short against)\b/;
  const SOLO_WIN_VERB_RE = /\b(won|triumphed|prevailed|claimed victory|claimed the win|secured victory|secured the win|came out on top|celebrated a win|took the win|emerged victorious|sealed victory|sealed the win)\b/;
  const SOLO_LOSS_VERB_RE = /\b(lost|fell short|suffered a defeat|tasted defeat|came up short|went down in defeat|isn't invincible|aren't invincible|not invincible)\b/;

  if (outcome.isDraw) {
    const names = (outcome.teamNames || []).map(normalizeRecapTextForMatch).filter(n => n.length >= 3);
    for (const tNorm of names) {
      const occs = findEntityOccurrences(normRecap, tNorm);
      for (const pos of occs) {
        const after = normRecap.slice(pos + tNorm.length, pos + tNorm.length + 50).split(/[,.;!?]/)[0];
        if (ACTIVE_WIN_RE.test(after) || PASSIVE_LOSS_RE.test(after) || SOLO_WIN_VERB_RE.test(after)) {
          return { valid: false, reason: 'Draw match recap falsely claimed a winner' };
        }
      }
    }
    return { valid: true, reason: null };
  }

  const winNorm = normalizeRecapTextForMatch(outcome.winnerTeamName || '');
  const loserList = (outcome.loserTeamNames && outcome.loserTeamNames.length > 0
    ? outcome.loserTeamNames
    : (outcome.loserTeamName ? [outcome.loserTeamName] : []))
    .map(normalizeRecapTextForMatch)
    .filter(n => n.length >= 3 && n !== winNorm);

  const winPositions = winNorm.length >= 3 ? findEntityOccurrences(normRecap, winNorm) : [];

  for (const loseNorm of loserList) {
    const losePositions = findEntityOccurrences(normRecap, loseNorm);

    // 1. Both winner and loser appear: check directional relation strictly between them
    if (winPositions.length > 0 && losePositions.length > 0) {
      for (const lPos of losePositions) {
        for (const wPos of winPositions) {
          if (lPos < wPos) {
            const between = normRecap.slice(lPos + loseNorm.length, wPos);
            if (!/[,.;!?]/.test(between) && ACTIVE_WIN_RE.test(between) && !PASSIVE_LOSS_RE.test(between)) {
              return { valid: false, reason: 'Swapped winner and loser (stated losing team beat winning team)' };
            }
          } else if (wPos < lPos) {
            const between = normRecap.slice(wPos + winNorm.length, lPos);
            if (!/[,.;!?]/.test(between) && PASSIVE_LOSS_RE.test(between)) {
              return { valid: false, reason: 'Swapped winner and loser (stated winning team lost to losing team)' };
            }
          }
        }
      }
    }

    // 2. Losing team attributed solo victory
    for (const lPos of losePositions) {
      const after = normRecap.slice(lPos + loseNorm.length, lPos + loseNorm.length + 45).split(/[,.;!?]/)[0];
      if (SOLO_WIN_VERB_RE.test(after)) {
        return { valid: false, reason: 'Attributed victory to the losing team' };
      }
      const before = normRecap.slice(Math.max(0, lPos - 30), lPos);
      if (/\b(?:victory|win|triumph)\s+for\s*$/i.test(before)) {
        return { valid: false, reason: 'Attributed victory to the losing team' };
      }
      if (/\b(?:led|leading|guided|guiding|carried|carrying|powered|propelled)\s*$/i.test(before) && /\bto\s+(?:a\s+)?(?:win|victory|triumph)\b/.test(after)) {
        return { valid: false, reason: 'Attributed victory to the losing team' };
      }
    }
  }

  // 3. Winning team attributed solo defeat
  for (const wPos of winPositions) {
    const after = normRecap.slice(wPos + winNorm.length, wPos + winNorm.length + 35).split(/[,.;!?]/)[0];
    if (SOLO_LOSS_VERB_RE.test(after)) {
      return { valid: false, reason: 'Attributed defeat to the winning team' };
    }
  }

  // 4. Player-level reversal check on nemesis_broken (e.g. "<loserName> beat <winnerName>")
  if (topAngle && topAngle.type === 'nemesis_broken' && topAngle.winnerName && topAngle.loserName) {
    const pWinNorm = normalizeRecapTextForMatch(topAngle.winnerName);
    const pLoseNorm = normalizeRecapTextForMatch(topAngle.loserName);
    if (pWinNorm.length >= 3 && pLoseNorm.length >= 3 && pWinNorm !== pLoseNorm) {
      const pWinPos = findEntityOccurrences(normRecap, pWinNorm);
      const pLosePos = findEntityOccurrences(normRecap, pLoseNorm);
      for (const lPos of pLosePos) {
        for (const wPos of pWinPos) {
          if (lPos < wPos) {
            const between = normRecap.slice(lPos + pLoseNorm.length, wPos);
            if (!/[,.;!?]/.test(between) && ACTIVE_WIN_RE.test(between) && !PASSIVE_LOSS_RE.test(between)) {
              return { valid: false, reason: 'Reversed player nemesis outcome' };
            }
          } else if (wPos < lPos) {
            const between = normRecap.slice(wPos + pWinNorm.length, lPos);
            if (!/[,.;!?]/.test(between) && PASSIVE_LOSS_RE.test(between)) {
              return { valid: false, reason: 'Reversed player nemesis outcome' };
            }
          }
        }
      }
    }
  }

  return { valid: true, reason: null };
}

function parseRecapResponse(rawText, knownTeamNames = []) {
  let recapText = '';
  try {
    const cleaned = String(rawText || '').replace(/^```json\s*/i, '').replace(/\s*```$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    recapText = parsed.recap || cleaned;
  } catch (e) {
    recapText = String(rawText || '').replace(/[{}"]/g, '').trim();
  }
  if (recapText) {
    // Mask punctuation inside known team names & initials (e.g. "C.F.", "Can Jure Mark a goal?")
    // so the 1-sentence cap never truncates mid-team-name.
    let masked = recapText.replace(/\b(?:[A-Z]\.){2,}/g, m => m.replace(/\./g, '_'));
    for (const rawName of (knownTeamNames || [])) {
      const name = String(rawName || '').trim();
      if (name.length >= 3) {
        const safe = name.replace(/[.!?]/g, '_');
        masked = masked.split(name).join(safe);
      }
    }
    const sentenceMatch = masked.match(/^.*?[.!?](?:\s|$)/);
    if (sentenceMatch && sentenceMatch[0] && sentenceMatch[0].trim().length > 10) {
      recapText = recapText.slice(0, sentenceMatch[0].trim().length).trim();
    }
  }
  return recapText;
}

/** 5. Item 33: Match Recap Blurbs */
exports.generateMatchRecap = functions.runWith({ timeoutSeconds: 120 }).https.onCall(async (data, context) => {
  try {
    assertOrganizer(context);

    const matchId = data && data.matchId ? String(data.matchId).trim() : '';
    if (!matchId) {
      throw new functions.https.HttpsError('invalid-argument', 'Match ID is required.');
    }

    const keyDoc = await db.collection('config').doc('gemini').get();
    if (!keyDoc.exists || !keyDoc.data().apiKey) {
      throw new functions.https.HttpsError('failed-precondition', 'Gemini API key is not configured.');
    }
    const apiKey = keyDoc.data().apiKey;

    const metaDoc = await db.collection('config').doc('gemini_meta').get();
    const selectedModel = (metaDoc.exists && metaDoc.data().selectedModel) ? metaDoc.data().selectedModel : MODEL_FALLBACK_CHAIN[0];

    // Fetch all matches and players for deterministic timeline & stats
    const matchesSnap = await db.collection('matches_v2').get();
    const allMatches = [];
    matchesSnap.forEach(d => {
      allMatches.push({ id: d.id, ...d.data() });
    });

    const targetMatch = allMatches.find(m => m.id === matchId);
    if (!targetMatch) {
      throw new functions.https.HttpsError('not-found', 'Match document not found.');
    }

    const playersSnap = await db.collection('players_v2').get();
    const nameMap = new Map();
    playersSnap.forEach(d => {
      nameMap.set(d.id, d.data().displayName || d.id);
    });
    const getName = (id) => nameMap.get(id) || id;

    // Compute deterministic angle
    const angleRes = computeMatchAngles(allMatches, matchId, getName);

    // Step 2: Silence Threshold - if no angle cleared threshold, store null recap
    if (angleRes.isSilent || !angleRes.topAngle) {
      await db.collection('matches_v2').doc(matchId).update({
        recap: null,
        recapAngle: null,
        recapScore: angleRes.highestScore,
        recapModel: null,
        recapGeneratedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return {
        ok: true,
        recap: null,
        angle: null,
        score: angleRes.highestScore,
        isSilent: true,
        reason: angleRes.silenceReason
      };
    }

    const topAngle = angleRes.topAngle;
    const outcome = buildMatchOutcomeContext(targetMatch, topAngle, getName);

    // Step 3: Minimal 1-Sentence Prompt with Ground-Truth Outcome
    const prompt = `You are the official match reporter for the Elderly Support recreational football league in Amsterdam.
Write a single, compelling ONE-SENTENCE match recap highlighting the specific angle and verified facts below.

${outcome.promptBlock}

SELECTED MATCH ANGLE (${topAngle.type}):
${topAngle.facts}

STRICT FACTUAL RULES:
1. Exactly ONE sentence. Never write two sentences.
2. Focus ONLY on the specified angle and figures above. Do NOT invent goals, player actions, storylines, or outside context.
3. NEVER mention jersey, team marker, or shirt colors (e.g. do not mention "blue team", "red-clad", "yellow", etc.).
4. NEVER open with the match date or location/venue.
5. NEVER list full lineups or players not mentioned in the angle above.
6. NEVER restate the full scoreline unless the scoreline is the angle itself.
7. Tone: natural, engaging, witty, concise. Play along with playful team names if fitting.
8. NEVER swap the winning team and losing team. Only the verified winning team won; if the result is a DRAW, neither team won.
9. Return strict JSON:
{"recap": "Single sentence recap text."}
`;

    let geminiRes = await callGeminiWithFallback(apiKey, prompt, selectedModel);
    let recapText = parseRecapResponse(geminiRes.text, outcome.teamNames);
    let validation = validateRecapOutcome(recapText, outcome, topAngle);

    if (!validation.valid) {
      console.warn(`generateMatchRecap validation failed (${validation.reason}); retrying once for match ${matchId}:`, recapText);
      const correctionPrompt = `${prompt}
CORRECTION REQUIRED — YOUR PREVIOUS DRAFT FAILED FACT CHECKING:
- Error: ${validation.reason}
- Rejected draft: "${recapText}"
- Rewrite the single sentence so it strictly obeys the VERIFIED MATCH OUTCOME above (${outcome.isDraw ? 'DRAW — neither team won' : `WINNING TEAM: ${outcome.winnerTeamName}; LOSING TEAM: ${outcome.loserTeamName}`}).
`;
      const retryRes = await callGeminiWithFallback(apiKey, correctionPrompt, selectedModel);
      const retryText = parseRecapResponse(retryRes.text, outcome.teamNames);
      const retryValidation = validateRecapOutcome(retryText, outcome, topAngle);
      if (retryValidation.valid) {
        geminiRes = retryRes;
        recapText = retryText;
        validation = retryValidation;
      } else {
        console.warn(`generateMatchRecap retry still invalid (${retryValidation.reason}); falling back to deterministic facts for match ${matchId}:`, retryText);
        const rawFacts = String(topAngle.facts || '').trim();
        recapText = /[.!?]$/.test(rawFacts) ? rawFacts : `${rawFacts}.`;
      }
    }

    // Store cached recap, angle, score, model on match document
    const now = admin.firestore.FieldValue.serverTimestamp();
    await db.collection('matches_v2').doc(matchId).update({
      recap: recapText,
      recapAngle: topAngle.type,
      recapScore: topAngle.score,
      recapModel: geminiRes.modelUsed,
      recapGeneratedAt: now
    });

    return {
      ok: true,
      recap: recapText,
      angle: topAngle.type,
      score: topAngle.score,
      modelUsed: geminiRes.modelUsed,
      fellBackFrom: geminiRes.fellBackFrom || null
    };
  } catch (err) {
    console.error('generateMatchRecap error:', err);
    if (err instanceof functions.https.HttpsError) {
      throw err;
    }
    throw new functions.https.HttpsError('internal', err.message || 'Failed to generate recap.');
  }
});

/** 6. Item 34: Natural Language Stats Query */
exports.queryStats = functions.runWith({ timeoutSeconds: 120 }).https.onCall(async (data, context) => {
  assertOrganizer(context);

  const question = data && data.question ? String(data.question).trim() : '';
  if (!question) {
    throw new functions.https.HttpsError('invalid-argument', 'Question cannot be empty.');
  }
  if (question.length > 1000) {
    throw new functions.https.HttpsError('invalid-argument', 'Question exceeds 1,000 character limit.');
  }

  const keyDoc = await db.collection('config').doc('gemini').get();
  if (!keyDoc.exists || !keyDoc.data().apiKey) {
    throw new functions.https.HttpsError('failed-precondition', 'Gemini API key is not configured.');
  }
  const apiKey = keyDoc.data().apiKey;

  const metaDoc = await db.collection('config').doc('gemini_meta').get();
  const selectedModel = (metaDoc.exists && metaDoc.data().selectedModel) ? metaDoc.data().selectedModel : MODEL_FALLBACK_CHAIN[0];

  // Fetch match and player database to compute authoritative stats
  const [matchesSnap, playersSnap] = await Promise.all([
    db.collection('matches_v2').get(),
    db.collection('players_v2').get()
  ]);

  const nameMap = new Map();
  const playersRegistry = new Map();
  playersSnap.forEach(d => {
    const p = d.data();
    nameMap.set(d.id, p.displayName || d.id);
    playersRegistry.set(d.id, { id: d.id, displayName: p.displayName || d.id, aliases: p.aliases || [] });
  });

  const getName = (id) => nameMap.get(id) || id;

  // 1. Sort matches chronologically for Elo and Streaks
  const allMatchesList = [];
  matchesSnap.forEach(doc => {
    const d = doc.data();
    if (d.teams && d.teams.length >= 2) {
      allMatchesList.push({ id: doc.id, ...d });
    }
  });

  allMatchesList.sort((a, b) => {
    const tA = a.date ? (a.date.toDate ? a.date.toDate().getTime() : new Date(a.date).getTime()) : 0;
    const tB = b.date ? (b.date.toDate ? b.date.toDate().getTime() : new Date(b.date).getTime()) : 0;
    if (tA !== tB) return tA - tB;
    return a.id.localeCompare(b.id);
  });

  // 2. Compute Elo Ratings, H2H, Streaks, and Duos
  const eloData = computeEloRatings(allMatchesList);
  const playerStats = {};
  const duos = {};
  const h2h = {}; // h2h[p1][p2] = { against: 0, wonAgainst: 0, lostTo: 0, drawn: 0 }
  const streaks = {}; // streaks[pId] = { current: { type: 'W'|'L'|'D', count: 0 }, maxW: 0, maxUnbeaten: 0, maxL: 0, currentUnbeaten: 0 }
  const stdMatches = [];
  let totalStdGoals = 0;
  const venuesStats = {};

  const initPlayer = (pId) => {
    if (!playerStats[pId]) {
      playerStats[pId] = { id: pId, name: getName(pId), played: 0, won: 0, drawn: 0, lost: 0, pts: 0, gf: 0, ga: 0, stdPlayed: 0 };
    }
    if (!streaks[pId]) {
      streaks[pId] = { currentType: '', currentCount: 0, maxW: 0, maxUnbeaten: 0, maxL: 0, curW: 0, curUnbeaten: 0, curL: 0 };
    }
    if (!h2h[pId]) {
      h2h[pId] = {};
    }
  };

  allMatchesList.forEach(m => {
    const loc = m.location || 'Unknown';
    if (!venuesStats[loc]) venuesStats[loc] = { matches: 0, stdMatches: 0, totalGoals: 0 };
    venuesStats[loc].matches++;

    if (m.type === 'Standard') {
      stdMatches.push(m);
      const tA = m.teams[0], tB = m.teams[1];
      const sA = tA.score || 0, sB = tB.score || 0;
      totalStdGoals += sA + sB;
      venuesStats[loc].stdMatches++;
      venuesStats[loc].totalGoals += sA + sB;

      const pA = tA.players || [];
      const pB = tB.players || [];

      pA.forEach(initPlayer);
      pB.forEach(initPlayer);

      // Basic stats & streaks
      [ { team: tA, opp: tB, myS: sA, opS: sB, myP: pA, opP: pB },
        { team: tB, opp: tA, myS: sB, opS: sA, myP: pB, opP: pA }
      ].forEach(({ myS, opS, myP, opP }) => {
        const pts = myS > opS ? 3 : (myS === opS ? 1 : 0);
        const res = myS > opS ? 'W' : (myS === opS ? 'D' : 'L');

        myP.forEach(p => {
          playerStats[p].played++;
          playerStats[p].stdPlayed++;
          playerStats[p].pts += pts;
          playerStats[p].gf += myS;
          playerStats[p].ga += opS;
          if (pts === 3) playerStats[p].won++;
          else if (pts === 1) playerStats[p].drawn++;
          else playerStats[p].lost++;

          // Streaks
          const st = streaks[p];
          if (res === 'W') {
            st.curW++;
            st.curUnbeaten++;
            st.curL = 0;
            if (st.curW > st.maxW) st.maxW = st.curW;
            if (st.curUnbeaten > st.maxUnbeaten) st.maxUnbeaten = st.curUnbeaten;
          } else if (res === 'D') {
            st.curW = 0;
            st.curUnbeaten++;
            st.curL = 0;
            if (st.curUnbeaten > st.maxUnbeaten) st.maxUnbeaten = st.curUnbeaten;
          } else {
            st.curW = 0;
            st.curUnbeaten = 0;
            st.curL++;
            if (st.curL > st.maxL) st.maxL = st.curL;
          }
          if (st.currentType === res) st.currentCount++;
          else { st.currentType = res; st.currentCount = 1; }

          // Head-to-head vs Opponents
          opP.forEach(op => {
            if (!h2h[p][op]) h2h[p][op] = { against: 0, wonAgainst: 0, lostTo: 0, drawn: 0 };
            h2h[p][op].against++;
            if (pts === 3) h2h[p][op].wonAgainst++;
            else if (pts === 0) h2h[p][op].lostTo++;
            else h2h[p][op].drawn++;
          });
        });

        // Duos
        const sortedP = [...myP].sort();
        for (let i = 0; i < sortedP.length; i++) {
          for (let j = i + 1; j < sortedP.length; j++) {
            const key = `${sortedP[i]}__${sortedP[j]}`;
            if (!duos[key]) duos[key] = { p1: getName(sortedP[i]), p2: getName(sortedP[j]), played: 0, won: 0 };
            duos[key].played++;
            if (pts === 3) duos[key].won++;
          }
        }
      });
    } else {
      // Tournament format
      const teams = m.teams || [];
      teams.forEach(t => (t.players || []).forEach(initPlayer));

      teams.forEach((t) => {
        const pts = t.points !== undefined ? t.points : (t.rank === 1 ? 3 : (t.rank === 2 ? 1 : 0));
        const res = pts >= 3 ? 'W' : (pts === 1 ? 'D' : 'L');

        (t.players || []).forEach(p => {
          playerStats[p].played++;
          playerStats[p].pts += pts;
          if (res === 'W') playerStats[p].won++;
          else if (res === 'D') playerStats[p].drawn++;
          else playerStats[p].lost++;
        });

        // Duos
        const sortedP = [...(t.players || [])].sort();
        for (let i = 0; i < sortedP.length; i++) {
          for (let j = i + 1; j < sortedP.length; j++) {
            const key = `${sortedP[i]}__${sortedP[j]}`;
            if (!duos[key]) duos[key] = { p1: getName(sortedP[i]), p2: getName(sortedP[j]), played: 0, won: 0 };
            duos[key].played++;
            if (res === 'W') duos[key].won++;
          }
        }
      });
    }
  });

  const leagueAvgGF = (stdMatches.length > 0) ? (totalStdGoals / (stdMatches.length * 2)) : 0;

  const playerList = Object.values(playerStats).map(p => {
    const ppg = p.played > 0 ? (p.pts / p.played).toFixed(2) : '0.00';
    const wr = p.played > 0 ? Math.round((p.won / p.played) * 100) : 0;
    const avgGF = p.stdPlayed > 0 ? (p.gf / p.stdPlayed).toFixed(2) : '0.00';
    const deltaGF = (Number(avgGF) - leagueAvgGF).toFixed(2);
    const elo = Math.round((eloData.ratings && eloData.ratings[p.id] !== undefined) ? eloData.ratings[p.id] : STARTING_ELO);
    const eloMatches = (eloData.matchCounts && eloData.matchCounts[p.id] !== undefined) ? eloData.matchCounts[p.id] : 0;
    const isProvisional = eloMatches < MIN_GAMES_RANKED_ELO;

    const streakData = computePlayerStreaksAndForm(allMatchesList, p.id, playersRegistry);
    const rivalryData = computeNemesisAndRivalry(allMatchesList, p.id, playersRegistry, getName);
    const lastRes = streakData.history.length > 0 ? streakData.history[streakData.history.length - 1].result : 'W';
    const curCount = lastRes === 'W' ? streakData.curW : (lastRes === 'L' ? streakData.curL : streakData.curU);

    const opponents = Object.entries(rivalryData.opposed || {})
      .map(([opId, rec]) => ({
        opponent: getName(opId),
        playedAgainst: rec.played,
        lostTo: rec.lost,
        wonAgainst: rec.won,
        drawn: rec.drawn,
        lossRate: rec.played > 0 ? Math.round((rec.lost / rec.played) * 100) : 0
      }))
      .sort((a, b) => (b.lostTo !== a.lostTo ? b.lostTo - a.lostTo : b.playedAgainst - a.playedAgainst));

    const topNemesis = rivalryData.nemesis;

    return {
      name: p.name,
      played: p.played,
      stdPlayed: p.stdPlayed,
      won: p.won,
      drawn: p.drawn,
      lost: p.lost,
      points: p.pts,
      ppg,
      winRate: `${wr}%`,
      eloRating: elo,
      isProvisionalElo: isProvisional,
      currentStreak: `${curCount} ${lastRes}`,
      longestWinStreak: streakData.maxW,
      longestUnbeatenStreak: streakData.maxU,
      goalsForPerGame: avgGF,
      curseImpactDeltaGF: deltaGF,
      topNemesis: topNemesis ? `${topNemesis.name} (Lost ${topNemesis.lost} of ${topNemesis.played} games opposed)` : 'None',
      detailedHeadToHeadVsOpponents: opponents.slice(0, 8)
    };
  }).sort((a, b) => b.points - a.points);

  const duoList = Object.values(duos)
    .filter(d => d.played >= 3)
    .map(d => ({
      pair: `${d.p1} & ${d.p2}`,
      played: d.played,
      won: d.won,
      winRate: `${Math.round((d.won / d.played) * 100)}%`
    })).sort((a, b) => b.played - a.played);

  // Curse Stat ranking (players with >= 5 standard matches)
  const curseRankings = [...playerList]
    .filter(p => p.stdPlayed >= 5)
    .sort((a, b) => Number(a.curseImpactDeltaGF) - Number(b.curseImpactDeltaGF));

  const mostCursedPlayer = curseRankings.length > 0 ? curseRankings[0] : null;
  const mostBlessedPlayer = curseRankings.length > 0 ? curseRankings[curseRankings.length - 1] : null;

  const statsContext = {
    totalMatchesRecorded: allMatchesList.length,
    standardMatches: stdMatches.length,
    leagueAverageGoalsPerTeamMatch: leagueAvgGF.toFixed(2),
    mostCursedPlayer: mostCursedPlayer ? `${mostCursedPlayer.name} (${mostCursedPlayer.curseImpactDeltaGF} team GF/game vs league avg)` : null,
    mostBlessedPlayer: mostBlessedPlayer ? `${mostBlessedPlayer.name} (+${mostBlessedPlayer.curseImpactDeltaGF} team GF/game vs league avg)` : null,
    eloLeaderboard: [...playerList].filter(p => !p.isProvisionalElo).sort((a, b) => b.eloRating - a.eloRating).slice(0, 10).map(p => `${p.name}: ${p.eloRating} Elo (${p.played} games)`),
    playersSummary: playerList,
    topDuosByGamesTogether: duoList.slice(0, 15),
    bestDuosByWinRate: [...duoList].sort((a, b) => parseInt(b.winRate) - parseInt(a.winRate)).slice(0, 10),
    worstDuosByWinRate: [...duoList].sort((a, b) => parseInt(a.winRate) - parseInt(b.winRate)).slice(0, 10),
    venues: Object.entries(venuesStats).map(([v, s]) => ({ venue: v, matches: s.matches, avgGoals: s.stdMatches > 0 ? (s.totalGoals / s.stdMatches).toFixed(1) : 'N/A' }))
  };

  const prompt = `You are the stats assistant for the Elderly Support recreational football league in Amsterdam.
Answer the question accurately using ONLY the official computed figures below.

OFFICIAL COMPUTED LEAGUE DATA:
${JSON.stringify(statsContext)}

STRICT RULES:
1. Answer ONLY using facts and figures explicitly present in the data above.
2. Quote exact numbers, win rates, and records verbatim.
3. If the user presents two hypothetical lineups or asks who would win a matchup between specific teams/players:
   - Identify each player in the data (resolving nicknames/aliases like Dani G -> Daniel Gomez, Dani M -> Daniel Müller, Patrick (Ref) -> Patrick).
   - Compare the two teams using their players' official Elo ratings, win rates, and points per game from the data.
   - Give an analytical prediction explaining which team has the statistical advantage based on those numbers.
4. If the data does not contain the answer (e.g. height, age, player positions, weather), state clearly that the official league data does not track that information.
5. Keep your response concise (2-4 sentences max), friendly, and direct.
6. Output strict JSON with key "answer":
{"answer": "Your direct response here."}

USER QUESTION:
"""${question}"""
`;

  const geminiRes = await callGeminiWithFallback(apiKey, prompt, selectedModel);
  let answerText = '';
  try {
    const parsed = parseJsonObject(geminiRes.text);
    answerText = parsed.answer || parsed.response || parsed.text || '';
  } catch (e) {
    throw new functions.https.HttpsError('internal', `Failed to parse stats assistant response (${geminiRes.modelUsed}).`);
  }
  if (!answerText) {
    throw new functions.https.HttpsError('internal', 'Stats assistant returned an empty answer.');
  }

  return {
    ok: true,
    answer: answerText,
    modelUsed: geminiRes.modelUsed,
    fellBackFrom: geminiRes.fellBackFrom || null
  };
});

/** 8. Item 36: Alias Suggestion on Player Creation */
exports.suggestAliases = functions.https.onCall(async (data, context) => {
  assertOrganizer(context);

  const displayName = data && data.displayName ? String(data.displayName).trim() : '';
  if (!displayName || displayName.length < 2) {
    throw new functions.https.HttpsError('invalid-argument', 'Valid display name is required.');
  }

  const keyDoc = await db.collection('config').doc('gemini').get();
  if (!keyDoc.exists || !keyDoc.data().apiKey) {
    throw new functions.https.HttpsError('failed-precondition', 'Gemini API key is not configured.');
  }
  const apiKey = keyDoc.data().apiKey;

  const metaDoc = await db.collection('config').doc('gemini_meta').get();
  const selectedModel = (metaDoc.exists && metaDoc.data().selectedModel) ? metaDoc.data().selectedModel : MODEL_FALLBACK_CHAIN[0];

  // Fetch all existing aliases to prevent collisions
  const playersSnap = await db.collection('players_v2').get();
  const existingAliases = new Set();
  playersSnap.forEach(d => {
    const p = d.data();
    if (p.displayName) existingAliases.add(p.displayName.toLowerCase());
    (p.aliases || []).forEach(a => existingAliases.add(String(a).toLowerCase()));
  });

  const prompt = `Given the football player display name "${displayName}", suggest up to 8 common alias variations (shortened first names, initial forms like "Dani G", common spelling variations, accent-free versions).

EXISTING USED ALIASES IN THE LEAGUE (DO NOT SUGGEST ANY OF THESE):
${JSON.stringify(Array.from(existingAliases).slice(0, 150))}

RULES:
1. Return strict JSON with key "suggestions" containing an array of lowercase strings.
2. Do not include any name from the existing aliases list.
3. Example format: {"suggestions": ["dani", "dani g", "daniel g"]}
`;

  const geminiRes = await callGeminiWithFallback(apiKey, prompt, selectedModel);
  let suggestions = [];
  try {
    const parsed = parseJsonObject(geminiRes.text);
    suggestions = Array.isArray(parsed.suggestions) ? parsed.suggestions : [];
  } catch (e) {
    suggestions = [];
  }

  // Server-side validation: ensure lowercase, no collisions with existing aliases
  const validated = suggestions
    .map(s => String(s).toLowerCase().trim())
    .filter(s => s.length >= 2 && s.length <= 30 && !existingAliases.has(s));

  return {
    ok: true,
    suggestions: validated,
    modelUsed: geminiRes.modelUsed
  };
});

/** 9. Item 37: Data Health Audit */
exports.auditDataHealth = functions.https.onCall(async (data, context) => {
  assertOrganizer(context);

  const keyDoc = await db.collection('config').doc('gemini').get();
  if (!keyDoc.exists || !keyDoc.data().apiKey) {
    throw new functions.https.HttpsError('failed-precondition', 'Gemini API key is not configured.');
  }
  const apiKey = keyDoc.data().apiKey;

  const metaDoc = await db.collection('config').doc('gemini_meta').get();
  const selectedModel = (metaDoc.exists && metaDoc.data().selectedModel) ? metaDoc.data().selectedModel : MODEL_FALLBACK_CHAIN[0];

  const matchesSnap = await db.collection('matches_v2').get();
  const rawMatches = [];
  matchesSnap.forEach(d => rawMatches.push({ id: d.id, ...d.data() }));

  const summary = {
    totalMatches: rawMatches.length,
    standardMatches: rawMatches.filter(m => m.type === 'Standard').length,
    tournamentMatches: rawMatches.filter(m => m.type === 'Tournament').length,
    missingDates: rawMatches.filter(m => !m.date).map(m => m.id),
    missingVenues: rawMatches.filter(m => !m.location).map(m => m.id),
    unusualLineupSizes: rawMatches
      .filter(m => (m.teams || []).some(t => !t.players || t.players.length < 3 || t.players.length > 8))
      .map(m => {
        const dt = getMatchDate(m);
        return { id: m.id, date: isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10) };
      }),
    highScores: rawMatches.filter(m => m.type === 'Standard' && (m.teams || []).some(t => t.score >= 15)).map(m => ({ id: m.id, scores: m.teams.map(t => t.score) }))
  };

  const prompt = `You are a database integrity auditor for the Elderly Support recreational football league.
Review the following aggregated summary of the match database and provide 3-5 concise, advisory diagnostic bullet points on data health, potential anomalies, and consistency observations.

DATABASE SUMMARY:
${JSON.stringify(summary, null, 2)}

Return strict JSON:
{"bullets": ["First diagnostic observation...", "Second observation..."]}
`;

  const geminiRes = await callGeminiWithFallback(apiKey, prompt, selectedModel);
  let reportText = '';
  try {
    const parsed = parseJsonObject(geminiRes.text);
    const bullets = Array.isArray(parsed.bullets) ? parsed.bullets.map(b => String(b).trim()).filter(Boolean) : [];
    reportText = bullets.length > 0 ? bullets.map(b => `• ${b}`).join('\n') : String(parsed.report || geminiRes.text).trim();
  } catch (e) {
    reportText = geminiRes.text.trim();
  }

  return {
    ok: true,
    report: reportText,
    modelUsed: geminiRes.modelUsed
  };
});

/** 10. Item 39: Scheduled & On-Demand Firestore Backup to Cloud Storage */
async function performFirestoreBackup() {
  // Never back up config/gemini (which holds the secret Gemini API key) or retired collections
  const collectionsToBackup = ['matches_v2', 'players_v2', 'locations', 'fixtures', 'roasts'];
  const safeConfigDocs = ['gemini_meta', 'roast_settings'];
  const backupData = {
    project: 'elderly-support-league',
    takenAt: new Date().toISOString(),
    collections: {}
  };

  for (const coll of collectionsToBackup) {
    const snap = await db.collection(coll).get();
    backupData.collections[coll] = [];
    snap.forEach(doc => {
      backupData.collections[coll].push({ id: doc.id, ...doc.data() });
    });
  }

  backupData.collections.config = [];
  for (const docId of safeConfigDocs) {
    const docSnap = await db.collection('config').doc(docId).get();
    if (docSnap.exists) {
      backupData.collections.config.push({ id: docSnap.id, ...docSnap.data() });
    }
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `backups/backup-${timestamp}.json`;
  const jsonContent = JSON.stringify(backupData, null, 2);

  const bucket = admin.storage().bucket();
  const file = bucket.file(filename);
  await file.save(jsonContent, {
    contentType: 'application/json',
    metadata: {
      cacheControl: 'no-cache',
      metadata: {
        matchesCount: String(backupData.collections.matches_v2.length),
        playersCount: String(backupData.collections.players_v2.length)
      }
    }
  });

  return {
    filename,
    sizeBytes: Buffer.byteLength(jsonContent, 'utf8'),
    matchesCount: backupData.collections.matches_v2.length,
    playersCount: backupData.collections.players_v2.length,
    locationsCount: (backupData.collections.locations || []).length,
    takenAt: backupData.takenAt
  };
}

exports.triggerBackup = functions.https.onCall(async (data, context) => {
  assertAdmin(context);
  try {
    const result = await performFirestoreBackup();
    return { ok: true, ...result };
  } catch (err) {
    throw new functions.https.HttpsError('internal', `Backup failed: ${err.message}`);
  }
});

exports.scheduledBackup = functions.pubsub.schedule('every sunday 03:00').timeZone('Europe/Amsterdam').onRun(async (context) => {
  const result = await performFirestoreBackup();
  console.log('Weekly automated Firestore backup complete:', result.filename, `(${result.sizeBytes} bytes)`);
  return null;
});

/* ======================================================================
   ITEM 42: FIXTURES, ROAST STUDIO & PREDICTION LIFECYCLE
   ====================================================================== */

const ROAST_THRESHOLD = 0.60;

/** Deterministic Roast Angle Candidate Finder */
function computeRoastAngles(allMatches, playersList, optOutIds = []) {
  const sorted = [...allMatches].sort((a, b) => {
    const tA = getMatchTime(a);
    const tB = getMatchTime(b);
    if (tA !== tB) return tA - tB;
    return (a.id || '').localeCompare(b.id || '');
  });

  const nameMap = new Map();
  playersList.forEach(p => {
    nameMap.set(p.id, p.displayName || p.id);
  });
  const getName = (id) => nameMap.get(id) || id;

  const caps = {};
  const currentStreaks = {}; // { w: 0, l: 0, u: 0 }
  const lastPlayedDate = {};
  const h2h = {}; // p1__p2: ['W','L',...]
  const duoRecords = {}; // p1__p2: { played, won }

  const latestTime = sorted.length > 0 ? getMatchTime(sorted[sorted.length - 1]) : Date.now();
  const latestDate = new Date(latestTime);

  for (const m of sorted) {
    const mDate = getMatchDate(m);
    if (!m.teams || m.teams.length < 2) continue;

    if (m.type === 'Standard') {
      const tA = m.teams[0], tB = m.teams[1];
      const pA = tA.players || [], pB = tB.players || [];
      const sA = tA.score || 0, sB = tB.score || 0;
      const resA = sA > sB ? 'W' : (sA === sB ? 'D' : 'L');
      const resB = sB > sA ? 'W' : (sB === sA ? 'D' : 'L');

      [...pA, ...pB].forEach(p => {
        caps[p] = (caps[p] || 0) + 1;
        lastPlayedDate[p] = mDate;
      });

      // Streaks
      pA.forEach(p => {
        if (!currentStreaks[p]) currentStreaks[p] = { w: 0, l: 0, u: 0, winless: 0 };
        if (resA === 'W') { currentStreaks[p].w++; currentStreaks[p].u++; currentStreaks[p].l = 0; currentStreaks[p].winless = 0; }
        else if (resA === 'D') { currentStreaks[p].w = 0; currentStreaks[p].u++; currentStreaks[p].l = 0; currentStreaks[p].winless++; }
        else { currentStreaks[p].w = 0; currentStreaks[p].u = 0; currentStreaks[p].l++; currentStreaks[p].winless++; }
      });
      pB.forEach(p => {
        if (!currentStreaks[p]) currentStreaks[p] = { w: 0, l: 0, u: 0, winless: 0 };
        if (resB === 'W') { currentStreaks[p].w++; currentStreaks[p].u++; currentStreaks[p].l = 0; currentStreaks[p].winless = 0; }
        else if (resB === 'D') { currentStreaks[p].w = 0; currentStreaks[p].u++; currentStreaks[p].l = 0; currentStreaks[p].winless++; }
        else { currentStreaks[p].w = 0; currentStreaks[p].u = 0; currentStreaks[p].l++; currentStreaks[p].winless++; }
      });

      // Duos
      [ { team: pA, res: resA }, { team: pB, res: resB } ].forEach(({ team, res }) => {
        const sP = [...team].sort();
        for (let i = 0; i < sP.length; i++) {
          for (let j = i + 1; j < sP.length; j++) {
            const key = `${sP[i]}__${sP[j]}`;
            if (!duoRecords[key]) duoRecords[key] = { p1: sP[i], p2: sP[j], played: 0, won: 0, drawn: 0 };
            duoRecords[key].played++;
            if (res === 'W') duoRecords[key].won++;
            else if (res === 'D') duoRecords[key].drawn++;
          }
        }
      });

      // H2H
      pA.forEach(p1 => {
        pB.forEach(p2 => {
          const k1 = `${p1}__${p2}`;
          const k2 = `${p2}__${p1}`;
          if (!h2h[k1]) h2h[k1] = [];
          if (!h2h[k2]) h2h[k2] = [];
          h2h[k1].push(resA);
          h2h[k2].push(resB);
        });
      });
    } else {
      m.teams.forEach((t, tIdx) => {
        const pts = t.points !== undefined ? t.points : (t.rank === 1 ? 3 : (t.rank === 2 ? 1 : 0));
        const res = pts >= 3 ? 'W' : (pts === 1 ? 'D' : 'L');
        const pList = t.players || [];
        pList.forEach(p => {
          caps[p] = (caps[p] || 0) + 1;
          lastPlayedDate[p] = mDate;
          if (!currentStreaks[p]) currentStreaks[p] = { w: 0, l: 0, u: 0, winless: 0 };
          if (res === 'W') { currentStreaks[p].w++; currentStreaks[p].u++; currentStreaks[p].l = 0; currentStreaks[p].winless = 0; }
          else if (res === 'D') { currentStreaks[p].w = 0; currentStreaks[p].u++; currentStreaks[p].l = 0; currentStreaks[p].winless++; }
          else { currentStreaks[p].w = 0; currentStreaks[p].u = 0; currentStreaks[p].l++; currentStreaks[p].winless++; }
        });

        const sP = [...pList].sort();
        for (let i = 0; i < sP.length; i++) {
          for (let j = i + 1; j < sP.length; j++) {
            const key = `${sP[i]}__${sP[j]}`;
            if (!duoRecords[key]) duoRecords[key] = { p1: sP[i], p2: sP[j], played: 0, won: 0, drawn: 0 };
            duoRecords[key].played++;
            if (res === 'W') duoRecords[key].won++;
            else if (res === 'D') duoRecords[key].drawn++;
          }
        }

        const myRank = t.rank !== undefined ? t.rank : (pts >= 3 ? 1 : (pts === 1 ? 2 : 3));
        m.teams.forEach((otherT, oIdx) => {
          if (oIdx === tIdx) return;
          const oppPts = otherT.points !== undefined ? otherT.points : (otherT.rank === 1 ? 3 : (otherT.rank === 2 ? 1 : 0));
          const oppRank = otherT.rank !== undefined ? otherT.rank : (oppPts >= 3 ? 1 : (oppPts === 1 ? 2 : 3));
          const h2hRes = myRank < oppRank ? 'W' : (myRank === oppRank ? 'D' : 'L');
          pList.forEach(p1 => {
            (otherT.players || []).forEach(p2 => {
              const k1 = `${p1}__${p2}`;
              if (!h2h[k1]) h2h[k1] = [];
              h2h[k1].push(h2hRes);
            });
          });
        });
      });
    }
  }

  // Compute 30-day Elo delta
  const thirtyDaysAgoMs = latestTime - (30 * 24 * 60 * 60 * 1000);
  const priorMatches = sorted.filter(m => getMatchTime(m) < thirtyDaysAgoMs);
  const eloPrior = computeEloRatings(priorMatches).ratings || {};
  const eloCurrent = computeEloRatings(sorted).ratings || {};

  const candidates = [];

  // Angle 1: Losing Streak (Straight Losses)
  Object.entries(currentStreaks).forEach(([pId, s]) => {
    if (optOutIds.includes(pId)) return;
    if (s.l >= 3) {
      const score = Math.min(0.95, Number((0.45 + s.l * 0.12).toFixed(2)));
      candidates.push({
        angleType: 'losing_streak',
        targetPlayerId: pId,
        targetPlayerName: getName(pId),
        score,
        facts: `${getName(pId)} has lost ${s.l} consecutive matches in a row`,
        rawMetric: `${s.l} straight losses`
      });
    }
  });

  // Angle 2: Ghost of the League (Absent Regular)
  Object.entries(caps).forEach(([pId, count]) => {
    if (optOutIds.includes(pId)) return;
    if (count >= 8 && lastPlayedDate[pId]) {
      const diffMs = latestTime - lastPlayedDate[pId].getTime();
      const days = Math.round(diffMs / (1000 * 60 * 60 * 24));
      if (days >= 35) {
        const score = Math.min(0.92, Number((0.48 + days * 0.005).toFixed(2)));
        const lastSeenIso = lastPlayedDate[pId].toISOString().slice(0, 10);
        candidates.push({
          angleType: 'ghost',
          targetPlayerId: pId,
          targetPlayerName: getName(pId),
          score,
          facts: `${getName(pId)} (${count} career caps) has not appeared for ${days} days (last seen ${lastSeenIso})`,
          rawMetric: `${days} days absent`
        });
      }
    }
  });

  // Angle 3: Cold Duo / Worst Partnership
  Object.values(duoRecords).forEach(d => {
    if (optOutIds.includes(d.p1) || optOutIds.includes(d.p2)) return;
    if (d.played >= 4) {
      const wr = Math.round((d.won / d.played) * 100);
      if (wr <= 30) {
        const score = Math.min(0.90, Number((0.50 + (30 - wr) * 0.012 + d.played * 0.02).toFixed(2)));
        candidates.push({
          angleType: 'worst_duo',
          targetPlayerId: `${d.p1}__${d.p2}`,
          targetPlayerName: `${getName(d.p1)} & ${getName(d.p2)}`,
          score,
          facts: `${getName(d.p1)} and ${getName(d.p2)} have won only ${d.won} of their ${d.played} matches together (${wr}% win rate)`,
          rawMetric: `${d.won}W-${d.drawn || 0}D-${d.played - d.won - (d.drawn || 0)}L (${wr}%)`
        });
      }
    }
  });

  // Angle 4: Elo Slide / Form Collapse
  Object.keys(eloCurrent).forEach(pId => {
    if (optOutIds.includes(pId)) return;
    const cur = Math.round(eloCurrent[pId] || STARTING_ELO);
    const prev = Math.round(eloPrior[pId] || STARTING_ELO);
    const delta = cur - prev;
    if (delta <= -35 && (caps[pId] || 0) >= 5) {
      const drop = Math.abs(delta);
      const score = Math.min(0.90, Number((0.45 + drop * 0.006).toFixed(2)));
      candidates.push({
        angleType: 'elo_slide',
        targetPlayerId: pId,
        targetPlayerName: getName(pId),
        score,
        facts: `${getName(pId)}'s Elo rating dropped by ${drop} points over the last 30 days (from ${prev} to ${cur})`,
        rawMetric: `${delta} Elo in 30 days`
      });
    }
  });

  // Angle 5: Severe Nemesis
  Object.entries(h2h).forEach(([key, history]) => {
    const [p1, p2] = key.split('__');
    if (optOutIds.includes(p1) || optOutIds.includes(p2)) return;
    let trailingLosses = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      if (history[i] === 'L') trailingLosses++;
      else break;
    }
    if (trailingLosses >= 3) {
      const score = Math.min(0.95, Number((0.50 + trailingLosses * 0.11).toFixed(2)));
      candidates.push({
        angleType: 'nemesis',
        targetPlayerId: p1,
        targetPlayerName: getName(p1),
        score,
        facts: `${getName(p1)} has suffered ${trailingLosses} straight defeats against ${getName(p2)}`,
        rawMetric: `${trailingLosses} straight losses vs ${getName(p2)}`
      });
    }
  });

  // Angle 6: Winless Drought
  Object.entries(currentStreaks).forEach(([pId, s]) => {
    if (optOutIds.includes(pId)) return;
    if (s.winless >= 4 && s.l < s.winless) {
      const score = Math.min(0.88, Number((0.45 + s.winless * 0.08).toFixed(2)));
      candidates.push({
        angleType: 'cold_streak',
        targetPlayerId: pId,
        targetPlayerName: getName(pId),
        score,
        facts: `${getName(pId)} has gone ${s.winless} consecutive matches without a single win`,
        rawMetric: `${s.winless} games winless`
      });
    }
  });

  // Angle 7: Wildcard / Rookie Debutant (0 or 1 caps)
  playersList.forEach(p => {
    if (optOutIds.includes(p.id)) return;
    const count = caps[p.id] || 0;
    if (count <= 1) {
      const score = count === 0 ? 0.78 : 0.72;
      candidates.push({
        angleType: 'wildcard_rookie',
        targetPlayerId: p.id,
        targetPlayerName: p.displayName || p.id,
        score,
        facts: `${p.displayName || p.id} is an unproven wildcard newcomer with ${count} career appearances. Stepping into the Elderly Support league with zero verified track record.`,
        rawMetric: count === 0 ? 'Unproven Debutant (0 caps)' : 'Rookie (1 cap)'
      });
    }
  });

  candidates.sort((a, b) => b.score - a.score);
  return candidates.map(c => ({
    ...c,
    belowThreshold: c.score < ROAST_THRESHOLD
  }));
}

exports.computeRoastAngles = computeRoastAngles;

function isTargetOptedOut(targetPlayerId, targetPlayerName, optedOutIds = [], playersNameMap = new Map()) {
  const optSet = new Set((optedOutIds || []).map(x => String(x).trim().toLowerCase()).filter(Boolean));
  if (optSet.size === 0) return false;

  const idParts = String(targetPlayerId || '').split('__').map(s => s.trim().toLowerCase()).filter(Boolean);
  if (idParts.some(part => optSet.has(part))) return true;

  const optedOutNames = new Set();
  for (const id of optSet) {
    const disp = playersNameMap.get(id);
    if (disp) optedOutNames.add(String(disp).trim().toLowerCase());
  }
  const rawName = String(targetPlayerName || '').trim().toLowerCase();
  if (rawName && (optSet.has(rawName) || optedOutNames.has(rawName))) return true;
  const nameParts = rawName.split(/\s*&\s*/).map(s => s.trim()).filter(Boolean);
  if (nameParts.some(np => optSet.has(np) || optedOutNames.has(np))) return true;

  return false;
}

/** 8. Item 42: Get Scored Roast Angle Candidates */
exports.getRoastAngleCandidates = functions.https.onCall(async (data, context) => {
  assertOrganizer(context);

  const matchesSnap = await db.collection('matches_v2').get();
  const allMatches = [];
  matchesSnap.forEach(d => allMatches.push({ id: d.id, ...d.data() }));

  const playersSnap = await db.collection('players_v2').get();
  const playersList = [];
  playersSnap.forEach(d => playersList.push({ id: d.id, ...d.data() }));

  const settingsDoc = await db.collection('config').doc('roast_settings').get();
  const settings = settingsDoc.exists ? settingsDoc.data() : { intensity: 3, allowProfanity: false, optedOutPlayerIds: [] };
  const optOutList = settings.optedOutPlayerIds || [];

  const candidates = computeRoastAngles(allMatches, playersList, optOutList);
  const isOwnerCaller = callerEmail(context) === OWNER_EMAIL.toLowerCase();

  return {
    ok: true,
    candidates,
    threshold: ROAST_THRESHOLD,
    settings: isOwnerCaller ? settings : null
  };
});

/** 9. Item 42: Generate 3 Roast Variants */
exports.generateRoastVariants = functions.https.onCall(async (data, context) => {
  assertOrganizer(context);

  const angleType = data && data.angleType ? String(data.angleType).trim() : '';
  const targetPlayerId = data && data.targetPlayerId ? String(data.targetPlayerId).trim() : '';
  const targetPlayerName = data && data.targetPlayerName ? String(data.targetPlayerName).trim() : '';
  const facts = data && data.facts ? String(data.facts).trim() : '';

  if (!facts || !targetPlayerName) {
    throw new functions.https.HttpsError('invalid-argument', 'Target player name and verified facts are required.');
  }

  // Enforce owner-only roast safety settings server-side
  const [settingsDoc, playersSnap] = await Promise.all([
    db.collection('config').doc('roast_settings').get(),
    db.collection('players_v2').get()
  ]);
  const settings = settingsDoc.exists ? settingsDoc.data() : { intensity: 3, allowProfanity: false, optedOutPlayerIds: [] };
  const playersNameMap = new Map();
  playersSnap.forEach(d => playersNameMap.set(d.id.toLowerCase(), d.data().displayName || d.id));

  if (isTargetOptedOut(targetPlayerId, targetPlayerName, settings.optedOutPlayerIds || [], playersNameMap)) {
    throw new functions.https.HttpsError('permission-denied', 'Target player has opted out of roasts.');
  }

  const rawIntensity = data && data.intensity !== undefined ? Number(data.intensity) : Number(settings.intensity || 3);
  const intensity = Number.isFinite(rawIntensity) ? Math.min(5, Math.max(1, Math.round(rawIntensity))) : 3;
  const allowProfanity = Boolean(settings.allowProfanity);

  const keyDoc = await db.collection('config').doc('gemini').get();
  if (!keyDoc.exists || !keyDoc.data().apiKey) {
    throw new functions.https.HttpsError('failed-precondition', 'Gemini API key is not configured.');
  }
  const apiKey = keyDoc.data().apiKey;

  const metaDoc = await db.collection('config').doc('gemini_meta').get();
  const selectedModel = (metaDoc.exists && metaDoc.data().selectedModel) ? metaDoc.data().selectedModel : MODEL_FALLBACK_CHAIN[0];

  const intensityGuide = {
    1: 'Gentle, friendly ribbing with warmth and affectionate banter. Low sting.',
    2: 'Light banter, funny observational tease.',
    3: 'Playful bite, sharp, dry wit, classic comedy roast. Medium sting.',
    4: 'Savage humor, punchy comedic burn with sharp delivery.',
    5: 'Scorched earth, merciless comedic roast. Maximum hilarity and burn.'
  }[intensity] || 'Sharp, playful comedy roast.';

  const profanityRule = allowProfanity
    ? 'Moderate playful swearing/slang is permitted if natural to locker room banter.'
    : 'Strictly NO profanity or vulgar slurs.';

  const prompt = `You are the resident comedic roaster for the Elderly Support recreational football league in Amsterdam.
Write 3 DISTINCT, witty, hilarious roast variants targeting ${targetPlayerName} based STRICTLY on the verified facts below.

VERIFIED FACTUAL RECORD:
${facts}

INTENSITY LEVEL (${intensity}/5):
${intensityGuide}

CONTENT & PROFANITY RULES:
1. ${profanityRule}
2. CITE THE FACTS in the record above (e.g. rookie debut, 0 caps, loss count, days absent, win rate, or Elo drop). If this is a wildcard rookie with no verified history, mock their rookie status, mystery skill level, and the harsh league initiation awaiting them. Do NOT invent fake stats.
3. Keep each roast variant concise (1 to 2 punchy sentences maximum).
4. Tone: clever, witty, memorable, banter-heavy.
5. Return strictly JSON in this schema:
{
  "variants": [
    { "id": 1, "text": "First punchy roast option..." },
    { "id": 2, "text": "Second distinct comedic angle..." },
    { "id": 3, "text": "Third witty variant..." }
  ]
}
`;

  const geminiRes = await callGeminiWithFallback(apiKey, prompt, selectedModel);
  let variants = [];
  try {
    const parsed = parseJsonObject(geminiRes.text);
    const rawList = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.variants) ? parsed.variants : []);
    variants = rawList
      .map((v, idx) => {
        const text = typeof v === 'string' ? v.trim() : String((v && (v.text || v.roast || v.variant)) || '').trim();
        return text ? { id: (v && v.id) || (idx + 1), text } : null;
      })
      .filter(Boolean);
  } catch (e) {
    throw new functions.https.HttpsError('internal', `Failed to parse roast variants JSON (${geminiRes.modelUsed}).`);
  }
  if (variants.length === 0) {
    throw new functions.https.HttpsError('internal', 'No roast variants returned by AI.');
  }

  return {
    ok: true,
    variants,
    modelUsed: geminiRes.modelUsed
  };
});

/** 10. Item 42: Publish Roast */
exports.publishRoast = functions.https.onCall(async (data, context) => {
  assertOrganizer(context);

  const roastText = data && data.roastText ? String(data.roastText).trim() : '';
  const targetPlayerId = data && data.targetPlayerId ? String(data.targetPlayerId).trim() : '';
  const targetPlayerName = data && data.targetPlayerName ? String(data.targetPlayerName).trim() : '';
  const angleType = data && data.angleType ? String(data.angleType).trim() : 'custom';
  const facts = data && data.facts ? String(data.facts).trim() : '';
  const rawIntensity = data && data.intensity !== undefined ? Number(data.intensity) : 3;
  const intensity = Number.isFinite(rawIntensity) ? Math.min(5, Math.max(1, Math.round(rawIntensity))) : 3;

  if (!roastText || !targetPlayerName) {
    throw new functions.https.HttpsError('invalid-argument', 'Roast text and target player are required.');
  }

  const [settingsDoc, playersSnap] = await Promise.all([
    db.collection('config').doc('roast_settings').get(),
    db.collection('players_v2').get()
  ]);
  const settings = settingsDoc.exists ? settingsDoc.data() : { optedOutPlayerIds: [] };
  const playersNameMap = new Map();
  playersSnap.forEach(d => playersNameMap.set(d.id.toLowerCase(), d.data().displayName || d.id));

  if (isTargetOptedOut(targetPlayerId, targetPlayerName, settings.optedOutPlayerIds || [], playersNameMap)) {
    throw new functions.https.HttpsError('permission-denied', 'Target player has opted out of roasts.');
  }

  const now = admin.firestore.FieldValue.serverTimestamp();
  const docRef = db.collection('roasts').doc();
  await docRef.set({
    roastText,
    targetPlayerId,
    targetPlayerName,
    angleType,
    facts,
    intensity,
    status: 'published',
    publishedAt: now,
    createdAt: now
  });

  return { ok: true, roastId: docRef.id };
});

function computeThreeWayWinProb(eloList) {
  if (!Array.isArray(eloList) || eloList.length === 0) return 33;
  const maxElo = Math.max(...eloList);
  const weights = eloList.map(r => Math.pow(10, (r - maxElo) / 400));
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum <= 0) return 33;
  return Math.round((weights[0] / sum) * 100);
}

/** 11. Item 42: Generate Fixture Preview & Immutable Prediction */
exports.generateFixturePreview = functions.https.onCall(async (data, context) => {
  assertOrganizer(context);

  const squads = data && data.squads ? data.squads : [];
  const venue = data && data.venue ? String(data.venue).trim() : 'Sportgebouw Bibian Mentel';
  const fixtureDate = data && data.date ? String(data.date).trim() : '';
  const rawIntensity = data && data.intensity !== undefined ? Number(data.intensity) : 3;
  const intensity = Number.isFinite(rawIntensity) ? Math.min(5, Math.max(1, Math.round(rawIntensity))) : 3;

  if (!Array.isArray(squads) || squads.length < 2) {
    throw new functions.https.HttpsError('invalid-argument', 'At least two squads are required for a fixture preview.');
  }

  const matchesSnap = await db.collection('matches_v2').get();
  const allMatches = [];
  matchesSnap.forEach(d => allMatches.push({ id: d.id, ...d.data() }));

  const playersSnap = await db.collection('players_v2').get();
  const nameMap = new Map();
  playersSnap.forEach(d => nameMap.set(d.id, d.data().displayName || d.id));
  const getName = (id) => nameMap.get(id) || id;

  const eloData = computeEloRatings(allMatches);
  const ratings = eloData.ratings || {};

  const squadStats = squads.map((sq, sIdx) => {
    const pList = sq.players || [];
    const pNames = pList.map(getName);
    const avgElo = pList.length > 0 ? Math.round(pList.reduce((sum, p) => sum + (ratings[p] || STARTING_ELO), 0) / pList.length) : STARTING_ELO;
    return {
      name: sq.name || `Squad ${String.fromCharCode(65 + sIdx)}`,
      players: pList,
      playerNames: pNames,
      avgElo
    };
  });

  // Calculate predicted favorite from average Elo
  let predictedWinner = '';
  let winProbability = 50;
  let matchDetailsSquads = '';

  if (squadStats.length >= 3) {
    const sorted = [...squadStats].sort((a, b) => b.avgElo - a.avgElo);
    predictedWinner = sorted[0].name;
    winProbability = computeThreeWayWinProb(sorted.map(s => s.avgElo));

    matchDetailsSquads = squadStats.map((sq, idx) =>
      `- SQUAD ${idx + 1}: ${sq.name} (Average Elo: ${sq.avgElo}) — Lineup: ${sq.playerNames.join(', ')}`
    ).join('\n');
  } else {
    const sqA = squadStats[0];
    const sqB = squadStats[1];
    const eloDiff = sqA.avgElo - sqB.avgElo;
    const expWinA = computeExpectedScore(sqA.avgElo, sqB.avgElo);
    predictedWinner = eloDiff >= 0 ? sqA.name : sqB.name;
    winProbability = Math.round((eloDiff >= 0 ? expWinA : (1 - expWinA)) * 100);

    matchDetailsSquads = [
      `- SQUAD 1: ${sqA.name} (Average Elo: ${sqA.avgElo}) — Lineup: ${sqA.playerNames.join(', ')}`,
      `- SQUAD 2: ${sqB.name} (Average Elo: ${sqB.avgElo}) — Lineup: ${sqB.playerNames.join(', ')}`
    ].join('\n');
  }

  const flaggedStoryline = squadStats.length >= 3
    ? `3-Way Tournament: ${squadStats.map(s => `${s.name} (avg ${s.avgElo})`).join(' vs ')}`
    : `${squadStats[0].name} (avg ${squadStats[0].avgElo} Elo) vs ${squadStats[1].name} (avg ${squadStats[1].avgElo} Elo). Key rivalry clash.`;

  const keyDoc = await db.collection('config').doc('gemini').get();
  if (!keyDoc.exists || !keyDoc.data().apiKey) {
    throw new functions.https.HttpsError('failed-precondition', 'Gemini API key is not configured.');
  }
  const apiKey = keyDoc.data().apiKey;

  const metaDoc = await db.collection('config').doc('gemini_meta').get();
  const selectedModel = (metaDoc.exists && metaDoc.data().selectedModel) ? metaDoc.data().selectedModel : MODEL_FALLBACK_CHAIN[0];

  const toneGuide = {
    1: 'Warm, gentlemanly, dignified punditry with light banter.',
    2: 'Confident, mildly teasing punditry.',
    3: 'Pompous, sharp-tongued, supremely confident, theatrical.',
    4: 'Cutting, dramatic, ruthless punditry.',
    5: 'Scorched-earth, mercilessly arrogant Commissioner decree.'
  }[intensity] || 'Pompous, supremely confident, entertaining, authoritative, slightly theatrical.';

  const formatLabel = squadStats.length >= 3 ? '3-Team Tournament' : 'Standard Match';
  const prompt = `You are "The Commissioner", the pompous, sharp-tongued, all-knowing authoritative executive of the Elderly Support recreational football league in Amsterdam.
Write a 2 to 3 sentence official Match Preview & Prediction for the upcoming scheduled fixture (${formatLabel}).

MATCH DETAILS:
- Venue: ${venue}
- Date: ${fixtureDate || 'Upcoming Weekend'}
${matchDetailsSquads}
- COMPUTED FAVORITE: ${predictedWinner} (${winProbability}% win probability based on team Elo ratings)

STRICT COMMISSIONER GUIDELINES:
1. Tone (Intensity ${intensity}/5): ${toneGuide}
2. Explicitly state your unwavering prediction: pick ${predictedWinner} to win.
3. Reference the specific players or team strengths. Never mention jersey colors.
4. Keep it to 2–3 sharp, highly readable sentences.
5. Return strictly JSON:
{
  "preview": "Your authoritative 2-3 sentence preview text ending with a bold prediction.",
  "previewAngle": "Team Elo Clash"
}
`;

  const geminiRes = await callGeminiWithFallback(apiKey, prompt, selectedModel);
  let previewText = '';
  let previewAngle = 'Elo Differential';
  try {
    const parsed = parseJsonObject(geminiRes.text);
    previewText = String(parsed.preview || '').trim();
    previewAngle = String(parsed.previewAngle || 'Elo Differential').trim();
  } catch (e) {
    throw new functions.https.HttpsError('internal', `Failed to parse fixture preview JSON (${geminiRes.modelUsed}).`);
  }
  if (!previewText) {
    throw new functions.https.HttpsError('internal', 'Fixture preview returned empty text.');
  }

  return {
    ok: true,
    preview: previewText,
    predictedWinner,
    predictedWinnerOdds: winProbability,
    previewAngle,
    storyline: flaggedStoryline,
    squadStats,
    modelUsed: geminiRes.modelUsed
  };
});

/** 12. Item 42: Save / Publish Fixture */
exports.saveFixture = functions.https.onCall(async (data, context) => {
  assertOrganizer(context);

  const fixtureId = (data && data.fixtureId) ? String(data.fixtureId).trim() : db.collection('fixtures').doc().id;
  const status = (data && data.status) ? String(data.status).trim() : 'draft';
  const venue = (data && data.venue) ? String(data.venue).trim() : 'Sportgebouw Bibian Mentel';
  const squads = data && data.squads ? data.squads : [];
  const preview = data && data.preview ? String(data.preview).trim() : null;
  const previewAngle = data && data.previewAngle ? String(data.previewAngle).trim() : null;
  const predictedWinner = data && data.predictedWinner ? String(data.predictedWinner).trim() : null;
  const rawOdds = (data && data.predictedWinnerOdds !== undefined && data.predictedWinnerOdds !== null) ? Number(data.predictedWinnerOdds) : null;
  const predictedWinnerOdds = (rawOdds !== null && Number.isFinite(rawOdds)) ? rawOdds : null;
  const predictionModel = data && data.predictionModel ? String(data.predictionModel).trim() : null;
  const dateRaw = data && data.date ? data.date : null;

  const allowedStatuses = ['draft', 'scheduled', 'played', 'archived'];
  if (!allowedStatuses.includes(status)) {
    throw new functions.https.HttpsError('invalid-argument', `Invalid fixture status "${status}".`);
  }
  if (!Array.isArray(squads) || squads.length < 2) {
    throw new functions.https.HttpsError('invalid-argument', 'At least two squads are required.');
  }

  let timestamp = null;
  if (dateRaw) {
    const d = new Date(dateRaw);
    if (!isNaN(d.getTime())) {
      timestamp = admin.firestore.Timestamp.fromDate(d);
    }
  }
  if (!timestamp) timestamp = admin.firestore.Timestamp.now();

  const docRef = db.collection('fixtures').doc(fixtureId);
  const existingSnap = await docRef.get();
  if (existingSnap.exists) {
    const existingStatus = existingSnap.data().status;
    if (existingStatus && existingStatus !== 'draft') {
      throw new functions.https.HttpsError(
        'failed-precondition',
        `Cannot overwrite frozen fixture prediction once status is "${existingStatus}".`
      );
    }
  }

  const now = admin.firestore.FieldValue.serverTimestamp();
  const fixtureData = {
    status,
    venue,
    squads,
    preview,
    previewAngle,
    predictedWinner,
    predictedWinnerOdds,
    predictionModel,
    date: timestamp,
    updatedAt: now
  };

  if (!existingSnap.exists) {
    fixtureData.createdAt = now;
    fixtureData.matchId = null;
    fixtureData.predictionResult = null;
  }

  if (status === 'scheduled' && (!existingSnap.exists || existingSnap.data().status !== 'scheduled')) {
    fixtureData.publishedAt = now;
  }

  await docRef.set(fixtureData, { merge: true });

  return { ok: true, fixtureId };
});

function evaluateFixturePrediction(fData, mData) {
  let winningTeam = null;
  let actualWinner = null;

  if (mData && mData.type === 'Standard' && Array.isArray(mData.teams) && mData.teams.length >= 2) {
    const tA = mData.teams[0];
    const tB = mData.teams[1];
    if ((tA.score || 0) > (tB.score || 0)) {
      winningTeam = tA;
      actualWinner = tA.teamName || 'Squad A';
    } else if ((tB.score || 0) > (tA.score || 0)) {
      winningTeam = tB;
      actualWinner = tB.teamName || 'Squad B';
    } else {
      actualWinner = 'Draw';
    }
  } else if (mData && Array.isArray(mData.teams) && mData.teams.length > 0) {
    const r1 = mData.teams.find(t => t.rank === 1) || mData.teams[0];
    winningTeam = r1;
    actualWinner = r1.teamName || 'Squad A';
  }

  let predictionResult = 'wrong';
  const predName = (fData && fData.predictedWinner) ? String(fData.predictedWinner).trim() : '';

  if (predName && actualWinner && actualWinner !== 'Draw') {
    const squads = Array.isArray(fData && fData.squads) ? fData.squads : [];
    const predictedSquad = squads.find(sq => String(sq.name || '').trim().toLowerCase() === predName.toLowerCase());
    const winPlayers = new Set(Array.isArray(winningTeam && winningTeam.players) ? winningTeam.players : []);

    // Prefer player-ID overlap against the winning match team when squads carry player IDs
    const squadsHavePlayers = squads.some(sq => Array.isArray(sq.players) && sq.players.length > 0);
    if (predictedSquad && squadsHavePlayers && winPlayers.size > 0) {
      let bestSquad = null;
      let bestOverlap = -1;
      for (const sq of squads) {
        const overlap = (sq.players || []).filter(p => winPlayers.has(p)).length;
        if (overlap > bestOverlap) {
          bestOverlap = overlap;
          bestSquad = sq;
        }
      }
      if (bestOverlap > 0 && bestSquad === predictedSquad) {
        predictionResult = 'correct';
      }
    } else if (predName.toLowerCase() === actualWinner.toLowerCase()) {
      predictionResult = 'correct';
    }
  }

  return { actualWinner, predictionResult };
}

/** 13. Item 42: Resolve Fixture to Match (Evaluate Prediction) */
exports.resolveFixtureToMatch = functions.https.onCall(async (data, context) => {
  assertOrganizer(context);

  const fixtureId = data && data.fixtureId ? String(data.fixtureId).trim() : '';
  const matchId = data && data.matchId ? String(data.matchId).trim() : '';

  if (!fixtureId || !matchId) {
    throw new functions.https.HttpsError('invalid-argument', 'Fixture ID and Match ID are required.');
  }

  const fixtureSnap = await db.collection('fixtures').doc(fixtureId).get();
  if (!fixtureSnap.exists) {
    throw new functions.https.HttpsError('not-found', 'Fixture not found.');
  }

  const fData = fixtureSnap.data();
  if (fData.status !== 'scheduled') {
    throw new functions.https.HttpsError('failed-precondition', `Only scheduled fixtures can be resolved (current status: "${fData.status}").`);
  }

  const matchSnap = await db.collection('matches_v2').doc(matchId).get();
  if (!matchSnap.exists) {
    throw new functions.https.HttpsError('not-found', 'Match document not found.');
  }

  const mData = matchSnap.data();
  const { actualWinner, predictionResult } = evaluateFixturePrediction(fData, mData);

  const now = admin.firestore.FieldValue.serverTimestamp();
  await db.collection('fixtures').doc(fixtureId).update({
    status: 'played',
    matchId,
    actualWinner,
    predictionResult,
    resolvedAt: now
  });

  // Attach fixture preview and immutable prediction result to the match document
  await db.collection('matches_v2').doc(matchId).update({
    linkedFixtureId: fixtureId,
    preview: fData.preview || null,
    predictedWinner: fData.predictedWinner || null,
    predictionResult,
    predictionModel: fData.predictionModel || null
  });

  return {
    ok: true,
    fixtureId,
    matchId,
    predictedWinner: fData.predictedWinner,
    actualWinner,
    predictionResult
  };
});

/** 14. Item 42: Archive Fixture */
exports.archiveFixture = functions.https.onCall(async (data, context) => {
  assertOrganizer(context);

  const fixtureId = data && data.fixtureId ? String(data.fixtureId).trim() : '';
  if (!fixtureId) {
    throw new functions.https.HttpsError('invalid-argument', 'Fixture ID is required.');
  }

  const docRef = db.collection('fixtures').doc(fixtureId);
  const snap = await docRef.get();
  if (!snap.exists) {
    throw new functions.https.HttpsError('not-found', 'Fixture not found.');
  }

  const now = admin.firestore.FieldValue.serverTimestamp();
  await docRef.update({
    status: 'archived',
    archivedAt: now
  });

  return { ok: true, fixtureId };
});

/** 15. Item 42: Save Roast Settings */
exports.saveRoastSettings = functions.https.onCall(async (data, context) => {
  assertAdmin(context);

  const rawIntensity = (data && data.intensity !== undefined) ? Number(data.intensity) : 3;
  const intensity = Number.isFinite(rawIntensity) ? Math.min(5, Math.max(1, Math.round(rawIntensity))) : 3;
  const allowProfanity = Boolean(data && data.allowProfanity);
  const rawOptOut = Array.isArray(data && data.optedOutPlayerIds) ? data.optedOutPlayerIds : [];
  const optedOutPlayerIds = Array.from(new Set(
    rawOptOut.filter(x => typeof x === 'string').map(x => x.trim()).filter(Boolean)
  ));

  const now = admin.firestore.FieldValue.serverTimestamp();
  await db.collection('config').doc('roast_settings').set({
    intensity,
    allowProfanity,
    optedOutPlayerIds,
    updatedAt: now
  }, { merge: true });

  return { ok: true };
});

function hasExportedMatchChanged(beforeData, afterData) {
  if (!beforeData || !afterData) return true;
  const normDate = (d) => {
    if (!d) return null;
    if (typeof d.toMillis === 'function') return d.toMillis();
    if (typeof d._seconds === 'number') return d._seconds * 1000;
    if (typeof d.seconds === 'number') return d.seconds * 1000;
    return String(d);
  };
  const project = (m) => JSON.stringify({
    date: normDate(m.date),
    location: m.location || null,
    type: m.type || null,
    youtubeLink: m.youtubeLink || null,
    teams: m.teams || []
  });
  return project(beforeData) !== project(afterData);
}

/** 16. Phase 7: Event-driven public league data refresh */
exports.onMatchWritten = functions
  .runWith({ secrets: ['GITHUB_DISPATCH_TOKEN'] })
  .firestore
  .document('matches_v2/{matchId}')
  .onWrite(async (change, context) => {
    // Skip redundant dispatches when only recap/prediction metadata was added after save
    if (change.before.exists && change.after.exists && !hasExportedMatchChanged(change.before.data(), change.after.data())) {
      console.log(`onMatchWritten: only metadata changed for ${context.params.matchId}; skipping GitHub dispatch.`);
      return;
    }
    try {
      const token = process.env.GITHUB_DISPATCH_TOKEN || (functions.config().github && functions.config().github.dispatch_token);
      if (!token) {
        console.warn('onMatchWritten: GITHUB_DISPATCH_TOKEN / github.dispatch_token not configured; skipping repository dispatch.');
        return;
      }
      const repoOwner = 'ccaannozturk';
      const repoName = 'elderlysupport';
      const url = `https://api.github.com/repos/${repoOwner}/${repoName}/dispatches`;

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Accept': 'application/vnd.github+json',
          'Authorization': `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'ElderlySupport-CloudFunction'
        },
        body: JSON.stringify({
          event_type: 'match-changed',
          client_payload: {
            matchId: context.params.matchId,
            timestamp: new Date().toISOString()
          }
        })
      });

      if (!response.ok) {
        const errText = await response.text();
        console.error(`onMatchWritten: GitHub dispatch failed with HTTP ${response.status}: ${errText}`);
      } else {
        console.log(`onMatchWritten: GitHub dispatch successfully sent for match ${context.params.matchId}`);
      }
    } catch (err) {
      console.error('onMatchWritten: error sending GitHub dispatch', err);
    }
  });

