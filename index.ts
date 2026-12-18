import type {
  Album,
  AlbumRef,
  ArtistBio,
  ArtistCredit,
  ArtistRef,
  ArtistSocialStats,
  Artwork,
  ArtworkSet,
  DashboardProvider,
  DiscoveryProvider,
  Lyrics,
  LyricsLine,
  LyricsProvider,
  LyricsSection,
  LyricsSegment,
  MetadataProvider,
  NuclearPlugin,
  NuclearPluginAPI,
  Playlist,
  PlaylistItem,
  PlaylistProvider,
  PlaylistRef,
  Stream,
  StreamCandidate,
  StreamingProvider,
  Track,
  TrackRef,
  YtdlpSearchResult,
} from '@nuclearplayer/plugin-sdk';

const API = 'https://www.jiosaavn.com/api.php';
const ID = 'jiosaavn-streaming';
const META_ID = 'jiosaavn-metadata';
const YT = 'yt:';
const YTQ = 'ytq:';
const RUNGS: Array<[string, number]> = [['320', 320], ['128', 160], ['64', 96]];
const OFFICIAL_CHANNEL = /\bvevo\b|\btopic\b|\bofficial\b|\brecords?\b|\brecordings?\b/i;
const OFFICIAL_NOISE = /\b(?:official\s+(?:music\s+)?video|official\s+audio|lyrics?|lyric\s+video|visualizer|hd|4k)\b/gi;
const QUALITY_VALUES = new Set(['320', '160', '96']);

let api: NuclearPluginAPI;
let preferredQuality = '320';
const settingUnsubs: Array<() => void> = [];
let pluginEnabled = false;
let enabling = false;
let enableGeneration = 0;
let lyricsEnabled = false;
let lyricsRegistered = false;

// Transient failures (5xx, network, timeouts) may succeed on a retry or on
// the next bitrate rung; definitive failures (4xx, invalid payloads) will
// not. Tagged at the origin so callers classify with instanceof, never by
// parsing error message text.
class TransientError extends Error {}
class TimeoutError extends TransientError {}

function normalizeQuality(value: string | undefined): string {
  return value && QUALITY_VALUES.has(value) ? value : '320';
}

function clampSearchLimit(limit: number | undefined): number {
  const n = Math.floor(limit ?? 10);
  return Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : 10;
}

function qualityLadder(): Array<[string, number]> {
  const start = RUNGS.findIndex(([, kbps]) => String(kbps) === preferredQuality);
  return RUNGS.slice(start < 0 ? 0 : start);
}

// ---------- normalization ----------
const clean = (s: unknown) =>
  (typeof s === 'string' ? s : s == null ? '' : String(s))
    .replace(/&#(\d+);/g, (m, n) => { const cp = +n; return cp <= 0x10ffff ? String.fromCodePoint(cp) : m; })
    .replace(/&#x([0-9a-f]+);/gi, (m, n) => { const cp = parseInt(n, 16); return Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : m; })
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .trim();
const nfkc = (s: string) => clean(s).normalize('NFKC').toLowerCase();
const SPACELESS = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\u0e00-\u0e7f]/;
const DASH = /\s[-–—−]\s/;
const stripVersion = (s: string) => s.replace(/\([^)]*\)|\[[^\]]*\]|（[^）]*）|【[^】]*】/g, ' ');
const latinNorm = (s: string) => nfkc(s).replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();
const normTitle = (t: string) => latinNorm(stripVersion(clean(t ?? '')).split(DASH)[0]);
const phrase = (s: string) => nfkc(s).replace(/[^\p{L}\p{N}]+/gu, '');

const STOP = new Set(['a','an','the','in','on','at','to','of','and','or','is','it','its','from','with','for','by','as','that','this','are','am','be']);
const tokens = (s: string) => latinNorm(s).split(' ').filter((w) => w.length >= 2 && !STOP.has(w));

const artistNorm = (s: string) =>
  nfkc(s).replace(/&/g, ' and ').replace(/\b(feat|ft)\.?\b.*$/u, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim().replace(/^the /, '');
const ARTIST_STOP = new Set(['and', 'the', 'with', 'vs']);
const artistTokens = (s: string) => artistNorm(s).split(' ').filter((w) => w.length >= 2 && !ARTIST_STOP.has(w));

// ---------- version lexicon ----------
const VARIANTS: Array<{ label: string; re: RegExp }> = [
  { label: 'remix',        re: /\b(remix|remixed|remixes)\b|リミックス/ },
  { label: 'mashup',       re: /\b(mashup|megamix)\b/ },
  { label: 'cover',        re: /\b(?:cover(?:ed|ing)?|covers?)\b|カバー|原曲歌手|歌ってみた|弾いてみた/ },
  { label: 'piano',        re: /\bpiano\b|ピアノ/ },
  { label: 'instrumental', re: /\b(instrumental|karaoke)\b|カラオケ|インスト|ガイド無し/ },
  { label: 'tribute',      re: /\btribute\b/ },
  { label: 'nightcore',    re: /\bnightcore\b/ },
  { label: 'spedup',       re: /\b(sped up|speed up)\b/ },
  { label: 'slowed',       re: /\bslowed\b/ },
  { label: 'reverb',       re: /\breverb\b/ },
  { label: 'lofi',         re: /\b(lo fi|lofi)\b/ },
  { label: '8d',           re: /\b8 ?d\b/ },
  { label: 'lullaby',      re: /\b(lullaby|lullabies|renditions?|rockabye)\b|オルゴール/ },
  { label: 'live',         re: /\b(live|concert|unplugged|session)\b|ライブ/ },
  { label: 'acoustic',     re: /\bacoustic\b|アコースティック/ },
  { label: 'alternate',    re: /\b(demo|reprise|extended)\b/ },
  { label: 'keychange',    re: /\b\d+ ?key\b/ },
  { label: 'short',        re: /\bshort ver(sion)?\b|ショート/ },
];
const variantLabels = (s: string): Set<string> => {
  const n = latinNorm(s);
  return new Set(VARIANTS.filter((v) => v.re.test(n)).map((v) => v.label));
};

const LEX_WORDS = new Set(['remix','remixed','remixes','mashup','megamix','cover','covered','covers','piano','instrumental','karaoke','tribute','nightcore','sped','speed','up','slowed','reverb','lo','fi','lofi','8d','lullaby','lullabies','rendition','renditions','rockabye','live','concert','unplugged','session','acoustic','demo','reprise','extended','version','ver','edit','mix','original','key']);
function suffixQualifiers(title: string): string[] {
  const dash = title.split(DASH).slice(1).join(' ');
  const paren = [...title.matchAll(/\(([^)]*)\)|\[([^\]]*)\]|（([^）]*)）/g)]
    .map((m) => m[1] ?? m[2] ?? m[3] ?? '').join(' ');
  const suffix = `${dash} ${paren}`;
  if (variantLabels(suffix).size === 0) return [];
  return [...new Set(tokens(suffix))].filter((t) => !LEX_WORDS.has(t));
}

// ---------- per-track context (built once per search) ----------
type MatchContext = {
  required: Set<string>; exempt: Set<string>; quals: string[];
  coreNorm: string; coreTokens: string[]; corePhrase: string; spaceless: boolean;
  durSec: number | null; artistNames: string[];
};
function buildContext(track: Track): MatchContext {
  const core = stripVersion((track.title ?? '').split(DASH)[0]);
  const artistNames = (Array.isArray(track.artists) ? track.artists : [])
    .map((a) => a?.name)
    .filter((name): name is string => Boolean(name));
  const required = variantLabels(`${track.title} ${track.album?.title ?? ''}`);
  return {
    required,
    exempt: new Set([...required, ...variantLabels(artistNames.join(' '))]),
    quals: suffixQualifiers(track.title ?? ''),
    coreNorm: latinNorm(core),
    coreTokens: [...new Set(tokens(core))],
    corePhrase: phrase(core),
    spaceless: SPACELESS.test(core),
    durSec: track.durationMs ? track.durationMs / 1000 : null,
    artistNames,
  };
}

// ---------- matching signals ----------
function titleMatch(ctx: MatchContext, cand: string): boolean {
  if (!ctx.coreNorm) return false;
  if (ctx.spaceless || SPACELESS.test(cand)) {
    return ctx.corePhrase.length >= 2 && phrase(cand).includes(ctx.corePhrase);
  }
  const cc = stripVersion(cand);
  if (ctx.coreTokens.length === 0) return ctx.coreNorm === latinNorm(cc);
  const ct = new Set(tokens(cc));
  const hit = ctx.coreTokens.filter((t) => ct.has(t)).length;
  const need = ctx.coreTokens.length <= 3 ? ctx.coreTokens.length : Math.ceil(ctx.coreTokens.length * 0.8);
  return hit >= need;
}

function artistMatch(wanted: string[], cand: string[]): boolean {
  const arts = cand.map((c) => ({ n: artistNorm(c), t: new Set(artistTokens(c)), p: phrase(c), sp: SPACELESS.test(c) }));
  for (const w of wanted) {
    const wn = artistNorm(w);
    if (!wn) continue;
    const wt = artistTokens(w);
    const wset = new Set(wt);
    const wp = phrase(w);
    const wsp = SPACELESS.test(w);
    for (const a of arts) {
      if (!a.n) continue;
      if (wsp || a.sp) {
        if (wp.length >= 2 && (wp === a.p || a.p.includes(wp) || wp.includes(a.p))) return true;
        continue;
      }
      if (wn === a.n) return true;
      if (wt.length >= 2 && wt.every((t) => a.t.has(t))) return true;
      if (a.t.size >= 2 && [...a.t].every((t) => wset.has(t))) return true;
      if (wt.length === 1 && wt[0].length >= 4 && [...a.t].some((t) => t.includes(wt[0]))) return true;
      if (a.t.size === 1 && [...a.t][0].length >= 4 && wt.some((t) => t.includes([...a.t][0]))) return true;
    }
  }
  return false;
}

// YouTube's channel is an uploader, not reliable performer metadata. Extract an
// artist hint only when the title itself clearly separates the song and artist.
function youtubeTitleArtists(title: string, ctx: MatchContext): string[] {
  const parts = clean(title).split(DASH).map((p) => p.trim()).filter(Boolean);
  const titleParts = parts.map((p, i) => titleMatch(ctx, p) ? i : -1).filter((i) => i >= 0);

  if (titleParts.length === 1 && parts.length > 1) {
    const hints = parts
      .filter((_, i) => i !== titleParts[0])
      .map((p) => stripVersion(p)
        .replace(OFFICIAL_NOISE, ' ')
        .trim())
      .filter((p) => p && variantLabels(p).size === 0);
    if (hints.length) return hints;
  }

  const by = clean(title).match(/\b(?:performed\s+by|cover(?:ed)?\s+by|by)\s+(.+?)\s*$/i);
  if (by?.[1]) {
    const hint = stripVersion(by[1])
      .replace(OFFICIAL_NOISE, ' ')
      .trim();
    if (hint && variantLabels(hint).size === 0) return [hint];
  }

  // A target artist explicitly named in the title is positive evidence, even
  // when the uploader's channel name is unrelated to the performer.
  return ctx.artistNames.filter((name) => {
    const p = phrase(name);
    return p.length >= 2 && phrase(title).includes(p);
  });
}

type ArtistEvidence = 'match' | 'unknown' | 'conflict';
type Eval = {
  finalDecision: 'accept' | 'reject';
  score: number;
};
type Cand = {
  kind: 'saavn' | 'youtube'; id: string; title: string; primary: string[]; featured: string[];
  album?: string; durationSec: number | null; channel?: string;
};

function evaluate(ctx: MatchContext, c: Cand): { ev: Eval; score: number } {
  const versionText = `${c.title} ${c.primary.join(' ')} ${c.featured.join(' ')} ${c.album ?? ''}`;
  const got = variantLabels(versionText);
  let version = true;

  for (const v of VARIANTS) {
    if (got.has(v.label) && !ctx.exempt.has(v.label)) {
      version = false;
      break;
    }
  }
  if (version) for (const label of ctx.required) {
    if (!got.has(label)) {
      version = false;
      break;
    }
  }
  if (version) for (const q of ctx.quals) {
    const evidence = latinNorm(versionText);
    const ok = SPACELESS.test(q)
      ? phrase(versionText).includes(phrase(q))
      : evidence.split(' ').includes(q);
    if (!ok) {
      version = false;
      break;
    }
  }

  const T = titleMatch(ctx, c.title);
  let D: 'true' | 'false' | 'unknown' = 'unknown';
  let delta: number | null = null;
  if (ctx.durSec != null && c.durationSec != null) {
    delta = Math.abs(c.durationSec - ctx.durSec);
    D = delta <= Math.max(15, ctx.durSec * 0.12) ? 'true' : 'false';
  }

  const reportedArtists = [...c.primary, ...c.featured].filter((name) => artistNorm(name));
  const hasWantedArtist = ctx.artistNames.some((name) => artistNorm(name));
  const hasCandidateArtist = reportedArtists.length > 0;
  const nameMatch = hasWantedArtist && hasCandidateArtist
    ? artistMatch(ctx.artistNames, reportedArtists)
    : false;
  const A: ArtistEvidence = !hasWantedArtist || !hasCandidateArtist
    ? 'unknown'
    : nameMatch ? 'match' : 'conflict';
  // Missing artist metadata is not a contradiction. Reject only a known conflict.
  // Unknown duration is likewise allowed, but is not rewarded as an exact match.
  const accept = version && T && A !== 'conflict' && D !== 'false';

  let score = 0;
  if (accept) {
    if (D === 'true' && delta != null) score += Math.max(0, 40 - delta * 4);
    score += latinNorm(stripVersion(c.title)) === ctx.coreNorm ? 30 : 15;
    score += A === 'match' ? 20 : 8;
    if (c.kind === 'youtube' && c.channel && OFFICIAL_CHANNEL.test(c.channel)) score += 4;
    for (const label of ctx.required) if (got.has(label)) score += 10;
  }

  return {
    ev: {
      finalDecision: accept ? 'accept' : 'reject',
      score,
    },
    score,
  };
}

// ---------- sources ----------
// Logic timeout only: the SDK drops AbortSignal and the Rust hosts expose no
// cancellation, so a timed-out request keeps running orphaned in the
// background. Callers must treat timeouts as abandoning the await, never as
// stopping the underlying request/process.
async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Host fetch rejections are transport failures by definition (HTTP error
// statuses resolve normally), so tag them TransientError at this boundary.
async function asTransient<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (e) {
    if (e instanceof TransientError) throw e;
    throw new TransientError(e instanceof Error ? e.message : String(e));
  }
}

async function readSaavnJson(res: Response, label: string): Promise<unknown> {
  if (!res.ok) {
    throw res.status >= 500
      ? new TransientError(`${label} ${res.status}`)
      : new Error(`${label} ${res.status}`);
  }
  try {
    return await res.json();
  } catch {
    throw new Error(`${label} returned invalid JSON`);
  }
}

async function saavnCall(call: string, params: Record<string, string> = {}): Promise<any> {
  const query = new URLSearchParams({
    __call: call,
    _format: 'json',
    _marker: '0',
    ctx: 'web6dot0',
    ...params,
  });
  const res = await asTransient(withTimeout(api.Http.fetch(`${API}?${query}`), 10_000, `Saavn ${call}`));
  const data = await readSaavnJson(res, `Saavn ${call}`);
  return data && typeof data === 'object' ? data : {};
}

async function fetchSaavnSongs(q: string, n: number): Promise<any[]> {
  const result = await saavnCall('search.getResults', { q, n: String(n), p: '1' });
  return Array.isArray(result.results) ? result.results : [];
}

async function searchSaavnSongs(q: string, n = 8): Promise<any[]> {
  return cachedPage(`search:${q}:${n}`, () => fetchSaavnSongs(q, n), 60_000);
}

const authTokenInFlight = new Map<string, Promise<any>>();
// Candidates whose full quality ladder completed without a usable token URL.
// Retrying them immediately (core retries, replays) would just repeat the
// same failing token requests, so they fail fast for a short window.
const deadSaavnCandidates = new Map<string, number>();

async function authToken(enc: string, bitrate: string) {
  const key = `${bitrate}|${enc}`;
  const pending = authTokenInFlight.get(key);
  if (pending) return pending;
  const request = (async () => {
    const res = await asTransient(withTimeout(api.Http.fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ __call: 'song.generateAuthToken', _format: 'json', bitrate, url: enc }).toString(),
    }), 10_000, 'Saavn token request'));
    const data: any = await readSaavnJson(res, 'Saavn token');
    if (!data || typeof data !== 'object' || (data.auth_url != null && typeof data.auth_url !== 'string')) {
      throw new Error('Saavn token returned invalid JSON');
    }
    return data;
  })();
  authTokenInFlight.set(key, request);
  try {
    return await request;
  } finally {
    if (authTokenInFlight.get(key) === request) authTokenInFlight.delete(key);
  }
}

type SaavnArtistRef = {
  name?: string;
  id?: string | number;
  perma_url?: string;
  image?: string;
};

type SaavnArtistMap = {
  primary_artists?: SaavnArtistRef[];
  primary?: SaavnArtistRef[];
  featured_artists?: SaavnArtistRef[];
  featured?: SaavnArtistRef[];
};

// Minimal shape of the song objects returned by the Saavn search/album APIs.
// Only the fields the mappers below actually read are modelled.
type SaavnSong = {
  id?: string;
  song?: string;
  title?: string;
  duration?: string | number;
  image?: string;
  perma_url?: string;
  album?: string;
  album_url?: string;
  albumid?: string | number;
  encrypted_media_url?: string;
  '320kbps'?: string | boolean | number;
  disabled?: string | boolean;
  has_lyrics?: string | boolean | number;
  primary_artists?: string;
  featured_artists?: string;
  artistMap?: SaavnArtistMap;
  more_info?: {
    duration?: string | number;
    album?: string;
    album_url?: string;
    encrypted_media_url?: string;
    '320kbps'?: string | boolean | number;
    primary_artists?: string;
    featured_artists?: string;
    has_lyrics?: string | boolean | number;
    artistMap?: SaavnArtistMap;
  };
};

function artistMapLists(r: SaavnSong): { primary: SaavnArtistRef[]; featured: SaavnArtistRef[] } {
  const am = r.artistMap ?? r.more_info?.artistMap;
  const list = (value: SaavnArtistRef[] | undefined, alt: SaavnArtistRef[] | undefined): SaavnArtistRef[] =>
    Array.isArray(value) ? value : Array.isArray(alt) ? alt : [];
  return {
    primary: list(am?.primary_artists, am?.primary),
    featured: list(am?.featured_artists, am?.featured),
  };
}

function saavnArtists(r: SaavnSong): { primary: string[]; featured: string[] } {
  const split = (s: unknown): string[] => typeof s === 'string' ? s.split(',').map((x) => x.trim()).filter(Boolean) : [];
  const names = (list: SaavnArtistRef[]): string[] =>
    list.map((a) => a?.name).filter((name): name is string => Boolean(name));
  const { primary, featured } = artistMapLists(r);
  const primaryNames = names(primary);
  const featuredNames = names(featured);
  return {
    primary: primaryNames.length ? primaryNames : split(r.primary_artists ?? r.more_info?.primary_artists),
    featured: featuredNames.length ? featuredNames : split(r.featured_artists ?? r.more_info?.featured_artists),
  };
}

function bitrateFlag(r: SaavnSong): string {
  const raw = r['320kbps'] ?? r.more_info?.['320kbps'];
  if (raw == null) return '?';
  const value = String(raw).toLowerCase();
  if (value === 'true' || value === '1') return '1';
  if (value === 'false' || value === '0') return '0';
  return '?';
}

function saavnMediaId(r: SaavnSong): string | undefined {
  const enc = r.encrypted_media_url ?? r.more_info?.encrypted_media_url;
  if (typeof enc !== 'string' || !enc) return undefined;
  return `${String(r.id ?? '')}|${bitrateFlag(r)}|${enc}`;
}

type Scored = StreamCandidate & { _score: number };
const rank = (xs: Scored[], n: number): StreamCandidate[] =>
  [...xs].sort((a, b) => b._score - a._score).slice(0, n).map(({ _score, ...c }) => c);

function candFromSaavnResult(r: SaavnSong): Cand {
  const { primary, featured } = saavnArtists(r);
  const d = Number(r.duration);
  return {
    kind: 'saavn',
    id: r.id ?? '',
    title: clean(r.song),
    primary,
    featured,
    album: clean(r.album ?? r.more_info?.album ?? ''),
    durationSec: Number.isFinite(d) && d > 0 ? d : null,
  };
}

async function saavnCandidates(track: Track, ctx: MatchContext): Promise<StreamCandidate[]> {
  const artist = ctx.artistNames.filter(Boolean).join(', ');
  const results = await searchSaavnSongs(`${clean(track.title)} ${artist}`, 8);
  const scored: Scored[] = [];

  for (const r of results) {
    if (!r || typeof r !== 'object') continue;
    const mediaId = saavnMediaId(r);
    const c = candFromSaavnResult(r);
    const { primary } = c;
    const { ev, score } = evaluate(ctx, c);
    if (ev.finalDecision === 'reject' || !mediaId || String(r.disabled) === 'true') continue;

    scored.push({
      id: mediaId,
      title: primary.length ? `${c.title} — ${primary.join(', ')}` : c.title,
      durationMs: c.durationSec == null ? undefined : c.durationSec * 1000,
      thumbnail: r.image,
      failed: false,
      source: { provider: ID, id: String(r.id ?? ''), url: r.perma_url ?? undefined },
      _score: score,
    });
  }

  return rank(scored, 5);
}

// Short-lived cache (including rejections) around the raw yt-dlp search:
// core retries a failed stream resolution at +500ms/+1000ms, and this absorbs
// those retries instead of respawning the same search each time. Re-picks
// within the 5s window intentionally reuse the cached search; only a re-pick
// after expiry searches again.
const ytSearchCache = new Map<string, { expiresAt: number; promise: Promise<YtdlpSearchResult[]> }>();

function searchYoutube(query: string): Promise<YtdlpSearchResult[]> {
  const now = Date.now();
  const hit = ytSearchCache.get(query);
  if (hit && hit.expiresAt > now) return hit.promise;
  if (hit) ytSearchCache.delete(query);
  const promise = withTimeout(api.Ytdlp.search(query, 8), 60_000, 'YouTube search');
  ytSearchCache.set(query, { expiresAt: now + 5_000, promise });
  if (ytSearchCache.size > 128) {
    const oldest = ytSearchCache.keys().next().value;
    if (oldest !== undefined) ytSearchCache.delete(oldest);
  }
  return promise;
}

async function youtubeCandidates(track: Track, ctx: MatchContext): Promise<StreamCandidate[]> {
  if (!api.Ytdlp.available) {
    api.Logger.warn('YouTube fallback unavailable: yt-dlp host is not available');
    return [];
  }

  const artist = ctx.artistNames[0] ?? '';
  const title = clean(track.title).replace(/"/g, '');
  const results: YtdlpSearchResult[] = await searchYoutube(`${artist} "${title}"`);
  const strict: Scored[] = [];

  (Array.isArray(results) ? results : []).forEach((r) => {
    if (!r?.id || typeof r.title !== 'string' || !r.title.trim()) return;
    const c: Cand = {
      kind: 'youtube',
      id: r.id,
      title: r.title,
      primary: youtubeTitleArtists(r.title, ctx),
      featured: [],
      durationSec: r.duration && r.duration > 0 ? r.duration : null,
      channel: r.channel ?? undefined,
    };
    const { ev, score } = evaluate(ctx, c);

    if (ev.finalDecision !== 'accept') return;
    strict.push({
      id: `${YT}${r.id}`,
      title: `${r.title} [YouTube]`,
      durationMs: r.duration ? r.duration * 1000 : undefined,
      thumbnail: r.thumbnail ?? undefined,
      failed: false,
      source: { provider: ID, id: `${YT}${r.id}`, url: `https://www.youtube.com/watch?v=${r.id}` },
      _score: score,
    });
  });

  return rank(strict, 3);
}

type YtQuery = { t: string; a: string[]; d: number | null; al: string; v?: number };

function ytQueryId(track: Track, ctx: MatchContext): string {
  const query: YtQuery = {
    t: track.title,
    a: ctx.artistNames,
    d: track.durationMs ?? null,
    al: track.album?.title ?? '',
    v: 1,
  };
  return YTQ + encodeURIComponent(JSON.stringify(query));
}

function parseYtQuery(id: string): YtQuery | undefined {
  if (!id.startsWith(YTQ)) return undefined;
  try {
    const parsed = JSON.parse(decodeURIComponent(id.slice(YTQ.length)));
    return parsed && typeof parsed === 'object' ? parsed as YtQuery : undefined;
  } catch {
    return undefined;
  }
}

function ytQueryVersion(query: YtQuery): number {
  return typeof query.v === 'number' && Number.isFinite(query.v) ? query.v : 1;
}

function placeholderCandidate(id: string): StreamCandidate {
  return {
    id,
    title: 'Search on YouTube',
    failed: false,
    source: { provider: ID, id },
  };
}

// Every trailing placeholder gets a fresh v so re-search is a distinct,
// unresolved candidate instead of colliding with a just-resolved id.
function nextYtPlaceholder(baseId: string, candidates: StreamCandidate[]): StreamCandidate | undefined {
  const base = parseYtQuery(baseId);
  let template = base;
  let version = base ? ytQueryVersion(base) : 1;
  for (const candidate of candidates) {
    const query = parseYtQuery(candidate.id);
    if (!query) continue;
    template ??= query;
    version = Math.max(version, ytQueryVersion(query));
  }
  if (!template) return undefined;
  const id = YTQ + encodeURIComponent(JSON.stringify({ ...template, v: version + 1 }));
  return placeholderCandidate(id);
}

function trackFromYtQuery(id: string): Track {
  let query: YtQuery;
  try {
    query = JSON.parse(decodeURIComponent(id.slice(YTQ.length))) as YtQuery;
  } catch {
    throw new Error('invalid YouTube fallback id');
  }
  if (
    !query ||
    typeof query.t !== 'string' ||
    !Array.isArray(query.a) ||
    !query.a.every((name) => typeof name === 'string')
  ) {
    throw new Error('invalid YouTube fallback id');
  }
  return {
    title: query.t,
    artists: query.a.map((name) => ({ name, roles: [] })),
    album: query.al
      ? { title: query.al, source: { provider: ID, id: query.al } }
      : undefined,
    durationMs: query.d ?? undefined,
    source: { provider: ID, id: query.t },
  };
}

function youtubePlaceholder(track: Track, ctx: MatchContext): StreamCandidate {
  return placeholderCandidate(ytQueryId(track, ctx));
}

// Persistent track -> YouTube video mapping for the lazy fallback (adapted from
// NuclearTube's source map). Only populated after an actual fallback play, so it
// never triggers eager YouTube searches. Stored in localStorage as a pragmatic
// cache only: losing it (webview data clear, context change) just means a
// re-search, so it must never hold critical state.
const YT_SOURCE_KEY = 'nuclear-jiosaavn.youtube-sources.v1';
const YT_SOURCE_MAX = 300;

type YtSourceEntry = {
  id: string;
  savedAt: number;
  lastUsedAt: number;
  hits: number;
  source?: 'manual' | 'auto';
};

let ytSourceMap: { v: 1; entries: Record<string, YtSourceEntry> } | null = null;

function ytSourceKey(track: Track): string | null {
  const title = latinNorm(track.title ?? '');
  if (!title) return null;
  const artist = latinNorm((Array.isArray(track.artists) ? track.artists : []).map((a) => a?.name ?? '').join(' '));
  const album = latinNorm(track.album?.title ?? '');
  const duration = track.durationMs ? Math.round(track.durationMs / 1000) : '';
  return `${artist}|${title}|${album}|${duration}`;
}

function loadYtSourceMap(): { v: 1; entries: Record<string, YtSourceEntry> } {
  if (ytSourceMap) return ytSourceMap;
  let map: { v: 1; entries: Record<string, YtSourceEntry> } = { v: 1, entries: {} };
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(YT_SOURCE_KEY) : null;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.v === 1 && parsed.entries && typeof parsed.entries === 'object') {
        map = parsed;
      }
    }
  } catch {
    // ignore corrupted/unavailable storage
  }
  ytSourceMap = map;
  return map;
}

function saveYtSourceMap() {
  if (!ytSourceMap) return;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(YT_SOURCE_KEY, JSON.stringify(ytSourceMap));
    }
  } catch {
    // ignore storage failures
  }
}

function pruneYtSourceMap() {
  const map = loadYtSourceMap();
  const keys = Object.keys(map.entries);
  if (keys.length <= YT_SOURCE_MAX) return;
  keys
    .sort((a, b) => (map.entries[a]?.lastUsedAt ?? 0) - (map.entries[b]?.lastUsedAt ?? 0))
    .slice(0, keys.length - YT_SOURCE_MAX)
    .forEach((key) => delete map.entries[key]);
}

// Pure read: speculative lookups must not mutate or write storage. Usage is
// recorded by rememberYtSource only after a successful resolution.
function peekYtSource(track: Track): string | null {
  const key = ytSourceKey(track);
  if (!key) return null;
  const entry = loadYtSourceMap().entries[key];
  if (!entry || typeof entry.id !== 'string' || !entry.id || /\s/.test(entry.id)) return null;
  return entry.id;
}

function rememberYtSource(track: Track, videoId: string, source: 'manual' | 'auto' = 'auto') {
  const key = ytSourceKey(track);
  if (!key || !videoId) return;
  const map = loadYtSourceMap();
  const previous = map.entries[key];
  // A manual pick is a user pin: auto remembers never overwrite it.
  if (previous?.source === 'manual' && source === 'auto') {
    previous.hits = (previous.hits || 0) + 1;
    previous.lastUsedAt = Date.now();
    saveYtSourceMap();
    return;
  }
  const sameVideo = previous?.id === videoId;
  map.entries[key] = {
    id: videoId,
    savedAt: previous?.savedAt ?? Date.now(),
    lastUsedAt: Date.now(),
    hits: sameVideo ? (previous?.hits || 0) + 1 : 1,
    source: previous?.source === 'manual' ? 'manual' : source,
  };
  pruneYtSourceMap();
  saveYtSourceMap();
}

function forgetYtSource(track: Track) {
  const key = ytSourceKey(track);
  if (!key) return;
  const map = loadYtSourceMap();
  if (!map.entries[key]) return;
  delete map.entries[key];
  saveYtSourceMap();
}

const isYtId = (id: string) => id.startsWith(YT);
const isYtqId = (id: string) => id.startsWith(YTQ);

function dedupeCandidates(candidates: StreamCandidate[]): StreamCandidate[] {
  const seen = new Set<string>();
  const out: StreamCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.id !== 'string' || !candidate.id || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    out.push(candidate);
  }
  return out;
}

// Merge freshly found YouTube candidates into the live queue list. Reorder only
// when the head is still the resolved placeholder or the chosen video; if the
// user switched to another YouTube candidate, keep their head and append.
function mergeYtCandidates(
  candidates: StreamCandidate[],
  headId: string,
  reorderHeadId: string,
  chosen: StreamCandidate,
  alternatives: StreamCandidate[],
  nextPlaceholder: StreamCandidate,
): StreamCandidate[] | undefined {
  if (headId !== reorderHeadId && headId !== chosen.id) {
    if (!isYtId(headId)) return undefined;
    const existing = candidates.filter((candidate) => !isYtqId(candidate.id));
    const existingIds = new Set(existing.map((candidate) => candidate.id));
    const additions = [chosen, ...alternatives].filter((candidate) =>
      isYtId(candidate.id) && !existingIds.has(candidate.id));
    return dedupeCandidates([...existing, ...additions, nextPlaceholder]);
  }

  const real = [chosen, ...alternatives].filter((candidate) => isYtId(candidate.id));
  const realIds = new Set(real.map((candidate) => candidate.id));
  const rest = candidates.filter((candidate) =>
    !isYtqId(candidate.id) && candidate.id !== reorderHeadId && !realIds.has(candidate.id));
  return dedupeCandidates([...real, ...rest, nextPlaceholder]);
}

type QueueItemSnapshot = { id: string; track?: Track };
type QueueSnapshot = { items?: QueueItemSnapshot[] };
type QueueApiLike = {
  getQueue?: () => Promise<QueueSnapshot>;
  getCurrentItem?: () => Promise<QueueItemSnapshot | undefined>;
  updateItemState?: (id: string, updates: { track: Track }) => Promise<void> | void;
};

type YtQueueTarget = {
  itemId: string;
  token: number;
  headIdAtStart: string;
  track: Track;
};
type YtEnrichmentTarget = YtQueueTarget & { placeholderId: string };

let ytGenerationSequence = 0;
const ytItemGeneration = new Map<string, number>();

function nextQueueGeneration(itemId: string): number {
  const token = ++ytGenerationSequence;
  ytItemGeneration.set(itemId, token);
  return token;
}

function queueApi(): QueueApiLike | undefined {
  const queue = (api as unknown as { Queue?: QueueApiLike } | undefined)?.Queue;
  return queue && typeof queue === 'object' ? queue : undefined;
}

function candidatesOf(item: QueueItemSnapshot | undefined): StreamCandidate[] {
  const list = item?.track?.streamCandidates;
  return Array.isArray(list) ? list : [];
}

async function readCurrentQueue(): Promise<{ queue: QueueSnapshot; current: QueueItemSnapshot } | undefined> {
  const queue = queueApi();
  if (!queue || typeof queue.getQueue !== 'function' || typeof queue.getCurrentItem !== 'function') return undefined;
  try {
    const [snapshot, current] = await Promise.all([queue.getQueue(), queue.getCurrentItem()]);
    if (!snapshot || !current || typeof current.id !== 'string') return undefined;
    return { queue: snapshot, current };
  } catch {
    return undefined;
  }
}

function hasQueueItem(queue: QueueSnapshot, id: string): boolean {
  return Array.isArray(queue.items) && queue.items.some((item) => item?.id === id);
}

async function captureYtTarget(triggerId: string): Promise<YtQueueTarget | undefined> {
  const state = await readCurrentQueue();
  if (!state || !hasQueueItem(state.queue, state.current.id)) return undefined;
  const head = candidatesOf(state.current)[0];
  if (!head || head.id !== triggerId || !state.current.track) return undefined;
  return {
    itemId: state.current.id,
    token: nextQueueGeneration(state.current.id),
    headIdAtStart: head.id,
    track: state.current.track,
  };
}

async function captureEnrichmentTarget(chosenId: string): Promise<YtEnrichmentTarget | undefined> {
  const state = await readCurrentQueue();
  if (!state || !hasQueueItem(state.queue, state.current.id)) return undefined;
  const candidates = candidatesOf(state.current);
  const head = candidates[0];
  if (!head || head.id !== chosenId || !state.current.track) return undefined;
  // Already populated with real alternatives: don't search again on every replay.
  if (candidates.some((candidate) => isYtId(candidate.id) && candidate.id !== chosenId)) return undefined;
  const placeholder = [...candidates].reverse().find((candidate) => isYtqId(candidate.id));
  if (!placeholder) return undefined;
  return {
    itemId: state.current.id,
    token: nextQueueGeneration(state.current.id),
    headIdAtStart: head.id,
    placeholderId: placeholder.id,
    track: state.current.track,
  };
}

type YtQueueUpdater = (
  candidates: StreamCandidate[],
  headId: string,
  reorderHeadId: string,
) => StreamCandidate[] | undefined;

async function commitQueueCandidates(target: YtQueueTarget, updater: YtQueueUpdater): Promise<boolean> {
  try {
    if (!pluginEnabled) return false;
    const queue = queueApi();
    if (!queue || typeof queue.updateItemState !== 'function') return false;
    if (typeof queue.getQueue !== 'function' || typeof queue.getCurrentItem !== 'function') return false;
    if (ytItemGeneration.get(target.itemId) !== target.token) return false;
    const [snapshot, current] = await Promise.all([queue.getQueue(), queue.getCurrentItem()]);
    if (ytItemGeneration.get(target.itemId) !== target.token) return false;
    if (!current || current.id !== target.itemId) return false;
    if (!snapshot || !Array.isArray(snapshot.items)) return false;
    const item = snapshot.items.find((entry) => entry?.id === target.itemId);
    if (!item || !item.track) return false;
    const candidates = candidatesOf(item);
    const head = candidates[0];
    if (!head) return false;
    const next = updater(candidates, head.id, target.headIdAtStart);
    if (!next) return false;
    const track: Track = { ...item.track, streamCandidates: next };
    const updateItemState = queue.updateItemState;
    await updateItemState.call(queue, target.itemId, { track });
    return true;
  } catch (e) {
    api.Logger.warn(`JioSaavn queue candidates update failed: ${e}`);
    return false;
  }
}

async function commitChosenYoutube(
  target: YtQueueTarget,
  placeholderId: string,
  chosen: StreamCandidate | ((candidates: StreamCandidate[]) => StreamCandidate),
  alternatives: StreamCandidate[],
): Promise<boolean> {
  return commitQueueCandidates(target, (candidates, headId, reorderHeadId) => {
    const nextPlaceholder = nextYtPlaceholder(placeholderId, candidates);
    if (!nextPlaceholder) return undefined;
    const resolvedChosen = typeof chosen === 'function' ? chosen(candidates) : chosen;
    return mergeYtCandidates(candidates, headId, reorderHeadId, resolvedChosen, alternatives, nextPlaceholder);
  });
}

function cachedYtCandidate(track: Track, videoId: string, stream: Stream): StreamCandidate {
  const id = `${YT}${videoId}`;
  return {
    id,
    title: `${track.title} [YouTube]`,
    durationMs: stream.durationMs ?? track.durationMs,
    failed: false,
    stream,
    lastResolvedAtIso: new Date().toISOString(),
    source: { provider: ID, id, url: `https://www.youtube.com/watch?v=${videoId}` },
  };
}

async function enrichCachedYoutube(
  target: YtEnrichmentTarget,
  chosenId: string,
  track: Track,
  cachedId: string,
): Promise<void> {
  try {
    const results = await youtubeCandidates(track, buildContext(track));
    if (!results.length) return;
    const matchedChosen = results.find((candidate) => candidate.id === chosenId);
    const alternatives = results.filter((candidate) => candidate.id !== chosenId);
    await commitChosenYoutube(target, target.placeholderId, (candidates) => {
      const existing = candidates.find((candidate) => candidate.id === chosenId);
      const base: StreamCandidate = existing ?? {
        id: chosenId,
        title: `${track.title} [YouTube]`,
        failed: false,
        source: { provider: ID, id: chosenId, url: `https://www.youtube.com/watch?v=${cachedId}` },
      };
      const chosen: StreamCandidate = matchedChosen
        ? {
            ...base,
            title: matchedChosen.title,
            durationMs: matchedChosen.durationMs ?? base.durationMs,
            thumbnail: matchedChosen.thumbnail ?? base.thumbnail,
            source: matchedChosen.source,
            failed: false,
            stream: base.stream,
            lastResolvedAtIso: base.lastResolvedAtIso,
          }
        : base;
      return chosen;
    }, alternatives);
  } catch (e) {
    api.Logger.warn(`JioSaavn YouTube alternatives failed: ${e}`);
  }
}

async function resolveYoutube(candidate: StreamCandidate): Promise<Stream> {
  const videoId = candidate.id.slice(YT.length);
  const info = await withTimeout(api.Ytdlp.getStream(
    `https://www.youtube.com/watch?v=${videoId}`,
  ), 60_000, 'YouTube stream resolution');
  if (!info || typeof info.stream_url !== 'string' || !info.stream_url) {
    throw new Error('YouTube stream resolution returned no URL');
  }
  const container = info.container ?? undefined;
  // Googlevideo throttles/403s plain unbounded URLs. A range query keeps the
  // CDN from treating the fetch as an unbounded stream (same trick as NuclearTube).
  const sep = info.stream_url.includes('?') ? '&' : '?';
  const url = /[?&]range=/.test(info.stream_url)
    ? info.stream_url
    : `${info.stream_url}${sep}range=0-99999999999`;
  const kind = (container ?? '').toLowerCase();
  const mimeType = kind.includes('m4a') || kind.includes('mp4')
    ? 'audio/mp4'
    : kind.includes('webm')
      ? 'audio/webm'
      : kind.includes('opus') || kind.includes('ogg')
        ? 'audio/ogg'
        : undefined;
  return {
    url,
    protocol: 'https',
    durationMs: info.duration ? info.duration * 1000 : candidate.durationMs,
    mimeType,
    container,
    codec: info.codec ?? undefined,
    qualityLabel: 'YouTube',
    source: candidate.source,
  };
}

function parseSaavnId(id: string): { enc: string; has320: boolean | null } {
  const parts = id.split('|');
  if (parts.length >= 3) {
    return {
      enc: parts.slice(2).join('|'),
      has320: parts[1] === '1' ? true : parts[1] === '0' ? false : null,
    };
  }
  return { enc: parts.length === 2 ? parts[1] : id, has320: null };
}

function tokenFromUrl(url: unknown): string {
  if (typeof url !== 'string' || !url) return '';
  return url.split(/[?#]/, 1)[0].replace(/\/+$/, '').split('/').pop() ?? '';
}

function resourceToken(value: string): string {
  return /^https?:\/\//i.test(value) ? tokenFromUrl(value) || value : value;
}

function artworkFor(image: unknown, purpose: Artwork['purpose'] = 'cover'): ArtworkSet | undefined {
  if (typeof image !== 'string' || !image) return undefined;
  const coverUrl = image.replace(/-\d+x\d+(?=\.)/, '-500x500');
  const thumbnailUrl = image.replace(/-\d+x\d+(?=\.)/, '-150x150');
  return {
    items: [
      { url: thumbnailUrl, width: 150, height: 150, purpose: 'thumbnail' },
      { url: coverUrl, width: 500, height: 500, purpose },
    ],
  };
}

function refSource(url: unknown, fallback: unknown) {
  return {
    provider: META_ID,
    id: tokenFromUrl(url) || String(fallback ?? ''),
    url: typeof url === 'string' ? url : undefined,
  };
}

function albumRefBase(r: any, title: string, artists: ArtistRef[], url: unknown, fallback: unknown): AlbumRef {
  return { title, artists, artwork: artworkFor(r.image), source: refSource(url, fallback) };
}

function artistCredits(r: SaavnSong): ArtistCredit[] {
  const { primary, featured } = saavnArtists(r);
  return [
    ...primary.map((name) => ({ name: clean(name), roles: ['main'] })),
    ...featured.map((name) => ({ name: clean(name), roles: ['featured'] })),
  ];
}

function artistRefs(r: SaavnSong): ArtistRef[] {
  const { primary, featured } = artistMapLists(r);
  const artists = [...primary, ...featured].filter((artist) => artist?.name);

  if (artists.length) {
    return artists.map((artist) => {
      const url = artist.perma_url ?? undefined;
      const name = clean(artist.name ?? '');
      return {
        name,
        artwork: artworkFor(artist.image, 'avatar'),
        source: {
          provider: META_ID,
          id: tokenFromUrl(url) || String(artist.id ?? name),
          url,
        },
      };
    });
  }

  return artistCredits(r).map(({ name }) => ({
    name,
    source: { provider: META_ID, id: name },
  }));
}

function albumRefFromSong(r: SaavnSong): AlbumRef | undefined {
  const title = clean(r.album ?? r.more_info?.album ?? '');
  if (!title) return undefined;
  // Deliberately no r.id fallback: that is the song id, not the album id.
  return albumRefBase(r, title, artistRefs(r), r.album_url ?? r.more_info?.album_url, r.albumid ?? title);
}

function songToTrack(r: SaavnSong): Track {
  const duration = Number(r.duration ?? r.more_info?.duration);
  const mediaId = saavnMediaId(r);
  return {
    title: clean(r.song ?? r.title ?? ''),
    artists: artistCredits(r),
    album: albumRefFromSong(r),
    durationMs: Number.isFinite(duration) && duration > 0 ? duration * 1000 : undefined,
    artwork: artworkFor(r.image),
    source: {
      provider: META_ID,
      id: mediaId ?? String(r.id ?? ''),
      url: r.perma_url ?? undefined,
    },
  };
}

function songToTrackRef(r: SaavnSong): TrackRef {
  const track = songToTrack(r);
  return {
    title: track.title,
    artists: artistRefs(r),
    durationMs: track.durationMs,
    artwork: track.artwork,
    source: track.source,
  };
}

function albumRefFromResult(r: any): AlbumRef {
  const title = clean(r.title ?? r.name ?? r.album ?? '');
  return albumRefBase(r, title, artistRefs(r), r.perma_url, r.albumid ?? r.id ?? title);
}

function artistRefFromResult(r: any): ArtistRef {
  const name = clean(r.name ?? r.title ?? '');
  return {
    name,
    artwork: artworkFor(r.image, 'avatar'),
    source: refSource(r.perma_url, r.artist_id ?? r.artistid ?? r.id ?? name),
  };
}

function playlistRefFromResult(r: any): PlaylistRef {
  const name = clean(r.listname ?? r.title ?? '');
  const source = refSource(r.perma_url, r.listid ?? r.id ?? name);
  return {
    id: String(r.listid ?? source.id),
    name,
    artwork: artworkFor(r.image),
    source,
  };
}

function parseBio(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  let text = value;
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      text = parsed.map((entry: any) => entry?.text ?? '').filter(Boolean).join('\n\n');
    } else if (typeof parsed === 'string') {
      text = parsed;
    } else if (parsed && typeof parsed.text === 'string') {
      text = parsed.text;
    }
  } catch {
    text = value;
  }
  return clean(text.replace(/<[^>]*>/g, ' ')) || undefined;
}

function releaseDate(album: any): Album['releaseDate'] {
  const date = album.release_date;
  if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { precision: 'day', dateIso: date };
  }
  const year = String(album.year ?? '');
  return /^\d{4}$/.test(year) ? { precision: 'year', dateIso: year } : undefined;
}

const pageCache = new Map<string, { expiresAt: number; data: any }>();
const pageRequests = new Map<string, Promise<any>>();
const PAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_CACHED_PAGES = 128;

async function cachedPage(key: string, fetcher: () => Promise<any>, ttlMs: number = PAGE_CACHE_TTL_MS): Promise<any> {
  const cached = pageCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    // Refresh recency so hot entries survive FIFO eviction.
    pageCache.delete(key);
    pageCache.set(key, cached);
    return cached.data;
  }
  if (cached) pageCache.delete(key);

  const pending = pageRequests.get(key);
  if (pending) {
    return pending;
  }

  let request: Promise<any>;
  request = fetcher().then((data) => {
    // Skip populating the cache if this request was invalidated mid-flight.
    if (pageRequests.get(key) === request) {
      pageCache.set(key, { expiresAt: Date.now() + ttlMs, data });
      if (pageCache.size > MAX_CACHED_PAGES) {
        const oldest = pageCache.keys().next().value;
        if (oldest !== undefined) pageCache.delete(oldest);
      }
    }
    return data;
  }).finally(() => {
    if (pageRequests.get(key) === request) pageRequests.delete(key);
  });
  pageRequests.set(key, request);
  return request;
}

function invalidateCachedPage(key: string) {
  pageCache.delete(key);
  pageRequests.delete(key);
}

function artistPage(artistId: string): Promise<any> {
  const token = resourceToken(artistId);
  return cachedPage(`artist:${token}`, () => saavnCall('webapi.get', {
    token,
    type: 'artist',
    api_version: '4',
    n_song: '20',
    n_album: '20',
    category: 'alphabetical',
    sort_order: 'asc',
    sub_type: '',
    includeMetaTags: '',
  }));
}

function albumPage(albumId: string): Promise<any> {
  const token = resourceToken(albumId);
  return cachedPage(`album:${token}`, () => saavnCall('webapi.get', { token, type: 'album' }));
}

function artistIdentity(artist: any, artistId: string) {
  const url = artist.perma_url ?? artist.urls?.overview ?? undefined;
  return { url, source: refSource(url, artistId) };
}

async function requireArtist(artistId: string): Promise<any> {
  const artist = await artistPage(artistId);
  if (!artist || typeof artist.name !== 'string') {
    throw new Error(`Saavn artist details unavailable: ${artistId}`);
  }
  return artist;
}

// Short-TTL cache for metadata searches: identical queries repeated within
// the window (back/forward navigation, provider re-query, duplicate
// in-flight calls) reuse one request. Rejections are not cached by cachedPage.
function cachedSaavnCall(call: string, params: Record<string, string>): Promise<any> {
  const suffix = Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');
  return cachedPage(`meta:${call}:${suffix}`, () => saavnCall(call, params), 60_000);
}

const metadataProvider: MetadataProvider = {
  id: META_ID,
  kind: 'metadata',
  name: 'JioSaavn',
  streamingProviderId: ID,
  searchCapabilities: ['tracks', 'albums', 'artists', 'playlists'],
  artistMetadataCapabilities: ['artistBio', 'artistTopTracks', 'artistAlbums', 'artistSocialStats'],
  albumMetadataCapabilities: ['albumDetails'],

  async searchTracks({ query, limit }) {
    const results = await searchSaavnSongs(query, clampSearchLimit(limit));
    return results
      .filter((r: any) => r && typeof r === 'object')
      .map(songToTrack);
  },
  async searchAlbums({ query, limit }) {
    const result = await cachedSaavnCall('search.getAlbumResults', {
      q: query,
      n: String(clampSearchLimit(limit)),
      p: '1',
    });
    return (Array.isArray(result.results) ? result.results : [])
      .filter((r: any) => r && typeof r === 'object')
      .map(albumRefFromResult);
  },
  async searchArtists({ query, limit }) {
    const result = await cachedSaavnCall('search.getArtistResults', {
      q: query,
      n: String(clampSearchLimit(limit)),
      p: '1',
    });
    return (Array.isArray(result.results) ? result.results : [])
      .filter((r: any) => r && typeof r === 'object')
      .map(artistRefFromResult);
  },
  async searchPlaylists({ query, limit }) {
    const result = await cachedSaavnCall('search.getPlaylistResults', {
      q: query,
      n: String(clampSearchLimit(limit)),
      p: '1',
    });
    return (Array.isArray(result.results) ? result.results : [])
      .filter((r: any) => r && typeof r === 'object')
      .map(playlistRefFromResult);
  },
  async fetchAlbumDetails(query) {
    let token = resourceToken(query);
    let firstError: unknown;
    let page = await albumPage(token).catch((err) => {
      firstError = err;
      return undefined;
    });

    if (firstError instanceof TransientError) throw firstError;

    if (!Array.isArray(page?.songs)) {
      const result = await saavnCall('search.getAlbumResults', { q: query, n: '1', p: '1' });
      const match = Array.isArray(result.results) ? result.results[0] : undefined;
      if (!match) {
        if (firstError) throw firstError;
        throw new Error(`Saavn album not found: ${query}`);
      }
      token = tokenFromUrl(match.perma_url) || String(match.albumid ?? match.id ?? '');
      if (!token) throw new Error(`Saavn album has no resolvable ID: ${query}`);
      page = await albumPage(token);
    }

    if (!Array.isArray(page?.songs)) throw new Error(`Saavn album details unavailable: ${query}`);
    const reference = albumRefFromResult(page);
    return {
      ...reference,
      source: { provider: META_ID, id: token, url: page.perma_url ?? reference.source.url },
      artists: artistCredits(page),
      tracks: page.songs.filter((s: any) => s && typeof s === 'object').map(songToTrackRef),
      releaseDate: releaseDate(page),
    };
  },
  async fetchArtistBio(artistId): Promise<ArtistBio> {
    const artist = await requireArtist(artistId);
    const { source } = artistIdentity(artist, artistId);
    return {
      name: clean(artist.name),
      bio: parseBio(artist.bio),
      artwork: artworkFor(artist.image, 'avatar'),
      source,
    };
  },
  async fetchArtistSocialStats(artistId): Promise<ArtistSocialStats> {
    const artist = await requireArtist(artistId);
    const followers = Number(artist.follower_count);
    const { source } = artistIdentity(artist, artistId);
    return {
      name: clean(artist.name),
      artwork: artworkFor(artist.image, 'avatar'),
      followersCount: Number.isFinite(followers) ? followers : undefined,
      source,
    };
  },
  async fetchArtistTopTracks(artistId): Promise<TrackRef[]> {
    const artist = await requireArtist(artistId);
    return (Array.isArray(artist.topSongs) ? artist.topSongs : [])
      .filter((s: any) => s && typeof s === 'object')
      .map(songToTrackRef);
  },
  async fetchArtistAlbums(artistId): Promise<AlbumRef[]> {
    const artist = await requireArtist(artistId);
    return (Array.isArray(artist.topAlbums) ? artist.topAlbums : [])
      .filter((r: any) => r && typeof r === 'object')
      .map(albumRefFromResult);
  },
};

// ---------- lyrics ----------
const LYRICS_ID = 'jiosaavn-lyrics';

function htmlToLines(html: string): string[] {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .split('\n')
    .map((line) => clean(line));
}

function plainLyricsFromHtml(html: string): Lyrics | undefined {
  const sections: LyricsSection<LyricsLine<LyricsSegment>>[] = [];
  let current: LyricsLine<LyricsSegment>[] = [];
  for (const line of htmlToLines(html)) {
    if (!line) {
      if (current.length) {
        sections.push({ lines: current });
        current = [];
      }
      continue;
    }
    current.push({ segments: [{ text: line }] });
  }
  if (current.length) sections.push({ lines: current });
  return sections.length ? { type: 'plain', metadata: {}, sections } : undefined;
}

async function fetchLyricsById(songId: string): Promise<Lyrics | undefined> {
  try {
    return await cachedPage(`lyrics:${songId}`, async () => {
        const j = await saavnCall('lyrics.getLyrics', { lyrics_id: songId });
        if (typeof j?.lyrics !== 'string' || !j.lyrics.trim()) return undefined;
        if (j.lyrics_copyright) api.Logger.info(`Lyrics © ${j.lyrics_copyright}`);
        const lyrics = plainLyricsFromHtml(j.lyrics);
        return lyrics;
      });
    } catch (e) {
      api.Logger.warn(`Saavn lyrics failed for ${songId}: ${e}`);
      return undefined;
    }
}

function pairedSaavnSongId(track: Track): string | undefined {
  const { provider, id } = track.source;
  if (!id || id.startsWith(YT) || id.startsWith(YTQ)) return undefined;
  if (provider === ID) return id.includes('|') ? id.split('|')[0] : undefined;
  if (provider === META_ID) return id.includes('|') ? id.split('|')[0] : id;
  return undefined;
}

function resultHasLyrics(r: SaavnSong): boolean {
  const raw = r?.has_lyrics ?? r?.more_info?.has_lyrics;
  const value = String(raw).toLowerCase();
  return value === 'true' || value === '1';
}

const lyricsProvider: LyricsProvider = {
  id: LYRICS_ID,
  kind: 'lyrics',
  name: 'JioSaavn',

  async getLyrics(track: Track) {
    if (!lyricsEnabled) return undefined;
    const songId = pairedSaavnSongId(track);
    if (songId) {
      return fetchLyricsById(songId);
    }

    // Foreign track: search, reuse the strict evaluator, prefer hits with lyrics.
    const ctx = buildContext(track);
    const artist = ctx.artistNames.filter(Boolean).join(', ');
    let results: any[];
    try {
      results = await searchSaavnSongs(`${clean(track.title)} ${artist}`, 8);
    } catch (e) {
      api.Logger.warn(`Saavn lyrics search failed: ${e}`);
      return undefined;
    }
    let ranked: Array<{ r: any; ok: boolean; has: boolean; titleOk: boolean; score: number }>;
    try {
      ranked = results
        .filter((r: any) => r && typeof r === 'object')
        .map((r: any) => {
          const c = candFromSaavnResult(r);
          const { ev, score } = evaluate(ctx, c);
          return {
            r,
            ok: ev.finalDecision === 'accept',
            has: resultHasLyrics(r),
            titleOk: titleMatch(ctx, c.title),
            score,
          };
        })
        .sort((a, b) => b.score - a.score);
    } catch (e) {
      api.Logger.warn(`Saavn lyrics matching failed: ${e}`);
      return undefined;
    }
    // Lyrics are best-effort: prefer confident matches, then fall back to any
    // title-matching candidate rather than failing hard on strict guards.
    const ordered = [
      ...ranked.filter((h) => h.ok && h.has),
      ...ranked.filter((h) => h.ok && !h.has),
      ...ranked.filter((h) => !h.ok && h.titleOk && h.has),
      ...ranked.filter((h) => !h.ok && h.titleOk && !h.has),
    ];
    // Bounded attempts: tiers above already prioritized the likeliest hits.
    for (const hit of ordered.slice(0, 4)) {
      const songId = hit.r.id ? String(hit.r.id) : '';
      if (!songId) continue;
      const lyrics = await fetchLyricsById(songId);
      if (lyrics) return lyrics;
    }
    return undefined;
  },
};

// ---------- playlist import ----------
const PLAYLIST_ID = 'jiosaavn-playlists';
const PLAYLIST_PAGE_SIZE = 50;
const SAAVN_PLAYLIST_RE = /^https?:\/\/(?:www\.)?(?:jio)?saavn\.com\/(?:s\/playlist|featured)\/[^/?#]+\/[^/?#]+/i;

function playlistPage(token: string, page: number): Promise<any> {
  return cachedPage(`playlist:${token}:${page}`, () => saavnCall('webapi.get', {
    token,
    type: 'playlist',
    p: String(page),
    n: String(PLAYLIST_PAGE_SIZE),
  }));
}

async function fetchSaavnPlaylist(url: string): Promise<Playlist> {
  const token = tokenFromUrl(url);
  if (!token) throw new Error(`Not a JioSaavn playlist URL: ${url}`);

  const first = await playlistPage(token, 1);
  const firstSongs: any[] = Array.isArray(first?.songs) ? first.songs : [];
  if (!first || (!first.listname && !firstSongs.length)) {
    throw new Error(`JioSaavn playlist unavailable: ${token}`);
  }

  const songs: any[] = [...firstSongs];
  const total = Number(first.list_count);
  const count = Number.isFinite(total) && total > 0 ? total : songs.length;
  const pageCount = Math.min(200, Math.max(1, Math.ceil(count / PLAYLIST_PAGE_SIZE)));

  // Fetch remaining pages in small concurrent batches (large playlists can be 750+ tracks).
  // list_count is only a hint: stop at the first batch that yields no songs so
  // a corrupt/huge count cannot loop forever, and skip individual page
  // failures instead of losing the whole import.
  for (let start = 2; start <= pageCount; start += 4) {
    const batch: Promise<any>[] = [];
    for (let p = start; p < Math.min(start + 4, pageCount + 1); p++) {
      batch.push(playlistPage(token, p));
    }
    const settled = await Promise.allSettled(batch);
    let newSongs = 0;
    for (const outcome of settled) {
      if (outcome.status === 'rejected') {
        api.Logger.warn(`JioSaavn playlist page failed (${token} p.${start}): ${outcome.reason}`);
        continue;
      }
      if (Array.isArray(outcome.value?.songs)) {
        songs.push(...outcome.value.songs);
        newSongs += outcome.value.songs.length;
      }
    }
    if (newSongs === 0 || songs.length >= count) break;
  }

  const now = new Date().toISOString();
  const originUrl = typeof first.perma_url === 'string' && first.perma_url ? first.perma_url : url;
  const items: PlaylistItem[] = [];
  songs
    .filter((s) => s?.id && typeof s === 'object')
    .forEach((s, i) => {
      try {
        items.push({ id: `${token}:${s.id}:${i}`, track: songToTrack(s), addedAtIso: now });
      } catch {
        // Skip a malformed song instead of failing the whole import.
      }
    });
  return {
    id: token,
    name: clean(first.listname ?? first.title ?? 'JioSaavn playlist'),
    artwork: artworkFor(first.image),
    createdAtIso: now,
    lastModifiedIso: now,
    origin: { provider: META_ID, id: token, url: originUrl },
    isReadOnly: true,
    items,
  };
}

const playlistProvider: PlaylistProvider = {
  id: PLAYLIST_ID,
  kind: 'playlists',
  name: 'JioSaavn',
  matchesUrl: (url) => SAAVN_PLAYLIST_RE.test(url.trim()),
  fetchPlaylistByUrl: (url) => fetchSaavnPlaylist(url.trim()),
};

// ---------- dashboard & discovery ----------
const DASHBOARD_ID = 'jiosaavn-dashboard';
const DISCOVERY_ID = 'jiosaavn-discovery';
const STATION_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

let dashboardDiscoveryEnabled = false;
let discoveryProvidersRegistered = false;

function normalizeEnabled(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  // Tolerate legacy values ('indian'/'international'/'on') from earlier settings.
  return value === 'indian' || value === 'international' || value === 'on';
}

function objectValues(value: any): any[] {
  if (Array.isArray(value)) return [...value];
  return value && typeof value === 'object' ? Object.values(value) : [];
}

function isPlayableSaavnTrack(track: Track): boolean {
  return track?.source?.provider === META_ID
    && typeof track.source.id === 'string'
    && track.source.id.includes('|');
}

// ---------- dashboard ----------
// The dashboard mirrors Saavn's own charts/playlists/artists/albums with no
// language filtering: the catalog is Hindi/regional-first, so it is shown as-is.
async function dashboardTopTracks(): Promise<Track[]> {
  const charts = await cachedPage('dashboard:charts', () => saavnCall('content.getCharts'));
  const list = objectValues(charts).filter((c: any) => c && (c.perma_url || c.listid));
  if (!list.length) return [];
  const chart = list[0];
  const token = tokenFromUrl(chart.perma_url) || String(chart.listid ?? '');
  if (!token) return [];
  const page = await playlistPage(token, 1);
  const tracks = objectValues(page?.songs)
    .filter((s: any) => s && typeof s === 'object')
    .map(songToTrack)
    .filter(isPlayableSaavnTrack)
    .slice(0, 50);
  return tracks;
}

async function dashboardEditorialPlaylists(): Promise<PlaylistRef[]> {
  const res = await cachedPage('dashboard:playlists', () => saavnCall('content.getFeaturedPlaylists', {
    p: '1',
    n: '20',
    fetch_from_serialized_files: 'true',
  }));
  return objectValues(res?.data)
    .filter((p: any) => p && (p.listid || p.perma_url))
    .map(playlistRefFromResult);
}

async function dashboardTopArtists(): Promise<ArtistRef[]> {
  const res = await cachedPage('dashboard:topArtists', () => saavnCall('social.getTopArtists', { p: '1', n: '20' }));
  return objectValues(res?.top_artists)
    .filter((artist: any) => artist && (artist.name || artist.title))
    .map(artistRefFromResult);
}

function albumRefFromNewRelease(r: any): AlbumRef {
  const title = clean(r.title ?? r.name ?? '');
  const music = Array.isArray(r?.Artist?.music) ? r.Artist.music : [];
  const musicArtists: ArtistRef[] = music
    .filter((a: any) => a?.name)
    .map((a: any) => ({
      name: clean(a.name),
      source: { provider: META_ID, id: String(a.id ?? a.name) },
    }));
  const artists = musicArtists.length ? musicArtists : artistRefs(r);
  return albumRefBase(r, title, artists, r.perma_url, r.albumid ?? r.id ?? title);
}

async function dashboardNewReleases(): Promise<AlbumRef[]> {
  const res = await cachedPage('dashboard:newReleases', () => saavnCall('content.getAlbums', { p: '1', n: '20' }));
  const items = objectValues(res?.data).filter((a: any) =>
    a && (a.albumid || a.perma_url) && (a.title || a.name));
  return items.map(albumRefFromNewRelease);
}

const dashboardProvider: DashboardProvider = {
  id: DASHBOARD_ID,
  kind: 'dashboard',
  name: 'JioSaavn',
  metadataProviderId: META_ID,
  capabilities: ['topTracks', 'editorialPlaylists', 'topArtists', 'newReleases'],
  fetchTopTracks: dashboardTopTracks,
  fetchEditorialPlaylists: dashboardEditorialPlaylists,
  fetchTopArtists: dashboardTopArtists,
  fetchNewReleases: dashboardNewReleases,
};

// ---------- discovery ----------
function trackKeys(track: Track): string[] {
  const title = normTitle(track?.title ?? '');
  if (!title) return [];
  const artists = (Array.isArray(track?.artists) ? track.artists : []).map((a) => artistNorm(a?.name ?? '')).filter(Boolean);
  return (artists.length ? artists : ['']).map((artist) => `${artist}|${title}`);
}

function contextSeedArtists(context: Track[], max: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = (context?.length ?? 0) - 1; i >= 0 && out.length < max; i--) {
    const artist = clean(context[i]?.artists?.[0]?.name ?? '');
    const key = artistNorm(artist);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(artist);
  }
  return out;
}

function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function stationSongs(res: any): any[] {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return [];
  return Object.entries(res)
    .filter(([key]) => key !== 'stationid')
    .map(([, value]) => (value && typeof value === 'object' ? (value as any).song : undefined))
    .filter((song) => song && typeof song === 'object');
}

function songsToTracks(songs: any[]): Track[] {
  const out: Track[] = [];
  for (const song of songs) {
    let track: Track;
    try {
      track = songToTrack(song);
    } catch {
      continue;
    }
    if (!track.title || !isPlayableSaavnTrack(track)) continue;
    out.push(track);
  }
  return out;
}

// Cross-artist sources, both read from artist.getArtistPageDetails: Saavn's own
// similar-artist list and the editorial playlists attached to the seed artist.
const ARTIST_CACHE_TTL_MS = 30 * 60 * 1000;

function artistDetails(id: string): Promise<any> {
  return cachedPage(`discovery:artist:${id}`, () =>
    saavnCall('artist.getArtistPageDetails', { artistId: id, api_version: '4' }), ARTIST_CACHE_TTL_MS);
}

function resolveArtistId(name: string): Promise<string | undefined> {
  return cachedPage(`discovery:artistId:${artistNorm(name)}`, async () => {
    const res = await saavnCall('search.getArtistResults', { q: clean(name), n: '5', p: '1' });
    const want = artistNorm(name);
    const results = Array.isArray(res?.results) ? res.results : [];
    // Verify the name: the first hit can be a tribute/cover act.
    const hit = results.find((r: any) => {
      const got = artistNorm(r?.name ?? r?.title ?? '');
      return !!got && (got === want || got.includes(want) || want.includes(got));
    });
    return hit?.id ? String(hit.id) : undefined;
  }, ARTIST_CACHE_TTL_MS);
}

async function crossArtistLists<T>(
  seed: string,
  take: number,
  pick: (details: any) => T[],
  load: (item: T) => Promise<Track[]>,
): Promise<Track[]> {
  const id = await resolveArtistId(seed);
  if (!id) return [];
  const details = await artistDetails(id);
  const chosen = shuffle(pick(details)).slice(0, take);
  const lists = await Promise.all(chosen.map((item) => load(item).catch(() => [] as Track[])));
  return interleave(lists);
}

// Top songs of the artists Saavn lists as similar to the seed.
async function similarArtistTracks(seed: string): Promise<Track[]> {
  try {
    return await crossArtistLists(
      seed,
      3,
      (details) => (Array.isArray(details?.similarArtists) ? details.similarArtists : [])
        .filter((a: any) => a?.id && a?.name && artistNorm(a.name) !== artistNorm(seed)),
      async (a: any) => songsToTracks(objectValues((await artistDetails(String(a.id)).catch(() => undefined))?.topSongs)).slice(0, 5),
    );
  } catch (e) {
    api.Logger.warn(`JioSaavn similar artists failed for ${seed}: ${e}`);
    return [];
  }
}

// Songs from the editorial playlists Saavn attaches to the seed artist.
async function seedEditorialTracks(seed: string): Promise<Track[]> {
  try {
    return await crossArtistLists(
      seed,
      2,
      (details) => (Array.isArray(details?.featured_artist_playlist) ? details.featured_artist_playlist : [])
        .filter((p: any) => p?.perma_url),
      async (p: any) => songsToTracks(objectValues((await playlistPage(tokenFromUrl(p.perma_url), 1).catch(() => undefined))?.songs)),
    );
  } catch (e) {
    api.Logger.warn(`JioSaavn editorial playlists failed for ${seed}: ${e}`);
    return [];
  }
}

async function artistStationTracks(artist: string, k: number): Promise<Track[]> {
  try {
    const cacheKey = `discovery:station:${artistNorm(artist)}`;
    const createStationId = async () => {
      const res = await saavnCall('webradio.createArtistStation', { query: artist, name: artist });
      const id = typeof res?.stationid === 'string' ? res.stationid : '';
      if (!id) throw new Error('no station id');
      return id;
    };
    const fetchTracks = async (stationId: string) =>
      songsToTracks(stationSongs(await saavnCall('webradio.getSong', { stationid: stationId, k: String(k), next: '0' })));
    let stationId = await cachedPage(cacheKey, createStationId, STATION_CACHE_TTL_MS);
    try {
      const tracks = await fetchTracks(stationId);
      if (tracks.length) return tracks;
    } catch {
      // Fall through: a cached station id may have expired server-side.
    }
    invalidateCachedPage(cacheKey);
    stationId = await cachedPage(cacheKey, createStationId, STATION_CACHE_TTL_MS);
    return fetchTracks(stationId);
  } catch (e) {
    api.Logger.warn(`JioSaavn artist station failed for ${artist}: ${e}`);
    return [];
  }
}

async function featuredStationTracks(k: number): Promise<Track[]> {
  try {
    const stations = await cachedPage('discovery:featuredStations', async () => {
      const res = await saavnCall('webradio.getFeaturedStations');
      return objectValues(res).filter((s: any) => s && typeof s.name === 'string' && s.name);
    }, STATION_CACHE_TTL_MS);
    if (!stations.length) return [];
    for (let attempt = 0; attempt < 3; attempt++) {
      const station = stations[Math.floor(Math.random() * stations.length)];
      const language = String(station.language ?? 'hindi');
      try {
        const create = await saavnCall('webradio.createFeaturedStation', { name: station.name, language });
        const stationId = typeof create?.stationid === 'string' ? create.stationid : '';
        if (!stationId) continue;
        const res = await saavnCall('webradio.getSong', { stationid: stationId, k: String(k), next: '0' });
        const tracks = songsToTracks(stationSongs(res));
        if (tracks.length) return tracks;
      } catch (e) {
        api.Logger.warn(`JioSaavn featured station failed (${station.name}): ${e}`);
      }
    }
  } catch (e) {
    api.Logger.warn(`JioSaavn featured stations failed: ${e}`);
  }
  return [];
}

function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  const max = lists.reduce((m, list) => Math.max(m, list.length), 0);
  for (let i = 0; i < max; i++) {
    for (const list of lists) {
      if (i < list.length) out.push(list[i]);
    }
  }
  return out;
}

const discoveryProvider: DiscoveryProvider = {
  id: DISCOVERY_ID,
  kind: 'discovery',
  name: 'JioSaavn',

  async getRecommendations(context, options) {
    const limit = Math.max(1, Math.min(50, Math.floor(Number(options?.limit) || 10)));
    const varietyRaw = Number(options?.variety);
    const variety = Number.isFinite(varietyRaw) ? Math.max(0, Math.min(1, varietyRaw)) : 0.5;
    // variety 0..1 maps to 2..6 seed artists from the most recent context tracks.
    const seedCount = Math.max(2, Math.min(6, Math.round(2 + variety * 4)));
    const tracks = Array.isArray(context) ? context : [];
    const seeds = contextSeedArtists(tracks, seedCount);

    const seen = new Set<string>();
    for (const track of tracks) trackKeys(track).forEach((key) => seen.add(key));
    // Don't inject remix/lofi/cover/etc. versions unless the queue already has one.
    const ctxLabels = new Set(tracks.flatMap((t) => [...variantLabels(`${t.title} ${t.album?.title ?? ''}`)]));
    const picked: Track[] = [];
    const absorb = (candidates: Track[]) => {
      for (const track of candidates) {
        if (!track?.title || !isPlayableSaavnTrack(track)) continue;
        const labels = variantLabels(`${track.title} ${track.album?.title ?? ''}`);
        if ([...labels].some((label) => !ctxLabels.has(label))) continue;
        const keys = trackKeys(track);
        if (!keys.length || keys.some((key) => seen.has(key))) continue;
        keys.forEach((key) => seen.add(key));
        picked.push(track);
      }
    };

    // 1. Cross-artist sources first: similar artists' top songs, then the seed
    // artists' editorial playlists. Tracks by any seed artist are dropped so the
    // queue does not just repeat the artists already in it.
    if (seeds.length) {
      const seedKeys = new Set(seeds.map((seed) => artistNorm(seed)).filter(Boolean));
      const primary = await Promise.all([
        ...seeds.slice(0, 3).map((seed) => similarArtistTracks(seed)),
        ...seeds.slice(0, 2).map((seed) => seedEditorialTracks(seed)),
      ]);
      absorb(primary.flat().filter((track) =>
        !(track.artists ?? []).some((a) => seedKeys.has(artistNorm(a?.name ?? '')))));
    }
    // 2. Filler when the cross-artist pool is thin: artist stations, interleaved
    // so one artist cannot dominate.
    if (seeds.length && picked.length < limit) {
      const k = Math.max(10, Math.min(20, limit * 2));
      const lists = await Promise.all(seeds.map((seed) => artistStationTracks(seed, k)));
      absorb(interleave(lists.map((list) => shuffle(list))));
    }
    // 3. Fallback (or empty context): a random featured station.
    if (picked.length < limit) {
      absorb(await featuredStationTracks(Math.max(10, Math.min(20, limit * 2))));
    }
    return picked.slice(0, limit);
  },
};

function syncLyricsProvider() {
  if (!api) return;
  if (lyricsEnabled && !lyricsRegistered) {
    api.Providers.register(lyricsProvider);
    lyricsRegistered = true;
    api.Logger.info('JioSaavn lyrics enabled');
  } else if (!lyricsEnabled && lyricsRegistered) {
    api.Providers.unregister(LYRICS_ID);
    lyricsRegistered = false;
    api.Logger.info('JioSaavn lyrics disabled');
  }
}

function syncDiscoveryProviders() {
  if (!api) return;
  const shouldRegister = dashboardDiscoveryEnabled;
  if (shouldRegister && !discoveryProvidersRegistered) {
    api.Providers.register(dashboardProvider);
    api.Providers.register(discoveryProvider);
    discoveryProvidersRegistered = true;
    api.Logger.info('JioSaavn dashboard/discovery enabled');
  } else if (!shouldRegister && discoveryProvidersRegistered) {
    api.Providers.unregister(DASHBOARD_ID);
    api.Providers.unregister(DISCOVERY_ID);
    discoveryProvidersRegistered = false;
    api.Logger.info('JioSaavn dashboard/discovery disabled');
  }
}

const provider: StreamingProvider = {
  id: ID,
  kind: 'streaming',
  name: 'JioSaavn',

  async searchForTrackV2(track: Track) {
    // Only compound metadata ids (songId|bitrateHas320|enc) carry an encrypted media URL.
    // Bare metadata ids (e.g. imported songs without an encrypted URL) must search/fall back.
    if (isPlayableSaavnTrack(track)) {
      const { enc } = parseSaavnId(track.source.id);
      if (enc) {
        const candidate: StreamCandidate = {
          id: track.source.id,
          title: track.title,
          durationMs: track.durationMs,
          thumbnail: track.artwork?.items?.[0]?.url,
          failed: false,
          source: { provider: ID, id: track.source.id, url: track.source.url },
        };
        return api.Ytdlp.available
          ? [candidate, youtubePlaceholder(track, buildContext(track))]
          : [candidate];
      }
    }

    const ctx = buildContext(track);
    const saavn = await saavnCandidates(track, ctx).catch((e) => {
      api.Logger.warn(`JioSaavn search failed: ${e}`);
      return [] as StreamCandidate[];
    });

    if (!api.Ytdlp.available) {
      api.Logger.warn('YouTube fallback unavailable: yt-dlp host is not available');
      return saavn;
    }
    return [...saavn, youtubePlaceholder(track, ctx)];
  },

  async getStreamUrlV2(candidate: StreamCandidate): Promise<Stream> {
    if (candidate.id.startsWith(YTQ)) {
      if (!api.Ytdlp.available) throw new Error('yt-dlp host not available');
      const track = trackFromYtQuery(candidate.id);
      const target = await captureYtTarget(candidate.id);
      const cachedId = peekYtSource(track);
      if (cachedId) {
        try {
          const chosenId = `${YT}${cachedId}`;
          const stream = await resolveYoutube({
            id: chosenId,
            title: 'YouTube',
            failed: false,
            source: {
              provider: ID,
              id: chosenId,
              url: `https://www.youtube.com/watch?v=${cachedId}`,
            },
          });
          rememberYtSource(track, cachedId);
          if (target) {
            const placed = await commitChosenYoutube(target, candidate.id, (candidates) => {
              const existing = candidates.find((entry) => entry.id === chosenId);
              const fallback = cachedYtCandidate(track, cachedId, stream);
              const chosen: StreamCandidate = existing
                ? {
                    ...existing,
                    stream,
                    lastResolvedAtIso: fallback.lastResolvedAtIso,
                    failed: false,
                  }
                : fallback;
              return chosen;
            }, []);
            if (placed) {
              const enrichment = await captureEnrichmentTarget(chosenId);
              if (enrichment) {
                void enrichCachedYoutube(enrichment, chosenId, track, cachedId);
              }
            }
          }
          return stream;
        } catch (e) {
          if (e instanceof TimeoutError) throw e;
          api.Logger.warn(`Cached YouTube source ${cachedId} failed (${e}); retrying search`);
          forgetYtSource(track);
        }
      }
      const results = await youtubeCandidates(track, buildContext(track));
      const [best, ...alternatives] = results;
      if (!best) throw new Error('No matching YouTube result');
      const stream = await resolveYoutube(best);
      rememberYtSource(track, best.id.slice(YT.length));
      if (target) {
        const chosen: StreamCandidate = {
          ...best,
          stream,
          lastResolvedAtIso: new Date().toISOString(),
          failed: false,
        };
        await commitChosenYoutube(target, candidate.id, chosen, alternatives);
      }
      return stream;
    }

    // Keep resolving persisted YouTube candidates created before lazy fallback.
    if (candidate.id.startsWith(YT)) {
      if (!api.Ytdlp.available) throw new Error('yt-dlp host not available');
      const target = await captureYtTarget(candidate.id);
      const stream = await resolveYoutube(candidate);
      if (target) rememberYtSource(target.track, candidate.id.slice(YT.length), 'manual');
      return stream;
    }

    const { enc, has320 } = parseSaavnId(candidate.id);
    if (!enc) throw new Error('Saavn candidate has no encrypted media URL');

    const deadUntil = deadSaavnCandidates.get(candidate.id);
    if (deadUntil && deadUntil > Date.now()) {
      throw new Error('Saavn resolvers exhausted; advancing to next candidate');
    }
    if (deadUntil) deadSaavnCandidates.delete(candidate.id);

    // Unsigned on purpose: signed URLs expire too fast for Nuclear's stream cache.
    for (const [param, kbps] of qualityLadder()) {
      if (kbps === 320 && has320 === false) continue;
      try {
        const { auth_url } = await authToken(enc, param);
        if (!auth_url) continue;
        const pathname = new URL(auth_url).pathname;
        // Label by the file actually returned (…_320/_160/_96.mp4): Saavn may
        // clamp a rung down to a lower tier than the one requested.
        const actualKbps = Number(/_(\d+)\.mp4$/.exec(pathname)?.[1]) || kbps;
        return {
          url: `https://aac.saavncdn.com${pathname}`,
          protocol: 'https',
          codec: 'mp4a.40.2',
          bitrateKbps: actualKbps,
          qualityLabel: `${actualKbps}kbps`,
          durationMs: candidate.durationMs,
          source: candidate.source,
        };
      } catch (e) {
        api.Logger.warn(`Saavn resolve ${kbps} failed: ${e}`);
        // Timeouts abort the ladder (same endpoint will likely hang again);
        // other transient failures (5xx/network) try the next rung;
        // definitive failures (4xx, invalid payload) break to candidate
        // advancement without wasting the remaining rungs.
        if (e instanceof TimeoutError) throw e;
        if (!(e instanceof TransientError)) break;
      }
    }

    deadSaavnCandidates.set(candidate.id, Date.now() + 10_000);
    if (deadSaavnCandidates.size > 256) {
      const oldest = deadSaavnCandidates.keys().next().value;
      if (oldest !== undefined) deadSaavnCandidates.delete(oldest);
    }
    throw new Error('Saavn resolvers exhausted; advancing to next candidate');
  },

  // V1 compatibility shims.
  async searchForTrack(artist: string, title: string) {
    return provider.searchForTrackV2!({
      title,
      artists: [{ name: artist, roles: [] }],
      source: { provider: ID, id: title },
    });
  },
  async getStreamUrl(candidateId: string) {
    return provider.getStreamUrlV2!({
      id: candidateId,
      title: candidateId,
      failed: false,
      source: { provider: ID, id: candidateId },
    });
  },
};

const plugin: NuclearPlugin = {
  async onLoad(a: NuclearPluginAPI) {
    await a.Settings.register([
      {
        id: 'quality',
        title: 'Preferred streaming quality',
        category: 'JioSaavn',
        kind: 'enum',
        options: [
          { value: '320', label: '320 kbps' },
          { value: '160', label: '160 kbps' },
          { value: '96', label: '96 kbps' },
        ],
        default: '320',
        widget: { type: 'select' },
      },
      {
        id: 'dashboardDiscovery',
        title: 'Dashboard & discovery',
        description: 'Show JioSaavn charts, playlists, artists and albums on the dashboard, and add JioSaavn tracks to queue discovery. Mainly focuses on Hindi and Indian tracks.',
        category: 'JioSaavn',
        kind: 'boolean',
        default: false,
        widget: { type: 'toggle' },
      },
      {
        id: 'lyrics',
        title: 'Lyrics',
        description: 'Default off to cut unnecessary process',
        category: 'JioSaavn',
        kind: 'boolean',
        default: false,
        widget: { type: 'toggle' },
      },
    ]);
  },
  async onEnable(a: NuclearPluginAPI) {
    if (enabling || pluginEnabled) return;
    enabling = true;
    const generation = enableGeneration;
    try {
      settingUnsubs.splice(0).forEach((unsubscribe) => unsubscribe());
      api = a;
      const [quality, enabled, lyrics] = await Promise.all([
        a.Settings.get<string>('quality'),
        a.Settings.get<boolean>('dashboardDiscovery'),
        a.Settings.get<boolean>('lyrics'),
      ]);
      if (generation !== enableGeneration) return;
      preferredQuality = normalizeQuality(quality);
      dashboardDiscoveryEnabled = normalizeEnabled(enabled);
      lyricsEnabled = lyrics === true;
      // Safe to reset without unregistering: the provider registry overwrites
      // by id, and onDisable unregisters both dashboard/discovery ids.
      discoveryProvidersRegistered = false;
      settingUnsubs.push(
        a.Settings.subscribe<string>('quality', (value) => {
          preferredQuality = normalizeQuality(value);
        }),
        a.Settings.subscribe<boolean>('dashboardDiscovery', (value) => {
          dashboardDiscoveryEnabled = normalizeEnabled(value);
          syncDiscoveryProviders();
        }),
        a.Settings.subscribe<boolean>('lyrics', (value) => {
          lyricsEnabled = value === true;
          syncLyricsProvider();
        }),
      );
      a.Providers.register(provider);
      a.Providers.register(metadataProvider);
      a.Providers.register(playlistProvider);
      syncDiscoveryProviders();
      syncLyricsProvider();
      pluginEnabled = true;
    } finally {
      enabling = false;
    }
  },
  onDisable(a: NuclearPluginAPI) {
    enableGeneration++;
    pluginEnabled = false;
    lyricsEnabled = false;
    a.Providers.unregister(ID);
    a.Providers.unregister(META_ID);
    a.Providers.unregister(LYRICS_ID);
    a.Providers.unregister(PLAYLIST_ID);
    a.Providers.unregister(DASHBOARD_ID);
    a.Providers.unregister(DISCOVERY_ID);
    discoveryProvidersRegistered = false;
    lyricsRegistered = false;
    settingUnsubs.splice(0).forEach((unsubscribe) => unsubscribe());
    ytItemGeneration.clear();
  },
};

export default plugin;
