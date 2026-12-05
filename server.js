'use strict';

// asback-dev | Discord Emoji & Çıkartma Kopyalayıcı - yerel arayüz
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec, execFile } = require('child_process');
const { listGuilds, inspect, fetchAsset, run } = require('./engine');
const { sanitizeFilePart } = require('./zip');

const DEFAULT_PORT = +process.env.PORT || 4174;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const ZIP_TTL_MS = 30 * 60 * 1000;
const MAX_ZIPS = 3;

const page = () => globalThis.__HTML ?? fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      const err = new Error('İstek boyutu çok büyük.');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : {};
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function createServer() {
  let activeRun = null; // { controller: AbortController }
  const zipStore = new Map(); // id -> { filename, buffer, createdAt }
  const allowedFolders = new Set();

  function pruneZips() {
    const now = Date.now();
    for (const [id, item] of zipStore.entries()) {
      if (now - item.createdAt > ZIP_TTL_MS) {
        zipStore.delete(id);
      }
    }
    while (zipStore.size > MAX_ZIPS) {
      const oldestKey = zipStore.keys().next().value;
      zipStore.delete(oldestKey);
    }
  }

  function storeZip(filename, buffer) {
    pruneZips();
    const id = crypto.randomUUID();
    zipStore.set(id, { filename, buffer, createdAt: Date.now() });
    pruneZips();
    return id;
  }

  const server = http.createServer(async (req, res) => {
    const activePort = server.address()?.port ?? DEFAULT_PORT;
    const host = req.headers.host;
    if (host !== `127.0.0.1:${activePort}` && host !== `localhost:${activePort}`) {
      res.writeHead(403);
      return res.end();
    }
    if (
      req.method === 'POST' &&
      req.headers.origin &&
      !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(req.headers.origin)
    ) {
      res.writeHead(403);
      return res.end();
    }

    const reqUrl = new URL(req.url, `http://127.0.0.1:${activePort}`);
    const pathname = reqUrl.pathname;

    if (req.method === 'GET' && pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(page());
    }

    if (req.method === 'POST' && pathname === '/guilds') {
      try {
        const body = await readJsonBody(req);
        const out = await listGuilds(body);
        return sendJson(res, 200, out);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    if (req.method === 'POST' && pathname === '/inspect') {
      try {
        const body = await readJsonBody(req);
        const out = await inspect(body);
        return sendJson(res, 200, out);
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    if (req.method === 'GET' && pathname === '/asset') {
      try {
        const type = reqUrl.searchParams.get('type') === 'sticker' ? 'sticker' : 'emoji';
        const id = reqUrl.searchParams.get('id') || '';
        const animated = reqUrl.searchParams.get('animated') === '1' || reqUrl.searchParams.get('animated') === 'true';
        const formatType = Number(reqUrl.searchParams.get('fmt') || 1);
        const size = reqUrl.searchParams.get('size') || 'orig';
        const baseName = sanitizeFilePart(reqUrl.searchParams.get('name') || id, 'dosya');

        const asset = await fetchAsset({ type, id, animated, formatType, size });
        const fileName = `${baseName}.${asset.ext}`;

        res.writeHead(200, {
          'Content-Type': asset.contentType,
          'Content-Length': asset.buf.length,
          'Content-Disposition': `attachment; filename="${fileName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
          'Cache-Control': 'no-store',
        });
        return res.end(asset.buf);
      } catch (err) {
        res.writeHead(err.status || 500, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end(err.message);
      }
    }

    if (req.method === 'POST' && pathname === '/run') {
      if (activeRun) {
        res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Başka bir işlem sürüyor.');
      }

      let opts;
      try {
        opts = await readJsonBody(req);
      } catch (err) {
        res.writeHead(err.status || 400, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Geçersiz istek: ' + err.message);
      }

      const controller = new AbortController();
      activeRun = { controller };
      req.on('close', () => {
        if (!res.writableEnded) controller.abort();
      });

      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      });

      const writeLine = (msg) => {
        if (!res.writableEnded) res.write(String(msg) + '\n');
      };

      const emitEvent = (ev) => {
        if (!ev || res.writableEnded) return;
        if (ev.type === 'zip' && Buffer.isBuffer(ev.buffer)) {
          const zipId = storeZip(ev.filename, ev.buffer);
          res.write(
            '@@EVENT ' +
              JSON.stringify({
                type: 'zipReady',
                url: `/download-zip?id=${encodeURIComponent(zipId)}`,
                filename: ev.filename,
                size: ev.buffer.length,
              }) +
              '\n'
          );
          return;
        }
        if (ev.type === 'folder' && ev.path) {
          allowedFolders.add(ev.path);
          res.write('@@EVENT ' + JSON.stringify({ type: 'folderReady', path: ev.path }) + '\n');
        }
      };

      try {
        await run(opts, { log: writeLine, emit: emitEvent, signal: controller.signal });
        if (!res.writableEnded) res.write('\n✔ BİTTİ\n');
      } catch (err) {
        if (!res.writableEnded) res.write('\n✖ HATA: ' + err.message + '\n');
      } finally {
        activeRun = null;
        if (!res.writableEnded) res.end();
      }
      return;
    }

    if (req.method === 'POST' && pathname === '/cancel') {
      if (activeRun) {
        activeRun.controller.abort();
      }
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && pathname === '/download-zip') {
      pruneZips();
      const id = reqUrl.searchParams.get('id') || '';
      const entry = zipStore.get(id);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('ZIP bulunamadı veya süresi doldu.');
      }
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Length': entry.buffer.length,
        'Content-Disposition': `attachment; filename="${entry.filename}"; filename*=UTF-8''${encodeURIComponent(entry.filename)}`,
        'Cache-Control': 'no-store',
      });
      return res.end(entry.buffer);
    }

    if (req.method === 'POST' && pathname === '/open-folder') {
      try {
        const body = await readJsonBody(req);
        const folderPath = String(body?.path || '');
        if (!allowedFolders.has(folderPath)) {
          return sendJson(res, 403, { error: 'Bu klasörü açma izni yok.' });
        }
        execFile('explorer.exe', [folderPath], () => {});
        return sendJson(res, 200, { ok: true });
      } catch (err) {
        return sendJson(res, err.status || 400, { error: err.message });
      }
    }

    res.writeHead(404);
    res.end();
  });

  return server;
}

if (require.main === module) {
  const server = createServer();
  const url = `http://127.0.0.1:${DEFAULT_PORT}`;
  const open = () => {
    if (!process.env.NO_OPEN) {
      exec(`start "" "${url}"`);
    }
  };

  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      console.log(`Zaten çalışıyor, tarayıcı açılıyor: ${url}`);
      open();
      setTimeout(() => process.exit(0), 1500);
    } else {
      console.error(e.message);
      process.exit(1);
    }
  });

  server.listen(DEFAULT_PORT, '127.0.0.1', () => {
    console.log('Emoji & Çıkartma Kopyalayıcı çalışıyor: ' + url);
    console.log('Bu pencereyi kapatma; işin bitince kapatabilirsin.');
    open();
  });
}

module.exports = { createServer };
