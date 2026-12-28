import { isTauri } from "@tauri-apps/api/core";
import {
    open as tauriOpen,
    save as tauriSave,
    type OpenDialogOptions,
    type OpenDialogReturn,
    type SaveDialogOptions,
} from "@tauri-apps/plugin-dialog";
import { feedback } from "@/lib/feedback";
import { fileNameOf, pickWebFiles, registerWebFile, toWebDownloadPath } from "./webFiles";

/** File picker for every runtime. Browsers cannot pick folders, so those requests return null. */
export async function open<T extends OpenDialogOptions>(options?: T): Promise<OpenDialogReturn<T>> {
    if (isTauri()) return tauriOpen(options);

    if (options?.directory) {
        feedback.toast.info("common.folder_picker_unavailable");
        return null as OpenDialogReturn<T>;
    }
    const accept = (options?.filters ?? [])
        .flatMap((filter) => filter.extensions)
        .filter((extension) => extension !== "*")
        .map((extension) => `.${extension}`)
        .join(",");
    const paths = (await pickWebFiles(accept, Boolean(options?.multiple))).map(registerWebFile);
    if (paths.length === 0) return null as OpenDialogReturn<T>;
    return (options?.multiple ? paths : paths[0]) as OpenDialogReturn<T>;
}

/** Save dialog for every runtime. In the browser, writing to the returned path starts a download. */
export async function save(options?: SaveDialogOptions): Promise<string | null> {
    if (isTauri()) return tauriSave(options);
    const extension = options?.filters?.[0]?.extensions[0] ?? "txt";
    return toWebDownloadPath(options?.defaultPath ? fileNameOf(options.defaultPath) : `export_${Date.now()}.${extension}`);
}
