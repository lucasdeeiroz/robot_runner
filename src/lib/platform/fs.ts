import { isTauri } from "@tauri-apps/api/core";
import {
    readFile as tauriReadFile,
    readTextFile as tauriReadTextFile,
    writeTextFile as tauriWriteTextFile,
} from "@tauri-apps/plugin-fs";
import { downloadBlob, getWebFile, isWebDownloadPath, isWebFilePath } from "./webFiles";

function unsupportedPath(): Error {
    return new Error("This file path can only be opened in Robot Runner Desktop.");
}

export async function readFile(path: string): Promise<Uint8Array<ArrayBuffer>> {
    if (isTauri()) return tauriReadFile(path);
    if (!isWebFilePath(path)) throw unsupportedPath();
    return new Uint8Array(await getWebFile(path).arrayBuffer());
}

export async function readTextFile(path: string): Promise<string> {
    if (isTauri()) return tauriReadTextFile(path);
    if (!isWebFilePath(path)) throw unsupportedPath();
    return getWebFile(path).text();
}

export async function writeTextFile(path: string, content: string): Promise<void> {
    if (isTauri()) return tauriWriteTextFile(path, content);
    if (!isWebDownloadPath(path)) throw unsupportedPath();
    downloadBlob(new Blob([content], { type: "text/plain;charset=utf-8" }), path);
}
