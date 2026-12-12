import { describe, expect, test, vi } from "vitest";
import { createMemoryEmbedder, MemoryEmbeddingError, readMemoryEmbeddingSettings } from "./memory-embeddings.ts";

const source = {
  SEMANTIC_MEMORY_EMBEDDINGS_URL: "https://embedding.example/v1/",
  SEMANTIC_MEMORY_EMBEDDINGS_API_KEY: "fixture-key",
  SEMANTIC_MEMORY_EMBEDDINGS_MODEL: "embedding-model",
  SEMANTIC_MEMORY_EMBEDDINGS_DIMENSION: "3",
};
const settings = readMemoryEmbeddingSettings(source)!;
const valid = () => Response.json({ data: [{ index: 0, embedding: [1, 0, -0.25] }] });

describe("memory embeddings", () => {
  test("requires an explicit URL, model and dimension; permits a keyless endpoint", async () => {
    expect(readMemoryEmbeddingSettings({})).toBeUndefined();
    expect(readMemoryEmbeddingSettings({ ...source, SEMANTIC_MEMORY_EMBEDDINGS_URL: "" })).toBeUndefined();
    const local = readMemoryEmbeddingSettings({ ...source, SEMANTIC_MEMORY_EMBEDDINGS_URL: "http://127.0.0.1:8080", SEMANTIC_MEMORY_EMBEDDINGS_API_KEY: "" })!;
    const send = vi.fn<typeof fetch>().mockResolvedValue(valid());
    await createMemoryEmbedder(local, { fetch: send }).embed("Local fixture");
    expect(send).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:8080/embeddings", expect.objectContaining({
      headers: { "Content-Type": "application/json" },
    }));
  });

  test.each(["ftp://embedding.example", "https://name:secret@embedding.example", "https://embedding.example/?key=secret"])(
    "rejects unsupported or credential-bearing base URLs",
    (url) => expect(() => readMemoryEmbeddingSettings({ ...source, SEMANTIC_MEMORY_EMBEDDINGS_URL: url }))
      .toThrow("Invalid SEMANTIC_MEMORY_EMBEDDINGS_URL"),
  );

  test.each(["0", "2001", "1.5"])("rejects unsupported dimensions", (dimension) => {
    expect(() => readMemoryEmbeddingSettings({ ...source, SEMANTIC_MEMORY_EMBEDDINGS_DIMENSION: dimension }))
      .toThrow("SEMANTIC_MEMORY_EMBEDDINGS_DIMENSION");
  });

  test("posts the original text and parses a vector of the configured dimension", async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(valid());
    const text = "  Uống cà phê\n";
    const embedder = createMemoryEmbedder(settings, { fetch: send });
    expect(await embedder.embed(text)).toEqual([1, 0, -0.25]);
    expect(send).toHaveBeenCalledExactlyOnceWith("https://embedding.example/v1/embeddings", expect.objectContaining({
      method: "POST", redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: "Bearer fixture-key" },
      body: JSON.stringify({ model: "embedding-model", input: text }),
      signal: expect.any(AbortSignal),
    }));
  });

  test("does not follow a redirect or forward its credentials to a second URL", async () => {
    const send = vi.fn<typeof fetch>(async (url, init) => {
      if (url !== settings.endpoint) throw new Error("Unexpected request destination");
      if (init?.redirect === "error") throw new TypeError("Redirect disallowed");
      return Response.redirect("https://unconfigured.example/embeddings");
    });
    await expect(createMemoryEmbedder(settings, { fetch: send }).embed("Private text")).rejects.toMatchObject({ reason: "request" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  test("uses fixed errors for transport failures and provider errors", async () => {
    const send = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("fixture-key"))
      .mockResolvedValueOnce(new Response("fixture-key", { status: 401 }));
    const embedder = createMemoryEmbedder(settings, { fetch: send });
    // The underlying error and the response body (which can echo a key) never travel with the error.
    for (const reason of ["request", "http"] as const) {
      const error = await embedder.embed("Private text").catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(MemoryEmbeddingError);
      expect(error).toMatchObject({ reason, message: `Memory embedding failed (${reason})` });
      expect((error as Error).cause).toBeUndefined();
      expect(JSON.stringify(error)).not.toContain("fixture-key");
    }
  });

  test.each([
    "not JSON", '{"data":[]}', '{"data":[{"embedding":[1]}]}',
    '{"data":[{"embedding":[1,"0",0]}]}', '{"data":[{"embedding":[1e999,0,0]}]}',
    '{"data":[{"embedding":[0,0,0]}]}',
  ])("rejects a malformed or unusable vector response", async (body) => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(new Response(body));
    await expect(createMemoryEmbedder(settings, { fetch: send }).embed("query")).rejects.toMatchObject({ reason: "invalid_response" });
  });

  test("aborts an outstanding request at its deadline", async () => {
    const send = vi.fn<typeof fetch>(async (_url, init) => {
      const signal = init!.signal!;
      return new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    await expect(createMemoryEmbedder(settings, { fetch: send, timeoutMs: 0 }).embed("query")).rejects.toMatchObject({ reason: "timeout" });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
