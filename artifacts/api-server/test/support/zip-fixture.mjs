import { spawnSync } from "node:child_process";

function u16(value) {
  const buf = Buffer.alloc(2);
  buf.writeUInt16LE(value & 0xffff);
  return buf;
}

function u32(value) {
  const buf = Buffer.alloc(4);
  buf.writeUInt32LE(value >>> 0);
  return buf;
}

function localEntry({ name, payload, method, flags, localCsz, localUsz, crc, cdCsz, cdUsz }) {
  const nameBuf = Buffer.from(name, "utf8");
  const local = Buffer.concat([
    u32(0x04034b50),
    u16(20),
    u16(flags),
    u16(method),
    u16(0),
    u16(0),
    u32(crc),
    u32(localCsz),
    u32(localUsz),
    u16(nameBuf.length),
    u16(0),
    nameBuf,
    payload,
  ]);
  return { local, nameBuf, flags, method, crc, cdCsz, cdUsz };
}

export function buildZip(parts) {
  const entries = parts.map(localEntry);
  const locals = [];
  const cds = [];
  let offset = 0;
  for (const entry of entries) {
    locals.push(entry.local);
    cds.push(Buffer.concat([
      u32(0x02014b50),
      u16(20),
      u16(20),
      u16(entry.flags),
      u16(entry.method),
      u16(0),
      u16(0),
      u32(entry.crc),
      u32(entry.cdCsz),
      u32(entry.cdUsz),
      u16(entry.nameBuf.length),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(0),
      u32(offset),
      entry.nameBuf,
    ]));
    offset += entry.local.length;
  }
  const central = Buffer.concat(cds);
  const eocd = Buffer.concat([
    u32(0x06054b50),
    u16(0),
    u16(0),
    u16(entries.length),
    u16(entries.length),
    u32(central.length),
    u32(offset),
    u16(0),
  ]);
  return Buffer.concat([...locals, central, eocd]);
}

// Deflate empty-block header. SheetJS's pure-JS inflater treats this as an
// empty stream and allocates the local-header uncompressed size immediately.
export const EMPTY_DEFLATE = Buffer.from([0x03, 0x00]);

export function declaredSizeZip(uncompressedBytes, { cdUncompressed = uncompressedBytes, name = "[Content_Types].xml" } = {}) {
  return buildZip([{
    name,
    payload: EMPTY_DEFLATE,
    method: 8,
    flags: 0,
    localCsz: EMPTY_DEFLATE.length,
    localUsz: uncompressedBytes,
    crc: 0,
    cdCsz: EMPTY_DEFLATE.length,
    cdUsz: cdUncompressed,
  }]);
}

export function decoyThenDeclaredZip(uncompressedBytes) {
  const decoy = Buffer.from("<workbook/>");
  return buildZip([
    {
      name: "xl/workbook.xml",
      payload: decoy,
      method: 0,
      flags: 0,
      localCsz: decoy.length,
      localUsz: decoy.length,
      crc: 0,
      cdCsz: decoy.length,
      cdUsz: decoy.length,
    },
    {
      name: "[Content_Types].xml",
      payload: EMPTY_DEFLATE,
      method: 8,
      flags: 0,
      localCsz: EMPTY_DEFLATE.length,
      localUsz: uncompressedBytes,
      crc: 0,
      cdCsz: EMPTY_DEFLATE.length,
      cdUsz: uncompressedBytes,
    },
  ]);
}

// Both the local header and the central directory claim uncompressed size 0.
// The deflate stream still expands to `uncompressedBytes`.
export function undeclaredExpansionZip(uncompressedBytes) {
  const compressed = deflateInChild(uncompressedBytes);
  return buildZip([{
    name: "xl/worksheets/sheet1.xml",
    payload: compressed,
    method: 8,
    flags: 0,
    localCsz: compressed.length,
    localUsz: 0,
    crc: 0,
    cdCsz: compressed.length,
    cdUsz: 0,
  }]);
}

function deflateInChild(uncompressedBytes) {
  const script = `
    import zlib from "node:zlib";
    const raw = Buffer.alloc(${Number(uncompressedBytes)}, 0x41);
    process.stdout.write(zlib.deflateRawSync(raw));
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    maxBuffer: 8 * 1024 * 1024,
  });
  if (child.status !== 0) {
    throw new Error(`deflate helper failed: ${child.stderr?.toString() ?? child.status}`);
  }
  return child.stdout;
}
