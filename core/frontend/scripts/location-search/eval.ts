// Measures how often the expected place shows up for vague questions, per search variant.
// eval-real.json is the main set: real forum and issue titles, with the forum thread frequency.
// The hand-written sets only run with --old: eval-questions.json is the first small set,
// eval-questions-large.json is written from issue and forum phrasing, eval-natural*.json are
// casual search box queries. eval-holdout.json is kept out of tuning and only runs with --holdout.
// Usage: bun scripts/location-search/eval.ts [--verbose] [--old] [--holdout] [--sweep]
import { readFileSync, statSync } from 'fs'
import { join } from 'path'

import { LocationSearch } from '../../src/libs/location-search/search'
import { Embedder, StaticEmbedder } from '../../src/libs/location-search/static-embedding'
import { buildIndex } from './build-index'

interface Question { query: string, expected: string[], lang?: string, frequency?: number, doubtful?: boolean }

const frontend = join(import.meta.dir, '../..')
const assets = join(frontend, 'public/assets/location-search')
const set_files: [string, string][] = [
  ['real', 'eval-real.json'],
  ...process.argv.includes('--old') ? [
    ['large', 'eval-questions-large.json'],
    ['small', 'eval-questions.json'],
    ['natural', 'eval-natural.json'],
    ['natural-en', 'eval-natural-en.json'],
  ] as [string, string][] : [],
  ...process.argv.includes('--holdout') ? [['holdout', 'eval-holdout.json'] as [string, string]] : [],
]
const sets: [string, Question[]][] = set_files.map(([name, file]) => [
  name,
  JSON.parse(readFileSync(join(import.meta.dir, file), 'utf8')),
])
function size(path: string): string {
  return `${(statSync(path).size / 1024 / 1024).toFixed(2)} MB`
}
const verbose = process.argv.includes('--verbose')

const entries = buildIndex()
const places = new Set(entries.map((entry) => entry.place_en))
function loadStatic(name: string): StaticEmbedder {
  return StaticEmbedder.fromAssets(
    JSON.parse(readFileSync(join(assets, `${name}.json`), 'utf8')),
    new Uint8Array(readFileSync(join(assets, `${name}.bin`))).buffer,
  )
}
const static_embedder = loadStatic('static-model')

const variants: [string, Embedder | undefined, number][] = [
  ['lexical', undefined, 0],
  ['static only', static_embedder, 1],
  ['lexical + static', static_embedder, 0.4],
]

// The catch-all down-weight is on in the app, off shows what it is worth
const runs = variants.flatMap(([name, embedder, weight]) => [['on', 0.7], ['off', 1]].map(
  ([catch_all, catch_all_weight]) => [name, embedder, weight, catch_all, catch_all_weight] as
    [string, Embedder | undefined, number, string, number],
))

console.log(`${entries.length} entries, ${places.size} places, `
  + `${entries.filter((entry) => entry.anchor?.includes('testid')).length} data-testid anchors`)
for (const [set_name, questions] of sets) {
  const unreachable = questions.filter(({ expected }) => !expected.some((place) => places.has(place)))
  console.log(`\n== ${set_name}: ${questions.length} questions, ${unreachable.length} without a place in the index`)
  for (const [name, embedder, weight, catch_all, catch_all_weight] of runs) {
    const search = new LocationSearch(entries, embedder, weight, catch_all_weight)
    let start = performance.now()
    await search.embedEntries()
    const index_time = performance.now() - start
    let top1 = 0
    let top3 = 0
    // Real questions come with how often the forum asks them, so common ones count more
    let weighted = [0, 0, 0]
    let clean = [0, 0, 0]
    const by_lang: Record<string, number[]> = {}
    const failures: string[] = []
    start = performance.now()
    for (const { query, expected, lang, frequency, doubtful } of questions) {
      const found = (await search.search(query, 3)).map((result) => result.entry.place_en)
      const hit1 = expected.includes(found[0])
      const hit3 = found.some((place) => expected.includes(place))
      if (lang) {
        by_lang[lang] ??= [0, 0, 0]
        by_lang[lang][0] += 1
        by_lang[lang][1] += Number(hit1)
        by_lang[lang][2] += Number(hit3)
      }
      if (hit1) top1 += 1
      if (hit3) top3 += 1
      if (frequency) {
        weighted = [weighted[0] + frequency, weighted[1] + Number(hit1) * frequency, weighted[2] + Number(hit3) * frequency]
      }
      if (!doubtful) clean = [clean[0] + 1, clean[1] + Number(hit1), clean[2] + Number(hit3)]
      if (!hit3) failures.push(`  ${query} [${expected.join(' | ')}] -> ${found.join(' | ')}`)
    }
    const split = Object.entries(by_lang)
      .map(([lang, [count, one, three]]) => `  ${lang} ${one}/${three} of ${count}`).join('')
    const latency = (performance.now() - start) / questions.length
    const percent = (part: number, total: number): string => `${(100 * part / total).toFixed(1)}%`
    const extra = weighted[0] > 0
      ? `  weighted ${percent(weighted[1], weighted[0])}/${percent(weighted[2], weighted[0])}`
        + `  without doubtful ${clean[1]}/${clean[2]} of ${clean[0]}`
      : ''
    console.log(`${name.padEnd(18)} catch-all ${catch_all.padEnd(3)}`
      + ` top1 ${top1}/${questions.length}  top3 ${top3}/${questions.length}`
      + `  ${percent(top1, questions.length)}/${percent(top3, questions.length)}${extra}`
      + `  ${latency.toFixed(1)} ms/query${split}`)
    if (verbose) console.log(failures.join('\n'))
  }
}

if (process.argv.includes('--sweep')) {
  const large = sets.find(([name]) => name === 'large')?.[1] ?? []
  console.log('\n== hybrid weight sweep on large (needs --old)')
  for (const weight of [0.2, 0.3, 0.4, 0.5, 0.6, 0.7]) {
    const search = new LocationSearch(entries, static_embedder, weight)
    await search.embedEntries()
    let top1 = 0
    let top3 = 0
    for (const { query, expected } of large) {
      const found = (await search.search(query, 3)).map((result) => result.entry.place_en)
      if (expected.includes(found[0])) top1 += 1
      if (found.some((place) => expected.includes(place))) top3 += 1
    }
    console.log(`w=${weight}  top1 ${top1}  top3 ${top3}`)
  }
}

console.log(`\nassets: index ${size(join(assets, 'index.json'))}, model ${size(join(assets, 'static-model.bin'))}`)
