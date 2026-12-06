// Photo filters ("overlays"). The same drawing code paints the live preview and
// is baked into the saved photo, so what guests see is exactly what gets saved.
// All sizes are fractions of the picture, so the layout is identical at any resolution.
"use strict";

const FILTERS = [
  { id: "none", label: "None" },
  { id: "congrats", label: "Congratulations", short: "Congrats" },
  { id: "rings", label: "Rings" },
  { id: "toast", label: "Champagne", short: "Toast" },
];

// The event's words on the filters (camera.js sets them from event-info.js):
// hosts "Maya & Theo", names ["Maya", "Theo"] one per glass, date "6.12.2027".
const OVERLAY_TEXT = { hosts: "", names: [], date: "" };
function setOverlayEvent({ hosts = "", date = "" } = {}) {
  OVERLAY_TEXT.hosts = hosts;
  OVERLAY_TEXT.names = hosts.split(/\s*(?:&|\+|\band\b|,)\s*/i).filter(Boolean).slice(0, 2);
  OVERLAY_TEXT.date = date;
}

const CREAM = "#f6f1e7";
const SCRIPT_FONT = '"Pinyon Script", cursive';
const SERIF_FONT = '"Cormorant Garamond", Georgia, serif';

/** Load the two webfonts before drawing (canvas won't wait for them). */
const overlayFontsReady = (document.fonts
  ? Promise.all([
      document.fonts.load(`100px ${SCRIPT_FONT}`),
      document.fonts.load(`100px ${SERIF_FONT}`),
    ])
  : Promise.resolve()).catch(() => {}).then(() => toastReady);

/** Paint filter `id` onto a w×h canvas context (cleared first). */
function drawOverlay(ctx, id, w, h) {
  ctx.clearRect(0, 0, w, h);
  if (id === "congrats") drawCongrats(ctx, w, h);
  else if (id === "rings") drawRings(ctx, w, h);
  else if (id === "toast") drawToast(ctx, w, h);
}

// ---- "Congratulations" -------------------------------------------------------
function drawCongrats(ctx, w, h) {
  const base = Math.min(w, h * 0.75);

  // No band or fade over the photo: each letter carries its own dark halo instead
  // (a wide soft shadow plus a tight one), so the cream stays legible on light
  // backgrounds without darkening the faces behind it.
  const capsSize = base * 0.045;
  const capsY = h - h * 0.075;
  let size = base * 0.19;
  ctx.font = `${size}px ${SCRIPT_FONT}`;
  const maxW = w * 0.86;
  const measured = ctx.measureText("Congratulations").width;
  if (measured > maxW) { size *= maxW / measured; ctx.font = `${size}px ${SCRIPT_FONT}`; }
  const baseline = capsY - capsSize * 1.3 - size * 0.42;        // clears the "g" descender

  ctx.save();
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = CREAM;
  ctx.shadowOffsetY = 0;
  const halo = (blur, alpha, draw) => {
    ctx.shadowColor = `rgba(0, 0, 0, ${alpha})`;
    ctx.shadowBlur = blur;
    draw();
  };
  const script = () => ctx.fillText("Congratulations", w / 2, baseline);
  halo(base * 0.03, 0.55, script);        // soft glow around the words
  halo(base * 0.008, 0.9, script);       // tight edge, keeps thin strokes crisp

  // the hosts in letter-spaced serif caps, with a fine rule either side
  const who = OVERLAY_TEXT.hosts.toUpperCase();
  if (!who) { ctx.restore(); return; }
  // long names: shrink the caps until they fit between the rules
  let capSz = capsSize;
  ctx.font = `${capSz}px ${SERIF_FONT}`;
  const room = w * 0.8 - capsSize * 6.8;
  const wide = ctx.measureText(who).width + who.length * capSz * 0.32;
  if (wide > room) { capSz *= room / wide; ctx.font = `${capSz}px ${SERIF_FONT}`; }
  let textW = 0;
  const caps = () => {
    textW = spacedText(ctx, who, w / 2, capsY, capSz * 0.32);
    const rule = Math.max(1, base * 0.0016);
    ctx.fillRect(w / 2 - textW / 2 - capsSize * 3.4, capsY - capsSize * 0.36, capsSize * 2.4, rule);
    ctx.fillRect(w / 2 + textW / 2 + capsSize * 1.0, capsY - capsSize * 0.36, capsSize * 2.4, rule);
  };
  halo(base * 0.018, 0.6, caps);
  halo(base * 0.006, 0.95, caps);
  halo(base * 0.003, 0.95, caps);         // small caps need a firmer edge than the script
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

// ---- champagne toast: a photo of two flutes clinking, names etched on the bowls ----
// Art: public/art/toast-glasses.webp (cut out from a magenta backdrop with tools/key-magenta.py).
// TOAST_ART positions are in the image's own pixels, so swapping the art only means
// updating these numbers. Lower right in portrait, lower left in landscape.
const TOAST_ART = {
  src: "/art/toast-glasses.webp", width: 839, height: 1080,
  glasses: [                                   // centre of the etching on each bowl, and the glass's lean
    // measured from the champagne in each bowl: centre line and lean (dx/dy ≈ ±0.26)
    { x: 232, y: 392, angle: 0.25, width: 144 },
    { x: 547, y: 392, angle: -0.25, width: 144 },
  ],
};
const toastImg = new Image();
toastImg.decoding = "async";
toastImg.src = TOAST_ART.src;
const toastReady = toastImg.decode().catch(() => {});

function drawToast(ctx, w, h) {
  if (!toastImg.complete || !toastImg.naturalWidth) return;
  const base = Math.min(w, h);
  const s = Math.min(base * 0.72, h * 0.52) / TOAST_ART.height;   // scale: image px -> canvas px
  const dw = TOAST_ART.width * s, dh = TOAST_ART.height * s;
  const margin = base * 0.03;
  const x = w > h ? margin : w - margin - dw, y = h - margin - dh;

  ctx.save();
  ctx.shadowColor = "rgba(0, 0, 0, 0.35)";      // lifts the glass off busy or bright backgrounds
  ctx.shadowBlur = base * 0.012;
  ctx.drawImage(toastImg, x, y, dw, dh);
  ctx.restore();

  // one host's name on each glass (both glasses get it when there's one name), the date under it
  const names = OVERLAY_TEXT.names.length ? OVERLAY_TEXT.names : ["Cheers"];
  TOAST_ART.glasses.forEach((g, i) =>
    etchGlass(ctx, x + g.x * s, y + g.y * s, g.angle, g.width * s, names[i] ?? names[0], OVERLAY_TEXT.date));
}

/** "Name / date", centred at (cx, cy), leaning with the glass, width-limited to the bowl. */
function etchGlass(ctx, cx, cy, angle, maxW, name, date) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  const fit = (text, font, size) => {
    ctx.font = `${size}px ${font}`;
    const m = ctx.measureText(text).width;
    if (m > maxW) ctx.font = `${size * maxW / m}px ${font}`;
  };
  const u = maxW;                               // everything scales with the bowl
  // etched white lettering; a thin dark edge keeps it readable on pale champagne
  const etch = (text, y) => {
    ctx.fillStyle = "#fffdf6";
    ctx.shadowColor = "rgba(70, 45, 10, 0.55)"; ctx.shadowBlur = u * 0.035; ctx.fillText(text, 0, y);
    ctx.shadowColor = "rgba(50, 30, 5, 0.85)"; ctx.shadowBlur = u * 0.012; ctx.fillText(text, 0, y);
  };
  fit(name, SCRIPT_FONT, u * 0.42);
  etch(name, date ? -u * 0.02 : u * 0.08);
  if (date) {
    ctx.font = `600 ${u * 0.13}px ${SERIF_FONT}`;
    etch(date, u * 0.28);
  }
  ctx.restore();
}
