// Renders the loader marks used by components/LogoLoader.tsx.
//   run:  node assets/brand/gen-loader.mjs
// loader-mark.png       — the HOLO-gradient "P" (play counter), transparent
// loader-mark-mono.png  — the same glyph in solid white (tinted at runtime)
import sharp from "sharp";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const dir = dirname(fileURLToPath(import.meta.url));
const P_OUTER = "M0 30 Q0 0 30 0 L160 0 A200 200 0 0 1 160 400 L160 590 Q160 620 130 620 L30 620 Q0 620 0 590 Z";
const P_HOLE = "M176 122 L176 278 L308 200 Z";
const W = 360, H = 620, PAD = 10;
const svg = (fill) => `<svg width="${W + PAD * 2}" height="${H + PAD * 2}" viewBox="${-PAD} ${-PAD} ${W + PAD * 2} ${H + PAD * 2}" xmlns="http://www.w3.org/2000/svg">
  <defs><linearGradient id="g" x1="0.1" y1="0" x2="0.5" y2="1">
    <stop offset="0" stop-color="#A5ABFF"/><stop offset="0.5" stop-color="#8B93FF"/><stop offset="1" stop-color="#5EEAD4"/>
  </linearGradient></defs>
  <path d="${P_OUTER} ${P_HOLE}" fill="${fill}" fill-rule="evenodd"/>
</svg>`;
const OUT_H = 192;
for (const [name, fill] of [["loader-mark.png", "url(#g)"], ["loader-mark-mono.png", "#FFFFFF"]]) {
  const buf = await sharp(Buffer.from(svg(fill))).resize({ height: OUT_H }).png({ compressionLevel: 9 }).toBuffer();
  writeFileSync(resolve(dir, name), buf);
  const m = await sharp(buf).metadata();
  console.log("wrote", name, m.width + "x" + m.height, (buf.length / 1024).toFixed(1) + "KB");
}
