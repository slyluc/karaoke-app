import { describe, expect, it } from "vitest";
import { ConnBook } from "../../src/rtc/connBook";
import { describeOpus, mungeAnswerSdp } from "../../src/rtc/sdp";

/** An audio answer the way Chrome writes it (shortened fingerprint and credentials). */
const CHROME_ANSWER = [
  "v=0",
  "o=- 5109583294853934839 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "a=msid-semantic: WMS",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8 13 110 126",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:Zx1q",
  "a=ice-pwd:0123456789abcdefghijklmn",
  "a=ice-options:trickle",
  "a=fingerprint:sha-256 AA:BB:CC",
  "a=setup:active",
  "a=mid:0",
  "a=extmap:1 urn:ietf:params:rtp-hdrext:ssrc-audio-level",
  "a=recvonly",
  "a=rtcp-mux",
  "a=rtpmap:111 opus/48000/2",
  "a=rtcp-fb:111 transport-cc",
  "a=fmtp:111 minptime=10;useinbandfec=1",
  "a=rtpmap:63 red/48000/2",
  "a=fmtp:63 111/111",
  "a=rtpmap:9 G722/8000",
  "a=rtpmap:0 PCMU/8000",
  "a=rtpmap:8 PCMA/8000",
  "a=rtpmap:13 CN/8000",
  "a=rtpmap:110 telephone-event/48000",
  "a=rtpmap:126 telephone-event/8000",
  "",
].join("\r\n");

describe("answer SDP munging", () => {
  it("adds ptime 10 and usedtx=0;stereo=0 to the Opus line, keeping what was there", () => {
    const out = mungeAnswerSdp(CHROME_ANSWER);
    const lines = out.split("\r\n");
    expect(lines).toContain("a=fmtp:111 minptime=10;useinbandfec=1;usedtx=0;stereo=0");
    expect(lines).toContain("a=ptime:10");
    expect(describeOpus(out)).toEqual({ ptime: 10, usedtx: "0", stereo: "0", payloadType: "111" });
    // ptime sits inside the audio section, right after the Opus fmtp line.
    expect(lines.indexOf("a=ptime:10")).toBe(lines.indexOf("a=fmtp:111 minptime=10;useinbandfec=1;usedtx=0;stereo=0") + 1);
  });

  it("changes nothing else", () => {
    const before = CHROME_ANSWER.split("\r\n");
    const after = mungeAnswerSdp(CHROME_ANSWER).split("\r\n");
    expect(after.length).toBe(before.length + 1);
    const untouched = after.filter((line) => line !== "a=ptime:10" && !line.startsWith("a=fmtp:111"));
    expect(untouched).toEqual(before.filter((line) => !line.startsWith("a=fmtp:111")));
    expect(after).toContain("a=fmtp:63 111/111"); // the RED line also mentions 111 but is not Opus
    expect(mungeAnswerSdp(CHROME_ANSWER).endsWith("\r\n")).toBe(true);
  });

  it("is idempotent", () => {
    const once = mungeAnswerSdp(CHROME_ANSWER);
    expect(mungeAnswerSdp(once)).toBe(once);
  });

  it("overrides stereo, DTX and ptime values that say otherwise", () => {
    const sdp = CHROME_ANSWER.replace("a=fmtp:111 minptime=10;useinbandfec=1", "a=fmtp:111 minptime=10;stereo=1;useinbandfec=1;usedtx=1").replace(
      "a=rtpmap:63 red/48000/2",
      "a=ptime:20\r\na=rtpmap:63 red/48000/2",
    );
    const out = mungeAnswerSdp(sdp);
    expect(out.split("\r\n")).toContain("a=fmtp:111 minptime=10;stereo=0;useinbandfec=1;usedtx=0");
    expect(out.match(/a=ptime:/g)).toHaveLength(1);
    expect(describeOpus(out).ptime).toBe(10);
  });

  it("adds an fmtp line when Opus has none", () => {
    const sdp = CHROME_ANSWER.replace("a=fmtp:111 minptime=10;useinbandfec=1\r\n", "");
    const lines = mungeAnswerSdp(sdp).split("\r\n");
    const rtpmap = lines.indexOf("a=rtpmap:111 opus/48000/2");
    expect(lines[rtpmap + 1]).toBe("a=fmtp:111 usedtx=0;stereo=0");
    expect(lines[rtpmap + 2]).toBe("a=ptime:10");
  });

  it("uses whatever payload type Opus has", () => {
    const sdp = CHROME_ANSWER.replace(/\b111\b/g, "96");
    expect(describeOpus(mungeAnswerSdp(sdp))).toEqual({ ptime: 10, usedtx: "0", stereo: "0", payloadType: "96" });
  });

  it("leaves video sections and Opus-less audio alone, and keeps LF line endings", () => {
    const video = ["m=video 9 UDP/TLS/RTP/SAVPF 96", "a=mid:1", "a=rtpmap:96 VP8/90000", "a=fmtp:96 x=1", ""].join("\n");
    const lf = CHROME_ANSWER.replace(/\r\n/g, "\n") + video;
    const out = mungeAnswerSdp(lf);
    expect(out.includes("\r")).toBe(false);
    expect(out.endsWith("a=rtpmap:96 VP8/90000\na=fmtp:96 x=1\n")).toBe(true);
    expect(out.match(/a=ptime:10/g)).toHaveLength(1);

    const noOpus = ["v=0", "m=audio 9 RTP/AVP 0", "a=rtpmap:0 PCMU/8000", ""].join("\r\n");
    expect(mungeAnswerSdp(noOpus)).toBe(noOpus);
    expect(mungeAnswerSdp("")).toBe("");
  });
});

describe("connId bookkeeping", () => {
  const A = "cli_aaaaaaaa";
  const B = "cli_bbbbbbbb";

  it("creates a connection for a phone's first offer", () => {
    const book = new ConnBook();
    expect(book.onOffer(A, 1)).toEqual({ action: "new", replaces: false });
    expect(book.currentOf(A)).toBe(1);
    expect(book.isLive(A)).toBe(true);
    expect(book.acceptsIce(A, 1)).toBe(true);
  });

  it("renegotiates the same connection when an offer repeats the current connId (ICE restart)", () => {
    const book = new ConnBook();
    book.onOffer(A, 3);
    expect(book.onOffer(A, 3)).toEqual({ action: "renegotiate" });
    expect(book.currentOf(A)).toBe(3);
  });

  it("replaces the connection when the phone starts over with a higher connId", () => {
    const book = new ConnBook();
    book.onOffer(A, 1);
    expect(book.onOffer(A, 2)).toEqual({ action: "new", replaces: true });
    expect(book.acceptsIce(A, 1)).toBe(false);
    expect(book.acceptsIce(A, 2)).toBe(true);
  });

  it("ignores stale offers, candidates and hangups", () => {
    const book = new ConnBook();
    book.onOffer(A, 5);
    expect(book.onOffer(A, 4)).toEqual({ action: "ignore" });
    expect(book.acceptsIce(A, 4)).toBe(false);
    expect(book.onHangup(A, 4)).toBe("ignore");
    expect(book.isLive(A)).toBe(true);
    expect(book.currentOf(A)).toBe(5);
  });

  it("ignores candidates for a connection it never saw an offer for", () => {
    const book = new ConnBook();
    expect(book.acceptsIce(A, 1)).toBe(false);
    book.onOffer(A, 1);
    expect(book.acceptsIce(A, 2)).toBe(false);
    expect(book.acceptsIce(B, 1)).toBe(false);
  });

  it("closes on a hangup for the current connId and then treats that attempt as over", () => {
    const book = new ConnBook();
    book.onOffer(A, 2);
    expect(book.onHangup(A, 2)).toBe("close");
    expect(book.isLive(A)).toBe(false);
    expect(book.acceptsIce(A, 2)).toBe(false);
    expect(book.onHangup(A, 2)).toBe("ignore"); // a repeated hangup has nothing left to close
    expect(book.onOffer(A, 1)).toEqual({ action: "ignore" });
    expect(book.onOffer(A, 3)).toEqual({ action: "new", replaces: false });
  });

  it("accepts a fresh offer that reuses the connId after a hangup", () => {
    const book = new ConnBook();
    book.onOffer(A, 2);
    book.onHangup(A, 2);
    expect(book.onOffer(A, 2)).toEqual({ action: "new", replaces: false });
  });

  it("treats connId null as everything with this peer, and lets the numbering start over", () => {
    const book = new ConnBook();
    book.onOffer(A, 7);
    expect(book.onHangup(A, null)).toBe("close");
    expect(book.currentOf(A)).toBe(0);
    // The phone reloaded its page and counts from 1 again.
    expect(book.onOffer(A, 1)).toEqual({ action: "new", replaces: false });
    expect(book.onHangup(B, null)).toBe("ignore");
  });

  it("keeps phones apart", () => {
    const book = new ConnBook();
    book.onOffer(A, 4);
    expect(book.onOffer(B, 1)).toEqual({ action: "new", replaces: false });
    book.onHangup(A, null);
    expect(book.isLive(B)).toBe(true);
    expect(book.liveClients()).toEqual([B]);
  });

  it("forgets a phone that left and everything when signalling drops", () => {
    const book = new ConnBook();
    book.onOffer(A, 4);
    book.onOffer(B, 2);
    book.markClosed(A);
    expect(book.isLive(A)).toBe(false);
    expect(book.currentOf(A)).toBe(4); // closed by the host: older messages stay stale
    book.forget(A);
    expect(book.currentOf(A)).toBe(0);
    book.reset();
    expect(book.liveClients()).toEqual([]);
    expect(book.onOffer(B, 1)).toEqual({ action: "new", replaces: false });
  });
});
