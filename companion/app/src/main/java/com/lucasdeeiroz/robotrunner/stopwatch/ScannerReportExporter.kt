package com.lucasdeeiroz.robotrunner.stopwatch

import android.os.Build
import android.os.Environment
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream
import kotlin.math.ceil

object ScannerReportExporter {

    private fun xmlEscape(s: String): String = s
        .replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace("\"", "&quot;")
        .replace("'", "&apos;")

    private fun ensureDownloadsDir(): File {
        val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    suspend fun exportCsv(laps: List<ScannerLap>): File? = withContext(Dispatchers.IO) {
        if (laps.isEmpty()) return@withContext null
        try {
            val file = File(ensureDownloadsDir(), "scanner_benchmark_${System.currentTimeMillis()}.csv")
            val sb = StringBuilder()
            sb.append("#,Mode,Symbology,Content,Init(ms),Search(ms),Decode(ms),Total(ms),Distance(cm)\n")
            laps.forEachIndexed { idx, lap ->
                val escapedVal = lap.barcodeValue.replace("\"", "\"\"")
                sb.append("${idx + 1},${lap.startMode},${lap.formatName},\"$escapedVal\",${lap.cameraInitMs},${lap.searchMs},${lap.decodeMs},${lap.totalLatencyMs},${lap.estimatedDistanceCm ?: ""}\n")
            }
            FileOutputStream(file).use { it.write(sb.toString().toByteArray(Charsets.UTF_8)) }
            file
        } catch (e: Throwable) {
            android.util.Log.e("ScannerReportExporter", "CSV export failed", e)
            null
        }
    }

    suspend fun exportXlsx(laps: List<ScannerLap>): File? = withContext(Dispatchers.IO) {
        if (laps.isEmpty()) return@withContext null
        try {
            val file = File(ensureDownloadsDir(), "scanner_benchmark_${System.currentTimeMillis()}.xlsx")
            val summaryRows = buildSummaryRows(laps)
            val rawRows = buildList<List<Any>> {
                add(listOf("#", "Mode", "Symbology", "Content", "Init (ms)", "Search (ms)", "Decode (ms)", "Total (ms)", "Distance (cm)"))
                laps.forEachIndexed { idx, lap ->
                    add(
                        listOf(
                            idx + 1,
                            lap.startMode,
                            lap.formatName,
                            lap.barcodeValue,
                            lap.cameraInitMs,
                            lap.searchMs,
                            lap.decodeMs,
                            lap.totalLatencyMs,
                            lap.estimatedDistanceCm ?: ""
                        )
                    )
                }
            }

            ZipOutputStream(FileOutputStream(file)).use { zip ->
                writeZipEntry(
                    zip,
                    "[Content_Types].xml",
                    """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"""
                )
                writeZipEntry(
                    zip,
                    "_rels/.rels",
                    """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"""
                )
                writeZipEntry(
                    zip,
                    "xl/workbook.xml",
                    """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Resumo" sheetId="1" r:id="rId1"/>
    <sheet name="Dados Brutos" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>"""
                )
                writeZipEntry(
                    zip,
                    "xl/_rels/workbook.xml.rels",
                    """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/>
</Relationships>"""
                )
                writeZipEntry(zip, "xl/worksheets/sheet1.xml", buildWorksheetXml(summaryRows))
                writeZipEntry(zip, "xl/worksheets/sheet2.xml", buildWorksheetXml(rawRows))
            }
            file
        } catch (e: Throwable) {
            android.util.Log.e("ScannerReportExporter", "XLSX export failed", e)
            null
        }
    }

    suspend fun exportDocx(laps: List<ScannerLap>): File? = withContext(Dispatchers.IO) {
        if (laps.isEmpty()) return@withContext null
        try {
            val file = File(ensureDownloadsDir(), "scanner_benchmark_${System.currentTimeMillis()}.docx")
            val summaryRows = buildSummaryRows(laps)

            val docXml = buildString {
                append("""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>""")
                append("""<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>""")
                append(docxParagraph("Relatório de Validação de Scanner — ${Build.MODEL}", bold = true, sizeHalfPt = 32))
                append(docxParagraph("Build: ${Build.DISPLAY} (Android ${Build.VERSION.RELEASE})"))
                append(docxParagraph("Amostra total: ${laps.size} leituras registradas"))
                append(docxParagraph("Resumo Consolidado", bold = true, sizeHalfPt = 24))
                append(docxTable(summaryRows))
                append("""<w:sectPr/></w:body></w:document>""")
            }

            ZipOutputStream(FileOutputStream(file)).use { zip ->
                writeZipEntry(
                    zip,
                    "[Content_Types].xml",
                    """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"""
                )
                writeZipEntry(
                    zip,
                    "_rels/.rels",
                    """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""
                )
                writeZipEntry(zip, "word/document.xml", docXml)
            }
            file
        } catch (e: Throwable) {
            android.util.Log.e("ScannerReportExporter", "DOCX export failed", e)
            null
        }
    }

    private fun buildSummaryRows(laps: List<ScannerLap>): List<List<Any>> {
        val rows = mutableListOf<List<Any>>()
        rows.add(listOf("Grupo", "Válidas", "Total", "Mín (ms)", "Mediana P50 (ms)", "Média (ms)", "P95 (ms)", "Máx (ms)", "GS1 <= 300ms"))

        fun addGroup(label: String, subset: List<ScannerLap>, filterFn: (ScannerLap) -> Boolean) {
            if (subset.isEmpty()) return
            val valid = subset.filter(filterFn).map { it.totalLatencyMs }.sorted()
            if (valid.isEmpty()) {
                rows.add(listOf(label, 0, subset.size, "-", "-", "-", "-", "-", "0 / 0"))
                return
            }
            val n = valid.size
            val median = if (n % 2 == 1) valid[n / 2].toDouble() else (valid[n / 2 - 1] + valid[n / 2]) / 2.0
            val p95 = valid[(ceil(0.95 * n).toInt() - 1).coerceIn(0, n - 1)]
            val avg = valid.average()
            val gs1 = valid.count { it <= 300 }
            rows.add(listOf(label, n, subset.size, valid.first(), String.format("%.1f", median), String.format("%.1f", avg), p95, valid.last(), "$gs1 / $n"))
        }

        val hot = laps.filter { it.startMode == ScannerStartMode.HOT.name }
        val cold = laps.filter { it.startMode == ScannerStartMode.COLD.name }
        addGroup("Hot Start (Geral)", hot) { it.totalLatencyMs <= 1000L }
        addGroup("Cold Start (Geral)", cold) { it.totalLatencyMs >= 200L }
        hot.groupBy { it.formatName }.forEach { (fmt, sub) ->
            addGroup("Hot · $fmt", sub) { it.totalLatencyMs <= 1000L }
        }
        return rows
    }

    private fun buildWorksheetXml(rows: List<List<Any>>): String = buildString {
        append("""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>""")
        append("""<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>""")
        rows.forEachIndexed { rIdx, row ->
            append("""<row r="${rIdx + 1}">""")
            row.forEachIndexed { cIdx, cellVal ->
                val ref = "${colName(cIdx)}${rIdx + 1}"
                when (cellVal) {
                    is Number -> append("""<c r="$ref"><v>$cellVal</v></c>""")
                    else -> append("""<c r="$ref" t="inlineStr"><is><t>${xmlEscape(cellVal.toString())}</t></is></c>""")
                }
            }
            append("</row>")
        }
        append("</sheetData></worksheet>")
    }

    private fun colName(index: Int): String {
        var n = index
        val sb = StringBuilder()
        while (n >= 0) {
            sb.append(('A'.code + (n % 26)).toChar())
            n = (n / 26) - 1
        }
        return sb.reverse().toString()
    }

    private fun docxParagraph(text: String, bold: Boolean = false, sizeHalfPt: Int = 20): String {
        val bTag = if (bold) "<w:b/>" else ""
        return """<w:p><w:r><w:rPr>$bTag<w:sz w:val="$sizeHalfPt"/></w:rPr><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>"""
    }

    private fun docxTable(rows: List<List<Any>>): String = buildString {
        append("""<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:color="CCCCCC"/><w:bottom w:val="single" w:sz="4" w:color="CCCCCC"/><w:insideH w:val="single" w:sz="4" w:color="CCCCCC"/></w:tblBorders></w:tblPr>""")
        rows.forEachIndexed { rIdx, row ->
            append("<w:tr>")
            row.forEach { cell ->
                append("<w:tc>")
                append(docxParagraph(cell.toString(), bold = rIdx == 0, sizeHalfPt = 18))
                append("</w:tc>")
            }
            append("</w:tr>")
        }
        append("</w:tbl>")
    }

    private fun writeZipEntry(zip: ZipOutputStream, name: String, content: String) {
        zip.putNextEntry(ZipEntry(name))
        zip.write(content.toByteArray(Charsets.UTF_8))
        zip.closeEntry()
    }
}
