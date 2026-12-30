/**
 * Zero-dependency Looma plugin ZIP packager & SHA-256 generator.
 * Usage: node scripts/pack-plugin.mjs <plugin-folder-name> [out-dir]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC32_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function collectFiles(rootDir, relPrefix = '') {
  const results = [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const ent of entries) {
    if (ent.name === '.DS_Store' || ent.name === 'Thumbs.db' || ent.name.startsWith('.git')) {
      continue;
    }
    const full = path.join(rootDir, ent.name);
    const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      results.push(...collectFiles(full, rel));
    } else if (ent.isFile()) {
      results.push({ rel, data: fs.readFileSync(full) });
    }
  }
  return results;
}

function buildDeterministicZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.rel, 'utf8');
    const rawBuf = ent.data;
    const deflated = zlib.deflateRawSync(rawBuf, { level: 9 });
    const useDeflate = deflated.length < rawBuf.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawBuf;
    const crc = crc32(rawBuf);

    // Deterministic DOS timestamp (2026-01-01 00:00:00) for reproducible SHA-256 builds
    const dosTime = 0;
    const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, payload);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    centralParts.push(cdh, nameBuf);

    offset += 30 + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function main() {
  const folderName = process.argv[2];
  const outDir = path.resolve(process.argv[3] || 'dist');
  if (!folderName) {
    console.error('Usage: node scripts/pack-plugin.mjs <plugin-folder-name> [out-dir]');
    process.exit(1);
  }

  const pluginDir = path.resolve('plugins', folderName);
  const manifestPath = path.join(pluginDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing manifest.json in ${pluginDir}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  for (const field of ['id', 'name', 'version', 'apiVersion', 'main']) {
    if (!manifest[field] || typeof manifest[field] !== 'string') {
      throw new Error(`manifest.json missing required string field "${field}"`);
    }
  }
  const entryPath = path.join(pluginDir, manifest.main);
  if (!fs.existsSync(entryPath)) {
    throw new Error(`Declared main entry "${manifest.main}" does not exist`);
  }
  if (manifest.styles && !fs.existsSync(path.join(pluginDir, manifest.styles))) {
    throw new Error(`Declared styles "${manifest.styles}" does not exist`);
  }

  const files = collectFiles(pluginDir);
  const zipBuf = buildDeterministicZip(files);
  const sha256 = crypto.createHash('sha256').update(zipBuf).digest('hex').toLowerCase();

  fs.mkdirSync(outDir, { recursive: true });
  const zipName = `${manifest.id}-${manifest.version}.zip`;
  const zipPath = path.join(outDir, zipName);
  fs.writeFileSync(zipPath, zipBuf);
  fs.writeFileSync(path.join(outDir, `${zipName}.sha256`), `${sha256}  ${zipName}\n`, 'utf8');

  console.log(
    JSON.stringify(
      {
        id: manifest.id,
        version: manifest.version,
        zipName,
        zipPath,
        sizeBytes: zipBuf.length,
        sha256,
        files: files.map((f) => f.rel),
      },
      null,
      2,
    ),
  );
}

main();
