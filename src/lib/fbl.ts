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

    const blocks = parseManifestCar(manifestBytes);
    const rootCid = cidStrToBytes(item.fcid);
    const leafPieces = leafPiecesFromManifest(rootCid, blocks);
    if (!leafPieces) return null; // legacy/single-piece CAR: caller uses legacy path

    // Preload leaf pieces (fetchBlock is synchronous); the reader still
    // verifies each leaf's length on read.
    const leafBytesByCid = new Map<string, Uint8Array>();
    for (const leaf of leafPieces) {
      const bytes = await fetchPiece(leaf.piece);
      if (!bytes) return null;
      leafBytesByCid.set(cidHex(cidStrToBytes(leaf.cid)), bytes);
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
