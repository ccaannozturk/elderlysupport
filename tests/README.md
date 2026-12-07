# Firestore rules tests

Assertions covering every collection the app touches and both permission
tiers, run against the official rules emulator. No production access, no
credentials.

```bash
npm i --no-save firebase-tools @firebase/rules-unit-testing firebase
npx firebase emulators:start --only firestore --project demo-esl-full   # default port 8080 from firebase.json
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node tests/firestore-rules.test.js
```

The test reads `firestore.rules` directly from the repository root and uses
`FIRESTORE_EMULATOR_HOST` (defaulting to `127.0.0.1:8080`). Exit code is
non-zero if any assertion mismatches.

It asserts the two-tier model explicitly: an organizer can create and update
matches and add players (with non-empty `displayName`) and venues, and see
drafts — but cannot delete anything (including locations), cannot rename or
delete a player, and cannot read the API key metadata or touch the roast safety
settings. Direct client creates/updates on `fixtures` and `roasts` are denied
for everyone (Cloud Functions only), while a signed-in stranger can do nothing
at all.

What it pins down, beyond the obvious allow/deny pairs:

- The public `fixtures` / `roasts` listeners must carry their `where` clause. An
  unconstrained listen is denied — that is the bug that hid the Roast and Next
  Game cards from everyone except the admin.
- `config/gemini` (the API key) is unreadable by every client, admin included.
  Only Cloud Functions reach it, through the Admin SDK.
- `config/gemini_meta` is admin-readable but client-unwritable.
- `validMatch()` really does reject a non-timestamp date, one team, and four.
- Legacy `matches` / `players` are frozen even for the admin.
