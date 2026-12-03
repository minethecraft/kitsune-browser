'use strict';
// Built-in Tor: Kitsune downloads the official Tor Expert Bundle on first use (checked against the Tor Project's published
// SHA-256 list), runs it as a local SOCKS5 proxy and routes the browser through it. Fails CLOSED: while Tor is starting
// or if it dies, pages fail instead of leaking your real address. Nothing is bundled in the installer.
const { app, net: enet } = require('electron');
const path = require('path'), fs = require('fs'), os = require('os'), crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const nodeNet = require('net');

const ID = 'kitsune-tor';
const PORT = 19150;
const HOSTS = { api: 'https://aus1.torproject.org/torbrowser/update_3/release/downloads.json', dist: 'https://dist.torproject.org/torbrowser' };

let st = { state: 'off', pct: 0, msg: '', error: '', version: '' };   // off | downloading | starting | ready | error
let proc = null, wanted = false, starting = null, listeners = new Set(), stopTimer = null;
const set = patch => { st = Object.assign({}, st, patch); for (const f of listeners) { try { f(st); } catch (_) {} } };
const onChange = f => { listeners.add(f); return () => listeners.delete(f); };
const status = () => Object.assign({}, st);
const ready = () => st.state === 'ready';

const root = () => path.join(app.getPath('userData'), 'tor');
function platform() {
  const a = process.arch === 'arm64' ? 'aarch64' : process.arch === 'x64' ? 'x86_64' : null;
  const o = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
  if (!a || !o || (o === 'windows' && a !== 'x86_64')) return null;
  return o + '-' + a;
}
const exeName = () => process.platform === 'win32' ? 'tor.exe' : 'tor';
const binPath = ver => path.join(root(), ver, 'tor', exeName());

async function getText(url, ms = 20000) {
  const r = await enet.fetch(url, { signal: AbortSignal.timeout(ms) }); if (!r.ok) throw new Error('HTTP ' + r.status + ' from ' + new URL(url).host); return r.text();
}
/** Pick the sha256 for `file` out of a "<hash>  <file>" list. */
function pickHash(list, file) {
  for (const line of String(list).split(/\r?\n/)) { const m = /^([a-f0-9]{64})\s+\*?(.+?)\s*$/i.exec(line); if (m && m[2] === file) return m[1].toLowerCase(); }
  return null;
}
async function latest() { const j = JSON.parse(await getText(HOSTS.api)); if (!/^\d+\.\d+(\.\d+)?$/.test(j.version || '')) throw new Error('Unexpected Tor version'); return j.version; }
const installed = () => { try { return fs.readdirSync(root()).filter(v => /^\d+\.\d+(\.\d+)?$/.test(v) && fs.existsSync(binPath(v))).sort((a, b) => a.localeCompare(b, undefined, { numeric: true })).pop() || ''; } catch (_) { return ''; } };

async function download(ver, plat) {
  const file = `tor-expert-bundle-${plat}-${ver}.tar.gz`, base = `${HOSTS.dist}/${ver}`;
  set({ state: 'downloading', pct: 2, msg: 'Getting Tor…' });
  const want = pickHash(await getText(base + '/sha256sums-signed-build.txt'), file); if (!want) throw new Error('No checksum published for ' + file);
  const res = await enet.fetch(`${base}/${file}`, { signal: AbortSignal.timeout(300000) }); if (!res.ok || !res.body) throw new Error('Download failed (HTTP ' + res.status + ')');
  fs.mkdirSync(root(), { recursive: true });
  const tmp = path.join(root(), file + '.part'), out = fs.createWriteStream(tmp), h = crypto.createHash('sha256');
  const total = +res.headers.get('content-length') || 0; let got = 0; const reader = res.body.getReader();
  for (;;) { const { done, value } = await reader.read(); if (done) break; h.update(value); got += value.length; if (!out.write(value)) await new Promise(r => out.once('drain', r)); if (total) set({ pct: 2 + Math.round(got / total * 80), msg: 'Downloading Tor…' }); }
  await new Promise((r, j) => { out.end(); out.on('finish', r); out.on('error', j); });
  if (h.digest('hex') !== want) { try { fs.unlinkSync(tmp); } catch (_) {} throw new Error('Tor download failed its integrity check, so it was discarded.'); }
  set({ pct: 85, msg: 'Unpacking…' });
  const dest = path.join(root(), ver + '.new'); fs.rmSync(dest, { recursive: true, force: true }); fs.mkdirSync(dest, { recursive: true });
  await new Promise((r, j) => execFile('tar', ['-xzf', tmp, '-C', dest], { windowsHide: true }, e => e ? j(new Error('Could not unpack Tor: ' + e.message)) : r()));
  try { fs.unlinkSync(tmp); } catch (_) {}
  if (!fs.existsSync(path.join(dest, 'tor', exeName()))) throw new Error('Tor package looked wrong');
  if (process.platform !== 'win32') { try { fs.chmodSync(path.join(dest, 'tor', exeName()), 0o755); } catch (_) {} }
  const fin = path.join(root(), ver); fs.rmSync(fin, { recursive: true, force: true }); fs.renameSync(dest, fin);
  for (const v of fs.readdirSync(root())) if (v !== ver && /^\d/.test(v)) fs.rmSync(path.join(root(), v), { recursive: true, force: true });   // drop older copies
  return ver;
}

const probe = (port, ms = 800) => new Promise(res => { const s = nodeNet.connect({ host: '127.0.0.1', port, timeout: ms }); s.on('connect', () => { s.destroy(); res(true); }); s.on('timeout', () => { s.destroy(); res(false); }); s.on('error', () => res(false)); });

function launch(bin, dir) {
  return new Promise((resolve, reject) => {
    const data = path.join(root(), 'data'); fs.mkdirSync(data, { recursive: true });
    const geo = path.join(dir, 'data');
    const args = ['--SocksPort', '127.0.0.1:' + PORT, '--DataDirectory', data, '--ClientOnly', '1', '--AvoidDiskWrites', '1', '--Log', 'notice stdout'];
    if (fs.existsSync(path.join(geo, 'geoip'))) args.push('--GeoIPFile', path.join(geo, 'geoip'), '--GeoIPv6File', path.join(geo, 'geoip6'));
    const env = Object.assign({}, process.env); if (process.platform === 'linux') env.LD_LIBRARY_PATH = path.dirname(bin) + (env.LD_LIBRARY_PATH ? ':' + env.LD_LIBRARY_PATH : '');
    let p; try { p = spawn(bin, args, { cwd: path.dirname(bin), env, windowsHide: true }); } catch (e) { return reject(e); }
    proc = p; let buf = '', done = false, last = '';
    const fin = (err) => { if (done) return; done = true; clearTimeout(to); err ? reject(err) : resolve(); };
    const to = setTimeout(() => { fin(new Error('Tor took too long to connect. Your network may block Tor.')); try { p.kill(); } catch (_) {} }, 120000);
    p.stdout.on('data', d => {
      buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const m = /Bootstrapped (\d+)%[^:]*(?:\(([^)]*)\))?:?\s*(.*)$/.exec(line);
        if (m) { const n = +m[1]; last = (m[3] || m[2] || '').trim(); set({ state: n >= 100 ? 'ready' : 'starting', pct: n >= 100 ? 100 : Math.max(st.pct, 90 + Math.round(n / 10)), msg: n >= 100 ? 'Connected to Tor' : 'Connecting to Tor… ' + n + '%' }); if (n >= 100) fin(); }
        else if (/\[err\]|\[warn\].*(Could not bind|Failed to parse)/.test(line)) last = line.replace(/^.*\] /, '').slice(0, 140);
      }
    });
    p.on('error', e => fin(e));
    p.on('exit', code => { if (proc === p) proc = null; if (!done) fin(new Error('Tor stopped' + (last ? ': ' + last : ' (code ' + code + ')'))); else if (wanted && st.state === 'ready') { set({ state: 'error', error: 'Tor stopped unexpectedly.', msg: '', pct: 0 }); } });
  });
}

/** Start Tor if it isn't running. Safe to call repeatedly. */
function start() {
  wanted = true; clearTimeout(stopTimer); stopTimer = null;
  if (ready() && proc) return Promise.resolve(true);
  if (starting) return starting;
  starting = (async () => {
    try {
      const plat = platform(); if (!plat) throw new Error('Tor isn’t available for this computer type.');
      set({ state: 'starting', pct: 1, msg: 'Starting Tor…', error: '' });
      let ver = installed();
      if (!ver) { ver = await download(await latest(), plat); }
      set({ version: ver, state: 'starting', pct: 90, msg: 'Connecting to Tor…' });
      if (await probe(PORT)) { try { if (proc) proc.kill(); } catch (_) {} await new Promise(r => setTimeout(r, 600)); }
      await launch(binPath(ver), path.join(root(), ver));
      if (!wanted) stop();
      return true;
    } catch (e) { set({ state: 'error', error: String(e.message || e).slice(0, 200), msg: '', pct: 0 }); try { if (proc) proc.kill(); } catch (_) {} return false; }
    finally { starting = null; }
  })();
  return starting;
}
function stop() { wanted = false; const p = proc; proc = null; try { if (p) p.kill(); } catch (_) {} set({ state: 'off', pct: 0, msg: '', error: '' }); }
/** Stop Tor shortly after nobody wants it (avoids flapping when settings change quickly). */
function release() { wanted = false; if (stopTimer || st.state === 'off') return; stopTimer = setTimeout(() => { stopTimer = null; if (!wanted) stop(); }, 1500); }
app.on('will-quit', () => { try { if (proc) proc.kill(); } catch (_) {} });

module.exports = { ID, PORT, start, stop, release, status, ready, onChange, pickHash, platform, probe };
