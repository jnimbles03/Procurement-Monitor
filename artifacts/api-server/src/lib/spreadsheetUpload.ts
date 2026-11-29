import { promisify } from "node:util";
import zlib from "node:zlib";

export const MAX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;

export class SpreadsheetRejectedError extends Error {
  constructor(message: string, readonly status: 400 | 413) {
    super(message);
  }
}

const tooLarge = () =>
  new SpreadsheetRejectedError(
    `Spreadsheet expands to more than ${MAX_UNCOMPRESSED_BYTES / (1024 * 1024)} MB when decompressed.`,
    413,
  );
const malformed = () =>
  new SpreadsheetRejectedError("Spreadsheet file is corrupt or uses an unsupported format.", 400);

const LOCAL_HEADER_SIG = 0x04034b50;
const CENTRAL_HEADER_SIG = 0x02014b50;
const END_OF_CENTRAL_DIR_SIG = 0x06054b50;
const LOCAL_HEADER_LEN = 30;
const CENTRAL_HEADER_LEN = 46;
const END_OF_CENTRAL_DIR_LEN = 22;
// Encrypted, strong-encrypted, and masked-header flag bits.
const ENCRYPTION_FLAGS = 0x2041;

const inflateRaw = promisify(zlib.inflateRaw);

interface ZipEntry {
  name: Buffer;
  dosTimeDate: number;
  crc: number;
  method: number;
  data: Buffer;
  size: number;
}

// Same test SheetJS's XLSX.read uses to hand a buffer to its zip reader.
function looksLikeZip(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] < 0x09 && buf[3] < 0x09;
}

function readEntries(buf: Buffer): ZipEntry[] {
  const need = (start: number, len: number) => {
    if (start < 0 || len < 0 || start + len > buf.length) throw malformed();
  };

  let eocd = -1;
  for (let i = buf.length - END_OF_CENTRAL_DIR_LEN; i >= 0; i--) {
    if (buf.readUInt32LE(i) === END_OF_CENTRAL_DIR_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw malformed();

  const count = buf.readUInt16LE(eocd + 10);
  let cursor = buf.readUInt32LE(eocd + 16);
  let outputSize = END_OF_CENTRAL_DIR_LEN;
  let spanTotal = 0;
  const entries: ZipEntry[] = [];

  for (let i = 0; i < count; i++) {
    need(cursor, CENTRAL_HEADER_LEN);
    if (buf.readUInt32LE(cursor) !== CENTRAL_HEADER_SIG) throw malformed();
    const flags = buf.readUInt16LE(cursor + 8);
    const dosTimeDate = buf.readUInt32LE(cursor + 12);
    const crc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const size = buf.readUInt32LE(cursor + 24);
    const offset = buf.readUInt32LE(cursor + 42);
    cursor +=
      CENTRAL_HEADER_LEN +
      buf.readUInt16LE(cursor + 28) +
      buf.readUInt16LE(cursor + 30) +
      buf.readUInt16LE(cursor + 32);

    need(offset, LOCAL_HEADER_LEN);
    if (buf.readUInt32LE(offset) !== LOCAL_HEADER_SIG) throw malformed();
    const localFlags = buf.readUInt16LE(offset + 6);
    const method = buf.readUInt16LE(offset + 8);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);
    const nameStart = offset + LOCAL_HEADER_LEN;
    const dataStart = nameStart + nameLen + extraLen;
    need(dataStart, compressedSize);

    if ((flags | localFlags) & ENCRYPTION_FLAGS) throw malformed();
    if (method !== 0 && method !== 8) throw malformed();
    if (method === 0 && compressedSize !== size) throw malformed();

    outputSize += LOCAL_HEADER_LEN + CENTRAL_HEADER_LEN + 2 * nameLen + size;
    if (outputSize > MAX_UNCOMPRESSED_BYTES) throw tooLarge();

    // Entries that share bytes would let one compressed region be expanded many times.
    spanTotal += dataStart + compressedSize - offset;
    if (spanTotal > buf.length) throw malformed();

    const name = buf.subarray(nameStart, nameStart + nameLen);
    // Apple Numbers .iwa parts are snappy-compressed and decoded by SheetJS without a size limit.
    if (name.toString("latin1").toLowerCase().includes(".iwa")) throw malformed();

    entries.push({
      name,
      dosTimeDate,
      crc,
      method,
      data: buf.subarray(dataStart, dataStart + compressedSize),
      size,
    });
  }
  return entries;
}

async function inflateToDeclaredSize(data: Buffer, size: number): Promise<Buffer> {
  let out: Buffer;
  try {
    out = await inflateRaw(data, { maxOutputLength: Math.max(size, 1) });
  } catch (err) {
    throw (err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE" ? tooLarge() : malformed();
  }
  if (out.length !== size) throw malformed();
  return out;
}

function writeStoredZip(entries: { name: Buffer; dosTimeDate: number; crc: number; content: Buffer }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, dosTimeDate, crc, content } of entries) {
    const local = Buffer.alloc(LOCAL_HEADER_LEN);
    local.writeUInt32LE(LOCAL_HEADER_SIG, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(dosTimeDate, 10);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(content.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, content);

    const central = Buffer.alloc(CENTRAL_HEADER_LEN);
    central.writeUInt32LE(CENTRAL_HEADER_SIG, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(dosTimeDate, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(content.length, 20);
    central.writeUInt32LE(content.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += LOCAL_HEADER_LEN + name.length + content.length;
  }
  const centralLen = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(END_OF_CENTRAL_DIR_LEN);
  eocd.writeUInt32LE(END_OF_CENTRAL_DIR_SIG, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralLen, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

/**
 * Returns a buffer that is safe to pass to XLSX.read. Zip-based workbooks are
 * inflated here, each entry capped at the size its central directory declares
 * and the total capped at MAX_UNCOMPRESSED_BYTES, then rewritten with only
 * stored entries so SheetJS never runs its own unbounded inflater on uploads.
 */
export async function prepareSpreadsheetForParsing(buf: Buffer): Promise<Buffer> {
  if (!looksLikeZip(buf)) return buf;

  const stored = [];
  for (const entry of readEntries(buf)) {
    const content = entry.method === 8 ? await inflateToDeclaredSize(entry.data, entry.size) : entry.data;
    stored.push({ name: entry.name, dosTimeDate: entry.dosTimeDate, crc: entry.crc, content });
  }
  return writeStoredZip(stored);
}
