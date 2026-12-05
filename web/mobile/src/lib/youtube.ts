/**
 * A first check on a pasted link, so obvious mistakes get a helpful message straight away.
 * The server and the pipeline make the real decision.
 */

export type LinkCheck = { ok: true; url: string } | { ok: false; reason: string };

const HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtube-nocookie.com"]);

export function checkYoutubeLink(input: string): LinkCheck {
  const text = input.trim();
  if (text === "") return { ok: false, reason: "Paste a YouTube link first." };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return { ok: false, reason: "That does not look like a link. Copy the song’s link from YouTube and paste it here." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: "That does not look like a YouTube link." };
  }
  const host = url.hostname.toLowerCase();
  if (!HOSTS.has(host)) {
    return { ok: false, reason: "Only YouTube links work here. Copy the song’s link from YouTube and paste it." };
  }
  const path = url.pathname;
  const hasVideo =
    host === "youtu.be"
      ? path.length > 1
      : (path === "/watch" && !!url.searchParams.get("v")) || /^\/(shorts|live|embed|v)\/[^/]+/.test(path);
  if (!hasVideo) {
    if (path === "/playlist") return { ok: false, reason: "That link is a whole playlist. Open one song and paste that song’s link." };
    return { ok: false, reason: "That link does not point to a song. Open the song on YouTube and copy its link." };
  }
  url.protocol = "https:";
  return { ok: true, url: url.toString() };
}
