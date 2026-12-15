#!/usr/bin/env node
/*
 * Daily map scan for each world in LK_WORLDS (default USA 25 and Americae XIV).
 *  1. Logs in (lk-client.mjs) and sweeps MapAction/map chunk by chunk from the world centre,
 *     the same read-only call the game makes when you pan the map.
 *  2. Writes snapshots/YYYY-MM-DD.json.gz (the map loads the newest) and adds one row per
 *     player, alliance and world to history.json.gz.
 *  3. Compares with the previous snapshot and writes changes/YYYY-MM-DD.json.gz (shown by changes.html).
 *  Files live in worlds/<id>/ as plain gzipped JSON: view-only mode needs no password, so the data is public.
 *  MAP_PASSWORD only gates the full map in the browser (gate.json). Files encrypted by the earlier version
 *  (*.enc + crypto.json) are converted once, using MAP_PASSWORD to read them.
 *
 * Env: LK_LOGIN + LK_PASSWORD (or LK_PASSWORD_HASH), MAP_PASSWORD (+ optional VIEW_PASSWORD; per world
 * MAP_PASSWORD_<id> / VIEW_PASSWORD_<id> override), LK_WORLDS ("364:USA 25,356:Americae XIV"), optional LK_DEVICE_ID, LK_TZ.
 * `node scripts/lk-map.mjs --diff-only`      rebuilds the newest changes file without logging in.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { LKClient } from './lk-client.mjs';
import { loadKey, decryptJson, writeGate } from './lk-crypto.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORLDS = (process.env.LK_WORLDS || process.env.LK_WORLD_ID || '364:USA 25,356:Americae XIV').split(',').map(x => x.trim()).filter(Boolean)
  .map(x => { const [id, ...n] = x.split(':'); return { id: Number(id), name: n.join(':').trim() || `World ${id}` }; });
let W = WORLDS[0]; // the world being worked on; p() paths are relative to its folder
const TZ = process.env.LK_TZ || 'America/New_York';
const CFG = { chunkW: 48, chunkH: 72, start: [16384, 16384], delayMs: 1500, gapTolerance: 2, maxRequests: 600 };
const sleep = ms => new Promise(r => setTimeout(r, process.env.LK_FAST ? 0 : ms));
const localDate = d => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(d));
const p = (...a) => path.join(ROOT, 'worlds', String(W.id), ...a);
const rootP = (...a) => path.join(ROOT, ...a);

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
    world: W.id, scanStarted, scanFinished: new Date().toISOString(), serverTime, requests,
    Habitat: [...habitats.values()].map(h => pick(h, ['id', 'name', 'mapX', 'mapY', 'points', 'publicHabitatType', 'player'])).map(h => ({ ...h, id: String(h.id) })),
    Player: [...players.values()].map(x => pick(x, ['id', 'nick', 'points', 'rank', 'alliance', 'isOnVacation', 'attackProtectionEndDate'])).map(x => ({ ...x, id: String(x.id) })),
    Alliance: [...alliances.values()].map(x => pick(x, ['id', 'name', 'points', 'rank', 'pointsAverage'])).map(x => ({ ...x, id: String(x.id) })),
    PlayerHero: [...heroes.values()].map(x => pick(x, ['id', 'player', 'habitat', 'heroIdentifier', 'level'])).map(x => ({ ...x, id: String(x.id) })),
  };
}

// ---------- storage (plain gzipped JSON) ----------
const env = process.env;
const fullPassword = () => env[`MAP_PASSWORD_${W.id}`] || env.MAP_PASSWORD;
const gz = obj => zlib.gzipSync(JSON.stringify(obj), { level: 9 });
function writeData(rel, obj) { fs.mkdirSync(path.dirname(p(rel)), { recursive: true }); fs.writeFileSync(p(rel + '.json.gz'), gz(obj)); }
function readData(rel) {
  const f = p(rel + '.json.gz');
  return fs.existsSync(f) ? JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString('utf8')) : null;
}
const snapDir = () => p('snapshots');
const saveSnapshot = (date, data) => writeData(`snapshots/${date}`, data);
const loadSnapshot = date => readData(`snapshots/${date}`);
const snapshotDates = () => fs.existsSync(snapDir()) ? fs.readdirSync(snapDir()).map(f => (f.match(/^(\d{4}-\d{2}-\d{2})\.json\.gz$/) || [])[1]).filter(Boolean).sort() : [];

// USA 25 used to live at the repo root; move it into worlds/364 once.
function migrateRoot() {
  if (W.id !== 364) return;
  for (const f of ['snapshots', 'changes', 'history.enc', 'manifest.json', 'crypto.json']) {
    if (fs.existsSync(rootP(f)) && !fs.existsSync(p(f))) { fs.mkdirSync(p(), { recursive: true }); fs.renameSync(rootP(f), p(f)); console.log(`moved ${f} -> worlds/364/${f}`); }
  }
}
// The earlier version encrypted everything. Decrypt it once into plain files and drop the .enc copies.
function migrateEncrypted() {
  const encs = [];
  for (const dir of ['snapshots', 'changes']) if (fs.existsSync(p(dir))) for (const f of fs.readdirSync(p(dir))) if (f.endsWith('.enc')) encs.push(`${dir}/${f}`);
  if (fs.existsSync(p('history.enc'))) encs.push('history.enc');
  if (!encs.length) { if (fs.existsSync(p('crypto.json'))) fs.unlinkSync(p('crypto.json')); return; }
  if (!fs.existsSync(p('crypto.json'))) throw new Error('Found encrypted files but no crypto.json to read them with.');
  const K = loadKey(p('crypto.json'), { full: fullPassword() });
  for (const rel of encs) {
    writeData(rel.replace(/\.enc$/, ''), decryptJson(K, fs.readFileSync(p(rel))));
    fs.unlinkSync(p(rel));
  }
  fs.unlinkSync(p('crypto.json'));
  console.log(`converted ${encs.length} encrypted file(s) to plain`);
}
function writeManifest(extra = {}) {
  const changes = fs.existsSync(p('changes')) ? fs.readdirSync(p('changes')).map(f => (f.match(/^(\d{4}-\d{2}-\d{2})\.json\.gz$/) || [])[1]).filter(Boolean).sort() : [];
  const snaps = snapshotDates();
  const old = fs.existsSync(p('manifest.json')) ? JSON.parse(fs.readFileSync(p('manifest.json'), 'utf8')) : {};
  fs.writeFileSync(p('manifest.json'), JSON.stringify({ world: W.id, name: W.name, latest: snaps[snaps.length - 1] || null, snapshots: snaps, changes,
    updated: new Date().toISOString(), lastScan: old.lastScan, ...extra }, null, 1) + '\n');
  writeGate(p('gate.json'), fullPassword());
}
function writeWorldsIndex() {
  const listed = WORLDS.filter(w => fs.existsSync(path.join(ROOT, 'worlds', String(w.id), 'manifest.json')));
  fs.writeFileSync(rootP('worlds.json'), JSON.stringify({ worlds: listed.map(w => ({ id: w.id, name: w.name, dir: `worlds/${w.id}` })) }, null, 1) + '\n');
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
// history.json.gz: { players: {cols, rows}, alliances: {cols, rows}, world: {cols, rows} }, one row per item per day.
function appendHistory(date, snap) {
  const H = readData('history') || {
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
  writeData('history', H);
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
  writeData(`changes/${date}`, { date, prevDate, ...d });
  console.log(`changes vs ${prevDate}: ${d.conquered.length} conquered, ${d.claimed.length} claimed, ${d.abandoned.length} abandoned`);
}

const newClient = () => new LKClient({
  login: process.env.LK_LOGIN, password: process.env.LK_PASSWORD, passwordHash: process.env.LK_PASSWORD_HASH,
  deviceId: process.env.LK_DEVICE_ID, worldId: W.id,
});

async function runWorld(args) {
  console.log(`\n=== ${W.name} (world ${W.id}) ===`);
  if (args.includes('--login-test')) {
    // Logs in and loads one map chunk. Writes no files and needs no MAP_PASSWORD.
    const c = await newClient().connect();
    try {
      const r = await c.call('MapAction/map', { mapX: 16336, mapY: 16352, mapWidth: CFG.chunkW, mapHeight: CFG.chunkH });
      console.log(`login test OK: ${(r.Data?.Habitat || []).length} castles in the centre chunk`);
    } finally { c.close(); }
    return;
  }
  migrateRoot();
  migrateEncrypted();
  if (args.includes('--diff-only')) { writeChanges(snapshotDates().pop()); writeManifest(); return; }
  const client = await newClient().connect();
  const data = await scan(client).finally(() => client.close());
  if (data.Habitat.length < 100) throw new Error(`Only ${data.Habitat.length} castles found; not saving.`);
  const date = localDate(data.scanStarted);
  saveSnapshot(date, data);
  appendHistory(date, data);
  writeChanges(date);
  writeManifest({ lastScan: { started: data.scanStarted, finished: data.scanFinished, requests: data.requests } });
}

async function main() {
  const args = process.argv.slice(2), only = (args.find(a => a.startsWith('--world=')) || '').slice(8);
  const failed = [];
  for (const w of WORLDS) {
    if (only && String(w.id) !== only) continue;
    W = w;
    // One world failing (e.g. the scanner account hasn't joined it) must not stop the others.
    try { await runWorld(args); } catch (e) { console.error(`FAILED for ${w.name}: ${e.message}`); failed.push(w.name); }
  }
  if (!args.includes('--login-test')) writeWorldsIndex();
  if (failed.length) throw new Error(`${failed.length} world(s) failed: ${failed.join(', ')}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().then(() => process.exit(0), e => { console.error('FAILED: ' + e.message); process.exit(1); });
