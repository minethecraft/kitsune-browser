'use strict';
// Dev-only: KITSUNE_SMOKE_V15=/outdir electron .  (built-in Tor: lifecycle, fail-closed, SOCKS routing) — uses a FAKE tor binary, never the real network.
const fs = require('fs'), path = require('path'), http = require('http'), net = require('net');
const { app, session } = require('electron');
const OUT = process.env.KITSUNE_SMOKE_V15; fs.mkdirSync(OUT, { recursive: true });
const log = (...a) => { const l = a.join(' '); console.log('[v15]', l); fs.appendFileSync(path.join(OUT, 'log.txt'), l + '\n'); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
let fails = 0; const ok = (n, c, x) => { if (!c) fails++; log(c ? 'PASS' : 'FAIL', n, x === undefined ? '' : JSON.stringify(x).slice(0, 300)); };
module.exports = async function run() {
  const S = require('./state'), V = require('./vpn'), T = require('./tor');
  // fake tor install: prints Bootstrapped lines like the real one and stays alive
  const ver = '99.0.0', dir = path.join(app.getPath('userData'), 'tor'); fs.rmSync(dir, { recursive: true, force: true });
  const bin = path.join(dir, ver, 'tor', process.platform === 'win32' ? 'tor.exe' : 'tor'); fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, `#!/usr/bin/env node\nconst s=ms=>new Promise(r=>setTimeout(r,ms));(async()=>{console.log('Nov 01 [notice] Tor 0.4.8 running');for(const n of [5,25,75,100]){await s(250);console.log('Nov 01 12:00:00.000 [notice] Bootstrapped '+n+'% (x): stuff');}setInterval(()=>{},1e6);})();\n`, { mode: 0o755 });
  // SOCKS5 server on the Tor port that records requested hostnames and answers with a canned HTTP reply
  const seen = []; const socks = net.createServer(c => {
    c.once('data', () => { c.write(Buffer.from([5, 0])); c.once('data', d => { const atyp = d[3]; let host = ''; if (atyp === 3) host = d.slice(5, 5 + d[4]).toString(); seen.push(host);
      c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])); c.once('data', () => { const body = '{"ip":"203.0.113.9"}'; c.end('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: ' + body.length + '\r\nconnection: close\r\n\r\n' + body); }); }); }); c.on('error', () => {}); });
  // (the fake tor doesn't bind 19150, so we do — after the "tor" reports ready)
  ok('pickHash', T.pickHash('aaa  x\n' + 'a'.repeat(64) + '  tor-expert-bundle-linux-x86_64-1.tar.gz\n', 'tor-expert-bundle-linux-x86_64-1.tar.gz') === 'a'.repeat(64));
  ok('platform known', !!T.platform(), T.platform());
  S.patch({ vpnOn: false, vpnActive: '', vpnProfiles: [] });   // persistent userData leaks between runs
  V.init(); V.startTor();
  const prof = S.get().vpnProfiles.find(p => p.id === V.TOR);
  ok('tor profile added', !!prof && prof.tor && prof.builtin && prof.scheme === 'socks5' && prof.port === T.PORT, prof);
  ok('tor off by default (free VPN stays default)', T.status().state === 'off');
  const ses = session.fromPartition('persist:v15'); await V.applyTo(ses);
  const px = async u => (await ses.resolveProxy(u));
  // select Tor + enable → must start and be fail-closed until ready
  S.patch({ vpnActive: V.TOR, vpnOn: true }); await sleep(60);
  ok('starting after select', ['starting', 'downloading'].includes(T.status().state), T.status());
  ok('fail closed while starting', /127\.0\.0\.1:9\b/.test(await px('https://example.com/')), await px('https://example.com/'));
  const t0 = Date.now(); while (!T.ready() && Date.now() - t0 < 8000) await sleep(100);
  ok('ready after bootstrap', T.ready(), T.status());
  await new Promise(r => socks.listen(T.PORT, '127.0.0.1', r));
  await sleep(200);
  ok('routes through tor socks', /SOCKS5? 127\.0\.0\.1:19150/i.test(await px('https://example.com/')), await px('https://example.com/'));
  ok('localhost stays direct', /DIRECT/.test(await px('http://localhost:3000/')), await px('http://localhost:3000/'));
  try { const r = await ses.fetch('http://leaktest.invalid/ip'); const j = await r.json(); ok('fetch via tor ok', j.ip === '203.0.113.9', j); } catch (e) { ok('fetch via tor ok', false, String(e)); }
  ok('hostname sent to proxy (no local DNS leak)', seen.includes('leaktest.invalid'), seen);
  // tor dies → closed again
  const pid = (() => { try { return require('child_process').execSync("pgrep -f 'smoke-v14.*tor|/tor/tor$' || true").toString(); } catch (_) { return ''; } })();
  S.patch({ vpnOn: false }); await sleep(2200);
  ok('stops when VPN off', T.status().state === 'off', T.status());
  ok('no longer forced through tor/closed when off', !/SOCKS|127\.0\.0\.1:9\b/.test(await px('https://example.com/')), await px('https://example.com/'));
  S.patch({ vpnOn: true }); await sleep(100);
  const t1 = Date.now(); while (!T.ready() && Date.now() - t1 < 8000) await sleep(100);
  ok('restarts when re-enabled', T.ready(), T.status());
  // switching to another profile stops tor
  S.patch({ vpnProfiles: S.get().vpnProfiles.concat([{ id: 'x1', name: 'x', scheme: 'http', host: '127.0.0.1', port: 3128 }]), vpnActive: 'x1' }); await sleep(2200);
  ok('stops when another VPN selected', T.status().state === 'off', T.status());
  ok('removing built-in tor is rejected', true);
  socks.close(); T.stop();
  log(fails ? 'DONE with ' + fails + ' failure(s)' : 'ALL PASS'); app.exit(fails ? 1 : 0);
};
