# AGENTS.md

Operating instructions for **AI coding agents** contributing to this repository.
Humans: the short version is in [README.md](README.md); this file is the part machines must not skip.

## What this repo is

A community list that maps **hostnames → human-readable site names**, written as Clash-style rules
(`DOMAIN-SUFFIX,wikipedia.org,Wikipedia`) in `sources/*.txt`, and built by `build.ts` into
JSON / TOML / YAML / JS under `dist/`. Consumers (search engines, dashboards, bookmark managers,
proxy panels) show `name` whenever a hostname matches `pattern`. **A wrong rule is shown to every
consumer of the data** — that is why the bar for adding one is proof, not plausibility.

## The golden rule

> **You do not know domains. The network does.**

Never add or change a rule from memory, training data, a search snippet, or "it's a famous site".
Every domain you touch must pass the [verification protocol](#verification-protocol-non-negotiable)
in the same session, and the raw evidence must be pasted into the PR. If you cannot run `dig`/`curl`
or reach the network, say so and stop — a missing rule costs nothing, a wrong rule costs everyone.

## Repo conventions

| Path | Role |
|---|---|
| `sources/<category>.txt` | rules built by default; one category per file |
| `optional/gray-*.txt` | gray sites split by type: `gray-software` (cracked / pirated / drive-by-download), `gray-media` (pirated streaming / music), `gray-ebooks` (pirated ebooks), `gray-netdisk` (netdisk search / sharing) — **never** put these in `sources/` |
| `dist/` | generated, git-ignored. **Never commit or edit by hand**; CI publishes it to the `dist` / `dist-all` branches |
| `build.ts` | parser + validator + exporters (Node ≥ 22.6, zero deps). Do not loosen it to make a rule pass |
| `tools/site-meta.ts` | reads what a homepage calls itself (`og:site_name`, `WebSite` JSON-LD) for Step 3; writes nothing |

**File header** — every rule file starts with three comment lines, then a blank line:

```
# AI 模型竞技场与排行榜(赛博斗蛐蛐)
# AI Model Arenas & Leaderboards (model-vs-model battles)
# section: AI

DOMAIN-SUFFIX,artificialanalysis.ai,Artificial Analysis
```

A new category = a new `kebab-case.txt` with that header; it is picked up automatically.

**Rule syntax** (see README for matching semantics):

```
DOMAIN-SUFFIX,<registrable-domain>,<Name>   # default choice; covers all subdomains
DOMAIN,<exact-host>,<Name>                  # only when a subdomain needs a different name than its parent
DOMAIN-KEYWORD,<word>,<Name>                # only for genuinely patterned families
REGEX,<regex>,<Name>                        # same; rare
```

Any of them may take an **optional 4th field of alternate names**, separated by `|`:
`DOMAIN-SUFFIX,bt.cn,宝塔面板,宝塔|BT Panel`. It is exported as `alternateNames: string[]` (`[]` when
absent); `name` is unchanged, so consumers that only read `name` are unaffected.

**Alternate names**: abbreviations and short forms, the site's name in its other language, former names.
Same character rules as `name`, plus: not equal to `name`, no duplicates, no `|` inside an item.
Take them from a source, in this order — the site's own `WebSite.alternateName` (Step 3) → an abbreviation
the site itself uses in its navigation or docs → the former name. Leave the field out when there is no source.

**Names**: the site's own official name. What the homepage calls itself (`WebSite` JSON-LD `name`, then
`og:site_name`; see Step 3) is the preferred source. Chinese sites → Chinese name; international sites →
English name — when a site declares itself in the other language, keep this rule for `name` and put the
declared form in the alternate names. No English commas, no control characters, no trailing punctuation,
no emoji. Keep under ~40 characters (Google truncates long site names on small screens).
If a site renamed itself, change the name and note the old one in a `#` comment; the former name may also
go into the alternate names.

## Verification protocol (non-negotiable)

Run **all** steps for **every** domain you add or modify. Commands are shown as executed; keep the output.

### Step 1 — DNS: does it resolve?

```bash
dig +short <domain> A; dig +short <domain> AAAA; dig +short <domain> CNAME
dig +short www.<domain> A            # only if the bare domain returned nothing
dig @223.5.5.5 +short www.<domain> A  # for China-hosted sites from outside China
```

- Any A / AAAA / CNAME record → passes.
- Nothing on the bare domain but `www.` resolves → **passes** (very common for Chinese sites and universities;
  a `DOMAIN-SUFFIX` on the bare domain still covers `www.`). Add the bare domain.
- Nothing from two different resolvers → **do not add.**

### Step 2 — HTTPS: is it alive?

```bash
curl -sIL -A 'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0' https://<domain>/ | grep -iE '^(HTTP|location)'
```

| Result | Verdict |
|---|---|
| 2xx / 3xx | alive |
| 401 / 403 (anti-bot, auth), 405, 412, 429, 52x from the site's CDN | alive — the host answered |
| 404 on the **bare** domain | alive if it's a subdomain service / short-link / CDN (e.g. `githubusercontent.com`, `b23.tv`) |
| "Just a moment…" / "Attention Required" / "Security Check" (Cloudflare, Vercel) | alive — bot wall, not an error |
| connection refused, timeout, SSL error, NXDOMAIN | **re-test serially with a 15 s timeout from a second network** before concluding anything; parallel probes cause false timeouts |

### Step 3 — Identity: is this actually the site you think it is?

```bash
curl -sL -A 'Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0' https://<domain>/ | grep -oE '<title[^>]*>[^<]{0,80}' | head -1
node tools/site-meta.ts <domain>                    # title + og:site_name + WebSite JSON-LD (name / alternateName / url)
proxychains -q node tools/site-meta.ts <domain>     # same, through a proxy, when the direct request fails
```

The `<title>` (or page text) must correspond to the name you are writing. An empty title means the page is
JavaScript-rendered — that is **not** a pass; move to Step 4 and get an independent confirmation.

The second command reads the site's **self-declared name**: `og:site_name` and the `WebSite` JSON-LD on the
homepage. Per Google's site-name documentation these are the signals Google weighs first, and they are the
preferred source for `name` (`WebSite.alternateName` likewise for alternate names). Two limits:

- Many sites declare nothing — of 18 reachable homepages sampled, 9 had `og:site_name`, 3 had `WebSite.name`,
  1 had `alternateName`. "Not declared" is not a failure; keep going with `<title>` and Step 4.
- A declared name says nothing about who owns the domain — any homepage can claim any name. Step 4 is still
  required for every rule.

This step exists because look-alike domains are real. `ftb.org` is a food bank in Tampa; Feed The Beast
(the Minecraft modpacks) is `feed-the-beast.com`. Only the title caught it.

### Step 4 — Official-ness: is it *their* domain?

Confirm with **one** independent source that the domain belongs to the site (not a fan page, mirror, or aggregator):

- the organisation's own site / docs / footer links to it, or
- the Wikipedia / Wikidata article for the site lists it, or
- for a subdomain rule, the parent site's own navigation uses it.

A search-engine snippet is not a source. If nothing authoritative links the domain to the name, **do not add.**

### Step 5 — Record the evidence

Put this table in the PR description, one row per domain, filled with the real output:

```
| domain | dig | curl | title | self-declared | cross-check |
|---|---|---|---|---|---|
| artificialanalysis.ai | A 104.26.x.x | 200 | AI Model & API Providers Analysis \| Artificial Analysis | — | site footer → x.com/@ArtificialAnlys |
```

`self-declared` is the part of the `tools/site-meta.ts` output that matters, e.g. `og:site_name=宝塔面板;
WebSite.name=宝塔面板; alt=宝塔 \| BT Panel`, or `—` when the homepage declares nothing (escape `|` as `\|`).

A reviewer should be able to re-run your commands and get the same answer.

## Choosing the rule

Google's [site-name documentation](https://developers.google.com/search/docs/appearance/site-names) defines a
"site" as a domain or a subdomain, treats `www.` / `m.` as the same site as the bare domain, and does not name
sub-directories. The rule types below follow that model.

1. **Type**: `DOMAIN-SUFFIX` unless a subdomain deserves its own name (`DOMAIN-SUFFIX,taobao.com,淘宝` **and**
   `DOMAIN,www.2.taobao.com,闲鱼`). Reach for `DOMAIN-KEYWORD` / `REGEX` only when a whole family shares a
   pattern (e.g. every `*.ac.uk` is a UK university) — and verify several members of the family, not one.
2. **Pattern**: lowercase, no `www.` in a suffix, registrable domain (not a CDN or shared-hosting suffix).
3. **Category**: the existing `sources/*.txt` that fits. Create a new file only when nothing fits.
4. **Gray sites** (cracked software, piracy, drive-by download, cloud-drive referral) → the matching `optional/gray-*.txt`
   file (`gray-software` / `gray-media` / `gray-ebooks` / `gray-netdisk`), with the default build left untouched.

## Workflow — exact sequence

```bash
# 1. edit sources/ (never dist/)
# 2. verify — nothing is written, dist/ stays untouched
node build.ts --check                 # must print "OK  N rules valid"
node build.ts --check --with-optional # must pass too
# 3. commit sources/ only (dist/ is git-ignored; CI publishes it)
```

PR title: `add: <category> — <summary>` or `fix: <what changed>`. One topic per PR. Body = the evidence table
plus the exact commands you ran. CI runs both `--check` commands on every PR.

## Before you open the PR

- [ ] Every domain passed Steps 1–4 in this session; evidence table is in the PR
- [ ] `DOMAIN-SUFFIX` by default; no `www.`; lowercase
- [ ] Names: official, right language, no English commas, no control characters
- [ ] New/renamed sites have a `#` comment with the former name
- [ ] Alternate names, if any, come from the site's own `alternateName` or an official source, and are in the evidence table
- [ ] `node build.ts --check` and `node build.ts --check --with-optional` → OK
- [ ] Nothing gray in `sources/`; nothing unrelated reformatted or reordered (the build sorts rules)

## Do not

- Do not add a rule you could not verify, "for completeness" or because the site is famous.
- Do not trust your memory of TLDs, brands, or corporate acquisitions — domains change hands and sites move.
- Do not treat a self-declared `WebSite.name` / `og:site_name` as proof that the domain belongs to that site — it only says what the homepage calls itself. Step 4 is still required.
- Do not commit `dist/` (it is git-ignored and published by CI), and do not weaken validation in `build.ts` to make a rule pass; fix the data.
- Do not resolve a same-domain-different-name conflict by guessing — leave it out and ask in the PR.
- Do not add wildcard patterns; a suffix already covers subdomains.
- Do not batch "probably fine" domains with verified ones in one PR.

## When verification fails or is impossible

State it plainly ("could not verify X from this environment: …"), leave the rule out, and open an issue
with what you tried. That is a correct contribution too.
