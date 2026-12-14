#!/usr/bin/env node
/*
 * Daily USA 25 map scan.
 *  1. Logs in (lk-client.mjs) and sweeps MapAction/map chunk by chunk from the world centre,
 *     the same read-only call the game makes when you pan the map.
 *  2. Writes snapshots/YYYY-MM-DD.enc (the war map / OP planner loads the newest) and adds one row per
 *     player, alliance and world to history.enc.
 *  3. Compares with the previous snapshot and writes changes/YYYY-MM-DD.enc (shown by changes.html).
 *  Every data file is encrypted with MAP_PASSWORD (lk-crypto.mjs); only manifest.json (a list of dates)
 *  and crypto.json (salt + password check) are plain.
 *
 * Env: LK_LOGIN + LK_PASSWORD (or LK_PASSWORD_HASH), MAP_PASSWORD, optional LK_DEVICE_ID, LK_WORLD_ID (364), LK_TZ.
 * `node scripts/lk-map.mjs --diff-only`      rebuilds the newest changes file without logging in.
 * `node scripts/lk-map.mjs --encrypt-local`  encrypts plain snapshots/*.json.gz (e.g. the Dec 11 seed) and deletes them.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { LKClient } from './lk-client.mjs';
import { loadKey, encryptJson, decryptJson } from './lk-crypto.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORLD_ID = Number(process.env.LK_WORLD_ID || 364);
const TZ = process.env.LK_TZ || 'America/New_York';
const CFG = { chunkW: 48, chunkH: 72, start: [16384, 16384], delayMs: 1500, gapTolerance: 2, maxRequests: 600 };
const sleep = ms => new Promise(r => setTimeout(r, process.env.LK_FAST ? 0 : ms));
const localDate = d => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
const p = (...a) => path.join(ROOT, ...a);

// ---------- scan ----------
async function scan(client) {
  const habitats = new Map(), players = new Map(), alliances = new Map(), heroes = new Map();
  const merge = (store, arr) => (arr || []).forEach(o => store.set(String(o.id), Object.assign(store.get(String(o.id)) || {}, o)));
  const cx0 = Math.floor(CFG.start[0] / CFG.chunkW), cy0 = Math.floor(CFG.start[1] / CFG.chunkH);
  const queue = [[cx0, cy0, 0]], seen = new Set([`${cx0},${cy0}`]);
  let requests = 0, failed = 0, serverTime = null;
  const retried = new Set();
  const scanStarted = new Date().toISOString();
  while (queue.length && requests < CFG.maxRequests) {
    const [cx, cy, gap] = queue.shift();
    const x = cx * CFG.chunkW, y = cy * CFG.chunkH;
    let res = null;
    try { res = await client.call('MapAction/map', { mapX: x, mapY: y, mapWidth: CFG.chunkW, mapHeight: CFG.chunkH }); }
    catch (e) {
      console.warn(`chunk ${x},${y} failed: ${e.message}`);
      if (retried.has(`${cx},${cy}`)) failed++;
      else { retried.add(`${cx},${cy}`); queue.push([cx, cy, gap]); requests++; await sleep(CFG.delayMs * 5); continue; }
    }
    requests++;
    const D = (res && res.Data) || {};
    serverTime = (res && res.time) || serverTime;
    const n = (D.Habitat || []).length;
    merge(habitats, D.Habitat); merge(players, D.Player); merge(alliances, D.Alliance); merge(heroes, D.PlayerHero);
    // A failed chunk counts as non-empty so the sweep doesn't stop early around it.
    const nextGap = n > 0 || !res ? 0 : gap + 1;
    if (nextGap <= CFG.gapTolerance) {
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const k = `${cx + dx},${cy + dy}`;
        if (!seen.has(k)) { seen.add(k); queue.push([cx + dx, cy + dy, nextGap]); }
      }
    }
    if (requests % 10 === 0) console.log(`#${requests}: ${habitats.size} castles, ${players.size} players, queue ${queue.length}`);
    await sleep(CFG.delayMs);
  }
  // A missing chunk would show up tomorrow as hundreds of fake "gone" castles, so never save a partial scan.
  if (failed) throw new Error(`${failed} map chunk(s) failed twice; not saving a partial scan.`);
  if (requests >= CFG.maxRequests) throw new Error('Hit the request limit before the sweep finished; not saving.');
  console.log(`scan done: ${requests} requests (${failed} failed), ${habitats.size} castles, ${players.size} players, ${alliances.size} alliances`);
  const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined && o[k] !== null && o[k] !== '').map(k => [k, o[k]]));
  return {
    world: WORLD_ID, scanStarted, scanFinished: new Date().toISOString(), serverTime, requests,
    Habitat: [...habitats.values()].map(h => pick(h, ['id', 'name', 'mapX', 'mapY', 'points', 'publicHabitatType', 'player'])).map(h => ({ ...h, id: String(h.id) })),
    Player: [...players.values()].map(x => pick(x, ['id', 'nick', 'points', 'rank', 'alliance', 'isOnVacation', 'attackProtectionEndDate'])).map(x => ({ ...x, id: String(x.id) })),
    Alliance: [...alliances.values()].map(x => pick(x, ['id', 'name', 'points', 'rank', 'pointsAverage'])).map(x => ({ ...x, id: String(x.id) })),
    PlayerHero: [...heroes.values()].map(x => pick(x, ['id', 'player', 'habitat', 'heroIdentifier', 'level'])).map(x => ({ ...x, id: String(x.id) })),
  };
}

// ---------- storage (encrypted) ----------
let KEY = null;
const key = () => KEY || (KEY = loadKey(p('crypto.json'), process.env.MAP_PASSWORD));
const snapDir = p('snapshots');
function saveSnapshot(date, data) {
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(p('snapshots', `${date}.enc`), encryptJson(key(), data));
}
function loadSnapshot(date) {
  const f = p('snapshots', `${date}.enc`), plain = p('snapshots', `${date}.json.gz`);
  if (fs.existsSync(f)) return decryptJson(key(), fs.readFileSync(f));
  if (fs.existsSync(plain)) return JSON.parse(zlib.gunzipSync(fs.readFileSync(plain)).toString('utf8'));
  return null;
}
const snapshotDates = () => fs.existsSync(snapDir) ? [...new Set(fs.readdirSync(snapDir).map(f => (f.match(/^(\d{4}-\d{2}-\d{2})\.(enc|json\.gz)$/) || [])[1]).filter(Boolean))].sort() : [];
function encryptPlainSnapshots() {
  for (const d of snapshotDates()) {
    const plain = p('snapshots', `${d}.json.gz`);
    if (!fs.existsSync(plain)) continue;
    if (!fs.existsSync(p('snapshots', `${d}.enc`))) saveSnapshot(d, loadSnapshot(d));
    fs.unlinkSync(plain);
    console.log(`encrypted snapshots/${d}.enc and removed the plain copy`);
  }
}
function writeManifest(extra = {}) {
  const changes = fs.existsSync(p('changes')) ? fs.readdirSync(p('changes')).map(f => (f.match(/^(\d{4}-\d{2}-\d{2})\.enc$/) || [])[1]).filter(Boolean).sort() : [];
  const snaps = snapshotDates().filter(d => fs.existsSync(p('snapshots', `${d}.enc`)));
  fs.writeFileSync(p('manifest.json'), JSON.stringify({ world: WORLD_ID, latest: snaps[snaps.length - 1] || null, snapshots: snaps, changes, updated: new Date().toISOString(), ...extra }, null, 1) + '\n');
}

function index(snap) {
  const P = new Map(snap.Player.map(x => [String(x.id), x]));
  const A = new Map(snap.Alliance.map(x => [String(x.id), x]));
  const H = new Map(snap.Habitat.map(x => [String(x.id), x]));
  const castles = new Map(), aCastles = new Map(), members = new Map();
  // Forts (type 2) and cities (type 4) are counted on their own as well, per player and per alliance.
  const pForts = new Map(), pCities = new Map(), aForts = new Map(), aCities = new Map();
  const inc = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  for (const h of snap.Habitat) if (h.player != null) {
    const o = String(h.player); inc(castles, o);
    const a = P.get(o)?.alliance; if (a != null) inc(aCastles, String(a));
    const t = +h.publicHabitatType || 0;
    if (t === 2) { inc(pForts, o); if (a != null) inc(aForts, String(a)); }
    if (t === 4) { inc(pCities, o); if (a != null) inc(aCities, String(a)); }
  }
  for (const x of snap.Player) if (x.alliance != null) members.set(String(x.alliance), (members.get(String(x.alliance)) || 0) + 1);
  return { P, A, H, castles, aCastles, members, pForts, pCities, aForts, aCities };
}
// history.enc: { players: {cols, rows}, alliances: {cols, rows}, world: {cols, rows} }, one row per item per day.
function appendHistory(date, snap) {
  const f = p('history.enc');
  const H = fs.existsSync(f) ? decryptJson(key(), fs.readFileSync(f)) : {
    players: { cols: ['date', 'id', 'nick', 'points', 'rank', 'alliance', 'castles', 'vacation'], rows: [] },
    alliances: { cols: ['date', 'id', 'name', 'points', 'rank', 'members', 'castles', 'forts', 'cities'], rows: [] },
    world: { cols: ['date', 'castles', 'owned', 'free', 'players', 'alliances', 'playerPoints'], rows: [] },
  };
  for (const t of Object.values(H)) t.rows = t.rows.filter(r => r[0] !== date);
  if (!H.alliances.cols.includes('forts')) H.alliances.cols.push('forts', 'cities'); // older history files: earlier rows just lack these
  const I = index(snap);
  for (const x of snap.Player) H.players.rows.push([date, String(x.id), x.nick ?? '', +x.points || 0, +x.rank || 0, x.alliance != null ? String(x.alliance) : null, I.castles.get(String(x.id)) || 0, x.isOnVacation ? 1 : 0]);
  for (const x of snap.Alliance) H.alliances.rows.push([date, String(x.id), x.name ?? '', +x.points || 0, +x.rank || 0, I.members.get(String(x.id)) || 0, I.aCastles.get(String(x.id)) || 0, I.aForts.get(String(x.id)) || 0, I.aCities.get(String(x.id)) || 0]);
  const free = snap.Habitat.filter(h => h.player == null).length;
  H.world.rows.push([date, snap.Habitat.length, snap.Habitat.length - free, free, snap.Player.length, snap.Alliance.length, snap.Player.reduce((s, x) => s + (+x.points || 0), 0)]);
  fs.writeFileSync(f, encryptJson(key(), H));
}

// ---------- diff ----------
export function diff(prev, cur) {
  const A0 = index(prev), A1 = index(cur);
  const who = (I, pid) => {
    if (pid == null) return 'free';
    const pl = I.P.get(String(pid)); const al = pl && pl.alliance != null ? I.A.get(String(pl.alliance)) : null;
    return `${pl ? pl.nick : 'player ' + pid}${al ? ` [${al.name}]` : ''}`;
  };
  const allianceOf = (I, pid) => { const pl = pid == null ? null : I.P.get(String(pid)); const al = pl && pl.alliance != null ? I.A.get(String(pl.alliance)) : null; return al ? { id: String(al.id), name: al.name } : null; };
  const out = { from: prev.scanStarted, to: cur.scanStarted, conquered: [], claimed: [], abandoned: [], newCastles: [], goneCastles: [],
    players: { new: [], gone: [], allianceMoves: [], gainers: [], losers: [] }, alliances: [] };
  for (const h of cur.Habitat) {
    const o = A0.H.get(String(h.id));
    const c = { id: h.id, name: h.name || '', x: h.mapX, y: h.mapY, points: h.points, t: +h.publicHabitatType || 0 };
    if (!o) { out.newCastles.push({ ...c, owner: who(A1, h.player) }); continue; }
    const a = o.player == null ? null : String(o.player), b = h.player == null ? null : String(h.player);
    if (a === b) continue;
    const row = { ...c, from: who(A0, a), to: who(A1, b), fromAlliance: allianceOf(A0, a), toAlliance: allianceOf(A1, b) };
    if (a && b) out.conquered.push(row); else if (b) out.claimed.push(row); else out.abandoned.push(row);
  }
  for (const h of prev.Habitat) if (!A1.H.has(String(h.id))) out.goneCastles.push({ id: h.id, name: h.name || '', x: h.mapX, y: h.mapY, owner: who(A0, h.player) });
  for (const x of cur.Player) {
    const o = A0.P.get(String(x.id));
    const castles = A1.castles.get(String(x.id)) || 0;
    if (!o) { out.players.new.push({ id: x.id, nick: x.nick, points: x.points, castles }); continue; }
    if (String(o.alliance ?? '') !== String(x.alliance ?? ''))
      out.players.allianceMoves.push({ id: x.id, nick: x.nick, from: A0.A.get(String(o.alliance))?.name || (o.alliance == null ? 'none' : o.alliance), to: A1.A.get(String(x.alliance))?.name || (x.alliance == null ? 'none' : x.alliance) });
    const dp = (+x.points || 0) - (+o.points || 0), dc = castles - (A0.castles.get(String(x.id)) || 0);
    const k = String(x.id), forts = A1.pForts.get(k) || 0, cities = A1.pCities.get(k) || 0;
    const dF = forts - (A0.pForts.get(k) || 0), dCi = cities - (A0.pCities.get(k) || 0);
    if (dp || dc || dF || dCi) (dp >= 0 ? out.players.gainers : out.players.losers).push({ id: x.id, nick: x.nick, points: x.points, dPoints: dp, castles, dCastles: dc, forts, dForts: dF, cities, dCities: dCi });
  }
  for (const o of prev.Player) if (!A1.P.has(String(o.id))) out.players.gone.push({ id: o.id, nick: o.nick, points: o.points });
  out.players.gainers.sort((a, b) => b.dPoints - a.dPoints);
  out.players.losers.sort((a, b) => a.dPoints - b.dPoints);
  const ids = new Set([...A0.A.keys(), ...A1.A.keys()]);
  for (const id of ids) {
    const a = A0.A.get(id), b = A1.A.get(id);
    out.alliances.push({ id, name: (b || a).name, points: b?.points ?? 0, dPoints: (b?.points ?? 0) - (a?.points ?? 0), rank: b?.rank ?? null, dRank: a && b ? (a.rank - b.rank) : null,
      members: A1.members.get(id) || 0, dMembers: (A1.members.get(id) || 0) - (A0.members.get(id) || 0),
      castles: A1.aCastles.get(id) || 0, dCastles: (A1.aCastles.get(id) || 0) - (A0.aCastles.get(id) || 0),
      forts: A1.aForts.get(id) || 0, dForts: (A1.aForts.get(id) || 0) - (A0.aForts.get(id) || 0),
      cities: A1.aCities.get(id) || 0, dCities: (A1.aCities.get(id) || 0) - (A0.aCities.get(id) || 0), status: !a ? 'new' : !b ? 'gone' : '' });
  }
  out.alliances.sort((a, b) => (a.rank ?? 1e9) - (b.rank ?? 1e9));
  return out;
}

function writeChanges(date) {
  const dates = snapshotDates().filter(d => d <= date);
  const prevDate = dates.filter(d => d < date).pop();
  if (!prevDate) { console.log('no earlier snapshot yet; changes start with the next scan'); return; }
  const d = diff(loadSnapshot(prevDate), loadSnapshot(date));
  fs.mkdirSync(p('changes'), { recursive: true });
  fs.writeFileSync(p('changes', `${date}.enc`), encryptJson(key(), { date, prevDate, ...d }));
  console.log(`changes vs ${prevDate}: ${d.conquered.length} conquered, ${d.claimed.length} claimed, ${d.abandoned.length} abandoned`);
}

async function main() {
  if (process.argv.includes('--login-test')) {
    // Logs in and loads one map chunk. Writes no files and needs no MAP_PASSWORD.
    const c = await new LKClient({ login: process.env.LK_LOGIN, password: process.env.LK_PASSWORD, passwordHash: process.env.LK_PASSWORD_HASH, deviceId: process.env.LK_DEVICE_ID, worldId: WORLD_ID }).connect();
    const r = await c.call('MapAction/map', { mapX: 16336, mapY: 16352, mapWidth: CFG.chunkW, mapHeight: CFG.chunkH });
    console.log(`login test OK: ${(r.Data?.Habitat || []).length} castles in the centre chunk`);
    c.close();
    return;
  }
  key(); // fail fast on a missing or wrong MAP_PASSWORD, before logging in
  encryptPlainSnapshots();
  if (process.argv.includes('--encrypt-local')) { writeManifest(); return; }
  if (process.argv.includes('--diff-only')) { writeChanges(snapshotDates().pop()); writeManifest(); return; }
  const client = await new LKClient({
    login: process.env.LK_LOGIN, password: process.env.LK_PASSWORD, passwordHash: process.env.LK_PASSWORD_HASH,
    deviceId: process.env.LK_DEVICE_ID, worldId: WORLD_ID,
  }).connect();
  const data = await scan(client).finally(() => client.close());
  if (data.Habitat.length < 100) throw new Error(`Only ${data.Habitat.length} castles found; not saving.`);
  const date = localDate(data.scanStarted);
  saveSnapshot(date, data);
  appendHistory(date, data);
  writeChanges(date);
  writeManifest({ lastScan: { started: data.scanStarted, finished: data.scanFinished, requests: data.requests } });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().then(() => process.exit(0), e => { console.error('FAILED: ' + e.message); process.exit(1); });
