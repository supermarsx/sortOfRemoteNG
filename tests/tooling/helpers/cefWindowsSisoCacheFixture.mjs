import { zstdCompressSync } from "node:zlib";

// Independent protobuf writer for modeled cache DATA, using the exact pinned
// Siso state.proto/index ABI. Native producer regressions are recorded separately.
function cacheVarint(value) {
  let n = BigInt(value);
  const bytes = [];
  while (n > 127n) {
    bytes.push(Number(n & 127n) | 128);
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}
export function cacheField(number, value) {
  return typeof value === "bigint" || typeof value === "number"
    ? Buffer.concat([cacheVarint(number * 8), cacheVarint(value)])
    : Buffer.concat([
        cacheVarint(number * 8 + 2),
        cacheVarint(Buffer.byteLength(value)),
        Buffer.from(value),
      ]);
}
export function modelSisoCache(files, change = () => {}) {
  const entries = files.map((file) => ({
    ...file,
    cmd: Buffer.alloc(32, 1),
    edge: Buffer.alloc(32, 2),
    local: 1,
  }));
  const settings = { version: 0x51500001, stateFields: [], entryFields: [] };
  change(entries, settings);
  const body = Buffer.concat([
    ...entries.map((e) =>
      cacheField(
        1,
        Buffer.concat([
          cacheField(1, cacheField(1, e.time)),
          cacheField(2, e.name),
          cacheField(
            3,
            Buffer.concat([cacheField(1, e.hash), cacheField(2, e.bytes)]),
          ),
          ...(e.cmd ? [cacheField(6, e.cmd)] : []),
          cacheField(8, e.time),
          ...(e.edge ? [cacheField(9, e.edge)] : []),
          cacheField(10, e.local),
          ...settings.entryFields,
        ]),
      ),
    ),
    ...settings.stateFields,
  ]);
  const compressed = zstdCompressSync(body),
    header = Buffer.alloc(29);
  Buffer.from("28b52ffd2000010000", "hex").copy(header);
  header.writeUInt32LE(0x184d2a50, 9);
  header.writeUInt32LE(12, 13);
  header.writeUInt32LE(settings.version, 17);
  header.writeUInt32LE(compressed.length, 21);
  header.writeUInt32LE(body.length, 25);
  return Buffer.concat([header, compressed]);
}
