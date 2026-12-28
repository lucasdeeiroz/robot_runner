/**
 * Browser stand-ins for file paths. A picked file is addressed as `web-file/<id>/<name>` and a
 * download as `web-download/<name>`, so screens can keep using "path" values in every runtime.
 */
const PICKED_PREFIX = "web-file/";
export const WEB_DOWNLOAD_DIR = "web-download";
const DOWNLOAD_PREFIX = `${WEB_DOWNLOAD_DIR}/`;
const MAX_PICKED_FILES = 20;

const pickedFiles = new Map<string, File>();

export function registerWebFile(file: File): string {
    const path = `${PICKED_PREFIX}${crypto.randomUUID()}/${file.name}`;
    pickedFiles.set(path, file);
    if (pickedFiles.size > MAX_PICKED_FILES) {
        const oldest = pickedFiles.keys().next().value;
        if (oldest) pickedFiles.delete(oldest);
    }
    return path;
}

export function isWebFilePath(path: unknown): path is string {
    return typeof path === "string" && path.startsWith(PICKED_PREFIX);
}

export function getWebFile(path: string): File {
    const file = pickedFiles.get(path);
    if (!file) throw new Error("The selected file is no longer available. Select it again.");
    return file;
}

export function toWebDownloadPath(fileName: string): string {
    return `${DOWNLOAD_PREFIX}${fileNameOf(fileName)}`;
}

export function isWebDownloadPath(path: unknown): path is string {
    return typeof path === "string" && path.startsWith(DOWNLOAD_PREFIX);
}

export function fileNameOf(path: string): string {
    return path.split(/[\\/]/).pop() || "download";
}

export function downloadBlob(blob: Blob, fileName: string): void {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileNameOf(fileName);
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function pickWebFiles(accept: string, multiple: boolean): Promise<File[]> {
    return new Promise((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = accept;
        input.multiple = multiple;
        input.onchange = () => resolve(Array.from(input.files ?? []));
        input.oncancel = () => resolve([]);
        input.click();
    });
}
