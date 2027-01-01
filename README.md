# Why No Site Names?

Ever wanted your self-hosted app to show *"Wikipedia"* instead of `wikipedia.org`, or *"GitHub Pages"* instead of `someone.github.io`? Search results, bookmark managers, dashboards, proxy logs, link previews — anything that shows a hostname to a human needs this, and until now everyone seems to create their own list.

This repo is that list: one rule per line, grouped into plain-text files by category, built into JSON / TOML / YAML / JS.

You may check the site name status in this repo on [my searxng instance](https://search.iewnfod.com/).

## Rule format

One rule per line, `#` starts a comment:

```
DOMAIN-SUFFIX,wikipedia.org,Wikipedia     # the domain and all its subdomains (most common)
DOMAIN,weixin.qq.com,微信                 # exact hostname only
DOMAIN-KEYWORD,github,GitHub              # substring match (use sparingly)
REGEX,^.*\.ac\.uk$,UK Universities        # regular expression on the hostname
DOMAIN-SUFFIX,bt.cn,宝塔面板,宝塔|BT Panel  # optional 4th field: alternate names, |-separated
```

| Type | Matches when |
|---|---|
| `DOMAIN` | hostname equals *pattern* exactly |
| `DOMAIN-SUFFIX` | hostname equals *pattern* or ends with `.` + *pattern* |
| `DOMAIN-KEYWORD` | hostname contains *pattern* |
| `REGEX` | hostname matches the regex |

Hostnames are lowercased and stripped of a trailing dot; the first match wins by priority `DOMAIN` > `DOMAIN-SUFFIX` > `DOMAIN-KEYWORD` > `REGEX`. Names never contain an English comma.

Any rule may carry an optional 4th field of **alternate names**, separated by `|`: abbreviations, short forms, the name in the site's other language, a former name. They come from a source the site itself publishes — its homepage `WebSite.alternateName`, its own navigation or docs. They are exported as `alternateNames` in the full formats only; `name` is unchanged, so consumers that read `name` are not affected.

## Using the data

The build output is not committed. CI rebuilds it on every push to `main` and force-pushes it to two branches:

| Branch | Built from |
| --- | --- |
| `dist` | `sources/` (`pnpm build`) |
| `dist-all` | `sources/` + `optional/` (`pnpm build:all`) |

Grab whatever format suits you. Inside the two branches the files sit at the root, without the `dist/` prefix shown below. Tagged releases (`v*`) also attach the default build.

| File | Shape |
|---|---|
| `dist/site-names.json` | `{ meta, rules: [{ type, pattern, name, alternateNames, category, optional }] }` — full fidelity |
| `dist/site-names.simple.json` | `{ meta, domain: {...}, suffix: {...} }` — flat maps of `name` only, covers 99% of use |
| `dist/site-names.toml` | `[meta]` + `[[rules]]` |
| `dist/site-names.yaml` | same structure as JSON |

Example (NodeJS, suffix map):
```js
const fs = require('node:fs');

// read generated file and get the domain suffix part.
const { suffix } = JSON.parse(fs.readFileSync('./dist/site-names.simple.json', 'utf8'));

function siteName(hostname) {
  const h = hostname.toLowerCase();
  let best = null;
  for (const k in suffix)
    if (h === k || h.endsWith('.' + k))
      if (!best || k.length > best.length)
        best = k;
  return best ? suffix[best] : h;
}
```

## Building

* Check if the rules are valid.
  ```bash
  pnpm check
  ```
* Export rules in `sources/` into `dist/`.
  ```bash
  pnpm build
  ```
* Export rules in `sources/` and `optional` into `dist/`.
  ```bash
  pnpm build:all
  ```
* Or, directly run [build.ts](./build.ts) with other options.
  ```bash
  node build.ts
  ```

## Optional categories

The `optional/gray-*.txt` files list gray sites by type: `gray-software.txt` (cracked-software / piracy / drive-by-download), `gray-media.txt` (pirated streaming and music download), `gray-ebooks.txt` (pirated ebooks), `gray-netdisk.txt` (aggregated netdisk search and sharing forums). It is **excluded from the default build**, from the `dist` branch and from releases; it only appears in `dist-all` (`pnpm build:all`). Inclusion is purely a domain-to-name mapping and is not an endorsement — assess the legal situation in your jurisdiction before shipping it.

## Ranking-driven bulk updates

Instead of adding universities from memory one by one, [tools/fetch-universities.ts](./tools/fetch-universities.ts) builds candidate rules from authoritative sources: ShanghaiRanking's BCUR (软科中国大学排名) and ARWU (世界大学学术排名) provide the school lists and ranks, Wikipedia / Wikidata provide the official websites, and every candidate domain is then verified with DNS + HTTPS + `<title>` checks. It only ever *outputs* candidates and an evidence table — nothing is written into `sources/` automatically.

```bash
# Wikidata needs a proxy on some networks — run the lookup stage through it:
proxychains -q node tools/fetch-universities.ts --cn 120 --world 100 --stage sparql --cache /tmp/opencode/wd.json
# verification runs direct:
node tools/fetch-universities.ts --cn 120 --world 100 --stage verify --cache /tmp/opencode/wd.json
```

## Self-declared site names

[tools/site-meta.ts](./tools/site-meta.ts) prints what a homepage calls itself — `og:site_name`, the `WebSite` JSON-LD `name` / `alternateName`, and `<title>` — one JSON line per domain, serially, writing nothing. It is the Step 3 helper from [AGENTS.md](AGENTS.md). Many sites declare nothing; `<title>` and an official source then decide.

```bash
node tools/site-meta.ts bt.cn
proxychains -q node tools/site-meta.ts developer.mozilla.org   # when direct access fails
```

## Contributing

We are welcome everybody to add even only their own websites into this list by opening a [pull-request](https://github.com/iewnfod/why-no-site-names/pulls).

We only need you to verify the domain you submitted is accessible and it is the real official website. 

We prefer `DOMAIN-SUFFIX` for a better compatibility.

And we want you to provide local names for local sites and English names for international ones.

## License

- **Data** (`sources/`, `optional/`, and the published builds on `dist` / `dist-all`): [CC BY 4.0](LICENSE-DATA)
- **Code** (`build.ts`, `tools/`, CI): [MIT](LICENSE)

All trademarks belong to their respective owners; this project is not affiliated with any of the listed names and websites.
