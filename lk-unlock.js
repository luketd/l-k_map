/* Password lock for the public repo. The data files are AES-256-GCM encrypted (see scripts/lk-crypto.mjs);
   this asks for the shared password, derives the key with PBKDF2 and decrypts in the browser. */
(function () {
  const STORE = 'lk364-key';
  const te = new TextEncoder();
  const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  let key = null, cfg = null;

  async function config() {
    if (cfg) return cfg;
    const r = await fetch('crypto.json', { cache: 'no-cache' });
    if (!r.ok) throw Error('No crypto.json yet. The first scan has not run.');
    return (cfg = await r.json());
  }
  async function decryptRaw(k, buf) {
    const u = new Uint8Array(buf);
    if (String.fromCharCode(...u.subarray(0, 4)) !== 'LKE1') throw Error('Not an encrypted file');
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(4, 16) }, k, u.subarray(16)));
  }
  async function derive(password) {
    const c = await config();
    const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: b64(c.salt), iterations: c.iter }, base, 256);
    const k = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, ['decrypt']);
    const ok = new TextDecoder().decode(await decryptRaw(k, b64(c.check).buffer).catch(() => new Uint8Array()));
    return ok === 'lk-ok' ? { k, raw: new Uint8Array(bits) } : null;
  }
  async function fromStore() {
    const s = localStorage.getItem(STORE);
    if (!s) return null;
    try {
      const k = await crypto.subtle.importKey('raw', b64(s), 'AES-GCM', false, ['decrypt']);
      const c = await config();
      await decryptRaw(k, b64(c.check).buffer);
      return k;
    } catch (e) { localStorage.removeItem(STORE); return null; }
  }

  function overlay() {
    return new Promise(resolve => {
      const d = document.createElement('div');
      d.id = 'lkLock';
      d.innerHTML = `<form style="background:var(--panel,#1b231e);color:var(--ink,#ece5d3);border:1px solid var(--line,#2d3832);border-radius:10px;padding:22px 24px;width:min(360px,92vw);box-shadow:0 10px 40px #0008;font:16px/1.45 'Source Sans 3',system-ui,sans-serif">
        <h2 style="margin:0 0 6px;font:700 22px Cinzel,serif">USA 25 war map</h2>
        <p style="margin:0 0 14px;color:var(--mute,#a39d8d);font-size:14px">Enter the alliance password to open the map.</p>
        <label for="lkPw" style="display:block;font-weight:600;margin-bottom:4px">Password</label>
        <input id="lkPw" type="password" autocomplete="current-password" required style="width:100%;padding:10px;font:inherit;border-radius:6px;border:1px solid var(--line,#2d3832);background:var(--bg,#131915);color:inherit">
        <label style="display:flex;gap:8px;align-items:center;margin:12px 0;font-size:14px"><input id="lkRem" type="checkbox" checked> Remember on this device</label>
        <p id="lkErr" role="alert" style="color:#d8352a;min-height:1.2em;margin:0 0 8px;font-size:14px"></p>
        <button style="width:100%;min-height:44px;border:0;border-radius:6px;background:#b5302a;color:#fff;font-weight:600;font-size:16px;font-family:inherit;cursor:pointer">Unlock</button></form>`;
      Object.assign(d.style, { position: 'fixed', inset: '0', zIndex: '9999', display: 'grid', placeItems: 'center', background: 'var(--bg,#131915)' });
      document.body.appendChild(d);
      const pw = d.querySelector('#lkPw'), err = d.querySelector('#lkErr'), btn = d.querySelector('button');
      pw.focus();
      d.querySelector('form').onsubmit = async e => {
        e.preventDefault(); btn.disabled = true; btn.textContent = 'Checking…'; err.textContent = '';
        try {
          const r = await derive(pw.value);
          if (!r) { err.textContent = 'Wrong password.'; return; }
          if (d.querySelector('#lkRem').checked) localStorage.setItem(STORE, btoa(String.fromCharCode(...r.raw)));
          d.remove(); resolve(r.k);
        } catch (x) { err.textContent = x.message; }
        finally { btn.disabled = false; btn.textContent = 'Unlock'; }
      };
    });
  }

  window.LKLock = {
    async unlock() { if (!key) key = (await fromStore()) || (await overlay()); return key; },
    async fetchJson(path) {
      const k = await this.unlock();
      const r = await fetch(path, { cache: 'no-cache' });
      if (!r.ok) throw Error(path + ' ' + r.status);
      const plain = await decryptRaw(k, await r.arrayBuffer());
      const text = await new Response(new Blob([plain]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
      return JSON.parse(text);
    },
    async manifest() { const r = await fetch('manifest.json', { cache: 'no-cache' }); if (!r.ok) throw Error('No scans yet.'); return r.json(); },
    lock() { localStorage.removeItem(STORE); key = null; location.reload(); },
  };
})();
