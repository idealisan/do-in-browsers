import type { CaptureSession, Shot, ShotMeta } from './types.js';

const DB_NAME = 'photosphere-pano';
const DB_VERSION = 2;
const SHOTS = 'shots';
const SESSIONS = 'sessions';

/**
 * WebKit's IndexedDB (and the Playwright WebKit build) can abort any
 * transaction that writes a Blob, even when the Blob has its own store and
 * the metadata stays in a keyed store. Persist image bytes as an
 * ArrayBuffer instead, which serialises without touching the Blob pipeline.
 */
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      // v1 keyed shots by meta.id; rebuild under a stable key.
      if (db.objectStoreNames.contains(SHOTS)) db.deleteObjectStore(SHOTS);
      const store = db.createObjectStore(SHOTS, { keyPath: ['sessionId', 'nodeIndex'] });
      store.createIndex('sessionId', 'meta.sessionId', { unique: false });
      if (!db.objectStoreNames.contains('images')) {
        db.createObjectStore('images');
      }
      if (!db.objectStoreNames.contains(SESSIONS)) {
        db.createObjectStore(SESSIONS, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function imageKey(meta: ShotMeta): string {
  return `${meta.sessionId}:${meta.nodeIndex}`;
}

export class Storage {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private db(): Promise<IDBDatabase> {
    if (!this.dbPromise) this.dbPromise = openDatabase();
    return this.dbPromise;
  }


  async saveShot(shot: Shot): Promise<void> {
    const db = await this.db();
    const { sessionId, nodeIndex } = shot.meta;
    const record = { sessionId, nodeIndex, meta: shot.meta };
    // Encode outside the transaction: awaiting inside would let it auto-close.
    const bytes = await shot.blob.arrayBuffer();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([SHOTS, 'images'], 'readwrite');
      transaction.objectStore('images').put(bytes, imageKey(shot.meta));
      transaction.objectStore(SHOTS).put(record);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async saveSession(session: CaptureSession): Promise<void> {
    const db = await this.db();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(SESSIONS, 'readwrite');
      transaction.objectStore(SESSIONS).put(session);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  async getSession(id: string): Promise<CaptureSession | undefined> {
    const db = await this.db();
    return new Promise((resolve, reject) => {
      const request = db.transaction(SESSIONS).objectStore(SESSIONS).get(id);
      request.onsuccess = () => resolve(request.result as CaptureSession | undefined);
      request.onerror = () => reject(request.error);
    });
  }

  async listShots(sessionId: string): Promise<Shot[]> {
    const metas = await this.shotMeta(sessionId);
    return Promise.all(metas.map((meta) => this.loadShot(meta)));
  }

  async loadShot(meta: ShotMeta): Promise<Shot> {
    const db = await this.db();
    const bytes = await new Promise<ArrayBuffer | undefined>((resolve, reject) => {
      const request = db.transaction('images').objectStore('images').get(imageKey(meta));
      request.onsuccess = () => resolve(request.result as ArrayBuffer | undefined);
      request.onerror = () => reject(request.error);
    });
    if (!bytes) throw new Error(`缺少照片数据：${meta.sessionId}/${meta.nodeIndex}`);
    return { meta, blob: new Blob([bytes], { type: 'image/jpeg' }) };
  }

  async shotMeta(sessionId: string): Promise<ShotMeta[]> {
    const db = await this.db();
    return new Promise((resolve, reject) => {
      const index = db.transaction(SHOTS).objectStore(SHOTS).index('sessionId');
      const request = index.getAll(sessionId);
      request.onsuccess = () => resolve(
        ((request.result ?? []) as Array<{ meta: ShotMeta }>).map((record) => record.meta),
      );
      request.onerror = () => reject(request.error);
    });
  }

  /** Current session and the node indices already stored for it. */
  async storedNodes(sessionId: string): Promise<number[]> {
    return (await this.shotMeta(sessionId)).map((meta) => meta.nodeIndex);
  }

  /** Drop every photo of one session, used by "重新开始". */
  async clearSession(sessionId: string): Promise<void> {
    const db = await this.db();
    const metas = await this.shotMeta(sessionId);
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction([SHOTS, 'images', SESSIONS], 'readwrite');
      const shots = transaction.objectStore(SHOTS);
      const images = transaction.objectStore('images');
      for (const meta of metas) {
        shots.delete([sessionId, meta.nodeIndex]);
        images.delete(imageKey(meta));
      }
      transaction.objectStore(SESSIONS).delete(sessionId);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }
}
