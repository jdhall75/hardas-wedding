// When a photo from the phone's library was taken, read from its EXIF data.
// Library photos are re-encoded before upload (which drops EXIF), and a file's
// lastModified is often the moment it was picked, not taken, so without this an
// afternoon photo shared that night would land in the evening's album.
"use strict";

const Exif = (() => {
  const TAGS = { DATE_TIME: 0x0132, EXIF_IFD: 0x8769, ORIGINAL: 0x9003, DIGITIZED: 0x9004, OFFSET_ORIGINAL: 0x9011 };

  /** "2026:12:12 18:05:09" (+ optional "-05:00") -> ms, or null. No offset = the phone's local time. */
  function parseDate(text, offset) {
    const m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(text || "");
    if (!m || m[1] === "0000") return null;
    const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
    const o = /^([+-])(\d{2}):(\d{2})$/.exec(offset || "");
    const t = o
      ? Date.UTC(y, mo - 1, d, h, mi, s) - (o[1] === "-" ? -1 : 1) * (Number(o[2]) * 60 + Number(o[3])) * 60e3
      : new Date(y, mo - 1, d, h, mi, s).getTime();
    return Number.isFinite(t) ? t : null;
  }

  /** bytes: the start of a JPEG (the first 256 KB is plenty). Returns ms or null. */
  function takenAt(bytes) {
    const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (v.byteLength < 4 || v.getUint16(0) !== 0xffd8) return null;
    let p = 2;
    while (p + 4 <= v.byteLength) {
      if (v.getUint8(p) !== 0xff) return null;
      const marker = v.getUint8(p + 1), len = v.getUint16(p + 2);
      if (marker === 0xda || marker === 0xd9) return null;              // image data: no EXIF before it
      if (marker === 0xe1 && p + 10 <= v.byteLength && v.getUint32(p + 4) === 0x45786966) {   // "Exif"
        return fromTiff(v, p + 10, Math.min(v.byteLength, p + 2 + len));
      }
      p += 2 + len;
    }
    return null;
  }

  function fromTiff(v, base, end) {
    try {
      const le = v.getUint16(base) === 0x4949;
      const u16 = (o) => v.getUint16(base + o, le), u32 = (o) => v.getUint32(base + o, le);
      if (u16(2) !== 42) return null;
      const read = (ifd) => {
        const out = {}, n = u16(ifd);
        for (let i = 0; i < n; i++) {
          const e = ifd + 2 + i * 12;
          if (base + e + 12 > end) break;
          const tag = u16(e), type = u16(e + 2), count = u32(e + 4);
          if (type === 2) {                                              // ASCII
            const at = count > 4 ? u32(e + 8) : e + 8;
            if (base + at + count > end) continue;
            let s = "";
            for (let j = 0; j < count - 1; j++) s += String.fromCharCode(v.getUint8(base + at + j));
            out[tag] = s;
          } else if (type === 4 || type === 3) {
            out[tag] = type === 4 ? u32(e + 8) : u16(e + 8);
          }
        }
        return out;
      };
      const ifd0 = read(u32(4));
      const exif = ifd0[TAGS.EXIF_IFD] ? read(ifd0[TAGS.EXIF_IFD]) : {};
      return parseDate(exif[TAGS.ORIGINAL], exif[TAGS.OFFSET_ORIGINAL])
        ?? parseDate(exif[TAGS.DIGITIZED], exif[TAGS.OFFSET_ORIGINAL])
        ?? parseDate(ifd0[TAGS.DATE_TIME]);
    } catch { return null; }
  }

  /** From a File/Blob; null if it has no usable date. */
  async function fromFile(file) {
    try { return takenAt(new Uint8Array(await file.slice(0, 256 * 1024).arrayBuffer())); }
    catch { return null; }
  }

  return { takenAt, fromFile, parseDate };
})();

if (typeof module === "object" && module.exports) module.exports = Exif;
