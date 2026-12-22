import type { Embedder } from "../ports";

function checked(vectors: unknown, count: number, dim: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count)
    throw new Error("embedder returned the wrong number of vectors");
  for (const vector of vectors) {
    if (
      !Array.isArray(vector) ||
      vector.length !== dim ||
      vector.some((x) => typeof x !== "number" || !Number.isFinite(x))
    ) {
      throw new Error(`embedder returned a vector that is not ${dim} finite numbers`);
    }
  }
  return vectors as number[][];
}

/** A model served by Cloudflare Workers AI, called through the Worker's AI binding. */
export function workersAiEmbedder(
  ai: { run(model: string, input: { text: string[] }): Promise<unknown> },
  model: string,
  dim: number,
): Embedder {
  return {
    model,
    dim,
    async embed(texts) {
      const result = (await ai.run(model, { text: texts })) as { data?: unknown };
      return checked(result.data, texts.length, dim);
    },
  };
}

/**
 * Any provider with an OpenAI-compatible `/embeddings` endpoint. Used by the
 * evaluation runner to compare models; the Worker uses the binding above.
 */
export function openAiCompatibleEmbedder(options: {
  baseUrl: string;
  apiKey: string;
  model: string;
  dim: number;
  fetch: typeof fetch;
  /** Sent as `dimensions` for models that support shortened vectors. */
  requestDimensions?: boolean;
}): Embedder {
  return {
    model: options.model,
    dim: options.dim,
    async embed(texts) {
      const response = await options.fetch(`${options.baseUrl.replace(/\/$/, "")}/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${options.apiKey}` },
        body: JSON.stringify({
          model: options.model,
          input: texts,
          ...(options.requestDimensions ? { dimensions: options.dim } : {}),
        }),
      });
      if (!response.ok) throw new Error(`embedding provider returned ${response.status}`);
      const body = (await response.json()) as { data?: { index: number; embedding: unknown }[] };
      const ordered = [...(body.data ?? [])]
        .sort((a, b) => a.index - b.index)
        .map((row) => row.embedding);
      return checked(ordered, texts.length, options.dim);
    },
  };
}
