// Supabase Edge Function: crawl-proxy
//
// Server-side crawling proxy (CORS bypass) for the Flutter web app.
// Zero external imports so the dashboard bundler never fetches a module and
// can never time out. Parses RSS/Atom inline. (Postgres caching was removed to
// keep this dependency-free; feeds are fetched live.)
//
// Request body (POST, JSON):
//   { "mode": "feed",    "url": "<rss/atom feed url>" }
//   { "mode": "article", "url": "<article url>" }
//
// Deploy with "Verify JWT" OFF (called from the browser).

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'content-type': 'application/json' },
  });
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Fetch HTML/XML with a browser UA. Transient upstream failures (429 rate
// limit, 5xx — Google News RSS in particular hands out sporadic 503s to
// datacenter IPs) are retried with exponential backoff + jitter rather than
// failing the whole feed load on the first hiccup.
async function fetchText(url: string): Promise<string> {
  const delays = [400, 1100, 2500]; // ms before attempts 2, 3, 4
  let lastErr = '';
  for (let attempt = 0; attempt <= delays.length; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: {
          'User-Agent': BROWSER_UA,
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'en-US,en;q=0.9,ko;q=0.8',
        },
      });
    } catch (e) {
      lastErr = `network error for ${url}: ${e}`;
      if (attempt < delays.length) {
        await sleep(delays[attempt] + Math.floor(Math.random() * 300));
        continue;
      }
      throw new Error(lastErr);
    }
    if (res.ok) return await res.text();
    lastErr = `Upstream ${res.status} for ${url}`;
    // Only retry transient statuses; a 4xx (other than 429) won't change.
    const transient = res.status === 429 || res.status >= 500;
    if (transient && attempt < delays.length) {
      await res.body?.cancel().catch(() => {});
      await sleep(delays[attempt] + Math.floor(Math.random() * 300));
      continue;
    }
    throw new Error(lastErr);
  }
  throw new Error(lastErr || `Upstream fetch failed for ${url}`);
}

function firstTag(block: string, name: string): string {
  const m = block.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'));
  return m ? m[1] : '';
}

function attrOf(block: string, tag: string, attr: string): string | null {
  const m = block.match(new RegExp(`<${tag}\\b[^>]*\\b${attr}=["']([^"']+)["']`, 'i'));
  return m ? m[1] : null;
}

function stripCdata(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').trim();
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&#x2F;/gi, '/');
}

function stripHtml(input: string): string {
  return decodeEntities(input.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function toIso(d: string): string | null {
  const t = new Date(d.trim());
  return d && !isNaN(t.getTime()) ? t.toISOString() : null;
}

function parseFeed(xml: string) {
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  const blocks =
    xml.match(isAtom ? /<entry[\s\S]*?<\/entry>/gi : /<item[\s\S]*?<\/item>/gi) ?? [];

  const articles = [];
  for (const b of blocks) {
    const title = decodeEntities(stripCdata(firstTag(b, 'title')));
    const link = isAtom
      ? (attrOf(b, 'link', 'href') ?? '')
      : (decodeEntities(stripCdata(firstTag(b, 'link'))) ||
         decodeEntities(stripCdata(firstTag(b, 'guid'))));
    if (!link) continue;

    const rawDesc =
      firstTag(b, isAtom ? 'summary' : 'description') || firstTag(b, 'content');
    const date =
      firstTag(b, isAtom ? 'updated' : 'pubDate') || firstTag(b, 'published');
    const image =
      attrOf(b, 'media:content', 'url') ??
      attrOf(b, 'media:thumbnail', 'url') ??
      attrOf(b, 'enclosure', 'url');
    const author = stripCdata(firstTag(b, isAtom ? 'name' : 'dc:creator'));

    articles.push({
      url: link.trim(),
      title: title.trim(),
      summary: stripHtml(rawDesc).slice(0, 400),
      image_url: image,
      author: author || null,
      published_at: toIso(date),
    });
  }
  return articles;
}

// --- Article body extraction (multi-tier) ---------------------------------

// Pulls readable paragraphs out of an HTML fragment.
function paragraphs(source: string): string {
  return [...source.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => stripHtml(m[1]))
    .filter((p) => p.length > 40)
    .join('\n\n');
}

// Tier 2: pick the block (<article> or the whole doc) with the most paragraph
// text, rather than blindly taking the first <article> (often a related-story
// widget).
function extractReadable(html: string): string {
  const cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<nav[\s\S]*?<\/nav>/gi, '')
    .replace(/<header[\s\S]*?<\/header>/gi, '')
    .replace(/<aside[\s\S]*?<\/aside>/gi, '')
    .replace(/<footer[\s\S]*?<\/footer>/gi, '');
  let best = '';
  for (const m of cleaned.matchAll(/<article[\s\S]*?<\/article>/gi)) {
    const p = paragraphs(m[0]);
    if (p.length > best.length) best = p;
  }
  const whole = paragraphs(cleaned);
  return whole.length > best.length ? whole : best;
}

// Tier 1: JSON-LD `articleBody` (schema.org NewsArticle/Article). The most
// reliable source when present — it's the publisher's own full body text.
// deno-lint-ignore no-explicit-any
function findArticleBody(node: any): string {
  if (!node) return '';
  if (Array.isArray(node)) {
    for (const n of node) {
      const b = findArticleBody(n);
      if (b) return b;
    }
    return '';
  }
  if (typeof node === 'object') {
    if (typeof node.articleBody === 'string' && node.articleBody.trim()) {
      return node.articleBody.trim();
    }
    if (node['@graph']) return findArticleBody(node['@graph']);
  }
  return '';
}

function extractJsonLdBody(html: string): string {
  const blocks = html.matchAll(
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  );
  for (const m of blocks) {
    try {
      const body = findArticleBody(JSON.parse(m[1].trim()));
      if (body && body.length > 200) return decodeEntities(body);
    } catch (_) {
      // malformed JSON-LD block — skip
    }
  }
  return '';
}

function ogDescription(html: string): string {
  const m = html.match(
    /<meta[^>]+property=["']og:description["'][^>]*content=["']([^"']+)["']/i,
  ) || html.match(
    /<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:description["']/i,
  );
  return m ? decodeEntities(m[1]).trim() : '';
}

// Tier 3: reader proxy for JS-gated pages (e.g. Cloudflare-Turnstile sites)
// whose body is not in the initial HTML. Jina renders the page and returns
// clean text; we strip its header preamble and obvious nav-link lines.
async function fetchReader(url: string): Promise<string> {
  try {
    const r = await fetch(`https://r.jina.ai/${url}`, {
      headers: { 'User-Agent': BROWSER_UA, 'X-Return-Format': 'markdown' },
    });
    console.log(`[crawl] jina status=${r.status} for ${url}`);
    if (!r.ok) return '';
    let t = await r.text();
    const marker = t.indexOf('Markdown Content:');
    if (marker !== -1) t = t.slice(marker + 'Markdown Content:'.length);
    return t
      .split('\n')
      .map((l) => l.trim())
      // drop pure nav/link lines and image lines, keep prose.
      .filter((l) =>
        l.length > 40 &&
        !/^[*#>|-]/.test(l) &&
        !/^!?\[[^\]]*\]\([^)]*\)$/.test(l))
      .join('\n\n')
      .trim();
  } catch (_) {
    return '';
  }
}

function isGoogleNews(url: string): boolean {
  try {
    return /(^|\.)news\.google\.com$/i.test(new URL(url).hostname);
  } catch (_) {
    return false;
  }
}

// Google News RSS item links (news.google.com/rss/articles/<token>) don't
// contain the publisher URL in a decodable form anymore. Resolve them the way
// Google's own page does: read a signature + timestamp from the article page,
// then POST them to the batchexecute endpoint to get the real article URL.
async function resolveGoogleNewsUrl(url: string): Promise<string> {
  try {
    const idM = url.match(/\/articles\/([^/?]+)/);
    if (!idM) return '';
    const gnId = idM[1];
    const html = await fetchText(url);
    const sg = html.match(/data-n-a-sg="([^"]+)"/)?.[1];
    const ts = html.match(/data-n-a-ts="([^"]+)"/)?.[1];
    if (!sg || !ts) {
      console.log(`[crawl] google page missing sg/ts (len=${html.length})`);
      return '';
    }
    const inner =
      `["garturlreq",[["X","X",["X","X"],null,null,1,1,"US:en",null,1,null,` +
      `null,null,null,null,0,1],"X","X",1,[1,1,1],1,1,null,0,0,null,0],` +
      `"${gnId}",${ts},"${sg}"]`;
    const reqArr = [[["Fbv4je", inner]]];
    const body = 'f.req=' + encodeURIComponent(JSON.stringify(reqArr));
    const r = await fetch(
      'https://news.google.com/_/DotsSplashUi/data/batchexecute',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': BROWSER_UA,
        },
        body,
      },
    );
    console.log(`[crawl] batchexecute status=${r.status}`);
    if (!r.ok) return '';
    const text = await r.text();
    const m = text.match(
      /https?:\/\/(?!news\.google\.com|www\.google\.com|consent\.google\.com)[^"\\ ]+/,
    );
    if (!m) return '';
    return m[0]
      .replace(/\\u003d/g, '=')
      .replace(/\\u0026/g, '&')
      .replace(/\\\//g, '/');
  } catch (e) {
    console.log(`[crawl] resolve error ${e}`);
    return '';
  }
}

// Fetch + multi-tier extraction for a direct publisher URL.
async function extractFromUrl(url: string): Promise<string> {
  let html = '';
  try {
    html = await fetchText(url);
    console.log(`[crawl] fetch ${url} html len=${html.length}`);
  } catch (e) {
    // Upstream blocked us (e.g. 401/403 paywall). Try the reader; if it only
    // yields chrome, return nothing so the app shows a clear "unavailable"
    // message rather than a meaningless snippet.
    console.log(`[crawl] fetch failed ${url}: ${e} — trying reader`);
    const r = await fetchReader(url);
    return r.length >= 200 ? r : '';
  }
  const jsonLd = extractJsonLdBody(html);
  if (jsonLd.length >= 200) {
    console.log(`[crawl] jsonLd len=${jsonLd.length}`);
    return jsonLd;
  }
  const readable = extractReadable(html);
  if (readable.length >= 200) {
    console.log(`[crawl] readable len=${readable.length}`);
    return readable;
  }
  const reader = await fetchReader(url);
  if (reader.length >= 200) {
    console.log(`[crawl] reader len=${reader.length}`);
    return reader;
  }
  const best = [jsonLd, readable, reader, ogDescription(html)]
    .sort((a, b) => b.length - a.length)[0] ?? '';
  console.log(`[crawl] fallback best len=${best.length}`);
  // Below this, it's paywall chrome / boilerplate — treat as unavailable.
  return best.length >= 150 ? best : '';
}

async function extractArticle(url: string): Promise<string> {
  console.log(`[crawl] url=${url}`);
  if (isGoogleNews(url)) {
    const real = await resolveGoogleNewsUrl(url);
    console.log(`[crawl] resolved -> ${real || '(failed)'}`);
    if (real) return await extractFromUrl(real);
    return ''; // couldn't resolve the Google redirect — nothing to fetch
  }
  return await extractFromUrl(url);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405);

  try {
    const { mode, url } = await req.json();
    if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
      return json({ error: 'Invalid "url"' }, 400);
    }
    if (mode === 'feed') {
      return json({ articles: parseFeed(await fetchText(url)) });
    }
    if (mode === 'article') {
      return json({ url, content: await extractArticle(url) });
    }
    return json({ error: 'Invalid "mode"' }, 400);
  } catch (err) {
    return json({ error: String(err) }, 502);
  }
});
