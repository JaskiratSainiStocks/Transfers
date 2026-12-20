import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  entryName: string; // POSIX relative path inside zip
  filePath: string;
}

/**
 * Pure Node.js ZIP builder with zero external dependencies.
 * Uses STORE for already-compressed `.gz`/`.zip` files and DEFLATE for plain text/JSON.
 */
export function buildZipBufferFromFiles(entries: ZipEntryInput[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const rawData = fs.readFileSync(entry.filePath);
    const nameBuf = Buffer.from(entry.entryName.replace(/\\/g, '/'), 'utf-8');
    const crc = crc32(rawData);
    const alreadyCompressed = /\.(gz|zip|png|jpg|jpeg|webp)$/i.test(entry.entryName);
    const method = alreadyCompressed ? 0 : 8;
    const compData = alreadyCompressed ? rawData : zlib.deflateRawSync(rawData, { level: 6 });

    // Local file header (30 bytes + name)
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header signature
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // mod time
    local.writeUInt16LE(0x5421, 12); // mod date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compData.length, 18);
    local.writeUInt32LE(rawData.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra len

    localChunks.push(local, nameBuf, compData);

    // Central directory header (46 bytes + name)
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); // central dir signature
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 flag
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12); // mod time
    central.writeUInt16LE(0x5421, 14); // mod date
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compData.length, 20);
    central.writeUInt32LE(rawData.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra len
    central.writeUInt16LE(0, 32); // comment len
    central.writeUInt16LE(0, 34); // disk start
    central.writeUInt16LE(0, 36); // internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42); // relative offset of local header

    centralChunks.push(central, nameBuf);
    offset += local.length + nameBuf.length + compData.length;
  }

  const centralSize = centralChunks.reduce((s, b) => s + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // end of central dir signature
  eocd.writeUInt16LE(0, 4); // disk #
  eocd.writeUInt16LE(0, 6); // central dir disk #
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

export function collectFilesForZip(targetAbsPath: string, baseAbsDir: string): ZipEntryInput[] {
  const out: ZipEntryInput[] = [];
  const walk = (cur: string) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (ent.name.endsWith('.tmp')) continue;
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) {
        out.push({
          entryName: path.relative(baseAbsDir, full).replace(/\\/g, '/'),
          filePath: full,
        });
      }
    }
  };
  walk(targetAbsPath);
  return out;
}
