/** Browser file storage backed by IndexedDB (localStorage is limited to about 5 MB). */
const DB_NAME = "robot_runner_web_files";
const STORE = "files";
const LEGACY_PREFIX = "robot_runner_web_vfs:";
const LEGACY_REPORTS_KEY = "robot_runner_web_reports_v1";

export interface WebStoredFile {
    path: string;
    content: string;
    modified: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function toPromise<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

function whenDone(tx: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("Browser storage is full."));
    });
}

async function migrateLegacyFiles(db: IDBDatabase): Promise<void> {
    const keys = Object.keys(localStorage).filter((key) => key.startsWith(LEGACY_PREFIX));
    if (keys.length === 0) return;
    const tx = db.transaction(STORE, "readwrite");
    for (const key of keys) {
        const content = localStorage.getItem(key);
        if (content === null) continue;
        tx.objectStore(STORE).put({ path: key.slice(LEGACY_PREFIX.length), content, modified: Date.now() } satisfies WebStoredFile);
    }
    await whenDone(tx);
    // Only after the copy is committed
    keys.forEach((key) => localStorage.removeItem(key));
    localStorage.removeItem(LEGACY_REPORTS_KEY);
}

function openDb(): Promise<IDBDatabase> {
    if (!dbPromise) {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "path" });
        dbPromise = toPromise(request).then(async (db) => {
            db.onclose = () => { dbPromise = null; };
            db.onversionchange = () => { db.close(); dbPromise = null; };
            await migrateLegacyFiles(db);
            return db;
        });
        dbPromise.catch(() => { dbPromise = null; });
    }
    return dbPromise;
}

export async function readWebFile(path: string): Promise<WebStoredFile | null> {
    const db = await openDb();
    const file = await toPromise<WebStoredFile | undefined>(db.transaction(STORE).objectStore(STORE).get(path));
    return file ?? null;
}

export async function writeWebFile(path: string, content: string): Promise<void> {
    const tx = (await openDb()).transaction(STORE, "readwrite");
    tx.objectStore(STORE).put({ path, content, modified: Date.now() } satisfies WebStoredFile);
    await whenDone(tx);
}

export async function removeWebFile(path: string): Promise<void> {
    const tx = (await openDb()).transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(path);
    await whenDone(tx);
}

function folderRange(folder: string): IDBKeyRange {
    const prefix = `${folder.replace(/\/+$/, "")}/`;
    return IDBKeyRange.bound(prefix, `${prefix}\uffff`);
}

/** Paths of every file below a folder. */
export async function listWebFilePaths(folder: string): Promise<string[]> {
    const db = await openDb();
    return (await toPromise(db.transaction(STORE).objectStore(STORE).getAllKeys(folderRange(folder)))).map(String);
}

export async function readWebFolder(folder: string): Promise<WebStoredFile[]> {
    const db = await openDb();
    return toPromise<WebStoredFile[]>(db.transaction(STORE).objectStore(STORE).getAll(folderRange(folder)));
}
