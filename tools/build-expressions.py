#!/usr/bin/env python3
"""Builds public/expressions.json — the app's built-in Expression list.

Sources (in tools/expressions/):
  *.json  files in the import format: {"items": [{idiom, meaning_ko, meaning_en, category, level, example, example_ko}]}
  *.txt   one per line:  idiom|meaning_ko|meaning_en|cat|level|example|example_ko
          cat: v=verb phrase p=prepositional phrase a=adverbial phrase c=conjunctional phrase
               j=adjective phrase n=noun phrase i=idiom
The idiom (lower-cased, trimmed) is the key; the first source wins (json files are read first).
Output: compact rows [idiom, meaning_ko, meaning_en, category, level, example, example_ko, ([[more_example, ko], …] optional)].
Usage: python3 tools/build-expressions.py
"""
import json, pathlib, re, sys

ROOT = pathlib.Path(__file__).resolve().parent
SRC = ROOT / 'expressions'
OUT = ROOT.parent / 'public' / 'expressions.json'
CATS = {'v': 'verb phrase', 'p': 'prepositional phrase', 'a': 'adverbial phrase', 'c': 'conjunctional phrase',
        'j': 'adjective phrase', 'n': 'noun phrase', 'i': 'idiom'}

def key(s): return re.sub(r'\s+', ' ', s.strip().lower())

rows, seen, dups = [], set(), []
def add(it, where):
    k = key(it['idiom'])
    if not k: return
    if k in seen: dups.append(f'{where}: {it["idiom"]}'); return
    seen.add(k)
    rows.append([it['idiom'].strip(), it.get('meaning_ko', ''), it.get('meaning_en', ''), it.get('category', ''),
                 int(it.get('level') or 0), it.get('example', ''), it.get('example_ko', '')]
                + ([[[m.get('example', ''), m.get('example_ko', '')] for m in it['more_example'] if m.get('example')]] if it.get('more_example') else []))

for f in sorted(SRC.glob('*.json')):
    for it in json.loads(f.read_text())['items']: add(it, f.name)
for f in sorted(SRC.glob('*.txt')):
    for n, line in enumerate(f.read_text().splitlines(), 1):
        if not line.strip() or line.startswith('#'): continue
        p = line.split('|')
        if len(p) != 7 or p[3] not in CATS: sys.exit(f'{f.name}:{n}: bad line: {line}')
        add({'idiom': p[0], 'meaning_ko': p[1], 'meaning_en': p[2], 'category': CATS[p[3]], 'level': p[4],
             'example': p[5], 'example_ko': p[6]}, f'{f.name}:{n}')

rows.sort(key=lambda r: key(r[0]))
OUT.write_text(json.dumps({'v': 1, 'rows': rows}, ensure_ascii=False, separators=(',', ':')))
print(f'{len(rows)} expressions → {OUT.relative_to(ROOT.parent)} ({OUT.stat().st_size // 1024} KB); {len(dups)} duplicates skipped')
if '-v' in sys.argv: print('\n'.join(dups))
