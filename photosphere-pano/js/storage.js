const DB_NAME = 'photosphere-pano';
const DB_VERSION = 1;
function openDatabase() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains('shots')) {
                const store = db.createObjectStore('shots', { keyPath: 'meta.id' });
                store.createIndex('sessionId', 'meta.sessionId', { unique: false });
                store.createIndex('nodeIndex', 'meta.nodeIndex', { unique: false });
            }
            if (!db.objectStoreNames.contains('sessions')) {
                db.createObjectStore('sessions', { keyPath: 'id' });
            }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}
export class Storage {
    dbPromise = null;
    db() {
        if (!this.dbPromise)
            this.dbPromise = openDatabase();
        return this.dbPromise;
    }
    async saveShot(shot) {
        const db = await this.db();
        await new Promise((resolve, reject) => {
            const transaction = db.transaction('shots', 'readwrite');
            transaction.objectStore('shots').put(shot);
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error);
        });
    }
    async saveSession(session) {
        const db = await this.db();
        await new Promise((resolve, reject) => {
            const transaction = db.transaction('sessions', 'readwrite');
            transaction.objectStore('sessions').put(session);
            transaction.oncomplete = () => resolve();
            transaction.onerror = () => reject(transaction.error);
        });
    }
    async getSession(id) {
        const db = await this.db();
        return new Promise((resolve, reject) => {
            const request = db.transaction('sessions').objectStore('sessions').get(id);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
        });
    }
    async listShots(sessionId) {
        const db = await this.db();
        return new Promise((resolve, reject) => {
            const index = db.transaction('shots').objectStore('shots').index('sessionId');
            const request = index.getAll(sessionId);
            request.onsuccess = () => resolve((request.result ?? []));
            request.onerror = () => reject(request.error);
        });
    }
    async shotMeta(sessionId) {
        return (await this.listShots(sessionId)).map((shot) => shot.meta);
    }
}
