import MiniSearch from 'minisearch'

import { dot, Embedder, normalize } from './static-embedding'
import synonyms from './synonyms.json'
import { Entry } from './types'

export interface Result {
  entry: Entry
  score: number
}

// Question words carry no meaning for lexical matching, the embeddings still see them
const stopwords = new Set(`
  a an and are can do does for from how i in is it my of on or the this to what where which why with
  como da das de do dos e em esta eu meu minha na no nos o onde os para por pra qual que se sobre um uma
`.trim().split(/\s+/))

// Pages that mention a bit of everything win vague queries they can't answer
const catch_all_places = new Set([
  'Main',
  'Wizard',
  'Extensions',
  'Vehicle Setup',
  'Vehicle Setup › Configure',
  'Vehicle Setup › Overview',
  'Vehicle Reboot Required Tray Menu',
])
const catch_all_default = 0.7

function foldTerm(term: string): string {
  return term.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase()
}

function expandSynonyms(query: string): string {
  const table = synonyms as Record<string, string[]>
  const extra = query.split(/\s+/).flatMap((word) => table[foldTerm(word)] ?? [])
  return [query, ...extra].join(' ')
}

export class LocationSearch {
  private lexical = new MiniSearch<Entry & { id: number }>({
    fields: ['en', 'pt', 'place_en', 'place_pt'],
    processTerm: (term) => {
      const folded = foldTerm(term)
      return folded.length > 1 && !stopwords.has(folded) ? folded : null
    },
  })

  private vectors: Float32Array[] = []

  // semantic_weight 0 means lexical only
  constructor(
    private entries: Entry[],
    private embedder?: Embedder,
    private semantic_weight = 0.4,
    private catch_all_weight = catch_all_default,
  ) {
    this.lexical.addAll(entries.map((entry, id) => ({ ...entry, id })))
  }

  // Entry vectors mix the string itself with the place it lives in
  async embedEntries(): Promise<void> {
    if (!this.embedder) return
    const { embedder } = this
    this.vectors = await Promise.all(this.entries.map(async (entry) => {
      const text = await embedder.embed(`${entry.en} ${entry.pt}`)
      const place = await embedder.embed(`${entry.place_en} ${entry.place_pt}`)
      return normalize(text.map((value, index) => value + 0.5 * place[index]))
    }))
  }

  async search(query: string, limit = 5): Promise<Result[]> {
    const scores = new Float32Array(this.entries.length)
    const lexical = this.lexical.search(expandSynonyms(query), {
      // Short words are acronyms or particles: "SD" must not turn into "SDP" or "ID" into "IDE"
      fuzzy: (term) => term.length >= 4 && 0.2,
      prefix: (term) => term.length >= 3,
      boost: { en: 2, pt: 2 },
    })
    const lexical_max = lexical[0]?.score ?? 1
    for (const result of lexical) {
      scores[result.id] = (1 - this.semantic_weight) * result.score / lexical_max
    }
    if (this.embedder && this.vectors.length > 0 && this.semantic_weight > 0) {
      const query_vector = await this.embedder.embed(query)
      const semantic = this.vectors.map((vector) => dot(vector, query_vector))
      // Cosine ranges differ a lot between models, so only how far above average an entry is counts
      const mean = semantic.reduce((sum, value) => sum + value, 0) / semantic.length
      const range = Math.max(...semantic) - mean || 1
      semantic.forEach((value, id) => { scores[id] += this.semantic_weight * Math.max(0, value - mean) / range })
    }
    // One result per place, the best entry tells what to highlight
    const best = new Map<string, Result>()
    scores.forEach((score, id) => {
      const entry = this.entries[id]
      const place = `${entry.path}|${entry.place_en}`
      const weighted = catch_all_places.has(entry.place_en) ? score * this.catch_all_weight : score
      if (weighted > 0 && weighted > (best.get(place)?.score ?? 0)) best.set(place, { entry, score: weighted })
    })
    return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit)
  }
}
