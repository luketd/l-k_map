# USA 25 war map, scanned daily

Once a day a GitHub Actions job logs in to Lords and Knights with a scanner account, sweeps the whole USA 25 map (the same read-only call the game makes when you pan the map, about 70 requests 1.5 s apart), and commits the result here.

**The repo is public, but the data is not readable.** Every scan, change and history file is encrypted (AES-256-GCM, key from a shared password) before it is committed. The map and the changes page ask for that password and decrypt in the browser.

| File | What it is |
|---|---|
| `index.html` | The war map and OP planner. Opens the newest scan after the password. |
| `changes.html` | Daily changes (castles conquered/taken/abandoned, alliance and player growth, alliance moves, new/gone players), alliance growth over 1/7/30 days, and per-player history. |
| `snapshots/YYYY-MM-DD.enc` | One full scan per day, encrypted, kept forever. |
| `changes/YYYY-MM-DD.enc` | What changed since the previous scan, encrypted. |
| `history.enc` | One row per player, alliance and world per day, encrypted. |
| `manifest.json` | Plain list of which days exist (no game data). |
| `crypto.json` | Salt and a password check value (no game data). |
| `lk-unlock.js` | The password screen and in-browser decryption. |

## Setup

1. **Repository secrets** (Settings → Secrets and variables → Actions):
   - `LK_LOGIN`, `LK_PASSWORD`: the scanner account's email and password. Secrets are never visible in a public repo or its logs.
   - `MAP_PASSWORD`: the password people type to open the map. Share it with whoever should see the map.
   - `LK_DEVICE_ID` (optional): see "Login fails" below.
2. **Actions** → **Daily USA 25 map scan** → **Run workflow**. It runs by itself every day at about 5:20 AM Eastern after that.
3. **Pages**: Settings → Pages → Deploy from a branch → `main` / root. The map is at `https://<user>.github.io/<repo>/`, changes at `…/changes.html`.

## Going public safely

Older commits may still hold plain data (the first upload had `data.json` and the Dec 11 scan unencrypted). Before you make the repo public, after one successful encrypted run, replace the history with a single clean commit:

```
git pull
git checkout --orphan clean
git add -A
git commit -m "USA 25 map (encrypted data)"
git branch -D main
git branch -m main
git push -f origin main
```

Then Settings → General → Danger Zone → Change visibility → Public.

## Things to know

- Changing `MAP_PASSWORD` later: the run will stop with "does not match", because the old files use the old password. Ask for a re-key script, or delete the `.enc` files, `history.enc` and `crypto.json` to start fresh.
- "Remember on this device" stores the derived key in that browser. "Lock" in the header forgets it.
- Paint colours and OP plans are saved in your browser only, not in the repo.
- If any part of the map fails to load twice, the run stops without saving, so a half-scan never shows up as hundreds of "gone" castles. A failed run shows a red X in Actions and GitHub emails you.
- **Login fails with "Internal error"**: the game refuses a login for a short while after another session for the same account. Don't keep the scanner account open in a browser or the app around the scan time. The script waits and retries 4 times. If it still fails, set `LK_DEVICE_ID` to the device id of the browser you use for that account (F12 → Console on lordsandknights.com: `JSON.parse(localStorage['game-client-lordsandknights']).deviceId`).
- It's an automated client on the scanner account, which XYRALITY's terms may not allow. It only reads the map. Use a throwaway account.
