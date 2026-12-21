// Pure ranking helpers shared by the store and the tests.

export const EMBEDDING_DIM = 1536;

/** Quote every term so user text cannot inject FTS5 query syntax. Same rule as the Python version. */
export function escapeFts(text: string): string {
  return text
    .split(/\s+/)
    .filter(Boolean)
    .map((t) => `"${t.replaceAll('"', '""')}"`)
    .join(" ");
}

/** OpenAI embeddings are unit length, so cosine similarity is the dot product. */
export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}

/** Ids of the `limit` vectors most similar to `query`, best first. */
export function topBySimilarity<T>(
  query: Float32Array,
  items: Iterable<{ key: T; vector: Float32Array }>,
  limit: number,
): T[] {
  const scored: { key: T; score: number }[] = [];
  for (const item of items) scored.push({ key: item.key, score: dot(query, item.vector) });
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.key);
}

/** Reciprocal Rank Fusion over several ranked lists of memory ids. A list may repeat an id. */
export function rrf(lists: number[][], k = 60): { id: number; score: number }[] {
  const scores = new Map<number, number>();
  for (const list of lists) {
    list.forEach((id, i) => scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1)));
  }
  return [...scores.entries()].map(([id, score]) => ({ id, score })).sort((a, b) => b.score - a.score);
}

export function toBlob(vector: number[] | Float32Array): ArrayBuffer {
  const f = vector instanceof Float32Array ? vector : Float32Array.from(vector);
  return f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength) as ArrayBuffer;
}

export function fromBlob(blob: ArrayBuffer): Float32Array {
  return new Float32Array(blob);
}
