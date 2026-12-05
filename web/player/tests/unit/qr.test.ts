import { describe, expect, it } from "vitest";
import { normalizeQrSvg, qrDataUrl } from "../../src/lib/qr";

describe("QR code markup", () => {
  it("adds the namespace and a viewBox to inline-style SVG so it works as an image", () => {
    const inline = '<svg width="132" height="132" class="segno"><path transform="scale(4)" stroke="#000" d="M2 2.5h7"/></svg>';
    const out = normalizeQrSvg(inline);
    expect(out).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(out).toContain('viewBox="0 0 132 132"');
    expect(out).toContain('<path transform="scale(4)" stroke="#000" d="M2 2.5h7"/>');
    expect(out.startsWith("<svg ")).toBe(true);
    expect(out.endsWith("</svg>")).toBe(true);
  });

  it("leaves complete SVG alone", () => {
    const full = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10" fill="#ccc"/></svg>';
    expect(normalizeQrSvg(full)).toBe(full);
  });

  it("drops anything before the svg element (XML declaration, doctype)", () => {
    const out = normalizeQrSvg('<?xml version="1.0" encoding="utf-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="5" height="5"></svg>\n');
    expect(out.startsWith("<svg")).toBe(true);
    expect(out).toContain('viewBox="0 0 5 5"');
  });

  it("does not invent a viewBox without a size", () => {
    expect(normalizeQrSvg("<svg><path d='M0 0'/></svg>")).not.toContain("viewBox");
  });

  it("returns nothing usable for things that are not SVG", () => {
    expect(normalizeQrSvg("hello")).toBe("");
    expect(normalizeQrSvg("<svg")).toBe("");
    expect(qrDataUrl("hello")).toBeNull();
    expect(qrDataUrl("")).toBeNull();
    expect(qrDataUrl(null)).toBeNull();
  });

  it("produces a data URL that decodes back to the markup", () => {
    const url = qrDataUrl('<svg width="8" height="8"><path d="M1 1h2"/></svg>')!;
    expect(url.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
    const decoded = decodeURIComponent(url.slice(url.indexOf(",") + 1));
    expect(decoded).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(decoded).toContain('viewBox="0 0 8 8"');
  });
});
