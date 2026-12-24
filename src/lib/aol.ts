import { Actor, AnonymousIdentity, HttpAgent } from '@icp-sdk/core/agent';
import { IDL } from '@icp-sdk/core/candid';
import {
  DerivedPublicKey,
  EncryptedVetKey,
  IbeCiphertext,
  TransportSecretKey,
  VetKey,
} from '@icp-sdk/vetkeys';
import type { HavenAolChainVariant, HavenConfig, MediaItem } from '../types';
import { aolVariantFor, currentEpochNow } from './config';
import { type Eip1193Provider, signTypedDataV4 } from './evm';
import {
  bytesSource,
  concatenateChunks,
  fblStoredSource,
  httpPieceSource,
  openSealed,
  sealedSize,
  singleBlockCarSource,
  type RandomAccessSource,
  type SealedObject,
} from 'haven-aol/stream';
import { createStreamingPlayback, type StreamingPlayback } from 'haven-aol/stream-player';
import { isFblRootCandidate } from 'haven-aol';
import { getHavenOsBridge } from './osBridge';
import { sniffMimeType } from './sniffMime';

export { isFeeEnvelope } from 'haven-aol/stream';

const ChainVariantIdl = IDL.Variant({
  EthMainnet: IDL.Null,
  EthSepolia: IDL.Null,
  ArbitrumOne: IDL.Null,
  BaseMainnet: IDL.Null,
  OptimismMainnet: IDL.Null,
});

const GateRequestV3Idl = IDL.Record({
  chain: ChainVariantIdl,
  tokenAddress: IDL.Text,
  threshold: IDL.Nat,
  epoch: IDL.Nat,
  evmAddress: IDL.Text,
  transportPublicKey: IDL.Vec(IDL.Nat8),
  nonce: IDL.Nat,
  signature: IDL.Vec(IDL.Nat8),
  eip712ChainId: IDL.Nat,
  eip712VerifyingContract: IDL.Text,
});

const GateErrorIdl = IDL.Variant({
  InsufficientBalance: IDL.Record({ required: IDL.Nat, actual: IDL.Nat }),
  InvalidAddress: IDL.Text,
  InvalidThreshold: IDL.Null,
  InvalidEpoch: IDL.Text,
  EvmRpcError: IDL.Text,
  VetKDError: IDL.Text,
  InvalidSignature: IDL.Text,
  NonceAlreadyUsed: IDL.Null,
});

const GateResultIdl = IDL.Variant({
  ok: IDL.Record({
    encrypted_key: IDL.Vec(IDL.Nat8),
    verification_key: IDL.Vec(IDL.Nat8),
  }),
  err: GateErrorIdl,
});

const AOL_V3_IDL: IDL.InterfaceFactory = () =>
  IDL.Service({
    requestDecryptionKeyV3: IDL.Func([GateRequestV3Idl], [GateResultIdl], []),
    getCurrentEpoch: IDL.Func([], [IDL.Nat], ['query']),
    getAttestationPublicKey: IDL.Func([], [IDL.Vec(IDL.Nat8)], ['query']),
  });

export interface UnlockedGateKey {
  gateId: string;
  epoch: number;
  rawKeyMaterial: Uint8Array;
  vetKey?: VetKey;
  unlockedAt: number;
}

function bytesToHex(bytes: Uint8Array): `0x${string}` {
  let out = '0x';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out as `0x${string}`;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  const buf = new ArrayBuffer(u8.byteLength);
  new Uint8Array(buf).set(u8);
  return buf;
}

async function computeDerivationInputV3(
  chainVariant: HavenAolChainVariant,
  tokenAddress: string,
  threshold: string,
  epoch: number,
): Promise<Uint8Array> {
  const effectiveEpoch = threshold === '0' ? 0 : epoch;
  const preimage = `accessol_v3:${chainVariant}:${tokenAddress.toLowerCase()}:${threshold}:${effectiveEpoch}`;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(preimage));
  return new Uint8Array(digest);
}

/**
 * Restores a `VetKey` from the base64 representation returned by Haven OS Bridge (`haven_getGateKey` / `haven_unlockGate`).
 */
export function deserializeBridgeVetKey(vetKeyBase64?: string): VetKey | undefined {
  if (!vetKeyBase64) return undefined;
  try {
    return VetKey.deserialize(fromBase64(vetKeyBase64));
  } catch {
    return undefined;
  }
}

/**
 * Performs a real Haven-AOL v3 epoch unlock (EIP-712 GateRequestV3 -> ICP VetKD canister -> VetKey recovery).
 */
export async function unlockGateViaVetKd(params: {
  config: HavenConfig;
  provider: Eip1193Provider;
  address: string;
  chainId: number;
  chainVariant?: HavenAolChainVariant;
  tokenAddress: string;
  threshold: string;
  epoch?: number;
  gateId: string;
}): Promise<UnlockedGateKey> {
  const epoch = params.epoch ?? currentEpochNow();
  const chainVariant = params.chainVariant ?? aolVariantFor(params.chainId);
  const tsk = TransportSecretKey.random();
  const transportPublicKey = tsk.publicKeyBytes();

  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const nonce = BigInt(bytesToHex(nonceBytes));

  const typedData = {
    domain: {
      name: 'HavenAOL',
      chainId: params.config.eip712ChainId || 1,
      verifyingContract: params.config.aolVerifyingContract || '0x0000000000000000000000000000000000000000',
    },
    primaryType: 'GateRequestV3',
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      GateRequestV3: [
        { name: 'evmAddress', type: 'address' },
        { name: 'transportPublicKey', type: 'bytes' },
        { name: 'epoch', type: 'uint256' },
        { name: 'nonce', type: 'uint256' },
      ],
    },
    message: {
      evmAddress: params.address,
      transportPublicKey: bytesToHex(transportPublicKey),
      epoch: String(epoch),
      nonce: nonce.toString(),
    },
  };

  const sigHex = await signTypedDataV4(params.provider, params.address, typedData);
  const sigBytes = hexToBytes(sigHex);
  if (sigBytes.length !== 65) {
    throw new Error(`Expected 65-byte EIP-712 signature, got ${sigBytes.length}`);
  }

  const agent = await HttpAgent.create({
    host: params.config.icpHost || 'https://icp-api.io',
    identity: new AnonymousIdentity(),
    verifyQuerySignatures: false,
  });

  const actor = Actor.createActor(AOL_V3_IDL, {
    agent,
    canisterId: params.config.aolCanisterId,
  }) as unknown as {
    requestDecryptionKeyV3: (args: Record<string, unknown>) => Promise<
      | { ok: { encrypted_key: Uint8Array | number[]; verification_key: Uint8Array | number[] } }
      | { err: Record<string, unknown> }
    >;
  };

  const res = await actor.requestDecryptionKeyV3({
    chain: { [chainVariant]: null },
    tokenAddress: params.tokenAddress.toLowerCase(),
    threshold: BigInt(params.threshold || '0'),
    epoch: BigInt(epoch),
    evmAddress: params.address,
    transportPublicKey: Array.from(transportPublicKey),
    nonce,
    signature: Array.from(sigBytes),
    eip712ChainId: BigInt(params.config.eip712ChainId || 1),
    eip712VerifyingContract:
      params.config.aolVerifyingContract || '0x0000000000000000000000000000000000000000',
  });

  if ('err' in res) {
    const errTag = Object.keys(res.err)[0] ?? 'UnknownError';
    const errVal = res.err[errTag];
    if (errTag === 'InsufficientBalance') {
      // Required/actual are in the token's smallest units — meaningless to
      // people. The folder views already show the formatted balance.
      throw new Error("This wallet doesn't hold enough of this folder's token yet.");
    }
    throw new Error(`Couldn't unlock this folder (${errTag})${errVal ? `: ${String(errVal)}` : ''}`);
  }

  const derivationInput = await computeDerivationInputV3(
    chainVariant,
    params.tokenAddress,
    params.threshold || '0',
    epoch,
  );
  const encVetKey = EncryptedVetKey.deserialize(new Uint8Array(res.ok.encrypted_key));
  const dpk = DerivedPublicKey.deserialize(new Uint8Array(res.ok.verification_key));
  const vetKey = encVetKey.decryptAndVerify(tsk, dpk, derivationInput);
  const rawKeyMaterial = await vetKey.deriveSymmetricKey('haven-aes-256-gcm', 32);

  return {
    gateId: params.gateId,
    epoch,
    rawKeyMaterial: new Uint8Array(rawKeyMaterial),
    vetKey,
    unlockedAt: Date.now(),
  };
}

function unwrapIbeAesKey(
  vetKey: VetKey,
  gateJsonStr?: string,
  gateJson?: Record<string, unknown>,
): Uint8Array | null {
  let obj = gateJson;
  if (!obj && gateJsonStr) {
    try {
      obj = JSON.parse(gateJsonStr) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  const ctB64 =
    (typeof obj?.encryptedAesKey === 'string' && obj.encryptedAesKey) ||
    (typeof obj?.ibeCiphertext === 'string' && obj.ibeCiphertext) ||
    null;
  if (!ctB64) return null;
  const ibeCt = IbeCiphertext.deserialize(fromBase64(ctB64));
  return ibeCt.decrypt(vetKey);
}

/**
 * The content KEK for one record, by value: the IBE-unwrapped per-file key
 * when the gate record carries one and a VetKey is held, otherwise the
 * gate's raw key material directly (the FEE A256KW recipient key). There
 * is no legacy wrappedKey path. The key is never stored or logged here.
 */
function resolveContentKey(
  unlockedKey: UnlockedGateKey,
  gateJsonStr?: string,
  gateJson?: Record<string, unknown>,
): Uint8Array {
  if (unlockedKey.vetKey) {
    try {
      const unwrapped = unwrapIbeAesKey(unlockedKey.vetKey, gateJsonStr, gateJson);
      if (unwrapped && unwrapped.byteLength === 32) return unwrapped;
    } catch {
      // Use the raw gate key material.
    }
  }
  return unlockedKey.rawKeyMaterial;
}

/** Open a sealed source (single-block CAR wrap unwrapped) with the shared module. */
async function openSealedSource(source: RandomAccessSource, kek: Uint8Array, signal?: AbortSignal): Promise<SealedObject> {
  return openSealed(await singleBlockCarSource(source), { kek }, signal);
}

/** Decrypt a whole sealed payload held in memory to plaintext (FEE only). */
async function decryptSealedBytes(bytes: Uint8Array, kek: Uint8Array, signal?: AbortSignal): Promise<Uint8Array> {
  const sealed = await openSealedSource(bytesSource(bytes), kek, signal);
  const chunks: Uint8Array[] = [];
  for await (const chunk of sealed.chunks({ signal })) chunks.push(chunk);
  return concatenateChunks(chunks);
}

/** Read a whole random-access source into memory (its stored/sealed bytes). */
async function collectSource(source: RandomAccessSource): Promise<Uint8Array> {
  const reader = (await source.openRange(0, source.size)).getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    total += value.byteLength;
  }
  return concatenateChunks(parts, total);
}

const LOCAL_MEDIA_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const localRawMediaCache = new Map<string, Uint8Array>();
let localRawMediaBytes = 0;

function rememberLocalRaw(key: string, bytes: Uint8Array): void {
  if (bytes.byteLength === 0 || bytes.byteLength > LOCAL_MEDIA_CACHE_MAX_BYTES) return;
  const existing = localRawMediaCache.get(key);
  if (existing) {
    localRawMediaBytes -= existing.byteLength;
    localRawMediaCache.delete(key);
  }
  while (localRawMediaBytes + bytes.byteLength > LOCAL_MEDIA_CACHE_MAX_BYTES && localRawMediaCache.size > 0) {
    const firstKey = localRawMediaCache.keys().next().value as string;
    const evicted = localRawMediaCache.get(firstKey);
    if (evicted) localRawMediaBytes -= evicted.byteLength;
    localRawMediaCache.delete(firstKey);
  }
  localRawMediaCache.set(key, bytes);
  localRawMediaBytes += bytes.byteLength;
}

const OWNER_ADDR_RE = /^0x[0-9a-fA-F]{40}$/;

function buildFilbeamUrl(owner: string | undefined, pieceCid: string, chainId: 314159 | 314): string | undefined {
  if (!owner || !OWNER_ADDR_RE.test(owner)) return undefined;
  const host = chainId === 314159 ? 'calibration.filbeam.io' : 'filbeam.io';
  return `https://${owner.toLowerCase()}.${host}/${pieceCid}`;
}

async function resolveSynapsePieceUrls(item: MediaItem, config: HavenConfig): Promise<string[]> {
  if (!item.pieceCid || !item.creator || !OWNER_ADDR_RE.test(item.creator)) return [];
  const primary: 314159 | 314 = config.filecoinChainId === 314 ? 314 : 314159;
  const alternate: 314159 | 314 = primary === 314159 ? 314 : 314159;
  const resolved: string[] = [];
  try {
    const [{ Synapse }, { getChain }, { tryFrom, resolvePieceUrl, filbeamResolver, chainResolver }, { generatePrivateKey, privateKeyToAccount }] =
      await Promise.all([
        import('@filoz/synapse-sdk'),
        import('@filoz/synapse-core/chains'),
        import('@filoz/synapse-core/piece'),
        import('viem/accounts'),
      ]);
    const parsed = tryFrom(item.pieceCid);
    if (parsed == null) return [];
    const resolvers = config.synapseEnableCdn
      ? [filbeamResolver, chainResolver]
      : [chainResolver, filbeamResolver];

    for (const chainId of [primary, alternate] as const) {
      try {
        const synapse = Synapse.create({
          account: privateKeyToAccount(generatePrivateKey()),
          chain: getChain(chainId) as unknown as NonNullable<Parameters<typeof Synapse.create>[0]['chain']>,
          source: 'haven-tunes',
          withCDN: config.synapseEnableCdn,
        });
        const url = await resolvePieceUrl({
          address: item.creator.toLowerCase() as `0x${string}`,
          client: synapse.client,
          pieceCid: parsed,
          resolvers,
        });
        if (url && !resolved.includes(url)) resolved.push(url);
      } catch {
        // try next Filecoin network
      }
    }
  } catch {
    // fall through to direct FilBeam & gateway candidates
  }
  return resolved;
}

function buildCandidateUrls(
  item: MediaItem,
  config: HavenConfig,
  extraUrls: string[] = [],
): Array<{ url: string; isSynapse: boolean }> {
  const candidates: Array<{ url: string; isSynapse: boolean }> = [];
  const seen = new Set<string>();
  const add = (url: string | undefined, isSynapse = false) => {
    if (!url || seen.has(url)) return;
    seen.add(url);
    candidates.push({ url, isSynapse });
  };

  const gw = (config.ipfsGateway.trim() || 'https://w3s.link').replace(/\/+$/, '');
  const gwIpfs = gw.endsWith('/ipfs') ? gw : `${gw}/ipfs`;
  const synapseBase = (config.synapseBaseUrl.trim() || 'https://api.synapse.storage').replace(/\/+$/, '');
  const primaryChain: 314159 | 314 = config.filecoinChainId === 314 ? 314 : 314159;
  const altChain: 314159 | 314 = primaryChain === 314159 ? 314 : 314159;

  if (item.pieceCid) {
    // 1. Owner-scoped FilBeam CDN first (Calibration or Mainnet per Control Panel, then alternate)
    if (config.synapseEnableCdn) {
      add(buildFilbeamUrl(item.creator, item.pieceCid, primaryChain));
      add(buildFilbeamUrl(item.creator, item.pieceCid, altChain));
    }
    // 2. On-chain Synapse PDP / FilBeam resolved URLs
    for (const u of extraUrls) add(u);
    // 3. Configured Synapse base URL + IPFS fallbacks
    add(`${synapseBase}/piece/${item.pieceCid}`, true);
    add(`${gwIpfs}/${item.pieceCid}`);
    add(`https://w3s.link/ipfs/${item.pieceCid}`);
    add(`https://ipfs.io/ipfs/${item.pieceCid}`);
  }
  if (item.fcid) {
    add(`${gwIpfs}/${item.fcid}`);
    add(`https://w3s.link/ipfs/${item.fcid}`);
    add(`https://dweb.link/ipfs/${item.fcid}`);
    add(`https://ipfs.io/ipfs/${item.fcid}`);
  }
  if (item.mediaUrl) {
    add(item.mediaUrl, item.mediaUrl.startsWith(synapseBase));
  }
  return candidates;
}

export interface PreparedMedia {
  objectUrl: string;
  decrypted: boolean;
  bytes: number;
  sniffedMimeType?: string;
  /** Shared streaming playback handle (MSE or whole-file Blob inside the player); null on the plain blob path. */
  playback: StreamingPlayback | null;
  /** Stop playback / revoke the URL when the caller is done with this entry. */
  stop: () => void;
}

const isFblRecord = (item: MediaItem): boolean =>
  Boolean(item.pieceCid && item.fcid && isFblRootCandidate(item.fcid));

/**
 * Prepare a playable URL for one record.
 *
 * Encrypted records with a known audio/video MIME stream through the
 * shared `haven-aol/stream-player` (MSE + seek restart; its internal
 * whole-file Blob path when MSE is unavailable) when `streaming` is set.
 * Everything else (unknown MIME needing a sniff, images, downloads,
 * unencrypted records) takes the whole-buffer path, decrypting FEE
 * envelopes through `haven-aol/stream` only. There is no legacy format.
 */
export async function prepareMediaUrl(
  item: MediaItem,
  config: HavenConfig,
  unlockedKey?: UnlockedGateKey,
  opts?: { streaming?: boolean; signal?: AbortSignal },
): Promise<PreparedMedia> {
  const initialCandidates = buildCandidateUrls(item, config);
  if (initialCandidates.length === 0) {
    throw new Error('This file has no playable copy attached yet.');
  }

  const cacheKey = item.pieceCid
    ? `piece:${item.pieceCid}`
    : item.fcid
      ? `fcid:${item.fcid}`
      : `url:${initialCandidates[0].url}`;

  const bridge = getHavenOsBridge();
  let raw: Uint8Array | null = null;

  // 1. Check Haven OS shared IndexedDB media cache (shared across all embedded apps)
  if (bridge?.connectedToHost) {
    try {
      const hit = await bridge.mediaCacheGet(cacheKey);
      if (hit?.bytes) {
        raw = new Uint8Array(hit.bytes);
      }
    } catch {
      // Fall through to local cache / network fetch
    }
  }

  // 2. Fall back to in-memory cache (for standalone mode)
  if (!raw) {
    raw = localRawMediaCache.get(cacheKey) ?? null;
  }

  const mimeIsKnown = Boolean(item.mimeType && item.mimeType !== 'application/octet-stream');
  const streamableMime = Boolean(item.mimeType && (/^(audio|video)\//.test(item.mimeType)));
  const signal = opts?.signal;

  // Full-piece fetch by PieceCID across this record's candidate URLs
  // (used for the FBL manifest and, via fblStoredSource, its leaves).
  const fetchPieceBytes = async (pieceCid: string): Promise<Uint8Array> => {
    const urls = buildCandidateUrls({ ...item, pieceCid, fcid: undefined, mediaUrl: undefined }, config);
    for (const u of urls) {
      try {
        const headers: Record<string, string> = {};
        if (u.isSynapse && config.synapseApiKey) headers['X-API-KEY'] = config.synapseApiKey;
        const resp = await fetch(u.url, { headers, signal });
        if (resp.ok) return new Uint8Array(await resp.arrayBuffer());
      } catch {
        // next candidate
      }
    }
    throw new Error(`Could not fetch piece ${pieceCid}.`);
  };

  // A random-access source over the record's sealed bytes. FBL records
  // stream through the manifest + leaf pieces; a manifest with no leaf
  // index is single-piece. Other records use an HTTP Range piece source.
  const sealedSourceForCandidate = async (candidateUrl: string, isSynapse: boolean): Promise<RandomAccessSource> => {
    if (isFblRecord(item) && item.pieceCid && item.fcid) {
      const manifestBytes = await fetchPieceBytes(item.pieceCid);
      const fbl = await fblStoredSource({
        rootCid: item.fcid,
        manifestBytes,
        fetchPiece: fetchPieceBytes,
      });
      return fbl ?? bytesSource(manifestBytes);
    }
    const headers: Record<string, string> = {};
    if (isSynapse && config.synapseApiKey) headers['X-API-KEY'] = config.synapseApiKey;
    const piece = await httpPieceSource(candidateUrl, {
      signal,
      fetchImpl: (input, init) =>
        fetch(input as string, { ...init, headers: { ...(init?.headers as Record<string, string> | undefined), ...headers } }),
    });
    return piece;
  };

  // 2b. Shared streaming playback: HTTP Range pieces -> openSealed ->
  // createStreamingPlayback (MSE, or its internal whole-file Blob path).
  // Unknown-MIME records skip streaming: sniffing the decrypted bytes on
  // the full-buffer path below decides their player. If every candidate
  // fails to open as a sealed object, the full-buffer fetch below retries
  // retrieval and surfaces its own error.
  if (!raw && opts?.streaming && item.encrypted && unlockedKey && mimeIsKnown && streamableMime) {
    const contentKeyBytes = resolveContentKey(unlockedKey, item.gateJsonStr, item.gateJson);
    const seenFbl = isFblRecord(item);
    for (const candidate of initialCandidates) {
      let playback: StreamingPlayback | null = null;
      try {
        const source = await sealedSourceForCandidate(candidate.url, candidate.isSynapse);
        const sealed = await openSealedSource(source, contentKeyBytes, signal);
        let blobUrl: string | null = null;
        playback = createStreamingPlayback(sealed, {
          mimeType: item.mimeType!,
          signal,
          onUrl: (u) => { blobUrl = u; },
        });
        const objectUrl = playback.url ?? blobUrl;
        if (!objectUrl) {
          await playback.done; // Blob path: resolves once onUrl has fired.
        }
        const url = playback.url ?? blobUrl;
        if (!url) throw new Error('Streaming player produced no playable URL.');
        const bytes = await sealedSize(sealed).catch(() => 0);
        const handle = playback;
        return {
          objectUrl: url,
          decrypted: true,
          bytes,
          playback: handle,
          stop: () => handle.stop(),
        };
      } catch {
        playback?.stop();
        if (seenFbl) break; // FBL source is candidate-independent past the manifest fetch.
        // Try next candidate or fall back to full-buffer download
      }
    }
  }

  // 3. Fetch across candidate gateways (Synapse + IPFS fallbacks) on cache miss
  if (!raw) {
    const transferId = `ht-dl-${item.cid || item.id}`;
    const label = item.title || item.cid || 'Shared file';
    const fromSource = item.pieceCid ? 'Shared shelf (locked file)' : 'Shared shelf';
    bridge?.reportTransfer({
      id: transferId,
      direction: 'download',
      label,
      from: fromSource,
      to: 'Music & Video (this device)',
      loaded: 0,
      ...(item.sizeBytes ? { total: item.sizeBytes } : {}),
      status: 'active',
    });

    let lastErr = 'no copy answered';
    try {
      const resolvedExtra =
        item.pieceCid && !config.synapseEnableCdn ? await resolveSynapsePieceUrls(item, config) : [];
      const candidates =
        resolvedExtra.length > 0 ? buildCandidateUrls(item, config, resolvedExtra) : initialCandidates;

      const tryFetch = async (list: Array<{ url: string; isSynapse: boolean }>): Promise<Uint8Array | null> => {
        for (const candidate of list) {
          try {
            const headers: Record<string, string> = {};
            if (candidate.isSynapse && config.synapseApiKey) {
              headers['X-API-KEY'] = config.synapseApiKey;
            }
            const resp = await fetch(candidate.url, { headers });
            if (!resp.ok) {
              lastErr = 'the shelf did not answer';
              continue;
            }

            const headerTotal = Number(resp.headers.get('content-length') || 0);
            const total = headerTotal > 0 ? headerTotal : item.sizeBytes || undefined;

            if (resp.body && bridge?.connectedToHost) {
              const reader = resp.body.getReader();
              const chunks: Uint8Array[] = [];
              let loaded = 0;
              let lastEmit = 0;
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                if (value) {
                  chunks.push(value);
                  loaded += value.byteLength;
                  const now = Date.now();
                  if (now - lastEmit >= 100) {
                    lastEmit = now;
                    bridge.reportTransfer({
                      id: transferId,
                      direction: 'download',
                      label,
                      from: fromSource,
                      to: 'Music & Video (this device)',
                      loaded,
                      ...(total ? { total } : {}),
                      status: 'active',
                    });
                  }
                }
              }
              const buf = new Uint8Array(loaded);
              let offset = 0;
              for (const chunk of chunks) {
                buf.set(chunk, offset);
                offset += chunk.byteLength;
              }
              return buf;
            }
            return new Uint8Array(await resp.arrayBuffer());
          } catch (err) {
            lastErr = 'download failed';
          }
        }
        return null;
      };

      // FBL large file: manifest piece first, then leaf pieces via the
      // shared fblStoredSource; the assembled bytes are the stored bytes,
      // so decryption below is unchanged. A manifest with no leaf index
      // is a single-piece record: its bytes are the piece itself.
      if (isFblRecord(item) && item.pieceCid && item.fcid) {
        const manifestBytes = await tryFetch(
          buildCandidateUrls({ ...item, pieceCid: item.pieceCid, fcid: undefined, mediaUrl: undefined }, config),
        );
        if (manifestBytes) {
          const fbl = await fblStoredSource({
            rootCid: item.fcid,
            manifestBytes,
            fetchPiece: async (pieceCid) =>
              (await tryFetch(
                buildCandidateUrls({ ...item, pieceCid, fcid: undefined, mediaUrl: undefined }, config),
              )) ?? (() => { throw new Error(`Could not fetch piece ${pieceCid}.`); })(),
          }).catch(() => null);
          raw = fbl ? await collectSource(fbl) : manifestBytes;
        }
      }

      if (!raw) raw = await tryFetch(candidates);

      // If direct FilBeam + gateway candidates missed on a sealed Filecoin piece, resolve on-chain PDP SPs
      if (!raw && item.pieceCid && config.synapseEnableCdn) {
        const pdpUrls = await resolveSynapsePieceUrls(item, config);
        if (pdpUrls.length > 0) {
          raw = await tryFetch(pdpUrls.map((url) => ({ url, isSynapse: false })));
        }
      }

      if (!raw) {
        throw new Error(`Could not fetch that file (${lastErr}). Try again.`);
      }

      bridge?.reportTransfer({
        id: transferId,
        direction: 'download',
        label,
        from: fromSource,
        to: 'Music & Video (this device)',
        loaded: raw.byteLength,
        total: raw.byteLength,
        status: 'done',
      });
    } catch (err) {
      bridge?.reportTransfer({
        id: transferId,
        direction: 'download',
        label,
        status: 'error',
        detail: 'Download failed — try again',
      });
      throw err;
    }

    rememberLocalRaw(cacheKey, raw);
    if (bridge?.connectedToHost) {
      void bridge
        .mediaCachePut({
          key: cacheKey,
          bytes: toArrayBuffer(raw),
          mimeType: item.mimeType || 'application/octet-stream',
          encrypted: Boolean(item.encrypted),
        })
        .catch(() => undefined);
    }
  }

  // Sniff fallback (decrypted/plaintext bytes only, never ciphertext):
  // records with no known mime still deserve a player when their bytes
  // are recognizably audio/video/image. Known record mime always wins.
  const sniffedMimeType = mimeIsKnown ? undefined : sniffMimeType(raw);

  if (item.encrypted) {
    if (!unlockedKey) {
      throw new Error('This one is locked — unlock its folder once first.');
    }
    const kek = resolveContentKey(unlockedKey, item.gateJsonStr, item.gateJson);
    const plain = await decryptSealedBytes(raw, kek, signal);
    const sniffed = mimeIsKnown ? undefined : sniffMimeType(plain);
    const blob = new Blob([toArrayBuffer(plain)], { type: sniffed || item.mimeType || 'video/mp4' });
    const objectUrl = URL.createObjectURL(blob);
    return { objectUrl, decrypted: true, bytes: plain.byteLength, sniffedMimeType: sniffed, playback: null, stop: () => URL.revokeObjectURL(objectUrl) };
  }

  const blob = new Blob([toArrayBuffer(raw)], { type: sniffedMimeType || item.mimeType || 'video/mp4' });
  const objectUrl = URL.createObjectURL(blob);
  return { objectUrl, decrypted: false, bytes: raw.byteLength, sniffedMimeType, playback: null, stop: () => URL.revokeObjectURL(objectUrl) };
}

/**
 * Whole-buffer preparation for non-playback consumers (skin loading,
 * downloads): never returns a streaming (MSE) URL. Playback callers use
 * {@link prepareMediaUrl} with `streaming: true` instead.
 */
export async function fetchAndPrepareMediaUrl(
  item: MediaItem,
  config: HavenConfig,
  unlockedKey?: UnlockedGateKey,
): Promise<{ objectUrl: string; decrypted: boolean; bytes: number; sniffedMimeType?: string }> {
  const { objectUrl, decrypted, bytes, sniffedMimeType } = await prepareMediaUrl(item, config, unlockedKey);
  return { objectUrl, decrypted, bytes, sniffedMimeType };
}
