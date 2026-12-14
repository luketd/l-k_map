/*
 * Minimal Lords & Knights client for Node 20+ (no dependencies).
 * Logs in the way the web client (lk_b_3, 10.8.0) does and makes read-only calls.
 *   login server: LoginAction/checkValidLoginBrowser -> worlds
 *   world server: LoginAction/token -> LoginAction/login   (session is then held in cookies)
 * The web client sends SHA-256(password) as hex, never the plain password.
 */
import crypto from 'node:crypto';
import https from 'node:https';
import http from 'node:http';

const LOGIN_BASE = 'https://login.lordsandknights.com/XYRALITY/WebObjects/BKLoginServer.woa/wa/';
const LOGOUT_URL = 'http://lordsandknights.com/';
const HEADERS = {
  'Accept': 'application/x-bplist',
  'Content-Type': 'application/x-www-form-urlencoded',
  'XYClient-Client': 'lk_b_3',
  'XYClient-Platform': 'browser',
  'XYClient-PlatformLanguage': 'en',
  'XYClient-Loginclient': 'Chrome',
  'XYClient-Loginclientversion': process.env.LK_CLIENT_VERSION || '10.8.0',
  'XYClient-Capabilities': 'base,fortress,city,partialTransits,starterpack,requestInformation,partialUpdate,regions,metropolis',
  'Origin': 'https://lordsandknights.com',
  'Referer': 'https://lordsandknights.com/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};

export const sha256 = s => crypto.createHash('sha256').update(String(s), 'utf8').digest('hex');

// ---------- binary plist decoder ----------
export function parseBplist(buf) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (Buffer.from(u8.subarray(0, 8)).toString('latin1') !== 'bplist00') {
    throw new Error('Not a bplist response: ' + Buffer.from(u8.subarray(0, 200)).toString('utf8'));
  }
  const t = u8.length - 32, offSize = u8[t + 6], refSize = u8[t + 7];
  const rd = (o, n) => { let v = 0; for (let i = 0; i < n; i++) v = v * 256 + u8[o + i]; return v; };
  const top = rd(t + 16, 8), tabOff = rd(t + 24, 8);
  const off = i => rd(tabOff + i * offSize, offSize);
  const len = (o, info) => {
    if (info !== 15) return [info, o + 1];
    const n = 1 << (u8[o + 1] & 15); return [rd(o + 2, n), o + 2 + n];
  };
  const memo = new Map();
  function obj(i) {
    if (memo.has(i)) return memo.get(i);
    const o = off(i), b = u8[o], ty = b >> 4, info = b & 15; let v;
    switch (ty) {
      case 0: v = info === 8 ? false : info === 9 ? true : null; break;
      case 1: { const n = 1 << info; v = n === 8 ? Number(dv.getBigInt64(o + 1)) : n === 16 ? Number(dv.getBigInt64(o + 9)) : rd(o + 1, n); break; }
      case 2: v = info === 2 ? dv.getFloat32(o + 1) : dv.getFloat64(o + 1); break;
      case 3: v = new Date((dv.getFloat64(o + 1) + 978307200) * 1000).toISOString(); break;
      case 4: v = '<data>'; break;
      case 5: { const [n, s] = len(o, info); v = Buffer.from(u8.subarray(s, s + n)).toString('latin1'); break; }
      case 6: { const [n, s] = len(o, info); let r = ''; for (let k = 0; k < n; k++) r += String.fromCharCode(dv.getUint16(s + 2 * k)); v = r; break; }
      case 8: v = rd(o + 1, info + 1); break;
      case 10: case 12: { const [n, s] = len(o, info); v = []; for (let k = 0; k < n; k++) v.push(obj(rd(s + k * refSize, refSize))); break; }
      case 13: { const [n, s] = len(o, info); v = {}; for (let k = 0; k < n; k++) v[obj(rd(s + k * refSize, refSize))] = obj(rd(s + (n + k) * refSize, refSize)); break; }
      default: v = null;
    }
    memo.set(i, v); return v;
  }
  return obj(top);
}

const errorOf = d => d && (d.error || d.errorCode || d.errorMessage || (d.Error && JSON.stringify(d.Error)));
const sleep = ms => new Promise(r => setTimeout(r, ms));

export class LKClient {
  constructor({ login, password, passwordHash, deviceId, worldId }) {
    if (!login) throw new Error('LK_LOGIN is not set.');
    this.login = login;
    this.passwordHash = (passwordHash || (password ? sha256(password) : '')).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(this.passwordHash)) throw new Error('Set LK_PASSWORD (or LK_PASSWORD_HASH, 64 hex characters).');
    // The web client uses a random per-browser id. A stable one per account looks like one browser that always comes back.
    this.deviceId = deviceId || sha256('lk-actions-device:' + login);
    this.worldId = Number(worldId);
    this.jar = new Map();
  }

  #storeCookies(url, list) {
    const host = new URL(url).hostname;
    for (const c of list) {
      const [pair] = c.split(';'); const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const dom = ((c.match(/;\s*domain=([^;]+)/i) || [])[1] || host).replace(/^\./, '');
      if (!this.jar.has(dom)) this.jar.set(dom, new Map());
      this.jar.get(dom).set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
  #cookieHeader(url) {
    const host = new URL(url).hostname, parts = [];
    for (const [dom, m] of this.jar) if (host === dom || host.endsWith('.' + dom)) for (const [k, v] of m) parts.push(`${k}=${v}`);
    return parts.join('; ');
  }

  // The game keeps a session on one server instance. A browser reuses one kept-alive connection, so the
  // world login reaches the instance that issued the token. Do the same: one persistent socket per host.
  #agent(proto) {
    this.agents ||= {};
    return this.agents[proto] ||= new (proto === 'http:' ? http : https).Agent({ keepAlive: true, maxSockets: 1, keepAliveMsecs: 30000 });
  }
  #send(url, headers, body) {
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const lib = u.protocol === 'http:' ? http : https;
      const req = lib.request(u, { method: 'POST', agent: this.#agent(u.protocol), headers: { ...headers, 'Content-Length': Buffer.byteLength(body), 'Connection': 'keep-alive' } }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, setCookie: [].concat(res.headers['set-cookie'] || []), buf: new Uint8Array(Buffer.concat(chunks)),
          proto: `http/${res.httpVersion}${req.reusedSocket ? ' reused-socket' : ' new-socket'} conn=${res.headers.connection || '-'}` }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.setTimeout(60000, () => req.destroy(new Error('The operation was aborted due to timeout')));
      req.end(body);
    });
  }
  close() { for (const a of Object.values(this.agents || {})) a.destroy(); }

  async post(url, params, tries = 3) {
    for (let attempt = 1; ; attempt++) {
      try {
        const headers = { ...HEADERS };
        const ck = this.#cookieHeader(url);
        if (ck) headers.Cookie = ck;
        const res = await this.#send(url, headers, new URLSearchParams(params).toString());
        this.#storeCookies(url, res.setCookie);
        if (process.env.LK_DEBUG) {
          const sc = res.setCookie.map(c => c.split(';').map((part, i) => i === 0 ? part.split('=')[0] + '=<' + (part.split('=')[1] || '').length + ' chars>' : part.trim()).join('; '));
          console.log(`[debug] ${url.split('/wa/')[1]} -> ${res.proto} ${res.status}; set-cookie: ${sc.join(' || ') || 'none'}; sent cookies: ${(headers.Cookie || '').split('; ').map(c => c.split('=')[0]).filter(Boolean).join(',') || 'none'}`);
        }
        if (res.status !== 200) throw new Error(`HTTP ${res.status} from ${url.split('/wa/')[1]}: ${Buffer.from(res.buf.subarray(0, 200)).toString('utf8')}`);
        return parseBplist(res.buf);
      } catch (e) {
        if (attempt >= tries) throw e;
        console.warn(`retry ${attempt} for ${url.split('/wa/')[1]}: ${e.message}`);
        await sleep(5000 * attempt);
      }
    }
  }

  async connect() {
    const cred = { login: this.login, password: this.passwordHash, deviceId: this.deviceId };
    const check = await this.post(LOGIN_BASE + 'LoginAction/checkValidLoginBrowser', { ...cred, worldId: 'null', logoutUrl: LOGOUT_URL });
    if (!check || check.loginId === undefined) throw new Error('Login rejected (check email/password): ' + (errorOf(check) || JSON.stringify(check).slice(0, 300)));
    const worlds = await this.post(LOGIN_BASE + 'worlds', { worldId: 'null', logoutUrl: LOGOUT_URL, ...cred });
    const world = (worlds.allAvailableWorlds || []).find(w => Number(w.id) === this.worldId);
    if (!world || !world.url) throw new Error(`World ${this.worldId} not found in the world list.`);
    const joined = (worlds.loginConnectedWorlds || []).some(w => Number(w.id) === this.worldId);
    if (!joined) console.warn(`This account has not joined world ${this.worldId} yet; log in to it once in a browser and pick it.`);
    this.worldName = world.name;
    this.wa = world.url.replace(/\/$/, '') + '/wa/';
    const p = { worldId: this.worldId, logoutUrl: LOGOUT_URL, ...cred };
    const token = await this.post(this.wa + 'LoginAction/token', p);
    if (!token || !token.SessionID) throw new Error('World token failed: ' + (errorOf(token) || JSON.stringify(token).slice(0, 300)));
    let sess;
    for (let attempt = 1; ; attempt++) {
      sess = await this.post(this.wa + 'LoginAction/login', p);
      if (!errorOf(sess)) break;
      // Diagnostics only: names, never values.
      console.warn(`world login attempt ${attempt}: ${errorOf(sess)} | cookies sent: ${Object.keys(sess.requestCookies || {}).join(',') || 'none'}`
        + ` | params seen: ${Object.keys(sess.requestParameters || {}).join(',')} | clientCommand: ${JSON.stringify(sess.clientCommand ?? null)}`
        + ` | cookie jar: ${[...this.jar].map(([d, m]) => d + '=' + [...m.keys()].join('+')).join(' ') || 'empty'}`
        + ` | token keys: ${Object.keys(token).join(',')}`);
      if (attempt >= 4) throw new Error('World login failed: ' + errorOf(sess) + ' (if the scanner account is open in a browser or the app, log it out there and run again)');
      // The server refuses a login shortly after another session for the account; start clean after a pause.
      await sleep(15000 * attempt);
      for (const [d, m] of this.jar) if (d.includes('backend')) m.clear();
      const t2 = await this.post(this.wa + 'LoginAction/token', p);
      if (!t2 || !t2.SessionID) throw new Error('World token failed on retry: ' + (errorOf(t2) || ''));
    }
    console.log(`logged in to ${world.name}`);
    return this;
  }

  // An error answer (e.g. the session was lost because the connection dropped and a new one reached
  // another server) must never look like an empty map chunk: log in again once, then give up loudly.
  async call(action, params = {}) {
    for (let attempt = 1; ; attempt++) {
      let r, err;
      try { r = await this.post(this.wa + action, { ...params, worldId: this.worldId, logoutUrl: LOGOUT_URL }); err = errorOf(r); }
      catch (e) { err = e.message; }
      if (!err) return r;
      if (attempt >= 2) throw new Error(`${action}: ${err}`);
      console.warn(`${action}: ${err}; logging in again`);
      this.close(); this.jar.clear();
      await sleep(5000);
      await this.connect();
    }
  }
}
