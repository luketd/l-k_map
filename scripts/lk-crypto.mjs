/*
 * File encryption for the public repo. Every scan, change and history file is committed only in this form.
 * File format: "LKE1" | 12-byte IV | AES-256-GCM ciphertext | 16-byte tag   (payload is gzipped JSON)
 *
 * Each world has one random data key K. crypto.json holds K wrapped (encrypted) under each password:
 *   { v: 2, kdf: 'PBKDF2-SHA256', iter, salt, wrapped: { full: <K under MAP_PASSWORD>, view: <K under VIEW_PASSWORD> } }
 * The browser (lk-unlock.js) derives PBKDF2(password, salt) and tries to unwrap K with it; which entry
 * opens tells the page whether this is the full map or the view-only one. Both read the same data.
 * v1 files (key derived straight from MAP_PASSWORD) are upgraded in place: that derived key becomes K.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';

const MAGIC = Buffer.from('LKE1');
export const ITER = 310000;
const derive = (password, salt, iter) => crypto.pbkdf2Sync(password, salt, iter, 32, 'sha256');

export function loadKey(cryptoJsonPath, { full, view } = {}) {
  if (!full) throw new Error('MAP_PASSWORD is not set.');
  let cfg = fs.existsSync(cryptoJsonPath) ? JSON.parse(fs.readFileSync(cryptoJsonPath, 'utf8')) : null;
  let K, salt, iter;
  if (!cfg) {
    salt = crypto.randomBytes(16); iter = ITER; K = crypto.randomBytes(32);
  } else {
    salt = Buffer.from(cfg.salt, 'base64'); iter = cfg.iter;
    const pk = derive(full, salt, iter);
    try {
      if (cfg.v === 1 || !cfg.v) {
        if (decryptRaw(pk, Buffer.from(cfg.check, 'base64')).toString() !== 'lk-ok') throw 0;
        K = pk;
      } else {
        K = decryptRaw(pk, Buffer.from(cfg.wrapped.full, 'base64'));
      }
    } catch { throw new Error(`MAP_PASSWORD does not match the password ${cryptoJsonPath} was made with.`); }
  }
  const out = { v: 2, kdf: 'PBKDF2-SHA256', iter, salt: salt.toString('base64'), wrapped: { full: encryptRaw(derive(full, salt, iter), K).toString('base64') } };
  if (view) {
    if (view === full) throw new Error('VIEW_PASSWORD must differ from MAP_PASSWORD.');
    out.wrapped.view = encryptRaw(derive(view, salt, iter), K).toString('base64');
  }
  // Rewrite only when something changed, so unchanged runs don't make a commit just for new IVs.
  const changed = !cfg || cfg.v !== 2 || !!cfg.wrapped?.view !== !!view || (view && !opens(view, cfg, K));
  if (changed) fs.writeFileSync(cryptoJsonPath, JSON.stringify(out, null, 1) + '\n');
  return K;
}
function opens(password, cfg, K) {
  try { return decryptRaw(derive(password, Buffer.from(cfg.salt, 'base64'), cfg.iter), Buffer.from(cfg.wrapped.view, 'base64')).equals(K); }
  catch { return false; }
}

function encryptRaw(key, buf) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, iv, ct, c.getAuthTag()]);
}
function decryptRaw(key, buf) {
  if (!buf.subarray(0, 4).equals(MAGIC)) throw new Error('not an encrypted file');
  const iv = buf.subarray(4, 16), tag = buf.subarray(buf.length - 16), ct = buf.subarray(16, buf.length - 16);
  const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

export const encryptJson = (key, obj) => encryptRaw(key, zlib.gzipSync(JSON.stringify(obj), { level: 9 }));
export const decryptJson = (key, buf) => JSON.parse(zlib.gunzipSync(decryptRaw(key, buf)).toString('utf8'));

// ---------- full-mode gate (v3) ----------
// View-only needs no password, so the data itself is published plain. The password only decides whether a
// browser shows the full map (OPs etc.). gate.json holds a marker encrypted under the password so the page
// can check it; it hides no data.
export function writeGate(gatePath, full) {
  if (!full) { if (fs.existsSync(gatePath)) fs.unlinkSync(gatePath); return; }
  const old = fs.existsSync(gatePath) ? JSON.parse(fs.readFileSync(gatePath, 'utf8')) : null;
  if (old) {
    try { if (decryptRaw(derive(full, Buffer.from(old.salt, 'base64'), old.iter), Buffer.from(old.check, 'base64')).toString() === 'lk-full') return; } catch {}
  }
  const salt = crypto.randomBytes(16);
  fs.writeFileSync(gatePath, JSON.stringify({ v: 3, kdf: 'PBKDF2-SHA256', iter: ITER, salt: salt.toString('base64'),
    check: encryptRaw(derive(full, salt, ITER), Buffer.from('lk-full')).toString('base64') }, null, 1) + '\n');
}
