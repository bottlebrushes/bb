import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { loadStaticEmbeddingModel } from "../../../src/services/threads/thread-search/static-embedding-model.js";

const modelDir = "/home/daniel/.cache/huggingface/hub/models--minishlab--potion-retrieval-32M/snapshots/6fc8051fab2a1e0ee76689cf08c853792ac285e7";
const fixturePath = new URL("./static-embedding-reference.json", import.meta.url);

describe.skipIf(!existsSync(modelDir))("static embedding model", () => {
  it("matches model2vec reference vectors", async () => {
    const model = await loadStaticEmbeddingModel(modelDir);
    const fixture = JSON.parse(await readFile(fixturePath, "utf8")) as {
      cases: Array<{ text: string; vector: number[] }>;
    };
    expect(model.dimensions).toBe(512);
    expect(model.encode("")).toBeNull();
    expect(model.encode("   ")).toBeNull();
    for (const { text, vector } of fixture.cases) {
      const actual = model.encode(text);
      expect(actual).not.toBeNull();
      let dot = 0;
      let actualNorm = 0;
      let expectedNorm = 0;
      for (let i = 0; i < vector.length; i++) {
        dot += actual![i] * vector[i];
        actualNorm += actual![i] * actual![i];
        expectedNorm += vector[i] * vector[i];
      }
      expect(dot / Math.sqrt(actualNorm * expectedNorm)).toBeGreaterThanOrEqual(0.999);
    }
  });
});
