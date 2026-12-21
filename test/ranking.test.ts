import { describe, expect, it } from "vitest";

import { escapeFts, fromBlob, rrf, toBlob, topBySimilarity } from "../src/memory/ranking";

describe("escapeFts", () => {
  it("should quote every term so FTS5 operators are treated as text", () => {
    expect(escapeFts('foo OR bar* "x"')).toBe('"foo" "OR" "bar*" """x"""');
  });

  it("should return empty string for blank input", () => {
    expect(escapeFts("   ")).toBe("");
  });
});

describe("rrf", () => {
  it("should rank an id found by several retrievers above one found by one", () => {
    const ranked = rrf([[1, 2], [2, 3], [2]]);
    expect(ranked[0].id).toBe(2);
    expect(ranked.map((r) => r.id).sort()).toEqual([1, 2, 3]);
  });

  it("should add score for each repeat of an id in one list, like the Python version", () => {
    const [top] = rrf([[7, 7]]);
    expect(top.score).toBeCloseTo(1 / 61 + 1 / 62);
  });
});

describe("topBySimilarity", () => {
  it("should return keys ordered by dot product, best first", () => {
    const q = Float32Array.from([1, 0]);
    const items = [
      { key: "a", vector: Float32Array.from([0, 1]) },
      { key: "b", vector: Float32Array.from([1, 0]) },
      { key: "c", vector: Float32Array.from([0.7, 0.7]) },
    ];
    expect(topBySimilarity(q, items, 2)).toEqual(["b", "c"]);
  });
});

describe("blob round trip", () => {
  it("should keep every float of an embedding", () => {
    const v = Array.from({ length: 1536 }, (_, i) => i / 1536);
    expect(Array.from(fromBlob(toBlob(v)))).toEqual(Array.from(Float32Array.from(v)));
  });
});
