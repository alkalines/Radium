import { inflateRawSync } from "node:zlib";

/**
 * Minimal ZIP reader for `convex export` archives: the central directory is parsed and each entry
 * is inflated on demand (`store` and `deflate` methods, which is all Convex writes). The importer
 * is a Bun/Node CLI, so `node:zlib` is fine; entry names are matched exactly, never extracted to
 * disk, so a hostile archive cannot write outside the blob store. CRC-32 is verified so a
 * truncated download fails before any row is mapped.
 */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (IEEE) of `bytes`, as used by ZIP entries. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

type ZipEntry = {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  crc: number;
  localHeaderOffset: number;
};

const EOCD_SIGNATURE = 0x06054b50;
const EOCD64_SIGNATURE = 0x06064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const ZIP64_MARKER = 0xffffffff;

/** A parsed ZIP archive held in memory. */
export class ExportZip {
  readonly #bytes: Uint8Array;
  readonly #entries = new Map<string, ZipEntry>();

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
    this.#readCentralDirectory();
  }

  /** Entry names in central-directory order. */
  names(): string[] {
    return [...this.#entries.keys()];
  }

  /** Whether an entry with this exact name exists. */
  has(name: string): boolean {
    return this.#entries.has(name);
  }

  /** The inflated bytes of one entry, CRC-checked. Throws when absent or corrupt. */
  read(name: string): Uint8Array {
    const entry = this.#entries.get(name);
    if (!entry) throw new Error(`export ZIP has no entry ${name}`);
    const view = new DataView(this.#bytes.buffer, this.#bytes.byteOffset, this.#bytes.byteLength);
    if (view.getUint32(entry.localHeaderOffset, true) !== LOCAL_SIGNATURE) {
      throw new Error(`export ZIP entry ${name} has a corrupt local header`);
    }
    const nameLength = view.getUint16(entry.localHeaderOffset + 26, true);
    const extraLength = view.getUint16(entry.localHeaderOffset + 28, true);
    const start = entry.localHeaderOffset + 30 + nameLength + extraLength;
    const compressed = this.#bytes.subarray(start, start + entry.compressedSize);
    let data: Uint8Array;
    if (entry.method === 0) {
      data = new Uint8Array(compressed);
    } else if (entry.method === 8) {
      data = inflateRawSync(compressed);
    } else {
      throw new Error(
        `export ZIP entry ${name} uses unsupported compression method ${entry.method}`,
      );
    }
    if (data.byteLength !== entry.uncompressedSize) {
      throw new Error(
        `export ZIP entry ${name} inflated to ${data.byteLength} bytes, expected ${entry.uncompressedSize}`,
      );
    }
    if (crc32(data) !== entry.crc) {
      throw new Error(
        `export ZIP entry ${name} fails its CRC-32 check (corrupt or truncated export)`,
      );
    }
    return data;
  }

  /** One entry decoded as UTF-8 text. */
  text(name: string): string {
    return new TextDecoder().decode(this.read(name));
  }

  #readCentralDirectory(): void {
    const view = new DataView(this.#bytes.buffer, this.#bytes.byteOffset, this.#bytes.byteLength);
    // The End Of Central Directory record ends the archive; scan the tail for its signature.
    const tailStart = Math.max(0, this.#bytes.byteLength - (0xffff + 22));
    let eocd = -1;
    for (let i = this.#bytes.byteLength - 22; i >= tailStart; i--) {
      if (view.getUint32(i, true) === EOCD_SIGNATURE) {
        eocd = i;
        break;
      }
    }
    if (eocd === -1) throw new Error("not a ZIP archive (no end-of-central-directory record)");

    let count = view.getUint16(eocd + 10, true);
    let directoryOffset = view.getUint32(eocd + 16, true);
    if (count === 0xffff || directoryOffset === ZIP64_MARKER) {
      // ZIP64: the locator sits directly before the classic record.
      const locator = eocd - 20;
      if (locator < 0 || view.getUint32(locator, true) !== 0x07064b50) {
        throw new Error("ZIP64 end-of-central-directory locator is missing");
      }
      const directory64 = Number(view.getBigUint64(locator + 8, true));
      if (view.getUint32(directory64, true) !== EOCD64_SIGNATURE) {
        throw new Error("ZIP64 end-of-central-directory record is corrupt");
      }
      count = Number(view.getBigUint64(directory64 + 32, true));
      directoryOffset = Number(view.getBigUint64(directory64 + 48, true));
    }

    const decoder = new TextDecoder();
    let offset = directoryOffset;
    for (let i = 0; i < count; i++) {
      if (view.getUint32(offset, true) !== CENTRAL_SIGNATURE) {
        throw new Error("export ZIP central directory is corrupt");
      }
      const method = view.getUint16(offset + 10, true);
      const crc = view.getUint32(offset + 16, true);
      let compressedSize = view.getUint32(offset + 20, true);
      let uncompressedSize = view.getUint32(offset + 24, true);
      const nameLength = view.getUint16(offset + 28, true);
      const extraLength = view.getUint16(offset + 30, true);
      const commentLength = view.getUint16(offset + 32, true);
      let localHeaderOffset = view.getUint32(offset + 42, true);
      // ZIP64 extra field (tag 0x0001) carries the real values for whichever fields overflowed.
      const extraStart = offset + 46 + nameLength;
      let extraOffset = extraStart;
      while (extraOffset + 4 <= extraStart + extraLength) {
        const tag = view.getUint16(extraOffset, true);
        const size = view.getUint16(extraOffset + 2, true);
        if (tag === 0x0001) {
          let p = extraOffset + 4;
          if (uncompressedSize === ZIP64_MARKER) {
            uncompressedSize = Number(view.getBigUint64(p, true));
            p += 8;
          }
          if (compressedSize === ZIP64_MARKER) {
            compressedSize = Number(view.getBigUint64(p, true));
            p += 8;
          }
          if (localHeaderOffset === ZIP64_MARKER) {
            localHeaderOffset = Number(view.getBigUint64(p, true));
          }
          break;
        }
        extraOffset += 4 + size;
      }
      const name = decoder.decode(this.#bytes.subarray(offset + 46, offset + 46 + nameLength));
      this.#entries.set(name, {
        name,
        method,
        compressedSize,
        uncompressedSize,
        crc,
        localHeaderOffset,
      });
      offset += 46 + nameLength + extraLength + commentLength;
    }
    if (this.#entries.size === 0) throw new Error("export ZIP is empty");
  }
}
