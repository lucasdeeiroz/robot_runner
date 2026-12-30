import { strToU8, zipSync } from "fflate";

export type XlsxCell = string | number;

export interface XlsxSheet {
    name: string;
    rows: XlsxCell[][];
    /** Column widths in characters. */
    columnWidths?: number[];
    /** Merged ranges in A1 notation (e.g. `A1:F1`). */
    merges?: string[];
}

export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
/** Excel refuses to open a file with a longer cell. */
const MAX_CELL_CHARS = 32767;

function escapeXml(value: string): string {
    return value
        // Characters XML 1.0 does not allow, lone surrogates included
        .replace(/[^\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]/gu, "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

/** Excel limits: 31 characters, none of `[]:*?/\`. */
function sheetName(name: string): string {
    return name.replace(/[[\]:*?/\\]/g, " ").slice(0, 31).trim() || "Sheet";
}

export function columnName(index: number): string {
    let name = "";
    for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
        name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
    }
    return name;
}

function cellXml(value: XlsxCell, ref: string): string {
    if (typeof value === "number" && Number.isFinite(value)) return `<c r="${ref}"><v>${value}</v></c>`;
    const text = String(value);
    if (!text) return "";
    // Inline strings are always text: a value starting with "=" never becomes a formula
    return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(text.slice(0, MAX_CELL_CHARS))}</t></is></c>`;
}

function sheetXml(sheet: XlsxSheet): string {
    const cols = (sheet.columnWidths ?? [])
        .map((width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`)
        .join("");
    const rows = sheet.rows
        .map((row, r) => `<row r="${r + 1}">${row.map((v, c) => cellXml(v, `${columnName(c)}${r + 1}`)).join("")}</row>`)
        .join("");
    const merges = sheet.merges ?? [];
    return (
        `${XML_HEADER}<worksheet xmlns="${MAIN_NS}">` +
        (cols ? `<cols>${cols}</cols>` : "") +
        `<sheetData>${rows}</sheetData>` +
        (merges.length ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join("")}</mergeCells>` : "") +
        "</worksheet>"
    );
}

/** Minimal write-only .xlsx generator: text and number cells, column widths and merged ranges. */
export function buildXlsx(sheets: XlsxSheet[]): Uint8Array<ArrayBuffer> {
    const files: Record<string, string> = {
        "[Content_Types].xml":
            `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
            '<Default Extension="xml" ContentType="application/xml"/>' +
            '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
            sheets
                .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
                .join("") +
            "</Types>",
        "_rels/.rels":
            `${XML_HEADER}<Relationships xmlns="${PACKAGE_REL_NS}">` +
            `<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
        "xl/workbook.xml":
            `${XML_HEADER}<workbook xmlns="${MAIN_NS}" xmlns:r="${REL_NS}"><sheets>` +
            sheets.map((s, i) => `<sheet name="${escapeXml(sheetName(s.name))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join("") +
            "</sheets></workbook>",
        "xl/_rels/workbook.xml.rels":
            `${XML_HEADER}<Relationships xmlns="${PACKAGE_REL_NS}">` +
            sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${REL_NS}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("") +
            "</Relationships>",
    };
    sheets.forEach((sheet, i) => {
        files[`xl/worksheets/sheet${i + 1}.xml`] = sheetXml(sheet);
    });
    return zipSync(Object.fromEntries(Object.entries(files).map(([name, xml]) => [name, strToU8(xml)]))) as Uint8Array<ArrayBuffer>;
}
