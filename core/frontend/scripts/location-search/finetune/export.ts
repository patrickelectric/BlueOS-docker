// Tokenizes the index and the real eval questions with the app's own tokenizer, so train.py
// trains the exact token ids the browser will look up.
// Usage: bun scripts/location-search/finetune/export.ts <out.json> [model name, default static-model]
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

import UnigramTokenizer from '../../../src/libs/location-search/tokenizer'
import { buildIndex } from '../build-index'

const [out, name = 'static-model'] = process.argv.slice(2)
const assets = join(import.meta.dir, '../../../public/assets/location-search')
const { pieces, scores } = JSON.parse(readFileSync(join(assets, `${name}.json`), 'utf8'))
const tokenizer = new UnigramTokenizer(pieces, scores)
const folds = JSON.parse(readFileSync(join(import.meta.dir, '../eval-real-folds.json'), 'utf8'))
const real = JSON.parse(readFileSync(join(import.meta.dir, '../eval-real.json'), 'utf8'))
const group = new Map<string, string>()
for (const { cluster, queries } of folds.clusters) queries.forEach((query: string) => group.set(query, cluster))

writeFileSync(out, JSON.stringify({
  entries: buildIndex().map((entry) => ({
    place: entry.place_en,
    text: tokenizer.tokenize(`${entry.en} ${entry.pt}`),
    place_text: tokenizer.tokenize(`${entry.place_en} ${entry.place_pt}`),
  })),
  questions: real.map(({ query, expected }: { query: string, expected: string[] }) => ({
    query,
    expected,
    ids: tokenizer.tokenize(query),
    fold: folds.A.includes(query) ? 'A' : 'B',
    group: group.get(query) ?? query,
  })),
}))
console.log(`exported to ${out}`)
