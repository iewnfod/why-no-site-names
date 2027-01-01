#!/usr/bin/env node
/**
 * site-name-rules — homepage self-declared site names
 *
 * Reads what a site calls itself on its homepage, for AGENTS.md Step 3:
 *
 *   og:site_name       <meta property="og:site_name" content="…">
 *   WebSite JSON-LD    name / alternateName / url of every "@type": "WebSite"
 *                      node (top-level or nested in @graph / mainEntity / …)
 *   <title>            the fallback signal AGENTS.md already uses
 *
 * This follows Google's site-name documentation, which ranks WebSite
 * structured data first and og:site_name second:
 *   https://developers.google.com/search/docs/appearance/site-names
 *
 * A declared name only says what the homepage calls itself. It does not prove
 * the domain belongs to that site — AGENTS.md Step 4 is still required. Many
 * sites declare nothing; that is not a failure, continue with the other sources.
 *
 * Usage:
 *   node tools/site-meta.ts <domain> [<domain> ...]
 *   proxychains -q node tools/site-meta.ts <domain>     # when direct access fails
 *
 * Requests are serial. Output is one tab-separated line per domain:
 *   <domain>\t{"http":200,"title":"…","og_site_name":"…","website":[{"name":"…"}]}
 * "via":"www." is added when the bare domain did not answer and www. did.
 * Writes nothing. Exit code is 1 when no domain was reachable, 2 on bad usage.
 *
 * Requires Node >= 22.6 (native TypeScript type stripping). Zero dependencies.
 */

// ---------------------------------------------------------------------------
// Types (erasable-only TS)
// ---------------------------------------------------------------------------

interface WebsiteNode {
  name?: string;
  alternateName?: string[];
  url?: string;
}

interface SiteMeta {
  http: number;
  via?: 'www.';
  title: string;
  og_site_name: string;
  website: WebsiteNode[];
}

interface Page {
  http: number;
  html: string;
}

// ---------------------------------------------------------------------------
// Fetch
// ---------------------------------------------------------------------------

const UA = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0';

async function fetchPage(host: string): Promise<Page> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`https://${host}/`, {
        headers: { 'user-agent': UA },
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
      });
      const html = res.status >= 200 && res.status < 500 ? await res.text() : '';
      return { http: res.status, html };
    } catch {
      if (attempt === 1) return { http: 0, html: '' };
      await new Promise((r) => setTimeout(r, 2000)); // retry transient network errors
    }
  }
  return { http: 0, html: '' };
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

const NAMED_ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };

/** Decode the named and numeric HTML entities that show up in titles and meta values. */
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (whole: string, ent: string) => {
    if (ent[0] !== '#') return NAMED_ENTITIES[ent.toLowerCase()] ?? whole;
    const hex = ent[1] === 'x' || ent[1] === 'X';
    const cp = parseInt(ent.slice(hex ? 2 : 1), hex ? 16 : 10);
    return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : whole;
  });
}

function cleanText(v: unknown): string {
  if (typeof v !== 'string') return '';
  return decodeEntities(v).replace(/\s+/g, ' ').trim();
}

function metaContent(html: string, prop: string): string {
  const tag = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*>`, 'i'));
  if (!tag) return '';
  const content = tag[0].match(/content=["']([^"']*)/i);
  return content ? cleanText(content[1]) : '';
}

function pageTitle(html: string): string {
  const m = html.match(/<title[^>]*>([^<]{0,200})/i);
  return m ? cleanText(m[1]) : '';
}

/** Collect every "@type": "WebSite" node from the JSON-LD blocks of the page. */
function websites(html: string): WebsiteNode[] {
  const out: WebsiteNode[] = [];
  for (const block of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    let json: unknown;
    try {
      json = JSON.parse(block[1]);
    } catch {
      continue; // malformed block — not ours to fix
    }
    walk(json, out);
  }
  return out;
}

/** Depth-first over the containers schema.org uses to nest nodes. */
function walk(node: unknown, out: WebsiteNode[]): void {
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const n = node as Record<string, unknown>;
  const t = n['@type'];
  if (t === 'WebSite' || (Array.isArray(t) && t.includes('WebSite'))) {
    const site: WebsiteNode = {};
    const name = cleanText(n.name);
    if (name) site.name = name;
    const alts = (Array.isArray(n.alternateName) ? n.alternateName : [n.alternateName])
      .map(cleanText)
      .filter(Boolean);
    if (alts.length) site.alternateName = alts;
    const url = cleanText(n.url);
    if (url) site.url = url;
    out.push(site);
  }
  for (const key of ['@graph', 'mainEntity', 'itemListElement', 'publisher', 'about']) {
    if (n[key] != null) walk(n[key], out);
  }
}

async function inspect(input: string): Promise<{ domain: string; meta: SiteMeta }> {
  const domain = input.replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase();

  // Step 2 of AGENTS.md: the bare domain first, www. when it does not answer.
  let page = await fetchPage(domain);
  let via: 'www.' | undefined;
  if (page.http === 0) {
    const www = await fetchPage('www.' + domain);
    if (www.http !== 0) {
      page = www;
      via = 'www.';
    }
  }

  const meta: SiteMeta = { http: page.http, title: pageTitle(page.html), og_site_name: metaContent(page.html, 'og:site_name'), website: websites(page.html) };
  if (via) meta.via = via;
  return { domain, meta };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(argv: string[]): Promise<number> {
  const domains = argv.map((a) => a.trim()).filter((a) => a && !a.startsWith('-'));
  if (!domains.length) {
    console.error('usage: node tools/site-meta.ts <domain> [<domain> ...]');
    console.error('       proxychains -q node tools/site-meta.ts <domain>   # when direct access fails');
    return 2;
  }

  let reachable = 0;
  for (const d of domains) {
    const { domain, meta } = await inspect(d);
    if (meta.http !== 0) reachable++;
    console.log(`${domain}\t${JSON.stringify(meta)}`);
  }
  return reachable ? 0 : 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e) => {
    console.error(e);
    process.exitCode = 1;
  },
);
