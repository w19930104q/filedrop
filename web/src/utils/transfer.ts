const FNV_OFFSET_BASIS = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;

/**
 * Stable identity for one logical file exchange between two clients.
 *
 * The random transfer id identifies a signaling/WebRTC session. This key lets
 * a repeated selection after a disconnect reuse the unfinished exchange and
 * its received prefix instead of creating a second transfer.
 */
export function createTransferResumeKey(
  peerId: string,
  fileName: string,
  fileSize: number,
  fileType: string,
  lastModified?: number,
): string {
  const input = [peerId, fileName, fileSize, fileType, lastModified ?? ''].join('\u0000');
  const bytes = new TextEncoder().encode(input);

  let hash = FNV_OFFSET_BASIS;
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * FNV_PRIME);
  }

  return `tr_${hash.toString(36).padStart(13, '0')}`;
}

export function normalizeResumeOffset(offset: unknown, fileSize: number): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset) || offset < 0) {
    return 0;
  }

  return Math.min(Math.floor(offset), Math.max(0, fileSize));
}
