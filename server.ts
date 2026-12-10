import express from 'express';
import { createServer as createViteServer } from 'vite';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Innertube, Platform } from 'youtubei.js';
import {
  buildDownloadOptions,
  normalizeCookieHeader,
  parseChannelPageMeta,
  parseVideoMetaFromHtml,
  safeAsciiFilename,
  safeDownloadFilename,
  type RawYtFormat,
} from './src/ytHelpers.ts';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const CHANNEL_ID_RE = /^UC[A-Za-z0-9_-]{10,40}$/;
const HANDLE_RE = /^@?[A-Za-z0-9._-]{2,60}$/;
const GH_REPO_RE = /^[A-Za-z0-9_.-]{1,60}\/[A-Za-z0-9_.-]{1,80}$/;
const GH_BRANCH_RE = /^[A-Za-z0-9._/-]{1,80}$/;
const BUILD_META_FILE = path.join(__dirname, '.ym-build-meta.json');

Platform.shim.eval = async (data, env) => {
  const props: string[] = [];
  if (env.n) props.push(`n: exportedVars.nFunction(${JSON.stringify(env.n)})`);
  if (env.sig) props.push(`sig: exportedVars.sigFunction(${JSON.stringify(env.sig)})`);
  const code = `${data.output}\n;({ ${props.join(', ')} })`;
  return vm.runInNewContext(code);
};

class TtlCache<T> {
  private map = new Map<string, { val: T; exp: number }>();
  constructor(private readonly maxEntries: number, private readonly ttlMs: number) {}

  get(key: string): T | undefined {
    const hit = this.map.get(key);
    if (!hit) return undefined;
    if (Date.now() > hit.exp) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, hit);
    return hit.val;
  }

  set(key: string, val: T, customTtlMs?: number): void {
    if (this.map.has(key)) this.map.delete(key);
    while (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest === undefined) break;
      this.map.delete(oldest);
    }
    this.map.set(key, { val, exp: Date.now() + (customTtlMs ?? this.ttlMs) });
  }
}

interface VideoMetaPayload {
  id: string;
  title: string;
  channel: string;
  channelUrl: string;
  viewCount?: number;
}

const videoMetaCache = new TtlCache<VideoMetaPayload>(800, 1000 * 60 * 20);
const channelMetaCache = new TtlCache<any>(300, 1000 * 60 * 30);
const formatsCache = new TtlCache<any>(150, 1000 * 60 * 5);

let ytBasicPromise: Promise<Innertube> | null = null;
let ytBasicCreatedAt = 0;

let ytPlayerPromise: Promise<Innertube> | null = null;
let ytPlayerCreatedAt = 0;

async function getYtBasic(): Promise<Innertube> {
  if (!ytBasicPromise || Date.now() - ytBasicCreatedAt > 1000 * 60 * 45) {
    ytBasicCreatedAt = Date.now();
    ytBasicPromise = Innertube.create({ retrieve_player: false }).catch(err => {
      ytBasicPromise = null;
      throw err;
    });
  }
  return ytBasicPromise;
}

async function getYtPlayer(): Promise<Innertube> {
  if (!ytPlayerPromise || Date.now() - ytPlayerCreatedAt > 1000 * 60 * 30) {
    ytPlayerCreatedAt = Date.now();
    ytPlayerPromise = Innertube.create({ retrieve_player: true }).catch(err => {
      ytPlayerPromise = null;
      throw err;
    });
  }
  return ytPlayerPromise;
}

const YT_PAGE_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+999; SOCS=CAI',
};

async function fetchYoutubeHtml(targetUrl: string, timeoutMs = 5500): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(targetUrl, { headers: YT_PAGE_HEADERS, signal: ctrl.signal });
    if (!res.ok) return '';
    return await res.text();
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

async function fetchVideoMetaFast(id: string): Promise<VideoMetaPayload> {
  const cached = videoMetaCache.get(id);
  if (cached && cached.viewCount !== undefined && cached.channel && cached.title) {
    return cached;
  }

  let title = cached?.title || '';
  let channel = cached?.channel || '';
  let channelId = '';
  let vc: number | undefined = cached?.viewCount;

  // 1) Try fast Innertube basic info (IOS first, WEB fallback if blocked/missing views)
  try {
    const yt = await getYtBasic();
    const iosInfo = await yt.getBasicInfo(id, { client: 'IOS' }).catch(() => null);
    const bi: any = iosInfo?.basic_info || {};
    if (!title && bi.title) title = bi.title;
    if (!channel && bi.author) channel = bi.author;
    if (!channelId && bi.channel_id) channelId = bi.channel_id;
    if (vc === undefined && typeof bi.view_count === 'number' && Number.isFinite(bi.view_count) && bi.view_count >= 0) {
      vc = bi.view_count;
    }

    if (vc === undefined || !title || !channel) {
      const webInfo = await yt.getBasicInfo(id, { client: 'WEB' }).catch(() => null);
      const wbi: any = webInfo?.basic_info || {};
      if (!title && wbi.title) title = wbi.title;
      if (!channel && wbi.author) channel = wbi.author;
      if (!channelId && wbi.channel_id) channelId = wbi.channel_id;
      if (vc === undefined && typeof wbi.view_count === 'number' && Number.isFinite(wbi.view_count) && wbi.view_count >= 0) {
        vc = wbi.view_count;
      }
    }
  } catch {
    // fallback below
  }

  // 2) Parallel watch HTML (with Consent cookie + robust viewCount parser) + oEmbed
  if (!title || !channel || !channelId || vc === undefined) {
    const [oembedRes, html] = await Promise.all([
      !title || !channel
        ? fetch(
            `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`,
            { signal: AbortSignal.timeout(3500) }
          )
            .then(r => (r.ok ? r.json() : null))
            .catch(() => null)
        : Promise.resolve(null),
      fetchYoutubeHtml(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}&hl=en`, 5500),
    ]);

    if (oembedRes) {
      if (!title && oembedRes.title) title = oembedRes.title;
      if (!channel && oembedRes.author_name) channel = oembedRes.author_name;
    }

    if (html) {
      const parsedHtml = parseVideoMetaFromHtml(html);
      if (!title && parsedHtml.title) title = parsedHtml.title;
      if (!channel && parsedHtml.channel) channel = parsedHtml.channel;
      if (!channelId && parsedHtml.channelId) channelId = parsedHtml.channelId;
      if (vc === undefined && parsedHtml.viewCount !== undefined) vc = parsedHtml.viewCount;
    }
  }

  // 3) Public Invidious + Piped mirror fallback for remaining missing channel/viewCount
  if (!channel || vc === undefined) {
    try {
      const hit = await Promise.any([
        ...['https://inv.nadeko.net', 'https://yewtu.be', 'https://invidious.nerdvpn.de'].map(async base => {
          const r = await fetch(`${base}/api/v1/videos/${encodeURIComponent(id)}`, {
            signal: AbortSignal.timeout(3500),
          });
          if (!r.ok) throw new Error('bad status');
          const d: any = await r.json();
          if (!d || (!d.title && !d.author && typeof d.viewCount !== 'number')) {
            throw new Error('empty');
          }
          return {
            title: d.title || '',
            author: d.author || '',
            authorId: d.authorId || '',
            views: typeof d.viewCount === 'number' && Number.isFinite(d.viewCount) ? d.viewCount : undefined,
          };
        }),
        ...['https://pipedapi.kavin.rocks', 'https://api.piped.private.coffee'].map(async base => {
          const r = await fetch(`${base}/streams/${encodeURIComponent(id)}`, {
            signal: AbortSignal.timeout(3500),
          });
          if (!r.ok) throw new Error('bad status');
          const d: any = await r.json();
          if (!d || (!d.title && !d.uploader && typeof d.views !== 'number')) {
            throw new Error('empty');
          }
          const cidM = String(d.uploaderUrl || '').match(/\/channel\/(UC[\w-]{10,})/);
          return {
            title: d.title || '',
            author: d.uploader || '',
            authorId: cidM ? cidM[1] : '',
            views: typeof d.views === 'number' && Number.isFinite(d.views) ? d.views : undefined,
          };
        }),
      ]);
      if (!title && hit.title) title = hit.title;
      if (!channel && hit.author) channel = hit.author;
      if (!channelId && hit.authorId) channelId = hit.authorId;
      if (vc === undefined && typeof hit.views === 'number' && hit.views >= 0) {
        vc = Math.round(hit.views);
      }
    } catch {
      // all public mirrors failed or timed out
    }
  }

  const payload: VideoMetaPayload = {
    id,
    title,
    channel,
    channelUrl: channelId ? `https://www.youtube.com/channel/${channelId}` : cached?.channelUrl || '',
    viewCount: vc,
  };
  if (payload.viewCount !== undefined && payload.title) {
    videoMetaCache.set(id, payload);
  } else if (payload.title || payload.channel) {
    // Short cache when viewCount wasn't resolved so retries can succeed soon
    videoMetaCache.set(id, payload, 1000 * 30);
  }
  return payload;
}

async function getVideoStreamBundle(id: string, rawCookie?: string) {
  const cleanCookie = normalizeCookieHeader(rawCookie);
  const yt = cleanCookie
    ? await Innertube.create({ retrieve_player: true, cookie: cleanCookie })
    : await getYtPlayer();

  const clients: Array<'ANDROID' | 'IOS' | 'WEB' | 'MWEB'> = ['ANDROID', 'IOS', 'WEB', 'MWEB'];
  const settled = await Promise.allSettled(
    clients.map(client => yt.getBasicInfo(id, { client }))
  );

  const infos = settled
    .filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled' && Boolean(r.value))
    .map(r => r.value);

  const info = infos[0] || (await yt.getBasicInfo(id).catch(() => null));
  const byItag = new Map<number, any>();
  const addAll = (arr: any[]) => {
    for (const f of arr) {
      if (!f || !f.itag) continue;
      if (!f.url && !f.signature_cipher && !f.cipher) continue;
      const it = Number(f.itag);
      const prev = byItag.get(it);
      if (!prev || (!prev.url && f.url)) {
        byItag.set(it, f);
      }
    }
  };

  for (const inf of infos) {
    addAll(inf?.streaming_data?.formats || []);
  }
  for (const inf of infos) {
    addAll(inf?.streaming_data?.adaptive_formats || []);
  }
  if (!byItag.size && info?.streaming_data) {
    addAll(info.streaming_data.formats || []);
    addAll(info.streaming_data.adaptive_formats || []);
  }

  let botBlocked = false;
  let reason = '';
  if (!byItag.size) {
    for (const inf of infos) {
      const ps = inf?.playability_status;
      if (!ps) continue;
      const st = String(ps.status || '');
      const rs = String(ps.reason || '');
      if (st === 'LOGIN_REQUIRED' || /not a bot|sign in|confirm you/i.test(rs)) {
        botBlocked = true;
        reason = rs || 'Sign in to confirm you’re not a bot';
        break;
      }
      if (!reason && rs) reason = rs;
    }
  }

  return { yt, info, formats: [...byItag.values()], botBlocked, reason, usedCookie: Boolean(cleanCookie) };
}

function toRawFormat(f: any): RawYtFormat {
  return {
    itag: Number(f.itag),
    qualityLabel: f.quality_label || f.quality || '',
    mimeType: f.mime_type || '',
    hasVideo: Boolean(f.has_video),
    hasAudio: Boolean(f.has_audio),
    bitrate: typeof f.bitrate === 'number' ? f.bitrate : undefined,
    contentLength: typeof f.content_length === 'number' ? f.content_length : undefined,
    approxDurationMs: typeof f.approx_duration_ms === 'number' ? f.approx_duration_ms : undefined,
  };
}

async function resolveFormatUrl(yt: Innertube, fmt: any): Promise<string> {
  if (fmt.url) return String(fmt.url);
  if (typeof fmt.decipher === 'function') {
    return String(await fmt.decipher(yt.session.player));
  }
  throw new Error('Could not resolve stream URL');
}

async function readLocalBuildMeta(): Promise<{
  version: string;
  sha: string;
  updatedAt: string;
  repo: string;
  branch: string;
  hasGit: boolean;
  isBuilt: boolean;
}> {
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(await fsp.readFile(path.join(__dirname, 'package.json'), 'utf8'));
    if (pkg?.version) version = String(pkg.version);
  } catch {}

  const hasGit = fs.existsSync(path.join(__dirname, '.git'));
  const isBuilt = fs.existsSync(path.join(__dirname, 'dist', 'index.html'));
  let meta: any = {};
  try {
    meta = JSON.parse(await fsp.readFile(BUILD_META_FILE, 'utf8'));
  } catch {}

  let sha = typeof meta.sha === 'string' ? meta.sha : '';
  if (hasGit) {
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: __dirname });
      if (stdout.trim()) sha = stdout.trim();
    } catch {}
  }

  return {
    version,
    sha,
    updatedAt: typeof meta.updatedAt === 'string' ? meta.updatedAt : '',
    repo: typeof meta.repo === 'string' ? meta.repo : '',
    branch: typeof meta.branch === 'string' ? meta.branch : 'main',
    hasGit,
    isBuilt,
  };
}

function validateGhTarget(repo: unknown, branch: unknown): { repo: string; branch: string } | null {
  const cleanRepo = String(repo || '').trim();
  const cleanBranch = String(branch || 'main').trim() || 'main';
  if (!GH_REPO_RE.test(cleanRepo)) return null;
  if (
    !GH_BRANCH_RE.test(cleanBranch) ||
    cleanBranch.includes('..') ||
    cleanBranch.startsWith('-') ||
    cleanBranch.startsWith('/') ||
    cleanBranch.endsWith('/')
  ) {
    return null;
  }
  return { repo: cleanRepo, branch: cleanBranch };
}

const SKIP_UPDATE_ENTRIES = new Set([
  '.git',
  'node_modules',
  '.env',
  '.env.local',
  '.env.production',
  'firebase-applet-config.json',
  '.ym-build-meta.json',
  '.playwright-cli',
  '.aistudio',
  'dist',
]);

async function copyDirFiltered(srcDir: string, dstDir: string, isRoot = true): Promise<void> {
  const entries = await fsp.readdir(srcDir, { withFileTypes: true });
  for (const ent of entries) {
    if (isRoot && SKIP_UPDATE_ENTRIES.has(ent.name)) continue;
    const srcPath = path.join(srcDir, ent.name);
    const dstPath = path.join(dstDir, ent.name);
    if (ent.isDirectory()) {
      await fsp.mkdir(dstPath, { recursive: true });
      await copyDirFiltered(srcPath, dstPath, false);
    } else if (ent.isFile()) {
      await fsp.mkdir(path.dirname(dstPath), { recursive: true });
      await fsp.copyFile(srcPath, dstPath);
    }
  }
}

async function handleFormatsRequest(
  id: string,
  cookie: string,
  res: express.Response
) {
  if (!VIDEO_ID_RE.test(id)) {
    return res.status(400).json({ error: 'Invalid video id' });
  }
  const hasCookie = Boolean(normalizeCookieHeader(cookie));
  if (!hasCookie) {
    const cached = formatsCache.get(id);
    if (cached) return res.json(cached);
  }

  try {
    const { info, formats, botBlocked, reason } = await getVideoStreamBundle(id, cookie);
    const options = buildDownloadOptions(formats.map(toRawFormat));
    if (!options.length && botBlocked) {
      return res.status(403).json({
        id,
        options: [],
        errorCode: 'BOT_CHECK',
        reason,
        error:
          'یوتیوب درخواست دانلود از سرور را با محدودیت امنیتی «Sign in to confirm you’re not a bot» متوقف کرد.',
      });
    }
    const payload = {
      id,
      title: info?.basic_info?.title || `YouTube Video ${id}`,
      author: info?.basic_info?.author || '',
      duration: info?.basic_info?.duration || 0,
      thumbnail: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
      options,
    };
    if (options.length && !hasCookie) formatsCache.set(id, payload);
    return res.json(payload);
  } catch (err: any) {
    console.error('yt-formats error:', err?.message || err);
    return res.status(502).json({
      errorCode: 'FETCH_ERROR',
      error: 'Could not fetch video download formats',
    });
  }
}

async function handleDownloadRequest(
  params: { id: string; itag: number; audioItag: number; mode: string; cookie: string },
  res: express.Response
) {
  const { id, itag, audioItag, mode, cookie } = params;
  if (!VIDEO_ID_RE.test(id) || !Number.isInteger(itag) || itag <= 0) {
    return res.status(400).json({ error: 'Invalid download parameters' });
  }
  if (!['direct', 'mux', 'mp3'].includes(mode)) {
    return res.status(400).json({ error: 'Invalid mode' });
  }

  try {
    const { yt, info, formats, botBlocked, reason } = await getVideoStreamBundle(id, cookie);
    const targetFmt = formats.find((f: any) => Number(f.itag) === itag);
    if (!targetFmt) {
      if (botBlocked) {
        return res.status(403).json({ errorCode: 'BOT_CHECK', error: reason || 'Bot check blocked' });
      }
      return res.status(404).json({ error: 'Requested format not available' });
    }

    const title = info?.basic_info?.title || id;
    const ext =
      mode === 'mp3'
        ? 'mp3'
        : mode === 'mux'
          ? 'mp4'
          : (targetFmt.mime_type || '').includes('audio')
            ? (targetFmt.mime_type || '').includes('webm')
              ? 'webm'
              : 'm4a'
            : 'mp4';

    const utf8Name = safeDownloadFilename(title, ext);
    const asciiName = safeAsciiFilename(title, ext);
    const mimeOut =
      ext === 'mp3'
        ? 'audio/mpeg'
        : ext === 'm4a'
          ? 'audio/mp4'
          : ext === 'webm'
            ? 'video/webm'
            : 'video/mp4';
    res.setHeader('Content-Type', mimeOut);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(utf8Name)}`
    );

    if (mode === 'direct') {
      const streamUrl = await resolveFormatUrl(yt, targetFmt);
      const upstream = await fetch(streamUrl, {
        headers: { 'User-Agent': YT_PAGE_HEADERS['User-Agent'] },
      });
      if (!upstream.ok || !upstream.body) {
        return res.status(502).end();
      }
      const len = upstream.headers.get('content-length');
      if (len) res.setHeader('Content-Length', len);
      Readable.fromWeb(upstream.body as any).pipe(res);
      return;
    }

    if (mode === 'mp3') {
      const audioUrl = await resolveFormatUrl(yt, targetFmt);
      const ff = spawn('ffmpeg', [
        '-loglevel',
        'error',
        '-i',
        audioUrl,
        '-vn',
        '-codec:a',
        'libmp3lame',
        '-q:a',
        '2',
        '-f',
        'mp3',
        'pipe:1',
      ]);
      res.on('close', () => {
        try {
          ff.kill('SIGKILL');
        } catch {}
      });
      ff.on('error', () => {
        if (!res.headersSent) res.status(500).end();
      });
      ff.stdout.pipe(res);
      return;
    }

    const audioFmt =
      formats.find((f: any) => Number(f.itag) === audioItag) ||
      formats.find((f: any) => f.has_audio && !f.has_video && (f.mime_type || '').includes('mp4a')) ||
      formats.find((f: any) => f.has_audio);
    if (!audioFmt) {
      return res.status(404).json({ error: 'Audio track not found' });
    }
    const [videoUrl, audioUrl] = await Promise.all([
      resolveFormatUrl(yt, targetFmt),
      resolveFormatUrl(yt, audioFmt),
    ]);
    const needsAacTranscode = !(audioFmt.mime_type || '').includes('mp4a');
    const isWebmVideo = !(targetFmt.mime_type || '').includes('video/mp4');
    const ffArgs = [
      '-loglevel',
      'error',
      '-i',
      videoUrl,
      '-i',
      audioUrl,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      isWebmVideo ? 'libx264' : 'copy',
      '-c:a',
      needsAacTranscode ? 'aac' : 'copy',
      '-movflags',
      'frag_keyframe+empty_moov',
      '-f',
      'mp4',
      'pipe:1',
    ];
    const ff = spawn('ffmpeg', ffArgs);
    res.on('close', () => {
      try {
        ff.kill('SIGKILL');
      } catch {}
    });
    ff.on('error', () => {
      if (!res.headersSent) res.status(500).end();
    });
    ff.stdout.pipe(res);
  } catch (err: any) {
    console.error('yt-download error:', err?.message || err);
    if (!res.headersSent) res.status(500).json({ error: 'Download failed' });
    else res.end();
  }
}

async function startServer() {
  const app = express();
  app.use('/api', express.json({ limit: '256kb' }));

  app.get('/api/yt-channel', async (req, res) => {
    try {
      const channelId = typeof req.query.channelId === 'string' ? req.query.channelId.trim() : '';
      const handleRaw = typeof req.query.handle === 'string' ? req.query.handle.trim() : '';
      const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';

      const cacheKey = channelId
        ? `id:${channelId}`
        : handleRaw
          ? `h:${handleRaw.toLowerCase()}`
          : `q:${q.toLowerCase()}`;
      const cached = channelMetaCache.get(cacheKey);
      if (cached) return res.json(cached);

      let targetUrl = '';
      if (channelId && CHANNEL_ID_RE.test(channelId)) {
        targetUrl = `https://www.youtube.com/channel/${encodeURIComponent(channelId)}`;
      } else if (handleRaw && HANDLE_RE.test(handleRaw)) {
        const h = handleRaw.startsWith('@') ? handleRaw : '@' + handleRaw;
        targetUrl = `https://www.youtube.com/${encodeURIComponent(h)}`;
      } else if (q && q.length <= 80) {
        const yt = await getYtBasic();
        const search = await yt.search(q, { type: 'channel' });
        const first: any = (search.results || []).find((r: any) => r.type === 'Channel' || r.author);
        if (first) {
          const thumbs = first.author?.thumbnails || first.thumbnails || [];
          const bestThumb = Array.isArray(thumbs) && thumbs.length ? thumbs[0]?.url || '' : '';
          const resolvedId = first.id || first.author?.id || '';
          const resolvedName =
            first.author?.name || (typeof first.title === 'object' ? first.title?.text : first.title) || q;
          const out = {
            channelId: resolvedId,
            name: resolvedName,
            thumb: bestThumb.startsWith('//') ? 'https:' + bestThumb : bestThumb,
            url: resolvedId ? `https://www.youtube.com/channel/${resolvedId}` : '',
          };
          channelMetaCache.set(cacheKey, out);
          return res.json(out);
        }
        return res.status(404).json({ error: 'Channel not found' });
      } else {
        return res.status(400).json({ error: 'Invalid channel query' });
      }

      const html = await fetchYoutubeHtml(targetUrl, 6000);
      const parsed = parseChannelPageMeta(html, targetUrl);
      if (parsed && parsed.thumb) {
        channelMetaCache.set(cacheKey, parsed);
        return res.json(parsed);
      }

      if (parsed?.channelId || channelId) {
        const yt = await getYtBasic();
        const ch = await yt.getChannel(parsed?.channelId || channelId).catch(() => null);
        const hdr: any = ch?.header;
        const avatarArr = hdr?.author?.thumbnails || hdr?.avatar?.image || [];
        const thumb = Array.isArray(avatarArr) && avatarArr.length ? avatarArr[0]?.url || '' : '';
        if (thumb) {
          const out = {
            channelId: parsed?.channelId || channelId,
            name: parsed?.name || hdr?.author?.name || '',
            thumb: thumb.startsWith('//') ? 'https:' + thumb : thumb,
            url: parsed?.url || targetUrl,
          };
          channelMetaCache.set(cacheKey, out);
          return res.json(out);
        }
      }

      if (parsed) {
        channelMetaCache.set(cacheKey, parsed);
        return res.json(parsed);
      }
      return res.status(404).json({ error: 'Channel metadata unavailable' });
    } catch (err) {
      console.error('yt-channel error:', err);
      return res.status(500).json({ error: 'Failed to resolve channel metadata' });
    }
  });

  app.get('/api/yt-video', async (req, res) => {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    if (!VIDEO_ID_RE.test(id)) {
      return res.status(400).json({ error: 'Invalid video id' });
    }
    try {
      const payload = await fetchVideoMetaFast(id);
      return res.json(payload);
    } catch {
      return res.status(502).json({ error: 'Failed to fetch video info' });
    }
  });

  app.post('/api/yt-videos-batch', async (req, res) => {
    const rawIds: unknown[] = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids: string[] = [
      ...new Set(rawIds.map((x): string => String(x || '').trim()).filter((id): boolean => VIDEO_ID_RE.test(id))),
    ].slice(0, 30);
    if (!ids.length) {
      return res.status(400).json({ error: 'No valid video ids supplied' });
    }
    try {
      const results: Record<string, VideoMetaPayload> = {};
      let idx = 0;
      const worker = async () => {
        while (idx < ids.length) {
          const id = ids[idx++];
          try {
            results[id] = await fetchVideoMetaFast(id);
          } catch {
            results[id] = { id, title: '', channel: '', channelUrl: '' };
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, ids.length) }, worker));
      return res.json({ items: results });
    } catch {
      return res.status(502).json({ error: 'Batch fetch failed' });
    }
  });

  app.get('/api/yt-formats', async (req, res) => {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    return handleFormatsRequest(id, '', res);
  });

  app.post('/api/yt-formats', async (req, res) => {
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    const cookie = typeof req.body?.cookie === 'string' ? req.body.cookie : '';
    return handleFormatsRequest(id, cookie, res);
  });

  app.get('/api/yt-download', async (req, res) => {
    const id = typeof req.query.id === 'string' ? req.query.id.trim() : '';
    const itag = Number(req.query.itag);
    const audioItag = req.query.audioItag ? Number(req.query.audioItag) : 0;
    const mode = typeof req.query.mode === 'string' ? req.query.mode.trim() : 'direct';
    return handleDownloadRequest({ id, itag, audioItag, mode, cookie: '' }, res);
  });

  app.post('/api/yt-download', async (req, res) => {
    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    const itag = Number(req.body?.itag);
    const audioItag = req.body?.audioItag ? Number(req.body.audioItag) : 0;
    const mode = typeof req.body?.mode === 'string' ? req.body.mode.trim() : 'direct';
    const cookie = typeof req.body?.cookie === 'string' ? req.body.cookie : '';
    return handleDownloadRequest({ id, itag, audioItag, mode, cookie }, res);
  });

  // ---------------- GitHub App Self-Updater ----------------
  app.get('/api/app-update/status', async (_req, res) => {
    const info = await readLocalBuildMeta();
    return res.json(info);
  });

  app.post('/api/app-update/check', async (req, res) => {
    const target = validateGhTarget(req.body?.repo, req.body?.branch);
    if (!target) {
      return res.status(400).json({ error: 'فرمت ریپازیتوری باید به شکل owner/repo و نام شاخه معتبر باشد.' });
    }
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    try {
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'YouTube-Manager-Updater',
      };
      if (token) headers.Authorization = `Bearer ${token}`;
      const r = await fetch(
        `https://api.github.com/repos/${target.repo}/commits/${encodeURIComponent(target.branch)}`,
        { headers, signal: AbortSignal.timeout(12000) }
      );
      if (!r.ok) {
        const msg =
          r.status === 404
            ? 'ریپازیتوری یا شاخه پیدا نشد (اگر خصوصی است، Token وارد کنید).'
            : r.status === 401 || r.status === 403
              ? 'دسترسی به GitHub رد شد یا محدودیت درخواست پر شده است.'
              : `خطای گیت‌هاب (${r.status})`;
        return res.status(r.status).json({ error: msg });
      }
      const d: any = await r.json();
      const local = await readLocalBuildMeta();
      const latestSha = String(d?.sha || '');
      const latestMessage = String(d?.commit?.message || '').split('\n')[0];
      const latestDate = String(d?.commit?.committer?.date || d?.commit?.author?.date || '');
      const author = String(d?.commit?.author?.name || '');
      const updateAvailable = Boolean(latestSha && latestSha !== local.sha);

      return res.json({
        currentSha: local.sha,
        version: local.version,
        hasGit: local.hasGit,
        isBuilt: local.isBuilt,
        latestSha,
        latestMessage,
        latestDate,
        author,
        updateAvailable,
      });
    } catch (e: any) {
      return res.status(502).json({ error: 'خطا در برقراری ارتباط با GitHub: ' + (e?.message || e) });
    }
  });

  app.post('/api/app-update/apply', async (req, res) => {
    const target = validateGhTarget(req.body?.repo, req.body?.branch);
    if (!target) {
      return res.status(400).json({ error: 'فرمت ریپازیتوری باید به شکل owner/repo و نام شاخه معتبر باشد.' });
    }
    const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ym-update-'));
    try {
      const local = await readLocalBuildMeta();
      const pkgBefore = await fsp.readFile(path.join(__dirname, 'package.json'), 'utf8').catch(() => '');
      let nextSha = '';

      if (local.hasGit && !token) {
        await execFileAsync('git', ['fetch', 'origin', target.branch], { cwd: __dirname });
        await execFileAsync('git', ['reset', '--hard', `origin/${target.branch}`], { cwd: __dirname });
        const { stdout } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: __dirname });
        nextSha = stdout.trim();
      } else {
        const headers: Record<string, string> = {
          Accept: 'application/vnd.github+json',
          'User-Agent': 'YouTube-Manager-Updater',
        };
        if (token) headers.Authorization = `Bearer ${token}`;
        const commitRes = await fetch(
          `https://api.github.com/repos/${target.repo}/commits/${encodeURIComponent(target.branch)}`,
          { headers, signal: AbortSignal.timeout(12000) }
        );
        if (commitRes.ok) {
          const cd: any = await commitRes.json();
          nextSha = String(cd?.sha || '');
        }

        const tarRes = await fetch(
          `https://api.github.com/repos/${target.repo}/tarball/${encodeURIComponent(target.branch)}`,
          { headers, signal: AbortSignal.timeout(60000) }
        );
        if (!tarRes.ok) {
          return res.status(tarRes.status).json({
            error: `دانلود نسخه جدید از GitHub ناموفق بود (${tarRes.status}).`,
          });
        }
        const tarPath = path.join(tempRoot, 'repo.tar.gz');
        const extractDir = path.join(tempRoot, 'extracted');
        await fsp.mkdir(extractDir, { recursive: true });
        const buf = Buffer.from(await tarRes.arrayBuffer());
        await fsp.writeFile(tarPath, buf);
        await execFileAsync('tar', ['-xzf', tarPath, '--strip-components=1', '-C', extractDir]);
        await copyDirFiltered(extractDir, __dirname, true);
      }

      const pkgAfter = await fsp.readFile(path.join(__dirname, 'package.json'), 'utf8').catch(() => '');
      if (pkgAfter && pkgAfter !== pkgBefore) {
        await execFileAsync('npm', ['install', '--no-audit', '--no-fund'], {
          cwd: __dirname,
          timeout: 180000,
        });
      }

      await execFileAsync('npm', ['run', 'build'], { cwd: __dirname, timeout: 180000 });
      await fsp.writeFile(
        BUILD_META_FILE,
        JSON.stringify(
          {
            sha: nextSha,
            updatedAt: new Date().toISOString(),
            repo: target.repo,
            branch: target.branch,
          },
          null,
          2
        )
      );

      return res.json({
        ok: true,
        sha: nextSha,
        rebuilt: true,
        needsRestart: process.env.NODE_ENV === 'production',
        message: '✅ برنامه با موفقیت از GitHub دریافت و بیلد شد! صفحه را ریلود کنید.',
      });
    } catch (e: any) {
      console.error('app-update apply error:', e?.message || e);
      return res.status(500).json({
        error: 'بروزرسانی با خطا مواجه شد: ' + (e?.message || 'خطای ناشناخته'),
      });
    } finally {
      await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  // ---------------- Single-File Offline HTML Export ----------------
  let offlineBuildPromise: Promise<string> | null = null;
  const getMaxMtimeMs = async (targetPath: string): Promise<number> => {
    try {
      const st = await fsp.stat(targetPath);
      if (!st.isDirectory()) return st.mtimeMs;
      let max = st.mtimeMs;
      const entries = await fsp.readdir(targetPath, { withFileTypes: true });
      for (const ent of entries) {
        if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git') continue;
        const m = await getMaxMtimeMs(path.join(targetPath, ent.name));
        if (m > max) max = m;
      }
      return max;
    } catch {
      return 0;
    }
  };

  app.get('/api/offline-html', async (req, res) => {
    const distHtml = path.join(__dirname, 'dist', 'index.html');
    const forceBuild = req.query.rebuild === '1';
    try {
      let needsBuild = forceBuild || !fs.existsSync(distHtml);
      if (!needsBuild) {
        const distStat = await fsp.stat(distHtml).catch(() => null);
        const srcMtime = Math.max(
          await getMaxMtimeMs(path.join(__dirname, 'src')),
          await getMaxMtimeMs(path.join(__dirname, 'index.html')),
          await getMaxMtimeMs(path.join(__dirname, 'vite.config.ts'))
        );
        if (!distStat || srcMtime > distStat.mtimeMs) {
          needsBuild = true;
        }
      }

      if (needsBuild) {
        if (!offlineBuildPromise) {
          offlineBuildPromise = execFileAsync('npm', ['run', 'build'], {
            cwd: __dirname,
            timeout: 180000,
          })
            .then(() => distHtml)
            .finally(() => {
              offlineBuildPromise = null;
            });
        }
        await offlineBuildPromise;
      }

      if (!fs.existsSync(distHtml)) {
        return res.status(500).json({ error: 'فایل آفلاین ساخته نشد.' });
      }
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="YouTube-Manager-Offline.html"; filename*=UTF-8\'\'YouTube-Manager-Offline.html'
      );
      return res.sendFile(distHtml);
    } catch (err: any) {
      console.error('offline-html error:', err?.message || err);
      return res.status(500).json({ error: 'خطا در ساخت نسخه تک‌فایل آفلاین' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir, { maxAge: '1h' }));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) res.sendFile(indexFile);
      else res.status(404).send('Not built — run "npm run build" first.');
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on http://localhost:${PORT}`);
  });
}

startServer();
