// Photo filters ("overlays"). The same drawing code paints the live preview and
// is baked into the saved photo, so what guests see is exactly what gets saved.
// All sizes are fractions of the picture, so the layout is identical at any resolution.
"use strict";

const FILTERS = [
  { id: "none", label: "None" },
  { id: "congrats", label: "Congratulations", short: "Congrats" },
  { id: "rings", label: "Rings" },
];

const CREAM = "#f6f1e7";
const SCRIPT_FONT = '"Pinyon Script", cursive';
const SERIF_FONT = '"Cormorant Garamond", Georgia, serif';

/** Load the two webfonts before drawing (canvas won't wait for them). */
const overlayFontsReady = (document.fonts
  ? Promise.all([
      document.fonts.load(`100px ${SCRIPT_FONT}`),
      document.fonts.load(`100px ${SERIF_FONT}`),
    ])
  : Promise.resolve()).catch(() => {});

/** Paint filter `id` onto a w×h canvas context (cleared first). */
function drawOverlay(ctx, id, w, h) {
  ctx.clearRect(0, 0, w, h);
  if (id === "congrats") drawCongrats(ctx, w, h);
  else if (id === "rings") drawRings(ctx, w, h);
}

// ---- "Congratulations" -------------------------------------------------------
function drawCongrats(ctx, w, h) {
  const base = Math.min(w, h * 0.75);

  // Lay out the lettering first, so the shadow can be fitted to it
  const capsSize = base * 0.045;
  const capsY = h - h * 0.075;
  let size = base * 0.19;
  ctx.font = `${size}px ${SCRIPT_FONT}`;
  const maxW = w * 0.86;
  const measured = ctx.measureText("Congratulations").width;
  if (measured > maxW) { size *= maxW / measured; ctx.font = `${size}px ${SCRIPT_FONT}`; }
  const baseline = capsY - capsSize * 1.3 - size * 0.42;        // clears the "g" descender
  const scriptTop = baseline - size * 0.85;                      // top of the tall C and l

  // Soft, neutral (not green) shadow, only behind the lettering: no colour cast on
  // faces, and it fades in just above the words. Dark enough there that the cream
  // lettering keeps WCAG contrast over a white dress or a bright window (see tests).
  const top = Math.max(0, scriptTop - h * 0.09);
  const fade = ctx.createLinearGradient(0, top, 0, h);
  const at = (y) => Math.min(1, Math.max(0, (y - top) / (h - top)));
  fade.addColorStop(0, "rgba(0, 0, 0, 0)");
  fade.addColorStop(at(scriptTop), "rgba(0, 0, 0, 0.5)");
  fade.addColorStop(at(capsY - capsSize * 1.2), "rgba(0, 0, 0, 0.62)");
  fade.addColorStop(1, "rgba(0, 0, 0, 0.66)");
  ctx.fillStyle = fade;
  ctx.fillRect(0, top, w, h - top);

  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = CREAM;
  ctx.shadowColor = "rgba(0, 0, 0, 0.7)";
  ctx.shadowBlur = base * 0.018;
  ctx.shadowOffsetY = base * 0.002;
  ctx.fillText("Congratulations", w / 2, baseline);

  // DEANNA & ROHAN in letter-spaced serif caps, with a fine rule either side
  ctx.font = `${capsSize}px ${SERIF_FONT}`;
  ctx.shadowBlur = base * 0.01;
  const textW = spacedText(ctx, "DEANNA & ROHAN", w / 2, capsY, capsSize * 0.32);
  ctx.shadowBlur = 0;
  ctx.fillRect(w / 2 - textW / 2 - capsSize * 3.4, capsY - capsSize * 0.36, capsSize * 2.4, Math.max(1, base * 0.0016));
  ctx.fillRect(w / 2 + textW / 2 + capsSize * 1.0, capsY - capsSize * 0.36, capsSize * 2.4, Math.max(1, base * 0.0016));
  ctx.restore();
}

/** Centered text with manual letter spacing (ctx.letterSpacing isn't everywhere). Returns width. */
function spacedText(ctx, text, cx, y, spacing) {
  const chars = [...text];
  const widths = chars.map((c) => ctx.measureText(c).width);
  const total = widths.reduce((a, b) => a + b, 0) + spacing * (chars.length - 1);
  let x = cx - total / 2;
  ctx.textAlign = "left";
  chars.forEach((c, i) => { ctx.fillText(c, x, y); x += widths[i] + spacing; });
  ctx.textAlign = "center";
  return total;
}

// ---- interlocking wedding bands, lower right ---------------------------------
function drawRings(ctx, w, h) {
  const base = Math.min(w, h);
  const R = base * 0.085;                 // ring radius (to the middle of the band)
  const band = R * 0.26;                  // band thickness
  const gap = R * 1.05;                   // distance between the two centers
  const margin = base * 0.07;
  const by = h - margin - R - band / 2;
  // Lower right in portrait; lower left in landscape, where the shutter column floats on the right
  const ax = w > h ? margin + R + band / 2 : w - margin - R - band / 2 - gap;   // left ring
  const bx = ax + gap;                                                          // right ring
  const ay = by - R * 0.12;

  ctx.save();
  ctx.lineCap = "butt";
  // Shadow behind both rings for contrast on bright backgrounds
  ctx.shadowColor = "rgba(0, 0, 0, 0.45)";
  ctx.shadowBlur = base * 0.014;
  ctx.shadowOffsetY = base * 0.004;
  ring(ctx, ax, ay, R, band, 0, Math.PI * 2);
  ring(ctx, bx, by, R, band, 0, Math.PI * 2);
  ctx.shadowColor = "transparent";
  // Interlock: the left ring passes back in front of the right one at the lower crossing
  ring(ctx, ax, ay, R, band, 0.35, 1.45);
  // A little sparkle on the right ring
  sparkle(ctx, bx + R * 0.62, by - R * 0.82, band * 1.25);
  ctx.restore();
}

function ring(ctx, cx, cy, R, band, a0, a1) {
  const gold = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
  gold.addColorStop(0, "#8c6a1c");
  gold.addColorStop(0.28, "#f5dd8e");
  gold.addColorStop(0.5, "#c69a35");
  gold.addColorStop(0.72, "#fff1bf");
  gold.addColorStop(1, "#9a7724");
  ctx.beginPath();
  ctx.arc(cx, cy, R, a0, a1);
  ctx.strokeStyle = gold;
  ctx.lineWidth = band;
  ctx.stroke();
  // Polished edges: a dark rim on the outside, a bright line along the inside
  const saved = ctx.shadowColor;
  ctx.shadowColor = "transparent";
  ctx.beginPath();
  ctx.arc(cx, cy, R + band / 2, a0, a1);
  ctx.strokeStyle = "rgba(80, 58, 12, 0.75)";
  ctx.lineWidth = Math.max(1, band * 0.09);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(cx, cy, R - band * 0.18, a0, a1);
  ctx.strokeStyle = "rgba(255, 250, 225, 0.7)";
  ctx.lineWidth = Math.max(1, band * 0.12);
  ctx.stroke();
  ctx.shadowColor = saved;
}

function sparkle(ctx, x, y, r) {
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = (Math.PI / 4) * i - Math.PI / 2;
    const d = i % 2 ? r * 0.22 : r;
    ctx.lineTo(x + Math.cos(a) * d, y + Math.sin(a) * d);
  }
  ctx.closePath();
  ctx.fillStyle = "rgba(255, 255, 245, 0.95)";
  ctx.shadowColor = "rgba(255, 240, 190, 0.9)";
  ctx.shadowBlur = r * 0.8;
  ctx.fill();
  ctx.shadowBlur = 0;
}
