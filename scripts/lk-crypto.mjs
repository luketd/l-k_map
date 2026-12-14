/*
 * File encryption for the public repo. Every scan, change and history file is committed only in this form.
 * Format: "LKE1" | 12-byte IV | AES-256-GCM ciphertext | 16-byte tag   (payload is gzipped JSON)
 * Key: PBKDF2-SHA256(MAP_PASSWORD, salt from crypto.json, ITER iterations). The browser (lk-unlock.js)
 * derives the same key from the password the visitor types.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';

const MAGIC = Buffer.from('LKE1');
export const ITER = 310000;

export function loadKey(cryptoJsonPath, password) {
  if (!password) throw new Error('MAP_PASSWORD is not set.');
  let cfg = fs.existsSync(cryptoJsonPath) ? JSON.parse(fs.readFileSync(cryptoJsonPath, 'utf8')) : null;
  const make = (salt, iter) => crypto.pbkdf2Sync(password, salt, iter, 32, 'sha256');
  if (!cfg) {
    const salt = crypto.randomBytes(16);
    const key = make(salt, ITER);
    cfg = { v: 1, kdf: 'PBKDF2-SHA256', iter: ITER, salt: salt.toString('base64'), check: encryptRaw(key, Buffer.from('lk-ok')).toString('base64') };
    fs.writeFileSync(cryptoJsonPath, JSON.stringify(cfg, null, 1) + '\n');
    return key;
  }
  const key = make(Buffer.from(cfg.salt, 'base64'), cfg.iter);
  try { if (decryptRaw(key, Buffer.from(cfg.check, 'base64')).toString() !== 'lk-ok') throw 0; }
  catch { throw new Error('MAP_PASSWORD does not match the password the existing files were encrypted with.'); }
  return key;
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
