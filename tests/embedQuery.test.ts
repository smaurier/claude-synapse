import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";

// 10/12/2026 : un prompt partait entier au modèle. Le tokenizer coupe à 512
// tokens, le modèle a été entraîné sur 128 : entre les deux il travaille hors
// de ce qu'il a appris (1 à 2 s par prompt long mesurées sur le poste pro),
// et au-delà de 512 la fin du prompt était perdue. Le prompt est désormais
// découpé comme la mémoire, en 4 fenêtres au plus réparties sur tout le texte.

const extractorCalls: Array<string | string[]> = [];

/** One token per character; the "model" maps a text to [length, first char code]. */
function fakeTransformers(): Record<string, unknown> {
  const vectorOf = (text: string): number[] => [text.length, text.charCodeAt(0)];
  return {
    env: {},
    AutoTokenizer: {
      from_pretrained: async () => ({
        encode: (text: string) => Array.from(text, (ch) => ch.charCodeAt(0)),
        decode: (ids: number[]) => String.fromCharCode(...ids),
      }),
    },
    pipeline: async () => async (input: string | string[]) => {
      extractorCalls.push(input);
      const texts = Array.isArray(input) ? input : [input];
      const rows = texts.map((t) => {
        const v = vectorOf(t);
        const n = Math.hypot(...v);
        return v.map((x) => x / n);
      });
      return { data: Float32Array.from(rows.flat()), dims: [texts.length, 2] };
    },
  };
}

let provider: typeof import("../src/rag/embeddingProvider.js");

beforeAll(async () => {
  vi.resetModules();
  vi.doMock("@huggingface/transformers", fakeTransformers);
  provider = await import("../src/rag/embeddingProvider.js");
});

afterAll(() => {
  vi.doUnmock("@huggingface/transformers");
});

describe("un chargement du modèle raté", () => {
  it("n'est pas gardé en cache : l'appel suivant réessaie (le serveur de rappel vit des heures)", async () => {
    let attempts = 0;
    vi.resetModules();
    vi.doMock("@huggingface/transformers", () => {
      const base = fakeTransformers();
      return {
        ...base,
        AutoTokenizer: {
          from_pretrained: async (...args: unknown[]) => {
            attempts += 1;
            if (attempts === 1) throw new Error("téléchargement interrompu");
            return (base.AutoTokenizer as { from_pretrained: (...a: unknown[]) => Promise<unknown> }).from_pretrained(...args);
          },
        },
      };
    });
    const fresh = await import("../src/rag/embeddingProvider.js");

    await expect(fresh.embedQuery("une question qui échoue d'abord")).rejects.toThrow(/interrompu/);
    await expect(fresh.embedQuery("la même question, plus tard")).resolves.toHaveLength(2);
    expect(attempts).toBe(2);

    vi.resetModules();
    vi.doMock("@huggingface/transformers", fakeTransformers);
  });
});

describe("spreadPick", () => {
  it("garde tout quand il y a assez de place", () => {
    expect(provider.spreadPick([1, 2, 3], 4)).toEqual([1, 2, 3]);
  });

  it("répartit sur toute la longueur, début et fin compris", () => {
    expect(provider.spreadPick([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4)).toEqual([0, 3, 6, 9]);
  });
});

describe("meanUnitVector", () => {
  it("fait la moyenne des lignes puis renormalise", () => {
    const mean = provider.meanUnitVector([1, 0, 0, 1], 2, 2);

    expect(mean[0]).toBeCloseTo(Math.SQRT1_2);
    expect(mean[1]).toBeCloseTo(Math.SQRT1_2);
  });
});

describe("embedQuery", () => {
  it("un prompt qui tient dans une fenêtre part entier, exactement comme avant", async () => {
    extractorCalls.length = 0;
    const prompt = "une question courte sur le chat";

    const vector = await provider.embedQuery(prompt);

    expect(extractorCalls).toEqual([prompt]);
    expect(vector).toEqual(await provider.embedLocal(prompt));
  });

  it("un prompt long part en 4 fenêtres au plus, du début à la fin du texte", async () => {
    extractorCalls.length = 0;
    const prompt = `${"a".repeat(300)}${"b".repeat(300)}${"z".repeat(300)}`;

    await provider.embedQuery(prompt);

    const sent = extractorCalls[0];
    expect(Array.isArray(sent)).toBe(true);
    expect(sent).toHaveLength(provider.MAX_QUERY_WINDOWS);
    expect((sent as string[]).every((w) => w.length <= 124)).toBe(true);
    expect((sent as string[])[0]?.startsWith("a")).toBe(true);
    expect((sent as string[]).at(-1)?.endsWith("z")).toBe(true);
  });

  it("rend un vecteur unitaire", async () => {
    const vector = await provider.embedQuery("x".repeat(1000));

    expect(Math.hypot(...vector)).toBeCloseTo(1);
  });
});
