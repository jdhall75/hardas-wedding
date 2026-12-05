"""Remove the flat magenta background, keeping the glass see-through (colour unmixing)."""
import sys
import numpy as np
from PIL import Image

src, out = sys.argv[1], sys.argv[2]
a = np.asarray(Image.open(src).convert("RGB")).astype(np.float32)
k = np.minimum(a[..., 0], a[..., 2]) - a[..., 1]           # "how magenta": high on the backdrop
bgmask = k > 200
M = a[bgmask].mean(axis=0)                                  # backdrop colour
kbg = np.percentile(k[bgmask], 50)
alpha = np.clip(1 - k / kbg, 0, 1)
alpha = alpha ** 1.6                                        # thinner glass: clear areas become more see-through
alpha[(k > kbg * 0.93) | (alpha < 0.06)] = 0              # JPEG noise in the backdrop
safe = np.maximum(alpha, 1e-3)[..., None]
fg = np.clip((a - (1 - alpha[..., None]) * M) / safe, 0, 255)   # unmix: what's in front of the magenta
# despill: no pixel should stay pinker than neutral after unmixing
g = fg[..., 1]
spill = np.minimum(fg[..., 0], fg[..., 2]) - g
fix = spill > 0
fg[..., 0][fix] -= spill[fix]
fg[..., 2][fix] -= spill[fix]
# clear glass is colourless: desaturate the see-through parts (champagne is opaque, so it keeps its colour)
luma = (fg @ np.array([0.299, 0.587, 0.114], dtype=np.float32))[..., None]
w = np.clip((0.97 - alpha) / 0.4, 0, 1)[..., None] * 0.9
fg = fg * (1 - w) + luma * w
rgba = np.dstack([np.clip(fg, 0, 255), alpha * 255]).astype(np.uint8)
im = Image.fromarray(rgba, "RGBA")
bbox = Image.fromarray((alpha > 0.04).astype(np.uint8) * 255).getbbox()
pad = 6
im = im.crop((max(0, bbox[0] - pad), max(0, bbox[1] - pad), min(im.width, bbox[2] + pad), min(im.height, bbox[3] + pad)))
im.save(out, "WEBP", quality=90, method=6)
im.save(out.replace(".webp", ".png"), optimize=True)
print("size", im.size, "backdrop", M.round(), "kbg", kbg)
