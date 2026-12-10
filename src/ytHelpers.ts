export interface RawYtFormat {
  itag: number;
  qualityLabel?: string;
  mimeType?: string;
  hasVideo?: boolean;
  hasAudio?: boolean;
  bitrate?: number;
  contentLength?: number;
  approxDurationMs?: number;
}

export interface DownloadOption {
  key: string;
  kind: 'video' | 'audio';
  mode: 'direct' | 'mux' | 'mp3';
  quality: string;
  ext: 'mp4' | 'm4a' | 'mp3' | 'webm';
  itag: number;
  audioItag?: number;
  sizeBytes?: number;
  sizeLabel: string;
  label: string;
  isDefaultRecommended?: boolean;
}

export function formatFileSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  if (bytes >= 1024) return Math.round(bytes / 1024) + ' KB';
  return bytes + ' B';
}

export function safeDownloadFilename(title: string, ext: string): string {
  const cleaned =
    String(title || 'youtube-video')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90) || 'youtube-video';
  return `${cleaned}.${ext}`;
}

export function safeAsciiFilename(title: string, ext: string): string {
  const cleaned =
    String(title || 'youtube-video')
      .replace(/[^\x20-\x7e]/g, '_')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 80) || 'youtube-video';
  return `${cleaned}.${ext}`;
}

export function decodeHtmlEntities(s: string): string {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

/**
 * Normalizes either a standard HTTP Cookie header (`SID=...; HSID=...`) or a
 * pasted Netscape `cookies.txt` block into a single safe Cookie header string.
 */
export function normalizeCookieHeader(raw?: string): string {
  const text = String(raw || '').trim();
  if (!text) return '';

  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  const looksNetscape = lines.some(
    l => l.startsWith('# Netscape') || l.startsWith('# HTTP Cookie') || l.split('\t').length >= 7
  );

  if (looksNetscape) {
    const pairs: string[] = [];
    for (const line of lines) {
      if (line.startsWith('#')) continue;
      const parts = line.split('\t');
      if (parts.length < 7) continue;
      const domain = (parts[0] || '').toLowerCase();
      if (domain && !domain.includes('youtube.com')) continue;
      const name = (parts[5] || '').replace(/[\r\n;=]/g, '').trim();
      const val = (parts[6] || '').replace(/[\r\n\u0000-\u001f]/g, '').trim();
      if (name && val !== undefined) pairs.push(`${name}=${val}`);
    }
    return pairs.join('; ').slice(0, 32000);
  }

  return text
    .replace(/^cookie:\s*/i, '')
    .replace(/[\r\n\u0000-\u001f]+/g, '; ')
    .replace(/;\s*;+/g, '; ')
    .replace(/[;\s]+$/g, '')
    .trim()
    .slice(0, 32000);
}

/**
 * Extracts exact numeric view count from YouTube watch HTML across quoted,
 * unquoted, interactionCount, and renderer JSON shapes.
 */
export function parseViewCountFromHtml(html: string): number | undefined {
  if (!html) return undefined;
  const patterns: RegExp[] = [
    /itemprop=["']interactionCount["'][^>]*content=["']([\d,]+)["']/i,
    /content=["']([\d,]+)["'][^>]*itemprop=["']interactionCount["']/i,
    /"viewCount"\s*:\s*"([\d,]+)"/,
    /"viewCount"\s*:\s*(\d+)/,
    /"originalViewCount"\s*:\s*"?([\d,]+)"?/,
    /"videoViewCountRenderer"\s*:\s*\{\s*"viewCount"\s*:\s*\{\s*"simpleText"\s*:\s*"([\d,]+)\s*views?"/i,
    /"shortViewCount"\s*:\s*\{\s*"accessibility"\s*:\s*\{\s*"accessibilityData"\s*:\s*\{\s*"label"\s*:\s*"([\d,]+)\s*views?"/i,
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) {
      const n = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(n) && n >= 0) return Math.round(n);
    }
  }
  return undefined;
}

export function parseVideoMetaFromHtml(html: string): {
  title: string;
  channel: string;
  channelId: string;
  viewCount?: number;
} {
  if (!html) return { title: '', channel: '', channelId: '' };
  const cidM =
    html.match(/"channelId"\s*:\s*"(UC[\w-]{10,})"/) ||
    html.match(/"externalChannelId"\s*:\s*"(UC[\w-]{10,})"/);
  const tM =
    html.match(/<meta\s+name=["']title["']\s+content=["']([^"']+)["']/i) ||
    html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i) ||
    html.match(/"videoDetails"\s*:\s*\{[^}]{0,600}"title"\s*:\s*"((?:[^"\\]|\\.)+)"/);
  const aM =
    html.match(/<link\s+itemprop=["']name["']\s+content=["']([^"']+)["']/i) ||
    html.match(/"ownerChannelName"\s*:\s*"((?:[^"\\]|\\.)+)"/) ||
    html.match(/"author"\s*:\s*"((?:[^"\\]|\\.)+)"/);

  let title = tM ? decodeHtmlEntities(tM[1]).replace(/\\"/g, '"') : '';
  if (/ - YouTube$/i.test(title)) title = title.replace(/ - YouTube$/i, '').trim();
  const channel = aM ? decodeHtmlEntities(aM[1]).replace(/\\"/g, '"') : '';
  const channelId = cidM ? cidM[1] : '';
  const viewCount = parseViewCountFromHtml(html);

  return { title, channel, channelId, viewCount };
}

export function parseChannelPageMeta(
  html: string,
  fallbackUrl = ''
): {
  channelId: string;
  name: string;
  thumb: string;
  url: string;
} | null {
  if (!html) return null;
  const ogImg =
    html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i) ||
    html.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:image["']/i) ||
    html.match(/<link\s+rel=["']image_src["']\s+href=["']([^"']+)["']/i);
  const ogTitle =
    html.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i) ||
    html.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:title["']/i);
  const canonical =
    html.match(/<link\s+rel=["']canonical["']\s+href=["']([^"']+)["']/i) ||
    html.match(/<meta\s+property=["']og:url["']\s+content=["']([^"']+)["']/i);
  const cidMatch =
    (canonical && canonical[1].match(/\/channel\/(UC[\w-]{10,})/)) ||
    html.match(/"channelId":"(UC[\w-]{10,})"/) ||
    html.match(/"externalId":"(UC[\w-]{10,})"/) ||
    html.match(/youtube\.com\/channel\/(UC[\w-]{10,})/);

  const thumb = ogImg ? decodeHtmlEntities(ogImg[1]) : '';
  const name = ogTitle
    ? decodeHtmlEntities(ogTitle[1]).replace(/\s*-\s*YouTube$/i, '').trim()
    : '';
  const channelId = cidMatch ? cidMatch[1] : '';
  const url = canonical
    ? decodeHtmlEntities(canonical[1])
    : channelId
      ? `https://www.youtube.com/channel/${channelId}`
      : fallbackUrl;

  if (!thumb && !name && !channelId) return null;
  return { channelId, name, thumb, url };
}

function qualityRank(q: string): number {
  const m = String(q || '').match(/(\d+)/);
  return m ? Number(m[1]) : 0;
}

export function buildDownloadOptions(formats: RawYtFormat[]): DownloadOption[] {
  const options: DownloadOption[] = [];
  const audioFormats = formats
    .filter(f => f.hasAudio && !f.hasVideo)
    .sort((a, b) => {
      const aM4a = (a.mimeType || '').includes('mp4a') ? 1 : 0;
      const bM4a = (b.mimeType || '').includes('mp4a') ? 1 : 0;
      if (aM4a !== bM4a) return bM4a - aM4a;
      return (b.bitrate || 0) - (a.bitrate || 0);
    });
  const bestM4aAudio = audioFormats.find(f => (f.mimeType || '').includes('mp4a')) || audioFormats[0];
  const bestAudio = audioFormats[0] || formats.find(f => f.hasAudio);

  // Progressive formats (video + audio already combined)
  const progressiveByQ = new Map<string, RawYtFormat>();
  for (const f of formats) {
    if (!f.hasVideo || !f.hasAudio) continue;
    const q = f.qualityLabel || '360p';
    const cur = progressiveByQ.get(q);
    const isMp4 = (f.mimeType || '').includes('video/mp4');
    if (!cur || (isMp4 && !(cur.mimeType || '').includes('video/mp4'))) {
      progressiveByQ.set(q, f);
    }
  }

  // Adaptive video-only formats (preferred avc1/mp4 for fast lossless mux with m4a audio)
  const adaptiveByQ = new Map<string, RawYtFormat>();
  for (const f of formats) {
    if (!f.hasVideo || f.hasAudio) continue;
    const q = f.qualityLabel || '';
    if (!q) continue;
    const rank = qualityRank(q);
    if (rank < 144 || rank > 2160) continue;
    const mime = f.mimeType || '';
    const isAvc = mime.includes('video/mp4') && mime.includes('avc1');
    const isMp4 = mime.includes('video/mp4');
    const score = (isAvc ? 30 : isMp4 ? 20 : 10) + (f.bitrate || 0) / 1e9;
    const cur = adaptiveByQ.get(q);
    const curMime = cur ? cur.mimeType || '' : '';
    const curScore = cur
      ? (curMime.includes('video/mp4') && curMime.includes('avc1')
          ? 30
          : curMime.includes('video/mp4')
            ? 20
            : 10) +
        (cur.bitrate || 0) / 1e9
      : -1;
    if (!cur || score > curScore) {
      adaptiveByQ.set(q, f);
    }
  }

  const allQualities = new Set<string>([...progressiveByQ.keys(), ...adaptiveByQ.keys()]);
  // Place 360p FIRST as user's preferred default, then other qualities descending
  const sortedQualities = [...allQualities].sort((a, b) => {
    const aIs360 = qualityRank(a) === 360;
    const bIs360 = qualityRank(b) === 360;
    if (aIs360 && !bIs360) return -1;
    if (bIs360 && !aIs360) return 1;
    return qualityRank(b) - qualityRank(a);
  });

  for (const q of sortedQualities) {
    const prog = progressiveByQ.get(q);
    const adap = adaptiveByQ.get(q);
    const is360 = qualityRank(q) === 360;
    const recTag = is360 ? ' ⭐ پیش‌فرض' : '';
    if (prog) {
      const sz = prog.contentLength;
      const sizeLabel = formatFileSize(sz);
      options.push({
        key: `prog_${prog.itag}`,
        kind: 'video',
        mode: 'direct',
        quality: q,
        ext: 'mp4',
        itag: prog.itag,
        sizeBytes: sz,
        sizeLabel,
        isDefaultRecommended: is360,
        label: `🎬 ${q} MP4 (مستقیم${recTag})${sizeLabel ? ' · ' + sizeLabel : ''}`,
      });
    } else if (adap && bestM4aAudio) {
      const estBytes =
        adap.contentLength && bestM4aAudio.contentLength
          ? adap.contentLength + bestM4aAudio.contentLength
          : adap.contentLength;
      const sizeLabel = formatFileSize(estBytes);
      options.push({
        key: `mux_${adap.itag}_${bestM4aAudio.itag}`,
        kind: 'video',
        mode: 'mux',
        quality: q,
        ext: 'mp4',
        itag: adap.itag,
        audioItag: bestM4aAudio.itag,
        sizeBytes: estBytes,
        sizeLabel,
        isDefaultRecommended: is360,
        label: `🎬 ${q} MP4 (با صدا${recTag})${sizeLabel ? ' · ~' + sizeLabel : ''}`,
      });
    }
  }

  if (bestAudio) {
    options.push({
      key: `mp3_${bestAudio.itag}`,
      kind: 'audio',
      mode: 'mp3',
      quality: 'MP3 192k',
      ext: 'mp3',
      itag: bestAudio.itag,
      sizeBytes: bestAudio.contentLength,
      sizeLabel: formatFileSize(bestAudio.contentLength),
      label: `🎵 فقط صدا MP3${bestAudio.contentLength ? ' · ~' + formatFileSize(bestAudio.contentLength) : ''}`,
    });
    options.push({
      key: `m4a_${bestAudio.itag}`,
      kind: 'audio',
      mode: 'direct',
      quality: 'M4A Audio',
      ext: (bestAudio.mimeType || '').includes('webm') ? 'webm' : 'm4a',
      itag: bestAudio.itag,
      sizeBytes: bestAudio.contentLength,
      sizeLabel: formatFileSize(bestAudio.contentLength),
      label: `🎧 صوت اصلی M4A${bestAudio.contentLength ? ' · ' + formatFileSize(bestAudio.contentLength) : ''}`,
    });
  }

  return options;
}
