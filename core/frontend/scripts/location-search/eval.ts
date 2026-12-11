// Measures how often the expected place shows up for vague questions, per search variant.
// eval-questions.json is the first small set, eval-questions-large.json is written from issue
// and forum phrasing. Usage: bun scripts/location-search/eval.ts [--verbose]
import { readFileSync, statSync } from 'fs'
import { join } from 'path'

import { LocationSearch } from '../../src/libs/location-search/search'
import { Embedder, StaticEmbedder } from '../../src/libs/location-search/static-embedding'
import { buildIndex } from './build-index'

interface Question { query: string, expected: string[] }

const frontend = join(import.meta.dir, '../..')
const assets = join(frontend, 'public/assets/location-search')
const sets: [string, Question[]][] = ['eval-questions.json', 'eval-questions-large.json'].map((name) => [
  name.replace('eval-questions', 'small').replace('.json', '').replace('small-large', 'large'),
  JSON.parse(readFileSync(join(import.meta.dir, name), 'utf8')),
])
function size(path: string): string {
  return `${(statSync(path).size / 1024 / 1024).toFixed(2)} MB`
}
const verbose = process.argv.includes('--verbose')

const entries = buildIndex()
const places = new Set(entries.map((entry) => entry.place_en))
const static_embedder = StaticEmbedder.fromAssets(
  JSON.parse(readFileSync(join(assets, 'static-model.json'), 'utf8')),
  new Uint8Array(readFileSync(join(assets, 'static-model.bin'))).buffer,
)

const variants: [string, Embedder | undefined, number][] = [
  ['lexical', undefined, 0],
  ['static only', static_embedder, 1],
  ['lexical + static', static_embedder, 0.4],
]

console.log(`${entries.length} entries, ${places.size} places, `
  + `${entries.filter((entry) => entry.anchor?.includes('testid')).length} data-testid anchors`)
for (const [set_name, questions] of sets) {
  const unreachable = questions.filter(({ expected }) => !expected.some((place) => places.has(place)))
  console.log(`\n== ${set_name}: ${questions.length} questions, ${unreachable.length} without a place in the index`)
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
      const found = (await search.search(query, 3)).map((result) => result.entry.place_en)
      if (expected.includes(found[0])) top1 += 1
      if (found.some((place) => expected.includes(place))) top3 += 1
      else failures.push(`  ${query} [${expected.join(' | ')}] -> ${found.join(' | ')}`)
    }
    const latency = (performance.now() - start) / questions.length
    console.log(`${name.padEnd(18)} top1 ${top1}/${questions.length}  top3 ${top3}/${questions.length}`
      + `  ${latency.toFixed(1)} ms/query  entry vectors ${(index_time / 1000).toFixed(1)} s`)
    if (verbose) console.log(failures.join('\n'))
  }
}

console.log(`\nassets: index ${size(join(assets, 'index.json'))}, model ${size(join(assets, 'static-model.bin'))}`)
