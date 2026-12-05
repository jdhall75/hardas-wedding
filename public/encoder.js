// Background JPEG encoder: keeps the heavy part of a capture off the UI thread
// so the shutter responds instantly. Receives the camera frame (ImageBitmap),
// the crop that matches the viewfinder, how far to turn it (phone held
// sideways: the UI stays upright like the stock camera apps, so the picture
// is turned here), and an optional filter overlay already at final size.
self.onmessage = async (e) => {
  const { id, bitmap, mirror, crop, width, height, rotate, overlay, quality } = e.data;
  try {
    const turned = Math.abs(rotate) === 90;
    const W = turned ? height : width, H = turned ? width : height;
    const canvas = new OffscreenCanvas(W, H);
    const ctx = canvas.getContext("2d");
    ctx.save();
    ctx.translate(W / 2, H / 2);
    ctx.rotate((rotate * Math.PI) / 180);
    if (mirror) ctx.scale(-1, 1);
    ctx.drawImage(bitmap, crop.sx, crop.sy, crop.sw, crop.sh, -width / 2, -height / 2, width, height);
    ctx.restore();
    bitmap.close();
    if (overlay) ctx.drawImage(overlay, 0, 0, W, H);
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
    self.postMessage({ id, blob });
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
