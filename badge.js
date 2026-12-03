const FONT = "Verdana,Geneva,DejaVu Sans,sans-serif";
const DEFAULT_LABEL = "installs";
const DEFAULT_COLOR = "#365a40";
const LABEL_COLOR = "#555";
const HEIGHT = 20;

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

const segWidth = (text) => Math.round(String(text).length * 6.5 + 18);

export function badgeSvg(label, count, color) {
  const text = label ? String(label) : DEFAULT_LABEL;
  const value = String(count ?? 0);
  const fill = typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color) ? color : DEFAULT_COLOR;

  const lw = segWidth(text);
  const rw = segWidth(value);
  const w = lw + rw;
  const lx = lw / 2;
  const rx = lw + rw / 2;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${HEIGHT}" role="img" aria-label="${esc(text)}: ${esc(value)}">`,
    `<rect width="${lw}" height="${HEIGHT}" rx="3" fill="${LABEL_COLOR}"/>`,
    `<rect x="${lw}" width="${rw}" height="${HEIGHT}" rx="3" fill="${fill}"/>`,
    `<g fill="#fff" text-anchor="middle" font-family="${FONT}" font-size="11">`,
    `<text x="${lx}" y="15" fill="#010101" fill-opacity=".3">${esc(text)}</text>`,
    `<text x="${lx}" y="14">${esc(text)}</text>`,
    `<text x="${rx}" y="15" fill="#010101" fill-opacity=".3">${esc(value)}</text>`,
    `<text x="${rx}" y="14">${esc(value)}</text>`,
    `</g>`,
    `</svg>`,
  ].join("");
}
