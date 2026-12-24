import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { cidBytesToStr, encodeRoot } from 'haven-aol';
import { isFblRootCandidate } from 'haven-aol';
import { fblStoredSource } from 'haven-aol/stream';

// Minimal CARv1 + DAG-CBOR fixture builders (test-only).

const sha256 = (b: Uint8Array) => new Uint8Array(createHash('sha256').update(b).digest());
const rawCid = (b: Uint8Array) => new Uint8Array([0x01, 0x55, 0x12, 0x20, ...sha256(b)]);
const dagCborCid = (b: Uint8Array) => new Uint8Array([0x01, 0x71, 0x12, 0x20, ...sha256(b)]);

function varint(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const byte = n & 0x7f;
    n = Math.floor(n / 128);
    out.push(n ? byte | 0x80 : byte);
    if (!n) return out;
  }
}

function cborHead(major: number, value: number): number[] {
  if (value < 24) return [(major << 5) | value];
  if (value < 0x100) return [(major << 5) | 24, value];
  if (value < 0x10000) return [(major << 5) | 25, value >> 8, value & 0xff];
  return [(major << 5) | 26, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

function cborText(s: string): Uint8Array {
  const body = new TextEncoder().encode(s);
  return new Uint8Array([...cborHead(3, body.length), ...body]);
}

function indexBlock(pieces: string[]): Uint8Array {
  const key = cborText('haven_fbl_piece_index');
  const arr = new Uint8Array([...cborHead(4, pieces.length), ...pieces.flatMap((p) => [...cborText(p)])]);
  return new Uint8Array([...cborHead(5, 1), ...key, ...arr]);
}

function manifestCar(rootCid: Uint8Array, blocks: Array<{ cid: Uint8Array; block: Uint8Array }>, pieces: string[] | null): Uint8Array {
  const headerBody = new Uint8Array([
    ...cborHead(5, 1), ...cborText('version'), ...cborHead(0, 1),
  ]);
  const all = pieces ? [...blocks, { cid: dagCborCid(indexBlock(pieces)), block: indexBlock(pieces) }] : blocks;
  const parts: number[] = [...varint(headerBody.length), ...headerBody];
  for (const { cid, block } of all) {
    const section = new Uint8Array([...cid, ...block]);
    parts.push(...varint(section.length), ...section);
  }
  return new Uint8Array(parts);
}

/** A stored piece: one raw block in a CARv1 envelope, as retrieval returns it. */
function pieceCar(block: Uint8Array, cid: Uint8Array): Uint8Array {
  const headerBody = new Uint8Array([
    ...cborHead(5, 1), ...cborText('version'), ...cborHead(0, 1),
  ]);
  const section = new Uint8Array([...cid, ...block]);
  return new Uint8Array([...varint(headerBody.length), ...headerBody, ...varint(section.length), ...section]);
}

function fixture(file: Uint8Array, leafSizes: number[], withIndex = true) {
  const leaves: Array<readonly [number, Uint8Array]> = [];
  const dataByPiece = new Map<string, Uint8Array>();
  let off = 0;
  leafSizes.forEach((len, i) => {
    const slice = file.slice(off, off + len);
    const cid = rawCid(slice);
    leaves.push([len, cid]);
    dataByPiece.set(`bafkzcibleaf${i}piece`, pieceCar(slice, cid));
    off += len;
  });
  const { rootCid, blocks } = encodeRoot(leaves as Array<[number, Uint8Array]>);
  const pieces = [...dataByPiece.keys()];
  const manifest = manifestCar(rootCid, blocks, withIndex ? pieces : null);
  dataByPiece.set('bafkzcibmanifestpiece', pieceCar(manifest, rawCid(manifest)));
  return {
    item: { pieceCid: 'bafkzcibmanifestpiece', fcid: cidBytesToStr(rootCid) },
    manifestBytes: manifest,
    fetchPiece: async (piece: string) => {
      const bytes = dataByPiece.get(piece);
      if (!bytes) throw new Error(`unexpected piece fetch: ${piece}`);
      return bytes;
    },
  };
}

const fileBytes = new Uint8Array(1000).map((_, i) => (i * 7 + 3) & 0xff);

describe('isFblRootCandidate (shared haven-aol)', () => {
  it('requires a dag-cbor fcid', () => {
    const { item } = fixture(fileBytes, [400, 600]);
    assert.equal(isFblRootCandidate(item.fcid), true);
    assert.equal(isFblRootCandidate(cidBytesToStr(rawCid(fileBytes))), false);
    assert.equal(isFblRootCandidate('not-a-cid'), false);
  });
});

async function collect(source: Awaited<ReturnType<typeof fblStoredSource>>): Promise<Uint8Array> {
  const reader = (await source!.openRange(0, source!.size)).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.byteLength; }
  return out;
}

describe('fblStoredSource (shared haven-aol/stream)', () => {
  it('assembles stored bytes across leaves in chunks', async () => {
    const fx = fixture(fileBytes, [333, 333, 334]);
    const source = await fblStoredSource({ rootCid: fx.item.fcid, manifestBytes: fx.manifestBytes, fetchPiece: fx.fetchPiece });
    assert.ok(source);
    assert.deepEqual(await collect(source), fileBytes);
  });

  it('returns null for a manifest without a piece index (single-piece record)', async () => {
    const fx = fixture(fileBytes, [500, 500], false);
    assert.equal(await fblStoredSource({ rootCid: fx.item.fcid, manifestBytes: fx.manifestBytes, fetchPiece: fx.fetchPiece }), null);
  });

  it('propagates leaf fetch failures once the layout is proven', async () => {
    const fx = fixture(fileBytes, [500, 500]);
    const partial = async (piece: string) => {
      if (piece.endsWith('leaf1piece')) throw new Error('leaf piece unavailable');
      return fx.fetchPiece(piece);
    };
    const source = await fblStoredSource({ rootCid: fx.item.fcid, manifestBytes: fx.manifestBytes, fetchPiece: partial });
    await assert.rejects(collect(source), /leaf piece unavailable/);
  });
});
