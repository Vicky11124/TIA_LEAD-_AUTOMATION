import fs from 'fs';
import zlib from 'zlib';
import { Readable } from 'stream';

/**
 * Parse RFC-4180 CSV text into an array of header-keyed records.
 */
export function parseCsvText(csvText: string): Array<Record<string, string>> {
  const clean = csvText.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell.length > 0)) rows.push(row);
  }

  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim());
  const records: Array<Record<string, string>> = [];

  for (let r = 1; r < rows.length; r++) {
    const vals = rows[r];
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      const header = headers[c];
      if (!header) continue;
      obj[header] = vals[c] ?? '';
    }
    records.push(obj);
  }
  return records;
}

/**
 * Open a readable stream for .csv, .gz, or the first .csv entry inside a .zip archive.
 * Uses ZIP Central Directory offsets so Data Descriptor ZIPs stream reliably.
 */
export function openTextInputStream(filePath: string): Readable {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.gz')) {
    return fs.createReadStream(filePath).pipe(zlib.createGunzip());
  }
  if (lower.endsWith('.zip')) {
    return openFirstZipEntryStream(filePath);
  }
  return fs.createReadStream(filePath);
}

function openFirstZipEntryStream(zipPath: string): Readable {
  const fd = fs.openSync(zipPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const tailLen = Math.min(stat.size, 65557);
    const tailBuf = Buffer.alloc(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, stat.size - tailLen);

    // Find End of Central Directory signature 0x06054b50
    let eocdOffset = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (
        tailBuf[i] === 0x50 &&
        tailBuf[i + 1] === 0x4b &&
        tailBuf[i + 2] === 0x05 &&
        tailBuf[i + 3] === 0x06
      ) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) {
      throw new Error('Invalid ZIP archive: EOCD signature not found');
    }

    const cdSize = tailBuf.readUInt32LE(eocdOffset + 12);
    const cdOffset = tailBuf.readUInt32LE(eocdOffset + 16);
    const cdBuf = Buffer.alloc(cdSize);
    fs.readSync(fd, cdBuf, 0, cdSize, cdOffset);

    let pos = 0;
    while (pos + 46 <= cdBuf.length) {
      const sig = cdBuf.readUInt32LE(pos);
      if (sig !== 0x02014b50) break;

      const method = cdBuf.readUInt16LE(pos + 10);
      const compSize = cdBuf.readUInt32LE(pos + 20);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);
      const entryName = cdBuf.toString('utf8', pos + 46, pos + 46 + nameLen);

      if (!entryName.endsWith('/') && (entryName.toLowerCase().endsWith('.csv') || entryName.toLowerCase().endsWith('.txt'))) {
        const lfh = Buffer.alloc(30);
        fs.readSync(fd, lfh, 0, 30, localHeaderOffset);
        if (lfh.readUInt32LE(0) !== 0x04034b50) {
          throw new Error('Invalid ZIP local file header');
        }
        const lfhNameLen = lfh.readUInt16LE(26);
        const lfhExtraLen = lfh.readUInt16LE(28);
        const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
        const dataEnd = dataStart + compSize - 1;
        fs.closeSync(fd);

        const rawStream = fs.createReadStream(zipPath, { start: dataStart, end: dataEnd });
        if (method === 0) return rawStream;
        if (method === 8) return rawStream.pipe(zlib.createInflateRaw());
        throw new Error(`Unsupported ZIP compression method: ${method}`);
      }

      pos += 46 + nameLen + extraLen + commentLen;
    }

    throw new Error('No CSV/TXT entry found inside ZIP archive');
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Stream CSV records in bounded batches without loading whole files into memory.
 */
export async function streamCsvFile(
  filePath: string,
  options: {
    offset?: number;
    limit?: number;
    onBatch: (records: Array<Record<string, string>>, nextOffset: number) => Promise<void> | void;
    batchSize?: number;
  }
): Promise<{ totalRead: number; nextOffset: number; hasMore: boolean }> {
  const stream = openTextInputStream(filePath);
  const startOffset = Math.max(0, options.offset || 0);
  const maxRecords = options.limit && options.limit > 0 ? options.limit : Number.POSITIVE_INFINITY;
  const batchSize = Math.max(1, options.batchSize || 200);

  let headers: string[] | null = null;
  let buffer = '';
  let inQuotes = false;
  let currentRow: string[] = [];
  let currentField = '';
  let dataRowIndex = 0;
  let emittedCount = 0;
  let hasMore = false;
  let batch: Array<Record<string, string>> = [];

  const flushRow = async () => {
    currentRow.push(currentField.trim());
    currentField = '';
    const row = currentRow;
    currentRow = [];
    if (!row.some((c) => c.length > 0)) return;

    if (!headers) {
      headers = row.map((h) => h.replace(/^\uFEFF/, '').trim());
      return;
    }

    if (dataRowIndex < startOffset) {
      dataRowIndex++;
      return;
    }

    if (emittedCount >= maxRecords) {
      hasMore = true;
      return;
    }

    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      if (headers[c]) obj[headers[c]] = row[c] ?? '';
    }
    batch.push(obj);
    dataRowIndex++;
    emittedCount++;

    if (batch.length >= batchSize) {
      const toSend = batch;
      batch = [];
      await options.onBatch(toSend, dataRowIndex);
    }
  };

  for await (const chunk of stream) {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let i = 0;
    for (; i < buffer.length; i++) {
      if (hasMore) break;
      const ch = buffer[i];
      if (inQuotes) {
        if (ch === '"') {
          if (i + 1 < buffer.length) {
            if (buffer[i + 1] === '"') {
              currentField += '"';
              i++;
            } else {
              inQuotes = false;
            }
          } else {
            // Keep trailing quote for next chunk
            break;
          }
        } else {
          currentField += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        currentRow.push(currentField.trim());
        currentField = '';
      } else if (ch === '\r') {
        if (i + 1 < buffer.length) {
          if (buffer[i + 1] === '\n') i++;
          await flushRow();
        } else {
          break;
        }
      } else if (ch === '\n') {
        await flushRow();
      } else {
        currentField += ch;
      }
    }
    buffer = buffer.slice(i);
    if (hasMore) {
      stream.destroy();
      break;
    }
  }

  if (!hasMore && (buffer.length > 0 || currentField.length > 0 || currentRow.length > 0)) {
    currentField += buffer;
    await flushRow();
  }

  if (batch.length > 0) {
    await options.onBatch(batch, dataRowIndex);
  }

  return {
    totalRead: emittedCount,
    nextOffset: dataRowIndex,
    hasMore
  };
}

