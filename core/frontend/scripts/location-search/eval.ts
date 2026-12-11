// Measures how often the expected place shows up for vague questions, per search variant
import { readFileSync, statSync } from 'fs'
import { join } from 'path'

import { LocationSearch } from '../../src/libs/location-search/search'
import { Embedder, StaticEmbedder } from '../../src/libs/location-search/static-embedding'
import { buildIndex } from './build-index'

const frontend = join(import.meta.dir, '../..')
const assets = join(frontend, 'public/assets/location-search')
const questions: { query: string, expected: string[] }[] = JSON.parse(
  readFileSync(join(import.meta.dir, 'eval-questions.json'), 'utf8'),
)
function size(path: string): string {
  return `${(statSync(path).size / 1024 / 1024).toFixed(2)} MB`
}
const verbose = process.argv.includes('--verbose')

const entries = buildIndex()
const static_embedder = StaticEmbedder.fromAssets(
  JSON.parse(readFileSync(join(assets, 'static-model.json'), 'utf8')),
  new Uint8Array(readFileSync(join(assets, 'static-model.bin'))).buffer,
)

const variants: [string, Embedder | undefined, number][] = [
  ['lexical', undefined, 0],
  ['static only', static_embedder, 1],
  ['lexical + static', static_embedder, 0.4],
]

console.log(`${entries.length} entries, ${questions.length} questions\n`)
for (const [name, embedder, weight] of variants) {
  const search = new LocationSearch(entries, embedder, weight)
  let start = performance.now()
  await search.embedEntries()
  const index_time = performance.now() - start
  let top1 = 0
  let top3 = 0
  const failures: string[] = []
  start = performance.now()
  for (const { query, expected } of questions) {
    const places = (await search.search(query, 3)).map((result) => result.entry.place_en)
    if (expected.includes(places[0])) top1 += 1
    if (places.some((place) => expected.includes(place))) top3 += 1
    else failures.push(`  ${query} -> ${places.join(' | ')}`)
  }
  const latency = (performance.now() - start) / questions.length
  console.log(`${name.padEnd(18)} top1 ${top1}/${questions.length}  top3 ${top3}/${questions.length}`
    + `  ${latency.toFixed(1)} ms/query  entry vectors ${(index_time / 1000).toFixed(1)} s`)
  if (verbose) console.log(failures.join('\n'))
}

console.log(`
assets:
  index.json            ${size(join(assets, 'index.json'))}
  static-model.bin      ${size(join(assets, 'static-model.bin'))}
  static-model.json     ${size(join(assets, 'static-model.json'))}
  minisearch (esm)      ${size(join(frontend, 'node_modules/minisearch/dist/es/index.js'))}`)
