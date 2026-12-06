import { describe, expect, it } from "vitest";
import { StemDecodeError, StemLoader, type StemVariant } from "../../src/audio/stemLoader";

const stems = [
  { name: "instrumental", path: "stems/instrumental.flac" },
  { name: "lead", path: "stems/lead.flac" },
  { name: "backing", path: "stems/backing.flac" },
];

/** A fake browser that decodes only the given variants. Bytes carry the variant name. */
function browser(decodable: StemVariant[]) {
  const fetched: string[] = [];
  let active = 0;
  let maxActive = 0;
  const deps = {
    signal: new AbortController().signal,
    fetchStem: async (path: string, variant: StemVariant) => {
      fetched.push(`${path}:${variant}`);
      return new TextEncoder().encode(variant).buffer as ArrayBuffer;
    },
    decode: async (bytes: ArrayBuffer) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active--;
      const variant = new TextDecoder().decode(bytes) as StemVariant;
      if (!decodable.includes(variant)) throw new DOMException("Unable to decode audio data", "EncodingError");
      return { duration: 10, variant } as unknown as AudioBuffer;
    },
  };
  return { deps, fetched, maxActive: () => maxActive };
}

describe("stem loader", () => {
  it("uses the original FLAC when the browser decodes it", async () => {
    const b = browser(["original", "mp3", "mp3-mono"]);
    const loader = new StemLoader();
    const result = await loader.load(stems, b.deps);
    expect(result.map((r) => r.name)).toEqual(["instrumental", "lead", "backing"]);
    expect(b.fetched).toEqual(stems.map((s) => `${s.path}:original`));
    expect(loader.variant).toBe("original");
  });

  it("falls back to MP3 on a browser without FLAC, and remembers it for later songs", async () => {
    const b = browser(["mp3", "mp3-mono"]);
    const loader = new StemLoader();
    await loader.load(stems, b.deps);
    expect(b.fetched).toEqual([
      "stems/instrumental.flac:original",
      "stems/instrumental.flac:mp3",
      "stems/lead.flac:mp3",
      "stems/backing.flac:mp3",
    ]);
    expect(loader.variant).toBe("mp3");

    b.fetched.length = 0;
    await loader.load(stems, b.deps);
    expect(b.fetched.every((f) => f.endsWith(":mp3"))).toBe(true);
  });

  it("goes down to mono MP3 as a last resort", async () => {
    const b = browser(["mp3-mono"]);
    const loader = new StemLoader();
    await loader.load(stems, b.deps);
    expect(loader.variant).toBe("mp3-mono");
  });

  it("decodes one stem at a time to keep memory low", async () => {
    const b = browser(["original"]);
    await new StemLoader().load(stems, b.deps);
    expect(b.maxActive()).toBe(1);
  });

  it("explains what failed when nothing can be decoded", async () => {
    const b = browser([]);
    const error = await new StemLoader().load(stems, b.deps).catch((e) => e);
    expect(error).toBeInstanceOf(StemDecodeError);
    expect(error.message).toContain("EncodingError");
  });

  it("does not retry other formats when the server refuses the request", async () => {
    const b = browser(["original"]);
    const refused = Object.assign(new Error("unauthorized"), { info: { code: "UNAUTHORIZED" } });
    b.deps.fetchStem = async () => {
      throw refused;
    };
    await expect(new StemLoader().load(stems, b.deps)).rejects.toBe(refused);
  });

  it("reports progress up to 1", async () => {
    const b = browser(["original"]);
    const seen: number[] = [];
    await new StemLoader().load(stems, { ...b.deps, onProgress: (f) => seen.push(f) });
    expect(seen.at(-1)).toBe(1);
  });
});
