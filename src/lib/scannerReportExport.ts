import * as XLSX from "xlsx";
import { Document, Packer, Paragraph, Table, TableRow, TableCell, TextRun, HeadingLevel, WidthType } from "docx";
import { saveAs } from "file-saver";
import type { ScannerLap } from "@/hooks/useScannerStopwatch";

interface GroupStats {
    label: string;
    validCount: number;
    totalCount: number;
    min: number | string;
    p50: number | string;
    mean: number | string;
    p95: number | string;
    max: number | string;
    gs1: string;
}

function computeGroupStats(label: string, subset: ScannerLap[], filterFn: (l: ScannerLap) => boolean): GroupStats {
    if (subset.length === 0) {
        return { label, validCount: 0, totalCount: 0, min: "-", p50: "-", mean: "-", p95: "-", max: "-", gs1: "0 / 0" };
    }
    const valid = subset.filter(filterFn).map((l) => l.totalLatencyMs).sort((a, b) => a - b);
    if (valid.length === 0) {
        return { label, validCount: 0, totalCount: subset.length, min: "-", p50: "-", mean: "-", p95: "-", max: "-", gs1: "0 / 0" };
    }
    const n = valid.length;
    const p50 = n % 2 === 1 ? valid[Math.floor(n / 2)] : (valid[n / 2 - 1] + valid[n / 2]) / 2;
    const p95Idx = Math.max(0, Math.ceil(0.95 * n) - 1);
    const p95 = valid[p95Idx];
    const mean = valid.reduce((s, v) => s + v, 0) / n;
    const gs1Count = valid.filter((v) => v <= 300).length;
    return {
        label,
        validCount: n,
        totalCount: subset.length,
        min: valid[0],
        p50: Number(p50.toFixed(1)),
        mean: Number(mean.toFixed(1)),
        p95,
        max: valid[n - 1],
        gs1: `${gs1Count} / ${n} (${((gs1Count / n) * 100).toFixed(1)}%)`,
    };
}

function buildSummaryGroups(laps: ScannerLap[]): GroupStats[] {
    const groups: GroupStats[] = [];
    const hot = laps.filter((l) => (l.startMode || "HOT") === "HOT");
    const cold = laps.filter((l) => l.startMode === "COLD");

    if (hot.length > 0) {
        groups.push(computeGroupStats("Hot Start (Overall)", hot, (l) => l.totalLatencyMs <= 1000));
    }
    if (cold.length > 0) {
        groups.push(computeGroupStats("Cold Start (Overall)", cold, (l) => l.totalLatencyMs >= 200));
    }

    const byFormat = new Map<string, ScannerLap[]>();
    for (const lap of hot) {
        const fmt = lap.formatName || `FORMAT_${lap.format}`;
        const arr = byFormat.get(fmt) || [];
        arr.push(lap);
        byFormat.set(fmt, arr);
    }
    for (const [fmt, sub] of byFormat.entries()) {
        groups.push(computeGroupStats(`Hot · ${fmt}`, sub, (l) => l.totalLatencyMs <= 1000));
    }
    return groups;
}

export function exportScannerExcel(laps: ScannerLap[], deviceId: string) {
    if (laps.length === 0) return;
    const wb = XLSX.utils.book_new();

    const groups = buildSummaryGroups(laps);
    const summaryData = [
        ["Scanner Validation Report", `Device: ${deviceId}`],
        ["Total Recorded", laps.length],
        [],
        ["Group", "Valid", "Total", "Min (ms)", "Median P50 (ms)", "Mean (ms)", "P95 (ms)", "Max (ms)", "GS1 <= 300ms"],
        ...groups.map((g) => [g.label, g.validCount, g.totalCount, g.min, g.p50, g.mean, g.p95, g.max, g.gs1]),
    ];
    const wsSummary = XLSX.utils.aoa_to_sheet(summaryData);
    XLSX.utils.book_append_sheet(wb, wsSummary, "Summary");

    const rawData = [
        ["#", "Mode", "Symbology", "Content", "Init (ms)", "Search (ms)", "Decode (ms)", "Total (ms)", "Distance (cm)", "GS1 <= 300ms"],
        ...laps.map((l, i) => [
            i + 1,
            l.startMode || "HOT",
            l.formatName || `FORMAT_${l.format}`,
            l.barcodeValue,
            l.cameraInitMs,
            l.searchMs,
            l.decodeMs,
            l.totalLatencyMs,
            l.estimatedDistanceCm ?? "",
            l.totalLatencyMs <= 300 ? "Yes" : "No",
        ]),
    ];
    const wsRaw = XLSX.utils.aoa_to_sheet(rawData);
    XLSX.utils.book_append_sheet(wb, wsRaw, "Raw Data");

    const out = XLSX.write(wb, { bookType: "xlsx", type: "array" });
    saveAs(new Blob([out], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), `scanner_benchmark_${Date.now()}.xlsx`);
}

export async function exportScannerWord(laps: ScannerLap[], deviceId: string) {
    if (laps.length === 0) return;
    const groups = buildSummaryGroups(laps);

    const headers = ["Group", "Valid", "Total", "Min (ms)", "P50 (ms)", "Mean (ms)", "P95 (ms)", "Max (ms)", "GS1 <= 300ms"];
    const makeCell = (text: string, bold = false) =>
        new TableCell({
            children: [new Paragraph({ children: [new TextRun({ text, bold, size: 18 })] })],
        });

    const tableRows = [
        new TableRow({ children: headers.map((h) => makeCell(h, true)) }),
        ...groups.map(
            (g) =>
                new TableRow({
                    children: [
                        makeCell(g.label, true),
                        makeCell(String(g.validCount)),
                        makeCell(String(g.totalCount)),
                        makeCell(String(g.min)),
                        makeCell(String(g.p50)),
                        makeCell(String(g.mean)),
                        makeCell(String(g.p95)),
                        makeCell(String(g.max)),
                        makeCell(g.gs1),
                    ],
                })
        ),
    ];

    const doc = new Document({
        sections: [
            {
                children: [
                    new Paragraph({ text: "Scanner Validation Report", heading: HeadingLevel.HEADING_1 }),
                    new Paragraph({ children: [new TextRun({ text: `Target Device: ${deviceId}`, size: 22 })] }),
                    new Paragraph({ children: [new TextRun({ text: `Recorded Reads: ${laps.length}`, size: 22 })] }),
                    new Paragraph({ text: "Summary (Filtered: Hot <= 1000ms, Cold >= 200ms)", heading: HeadingLevel.HEADING_2 }),
                    new Table({
                        width: { size: 100, type: WidthType.PERCENTAGE },
                        rows: tableRows,
                    }),
                ],
            },
        ],
    });

    const blob = await Packer.toBlob(doc);
    saveAs(blob, `scanner_benchmark_${Date.now()}.docx`);
}
