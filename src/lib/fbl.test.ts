import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it } from 'node:test';
import { cidBytesToStr, encodeRoot } from 'haven-aol';
import { fetchFblStoredBytes, isFblCandidate } from './fbl.ts';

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
    fetchPiece: async (piece: string) => dataByPiece.get(piece) ?? null,
  };
}

const fileBytes = new Uint8Array(1000).map((_, i) => (i * 7 + 3) & 0xff);

describe('isFblCandidate', () => {
  it('requires piece + dag-cbor fcid', () => {
    const { item } = fixture(fileBytes, [400, 600]);
    assert.equal(isFblCandidate(item), true);
    assert.equal(isFblCandidate({ fcid: item.fcid }), false); // clear fcid-only: legacy
    assert.equal(isFblCandidate({ pieceCid: item.pieceCid }), false);
    assert.equal(isFblCandidate({ pieceCid: item.pieceCid, fcid: cidBytesToStr(rawCid(fileBytes)) }), false);
    assert.equal(isFblCandidate({ pieceCid: item.pieceCid, fcid: 'not-a-cid' }), false);
  });
});

describe('fetchFblStoredBytes', () => {
  it('assembles stored bytes across leaves in chunks', async () => {
    const { item, fetchPiece } = fixture(fileBytes, [333, 333, 334]);
    const out = await fetchFblStoredBytes(item, fetchPiece, 128);
    assert.deepEqual(out, fileBytes);
  });

  it('returns null for a manifest without a piece index (legacy path)', async () => {
    const { item, fetchPiece } = fixture(fileBytes, [500, 500], false);
    assert.equal(await fetchFblStoredBytes(item, fetchPiece), null);
  });

  it('returns null without fetching for fcid-only / single-piece records', async () => {
    let calls = 0;
    const fetchPiece = async () => { calls++; return null; };
    assert.equal(await fetchFblStoredBytes({ fcid: 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi' }, fetchPiece), null);
    assert.equal(calls, 0);
  });

  it('returns null when a leaf piece is missing', async () => {
    const { item, fetchPiece } = fixture(fileBytes, [500, 500]);
    const partial = async (p: string) => (p.endsWith('leaf1piece') ? null : fetchPiece(p));
    assert.equal(await fetchFblStoredBytes(item, partial), null);
  });

  it('returns null when the manifest piece is not a CAR', async () => {
    const { item } = fixture(fileBytes, [500, 500]);
    assert.equal(await fetchFblStoredBytes(item, async () => new Uint8Array([1, 2, 3])), null);
  });
});
