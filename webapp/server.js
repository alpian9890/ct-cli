'use strict';
/**
 * webapp/server.js — server HTTP lokal untuk mode `ctsolver start --local`.
 *
 * Hanya mendengarkan 127.0.0.1 (localhost). Menyajikan UI dan API JSON.
 *
 * Keamanan:
 *   - bind 127.0.0.1 saja
 *   - token acak per proses; wajib disertakan pada setiap request API
 *     (dikirim ke browser lewat URL saat pertama dibuka)
 *   - tidak ada endpoint yang mengeksekusi perintah shell
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const ui = require('../lib/ui');
const captchaTypes = require('../captchatypes');

const ASSETS = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function readAsset(rel) {
  const name = path.normalize(rel).replace(/^([.][.][/\\])+/, '').replace(/^[/\\]+/, '');

  // 1) aset tertanam (hasil build SEA): tersedia sebagai __CT_ASSETS
  const embedded = globalThis.__CT_ASSETS;
  if (embedded && Object.prototype.hasOwnProperty.call(embedded, name)) {
    return Buffer.from(embedded[name], 'utf8');
  }

  // 2) fallback: baca dari disk (saat dijalankan dari sumber)
  const file = path.join(ASSETS, name);
  if (!file.startsWith(ASSETS)) return null;
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

/**
 * Jalankan server.
 * @param {{engine:object, port:number, host?:string, session:object, actions:object}} opts
 * @returns {Promise<{server:http.Server, port:number, url:string, close:Function}>}
 */
async function startServer({ engine, port = 8080, host = '127.0.0.1', session, actions }) {
  const token = crypto.randomBytes(24).toString('hex');
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    // --- aset statis -------------------------------------------------
    if (!u.pathname.startsWith('/api/')) {
      if (u.pathname === '/token') {
        // halaman utama menerima token lewat path agar tidak muncul di query log
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(token);
      }
      if (u.pathname === '/') {
        const html = readAsset('index.html');
        if (!html) { res.writeHead(500); return res.end('index.html tidak ditemukan'); }
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
        return res.end(html);
      }
      const asset = readAsset(u.pathname.replace(/^\/+/, ''));
      if (!asset) { res.writeHead(404); return res.end('not found'); }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(u.pathname)] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      return res.end(asset);
    }

    // --- API ---------------------------------------------------------
    // token wajib (kecuali /api/ping untuk health check sederhana)
    const given = req.headers['x-ct-token'] || u.searchParams.get('t');
    if (given !== token) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'token tidak valid' }));
    }

    const json = (obj, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(obj));
    };

    const readBody = () => new Promise((resolve) => {
      let d = '';
      req.on('data', (c) => { d += c; if (d.length > 1e6) req.destroy(); });
      req.on('end', () => {
        try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); }
      });
    });

    try {
      // status
      if (u.pathname === '/api/state') {
        return json({
          ...engine.snapshot(),
          session: { uid: session.uid, username: session.username },
          types: captchaTypes.table(),
          now: Date.now(),
        });
      }

      if (u.pathname === '/api/start') {
        const r = engine.start();
        return json(r);
      }
      if (u.pathname === '/api/stop') {
        return json(engine.stop());
      }
      if (u.pathname === '/api/quit') {
        json({ ok: true });
        // beri waktu respons terkirim
        setTimeout(() => actions.quit(), 150);
        return;
      }

      // gambar
      if (u.pathname === '/api/grid-image') {
        const img = await engine.gridImage();
        return json(img || {});
      }
      if (u.pathname === '/api/widget-image') {
        const img = await engine.widgetImage();
        return json(img || {});
      }

      // aksi captcha
      if (u.pathname === '/api/answer' && req.method === 'POST') {
        const body = await readBody();
        const cells = Array.isArray(body.cells) ? body.cells.map(Number) : [];
        return json(engine.command({ type: 'answer', cells }));
      }
      if (u.pathname === '/api/skip' && req.method === 'POST') {
        return json(engine.command({ type: 'skip' }));
      }
      if (u.pathname === '/api/reload' && req.method === 'POST') {
        return json(engine.command({ type: 'reload' }));
      }
      if (u.pathname === '/api/reclick' && req.method === 'POST') {
        return json(engine.command({ type: 'reclick' }));
      }

      // pengaturan
      if (u.pathname === '/api/settings' && req.method === 'GET') {
        return json(actions.getSettings());
      }
      if (u.pathname === '/api/settings' && req.method === 'POST') {
        const body = await readBody();
        return json(actions.setSettings(body));
      }

      // tipe captcha aktif
      if (u.pathname === '/api/type' && req.method === 'POST') {
        const body = await readBody();
        return json(actions.setType(body.type || null));
      }

      // akun
      if (u.pathname === '/api/accounts') {
        return json(actions.listAccounts());
      }
      if (u.pathname === '/api/login' && req.method === 'POST') {
        const body = await readBody();
        return json(await actions.login(body));
      }
      if (u.pathname === '/api/logout' && req.method === 'POST') {
        return json(await actions.logout());
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'endpoint tidak dikenal' }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: e.message }));
    }
  });

  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  // coba port, naik bila sibuk (hanya untuk mode default tanpa port eksplisit)
  const listen = (p) => new Promise((resolve, reject) => {
    const onErr = (e) => {
      server.removeListener('listening', onOk);
      reject(e);
    };
    const onOk = () => {
      server.removeListener('error', onErr);
      resolve();
    };
    server.once('error', onErr);
    server.once('listening', onOk);
    server.listen(p, host);
  });

  let used = port;
  try {
    await listen(port);
  } catch (e) {
    if (e.code === 'EADDRINUSE' && opts_allowBump(port)) {
      const next = await findFree(port + 1);
      await listen(next);
      used = next;
    } else {
      throw e;
    }
  }

  const url = `http://localhost:${used}/`;

  return {
    server,
    port: used,
    url,
    token,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) { try { s.destroy(); } catch { /* opsional */ } }
      });
    },
  };
}

function opts_allowBump() {
  // naikkan ke port bebas berikutnya bila port yang diminta sibuk
  return true;
}

function findFree(start) {
  return new Promise((resolve) => {
    const net = require('net');
    const srv = net.createServer();
    srv.once('error', () => resolve(findFree(start + 1)));
    srv.once('listening', () => srv.close(() => resolve(start)));
    srv.listen(start, '127.0.0.1');
  });
}

module.exports = { startServer };
