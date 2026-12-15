/* World picker for the war map pages.
   Every world's data is public (plain gzipped JSON), so "View only" needs no password. The full map (OPs etc.)
   asks for that world's password, checked against worlds/<id>/gate.json. This is a convenience gate, not
   security: OP plans and paint marks live only in each browser's own storage and are never published.

   API: await LKLock.unlock()          -> shows the picker once, then LKLock.world = { id, name, dir }
                                          and LKLock.role = 'full' | 'view'
        await LKLock.worlds()          -> [{ id, name, dir }]
        await LKLock.manifest()        -> the world's manifest.json
        await LKLock.fetchJson(path)   -> <world dir>/<path>; a '.enc' path reads the '.json.gz' file
        LKLock.switchWorld()           -> back to the picker      LKLock.lock() -> forget this world's choice
   ?world=<id> preselects a world. The choice is remembered per world (localStorage lk-access-<id>). */
(function () {
  const te = new TextEncoder();
  const b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const LAST = 'lk-world', storeKey = id => 'lk-access-' + id;
  let ready = false, list = null;

  async function worlds() {
    if (list) return list;
    try { const r = await fetch('worlds.json', { cache: 'no-cache' }); if (r.ok) return (list = (await r.json()).worlds || []); } catch (e) {}
    return (list = [{ id: 364, name: 'USA 25', dir: 'worlds/364' }]);
  }
  async function checkPassword(w, password) {
    const r = await fetch(w.dir + '/gate.json', { cache: 'no-cache' });
    if (!r.ok) return true; // no password set for this world: full map is open
    const g = await r.json();
    const base = await crypto.subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: b64(g.salt), iterations: g.iter }, base, 256);
    const k = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, ['decrypt']);
    const u = b64(g.check);
    try { return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.subarray(4, 16) }, k, u.subarray(16))) === 'lk-full'; }
    catch (e) { return false; }
  }

  function screen(ws, preselect) {
    return new Promise(resolve => {
      const d = document.createElement('div');
      d.id = 'lkLock';
      const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
      const opts = ws.map(w => `<option value="${esc(w.id)}"${String(w.id) === String(preselect) ? ' selected' : ''}>${esc(w.name)}</option>`).join('');
      const field = 'width:100%;padding:10px;font:inherit;border-radius:6px;border:1px solid var(--line,#2d3832);background:var(--bg,#131915);color:inherit;min-height:44px';
      const btn = 'width:100%;min-height:44px;border-radius:6px;font-weight:600;font-size:16px;font-family:inherit;cursor:pointer';
      d.innerHTML = `<form style="background:var(--panel,#1b231e);color:var(--ink,#ece5d3);border:1px solid var(--line,#2d3832);border-radius:10px;padding:22px 24px;width:min(380px,92vw);box-shadow:0 10px 40px #0008;font:16px/1.45 'Source Sans 3',system-ui,sans-serif">
        <h2 style="margin:0 0 12px;font:700 22px Rajdhani,sans-serif;text-transform:uppercase;letter-spacing:.08em">War map</h2>
        <label for="lkWorld" style="display:block;font-weight:600;margin-bottom:4px">World</label>
        <select id="lkWorld" style="${field};margin-bottom:14px">${opts}</select>
        <button type="button" id="lkView" style="${btn};border:1px solid var(--line,#2d3832);background:var(--btn,#25302a);color:inherit">View only</button>
        <p style="margin:16px 0 8px;color:var(--mute,#a39d8d);font-size:14px">Or enter the password for the full map with OP planning.</p>
        <label for="lkPw" style="display:block;font-weight:600;margin-bottom:4px">Password</label>
        <input id="lkPw" type="password" autocomplete="current-password" style="${field}">
        <label style="display:flex;gap:8px;align-items:center;margin:12px 0;font-size:14px;min-height:24px"><input id="lkRem" type="checkbox" checked> Remember on this device</label>
        <p id="lkErr" role="alert" style="color:#ef6b62;min-height:1.2em;margin:0 0 8px;font-size:14px"></p>
        <button id="lkFull" style="${btn};border:0;background:var(--acc,#ffb547);color:#1a1100">Open full map</button></form>`;
      Object.assign(d.style, { position: 'fixed', inset: '0', zIndex: '9999', display: 'grid', placeItems: 'center', background: 'var(--bg,#131915)' });
      document.body.appendChild(d);
      const $ = s => d.querySelector(s);
      const world = () => ws.find(x => String(x.id) === $('#lkWorld').value);
      const done = role => {
        const w = world();
        if ($('#lkRem').checked) localStorage.setItem(storeKey(w.id), role); else localStorage.removeItem(storeKey(w.id));
        d.remove(); resolve({ w, role });
      };
      $('#lkView').onclick = () => done('view');
      d.querySelector('form').onsubmit = async e => {
        e.preventDefault();
        const b = $('#lkFull'), err = $('#lkErr');
        if (!$('#lkPw').value) { err.textContent = 'Enter the password, or choose View only.'; $('#lkPw').focus(); return; }
        b.disabled = true; b.textContent = 'Checking…'; err.textContent = '';
        try {
          if (await checkPassword(world(), $('#lkPw').value)) done('full');
          else err.textContent = 'Wrong password for ' + world().name + '.';
        } catch (x) { err.textContent = x.message; }
        finally { b.disabled = false; b.textContent = 'Open full map'; }
      };
    });
  }

  const params = new URLSearchParams(location.search);
  const LK = window.LKLock = {
    world: null, role: null,
    worlds,
    async unlock() {
      if (ready) return LK.role;
      const ws = await worlds();
      const want = params.get('world') || localStorage.getItem(LAST) || ws[0]?.id;
      const w = ws.find(x => String(x.id) === String(want)) || ws[0];
      const saved = !params.get('pick') && w && localStorage.getItem(storeKey(w.id));
      const got = saved === 'full' || saved === 'view' ? { w, role: saved } : await screen(ws, w?.id);
      LK.world = got.w; LK.role = got.role; ready = true;
      localStorage.setItem(LAST, String(got.w.id));
      return LK.role;
    },
    async manifest() {
      await LK.unlock();
      const r = await fetch(LK.world.dir + '/manifest.json', { cache: 'no-cache' });
      if (!r.ok) throw Error('No scans yet for ' + LK.world.name + '.');
      return r.json();
    },
    async fetchJson(path) {
      await LK.unlock();
      const file = LK.world.dir + '/' + path.replace(/\.enc$/, '.json.gz');
      const r = await fetch(file, { cache: 'no-cache' });
      if (!r.ok) throw Error(path + ' ' + r.status);
      const buf = new Uint8Array(await r.arrayBuffer());
      // Some servers already un-gzip .gz files; only decompress when the gzip magic bytes are there.
      if (buf[0] === 0x1f && buf[1] === 0x8b) return JSON.parse(await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text());
      return JSON.parse(new TextDecoder().decode(buf));
    },
    switchWorld() { location.href = location.pathname + '?pick=1'; },
    lock() { if (LK.world) localStorage.removeItem(storeKey(LK.world.id)); location.href = location.pathname + '?pick=1'; },
  };
  for (const k of Object.keys(localStorage)) if (/^lk-key-|^lk364-key$/.test(k)) localStorage.removeItem(k); // keys from the encrypted version
})();
