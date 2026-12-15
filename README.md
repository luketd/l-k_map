# War map: USA 25 and Americae XIV, scanned daily

Once a day a GitHub Actions job logs in to Lords and Knights with a scanner account, sweeps the whole map of each world (the same read-only call the game makes when you pan the map, about 70 requests 1.5 s apart per world), and commits the result here.

Opening the site shows a world picker. **View only** needs no password. **Open full map** (OP planning) asks for `MAP_PASSWORD`. The world data itself is public in this repo, so the password is a convenience gate, not security; OP plans and paint marks are only ever stored in each person's own browser.

| File | What it is |
|---|---|
| `index.html` | The war map (view-only or full with OP planner). |
| `changes.html` | Daily changes, alliance growth, player history. |
| `lk-unlock.js` | The world picker and full-map password check. |
| `worlds.json` | The list of worlds. |
| `worlds/<id>/snapshots/YYYY-MM-DD.json.gz` | One full scan per day, kept forever. |
| `worlds/<id>/changes/YYYY-MM-DD.json.gz` | What changed since the previous scan. |
| `worlds/<id>/history.json.gz` | One row per player, alliance and world per day. |
| `worlds/<id>/manifest.json`, `gate.json` | Which days exist; the full-map password check. |

World ids: USA 25 = 364, Americae XIV = 356. To add or remove a world, edit `LK_WORLDS` in `.github/workflows/daily-scan.yml`.

## Setup

1. **Scanner account**: log it in once at lordsandknights.com and enter **each** world (USA 25 and Americae XIV) until you see your castle, so it has a lord there.
2. **Repository secrets** (Settings → Secrets and variables → Actions): `LK_LOGIN`, `LK_PASSWORD` (scanner account), `MAP_PASSWORD` (full map). Optional per-world full-map passwords: `MAP_PASSWORD_364`, `MAP_PASSWORD_356` (add them to the workflow env too).
3. **Actions** → **Daily map scan** → **Run workflow**. It runs by itself every day at about 5:20 AM Eastern after that.
4. **Pages**: Settings → Pages → Deploy from a branch → `main` / root.

Test the login for every world from your PC without writing any files: `node scripts/lk-map.mjs --login-test` (with `LK_LOGIN` and `LK_PASSWORD` set). Add `--world=356` to test one world.

## Things to know

- Changing `MAP_PASSWORD` is fine at any time; the next run updates the check.
- "Remember on this device" skips the picker next time. "Switch world" brings it back.
- If one world fails (e.g. the scanner hasn't joined it), the other is still scanned and committed; the run shows a red X.
- If any part of the map fails to load twice, the run stops without saving, so a half-scan never shows up as hundreds of "gone" castles. A failed run shows a red X in Actions and GitHub emails you.
- **Login fails with "Internal error"**: the game refuses a login for a short while after another session for the same account. Don't keep the scanner account open in a browser or the app around the scan time. The script waits and retries 4 times. If it still fails, set `LK_DEVICE_ID` to the device id of the browser you use for that account (F12 → Console on lordsandknights.com: `JSON.parse(localStorage['game-client-lordsandknights']).deviceId`).
- It's an automated client on the scanner account, which XYRALITY's terms may not allow. It only reads the map. Use a throwaway account.
