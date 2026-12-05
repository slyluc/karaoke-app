/**
 * Join-link and singer-name handling. Pure: storage and location are passed in.
 */

/** The hub trims names to this length (`MAX_NAME_LENGTH` in the reference hub). */
export const MAX_NAME_LENGTH = 24;

export const STORAGE_KEYS = {
  name: "karaoke.mobile.name",
  clientId: "karaoke.mobile.clientId",
  connId: "karaoke.mobile.connId",
  prefs: "karaoke.mobile.prefs",
} as const;

/** The minimal part of `Storage` this module needs (so tests can pass a plain object). */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** A storage that never throws: private browsing and blocked storage degrade to "not remembered". */
export function safeStorage(storage: KeyValueStore | undefined | null): KeyValueStore {
  const memory = new Map<string, string>();
  return {
    getItem(key) {
      try {
        const value = storage?.getItem(key);
        if (value !== null && value !== undefined) return value;
      } catch {
        /* fall through to memory */
      }
      return memory.get(key) ?? null;
    },
    setItem(key, value) {
      memory.set(key, value);
      try {
        storage?.setItem(key, value);
      } catch {
        /* remembered for this page only */
      }
    },
    removeItem(key) {
      memory.delete(key);
      try {
        storage?.removeItem(key);
      } catch {
        /* nothing to do */
      }
    },
  };
}

/** The room token from a join link (`…/m/?t=<token>`), or null when it is missing or empty. */
export function readToken(search: string): string | null {
  const token = new URLSearchParams(search).get("t");
  if (token === null) return null;
  const trimmed = token.trim();
  return trimmed === "" ? null : trimmed;
}

/** Collapse whitespace and cut to the hub's limit, exactly as the hub will. */
export function cleanName(raw: string): string {
  // Array.from keeps emoji and other astral characters whole when cutting.
  const collapsed = raw.split(/\s+/).filter(Boolean).join(" ");
  return Array.from(collapsed).slice(0, MAX_NAME_LENGTH).join("").trim();
}

export function isValidName(raw: string): boolean {
  return cleanName(raw).length > 0;
}

export function loadName(storage: KeyValueStore): string | null {
  const stored = storage.getItem(STORAGE_KEYS.name);
  if (stored === null) return null;
  const name = cleanName(stored);
  return name === "" ? null : name;
}

export function saveName(storage: KeyValueStore, raw: string): string {
  const name = cleanName(raw);
  if (name === "") storage.removeItem(STORAGE_KEYS.name);
  else storage.setItem(STORAGE_KEYS.name, name);
  return name;
}

/**
 * The last WebRTC `connId` this device used, kept per clientId so the number keeps
 * increasing across page reloads (a host that remembers a higher number would otherwise
 * ignore our first offer as stale).
 */
export function loadConnId(storage: KeyValueStore, clientId: string): number {
  try {
    const raw = storage.getItem(STORAGE_KEYS.connId);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as { clientId?: unknown; connId?: unknown };
    if (parsed.clientId !== clientId) return 0;
    const connId = Number(parsed.connId);
    return Number.isInteger(connId) && connId > 0 ? connId : 0;
  } catch {
    return 0;
  }
}

export function saveConnId(storage: KeyValueStore, clientId: string, connId: number): void {
  storage.setItem(STORAGE_KEYS.connId, JSON.stringify({ clientId, connId }));
}

/** The certificate setup page: plain HTTP on port 8080 of the same machine. */
export function setupUrl(hostname: string): string {
  const host = hostname.includes(":") && !hostname.startsWith("[") ? `[${hostname}]` : hostname;
  return `http://${host}:8080/setup`;
}

export interface Prefs {
  holdToTalk: boolean;
}

export const DEFAULT_PREFS: Prefs = { holdToTalk: false };

export function loadPrefs(storage: KeyValueStore): Prefs {
  try {
    const raw = storage.getItem(STORAGE_KEYS.prefs);
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<Prefs>;
    return { holdToTalk: parsed.holdToTalk === true };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function savePrefs(storage: KeyValueStore, prefs: Prefs): void {
  storage.setItem(STORAGE_KEYS.prefs, JSON.stringify(prefs));
}
