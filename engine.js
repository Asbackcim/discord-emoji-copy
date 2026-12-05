'use strict';

const fs = require('fs');
const path = require('path');
const { createZip, sanitizeFilePart } = require('./zip');

const API = () => process.env.DISCORD_API || 'https://discord.com/api/v10';
const CDN = () => process.env.DISCORD_CDN || 'https://cdn.discordapp.com';
const MEDIA_CDN = () => process.env.DISCORD_MEDIA_CDN || 'https://media.discordapp.net';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const EMOJI_UPLOAD_MAX_BYTES = 256 * 1024;
const SNOWFLAKE_RE = /^\d{15,22}$/;

function isSeaRuntime() {
  try {
    const sea = require('node:sea');
    return typeof sea.isSea === 'function' && sea.isSea();
  } catch {
    return false;
  }
}

function getAppBaseDir() {
  return isSeaRuntime() ? path.dirname(process.execPath) : __dirname;
}

function cleanToken(raw) {
  return String(raw || '')
    .trim()
    .replace(/^Bot\s+/i, '')
    .replace(/^["']|["']$/g, '')
    .trim();
}

function sanitizeEmojiName(name) {
  let clean = String(name || '')
    .replace(/[^a-zA-Z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32)
    .replace(/_+$/g, '');

  if (!clean) clean = 'emoji';
  while (clean.length < 2) clean += '_';
  return clean;
}

function sanitizeStickerName(name) {
  let clean = String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 30)
    .trim();

  if (!clean) clean = 'cikartma';
  while (clean.length < 2) clean += '_';
  return clean;
}

function applyNaming(name, { prefix = '', suffix = '' } = {}, isSticker = false) {
  const combined = `${String(prefix || '')}${String(name || '')}${String(suffix || '')}`;
  return isSticker ? sanitizeStickerName(combined) : sanitizeEmojiName(combined);
}

function resolveUniqueName(base, usedLowerSet, maxLen) {
  const safeBase = String(base || 'item').slice(0, maxLen);
  if (!usedLowerSet.has(safeBase.toLowerCase())) {
    return safeBase;
  }
  for (let i = 2; i < 10000; i++) {
    const tag = `_${i}`;
    const trimmed = safeBase.slice(0, Math.max(1, maxLen - tag.length));
    const candidate = `${trimmed}${tag}`;
    if (!usedLowerSet.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return safeBase;
}

function guildLimits(guild) {
  const tier = Number(guild?.premium_tier || 0);
  const features = Array.isArray(guild?.features) ? guild.features : [];
  const tierEmojis = [50, 100, 150, 250][tier] ?? 50;
  const tierStickers = [5, 15, 30, 60][tier] ?? 5;

  const staticMax = features.includes('MORE_EMOJI') ? Math.max(tierEmojis, 200) : tierEmojis;
  const animatedMax = features.includes('MORE_EMOJI') ? Math.max(tierEmojis, 200) : tierEmojis;
  const stickerMax = features.includes('MORE_STICKERS') ? Math.max(tierStickers, 60) : tierStickers;

  return { tier, staticMax, animatedMax, stickerMax };
}

function emojiCdnUrl(id, animated, size = 'orig') {
  const ext = animated ? 'gif' : 'png';
  const base = `${CDN()}/emojis/${id}.${ext}`;
  if (!size || size === 'orig') {
    return animated ? base : `${base}?quality=lossless`;
  }
  const num = Number(size);
  if (!Number.isFinite(num) || num <= 0) {
    return animated ? base : `${base}?quality=lossless`;
  }
  return animated ? `${base}?size=${num}` : `${base}?size=${num}&quality=lossless`;
}

function stickerExt(formatType) {
  const ft = Number(formatType);
  if (ft === 3) return 'json';
  if (ft === 4) return 'gif';
  return 'png';
}

function stickerFormatLabel(formatType) {
  const ft = Number(formatType);
  if (ft === 1) return 'PNG';
  if (ft === 2) return 'APNG';
  if (ft === 3) return 'Lottie';
  if (ft === 4) return 'GIF';
  return 'Bilinmeyen';
}

function stickerCdnUrl(id, formatType) {
  const ft = Number(formatType);
  if (ft === 3) return `${CDN()}/stickers/${id}.json`;
  if (ft === 4) return `${MEDIA_CDN()}/stickers/${id}.gif`;
  return `${CDN()}/stickers/${id}.png`;
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    const err = new Error('İşlem kullanıcı tarafından durduruldu.');
    err.name = 'AbortError';
    throw err;
  }
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('İşlem kullanıcı tarafından durduruldu.');
      err.name = 'AbortError';
      return reject(err);
    }
    const timer = setTimeout(() => {
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('İşlem kullanıcı tarafından durduruldu.');
      err.name = 'AbortError';
      reject(err);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function createApiClient({ token, userToken = false, signal, log = () => {} }) {
  const cleaned = cleanToken(token);

  async function api(method, route, body, form) {
    for (let attempt = 0; attempt < 8; attempt++) {
      throwIfAborted(signal);
      const headers = {
        Authorization: userToken ? cleaned : `Bot ${cleaned}`,
        ...(userToken ? { 'User-Agent': USER_AGENT } : {}),
      };
      let payload;
      if (form) {
        payload = form;
      } else if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }

      const res = await fetch(API() + route, {
        method,
        headers,
        body: payload,
        signal,
      });

      if (res.status === 429) {
        const j = await res.json().catch(() => ({}));
        const waitSec = Number(j.retry_after ?? 1);
        const waitMs = Math.max(250, Math.ceil(waitSec * 1000) + 250);
        log(`~ Hız sınırı, ${(waitMs / 1000).toFixed(1)}sn bekleniyor...`);
        await sleep(waitMs, signal);
        continue;
      }

      if (res.status === 204) return null;

      const text = await res.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }

      if (!res.ok) {
        const msg = typeof data === 'object' && data !== null && data.message ? data.message : text;
        const e = new Error(`${method} ${route} -> ${res.status} ${msg}`);
        e.status = res.status;
        e.code = typeof data === 'object' && data !== null ? data.code : undefined;
        throw e;
      }
      return data;
    }
    throw new Error('Hız sınırı aşıldı: ' + route);
  }

  return { api };
}

async function downloadUrl(url, signal) {
  throwIfAborted(signal);
  const res = await fetch(url, { signal });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  const contentType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
  return { buf, contentType };
}

function toDataUri(buf, contentType) {
  return `data:${contentType || 'image/png'};base64,${buf.toString('base64')}`;
}

function formatGuildError(err) {
  if (err.status === 401) {
    return 'Token geçersiz (401). Tokeni kontrol et.';
  }
  if (err.status === 403 || err.status === 404) {
    return 'Erişim yok (bu sunucuda üye değilsin veya bot yok).';
  }
  return err.message;
}

async function listGuilds({ token, userToken = false }) {
  const cleaned = cleanToken(token);
  if (!cleaned) throw new Error('Token boş.');
  const { api } = createApiClient({ token: cleaned, userToken });
  let list;
  try {
    list = await api('GET', '/users/@me/guilds');
  } catch (err) {
    if (err.status === 401) throw new Error('Token geçersiz (401).');
    throw err;
  }
  if (!Array.isArray(list)) return { guilds: [] };
  const guilds = list
    .map((g) => ({
      id: String(g.id),
      name: String(g.name || g.id),
      icon: g.icon ? `${CDN()}/icons/${g.id}/${g.icon}.png?size=64` : null,
      owner: Boolean(g.owner),
      permissions: g.permissions ?? '0',
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'tr'));
  return { guilds };
}

async function inspectGuild(api, id, includeAssets) {
  id = String(id || '').trim();
  if (!id) return { ok: false, error: 'Sunucu ID boş.' };
  try {
    const [g, rawEmojis, rawStickers] = await Promise.all([
      api('GET', `/guilds/${id}?with_counts=true`),
      api('GET', `/guilds/${id}/emojis`),
      api('GET', `/guilds/${id}/stickers`).catch(() => []),
    ]);

    const emojisList = Array.isArray(rawEmojis) ? rawEmojis : [];
    const stickersList = Array.isArray(rawStickers) ? rawStickers : [];
    const staticCount = emojisList.filter((e) => !e.animated).length;
    const animatedCount = emojisList.filter((e) => !!e.animated).length;

    const base = {
      ok: true,
      id: String(g.id || id),
      name: g.name,
      icon: g.icon ? `${CDN()}/icons/${id}/${g.icon}.png?size=96` : null,
      members: g.approximate_member_count ?? null,
      limits: guildLimits(g),
      counts: {
        static: staticCount,
        animated: animatedCount,
        totalEmojis: emojisList.length,
        stickers: stickersList.length,
      },
    };

    if (includeAssets) {
      base.emojis = emojisList.map((e) => ({
        id: String(e.id),
        name: String(e.name || 'emoji'),
        animated: Boolean(e.animated),
        managed: Boolean(e.managed),
        available: e.available !== false,
        ext: e.animated ? 'gif' : 'png',
        previewUrl: emojiCdnUrl(e.id, Boolean(e.animated), '128'),
      }));
      base.stickers = stickersList.map((s) => {
        const formatType = Number(s.format_type || 1);
        return {
          id: String(s.id),
          name: String(s.name || 'cikartma'),
          description: String(s.description || ''),
          tags: String(s.tags || 'sticker'),
          format_type: formatType,
          formatLabel: stickerFormatLabel(formatType),
          available: s.available !== false,
          uploadable: formatType !== 3,
          ext: stickerExt(formatType),
          previewUrl: stickerCdnUrl(s.id, formatType),
        };
      });
    } else {
      base.existingEmojiNames = emojisList.map((e) => String(e.name || ''));
      base.existingStickerNames = stickersList.map((s) => String(s.name || ''));
    }

    return base;
  } catch (err) {
    return { ok: false, error: formatGuildError(err) };
  }
}

async function inspect({ token, userToken = false, srcId, tgtId, mode = 'copy' }) {
  const cleaned = cleanToken(token);
  if (!cleaned) return { error: 'Token boş.' };
  const { api } = createApiClient({ token: cleaned, userToken });

  const cleanSrcId = String(srcId || '').trim();
  const cleanTgtId = String(tgtId || '').trim();

  const srcPromise = inspectGuild(api, cleanSrcId, true);
  const needTarget = mode !== 'download' || cleanTgtId.length > 0;
  const tgtPromise = needTarget
    ? (cleanTgtId ? inspectGuild(api, cleanTgtId, false) : Promise.resolve({ ok: false, error: 'Hedef sunucu ID boş.' }))
    : Promise.resolve(null);

  const [src, tgt] = await Promise.all([srcPromise, tgtPromise]);
  return { src, tgt };
}

async function fetchAsset({ type, id, animated = false, formatType = 1, size = 'orig' }) {
  const cleanId = String(id || '').trim();
  if (!SNOWFLAKE_RE.test(cleanId)) {
    const err = new Error('Geçersiz asset ID.');
    err.status = 400;
    throw err;
  }

  if (type === 'sticker') {
    const ft = Number(formatType || 1);
    const primaryUrl = stickerCdnUrl(cleanId, ft);
    let dl = await downloadUrl(primaryUrl);
    if (!dl && ft === 4) {
      dl = await downloadUrl(`${CDN()}/stickers/${cleanId}.gif`);
    }
    if (!dl) {
      const err = new Error('Çıkartma indirilemedi.');
      err.status = 404;
      throw err;
    }
    return { buf: dl.buf, contentType: dl.contentType, ext: stickerExt(ft) };
  }

  const isAnim = animated === true || animated === '1' || animated === 'true';
  const url = emojiCdnUrl(cleanId, isAnim, size || 'orig');
  const dl = await downloadUrl(url);
  if (!dl) {
    const err = new Error('Emoji indirilemedi.');
    err.status = 404;
    throw err;
  }
  return {
    buf: dl.buf,
    contentType: dl.contentType || (isAnim ? 'image/gif' : 'image/png'),
    ext: isAnim ? 'gif' : 'png',
  };
}

function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function downloadStickerAsset(id, formatType, signal) {
  const ft = Number(formatType || 1);
  let dl = await downloadUrl(stickerCdnUrl(id, ft), signal);
  if (!dl && ft === 4) {
    dl = await downloadUrl(`${CDN()}/stickers/${id}.gif`, signal);
  }
  return dl;
}

async function fetchUploadableEmojiBuffer(id, animated, initialBuf, initialType, signal) {
  if (initialBuf && initialBuf.length <= EMOJI_UPLOAD_MAX_BYTES) {
    return { buf: initialBuf, contentType: initialType };
  }
  for (const sz of [128, 96, 64, 48]) {
    const dl = await downloadUrl(emojiCdnUrl(id, animated, String(sz)), signal);
    if (dl && dl.buf.length <= EMOJI_UPLOAD_MAX_BYTES) {
      return dl;
    }
  }
  if (initialBuf) {
    return { buf: initialBuf, contentType: initialType };
  }
  return downloadUrl(emojiCdnUrl(id, animated, '128'), signal);
}

async function run(opts, { log = () => {}, emit = () => {}, signal } = {}) {
  const mode = opts?.mode || 'copy';
  if (!['copy', 'download', 'both'].includes(mode)) {
    throw new Error(`Geçersiz mod: ${mode}`);
  }

  const needCopy = mode === 'copy' || mode === 'both';
  const needDownload = mode === 'download' || mode === 'both';
  const cleanedToken = cleanToken(opts?.token);
  const userToken = Boolean(opts?.userToken);
  const srcId = String(opts?.srcId || '').trim();
  const tgtId = String(opts?.tgtId || '').trim();

  const selectedEmojis = Array.isArray(opts?.emojis) ? opts.emojis : [];
  const selectedStickers = Array.isArray(opts?.stickers) ? opts.stickers : [];
  const totalSelected = selectedEmojis.length + selectedStickers.length;

  if (totalSelected === 0) {
    throw new Error('En az bir emoji veya çıkartma seçmelisin.');
  }
  if (needCopy) {
    if (!cleanedToken) throw new Error('Hedefe aktarmak için token gerekli.');
    if (!tgtId) throw new Error('Hedef sunucu ID gerekli.');
    if (srcId && srcId === tgtId) throw new Error('Kaynak ve hedef sunucu aynı olamaz.');
  }

  const cfg = {
    prefix: '',
    suffix: '',
    duplicatePolicy: 'skip',
    wipeEmojis: false,
    wipeStickers: false,
    downloadSize: 'orig',
    downloadZip: true,
    downloadFolder: false,
    folderPath: '',
    folderLayout: 'split',
    includeManifest: true,
    ...(opts?.config || {}),
  };

  if (needDownload && !cfg.downloadZip && !cfg.downloadFolder) {
    throw new Error('İndirme için "ZIP olarak indir" veya "Klasöre kaydet" seçeneklerinden en az birini işaretle.');
  }

  const stats = {};
  const bump = (key, ok = true) => {
    stats[key] ??= { ok: 0, fail: 0 };
    stats[key][ok ? 'ok' : 'fail']++;
  };
  let skippedCount = 0;

  const { api } = createApiClient({ token: cleanedToken, userToken, signal, log });

  let srcName = String(opts?.srcName || srcId || 'sunucu');
  let targetGuild = null;
  let existingTargetEmojis = [];
  let existingTargetStickers = [];

  if (needCopy) {
    try {
      targetGuild = await api('GET', `/guilds/${tgtId}`);
    } catch (err) {
      if (err.status === 401) {
        throw new Error('Token geçersiz (401). Tokeni kontrol et.');
      }
      throw new Error(`Hedef sunucuya erişilemedi (${err.status || err.message}).`);
    }
    const [eList, sList] = await Promise.all([
      api('GET', `/guilds/${tgtId}/emojis`),
      api('GET', `/guilds/${tgtId}/stickers`).catch(() => []),
    ]);
    existingTargetEmojis = Array.isArray(eList) ? eList : [];
    existingTargetStickers = Array.isArray(sList) ? sList : [];
    log(`Hedef sunucu: ${targetGuild.name}`);
  }

  // [0] Hedefi temizle
  if (needCopy && (cfg.wipeEmojis || cfg.wipeStickers)) {
    const delEmojis = cfg.wipeEmojis ? existingTargetEmojis.filter((e) => !e.managed) : [];
    const delStickers = cfg.wipeStickers ? existingTargetStickers : [];
    const wipeTotal = delEmojis.length + delStickers.length;
    log(`\n[0] Hedefi temizle (${wipeTotal})`);

    for (const e of delEmojis) {
      throwIfAborted(signal);
      try {
        await api('DELETE', `/guilds/${tgtId}/emojis/${e.id}`);
        bump('silinen', true);
        log(`   + silindi: :${e.name}:`);
      } catch (err) {
        bump('silinen', false);
        log(`   ! silinemedi :${e.name}:: ${err.message}`);
      }
    }
    if (cfg.wipeEmojis) {
      existingTargetEmojis = existingTargetEmojis.filter((e) => e.managed);
    }

    for (const s of delStickers) {
      throwIfAborted(signal);
      try {
        await api('DELETE', `/guilds/${tgtId}/stickers/${s.id}`);
        bump('silinen', true);
        log(`   + silindi: ${s.name}`);
      } catch (err) {
        bump('silinen', false);
        log(`   ! silinemedi ${s.name}: ${err.message}`);
      }
    }
    if (cfg.wipeStickers) {
      existingTargetStickers = [];
    }
  }

  // [1] Dosyaları indir
  log(`\n[1] Dosyaları indir (${totalSelected})`);
  const downloadedEmojis = [];
  const downloadedStickers = [];

  for (const item of selectedEmojis) {
    throwIfAborted(signal);
    const id = String(item.id);
    const animated = Boolean(item.animated);
    const rawName = String(item.name || item.originalName || id);
    const dlSize = needDownload ? (cfg.downloadSize || 'orig') : '128';
    const url = emojiCdnUrl(id, animated, dlSize);

    let dl = null;
    try {
      dl = await downloadUrl(url, signal);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
    }

    if (!dl) {
      bump('indirilen', false);
      log(`   ! :${rawName}: CDN'den indirilemedi`);
      continue;
    }

    let uploadData = dl;
    if (needCopy && dl.buf.length > EMOJI_UPLOAD_MAX_BYTES) {
      uploadData = await fetchUploadableEmojiBuffer(id, animated, dl.buf, dl.contentType, signal);
    }

    bump('indirilen', true);
    log(`   + :${rawName}: (${(dl.buf.length / 1024).toFixed(1)} KB)`);
    downloadedEmojis.push({
      id,
      name: rawName,
      originalName: String(item.originalName || rawName),
      animated,
      ext: animated ? 'gif' : 'png',
      downloadBuf: dl.buf,
      downloadType: dl.contentType || (animated ? 'image/gif' : 'image/png'),
      uploadBuf: uploadData ? uploadData.buf : dl.buf,
      uploadType: uploadData ? uploadData.contentType : dl.contentType,
    });
  }

  for (const item of selectedStickers) {
    throwIfAborted(signal);
    const id = String(item.id);
    const formatType = Number(item.format_type || 1);
    const rawName = String(item.name || item.originalName || id);

    let dl = null;
    try {
      dl = await downloadStickerAsset(id, formatType, signal);
    } catch (err) {
      if (err.name === 'AbortError') throw err;
    }

    if (!dl) {
      bump('indirilen', false);
      log(`   ! ${rawName}: CDN'den indirilemedi`);
      continue;
    }

    bump('indirilen', true);
    log(`   + ${rawName} (${(dl.buf.length / 1024).toFixed(1)} KB)`);
    downloadedStickers.push({
      id,
      name: rawName,
      originalName: String(item.originalName || rawName),
      description: String(item.description || ''),
      tags: String(item.tags || 'sticker'),
      format_type: formatType,
      ext: stickerExt(formatType),
      downloadBuf: dl.buf,
      downloadType: dl.contentType,
    });
  }

  // [2] Paketle ve kaydet
  if (needDownload) {
    const entries = [];
    const usedPaths = new Set();

    const reservePath = (dirPrefix, fileBase, ext) => {
      const safeBase = sanitizeFilePart(fileBase, 'dosya');
      const folder = dirPrefix ? `${dirPrefix}/` : '';
      let candidate = `${folder}${safeBase}.${ext}`;
      if (!usedPaths.has(candidate.toLowerCase())) {
        usedPaths.add(candidate.toLowerCase());
        return candidate;
      }
      for (let i = 2; i < 10000; i++) {
        candidate = `${folder}${safeBase}_${i}.${ext}`;
        if (!usedPaths.has(candidate.toLowerCase())) {
          usedPaths.add(candidate.toLowerCase());
          return candidate;
        }
      }
      return candidate;
    };

    const manifestItems = [];

    for (const e of downloadedEmojis) {
      const named = applyNaming(e.name, cfg, false);
      const dir = cfg.folderLayout === 'flat'
        ? ''
        : (e.animated ? 'emojis/animasyonlu' : 'emojis/statik');
      const relPath = reservePath(dir, named, e.ext);
      entries.push({ name: relPath, data: e.downloadBuf });
      manifestItems.push({
        type: 'emoji',
        id: e.id,
        originalName: e.originalName,
        savedName: named,
        animated: e.animated,
        file: relPath,
        bytes: e.downloadBuf.length,
      });
    }

    for (const s of downloadedStickers) {
      const named = applyNaming(s.name, cfg, true);
      const dir = cfg.folderLayout === 'flat' ? '' : 'stickers';
      const relPath = reservePath(dir, named, s.ext);
      entries.push({ name: relPath, data: s.downloadBuf });
      manifestItems.push({
        type: 'sticker',
        id: s.id,
        originalName: s.originalName,
        savedName: named,
        formatType: s.format_type,
        format: stickerFormatLabel(s.format_type),
        tags: s.tags,
        description: s.description,
        file: relPath,
        bytes: s.downloadBuf.length,
      });
    }

    if (cfg.includeManifest) {
      const manifest = {
        sourceGuildId: srcId || null,
        sourceGuildName: srcName,
        exportedAt: new Date().toISOString(),
        downloadSize: cfg.downloadSize || 'orig',
        counts: {
          emojis: downloadedEmojis.length,
          stickers: downloadedStickers.length,
          total: manifestItems.length,
        },
        items: manifestItems,
      };
      entries.push({ name: 'manifest.json', data: JSON.stringify(manifest, null, 2) });
    }

    const totalOutputs = entries.length + (cfg.downloadZip ? 1 : 0);
    log(`\n[2] Paketle ve kaydet (${totalOutputs})`);

    const slug = sanitizeFilePart(srcName, 'discord-emojiler');
    const stamp = formatTimestamp();

    if (cfg.downloadFolder) {
      const baseDir = getAppBaseDir();
      const rawFolder = String(cfg.folderPath || '').trim() || 'indirilenler';
      const parentDir = path.isAbsolute(rawFolder) ? rawFolder : path.join(baseDir, rawFolder);
      const targetDir = path.resolve(parentDir, `${slug}-${stamp}`);
      fs.mkdirSync(targetDir, { recursive: true });

      for (const entry of entries) {
        throwIfAborted(signal);
        const dest = path.resolve(targetDir, entry.name);
        if (!dest.startsWith(targetDir + path.sep) && dest !== targetDir) {
          throw new Error('Güvensiz dosya yolu tespit edildi.');
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, entry.data);
        bump('kaydedilen', true);
        log(`   + ${entry.name}`);
      }
      log(`   Klasör: ${targetDir}`);
      emit({ type: 'folder', path: targetDir });
    }

    if (cfg.downloadZip) {
      throwIfAborted(signal);
      const zipBuffer = createZip(entries);
      const filename = `${slug}-${stamp}.zip`;
      if (!cfg.downloadFolder) {
        for (const entry of entries) {
          bump('kaydedilen', true);
          log(`   + ${entry.name}`);
        }
      }
      bump('kaydedilen', true);
      log(`   + ${filename} (${(zipBuffer.length / 1024).toFixed(1)} KB)`);
      emit({ type: 'zip', filename, buffer: zipBuffer });
    }
  }

  // [3] Emojileri hedefe aktar
  if (needCopy && downloadedEmojis.length > 0) {
    log(`\n[3] Emojileri hedefe aktar (${downloadedEmojis.length})`);

    const existingMap = new Map();
    const usedLower = new Set();
    for (const ex of existingTargetEmojis) {
      const key = String(ex.name || '').toLowerCase();
      usedLower.add(key);
      if (!existingMap.has(key)) existingMap.set(key, []);
      existingMap.get(key).push(ex);
    }

    let staticLimitHit = false;
    let animatedLimitHit = false;

    for (const e of downloadedEmojis) {
      throwIfAborted(signal);

      if (!e.animated && staticLimitHit) {
        skippedCount++;
        log(`   - :${e.name}: (statik emoji limiti dolu, atlandı)`);
        continue;
      }
      if (e.animated && animatedLimitHit) {
        skippedCount++;
        log(`   - :${e.name}: (animasyonlu emoji limiti dolu, atlandı)`);
        continue;
      }

      let targetName = applyNaming(e.name, cfg, false);
      const key = targetName.toLowerCase();
      const dupList = existingMap.get(key) || [];

      if (dupList.length > 0) {
        if (cfg.duplicatePolicy === 'skip') {
          skippedCount++;
          log(`   - :${targetName}: hedefte zaten var, atlandı`);
          continue;
        }
        if (cfg.duplicatePolicy === 'rename') {
          targetName = resolveUniqueName(targetName, usedLower, 32);
        } else if (cfg.duplicatePolicy === 'overwrite') {
          for (const old of dupList) {
            if (old.managed) continue;
            try {
              await api('DELETE', `/guilds/${tgtId}/emojis/${old.id}`);
              log(`   ~ eski emoji silindi: :${old.name}:`);
            } catch (delErr) {
              log(`   ! eski emoji silinemedi :${old.name}:: ${delErr.message}`);
            }
          }
          existingMap.delete(key);
        }
      }

      if (e.uploadBuf.length > EMOJI_UPLOAD_MAX_BYTES) {
        bump('emoji', false);
        log(`   ! :${targetName}: 256 KB sınırını aşıyor (${(e.uploadBuf.length / 1024).toFixed(1)} KB)`);
        continue;
      }

      try {
        const created = await api('POST', `/guilds/${tgtId}/emojis`, {
          name: targetName,
          image: toDataUri(e.uploadBuf, e.uploadType),
        });
        const newKey = targetName.toLowerCase();
        usedLower.add(newKey);
        if (!existingMap.has(newKey)) existingMap.set(newKey, []);
        existingMap.get(newKey).push(created);
        bump('emoji', true);
        log(`   + :${targetName}:`);
      } catch (err) {
        bump('emoji', false);
        const hint = err.code === 50013
          ? ' (Hedef sunucuda "Emojileri ve Çıkartmaları Yönet" veya "Yönetici" yetkisi gerekli)'
          : '';
        log(`   ! :${targetName}: ${err.message}${hint}`);
        if (err.code === 30008) {
          staticLimitHit = true;
          log('   ~ Statik emoji limiti doldu, kalan statik emojiler atlanacak.');
        } else if (err.code === 30018) {
          animatedLimitHit = true;
          log('   ~ Animasyonlu emoji limiti doldu, kalan animasyonlu emojiler atlanacak.');
        }
      }
    }
  }

  // [4] Çıkartmaları hedefe aktar
  if (needCopy && downloadedStickers.length > 0) {
    log(`\n[4] Çıkartmaları hedefe aktar (${downloadedStickers.length})`);

    const existingMap = new Map();
    const usedLower = new Set();
    for (const ex of existingTargetStickers) {
      const key = String(ex.name || '').toLowerCase();
      usedLower.add(key);
      if (!existingMap.has(key)) existingMap.set(key, []);
      existingMap.get(key).push(ex);
    }

    let stickerLimitHit = false;

    for (const s of downloadedStickers) {
      throwIfAborted(signal);

      if (s.format_type === 3) {
        skippedCount++;
        log(`   - ${s.name} (Lottie hedef sunucuya yüklenemez, atlandı)`);
        continue;
      }
      if (stickerLimitHit) {
        skippedCount++;
        log(`   - ${s.name} (çıkartma limiti dolu, atlandı)`);
        continue;
      }

      let targetName = applyNaming(s.name, cfg, true);
      const key = targetName.toLowerCase();
      const dupList = existingMap.get(key) || [];

      if (dupList.length > 0) {
        if (cfg.duplicatePolicy === 'skip') {
          skippedCount++;
          log(`   - ${targetName} hedefte zaten var, atlandı`);
          continue;
        }
        if (cfg.duplicatePolicy === 'rename') {
          targetName = resolveUniqueName(targetName, usedLower, 30);
        } else if (cfg.duplicatePolicy === 'overwrite') {
          for (const old of dupList) {
            try {
              await api('DELETE', `/guilds/${tgtId}/stickers/${old.id}`);
              log(`   ~ eski çıkartma silindi: ${old.name}`);
            } catch (delErr) {
              log(`   ! eski çıkartma silinemedi ${old.name}: ${delErr.message}`);
            }
          }
          existingMap.delete(key);
        }
      }

      try {
        const form = new FormData();
        form.append('name', targetName);
        form.append('description', s.description || '');
        form.append('tags', s.tags || 'sticker');
        const mime = s.format_type === 4 ? 'image/gif' : 'image/png';
        form.append('file', new Blob([s.downloadBuf], { type: mime }), `${targetName}.${s.ext}`);

        const created = await api('POST', `/guilds/${tgtId}/stickers`, undefined, form);
        const newKey = targetName.toLowerCase();
        usedLower.add(newKey);
        if (!existingMap.has(newKey)) existingMap.set(newKey, []);
        existingMap.get(newKey).push(created);
        bump('çıkartma', true);
        log(`   + ${targetName}`);
      } catch (err) {
        bump('çıkartma', false);
        const hint = err.code === 50013
          ? ' (Hedef sunucuda "Emojileri ve Çıkartmaları Yönet" veya "Yönetici" yetkisi gerekli)'
          : '';
        log(`   ! ${targetName}: ${err.message}${hint}`);
        if (err.code === 30039) {
          stickerLimitHit = true;
          log('   ~ Çıkartma limiti doldu, kalan çıkartmalar atlanacak.');
        }
      }
    }
  }

  log('\n=== ÖZET ===');
  for (const [k, v] of Object.entries(stats)) {
    log(`${k}: ${v.ok} başarılı, ${v.fail} hatalı`);
  }
  if (skippedCount > 0) {
    log(`atlanan: ${skippedCount}`);
  }

  return { stats, skipped: skippedCount };
}

module.exports = {
  cleanToken,
  sanitizeEmojiName,
  sanitizeStickerName,
  applyNaming,
  resolveUniqueName,
  guildLimits,
  emojiCdnUrl,
  stickerCdnUrl,
  stickerExt,
  stickerFormatLabel,
  listGuilds,
  inspect,
  fetchAsset,
  run,
};
