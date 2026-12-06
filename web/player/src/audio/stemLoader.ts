/**
 * Download and decode stems, falling back to formats that weaker browsers can decode.
 *
 * Stems are stored as FLAC. Many smart-TV browsers cannot decode FLAC with Web Audio, or run
 * out of memory decoding three full stems. So each stem is tried as:
 *   1. the original FLAC,
 *   2. an MP3 the server converts on request (much smaller download),
 *   3. a mono MP3 (half the decoded memory).
 * The first variant that works on this browser is remembered, so later songs start there.
 * Stems are loaded one after another to keep the peak memory low.
 */

export type StemVariant = "original" | "mp3" | "mp3-mono";
export const STEM_VARIANTS: readonly StemVariant[] = ["original", "mp3", "mp3-mono"];

export interface StemRequest<N extends string> {
  name: N;
  path: string;
}

export interface StemLoaderDeps {
  fetchStem: (path: string, variant: StemVariant, signal: AbortSignal) => Promise<ArrayBuffer>;
  decode: (bytes: ArrayBuffer) => Promise<AudioBuffer>;
  signal: AbortSignal;
  /** Called after every finished download or decode, with the share of the work done. */
  onProgress?: (fraction: number) => void;
}

/** Thrown when no variant of a stem could be decoded by this browser. */
export class StemDecodeError extends Error {
  constructor(readonly stem: string, readonly causes: string[]) {
    super(`This screen's browser could not decode the audio (${causes.join("; ")}).`);
    this.name = "StemDecodeError";
  }
}

function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new DOMException("Loading was cancelled", "AbortError");
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.name && error.name !== "Error" ? `${error.name}: ${error.message}` : error.message;
  return String(error);
}

/** Errors that mean "this browser cannot decode these bytes" (rather than network or server trouble). */
function isDecodeFailure(error: unknown): boolean {
  if (error && typeof error === "object" && "info" in error) return false; // a REST failure
  if (error instanceof DOMException && error.name === "AbortError") return false;
  return true;
}

export class StemLoader {
  /** Index into STEM_VARIANTS of the first variant worth trying on this browser. */
  private start = 0;

  get variant(): StemVariant {
    return STEM_VARIANTS[this.start];
  }

  async load<N extends string>(stems: StemRequest<N>[], deps: StemLoaderDeps): Promise<{ name: N; buffer: AudioBuffer }[]> {
    const results: { name: N; buffer: AudioBuffer }[] = [];
    const steps = stems.length * 2;
    let done = 0;
    const step = () => deps.onProgress?.(Math.min(1, ++done / steps));

    for (const { name, path } of stems) {
      const causes: string[] = [];
      let buffer: AudioBuffer | null = null;
      for (let index = this.start; index < STEM_VARIANTS.length && buffer === null; index++) {
        aborted(deps.signal);
        const bytes = await deps.fetchStem(path, STEM_VARIANTS[index], deps.signal);
        aborted(deps.signal);
        try {
          buffer = await deps.decode(bytes);
        } catch (error) {
          if (!isDecodeFailure(error)) throw error;
          causes.push(`${STEM_VARIANTS[index]}: ${describe(error)}`);
          continue;
        }
        // Remember what works; stems already loaded in a richer variant stay as they are.
        this.start = index;
      }
      if (buffer === null) throw new StemDecodeError(name, causes);
      step();
      step();
      results.push({ name, buffer });
    }
    aborted(deps.signal);
    return results;
  }
}
