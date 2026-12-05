'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');

const { createZip, sanitizeFilePart } = require('../zip');
const engine = require('../engine');
const { createServer } = require('../server');

const PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!\xf9\x04\x01\x00\x00\x00\x00,\x00\x00\x00\x00\x01\x00\x01\x00\x00\x02\x02D\x01\x00;', 'binary');
const LOTTIE_BYTES = Buffer.from(JSON.stringify({ v: '5.5.7', fr: 60, ip: 0, op: 60, w: 320, h: 320 }), 'utf8');

test('zip.js creates valid ZIP with stored PNG, deflated JSON, and UTF-8 Turkish filenames', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dec-zip-'));
  try {
    const manifestObj = { kaynak: 'Türkçe Sunucu', adet: 2, bilgi: 'şğüöçıŞĞÜÖÇİ'.repeat(20) };
    const manifestStr = JSON.stringify(manifestObj, null, 2);

    const zipBuf = createZip([
      { name: 'emojis/statik/şeker_gülümseme.png', data: PNG_BYTES },
      { name: 'manifest.json', data: manifestStr },
    ]);

    const zipPath = path.join(tmpDir, 'arsiv.zip');
    const outDir = path.join(tmpDir, 'extracted');
    fs.writeFileSync(zipPath, zipBuf);

    execFileSync('powershell', [
      '-NoProfile',
      '-Command',
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${outDir.replace(/'/g, "''")}' -Force`,
    ]);

    const extractedPng = fs.readFileSync(path.join(outDir, 'emojis', 'statik', 'şeker_gülümseme.png'));
    const extractedJson = fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8');
    assert.deepEqual(extractedPng, PNG_BYTES);
    assert.equal(extractedJson, manifestStr);
    assert.equal(sanitizeFilePart('../../a:b*c?'), '____a_b_c_');
    assert.equal(sanitizeFilePart('..'), '_');
    assert.equal(sanitizeFilePart('   '), 'dosya');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('engine helpers sanitize names, resolve unique names, and compute guild limits', () => {
  assert.equal(engine.sanitizeEmojiName('  hello-world!  '), 'hello_world');
  assert.equal(engine.sanitizeEmojiName('a'), 'a_');
  assert.equal(engine.sanitizeEmojiName('___'), 'emoji');
  assert.equal(engine.applyNaming('cool-cat', { prefix: 'tr_', suffix: '_v2' }, false), 'tr_cool_cat_v2');
  assert.equal(engine.applyNaming('My Sticker', { prefix: 'pack ', suffix: '' }, true), 'pack My Sticker');

  const used = new Set(['pepe', 'pepe_2']);
  assert.equal(engine.resolveUniqueName('pepe', used, 32), 'pepe_3');

  const longBase = 'a'.repeat(32);
  const longUsed = new Set([longBase]);
  const uniqLong = engine.resolveUniqueName(longBase, longUsed, 32);
  assert.equal(uniqLong.length, 32);
  assert.ok(uniqLong.endsWith('_2'));

  assert.deepEqual(engine.guildLimits({ premium_tier: 0, features: [] }), {
    tier: 0, staticMax: 50, animatedMax: 50, stickerMax: 5,
  });
  assert.deepEqual(engine.guildLimits({ premium_tier: 2, features: ['MORE_EMOJI', 'MORE_STICKERS'] }), {
    tier: 2, staticMax: 200, animatedMax: 200, stickerMax: 60,
  });
});

function startMockDiscord() {
  const state = {
    rateLimitNext: false,
    staticLimitError: false,
    cdnHits: 0,
    uploadedEmojis: [],
    uploadedStickers: [],
    deletedEmojis: [],
    deletedStickers: [],
    srcEmojis: [
      { id: '100000000000000001', name: 'static_one', animated: false, managed: false, available: true },
      { id: '100000000000000002', name: 'anim_one', animated: true, managed: false, available: true },
      { id: '100000000000000003', name: 'existing_emoji', animated: false, managed: false, available: true },
    ],
    srcStickers: [
      { id: '200000000000000001', name: 'png_stick', description: 'desc', tags: 'smile', format_type: 1, available: true },
      { id: '200000000000000002', name: 'lottie_stick', description: '', tags: 'wave', format_type: 3, available: true },
      { id: '200000000000000003', name: 'gif_stick', description: '', tags: 'dance', format_type: 4, available: true },
    ],
    tgtEmojis: [
      { id: '300000000000000001', name: 'existing_emoji', animated: false, managed: false, available: true },
    ],
    tgtStickers: [
      { id: '400000000000000001', name: 'old_stick', description: '', tags: 'old', format_type: 1, available: true },
    ],
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://127.0.0.1');

    // CDN routes
    if (url.pathname.startsWith('/emojis/')) {
      state.cdnHits++;
      const isGif = url.pathname.endsWith('.gif');
      res.writeHead(200, { 'Content-Type': isGif ? 'image/gif' : 'image/png' });
      return res.end(isGif ? GIF_BYTES : PNG_BYTES);
    }
    if (url.pathname.startsWith('/stickers/')) {
      state.cdnHits++;
      if (url.pathname.endsWith('.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(LOTTIE_BYTES);
      }
      if (url.pathname.endsWith('.gif')) {
        res.writeHead(200, { 'Content-Type': 'image/gif' });
        return res.end(GIF_BYTES);
      }
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(PNG_BYTES);
    }

    // API auth check
    if (req.headers.authorization !== 'Bot valid-token' && req.headers.authorization !== 'valid-user-token') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ message: '401: Unauthorized' }));
    }

    if (state.rateLimitNext) {
      state.rateLimitNext = false;
      res.writeHead(429, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ retry_after: 0.05 }));
    }

    const send = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(obj === null ? '' : JSON.stringify(obj));
    };

    if (req.method === 'GET' && url.pathname === '/api/v10/users/@me/guilds') {
      return send(200, [
        { id: '111111111111111111', name: 'Kaynak Sunucu', owner: true },
        { id: '222222222222222222', name: 'Hedef Sunucu', owner: true },
      ]);
    }

    if (req.method === 'GET' && url.pathname === '/api/v10/guilds/111111111111111111') {
      return send(200, { id: '111111111111111111', name: 'Kaynak Sunucu', premium_tier: 1, features: [], approximate_member_count: 42 });
    }
    if (req.method === 'GET' && url.pathname === '/api/v10/guilds/111111111111111111/emojis') {
      return send(200, state.srcEmojis);
    }
    if (req.method === 'GET' && url.pathname === '/api/v10/guilds/111111111111111111/stickers') {
      return send(200, state.srcStickers);
    }

    if (req.method === 'GET' && url.pathname === '/api/v10/guilds/222222222222222222') {
      return send(200, { id: '222222222222222222', name: 'Hedef Sunucu', premium_tier: 0, features: [], approximate_member_count: 10 });
    }
    if (req.method === 'GET' && url.pathname === '/api/v10/guilds/222222222222222222/emojis') {
      return send(200, state.tgtEmojis);
    }
    if (req.method === 'GET' && url.pathname === '/api/v10/guilds/222222222222222222/stickers') {
      return send(200, state.tgtStickers);
    }

    const delEmojiMatch = url.pathname.match(/^\/api\/v10\/guilds\/222222222222222222\/emojis\/(\d+)$/);
    if (req.method === 'DELETE' && delEmojiMatch) {
      state.deletedEmojis.push(delEmojiMatch[1]);
      state.tgtEmojis = state.tgtEmojis.filter((e) => e.id !== delEmojiMatch[1]);
      res.writeHead(204);
      return res.end();
    }

    const delStickerMatch = url.pathname.match(/^\/api\/v10\/guilds\/222222222222222222\/stickers\/(\d+)$/);
    if (req.method === 'DELETE' && delStickerMatch) {
      state.deletedStickers.push(delStickerMatch[1]);
      state.tgtStickers = state.tgtStickers.filter((s) => s.id !== delStickerMatch[1]);
      res.writeHead(204);
      return res.end();
    }

    if (req.method === 'POST' && url.pathname === '/api/v10/guilds/222222222222222222/emojis') {
      const body = JSON.parse(rawBody.toString('utf8'));
      const isAnim = String(body.image || '').startsWith('data:image/gif');
      if (state.staticLimitError && !isAnim) {
        return send(400, { code: 30008, message: 'Maximum number of emojis reached (50)' });
      }
      const created = { id: String(900000000000000000 + state.uploadedEmojis.length), name: body.name, animated: isAnim };
      state.uploadedEmojis.push(created);
      state.tgtEmojis.push(created);
      return send(201, created);
    }

    if (req.method === 'POST' && url.pathname === '/api/v10/guilds/222222222222222222/stickers') {
      const text = rawBody.toString('utf8');
      const nameMatch = text.match(/name="name"\r\n\r\n([^\r\n]+)/);
      const name = nameMatch ? nameMatch[1] : 'sticker';
      const created = { id: String(950000000000000000 + state.uploadedStickers.length), name, format_type: 1 };
      state.uploadedStickers.push(created);
      state.tgtStickers.push(created);
      return send(201, created);
    }

    send(404, { message: 'Not Found' });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const base = `http://127.0.0.1:${server.address().port}`;
      resolve({
        state,
        base,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('engine inspect and run cover download, copy policies, limits, both mode, and abort', async () => {
  const mock = await startMockDiscord();
  const prevApi = process.env.DISCORD_API;
  const prevCdn = process.env.DISCORD_CDN;
  const prevMedia = process.env.DISCORD_MEDIA_CDN;
  process.env.DISCORD_API = `${mock.base}/api/v10`;
  process.env.DISCORD_CDN = mock.base;
  process.env.DISCORD_MEDIA_CDN = mock.base;

  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'dec-out-'));

  try {
    // 1. inspect in download mode (no target)
    const insDl = await engine.inspect({
      token: 'valid-token',
      userToken: false,
      srcId: '111111111111111111',
      tgtId: '',
      mode: 'download',
    });
    assert.equal(insDl.src.ok, true);
    assert.equal(insDl.tgt, null);
    assert.equal(insDl.src.emojis.length, 3);
    assert.equal(insDl.src.stickers.length, 3);

    // 2. inspect in copy mode (with target)
    const insCopy = await engine.inspect({
      token: 'valid-token',
      userToken: false,
      srcId: '111111111111111111',
      tgtId: '222222222222222222',
      mode: 'copy',
    });
    assert.equal(insCopy.tgt.ok, true);
    assert.deepEqual(insCopy.tgt.existingEmojiNames, ['existing_emoji']);
    assert.equal(insCopy.tgt.limits.staticMax, 50);

    // 3. run in download mode (ZIP + folder + manifest + split layout + prefix/suffix)
    const dlEvents = [];
    await engine.run(
      {
        token: 'valid-token',
        mode: 'download',
        srcId: '111111111111111111',
        srcName: 'Kaynak Sunucu',
        emojis: [
          { id: '100000000000000001', name: 'static_one', animated: false },
          { id: '100000000000000002', name: 'anim_one', animated: true },
        ],
        stickers: [
          { id: '200000000000000001', name: 'png_stick', format_type: 1, tags: 'smile' },
          { id: '200000000000000002', name: 'lottie_stick', format_type: 3, tags: 'wave' },
        ],
        config: {
          prefix: 'tr_',
          suffix: '_v1',
          downloadSize: '256',
          downloadZip: true,
          downloadFolder: true,
          folderPath: tmpOut,
          folderLayout: 'split',
          includeManifest: true,
        },
      },
      { emit: (ev) => dlEvents.push(ev) }
    );

    const folderEv = dlEvents.find((e) => e.type === 'folder');
    const zipEv = dlEvents.find((e) => e.type === 'zip');
    assert.ok(folderEv && fs.existsSync(path.join(folderEv.path, 'emojis', 'statik', 'tr_static_one_v1.png')));
    assert.ok(fs.existsSync(path.join(folderEv.path, 'emojis', 'animasyonlu', 'tr_anim_one_v1.gif')));
    assert.ok(fs.existsSync(path.join(folderEv.path, 'stickers', 'tr_png_stick_v1.png')));
    assert.ok(fs.existsSync(path.join(folderEv.path, 'stickers', 'tr_lottie_stick_v1.json')));
    assert.ok(fs.existsSync(path.join(folderEv.path, 'manifest.json')));
    assert.ok(zipEv && Buffer.isBuffer(zipEv.buffer) && zipEv.buffer.length > 100);

    // 4. run in copy mode: skip duplicate + 429 retry + Lottie skip
    mock.state.rateLimitNext = true;
    const copyLogs = [];
    const copyRes = await engine.run(
      {
        token: 'valid-token',
        mode: 'copy',
        srcId: '111111111111111111',
        tgtId: '222222222222222222',
        emojis: [
          { id: '100000000000000003', name: 'existing_emoji', animated: false },
          { id: '100000000000000001', name: 'static_one', animated: false },
        ],
        stickers: [
          { id: '200000000000000002', name: 'lottie_stick', format_type: 3 },
          { id: '200000000000000001', name: 'png_stick', format_type: 1, tags: 'smile' },
        ],
        config: { duplicatePolicy: 'skip' },
      },
      { log: (l) => copyLogs.push(l) }
    );
    assert.ok(copyLogs.some((l) => l.includes('Hız sınırı')));
    assert.equal(copyRes.stats.emoji.ok, 1);
    assert.equal(copyRes.stats['çıkartma'].ok, 1);
    assert.equal(copyRes.skipped, 2); // existing_emoji + lottie_stick

    // 5. rename & overwrite policies
    await engine.run({
      token: 'valid-token',
      mode: 'copy',
      srcId: '111111111111111111',
      tgtId: '222222222222222222',
      emojis: [{ id: '100000000000000003', name: 'existing_emoji', animated: false }],
      stickers: [],
      config: { duplicatePolicy: 'rename' },
    });
    assert.ok(mock.state.uploadedEmojis.some((e) => e.name === 'existing_emoji_2'));

    await engine.run({
      token: 'valid-token',
      mode: 'copy',
      srcId: '111111111111111111',
      tgtId: '222222222222222222',
      emojis: [{ id: '100000000000000003', name: 'existing_emoji', animated: false }],
      stickers: [],
      config: { duplicatePolicy: 'overwrite' },
    });
    assert.ok(mock.state.deletedEmojis.includes('300000000000000001'));

    // 6. wipeEmojis + 30008 static limit still allows animated emoji
    mock.state.staticLimitError = true;
    const limitRes = await engine.run({
      token: 'valid-token',
      mode: 'copy',
      srcId: '111111111111111111',
      tgtId: '222222222222222222',
      emojis: [
        { id: '100000000000000001', name: 's1', animated: false },
        { id: '100000000000000003', name: 's2', animated: false },
        { id: '100000000000000002', name: 'anim_after_limit', animated: true },
      ],
      stickers: [],
      config: { wipeEmojis: true, duplicatePolicy: 'allow' },
    });
    mock.state.staticLimitError = false;
    assert.equal(limitRes.stats.emoji.fail, 1);
    assert.equal(limitRes.stats.emoji.ok, 1);
    assert.equal(limitRes.skipped, 1); // s2 skipped after static limit hit

    // 7. both mode downloads once from CDN and produces both zip + target upload
    mock.state.cdnHits = 0;
    const bothEvents = [];
    const bothRes = await engine.run(
      {
        token: 'valid-token',
        mode: 'both',
        srcId: '111111111111111111',
        tgtId: '222222222222222222',
        srcName: 'Both Test',
        emojis: [{ id: '100000000000000002', name: 'both_anim', animated: true }],
        stickers: [],
        config: { duplicatePolicy: 'allow', downloadZip: true, downloadFolder: false },
      },
      { emit: (ev) => bothEvents.push(ev) }
    );
    assert.equal(mock.state.cdnHits, 1);
    assert.equal(bothRes.stats.emoji.ok, 1);
    assert.ok(bothEvents.some((e) => e.type === 'zip'));

    // 8. cancellation via AbortController
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      engine.run(
        {
          token: 'valid-token',
          mode: 'download',
          emojis: [{ id: '100000000000000001', name: 'x', animated: false }],
          stickers: [],
        },
        { signal: ac.signal }
      ),
      /durduruldu/
    );
  } finally {
    if (prevApi === undefined) delete process.env.DISCORD_API; else process.env.DISCORD_API = prevApi;
    if (prevCdn === undefined) delete process.env.DISCORD_CDN; else process.env.DISCORD_CDN = prevCdn;
    if (prevMedia === undefined) delete process.env.DISCORD_MEDIA_CDN; else process.env.DISCORD_MEDIA_CDN = prevMedia;
    fs.rmSync(tmpOut, { recursive: true, force: true });
    await mock.close();
  }
});

test('server.js enforces host/origin security and serves / and /asset', async () => {
  const mock = await startMockDiscord();
  const prevCdn = process.env.DISCORD_CDN;
  process.env.DISCORD_CDN = mock.base;

  const appServer = createServer();
  await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
  const port = appServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. GET /
    const rootRes = await fetch(`${baseUrl}/`);
    assert.equal(rootRes.status, 200);
    const html = await rootRes.text();
    assert.ok(html.includes('Emoji &amp; Çıkartma Kopyalayıcı'));

    // 2. Spoofed Host header -> 403
    const badHostRes = await new Promise((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/', headers: { Host: 'evil.example:4174' } },
        (res) => { res.resume(); resolve(res.statusCode); }
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(badHostRes, 403);

    // 3. Spoofed Origin header on POST -> 403
    const badOriginRes = await fetch(`${baseUrl}/cancel`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(badOriginRes.status, 403);

    // 4. Invalid /asset ID -> 400
    const badAsset = await fetch(`${baseUrl}/asset?type=emoji&id=not-a-snowflake`);
    assert.equal(badAsset.status, 400);

    // 5. Valid /asset proxy download -> 200
    const goodAsset = await fetch(`${baseUrl}/asset?type=emoji&id=100000000000000001&animated=0&size=256&name=test_emoji`);
    assert.equal(goodAsset.status, 200);
    assert.ok((goodAsset.headers.get('content-disposition') || '').includes('test_emoji.png'));
    const bodyBuf = Buffer.from(await goodAsset.arrayBuffer());
    assert.deepEqual(bodyBuf, PNG_BYTES);
  } finally {
    if (prevCdn === undefined) delete process.env.DISCORD_CDN; else process.env.DISCORD_CDN = prevCdn;
    await new Promise((r) => appServer.close(r));
    await mock.close();
  }
});

test('index.html script initializes cleanly and binds all button handlers', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'index.html must contain a <script> block');

  const elements = new Map();
  const makeEl = (tag = 'div', id = '', dataset = {}) => {
    const classes = new Set();
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      id,
      type: tag === 'input' ? 'text' : '',
      value: '',
      checked: false,
      disabled: false,
      textContent: '',
      _innerHTML: '',
      dataset,
      style: {},
      className: '',
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, force) => {
          const on = force === undefined ? !classes.has(c) : Boolean(force);
          if (on) classes.add(c);
          else classes.delete(c);
          return on;
        },
        contains: (c) => classes.has(c),
      },
      appendChild: (ch) => {
        children.push(ch);
        if (ch.id) elements.set(ch.id, ch);
        return ch;
      },
      querySelector: () => makeEl('i'),
      querySelectorAll: () => [],
      scrollHeight: 0,
      scrollTop: 0,
      focus: () => {},
      click: () => {},
      remove: () => {},
      closest: () => null,
    };
    Object.defineProperty(el, 'innerHTML', {
      get: () => el._innerHTML,
      set: (v) => {
        el._innerHTML = String(v);
        if (id === 'filterPills') {
          children.length = 0;
          const re = /data-f="([^"]+)"/g;
          let m;
          while ((m = re.exec(el._innerHTML)) !== null) {
            children.push(makeEl('button', '', { f: m[1] }));
          }
        }
      },
    });
    el.querySelectorAll = (sel) => {
      if (sel === 'button') return children;
      return [];
    };
    return el;
  };

  // Register every id="..." present in HTML markup
  const bodyHtml = html.slice(0, html.indexOf('<script>'));
  for (const m of bodyHtml.matchAll(/\bid="([^"]+)"/g)) {
    elements.set(m[1], makeEl('div', m[1]));
  }
  elements.get('token').type = 'password';

  const segButtons = {
    '#tokenSeg button': [
      makeEl('button', '', { v: 'user' }),
      makeEl('button', '', { v: 'bot' }),
    ],
    '#modeSeg button': [
      makeEl('button', '', { v: 'copy' }),
      makeEl('button', '', { v: 'download' }),
      makeEl('button', '', { v: 'both' }),
    ],
    '#tabs button': [
      makeEl('button', '', { tab: 'emojis' }),
      makeEl('button', '', { tab: 'stickers' }),
    ],
  };

  const ls = new Map();
  const context = {
    console,
    setTimeout,
    clearTimeout,
    URLSearchParams,
    TextDecoder,
    alert: () => {},
    fetch: async () => ({ ok: true, json: async () => ({}), text: async () => '' }),
    localStorage: {
      getItem: (k) => (ls.has(k) ? ls.get(k) : null),
      setItem: (k, v) => ls.set(k, String(v)),
    },
    document: {
      getElementById: (id) => {
        const found = elements.get(id);
        assert.ok(found, `Expected element #${id} to exist in HTML`);
        return found;
      },
      querySelectorAll: (sel) => segButtons[sel] || [],
      createElement: (tag) => makeEl(tag),
      body: makeEl('body'),
    },
  };

  vm.runInNewContext(scriptMatch[1], context);

  // Verify core handlers are bound
  for (const id of ['check', 'listGuildsBtn', 'eye', 'btnSelAll', 'btnClear', 'stopBtn', 'clrLog']) {
    assert.equal(typeof elements.get(id).onclick, 'function', `#${id}.onclick must be bound`);
  }
  assert.equal(typeof elements.get('runForm').onsubmit, 'function', '#runForm.onsubmit must be bound');

  for (const b of segButtons['#modeSeg button']) {
    assert.equal(typeof b.onclick, 'function');
  }
  for (const b of segButtons['#tokenSeg button']) {
    assert.equal(typeof b.onclick, 'function');
  }
  for (const b of segButtons['#tabs button']) {
    assert.equal(typeof b.onclick, 'function');
  }

  // Simulate clicking mode & token buttons
  segButtons['#modeSeg button'][1].onclick(); // download
  assert.equal(elements.get('copyConfigBox').style.display, 'none');
  assert.equal(elements.get('downloadConfigBox').style.display, 'block');

  segButtons['#modeSeg button'][0].onclick(); // copy
  assert.equal(elements.get('copyConfigBox').style.display, 'block');
  assert.equal(elements.get('downloadConfigBox').style.display, 'none');

  segButtons['#tokenSeg button'][1].onclick(); // bot
  assert.equal(elements.get('usernote').style.display, 'none');

  elements.get('eye').onclick();
  assert.equal(elements.get('token').type, 'text');
  elements.get('eye').onclick();
  assert.equal(elements.get('token').type, 'password');
});
