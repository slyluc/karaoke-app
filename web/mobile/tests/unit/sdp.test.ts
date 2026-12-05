import { describe, expect, it } from "vitest";
import { ensureLowDelayOpus, hasLowDelayOpus } from "../../src/mic/sdp";

const CHROME_ANSWER = [
  "v=0",
  "o=- 4611731400430051336 2 IN IP4 127.0.0.1",
  "s=-",
  "t=0 0",
  "a=group:BUNDLE 0",
  "m=audio 9 UDP/TLS/RTP/SAVPF 111 63 9 0 8",
  "c=IN IP4 0.0.0.0",
  "a=rtcp:9 IN IP4 0.0.0.0",
  "a=ice-ufrag:abcd",
  "a=ice-pwd:0123456789abcdef01234567",
  "a=fingerprint:sha-256 AA:BB",
  "a=setup:active",
  "a=mid:0",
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
  "",
].join("\r\n");

describe("ensureLowDelayOpus", () => {
  it("adds ptime 10 and usedtx=0;stereo=0 to the Opus line, keeping what was there", () => {
    const out = ensureLowDelayOpus(CHROME_ANSWER);
    expect(out).toContain("a=fmtp:111 minptime=10;useinbandfec=1;usedtx=0;stereo=0\r\n");
    expect(out).toContain("a=ptime:10\r\n");
    expect(out).toContain("a=fmtp:63 111/111\r\n"); // other codecs untouched
    expect(hasLowDelayOpus(out)).toBe(true);
    expect(out.endsWith("\r\n")).toBe(true);
    expect(out.split("\r\n").length).toBe(CHROME_ANSWER.split("\r\n").length + 1);
  });

  it("leaves a compliant answer exactly as it is", () => {
    const once = ensureLowDelayOpus(CHROME_ANSWER);
    expect(ensureLowDelayOpus(once)).toBe(once);
  });

  it("overrides values that go the other way", () => {
    const sdp = CHROME_ANSWER.replace("a=fmtp:111 minptime=10;useinbandfec=1", "a=fmtp:111 minptime=10; stereo=1; usedtx=1;useinbandfec=1").replace(
      "a=rtcp-mux",
      "a=rtcp-mux\r\na=ptime:20",
    );
    const out = ensureLowDelayOpus(sdp);
    expect(out).toContain("a=fmtp:111 minptime=10;stereo=0;usedtx=0;useinbandfec=1");
    expect(out).toContain("a=ptime:10");
    expect(out).not.toContain("a=ptime:20");
    expect(hasLowDelayOpus(out)).toBe(true);
  });

  it("adds an fmtp line when Opus has none", () => {
    const sdp = "v=0\nm=audio 9 UDP/TLS/RTP/SAVPF 96\na=rtpmap:96 opus/48000/2\na=sendrecv\n";
    const out = ensureLowDelayOpus(sdp);
    expect(out).toBe("v=0\nm=audio 9 UDP/TLS/RTP/SAVPF 96\na=rtpmap:96 opus/48000/2\na=fmtp:96 usedtx=0;stereo=0\na=ptime:10\na=sendrecv\n");
  });

  it("does not touch video sections or audio without Opus", () => {
    const sdp = "v=0\r\nm=audio 9 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\nm=video 9 RTP/AVP 96\r\na=rtpmap:96 VP8/90000\r\n";
    expect(ensureLowDelayOpus(sdp)).toBe(sdp);
    expect(hasLowDelayOpus(sdp)).toBe(false);
  });
});
