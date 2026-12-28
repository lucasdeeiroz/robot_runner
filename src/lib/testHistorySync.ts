import { collection, query, orderBy, limit, getDocs, Timestamp, where, doc, setDoc } from 'firebase/firestore';
import { db } from './firebase';
import { TestLog } from './historyCache';

/** Logs older than this belong to an account previously used on this device */
export const HISTORY_SINCE_KEY = 'cloud_history_since';

export const HISTORY_PAGE_SIZE = 50;

/** Follows the account sync switch in Settings > Profiles */
export const isHistoryUploadEnabled = () => localStorage.getItem('cloud_sync_enabled') !== 'false';

/** The same run always gets the same document, so uploading it twice never duplicates it */
export function getHistoryDocId(run: { runId?: string | null; suiteName?: string; timestamp?: string; deviceUdid?: string | null }): string {
    const key = run.runId?.replace(/^run_/, '') || [run.suiteName, run.timestamp, run.deviceUdid].join('_');
    return `run_${encodeURIComponent(key)}`.slice(0, 500);
}

/** Picks the local logs that are certainly missing from the cloud */
export function selectLogsToUpload(unmatched: TestLog[], cloudPage: TestLog[], since: string | null): TestLog[] {
    // Only the newest page was read: anything older than it may already be there
    const cloudTimes = cloudPage.map(log => new Date(log.timestamp).getTime()).filter(Number.isFinite);
    const pageStart = cloudPage.length >= HISTORY_PAGE_SIZE && cloudTimes.length > 0
        ? Math.min(...cloudTimes)
        : 0;
    const sinceTime = since ? new Date(since).getTime() : 0;
    const start = Math.max(pageStart, Number.isFinite(sinceTime) ? sinceTime : 0);
    return unmatched.filter(log => {
        const ts = new Date(log.timestamp).getTime();
        return Number.isFinite(ts) && ts >= start;
    });
}

/**
 * Fetches the global test history for a specific user from Firestore, 
 * filtered by the current logs path (Project/Profile). Rejects when the history cannot be read.
 */
export async function fetchGlobalHistory(uid: string, profileNameOrId: string, maxItems: number = HISTORY_PAGE_SIZE): Promise<TestLog[]> {
    if (!db) return [];
    const historyRef = collection(db, `users/${uid}/history`);
    
    console.log("[Firestore] Fetching history for Profile Name/ID:", profileNameOrId);

    const q = query(
        historyRef, 
        where('logsPath', '==', profileNameOrId),
        orderBy('timestamp', 'desc'), 
        limit(maxItems)
    );
    const querySnapshot = await getDocs(q);
    // Offline, the cache looks like an empty cloud and every local log would be uploaded again
    if (querySnapshot.metadata.fromCache) throw new Error('Cloud history is unavailable offline');
    console.log("[Firestore] Found cloud records:", querySnapshot.size);

    return querySnapshot.docs.map(item => {
        const data = item.data();
        
        return {
            id: item.id,
            run_id: data.runId || null,
            logs_path: data.logsPath || null,
            framework: data.framework || null,
            path: data.testPath || '',
            suite_name: data.suiteName || data.testPath?.split(/[\\/]/).pop() || 'Unknown',
            status: data.status === 'passed' ? 'PASS' : 'FAIL',
            device_udid: data.deviceUdid || null,
            device_model: data.deviceModel || null,
            android_version: data.androidVersion || null,
            timestamp: data.timestamp instanceof Timestamp 
                ? data.timestamp.toDate().toISOString() 
                : new Date().toISOString(),
            duration: data.duration || '0s',
            pass_count: data.passCount || 0,
            fail_count: data.failCount || 0,
            xml_path: '',
            log_html_path: '',
            mtime: data.timestamp instanceof Timestamp ? data.timestamp.toMillis() : Date.now(),
            is_remote: true
        } as TestLog;
    });
}

/**
 * Uploads a local test log to Firestore.
 */
export async function uploadTestToFirebase(uid: string, profileNameOrId: string, log: TestLog): Promise<string | null> {
    if (!db) return null;
    try {
        const id = getHistoryDocId({ runId: log.run_id, suiteName: log.suite_name, timestamp: log.timestamp, deviceUdid: log.device_udid });
        await setDoc(doc(db, `users/${uid}/history/${id}`), {
            runId: log.run_id || null,
            logsPath: profileNameOrId,
            testPath: log.path || '',
            suiteName: log.suite_name || '',
            status: log.status === 'PASS' ? 'passed' : 'failed',
            exitCode: log.status === 'PASS' ? 0 : 1,
            timestamp: log.timestamp ? new Date(log.timestamp) : new Date(),
            deviceName: log.device_model || 'Unknown Device',
            deviceModel: log.device_model || null,
            deviceUdid: log.device_udid || null,
            androidVersion: log.android_version || null,
            framework: log.framework || null,
            passCount: log.pass_count || 0,
            failCount: log.fail_count || 0,
            duration: log.duration || '0s'
        });
        console.log("[Sync] Successfully uploaded test log to Firebase. Doc ID:", id);
        return id;
    } catch (error) {
        console.error("[Sync] Failed to upload test log to Firebase:", error);
        return null;
    }
}
