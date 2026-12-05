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

const WEDDING = { surname: "Hardas", date: "12.13.2026" };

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

  // DEANNA & ROHAN in letter-spaced serif caps, with a fine rule either side
  ctx.font = `${capsSize}px ${SERIF_FONT}`;
  let textW = 0;
  const caps = () => {
    textW = spacedText(ctx, "DEANNA & ROHAN", w / 2, capsY, capsSize * 0.32);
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

// ---- champagne toast: two flutes clinking, "Mr. / Mrs. Hardas" etched on them ----
// Cream line art like the rings; lower right in portrait, lower left in landscape.
function drawToast(ctx, w, h) {
  const base = Math.min(w, h);
  const H = base * 0.54;                   // glass height, foot to rim
  const tilt = 0.17;                       // radians each glass leans in
  const rimR = H * 0.15;
  const margin = base * 0.05;
  const span = 2 * H * Math.sin(tilt) + rimR * 1.85;   // foot-to-foot distance so the rims touch
  const footY = h - margin - H * 0.03;
  const left = w > h ? margin + H * 0.16 : w - margin - H * 0.16 - span;
  const feet = [left, left + span];
  const at = (fx, a, x, y) => [fx + x * Math.cos(a) - y * Math.sin(a), footY + x * Math.sin(a) + y * Math.cos(a)];

  ctx.save();
  flute(ctx, feet[0], footY, H, tilt, "Mr.", base, 1);
  flute(ctx, feet[1], footY, H, -tilt, "Mrs.", base, 2);
  // the clink: a starburst where the rims meet, plus a few flecks of spray
  const [ax, ay] = at(feet[0], tilt, rimR, -H), [bx, by] = at(feet[1], -tilt, -rimR, -H);
  const cx = (ax + bx) / 2, cy = (ay + by) / 2 - H * 0.02;
  ctx.strokeStyle = "rgba(255, 248, 220, 0.95)";
  ctx.lineCap = "round";
  ctx.shadowColor = "rgba(0, 0, 0, 0.5)"; ctx.shadowBlur = base * 0.008;
  for (let i = 0; i < 7; i++) {
    const a = -Math.PI / 2 + (i - 3) * 0.34, r0 = H * 0.05, r1 = H * (i % 2 ? 0.1 : 0.14);
    ctx.lineWidth = Math.max(1, H * (i % 2 ? 0.006 : 0.009));
    ctx.beginPath(); ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
    ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1); ctx.stroke();
  }
  sparkle(ctx, cx, cy, H * 0.05);
  ctx.restore();
}

/** One flute, drawn about its foot at (fx, fy), leaning by angle a. */
function flute(ctx, fx, fy, H, a, title, base, seed) {
  const r = H * 0.15, bowlBottom = -H * 0.4, liquid = -H * 0.88;   // tall, narrow flute
  const bowl = new Path2D();
  bowl.moveTo(-r, -H);
  bowl.bezierCurveTo(-r * 1.06, -H * 0.7, -r * 0.8, -H * 0.47, -H * 0.02, bowlBottom);
  bowl.lineTo(H * 0.02, bowlBottom);
  bowl.bezierCurveTo(r * 0.8, -H * 0.47, r * 1.06, -H * 0.7, r, -H);
  bowl.closePath();

  ctx.save();
  ctx.translate(fx, fy);
  ctx.rotate(a);
  const line = Math.max(1, H * 0.011);
  const halo = (blur, alpha) => { ctx.shadowColor = `rgba(0, 0, 0, ${alpha})`; ctx.shadowBlur = blur; };

  // champagne, clipped to the bowl, with bubbles
  ctx.save();
  ctx.clip(bowl);
  // the surface stays level while the glass leans: draw it in screen orientation,
  // pivoting on the middle of the bowl at the liquid line
  ctx.save();
  ctx.translate(0, liquid);
  ctx.rotate(-a);
  const gold = ctx.createLinearGradient(0, 0, 0, H * 0.5);
  gold.addColorStop(0, "rgba(214, 168, 72, 0.92)");
  gold.addColorStop(1, "rgba(150, 102, 30, 0.94)");
  ctx.fillStyle = gold;
  ctx.fillRect(-H, 0, H * 2, H);
  ctx.fillStyle = "rgba(255, 250, 230, 0.9)";                  // foam line
  ctx.fillRect(-H, -H * 0.006, H * 2, H * 0.012);
  ctx.restore();
  ctx.fillStyle = "rgba(255, 252, 236, 0.85)";
  let s = seed * 9301;
  const rnd = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  for (let i = 0; i < 16; i++) {
    const y = -H * 0.56 + (bowlBottom + H * 0.58) * rnd();      // below the lettering
    ctx.beginPath(); ctx.arc((rnd() - 0.5) * r * 1.4, y, H * (0.003 + rnd() * 0.005), 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();

  // glass: bowl, rim, stem, foot (cream line art with a dark halo for contrast)
  ctx.strokeStyle = "rgba(255, 252, 240, 0.95)";
  ctx.fillStyle = "rgba(255, 252, 240, 0.95)";
  ctx.lineWidth = line;
  halo(base * 0.01, 0.55);
  ctx.stroke(bowl);
  ctx.beginPath(); ctx.ellipse(0, -H, r, H * 0.022, 0, 0, Math.PI * 2); ctx.stroke();
  ctx.fillRect(-H * 0.011, bowlBottom, H * 0.022, -bowlBottom - H * 0.03);
  ctx.beginPath(); ctx.ellipse(0, -H * 0.02, H * 0.15, H * 0.026, 0, 0, Math.PI * 2); ctx.stroke();
  ctx.fillStyle = "rgba(255, 252, 240, 0.25)"; ctx.fill();
  // a highlight down the left side of the bowl
  halo(0, 0);
  ctx.strokeStyle = "rgba(255, 255, 255, 0.75)";
  ctx.lineWidth = Math.max(1, H * 0.008);
  ctx.beginPath(); ctx.moveTo(-r * 0.72, -H * 0.95);
  ctx.quadraticCurveTo(-r * 0.82, -H * 0.7, -r * 0.5, -H * 0.5); ctx.stroke();

  // etched names and date
  ctx.fillStyle = CREAM;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  const fit = (text, font, size, maxW) => {
    ctx.font = `${size}px ${font}`;
    const m = ctx.measureText(text).width;
    if (m > maxW) { size *= maxW / m; ctx.font = `${size}px ${font}`; }
    return size;
  };
  const etch = (draw) => { halo(H * 0.02, 0.6); draw(); halo(H * 0.005, 0.9); draw(); };
  fit(title, SCRIPT_FONT, H * 0.1, r * 1.3);
  etch(() => ctx.fillText(title, 0, -H * 0.8));
  fit(WEDDING.surname, SCRIPT_FONT, H * 0.11, r * 1.85);
  etch(() => ctx.fillText(WEDDING.surname, 0, -H * 0.69));
  fit(WEDDING.date, SERIF_FONT, H * 0.045, r * 1.3);
  etch(() => ctx.fillText(WEDDING.date, 0, -H * 0.6));
  ctx.restore();
}
