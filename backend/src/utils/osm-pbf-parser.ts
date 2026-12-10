import fs from 'fs';
import zlib from 'zlib';

export interface OsmElement {
  osmType: 'node' | 'way' | 'relation';
  id: number;
  tags: Record<string, string>;
}

function readVarint(buf: Buffer, pos: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let p = pos;
  while (p < buf.length) {
    const b = buf[p++];
    result += (b & 0x7f) * Math.pow(2, shift);
    if ((b & 0x80) === 0) return { value: result, next: p };
    shift += 7;
  }
  throw new Error('Truncated varint in OSM PBF');
}

function skipField(buf: Buffer, pos: number, wireType: number): number {
  if (wireType === 0) return readVarint(buf, pos).next;
  if (wireType === 1) return pos + 8;
  if (wireType === 2) {
    const len = readVarint(buf, pos);
    return len.next + len.value;
  }
  if (wireType === 5) return pos + 4;
  throw new Error(`Unsupported protobuf wire type: ${wireType}`);
}

function readPackedVarints(buf: Buffer): number[] {
  const vals: number[] = [];
  let p = 0;
  while (p < buf.length) {
    const r = readVarint(buf, p);
    vals.push(r.value);
    p = r.next;
  }
  return vals;
}

function decodeZigZag(n: number): number {
  return n % 2 === 0 ? n / 2 : -((n + 1) / 2);
}

function parseBlobHeader(buf: Buffer): { type: string; datasize: number } {
  let p = 0;
  let type = '';
  let datasize = 0;
  while (p < buf.length) {
    const tag = readVarint(buf, p);
    p = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 7;
    if (field === 1 && wire === 2) {
      const len = readVarint(buf, p);
      type = buf.toString('utf8', len.next, len.next + len.value);
      p = len.next + len.value;
    } else if (field === 3 && wire === 0) {
      const val = readVarint(buf, p);
      datasize = val.value;
      p = val.next;
    } else {
      p = skipField(buf, p, wire);
    }
  }
  return { type, datasize };
}

function parseBlobData(buf: Buffer): Buffer {
  let p = 0;
  let raw: Buffer | null = null;
  let zlibData: Buffer | null = null;
  while (p < buf.length) {
    const tag = readVarint(buf, p);
    p = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 7;
    if (field === 1 && wire === 2) {
      const len = readVarint(buf, p);
      raw = buf.subarray(len.next, len.next + len.value);
      p = len.next + len.value;
    } else if (field === 3 && wire === 2) {
      const len = readVarint(buf, p);
      zlibData = buf.subarray(len.next, len.next + len.value);
      p = len.next + len.value;
    } else {
      p = skipField(buf, p, wire);
    }
  }
  if (raw) return raw;
  if (zlibData) return zlib.inflateSync(zlibData);
  throw new Error('OSM PBF Blob has neither raw nor zlib_data');
}

function parseStringTable(buf: Buffer): string[] {
  const strings: string[] = [];
  let p = 0;
  while (p < buf.length) {
    const tag = readVarint(buf, p);
    p = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 7;
    if (field === 1 && wire === 2) {
      const len = readVarint(buf, p);
      strings.push(buf.toString('utf8', len.next, len.next + len.value));
      p = len.next + len.value;
    } else {
      p = skipField(buf, p, wire);
    }
  }
  return strings;
}

function parseTaggedElement(buf: Buffer, stringTable: string[], signedId: boolean): { id: number; tags: Record<string, string> } {
  let p = 0;
  let id = 0;
  const keys: number[] = [];
  const vals: number[] = [];

  while (p < buf.length) {
    const tag = readVarint(buf, p);
    p = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 7;
    if (field === 1 && wire === 0) {
      const v = readVarint(buf, p);
      id = signedId ? decodeZigZag(v.value) : v.value;
      p = v.next;
    } else if (field === 2 && wire === 2) {
      const len = readVarint(buf, p);
      keys.push(...readPackedVarints(buf.subarray(len.next, len.next + len.value)));
      p = len.next + len.value;
    } else if (field === 3 && wire === 2) {
      const len = readVarint(buf, p);
      vals.push(...readPackedVarints(buf.subarray(len.next, len.next + len.value)));
      p = len.next + len.value;
    } else {
      p = skipField(buf, p, wire);
    }
  }

  const tags: Record<string, string> = {};
  for (let i = 0; i < Math.min(keys.length, vals.length); i++) {
    const k = stringTable[keys[i]];
    const v = stringTable[vals[i]];
    if (k !== undefined && v !== undefined) tags[k] = v;
  }
  return { id, tags };
}

function parseDenseNodes(buf: Buffer, stringTable: string[]): OsmElement[] {
  let p = 0;
  let idsPacked: number[] = [];
  let keysVals: number[] = [];

  while (p < buf.length) {
    const tag = readVarint(buf, p);
    p = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 7;
    if (field === 1 && wire === 2) {
      const len = readVarint(buf, p);
      idsPacked = readPackedVarints(buf.subarray(len.next, len.next + len.value));
      p = len.next + len.value;
    } else if (field === 10 && wire === 2) {
      const len = readVarint(buf, p);
      keysVals = readPackedVarints(buf.subarray(len.next, len.next + len.value));
      p = len.next + len.value;
    } else {
      p = skipField(buf, p, wire);
    }
  }

  const elements: OsmElement[] = [];
  let curId = 0;
  let kvPos = 0;

  for (let i = 0; i < idsPacked.length; i++) {
    curId += decodeZigZag(idsPacked[i]);
    const tags: Record<string, string> = {};
    while (kvPos < keysVals.length) {
      const kIdx = keysVals[kvPos++];
      if (kIdx === 0) break;
      const vIdx = keysVals[kvPos++];
      const k = stringTable[kIdx];
      const v = stringTable[vIdx];
      if (k !== undefined && v !== undefined) tags[k] = v;
    }
    if (Object.keys(tags).length > 0) {
      elements.push({ osmType: 'node', id: curId, tags });
    }
  }
  return elements;
}

function parsePrimitiveGroup(buf: Buffer, stringTable: string[]): OsmElement[] {
  const out: OsmElement[] = [];
  let p = 0;
  while (p < buf.length) {
    const tag = readVarint(buf, p);
    p = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 7;
    if (wire === 2 && (field === 1 || field === 2 || field === 3 || field === 4)) {
      const len = readVarint(buf, p);
      const sub = buf.subarray(len.next, len.next + len.value);
      p = len.next + len.value;
      if (field === 1) {
        const node = parseTaggedElement(sub, stringTable, true);
        if (Object.keys(node.tags).length > 0) out.push({ osmType: 'node', ...node });
      } else if (field === 2) {
        out.push(...parseDenseNodes(sub, stringTable));
      } else if (field === 3) {
        const way = parseTaggedElement(sub, stringTable, false);
        if (Object.keys(way.tags).length > 0) out.push({ osmType: 'way', ...way });
      } else if (field === 4) {
        const rel = parseTaggedElement(sub, stringTable, false);
        if (Object.keys(rel.tags).length > 0) out.push({ osmType: 'relation', ...rel });
      }
    } else {
      p = skipField(buf, p, wire);
    }
  }
  return out;
}

function parsePrimitiveBlock(buf: Buffer): OsmElement[] {
  let p = 0;
  let stringTable: string[] = [];
  const groups: Buffer[] = [];

  while (p < buf.length) {
    const tag = readVarint(buf, p);
    p = tag.next;
    const field = tag.value >>> 3;
    const wire = tag.value & 7;
    if (field === 1 && wire === 2) {
      const len = readVarint(buf, p);
      stringTable = parseStringTable(buf.subarray(len.next, len.next + len.value));
      p = len.next + len.value;
    } else if (field === 2 && wire === 2) {
      const len = readVarint(buf, p);
      groups.push(buf.subarray(len.next, len.next + len.value));
      p = len.next + len.value;
    } else {
      p = skipField(buf, p, wire);
    }
  }

  const elements: OsmElement[] = [];
  for (const g of groups) {
    elements.push(...parsePrimitiveGroup(g, stringTable));
  }
  return elements;
}

/**
 * Stream/iterate OSM PBF file blocks sequentially without loading the entire decoded dataset at once.
 */
export async function streamOsmPbfFile(
  filePath: string,
  options: {
    offset?: number;
    limit?: number;
    filter?: (el: OsmElement) => boolean;
    onElements: (elements: OsmElement[]) => Promise<void> | void;
  }
): Promise<{ totalElements: number; scannedElements: number; nextOffset: number; hasMore: boolean }> {
  const fd = fs.openSync(filePath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    let filePos = 0;
    let elementIndex = 0;
    let scannedElements = 0;
    let emitted = 0;
    const startOffset = Math.max(0, options.offset || 0);
    const maxElements = options.limit && options.limit > 0 ? options.limit : Number.POSITIVE_INFINITY;
    let hasMore = false;

    while (filePos + 4 <= stat.size) {
      const lenBuf = Buffer.alloc(4);
      fs.readSync(fd, lenBuf, 0, 4, filePos);
      filePos += 4;
      const headerLen = lenBuf.readInt32BE(0);
      if (headerLen <= 0 || filePos + headerLen > stat.size) break;

      const hdrBuf = Buffer.alloc(headerLen);
      fs.readSync(fd, hdrBuf, 0, headerLen, filePos);
      filePos += headerLen;

      const hdr = parseBlobHeader(hdrBuf);
      if (hdr.datasize <= 0 || filePos + hdr.datasize > stat.size) break;

      if (hdr.type === 'OSMData') {
        const blobBuf = Buffer.alloc(hdr.datasize);
        fs.readSync(fd, blobBuf, 0, hdr.datasize, filePos);
        const rawBlock = parseBlobData(blobBuf);
        const elements = parsePrimitiveBlock(rawBlock);

        const slice: OsmElement[] = [];
        for (const el of elements) {
          if (elementIndex < startOffset) {
            elementIndex++;
            continue;
          }
          scannedElements++;
          if (options.filter && !options.filter(el)) {
            elementIndex++;
            continue;
          }
          if (emitted >= maxElements) {
            hasMore = true;
            break;
          }
          slice.push(el);
          elementIndex++;
          emitted++;
        }
        if (slice.length > 0) {
          await options.onElements(slice);
        }
        if (hasMore) {
          filePos += hdr.datasize;
          break;
        }
      }
      filePos += hdr.datasize;
    }

    return {
      totalElements: emitted,
      scannedElements,
      nextOffset: elementIndex,
      hasMore
    };
  } finally {
    fs.closeSync(fd);
  }
}

