'use strict';

/**
 * SaraText rich mode - minimal ZIP writer
 *
 * A .docx is an OPC package: a plain ZIP archive of XML parts. Word,
 * LibreOffice and Google Docs all accept archives whose entries are stored
 * uncompressed (method 0), so the whole writer is a CRC-32 table, three
 * header shapes and an end-of-central-directory record. No zlib needed,
 * which matters because the renderer has no Node built-ins.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE 802.3, the one ZIP uses). */
function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** MS-DOS time/date words for the ZIP header. */
function dosDateTime(date) {
  const d = date instanceof Date ? date : new Date();
  const year = Math.max(1980, d.getFullYear());
  return {
    time: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() >> 1) & 31),
    date: (((year - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31),
  };
}

const encoder = new TextEncoder();

function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (typeof data === 'string') return encoder.encode(data);
  return new Uint8Array(data);
}

/**
 * Build a stored (uncompressed) ZIP archive.
 *
 * @param {{name: string, data: string|Uint8Array}[]} files
 * @param {{date?: Date}} [opts]
 * @returns {Uint8Array}
 */
export function makeZip(files, opts = {}) {
  const { time, date } = dosDateTime(opts.date);
  const entries = files.map((file) => {
    const name = encoder.encode(file.name);
    const data = toBytes(file.data);
    return { name, data, crc: crc32(data), offset: 0 };
  });

  let localSize = 0;
  let centralSize = 0;
  for (const e of entries) {
    localSize += 30 + e.name.length + e.data.length;
    centralSize += 46 + e.name.length;
  }

  const out = new Uint8Array(localSize + centralSize + 22);
  const view = new DataView(out.buffer);
  let offset = 0;

  for (const e of entries) {
    e.offset = offset;
    view.setUint32(offset, 0x04034b50, true);        // local file header
    view.setUint16(offset + 4, 20, true);            // version needed to extract
    view.setUint16(offset + 6, 0x0800, true);        // flags: UTF-8 names
    view.setUint16(offset + 8, 0, true);             // method: stored
    view.setUint16(offset + 10, time, true);
    view.setUint16(offset + 12, date, true);
    view.setUint32(offset + 14, e.crc, true);
    view.setUint32(offset + 18, e.data.length, true);
    view.setUint32(offset + 22, e.data.length, true);
    view.setUint16(offset + 26, e.name.length, true);
    view.setUint16(offset + 28, 0, true);            // extra length
    out.set(e.name, offset + 30);
    out.set(e.data, offset + 30 + e.name.length);
    offset += 30 + e.name.length + e.data.length;
  }

  const centralStart = offset;
  for (const e of entries) {
    view.setUint32(offset, 0x02014b50, true);        // central directory header
    view.setUint16(offset + 4, 20, true);            // version made by
    view.setUint16(offset + 6, 20, true);            // version needed
    view.setUint16(offset + 8, 0x0800, true);
    view.setUint16(offset + 10, 0, true);
    view.setUint16(offset + 12, time, true);
    view.setUint16(offset + 14, date, true);
    view.setUint32(offset + 16, e.crc, true);
    view.setUint32(offset + 20, e.data.length, true);
    view.setUint32(offset + 24, e.data.length, true);
    view.setUint16(offset + 28, e.name.length, true);
    view.setUint32(offset + 42, e.offset, true);     // local header offset
    out.set(e.name, offset + 46);
    offset += 46 + e.name.length;
  }

  view.setUint32(offset, 0x06054b50, true);          // end of central directory
  view.setUint16(offset + 8, entries.length, true);
  view.setUint16(offset + 10, entries.length, true);
  view.setUint32(offset + 12, centralSize, true);
  view.setUint32(offset + 16, centralStart, true);
  return out;
}

export { crc32 };
