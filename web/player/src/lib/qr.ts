/**
 * The server sends its QR codes as SVG markup (`SessionInfo.joinQrSvg`). The page shows
 * them through an <img> with a data URL rather than inlining the markup: an image cannot
 * run scripts, whatever the markup contains.
 *
 * Inline-style SVG (as QR libraries emit for embedding in HTML) often lacks the XML
 * namespace and a viewBox; a standalone image needs both to render and to scale.
 */

const NAMESPACE = 'xmlns="http://www.w3.org/2000/svg"';

/** Make SVG markup usable as a standalone, scalable image. Returns "" when it is not SVG at all. */
export function normalizeQrSvg(markup: string): string {
  const start = markup.indexOf("<svg");
  if (start === -1) return "";
  let svg = markup.slice(start).trim();
  const tagEnd = svg.indexOf(">");
  if (tagEnd === -1) return "";
  let openTag = svg.slice(0, tagEnd);
  const rest = svg.slice(tagEnd);

  if (!/\sxmlns\s*=/.test(openTag)) openTag = openTag.replace("<svg", `<svg ${NAMESPACE}`);
  if (!/\sviewBox\s*=/.test(openTag)) {
    const width = /\swidth\s*=\s*["']([\d.]+)(?:px)?["']/.exec(openTag);
    const height = /\sheight\s*=\s*["']([\d.]+)(?:px)?["']/.exec(openTag);
    if (width && height) openTag += ` viewBox="0 0 ${width[1]} ${height[1]}"`;
  }
  svg = openTag + rest;
  return svg;
}

/** A data URL for an <img>, or null when the markup is unusable. */
export function qrDataUrl(markup: string | null | undefined): string | null {
  if (!markup) return null;
  const svg = normalizeQrSvg(markup);
  return svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : null;
}
