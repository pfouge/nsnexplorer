#!/usr/bin/env node
// Checks src/lib/service-intros.json against scripts/intro-facts.json.
// Usage (from web/): node scripts/check-intros.mjs
// Exits 1 and lists every problem found; prints "OK ..." and exits 0 when clean.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const introsPath = join(here, '..', 'src', 'lib', 'service-intros.json');
const factsPath = join(here, 'intro-facts.json');

const intros = JSON.parse(readFileSync(introsPath, 'utf8'));
const facts = JSON.parse(readFileSync(factsPath, 'utf8'));

const LETTERS = 'A B C D F G H J K L M N P Q R S T U V W X Y Z'.split(' ');
const EXPECTED = [...LETTERS, 'guides-index'];
const MIN_WORDS = 175;
const MAX_WORDS = 215;
const HYPE = [
  'amazing', 'best', 'comprehensive', 'cutting-edge', 'delve', 'effortless', 'empower', 'essential',
  'game-changer', 'groundbreaking', 'incredible', 'leverage', 'powerful', 'revolutionary', 'robust',
  'seamless', 'seamlessly', 'stunning', 'transformative', 'ultimate', 'unlock', 'unparalleled',
  'vibrant', 'world-class', 'journey', 'landscape', 'tapestry', 'navigate', 'crucial', 'vital',
];
const NGRAM = 7;
const NGRAM_MAX_PAGES = 3;

const problems = [];
const wordCounts = {};

// Keys
for (const k of EXPECTED) if (!(k in intros)) problems.push(`missing key: ${k}`);
for (const k of Object.keys(intros)) if (!EXPECTED.includes(k)) problems.push(`extra key: ${k}`);
for (const k of EXPECTED) if (!(k in facts)) problems.push(`facts missing key: ${k}`);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const hypeRes = HYPE.map((w) => [w, new RegExp(`(^|[^a-z-])${escapeRe(w)}([^a-z-]|$)`, 'i')]);

const sentenceOwners = new Map(); // normalized sentence -> Set(keys)
const ngramOwners = new Map(); // ngram -> Set(keys)

for (const key of EXPECTED) {
  const value = intros[key];
  if (value === undefined) continue;
  if (!Array.isArray(value) || value.length !== 3 || !value.every((p) => typeof p === 'string' && p.trim())) {
    problems.push(`${key}: value must be an array of exactly 3 non-empty strings`);
    continue;
  }
  const text = value.join('\n');
  const words = value.flatMap((p) => p.trim().split(/\s+/)).filter(Boolean);
  wordCounts[key] = words.length;
  if (words.length < MIN_WORDS || words.length > MAX_WORDS) {
    problems.push(`${key}: ${words.length} words (want ${MIN_WORDS}-${MAX_WORDS})`);
  }
  if (/—/.test(text)) problems.push(`${key}: contains an em dash`);
  if (/–/.test(text)) problems.push(`${key}: contains an en dash`);
  if (/<[a-z][^>]*>|\]\(|\*\*|https?:\/\//i.test(text)) problems.push(`${key}: looks like HTML, markdown or a link`);
  for (const [w, re] of hypeRes) if (re.test(text)) problems.push(`${key}: hype word "${w}"`);

  // Sentences (shared across pages is a problem)
  for (const p of value) {
    for (const s of p.split(/(?<=[.!?])\s+/)) {
      const norm = s.trim().toLowerCase();
      if (!norm) continue;
      if (!sentenceOwners.has(norm)) sentenceOwners.set(norm, new Set());
      sentenceOwners.get(norm).add(key);
    }
  }

  // 7-word runs, per paragraph
  const seen = new Set();
  for (const p of value) {
    const toks = p.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
    for (let i = 0; i + NGRAM <= toks.length; i++) {
      const g = toks.slice(i, i + NGRAM).join(' ');
      if (seen.has(g)) continue;
      seen.add(g);
      if (!ngramOwners.has(g)) ngramOwners.set(g, new Set());
      ngramOwners.get(g).add(key);
    }
  }

  // Named codes and quoted titles must be in this page's facts
  const names = Array.isArray(facts[key]?.names) ? facts[key].names.map(String) : [];
  const nameSet = new Set(names.map((n) => n.trim().toLowerCase()));
  const nameWords = new Set(names.flatMap((n) => n.split(/[^A-Za-z0-9]+/)).filter(Boolean));
  for (const m of text.matchAll(/\b[A-Z][A-Z0-9]{3}\b/g)) {
    const tok = m[0];
    if (nameSet.has(tok.toLowerCase()) || nameWords.has(tok)) continue;
    problems.push(`${key}: code-like token "${tok}" is not in this page's facts names`);
  }
  for (const m of text.matchAll(/"([^"]+)"/g)) {
    const t = m[1].trim().toLowerCase();
    if (!nameSet.has(t)) problems.push(`${key}: quoted title "${m[1]}" is not in this page's facts names`);
  }
}

for (const [s, owners] of sentenceOwners) {
  if (owners.size > 1) problems.push(`sentence on ${owners.size} pages (${[...owners].join(', ')}): "${s}"`);
}
for (const [g, owners] of ngramOwners) {
  if (owners.size > NGRAM_MAX_PAGES) problems.push(`7-word run on ${owners.size} pages (${[...owners].join(', ')}): "${g}"`);
}

const counts = Object.values(wordCounts);
const range = counts.length ? `words min ${Math.min(...counts)} max ${Math.max(...counts)}` : 'no pages';
if (problems.length) {
  console.error(problems.map((p) => `- ${p}`).join('\n'));
  console.error(`FAIL ${problems.length} problem(s); ${range}`);
  process.exit(1);
}
console.log(`OK ${Object.keys(wordCounts).length} pages; ${range}`);
