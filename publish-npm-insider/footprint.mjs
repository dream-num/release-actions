import { gunzipSync } from 'node:zlib';

const TAR_BLOCK_SIZE = 512;

function readTarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const nullIdx = slice.indexOf(0);
  return slice.subarray(0, nullIdx === -1 ? length : nullIdx).toString('utf8');
}

function readTarOctal(buf, start, length) {
  const raw = readTarString(buf, start, length).trim();
  if (!raw) return 0;
  return Number.parseInt(raw, 8);
}

/**
 * Inspects an npm .tgz buffer and returns package footprint metrics
 * (compressed size, unpacked size, file count, top directories, largest files).
 */
export function inspectTarballFootprint(tgzBytes) {
  const tarBuf = gunzipSync(tgzBytes);
  const files = [];
  let offset = 0;
  let paxPath = '';

  while (offset + TAR_BLOCK_SIZE <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + TAR_BLOCK_SIZE);
    // Two consecutive zero blocks mark end-of-archive.
    if (header.every((b) => b === 0)) break;

    const rawName = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const typeFlag = String.fromCharCode(header[156]);
    const size = readTarOctal(header, 124, 12);

    const dataStart = offset + TAR_BLOCK_SIZE;
    const dataBlocks = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    const nextOffset = dataStart + dataBlocks;

    if (typeFlag === 'x' && dataStart + size <= tarBuf.length) {
      // PAX extended header for long paths.
      const paxRaw = tarBuf.subarray(dataStart, dataStart + size).toString('utf8');
      const match = /\d+ path=([^\n]+)\n/u.exec(paxRaw);
      if (match) paxPath = match[1];
    } else if (typeFlag === 'L' && dataStart + size <= tarBuf.length) {
      // GNU LongLink path.
      paxPath = readTarString(tarBuf, dataStart, size);
    } else {
      const fullPath = (paxPath || (prefix ? `${prefix}/${rawName}` : rawName))
        .replace(/^\.\//u, '')
        .replace(/^package\//u, '');
      paxPath = '';

      // Regular file ('0' or '\0')
      if (typeFlag === '0' || typeFlag === '\0') {
        files.push({ path: fullPath, bytes: size });
      }
    }

    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  let unpackedSizeBytes = 0;
  const dirTotals = new Map();
  for (const file of files) {
    unpackedSizeBytes += file.bytes;
    const parts = file.path.split('/');
    const group =
      parts.length >= 3
        ? `${parts[0]}/${parts[1]}`
        : parts.length === 2
          ? parts[0]
          : '(root)';
    const prev = dirTotals.get(group) ?? { dir: group, bytes: 0, fileCount: 0 };
    prev.bytes += file.bytes;
    prev.fileCount += 1;
    dirTotals.set(group, prev);
  }

  const topDirectories = [...dirTotals.values()]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 10);

  const largestFiles = [...files]
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, 10);

  return {
    packageSizeBytes: tgzBytes.byteLength,
    unpackedSizeBytes,
    fileCount: files.length,
    topDirectories,
    largestFiles,
  };
}

export function buildFootprintObservationDocument({
  repo,
  runId,
  attempt,
  ref,
  commit,
  channel,
  distTag,
  transport,
  packages,
  now = new Date(),
}) {
  return {
    schema: 'univer.eval.package-footprint.v1',
    suite: 'package-footprint',
    repo,
    runId: Number(runId),
    attempt: Number(attempt),
    ref,
    commit,
    transport,
    publishedAt: now.toISOString(),
    observations: packages.map((pkg) => ({
      case: pkg.name,
      subject: {
        name: pkg.name,
        version: pkg.version,
        integrity: pkg.integrity,
        channel,
        distTag,
      },
      metrics: pkg.footprint,
    })),
  };
}

export function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}
