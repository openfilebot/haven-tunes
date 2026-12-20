import {
  cidBytesToStr,
  cidStrToBytes,
  createFblReader,
  isFblRootCandidate,
  leafPiecesFromManifest,
  parseManifestCar,
} from 'haven-aol';

/**
 * FBL (Flexible Byte Layout) large-file reading, mirroring songbook's
 * foc-cache `FblPieceSource`: one gated file stored as many pieces under a
 * single root CID (`fcid`), with the record's `piece` holding the manifest
 * piece. The bytes assembled here are the file's stored bytes (FEE
 * ciphertext for gated records) exactly as sliced at upload, so callers
 * feed them into the existing decrypt/playback path unchanged.
 *
 * Piece retrieval returns the piece as stored: a single-block CARv1
 * envelope around the payload (foc-cache `CarV1.unwrapPayload` /
 * haven-cli `extract_car_bytes`). The manifest piece wraps the manifest
 * CAR as one raw block; each leaf piece wraps its leaf block. Both are
 * unwrapped below before use; non-CAR bytes pass through unchanged.
 */

export interface FblRecordRef {
  pieceCid?: string;
  fcid?: string;
}

/** Fetches one piece's raw bytes by PieceCID, or null when no copy answers. */
export type FetchPieceBytes = (pieceCid: string) => Promise<Uint8Array | null>;

export const FBL_READ_CHUNK_BYTES = 4 * 1024 * 1024;

const cidHex = (cid: Uint8Array): string =>
  Array.from(cid, (b) => b.toString(16).padStart(2, '0')).join('');

function parseCar(bytes: Uint8Array): Map<string, Uint8Array> | null {
  try {
    return parseManifestCar(bytes);
  } catch {
    return null;
  }
}

/** The sole block's bytes when a parsed CAR carries exactly one block. */
function soleBlock(blocks: Map<string, Uint8Array>): Uint8Array | null {
  if (blocks.size !== 1) return null;
  for (const v of blocks.values()) return v;
  return null;
}

/**
 * Manifest blocks for a fetched manifest piece, in either stored form
 * (bare manifest CAR, or a single-block CAR wrapping one), else null.
 */
function manifestBlocks(pieceBytes: Uint8Array, rootCid: Uint8Array): Map<string, Uint8Array> | null {
  const direct = parseCar(pieceBytes);
  if (!direct) return null;
  if (leafPiecesFromManifest(rootCid, direct)) return direct;
  const inner = soleBlock(direct);
  if (inner) {
    const unwrapped = parseCar(inner);
    if (unwrapped) return unwrapped;
  }
  return direct;
}

/** Stored leaf bytes: the leaf's block out of its single-block CAR envelope. */
function unwrapLeafBytes(pieceBytes: Uint8Array, leaf: { cid: string; length: number }): Uint8Array {
  if (leaf.length > 0 && pieceBytes.length === leaf.length) return pieceBytes;
  const blocks = parseCar(pieceBytes);
  if (blocks) {
    const byCid = blocks.get(cidHex(cidStrToBytes(leaf.cid)));
    if (byCid) return byCid;
    const sole = soleBlock(blocks);
    if (sole) return sole;
  }
  return pieceBytes;
}

/** A gated record (`piece` + `fcid`) whose `fcid` may be an FBL root. */
export function isFblCandidate(item: FblRecordRef): boolean {
  return Boolean(item.pieceCid && item.fcid && isFblRootCandidate(item.fcid));
}

/**
 * Assembles the stored bytes for an FBL record, or null when the record is
 * not an FBL file (legacy/single-piece manifest, missing manifest, or an
 * unreadable leaf) so the caller keeps its legacy path. Clear `fcid`-only
 * files never enter here: they have no manifest piece to discover.
 */
export async function fetchFblStoredBytes(
  item: FblRecordRef,
  fetchPiece: FetchPieceBytes,
  chunkBytes: number = FBL_READ_CHUNK_BYTES,
): Promise<Uint8Array | null> {
  if (!isFblCandidate(item) || !item.pieceCid || !item.fcid) return null;
  try {
    const manifestBytes = await fetchPiece(item.pieceCid);
    if (!manifestBytes) return null;

    const rootCid = cidStrToBytes(item.fcid);
    const blocks = manifestBlocks(manifestBytes, rootCid);
    if (!blocks) return null;
    const leafPieces = leafPiecesFromManifest(rootCid, blocks);
    if (!leafPieces) return null; // legacy/single-piece CAR: caller uses legacy path

    // Preload leaf pieces (fetchBlock is synchronous); the reader still
    // verifies each leaf's length on read.
    const leafBytesByCid = new Map<string, Uint8Array>();
    for (const leaf of leafPieces) {
      const bytes = await fetchPiece(leaf.piece);
      if (!bytes) return null;
      leafBytesByCid.set(cidHex(cidStrToBytes(leaf.cid)), unwrapLeafBytes(bytes, leaf));
    }

    const reader = createFblReader({
      rootCid,
      fetchBlock: (cid) => {
        const fromManifest = blocks.get(cidHex(cid));
        if (fromManifest) return fromManifest;
        const leaf = leafBytesByCid.get(cidHex(cid));
        if (leaf) return leaf;
        throw new Error(`FBL block ${cidBytesToStr(cid)} not in manifest or leaf pieces`);
      },
    });

    const total = reader.size();
    const out = new Uint8Array(total);
    const step = Number.isSafeInteger(chunkBytes) && chunkBytes > 0 ? chunkBytes : FBL_READ_CHUNK_BYTES;
    for (let offset = 0; offset < total; offset += step) {
      out.set(reader.readRange(offset, Math.min(step, total - offset)), offset);
    }
    return out;
  } catch {
    return null;
  }
}
