/**
 * JPEG encoding helpers for stored shots.
 *
 * WebKit hands ImageCapture.takePhoto() back as a PNG, which would multiply
 * the size of every shot, so stills are re-encoded once to JPEG. If the full
 * JPEG still fails to store (large Blob, tight quota), `limitBlobSize` walks
 * down quality and resolution until it fits.
 */
import { errorMessage } from './errors.js';

/** Decode a still and re-encode it as JPEG at the requested scale/quality. */
export async function encodeJpeg(
  source: Blob,
  width: number,
  height: number,
  scale: number,
  quality: number,
): Promise<Blob> {
  const url = URL.createObjectURL(source);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('无法创建 canvas');
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (result) => result ? resolve(result) : reject(new Error('编码失败')),
        'image/jpeg',
        quality,
      );
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Re-encode a JPEG down to roughly maxBytes or smaller resolution. */
export async function limitBlobSize(
  blob: Blob,
  maxBytes: number,
  width: number,
  height: number,
): Promise<{ blob: Blob; width: number; height: number }> {
  let current = blob;
  let currentWidth = width;
  let currentHeight = height;
  for (const scale of [1, 0.8, 0.6, 0.4]) {
    for (const quality of [0.9, 0.8, 0.7, 0.6, 0.5, 0.4]) {
      if (!(scale === 1 && quality === 0.9)) {
        current = await encodeJpeg(blob, width, height, scale, quality);
        currentWidth = Math.max(1, Math.round(width * scale));
        currentHeight = Math.max(1, Math.round(height * scale));
      }
      if (current.size <= maxBytes) {
        return { blob: current, width: currentWidth, height: currentHeight };
      }
    }
  }
  return { blob: current, width: currentWidth, height: currentHeight };
}

/** Everything that can encode and store a shot, with readable logging. */
export interface ShotStore {
  saveShot(shot: { meta: import('./types.js').ShotMeta; blob: Blob }): Promise<void>;
}

/**
 * Write the full-resolution JPEG, falling back to a size-limited copy.
 * WebKit can abort an IndexedDB transaction when a single Blob is large, so a
 * failed full-size write is retried smaller instead of losing the shot.
 */
export async function persistShot(
  store: ShotStore,
  log: (message: string) => void,
  meta: import('./types.js').ShotMeta,
  blob: Blob,
  width: number,
  height: number,
): Promise<void> {
  const stored = blob.type === 'image/jpeg'
    ? blob
    : await encodeJpeg(blob, width, height, 1, 0.92);
  try {
    await store.saveShot({ meta, blob: stored });
    return;
  } catch (error) {
    log(`存储完整照片失败（${errorMessage(error)}），改存压缩版本`);
  }
  const limited = await limitBlobSize(stored, 3 * 1024 * 1024, width, height);
  await store.saveShot({
    meta: { ...meta, width: limited.width, height: limited.height },
    blob: limited.blob,
  });
}

/** Reject if a promise does not settle in time, with a readable reason. */
export function withTimeout<T>(promise: Promise<T>, ms: number, reason: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(reason)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); },
    );
  });
}
