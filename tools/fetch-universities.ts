#!/usr/bin/env node
/**
 * site-name-rules — university ranking fetcher
 *
 * Pulls university lists from authoritative sources and turns them into
 * "domain -> name" rule candidates, so rules never have to be added from
 * memory:
 *
 *   1. ShanghaiRanking BCUR  (软科中国大学排名, 589 schools, zh+en names)
 *        https://www.shanghairanking.cn/api/pub/v1/bcur?bcur_type=11&year=YYYY
 *   2. ShanghaiRanking ARWU  (世界大学学术排名, 1000 schools, en names)
 *        https://www.shanghairanking.com/api/pub/v1/arwu/rank?version=YYYY
 *   3. Wikidata SPARQL  (official website P856 per school — the cross-check
 *      source AGENTS.md accepts for Step 4)
 *   4. DNS + HTTPS + <title> verification for every candidate domain
 *
 * Wikidata (query.wikidata.org) is blocked from some networks. Use two stages
 * when rankings/Wikidata need a proxy but verification should run direct:
 *
 *   proxychains -q node tools/fetch-universities.ts --cn 120 --world 100 --stage sparql --cache /tmp/opencode/wd.json
 *   node tools/fetch-universities.ts --cn 120 --world 100 --stage verify --cache /tmp/opencode/wd.json
 *
 * Or everything in one process when the network allows:
 *
 *   node tools/fetch-universities.ts --cn 120 --world 100
 *   node tools/fetch-universities.ts --cn 0 --world 0 --rankings-only
 *
 * Outputs (in --out, default /tmp/opencode/univ):
 *   candidates.md  review list: rank / names / domain / verification result
 *   evidence.md    AGENTS.md-style evidence table for the PR description
 *   manual.md      unjoined / ambiguous / failed rows — never auto-added
 *
 * Requires Node >= 22.6 (native TypeScript type stripping). Zero dependencies.
 */

import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Resolver } from 'node:dns/promises';

// ---------------------------------------------------------------------------
// Types (erasable-only TS)
// ---------------------------------------------------------------------------

interface RankRow {
  rank: string;
  nameCn: string;
  nameEn: string;
  region: string;
}

interface WdMatch {
  qid: string;
  label: string;
  sites: string[];
}

interface Candidate {
  row: RankRow;
  domain: string;
  dns: string;
  http: string;
  title: string;
  status: 'OK' | 'DNS-FAIL' | 'HTTP-FAIL' | 'TITLE-EMPTY' | 'MULTI';
  qid: string;
}

interface ManualRow {
  row: RankRow;
  reason: string;
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

function argNum(flag: string, fallback: number): number {
  const i = process.argv.indexOf(flag);
  if (i === -1 || i + 1 >= process.argv.length) return fallback;
  const n = Number(process.argv[i + 1]);
  return Number.isFinite(n) ? n : fallback;
}

const CN_TOP = argNum('--cn', 120);
const WORLD_TOP = argNum('--world', 100);
const BCUR_YEAR = argNum('--bcur-year', 2025);
const ARWU_VERSION = argNum('--arwu-version', 2026);
const OUT_DIR = process.argv.includes('--out')
  ? process.argv[process.argv.indexOf('--out') + 1] ?? '/tmp/opencode/univ'
  : '/tmp/opencode/univ';
const RANKINGS_ONLY = process.argv.includes('--rankings-only');

/**
 * Two-stage mode for mixed networks:
 *   stage 1 (behind proxy):  node tools/fetch-universities.ts --stage sparql --cache wd.json
 *   stage 2 (direct network): node tools/fetch-universities.ts --stage verify --cache wd.json
 * Default --stage all does everything in one process.
 */
const STAGE = process.argv.includes('--stage')
  ? (process.argv[process.argv.indexOf('--stage') + 1] ?? 'all')
  : 'all';
const CACHE = process.argv.includes('--cache')
  ? process.argv[process.argv.indexOf('--cache') + 1] ?? ''
  : '';

const UA = 'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0';
const SPARQL_ENDPOINT = 'https://query.wikidata.org/sparql';

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async function fetchJson(url: string): Promise<any> {
  const res = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function sparql(query: string): Promise<Array<Record<string, { value: string }>>> {
  const res = await fetch(SPARQL_ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/sparql-query; charset=utf-8',
      accept: 'application/sparql-results+json',
      'user-agent': 'site-name-rules tools/fetch-universities.ts',
    },
    body: query,
    signal: AbortSignal.timeout(90_000),
  });
  if (!res.ok) throw new Error(`SPARQL HTTP ${res.status}`);
  const body = (await res.json()) as {
    results: { bindings: Array<Record<string, { value: string }>> };
  };
  return body.results.bindings;
}

// ---------------------------------------------------------------------------
// Ranking sources
// ---------------------------------------------------------------------------

async function fetchBcur(top: number): Promise<RankRow[]> {
  const url = `https://www.shanghairanking.cn/api/pub/v1/bcur?bcur_type=11&year=${BCUR_YEAR}`;
  const json = await fetchJson(url);
  const rows: RankRow[] = (json.data.rankings as any[]).map((r) => ({
    rank: String(r.ranking),
    nameCn: String(r.univNameCn ?? ''),
    nameEn: String(r.univNameEn ?? ''),
    region: 'China',
  }));
  return rows.slice(0, top);
}

async function fetchArwu(top: number): Promise<RankRow[]> {
  const url = `https://www.shanghairanking.com/api/pub/v1/arwu/rank?version=${ARWU_VERSION}`;
  const json = await fetchJson(url);
  const rows: RankRow[] = (json.data.rankings as any[]).map((r) => ({
    rank: String(r.ranking),
    nameCn: '',
    nameEn: String(r.univNameEn ?? ''),
    region: String(r.region ?? ''),
  }));
  return rows.slice(0, top);
}

// ---------------------------------------------------------------------------
// Wikidata: label / sitelink -> official website(s)
// ---------------------------------------------------------------------------

/** Normalize a school name for matching (curly quotes, "The ", spacing). */
function normName(s: string): string {
  return s
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/^The /i, '')
    .trim()
    .toLowerCase();
}

/**
 * English titles that differ from ARWU's naming (en dashes, official names).
 * Key: ARWU name, value: English Wikipedia article title.
 */
const SPECIAL_EN_TITLES: Record<string, string> = {
  'Washington University in St Louis': 'Washington University in St. Louis',
  'Swiss Federal Institute of Technology Lausanne': 'École Polytechnique Fédérale de Lausanne',
  'University of Illinois Urbana, Champaign': 'University of Illinois Urbana–Champaign',
  'University of Wisconsin, Madison': 'University of Wisconsin–Madison',
  'PSL University': 'Paris Sciences et Lettres University',
  'Karolinska Institute': 'Karolinska Institute',
};

/** English school name -> likely English Wikipedia article title. */
function enWikiTitle(nameEn: string): string {
  const special = SPECIAL_EN_TITLES[nameEn];
  if (special) return special;
  return normName(nameEn)
    .replace(/,.*$/, '')            // drop ", Campus" suffixes
    .replace(/\s+/g, '_');
}

interface WdIndex {
  /** language-code key of the lookup (zh-label / en-label / zh-wiki / en-wiki) */
  key: string;
  matches: Map<string, WdMatch[]>;
}

async function lookupByLabels(lang: 'zh' | 'en', labels: string[]): Promise<WdIndex> {
  // Wikidata rdfs:label exact match; batched VALUES keeps the query indexed.
  const values = labels.map((l) => `"${l.replace(/"/g, '')}"@${lang}`).join(' ');
  const query = `SELECT DISTINCT ?item ?label ?site WHERE {
  VALUES ?label { ${values} }
  ?item rdfs:label ?label .
  ?item wdt:P856 ?site .
}`;
  const bindings = await sparql(query);
  return { key: `${lang}-label`, matches: groupBindings(bindings, 'label') };
}

/**
 * Resolve Wikipedia article titles to Wikidata QIDs via the MediaWiki API
 * (prop=pageprops). Redirects are followed, which also absorbs naming
 * variants ("The University of Tokyo" -> "University of Tokyo", simplified
 * vs traditional Chinese, and so on). 50 titles per request.
 */
async function wikiTitleToQid(wiki: 'zh' | 'en', titles: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (let i = 0; i < titles.length; i += 50) {
    const batch = titles.slice(i, i + 50);
    const url =
      `https://${wiki}.wikipedia.org/w/api.php?action=query&format=json&prop=pageprops&ppprop=wikibase_item&redirects=1` +
      `&titles=${encodeURIComponent(batch.join('|'))}`;
    // MediaWiki APIs rate-limit browser-like UAs; identify as a script.
    const res = await fetch(url, {
      headers: { 'user-agent': 'site-name-rules/1.0 (tools/fetch-universities.ts; contact via GitHub repo)' },
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${wiki}.wikipedia.org API`);
    const json = (await res.json()) as {
      query?: {
        redirects?: Array<{ from: string; to: string }>;
        normalized?: Array<{ from: string; to: string }>;
        pages?: Record<string, { title?: string; pageprops?: { wikibase_item?: string } }>;
      };
    };
    const q = json.query ?? {};
    // resolve the redirect/normalization chain for each requested title
    const resolve = (t: string, seen = 0): string => {
      if (seen > 3) return t;
      const r = q.redirects?.find((x) => x.from === t);
      if (r) return resolve(r.to, seen + 1);
      const n = q.normalized?.find((x) => x.from === t);
      if (n) return resolve(n.to, seen + 1);
      return t;
    };
    const pageByTitle = new Map<string, string>();
    for (const page of Object.values(q.pages ?? {})) {
      const qid = page.pageprops?.wikibase_item;
      if (page.title && qid) pageByTitle.set(page.title, qid);
    }
    for (const t of batch) {
      const finalTitle = resolve(t);
      const qid = pageByTitle.get(finalTitle);
      if (qid) out[t] = qid;
    }
    await new Promise((r) => setTimeout(r, 500)); // stay under rate limits
  }
  return out;
}

/** QIDs -> official websites (P856), one batched SPARQL. */
async function qidToSites(qids: string[]): Promise<Record<string, string[]>> {
  const values = qids.map((q) => `wd:${q}`).join(' ');
  const query = `SELECT DISTINCT ?item ?site WHERE {
  VALUES ?item { ${values} }
  ?item wdt:P856 ?site .
}`;
  const bindings = await sparql(query);
  const out: Record<string, string[]> = {};
  for (const b of bindings) {
    const qid = b.item.value.split('/').pop() ?? '';
    (out[qid] ??= []).push(b.site.value);
  }
  return out;
}

function groupBindings(
  bindings: Array<Record<string, { value: string }>>,
  matchVar: string,
): Map<string, WdMatch[]> {
  const map = new Map<string, WdMatch[]>();
  for (const b of bindings) {
    const label = b[matchVar].value;
    const qid = b.item.value.split('/').pop() ?? '';
    const site = b.site.value;
    const list = map.get(label) ?? [];
    const existing = list.find((m) => m.qid === qid);
    if (existing) existing.sites.push(site);
    else list.push({ qid, label, sites: [site] });
    map.set(label, list);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Domain normalization
// ---------------------------------------------------------------------------

/** Second-level academic suffixes where the registrable is the 3rd label. */
const ACADEMIC_SLDS = [
  'edu.cn', 'ac.cn', 'edu.hk', 'edu.mo', 'edu.tw', 'ac.uk', 'gov.uk', 'edu.au',
  'ac.jp', 'ac.kr', 'edu.kr', 'edu.sg', 'ac.sg', 'edu.my', 'ac.my', 'ac.nz',
  'ac.za', 'edu.br', 'edu.ar', 'edu.mx', 'ac.il', 'ac.id', 'ac.th', 'ac.in',
  'edu.in', 'ac.vn', 'edu.vn', 'edu.pk', 'ac.lk', 'ac.th',
];

/** URL -> registrable domain, e.g. https://www.zju.edu.cn/ -> zju.edu.cn */
function registrable(url: string): string | null {
  try {
    const host = new URL(url).hostname.toLowerCase();
    const bare = host.replace(/^www\./, '');
    for (const sld of ACADEMIC_SLDS) {
      if (bare.endsWith('.' + sld)) return bare.split('.').slice(-3).join('.');
    }
    const parts = bare.split('.');
    if (parts.length < 2) return null;
    return parts.slice(-2).join('.');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Verification (Step 1-3 of the protocol)
// ---------------------------------------------------------------------------

const resolver = new Resolver();

async function resolveDomain(domain: string): Promise<string> {
  const records: string[] = [];
  try {
    records.push(...(await resolver.resolve4(domain)).map((a) => `A ${a}`));
  } catch { /* try AAAA */ }
  try {
    records.push(...(await resolver.resolve6(domain)).map((a) => `AAAA ${a}`));
  } catch { /* try CNAME */ }
  try {
    records.push(...(await resolver.resolveCname(domain)).map((c) => `CNAME ${c}`));
  } catch { /* nothing */ }
  if (!records.length) {
    // retry once via a public resolver, as AGENTS.md prescribes
    const alt = new Resolver();
    alt.setServers(['223.5.5.5', '1.1.1.1']);
    try {
      records.push(...(await alt.resolve4(domain)).map((a) => `A ${a}`));
    } catch { /* dead */ }
  }
  return records.slice(0, 3).join(' ');
}

async function probeHttps(domain: string): Promise<{ code: number; title: string }> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(`https://${domain}/`, {
        headers: { 'user-agent': UA },
        redirect: 'follow',
        signal: AbortSignal.timeout(20_000),
      });
      const body = res.status >= 200 && res.status < 500 ? await res.text() : '';
      const m = body.match(/<title[^>]*>([^<]{0,120})/i);
      return { code: res.status, title: (m?.[1] ?? '').trim() };
    } catch {
      if (attempt === 1) return { code: 0, title: '' };
      await new Promise((r) => setTimeout(r, 2000)); // retry transient network errors
    }
  }
  return { code: 0, title: '' };
}

async function verify(domain: string): Promise<{ dns: string; code: number; title: string; status: Candidate['status'] }> {
  // Step 1 — DNS on the bare domain; many schools only serve www.
  let dns = await resolveDomain(domain);
  if (!dns) {
    const www = await resolveDomain('www.' + domain);
    if (www) dns = `www ${www}`;
  }
  if (!dns) return { dns: 'NXDOMAIN', code: 0, title: '', status: 'DNS-FAIL' };

  // Step 2/3 — HTTPS + <title>, again falling back to www.
  let { code, title } = await probeHttps(domain);
  if (code === 0) {
    const www = await probeHttps('www.' + domain);
    if (www.code !== 0 || www.title) ({ code, title } = www);
  }
  const botWalled = code === 401 || code === 403 || code === 405 || code === 412 || code === 429 || code === 402 || (code >= 520 && code <= 526);
  if (code === 0) return { dns, code, title, status: 'HTTP-FAIL' };
  if (!title && !(botWalled || (code >= 200 && code < 400))) return { dns, code, title, status: 'HTTP-FAIL' };
  return { dns, code, title, status: title ? 'OK' : botWalled ? 'OK' : 'TITLE-EMPTY' };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log(`Fetching BCUR ${BCUR_YEAR} (top ${CN_TOP}) and ARWU ${ARWU_VERSION} (top ${WORLD_TOP}) …`);
  const [bcurRows, arwuRows] = await Promise.all([
    CN_TOP > 0 ? fetchBcur(CN_TOP) : Promise.resolve([] as RankRow[]),
    WORLD_TOP > 0 ? fetchArwu(WORLD_TOP) : Promise.resolve([] as RankRow[]),
  ]);
  console.log(`BCUR: ${bcurRows.length} rows, ARWU: ${arwuRows.length} rows`);

  if (RANKINGS_ONLY) {
    for (const r of [...bcurRows, ...arwuRows]) {
      console.log(`${r.rank}\t${r.nameCn}\t${r.nameEn}\t${r.region}`);
    }
    return;
  }

  const manual: ManualRow[] = [];
  const candidates: Candidate[] = [];
  const seenDomains = new Map<string, string>(); // domain -> name, for conflict detection
  // Cache keys: zh-wiki-qid / en-wiki-qid (title -> QID, via MediaWiki API),
  // en-label (label -> WdMatch[], via SPARQL), qid-p856 (QID -> site URLs).
  const wdCache: Record<string, Record<string, unknown>> = {};
  if (STAGE === 'verify') {
    if (!CACHE) throw new Error('--stage verify requires --cache FILE');
    const loaded = JSON.parse(readFileSync(CACHE, 'utf8')) as Record<string, Record<string, unknown>>;
    for (const k of Object.keys(loaded)) wdCache[k] = loaded[k] ?? {};
    console.log(`Loaded Wikidata cache: ${Object.entries(wdCache).map(([k, v]) => `${k}=${Object.keys(v).length}`).join(' ')}`);
  }

  async function ensureEntry(key: string, build: () => Promise<Record<string, unknown>>): Promise<void> {
    if (wdCache[key]) return;
    if (STAGE === 'verify') throw new Error(`verify stage missing cache entry "${key}"`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        wdCache[key] = await build();
        console.log(`  index ${key}: ${Object.keys(wdCache[key]).length} entries`);
        return;
      } catch (e) {
        console.error(`${key} attempt ${attempt + 1} failed: ${(e as Error).message}`);
        if (attempt === 1) throw e;
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  const allRows = [...bcurRows, ...arwuRows];
  const zhTitles = [...new Set(bcurRows.map((r) => r.nameCn).filter(Boolean))];
  const enTitles = [...new Set(allRows.map((r) => enWikiTitle(r.nameEn)).filter((t) => t.length > 3))];
  const enLabels = [...new Set(allRows.map((r) => r.nameEn).filter(Boolean))];

  console.log(`Joining via MediaWiki API (zh: ${zhTitles.length}, en: ${enTitles.length} titles) + SPARQL …`);
  if (zhTitles.length) await ensureEntry('zh-wiki-qid', () => wikiTitleToQid('zh', zhTitles));
  if (enTitles.length) await ensureEntry('en-wiki-qid', () => wikiTitleToQid('en', enTitles));
  await ensureEntry('en-label', async () => Object.fromEntries((await lookupByLabels('en', enLabels)).matches));

  const zhQid = (wdCache['zh-wiki-qid'] ?? {}) as Record<string, string>;
  const enQid = (wdCache['en-wiki-qid'] ?? {}) as Record<string, string>;
  const enLabel = (wdCache['en-label'] ?? {}) as Record<string, WdMatch[]>;

  const qids = new Set<string>([...Object.values(zhQid), ...Object.values(enQid)]);
  for (const m of Object.values(enLabel)) for (const x of m) qids.add(x.qid);
  await ensureEntry('qid-p856', () => qidToSites([...qids]));
  const qidSites = (wdCache['qid-p856'] ?? {}) as Record<string, string[]>;

  if (STAGE === 'sparql') {
    if (CACHE) {
      writeFileSync(CACHE, JSON.stringify(wdCache, null, 1));
      console.log(`Wikidata cache written: ${CACHE}`);
    }
    return;
  }

  async function joinAndVerify(rows: RankRow[], scope: 'cn' | 'world'): Promise<void> {
    for (const row of rows) {
      // Join chain: zhwiki article (CN only) -> enwiki article -> en rdfs:label.
      const qid =
        (scope === 'cn' && row.nameCn && zhQid[row.nameCn]) ||
        (row.nameEn && enQid[enWikiTitle(row.nameEn)]) ||
        (row.nameEn && enLabel[row.nameEn]?.[0]?.qid) ||
        '';
      const display = row.nameCn || row.nameEn;
      if (!qid) {
        manual.push({ row, reason: `no Wikidata join for "${display}"` });
        continue;
      }
      const domains = [
        ...new Set((qidSites[qid] ?? []).map(registrable).filter((d): d is string => !!d)),
      ];
      if (domains.length === 0) {
        manual.push({ row, reason: `Wikidata ${qid} has no usable P856` });
        continue;
      }
      const ambiguous = domains.length > 1;
      if (ambiguous) manual.push({ row, reason: `ambiguous domains: ${domains.join(', ')}` });
      for (const domain of domains) {
        const prev = seenDomains.get(domain);
        if (prev && prev !== display) {
          manual.push({ row, reason: `domain ${domain} already claimed by "${prev}"` });
          continue;
        }
        seenDomains.set(domain, display);
        const v = await verify(domain);
        const status = ambiguous ? 'MULTI' : v.status;
        candidates.push({
          row, domain, qid,
          dns: v.dns, http: String(v.code), title: v.title, status,
        });
        process.stdout.write(`  [${status}] ${domain} — ${display}\n`);
        await new Promise((r) => setTimeout(r, 300)); // be gentle
      }
    }
  }

  console.log(`Joining BCUR (${bcurRows.length} rows) …`);
  await joinAndVerify(bcurRows, 'cn');
  console.log(`Joining ARWU (${arwuRows.length} rows) …`);
  await joinAndVerify(arwuRows, 'world');

  // ---- outputs ------------------------------------------------------------
  mkdirSync(OUT_DIR, { recursive: true });
  const esc = (s: string) => s.replace(/\|/g, '\\|');

  const candMd = [
    `# Candidates (${candidates.length})`,
    '',
    `BCUR ${BCUR_YEAR} top ${CN_TOP} + ARWU ${ARWU_VERSION} top ${WORLD_TOP}, joined with Wikidata P856.`,
    '',
    '| rank | name (zh) | name (en) | region | domain | dns | http | title | status |',
    '|---|---|---|---|---|---|---|---|---|',
    ...candidates.map((c) =>
      `| ${c.row.rank} | ${esc(c.row.nameCn)} | ${esc(c.row.nameEn)} | ${esc(c.row.region)} | ${c.domain} | ${esc(c.dns)} | ${c.http} | ${esc(c.title)} | ${c.status} |`,
    ),
  ].join('\n');
  writeFileSync(join(OUT_DIR, 'candidates.md'), candMd);

  const evMd = [
    `# Evidence table (AGENTS.md format)`,
    '',
    `| domain | dig | curl | title | cross-check |`,
    `|---|---|---|---|---|`,
    ...candidates.map((c) =>
      `| ${c.domain} | ${esc(c.dns.split(' ').slice(0, 2).join(' '))} | ${c.http} | ${esc(c.title)} | Wikidata ${c.qid} P856 → ${esc(c.row.nameCn || c.row.nameEn)} |`,
    ),
  ].join('\n');
  writeFileSync(join(OUT_DIR, 'evidence.md'), evMd);

  const manualMd = [
    `# Manual review (${manual.length}) — never auto-added`,
    '',
    ...manual.map((m) => `- [${m.row.rank}] ${m.row.nameCn} / ${m.row.nameEn} — ${m.reason}`),
  ].join('\n');
  writeFileSync(join(OUT_DIR, 'manual.md'), manualMd);

  const ok = candidates.filter((c) => c.status === 'OK').length;
  console.log(`\nDone. ${ok}/${candidates.length} verified OK, ${manual.length} need manual review.`);
  console.log(`Output: ${OUT_DIR}/{candidates,evidence,manual}.md`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
