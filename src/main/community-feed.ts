import type {CommunityFeedItem, CommunityFeedState, CommunityLinks} from '../shared/lifecycle';

export const MAX_COMMUNITY_FEED_BYTES = 32 * 1024;
const FEED_TIMEOUT_MS = 4000;
const ALLOWED_LINK_HOSTS = new Set([
  'discord.gg',
  'discord.com',
  'github.com',
  'frostveil.gg',
  'www.frostveil.gg',
  'docs.frostveil.gg',
]);

export const DEFAULT_OFFLINE_COMMUNITY_FEED: CommunityFeedState = {
  status: 'offline-fallback',
  items: [
    {
      id: 'offline-welcome',
      kind: 'announcement',
      title: 'Frostveil Skyrim Multiplayer RP',
      summary: 'Launcher รองรับการตรวจไฟล์อัตโนมัติ, แพตช์แบบปลอดภัย และการกู้คืนระบบในเครื่อง',
      publishedAt: '2026-12-06T00:00:00.000Z',
    },
  ],
  links: {
    rules: 'https://github.com/kaktv2016/frostveil-launcher',
  },
};

export function validateCommunityUrl(raw: string): string {
  const url = new URL(raw);
  if (url.protocol !== 'https:') throw Error('Community link must use HTTPS');
  if (url.username || url.password) throw Error('Community link must not contain credentials');
  const host = url.hostname.toLowerCase();
  if (!ALLOWED_LINK_HOSTS.has(host)) {
    throw Error(`Community link host not allowlisted: ${host}`);
  }
  return url.toString();
}

function sanitizePlainText(input: unknown, maxLen: number): string {
  if (typeof input !== 'string') return '';
  // Strip control characters and angle brackets to prevent any HTML/script markup injection
  return input
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

export function parseCommunityFeed(rawText: string): CommunityFeedState {
  if (Buffer.byteLength(rawText, 'utf8') > MAX_COMMUNITY_FEED_BYTES) {
    throw Error('Community feed exceeds 32 KiB bound');
  }
  const parsed = JSON.parse(rawText) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== 1 || !Array.isArray(parsed.items)) {
    throw Error('Invalid community feed schema');
  }

  const items: CommunityFeedItem[] = [];
  for (const rawItem of parsed.items.slice(0, 12)) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = rawItem as Record<string, unknown>;
    const kind = item.kind;
    if (kind !== 'announcement' && kind !== 'patch-note' && kind !== 'known-issue') continue;
    const id = sanitizePlainText(item.id, 48);
    const title = sanitizePlainText(item.title, 120);
    const summary = sanitizePlainText(item.summary, 400);
    const publishedAt = typeof item.publishedAt === 'string' && Number.isFinite(Date.parse(item.publishedAt))
      ? new Date(Date.parse(item.publishedAt)).toISOString()
      : new Date().toISOString();
    if (!id || !title || !summary) continue;
    let url: string | undefined;
    if (typeof item.url === 'string' && item.url.trim()) {
      url = validateCommunityUrl(item.url.trim());
    }
    items.push({id, kind, title, summary, publishedAt, url});
  }

  const links: CommunityLinks = {};
  if (parsed.links && typeof parsed.links === 'object') {
    const rawLinks = parsed.links as Record<string, unknown>;
    for (const key of ['discord', 'rules', 'beginnerGuide', 'statusPage'] as const) {
      if (typeof rawLinks[key] === 'string' && rawLinks[key].trim()) {
        links[key] = validateCommunityUrl(rawLinks[key].trim());
      }
    }
  }

  return {
    status: 'loaded',
    updatedAt: new Date().toISOString(),
    items,
    links,
  };
}

export async function fetchCommunityFeed(
  feedUrl?: string,
  fetchImpl: typeof fetch = fetch
): Promise<CommunityFeedState> {
  if (!feedUrl) return {...DEFAULT_OFFLINE_COMMUNITY_FEED};
  try {
    const parsedUrl = new URL(feedUrl);
    const isLoopback = parsedUrl.protocol === 'http:' && parsedUrl.hostname === '127.0.0.1';
    if (parsedUrl.protocol !== 'https:' && !isLoopback) {
      throw Error('Community feed must use HTTPS or loopback test endpoint');
    }
    const res = await fetchImpl(parsedUrl.toString(), {
      method: 'GET',
      redirect: 'error',
      headers: {Accept: 'application/json', 'Cache-Control': 'no-cache'},
      signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
    });
    if (!res.ok) throw Error(`HTTP ${res.status}`);
    const parts: Buffer[] = [];
    let total = 0;
    if (res.body) {
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > MAX_COMMUNITY_FEED_BYTES) throw Error('Community feed exceeds 32 KiB bound');
        parts.push(Buffer.from(chunk));
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > MAX_COMMUNITY_FEED_BYTES) throw Error('Community feed exceeds 32 KiB bound');
      parts.push(buf);
    }
    return parseCommunityFeed(Buffer.concat(parts).toString('utf8'));
  } catch {
    return {...DEFAULT_OFFLINE_COMMUNITY_FEED};
  }
}
