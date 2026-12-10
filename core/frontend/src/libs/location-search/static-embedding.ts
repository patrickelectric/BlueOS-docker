// model2vec style static embeddings: look up one vector per token and average them.
// Plain JS, so it works on http pages without WebGPU, WASM threads or a secure context.
import UnigramTokenizer from './tokenizer'

export interface Embedder {
  embed(text: string): Float32Array | Promise<Float32Array>
}

export function normalize(vector: Float32Array): Float32Array {
  let norm = 0
  for (const value of vector) norm += value * value
  norm = Math.sqrt(norm) || 1
  return vector.map((value) => value / norm)
}

export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0
  for (let index = 0; index < a.length; index += 1) sum += a[index] * b[index]
  return sum
}

export class StaticEmbedder implements Embedder {
  readonly tokenizer: UnigramTokenizer

  constructor(
    pieces: string[],
    scores: ArrayLike<number>,
    private scales: Float32Array,
    private vectors: Int8Array,
    readonly dim: number,
  ) {
    this.tokenizer = new UnigramTokenizer(pieces, scores)
  }

  // Assets written by scripts/location-search/build-static-model.ts
  static async load(base_url: string): Promise<StaticEmbedder> {
    const [vocab, buffer] = await Promise.all([
      fetch(`${base_url}/static-model.json`).then((response) => response.json()),
      fetch(`${base_url}/static-model.bin`).then((response) => response.arrayBuffer()),
    ])
    return StaticEmbedder.fromAssets(vocab, buffer)
  }

  static fromAssets(vocab: { pieces: string[], scores: number[], dim: number }, buffer: ArrayBuffer): StaticEmbedder {
    const count = vocab.pieces.length
    return new StaticEmbedder(
      vocab.pieces,
      vocab.scores,
      new Float32Array(buffer, 0, count),
      new Int8Array(buffer, count * 4, count * vocab.dim),
      vocab.dim,
    )
  }

  embed(text: string): Float32Array {
    const result = new Float32Array(this.dim)
    for (const id of this.tokenizer.tokenize(text)) {
      const scale = this.scales[id]
      const offset = id * this.dim
      for (let index = 0; index < this.dim; index += 1) {
        result[index] += this.vectors[offset + index] * scale
      }
    }
    return normalize(result)
  }
}
