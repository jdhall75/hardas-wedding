// Minimal ZIP writer (no compression: JPEGs are already compressed).
// Builds the archive as a Blob of parts, so the browser can keep it on disk
// rather than in one giant array. Limits: 4 GB total and 65,535 files (no ZIP64).
"use strict";

const Zip = (() => {
  const CRC = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }
  function dos(d) {
    const t = d instanceof Date && !isNaN(d) ? d : new Date();
    return {
      time: (t.getHours() << 11) | (t.getMinutes() << 5) | (t.getSeconds() >> 1),
      date: ((Math.max(1980, t.getFullYear()) - 1980) << 9) | ((t.getMonth() + 1) << 5) | t.getDate(),
    };
  }
  const MAX_BYTES = 0xffffffff, MAX_FILES = 0xffff;

  /** files: [{ name, data: Uint8Array, date: Date }] -> Blob (application/zip) */
  function build(files) {
    if (files.length > MAX_FILES) throw new Error("too many files for one zip");
    const enc = new TextEncoder();
    const parts = [], central = [];
    let offset = 0, cdSize = 0;
    for (const f of files) {
      const name = enc.encode(f.name), size = f.data.length, crc = crc32(f.data), { time, date } = dos(f.date);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);   // UTF-8 names
      lh.setUint16(8, 0, true); lh.setUint16(10, time, true); lh.setUint16(12, date, true);
      lh.setUint32(14, crc, true); lh.setUint32(18, size, true); lh.setUint32(22, size, true);
      lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
      parts.push(lh.buffer, name, f.data);

      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
      ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true); ch.setUint16(12, time, true); ch.setUint16(14, date, true);
      ch.setUint32(16, crc, true); ch.setUint32(20, size, true); ch.setUint32(24, size, true);
      ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
      central.push(ch.buffer, name);

      offset += 30 + name.length + size;
      cdSize += 46 + name.length;
      if (offset > MAX_BYTES) throw new Error("selection is over 4 GB; download it in smaller batches");
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], { type: "application/zip" });
  }
  return { build, crc32 };
})();
