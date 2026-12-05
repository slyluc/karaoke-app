import { describe, expect, it } from "vitest";
import {
  MAX_NAME_LENGTH,
  STORAGE_KEYS,
  cleanName,
  isValidName,
  loadConnId,
  loadName,
  loadPrefs,
  readToken,
  safeStorage,
  saveConnId,
  saveName,
  savePrefs,
  setupUrl,
  type KeyValueStore,
} from "../../src/lib/join";

function memory(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

describe("readToken", () => {
  it("reads the t parameter of the join link", () => {
    expect(readToken("?t=abc123")).toBe("abc123");
    expect(readToken("?debug=x&t=tok-en_1")).toBe("tok-en_1");
    expect(readToken("?t=%20padded%20")).toBe("padded");
  });
  it("is null when the link has no token", () => {
    expect(readToken("")).toBeNull();
    expect(readToken("?t=")).toBeNull();
    expect(readToken("?t=%20")).toBeNull();
    expect(readToken("?token=abc")).toBeNull();
  });
});

describe("names", () => {
  it("collapses whitespace and trims, as the hub does", () => {
    expect(cleanName("  Sam   the\tSinger \n")).toBe("Sam the Singer");
  });
  it("cuts at the hub's limit without splitting an emoji", () => {
    expect(MAX_NAME_LENGTH).toBe(24);
    expect(cleanName("x".repeat(40))).toHaveLength(24);
    const emoji = "\u{1F3A4}".repeat(30);
    expect(Array.from(cleanName(emoji))).toHaveLength(24);
    expect(cleanName(emoji)).toBe("\u{1F3A4}".repeat(24));
    expect(cleanName("a".repeat(23) + " b")).toBe("a".repeat(23));
  });
  it("rejects names that are empty after cleaning", () => {
    expect(isValidName("   ")).toBe(false);
    expect(isValidName("")).toBe(false);
    expect(isValidName(" A ")).toBe(true);
  });
  it("remembers the name on the device", () => {
    const store = memory();
    expect(loadName(store)).toBeNull();
    expect(saveName(store, "  Mia  ")).toBe("Mia");
    expect(store.data.get(STORAGE_KEYS.name)).toBe("Mia");
    expect(loadName(store)).toBe("Mia");
    saveName(store, "   ");
    expect(loadName(store)).toBeNull();
  });
});

describe("connId storage", () => {
  it("continues per clientId and starts over for another", () => {
    const store = memory();
    expect(loadConnId(store, "cli_aaaaaaaa")).toBe(0);
    saveConnId(store, "cli_aaaaaaaa", 5);
    expect(loadConnId(store, "cli_aaaaaaaa")).toBe(5);
    expect(loadConnId(store, "cli_bbbbbbbb")).toBe(0);
  });
  it("survives rubbish in storage", () => {
    const store = memory();
    store.setItem(STORAGE_KEYS.connId, "not json");
    expect(loadConnId(store, "cli_aaaaaaaa")).toBe(0);
    store.setItem(STORAGE_KEYS.connId, JSON.stringify({ clientId: "cli_aaaaaaaa", connId: -3 }));
    expect(loadConnId(store, "cli_aaaaaaaa")).toBe(0);
    store.setItem(STORAGE_KEYS.connId, JSON.stringify({ clientId: "cli_aaaaaaaa", connId: "7" }));
    expect(loadConnId(store, "cli_aaaaaaaa")).toBe(7);
  });
});

describe("prefs", () => {
  it("round-trips hold-to-talk and defaults to off", () => {
    const store = memory();
    expect(loadPrefs(store)).toEqual({ holdToTalk: false });
    savePrefs(store, { holdToTalk: true });
    expect(loadPrefs(store)).toEqual({ holdToTalk: true });
    store.setItem(STORAGE_KEYS.prefs, "{broken");
    expect(loadPrefs(store)).toEqual({ holdToTalk: false });
  });
});

describe("safeStorage", () => {
  it("falls back to memory when storage throws (private browsing)", () => {
    const broken: KeyValueStore = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    const store = safeStorage(broken);
    expect(store.getItem("k")).toBeNull();
    store.setItem("k", "v");
    expect(store.getItem("k")).toBe("v");
    store.removeItem("k");
    expect(store.getItem("k")).toBeNull();
  });
  it("works with no storage at all", () => {
    const store = safeStorage(null);
    store.setItem("k", "v");
    expect(store.getItem("k")).toBe("v");
  });
});

describe("setupUrl", () => {
  it("points at plain HTTP port 8080 on the same host", () => {
    expect(setupUrl("192.168.1.20")).toBe("http://192.168.1.20:8080/setup");
    expect(setupUrl("karaoke-pc.local")).toBe("http://karaoke-pc.local:8080/setup");
    expect(setupUrl("fe80::1")).toBe("http://[fe80::1]:8080/setup");
  });
});
