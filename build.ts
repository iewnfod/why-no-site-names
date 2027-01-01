#!/usr/bin/env node
/**
 * site-name-rules — build script
 *
 * Parses Clash-style rule files under sources/ (and optionally optional/),
 * validates them, detects conflicts, and exports dist/ artifacts in
 * JSON / TOML / YAML / SearXNG-JS.
 *
 * Rule lines are TYPE,pattern,name with an optional 4th field of alternate
 * names separated by "|": DOMAIN-SUFFIX,bt.cn,宝塔面板,宝塔|BT Panel
 *
 * Requires Node >= 22.6 (native TypeScript type stripping). Zero dependencies.
 *
 *   node build.ts                  build from sources/ only
 *   node build.ts --with-optional  also include optional/
 *   node build.ts --check          validate only: parse + conflict detection, write nothing
 */

import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { join, basename, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

// ---------------------------------------------------------------------------
// Types (erasable-only TS: no enum / namespace / parameter properties)
// ---------------------------------------------------------------------------

const TYPES = ['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'REGEX'] as const;
type RuleType = (typeof TYPES)[number];

interface Rule {
  type: RuleType;
  pattern: string;
  name: string;
  /** alternate names (abbreviations, other-language form, former name); empty when absent */
  alternateNames: string[];
  /** source file stem, e.g. "ai-cn" */
  category: string;
  /** true when the rule comes from optional/ rather than sources/ */
  optional: boolean;
}

interface Problem {
  level: 'error' | 'warn' | 'info';
  message: string;
}

interface BuildResult {
  rules: Rule[];
  problems: Problem[];
}

const ROOT = dirname(fileURLToPath(import.meta.url));
const SOURCE_DIR = join(ROOT, 'sources');
const OPTIONAL_DIR = join(ROOT, 'optional');
const DIST_DIR = join(ROOT, 'dist');
const META_VERSION = readVersion();

function readVersion(): string {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  return pkg.version;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9_]([a-z0-9-_]{0,61}[a-z0-9_])?\.)+[a-z0-9_]([a-z0-9-_]{0,61}[a-z0-9_])?$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

class ParseError extends Error {}

function parseLine(raw: string, file: string, lineNo: number, optional: boolean): { rule?: Rule; comment?: string } {
  const line = raw.trim();
  if (!line) return {};
  if (line.startsWith('#')) return { comment: line.slice(1).trim() };

  // "# ..." trailing comment is allowed only when preceded by whitespace
  const hashIdx = findTrailingComment(line);
  const body = hashIdx >= 0 ? line.slice(0, hashIdx).trim() : line;

  const parts = body.split(',').map((p) => p.trim());
  if (parts.length !== 3 && parts.length !== 4) {
    throw new ParseError(`${file}:${lineNo}: expected TYPE,pattern,name[,alt1|alt2…] — got "${raw}"`);
  }
  const [typeRaw, pattern, name, altField] = parts;
  if (!(TYPES as readonly string[]).includes(typeRaw)) {
    throw new ParseError(`${file}:${lineNo}: unknown rule type "${typeRaw}" (use ${TYPES.join(', ')})`);
  }
  const type = typeRaw as RuleType;
  if (!pattern) throw new ParseError(`${file}:${lineNo}: empty pattern`);
  if (!name) throw new ParseError(`${file}:${lineNo}: empty name`);
  if (/[,\n\r]/.test(name)) throw new ParseError(`${file}:${lineNo}: name must not contain commas`);
  if (CONTROL_RE.test(name) || CONTROL_RE.test(pattern)) {
    throw new ParseError(`${file}:${lineNo}: control characters are not allowed`);
  }
  if (type === 'DOMAIN' || type === 'DOMAIN-SUFFIX') {
    if (!DOMAIN_RE.test(pattern.toLowerCase())) {
      throw new ParseError(`${file}:${lineNo}: "${pattern}" is not a valid hostname`);
    }
  }
  if (type === 'REGEX') {
    try {
      new RegExp(pattern);
    } catch (e) {
      throw new ParseError(`${file}:${lineNo}: invalid regex "${pattern}": ${(e as Error).message}`);
    }
  }
  if (type === 'DOMAIN-KEYWORD' && pattern.includes('.')) {
    throw new ParseError(`${file}:${lineNo}: DOMAIN-KEYWORD should be a bare keyword (no dots) — use DOMAIN-SUFFIX for domains`);
  }

  const alternateNames = parseAlternateNames(altField, name, file, lineNo);

  return {
    rule: {
      type,
      pattern: type === 'REGEX' || type === 'DOMAIN-KEYWORD' ? pattern : pattern.toLowerCase(),
      name,
      alternateNames,
      category: basename(file, '.txt'),
      optional,
    },
  };
}

/** Parse the optional 4th field: alternate names separated by "|". Absent field → []. */
function parseAlternateNames(field: string | undefined, name: string, file: string, lineNo: number): string[] {
  if (field === undefined) return [];
  if (!field) {
    throw new ParseError(`${file}:${lineNo}: empty alternate names — write name,alt1|alt2 or drop the 4th field`);
  }
  const seen = new Set<string>();
  return field.split('|').map((raw) => {
    const alt = raw.trim();
    if (!alt) throw new ParseError(`${file}:${lineNo}: empty alternate name in "${field}"`);
    if (CONTROL_RE.test(alt)) throw new ParseError(`${file}:${lineNo}: control characters are not allowed`);
    if (alt === name) throw new ParseError(`${file}:${lineNo}: alternate name "${alt}" duplicates the name`);
    if (seen.has(alt)) throw new ParseError(`${file}:${lineNo}: duplicate alternate name "${alt}"`);
    seen.add(alt);
    return alt;
  });
}

/** Find a "#" that starts a trailing comment: must be at start or preceded by whitespace. */
function findTrailingComment(line: string): number {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '#' && (i === 0 || /\s/.test(line[i - 1]))) return i;
  }
  return -1;
}

function parseFile(path: string, optional: boolean): { rules: Rule[]; comments: string[] } {
  const text = readFileSync(path, 'utf8');
  const file = relative(ROOT, path);
  const rules: Rule[] = [];
  const comments: string[] = [];
  text.split(/\r?\n/).forEach((raw, idx) => {
    const parsed = parseLine(raw, file, idx + 1, optional);
    if (parsed.comment !== undefined) comments.push(parsed.comment);
    if (parsed.rule) rules.push(parsed.rule);
  });
  return { rules, comments };
}

function listRuleFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.txt') && statSync(join(dir, f)).isFile())
    .sort()
    .map((f) => join(dir, f));
}

// ---------------------------------------------------------------------------
// Conflict detection
// ---------------------------------------------------------------------------

function keyOf(r: Rule): string {
  return `${r.type} ${r.pattern}`;
}

/** " [a | b]" when the rule has alternate names, "" otherwise — for conflict messages. */
function altLabel(r: Rule): string {
  return r.alternateNames.length ? ` [${r.alternateNames.join(' | ')}]` : '';
}

function sameAlternateNames(a: Rule, b: Rule): boolean {
  return a.alternateNames.length === b.alternateNames.length && a.alternateNames.every((x, i) => x === b.alternateNames[i]);
}

function analyze(rules: Rule[]): BuildResult {
  const problems: Problem[] = [];
  const seen = new Map<string, Rule>();
  const out: Rule[] = [];

  for (const r of rules) {
    const k = keyOf(r);
    const prev = seen.get(k);
    if (prev) {
      if (prev.name === r.name && sameAlternateNames(prev, r)) {
        problems.push({ level: 'warn', message: `duplicate ${k} = "${r.name}" in ${prev.category} & ${r.category}; kept once` });
        continue;
      }
      problems.push({
        level: 'error',
        message: `conflict: ${k} is "${prev.name}"${altLabel(prev)} (${prev.category}) but also "${r.name}"${altLabel(r)} (${r.category})`,
      });
      continue;
    }
    seen.set(k, r);
    out.push(r);
  }

  // A DOMAIN rule shadowed by a DOMAIN-SUFFIX with a different name is fine
  // (the more specific one wins) — just make it visible.
  const suffixes = out.filter((r) => r.type === 'DOMAIN-SUFFIX');
  for (const d of out.filter((r) => r.type === 'DOMAIN')) {
    const covering = suffixes.filter((s) => d.pattern === s.pattern || d.pattern.endsWith('.' + s.pattern));
    const differing = covering.filter((s) => s.name !== d.name);
    if (differing.length) {
      problems.push({
        level: 'info',
        message: `${d.pattern} = "${d.name}" overrides ${differing.map((s) => `${s.pattern}="${s.name}"`).join(', ')}`,
      });
    }
  }

  return { rules: out, problems };
}

function priorityIndex(type: RuleType): number {
  return TYPES.indexOf(type);
}

/** Stable ordering: DOMAIN, DOMAIN-SUFFIX (longest first), DOMAIN-KEYWORD (longest first), REGEX (file order). */
function sortRules(rules: Rule[]): Rule[] {
  return rules
    .map((r, i) => ({ r, i }))
    .sort((a, b) => {
      const p = priorityIndex(a.r.type) - priorityIndex(b.r.type);
      if (p !== 0) return p;
      if (a.r.type === 'DOMAIN-SUFFIX' || a.r.type === 'DOMAIN-KEYWORD') {
        const L = b.r.pattern.length - a.r.pattern.length;
        if (L !== 0) return L;
      }
      return a.i - b.i;
    })
    .map((x) => x.r);
}

// ---------------------------------------------------------------------------
// Exporters
// ---------------------------------------------------------------------------

const q = JSON.stringify; // string escaping shared by JSON / TOML / YAML

function metaJson(withOptional: boolean) {
  return {
    name: 'site-name-rules',
    version: META_VERSION,
    license: 'CC-BY-4.0',
    generator: 'build.ts',
    includes_optional: withOptional,
    count: 0,
  };
}

function exportJson(rules: Rule[], withOptional: boolean): string {
  const meta = { ...metaJson(withOptional), count: rules.length };
  return JSON.stringify({ meta, rules }, null, 2) + '\n';
}

function exportSimpleJson(rules: Rule[], withOptional: boolean): string {
  const domain: Record<string, string> = {};
  const suffix: Record<string, string> = {};
  for (const r of rules) {
    if (r.type === 'DOMAIN') domain[r.pattern] = r.name;
    else if (r.type === 'DOMAIN-SUFFIX') suffix[r.pattern] = r.name;
  }
  const meta = { ...metaJson(withOptional), count: Object.keys(domain).length + Object.keys(suffix).length };
  return JSON.stringify({ meta, domain, suffix }, null, 2) + '\n';
}

function exportToml(rules: Rule[], withOptional: boolean): string {
  const lines: string[] = [];
  lines.push('[meta]');
  lines.push(`name = ${q('site-name-rules')}`);
  lines.push(`version = ${q(META_VERSION)}`);
  lines.push(`license = ${q('CC-BY-4.0')}`);
  lines.push(`includes_optional = ${withOptional}`);
  lines.push(`count = ${rules.length}`);
  lines.push('');
  for (const r of rules) {
    lines.push('[[rules]]');
    lines.push(`type = ${q(r.type)}`);
    lines.push(`pattern = ${q(r.pattern)}`);
    lines.push(`name = ${q(r.name)}`);
    lines.push(`alternateNames = [${r.alternateNames.map(q).join(', ')}]`);
    lines.push(`category = ${q(r.category)}`);
    lines.push(`optional = ${r.optional}`);
    lines.push('');
  }
  return lines.join('\n');
}

function exportYaml(rules: Rule[], withOptional: boolean): string {
  const lines: string[] = [];
  lines.push('%YAML 1.2');
  lines.push('---');
  lines.push('meta:');
  lines.push(`  name: ${q('site-name-rules')}`);
  lines.push(`  version: ${q(META_VERSION)}`);
  lines.push(`  license: ${q('CC-BY-4.0')}`);
  lines.push(`  includes_optional: ${withOptional}`);
  lines.push(`  count: ${rules.length}`);
  lines.push('rules:');
  for (const r of rules) {
    lines.push(`  - { type: ${q(r.type)}, pattern: ${q(r.pattern)}, name: ${q(r.name)}, alternateNames: [${r.alternateNames.map(q).join(', ')}], category: ${q(r.category)}, optional: ${r.optional} }`);
  }
  return lines.join('\n') + '\n';
}

function exportSearxngJs(rules: Rule[], withOptional: boolean): { text: string; skipped: number } {
  const suffix = rules.filter((r) => r.type === 'DOMAIN-SUFFIX');
  const skipped = rules.length - suffix.length;
  const byCat = new Map<string, Rule[]>();
  for (const r of suffix) {
    if (!byCat.has(r.category)) byCat.set(r.category, []);
    byCat.get(r.category)!.push(r);
  }
  const lines: string[] = [];
  lines.push('/* Generated by site-name-rules build.ts — do not edit by hand.');
  lines.push(`   Source: https://github.com/iewnfod/why-no-site-names  (v${META_VERSION}${withOptional ? ', with optional' : ''})`);
  lines.push('   Data: CC BY 4.0. Domain suffix -> display name; longest suffix wins. */');
  lines.push('');
  lines.push('var SITE_NAMES = {');
  const cats = [...byCat.keys()];
  cats.forEach((cat, ci) => {
    lines.push(`  // ${cat}`);
    const rs = byCat.get(cat)!;
    rs.forEach((r, ri) => {
      const comma = ci === cats.length - 1 && ri === rs.length - 1 ? '' : ',';
      lines.push(`  ${q(r.pattern)}: ${q(r.name)}${comma}`);
    });
    if (ci !== cats.length - 1) lines.push('');
  });
  lines.push('};');
  lines.push('');
  return { text: lines.join('\n'), skipped };
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

function build(withOptional: boolean): { files: Map<string, string>; result: BuildResult; skipped: number } {
  const files = [
    ...listRuleFiles(SOURCE_DIR).map((p) => ({ p, optional: false })),
    ...(withOptional ? listRuleFiles(OPTIONAL_DIR).map((p) => ({ p, optional: true })) : []),
  ];
  if (!files.length) {
    console.error('no rule files found');
    process.exit(1);
  }

  const all: Rule[] = [];
  for (const { p, optional } of files) {
    const { rules } = parseFile(p, optional);
    all.push(...rules);
  }

  const result = analyze(all);
  const sorted = sortRules(result.rules);

  const out = new Map<string, string>();
  out.set('site-names.json', exportJson(sorted, withOptional));
  out.set('site-names.simple.json', exportSimpleJson(sorted, withOptional));
  out.set('site-names.toml', exportToml(sorted, withOptional));
  out.set('site-names.yaml', exportYaml(sorted, withOptional));
  const sx = exportSearxngJs(sorted, withOptional);
  out.set('searxng/site-names.js', sx.text);

  return { files: out, result, skipped: sx.skipped };
}

function report(result: BuildResult): boolean {
  let hasError = false;
  for (const p of result.problems) {
    const tag = p.level === 'error' ? 'ERROR' : p.level === 'warn' ? 'WARN ' : 'INFO ';
    console.error(`${tag} ${p.message}`);
    if (p.level === 'error') hasError = true;
  }
  return hasError;
}

function main(argv: string[]): number {
  const withOptional = argv.includes('--with-optional');
  const check = argv.includes('--check');

  const { files, result, skipped } = build(withOptional);
  const hasError = report(result);
  if (hasError) {
    console.error('\nbuild aborted: fix the conflicts above');
    return 1;
  }

  if (check) {
    console.log(`OK  ${result.rules.length} rules valid${withOptional ? ' (with optional)' : ''}`);
    return 0;
  }

  for (const [name, content] of files) {
    const path = join(DIST_DIR, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  const counts = countByType(result.rules);
  console.log(
    `built ${result.rules.length} rules → dist/  ` +
      `(DOMAIN ${counts.DOMAIN}, DOMAIN-SUFFIX ${counts['DOMAIN-SUFFIX']}, DOMAIN-KEYWORD ${counts['DOMAIN-KEYWORD']}, REGEX ${counts.REGEX}` +
      `${withOptional ? ', including optional/' : ''})`,
  );
  if (skipped) console.log(`note: ${skipped} non-DOMAIN-SUFFIX rule(s) are not included in searxng/site-names.js`);
  return 0;
}

function countByType(rules: Rule[]): Record<RuleType, number> {
  const c: Record<RuleType, number> = { DOMAIN: 0, 'DOMAIN-SUFFIX': 0, 'DOMAIN-KEYWORD': 0, REGEX: 0 };
  for (const r of rules) c[r.type]++;
  return c;
}

process.exit(main(process.argv.slice(2)));
