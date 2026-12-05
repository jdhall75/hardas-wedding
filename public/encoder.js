// Background JPEG encoder: keeps the heavy part of a capture off the UI thread
// so the shutter responds instantly. Receives the camera frame (ImageBitmap),
// the crop that matches the viewfinder, and an optional filter overlay bitmap.
self.onmessage = async (e) => {
  const { id, bitmap, mirror, crop, width, height, overlay, quality } = e.data;
  try {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.save();
    if (mirror) { ctx.translate(width, 0); ctx.scale(-1, 1); }
    ctx.drawImage(bitmap, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, width, height);
    ctx.restore();
    bitmap.close();
    if (overlay) ctx.drawImage(overlay, 0, 0, width, height);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
    self.postMessage({ id, blob });
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
