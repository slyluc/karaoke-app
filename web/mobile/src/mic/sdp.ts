/**
 * Low-delay Opus settings for the answer the phone applies.
 *
 * The contract (README section 5): the answer carries `a=ptime:10` and the Opus `fmtp` line has
 * `usedtx=0;stereo=0`. The host adds these; the phone makes sure of it before applying the
 * answer, because the remote description is what tells the phone's encoder how to packetise.
 * The function is idempotent: a compliant answer comes back unchanged.
 */

const OPUS_PARAMS: ReadonlyArray<[string, string]> = [
  ["usedtx", "0"],
  ["stereo", "0"],
];
const PTIME_MS = 10;

function setFmtpParams(params: string): string {
  const entries: Array<[string, string | null]> = params
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part !== "")
    .map((part) => {
      const eq = part.indexOf("=");
      return eq === -1 ? [part, null] : [part.slice(0, eq).trim(), part.slice(eq + 1).trim()];
    });
  for (const [key, value] of OPUS_PARAMS) {
    const existing = entries.find(([name]) => name.toLowerCase() === key);
    if (existing) existing[1] = value;
    else entries.push([key, value]);
  }
  return entries.map(([key, value]) => (value === null ? key : `${key}=${value}`)).join(";");
}

function tuneAudioSection(lines: string[]): string[] {
  const opusTypes = new Set<string>();
  for (const line of lines) {
    const match = /^a=rtpmap:(\d+)\s+opus\//i.exec(line);
    if (match) opusTypes.add(match[1]);
  }
  if (opusTypes.size === 0) return lines;

  const out: string[] = [];
  const seenFmtp = new Set<string>();
  let hasPtime = false;
  for (const line of lines) {
    const fmtp = /^a=fmtp:(\d+)\s*(.*)$/.exec(line);
    if (fmtp && opusTypes.has(fmtp[1])) {
      seenFmtp.add(fmtp[1]);
      out.push(`a=fmtp:${fmtp[1]} ${setFmtpParams(fmtp[2])}`);
    } else if (/^a=ptime:/.test(line)) {
      if (!hasPtime) out.push(`a=ptime:${PTIME_MS}`);
      hasPtime = true;
    } else {
      out.push(line);
    }
  }

  // An Opus payload type without an fmtp line gets one right after its rtpmap.
  for (const type of opusTypes) {
    if (seenFmtp.has(type)) continue;
    const at = out.findIndex((line) => new RegExp(`^a=rtpmap:${type}\\s`).test(line));
    out.splice(at + 1, 0, `a=fmtp:${type} ${OPUS_PARAMS.map(([key, value]) => `${key}=${value}`).join(";")}`);
  }

  if (!hasPtime) {
    // After the last codec description line, which keeps the attribute inside this section.
    let at = -1;
    out.forEach((line, index) => {
      if (/^a=(rtpmap|fmtp|rtcp-fb):/.test(line)) at = index;
    });
    out.splice(at + 1, 0, `a=ptime:${PTIME_MS}`);
  }
  return out;
}

export function ensureLowDelayOpus(sdp: string): string {
  const eol = sdp.includes("\r\n") ? "\r\n" : "\n";
  const endsWithEol = sdp.endsWith(eol);
  const lines = sdp.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const sections: string[][] = [[]];
  for (const line of lines) {
    if (line.startsWith("m=")) sections.push([line]);
    else sections[sections.length - 1].push(line);
  }
  const tuned = sections.map((section) => (section[0]?.startsWith("m=audio") ? tuneAudioSection(section) : section));
  return tuned.flat().join(eol) + (endsWithEol ? eol : "");
}

/** Does this SDP already carry the low-delay settings? (Used by tests and the debug readout.) */
export function hasLowDelayOpus(sdp: string): boolean {
  if (!/^a=ptime:10\s*$/m.test(sdp)) return false;
  const fmtpLines = sdp.split(/\r?\n/).filter((line) => /^a=fmtp:\d+\s/.test(line));
  const opusTypes = [...sdp.matchAll(/^a=rtpmap:(\d+)\s+opus\//gim)].map((match) => match[1]);
  if (opusTypes.length === 0) return false;
  return opusTypes.every((type) => {
    const line = fmtpLines.find((candidate) => candidate.startsWith(`a=fmtp:${type} `));
    return line !== undefined && /(^|[\s;])usedtx=0(;|$)/.test(line) && /(^|[\s;])stereo=0(;|$)/.test(line);
  });
}
