// Background JPEG encoder: keeps the heavy part of a capture off the UI thread
// so the shutter responds instantly. Receives the camera frame (ImageBitmap),
// the crop that matches the viewfinder, how far to turn it (phone held
// sideways: the UI stays upright like the stock camera apps, so the picture
// is turned here), and an optional filter overlay already at final size.
const THUMB = 400;   // long edge of grid thumbnails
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
    if (overlay) { ctx.drawImage(overlay, 0, 0, W, H); overlay.close(); }
    const blob = await canvas.convertToBlob({ type: "image/jpeg", quality });
    bitmap.close();
    // Small copy for the photo grid on the share page
    const t = Math.min(1, THUMB / Math.max(W, H));
    const small = new OffscreenCanvas(Math.round(W * t), Math.round(H * t));
    small.getContext("2d").drawImage(canvas, 0, 0, small.width, small.height);
    const thumb = await small.convertToBlob({ type: "image/jpeg", quality: 0.75 });
    self.postMessage({ id, blob, thumb });
    canvas.width = canvas.height = small.width = small.height = 0;   // free the pixels now (iPhone)
  } catch (err) {
    // Hand the photo back so the page can still save it another way
    const back = bitmap && bitmap.width ? bitmap : null;
    try { self.postMessage({ id, error: String(err), bitmap: back }, back ? [back] : []); }
    catch { self.postMessage({ id, error: String(err) }); }
  }
};
