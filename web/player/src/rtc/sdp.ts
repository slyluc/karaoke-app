/**
 * SDP munging for the answer the host sends to a phone (contracts/README.md section 5):
 * the answer the phone applies carries `a=ptime:10`, and the Opus `fmtp` line has
 * `usedtx=0;stereo=0`. Ten-millisecond packets halve the packetisation delay, DTX off keeps
 * packets flowing during quiet passages (so the jitter buffer stays settled), mono is all a
 * microphone needs.
 *
 * Pure string handling, so it can be unit-tested against real Chrome SDP.
 */

export const OPUS_PTIME_MS = 10;

/** Parameters forced onto the Opus fmtp line, in the order they are written when missing. */
const OPUS_PARAMS: ReadonlyArray<readonly [string, string]> = [
  ["usedtx", "0"],
  ["stereo", "0"],
];

/** The RTP payload type of Opus inside one media section, or null. */
function opusPayloadType(section: readonly string[]): string | null {
  for (const line of section) {
    const match = /^a=rtpmap:(\d+) opus\/48000/i.exec(line);
    if (match) return match[1];
  }
  return null;
}

function mungeFmtp(line: string, payloadType: string): string {
  const prefix = `a=fmtp:${payloadType}`;
  const raw = line.slice(prefix.length).trim();
  const params = raw
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const eq = part.indexOf("=");
      return eq === -1 ? ([part, null] as [string, string | null]) : ([part.slice(0, eq), part.slice(eq + 1)] as [string, string | null]);
    });
  for (const [key, value] of OPUS_PARAMS) {
    const existing = params.find(([k]) => k.toLowerCase() === key);
    if (existing) existing[1] = value;
    else params.push([key, value]);
  }
  return `${prefix} ${params.map(([k, v]) => (v === null ? k : `${k}=${v}`)).join(";")}`;
}

function mungeAudioSection(section: string[]): string[] {
  const payloadType = opusPayloadType(section);
  if (!payloadType) return section;
  const out = section.slice();

  const fmtpPrefix = `a=fmtp:${payloadType}`;
  let fmtpIndex = out.findIndex((line) => line === fmtpPrefix || line.startsWith(`${fmtpPrefix} `));
  if (fmtpIndex === -1) {
    const rtpmapIndex = out.findIndex((line) => new RegExp(`^a=rtpmap:${payloadType} `).test(line));
    fmtpIndex = rtpmapIndex + 1;
    out.splice(fmtpIndex, 0, mungeFmtp(fmtpPrefix, payloadType));
  } else {
    out[fmtpIndex] = mungeFmtp(out[fmtpIndex], payloadType);
  }

  const ptime = `a=ptime:${OPUS_PTIME_MS}`;
  const ptimeIndex = out.findIndex((line) => line.startsWith("a=ptime:"));
  if (ptimeIndex === -1) out.splice(fmtpIndex + 1, 0, ptime);
  else out[ptimeIndex] = ptime;
  return out;
}

/**
 * Returns the SDP with low-delay Opus settings on every audio section. Idempotent, keeps
 * every other line and the original line endings.
 */
export function mungeAnswerSdp(sdp: string): string {
  if (!sdp) return sdp;
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const lines = sdp.split(/\r?\n/);
  const trailing = lines.length > 0 && lines[lines.length - 1] === "";
  if (trailing) lines.pop();

  const out: string[] = [];
  let section: string[] = [];
  let isAudio = false;
  const flush = () => {
    out.push(...(isAudio ? mungeAudioSection(section) : section));
    section = [];
  };
  for (const line of lines) {
    if (line.startsWith("m=")) {
      flush();
      isAudio = line.startsWith("m=audio");
    }
    section.push(line);
  }
  flush();
  return out.join(eol) + (trailing ? eol : "");
}

/** What a test (or a curious person) wants to know about an SDP's Opus settings. */
export function describeOpus(sdp: string): { ptime: number | null; usedtx: string | null; stereo: string | null; payloadType: string | null } {
  const lines = sdp.split(/\r?\n/);
  const payloadType = opusPayloadType(lines);
  const ptimeLine = lines.find((line) => line.startsWith("a=ptime:"));
  const fmtp = payloadType ? lines.find((line) => line.startsWith(`a=fmtp:${payloadType} `)) : undefined;
  const param = (name: string): string | null => {
    const match = fmtp ? new RegExp(`(?:^|[ ;])${name}=([^;]+)`).exec(fmtp.slice(fmtp.indexOf(" "))) : null;
    return match ? match[1] : null;
  };
  return { ptime: ptimeLine ? Number(ptimeLine.slice("a=ptime:".length)) : null, usedtx: param("usedtx"), stereo: param("stereo"), payloadType };
}
