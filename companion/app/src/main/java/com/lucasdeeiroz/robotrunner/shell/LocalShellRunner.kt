package com.lucasdeeiroz.robotrunner.shell

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.withContext
import java.io.BufferedReader
import java.io.InputStreamReader
import java.util.concurrent.TimeUnit

data class ShellResult(
    val command: String,
    val exitCode: Int,
    val stdout: String,
    val stderr: String,
    val executionTimeMs: Long
)

object LocalShellRunner {

    internal const val MAX_OUTPUT_CHARS = 1_048_576 // 1 MiB cap per stream to prevent OOM
    internal const val TRUNCATION_NOTICE = "\n[Output truncated at 1 MiB limit]"

    private const val MAX_CONSOLE_CHARS = 20_000
    private const val MAX_CONSOLE_LINES = 500
    internal const val CONSOLE_TRIM_MARKER = "[...]\n"

    /** Keeps only the end of [text]: laying out megabytes in a single Text freezes the main thread. */
    fun trimConsole(text: String): String {
        val tail = text.takeLast(MAX_CONSOLE_CHARS).split('\n').takeLast(MAX_CONSOLE_LINES).joinToString("\n")
        return if (tail.length == text.length) text else CONSOLE_TRIM_MARKER + tail
    }

    internal fun readStreamBounded(reader: BufferedReader, maxChars: Int = MAX_OUTPUT_CHARS): String {
        val builder = StringBuilder()
        var truncated = false
        val buffer = CharArray(4096)
        try {
            var readCount: Int
            while (reader.read(buffer).also { readCount = it } != -1) {
                if (!truncated) {
                    val remaining = maxChars - builder.length
                    if (remaining <= 0) {
                        truncated = true
                    } else if (readCount <= remaining) {
                        builder.append(buffer, 0, readCount)
                    } else {
                        builder.append(buffer, 0, remaining)
                        truncated = true
                    }
                }
                // Keep draining stream even after truncation so the child process does not block on a full pipe.
            }
        } catch (_: Exception) {
            // Stream closed when process is destroyed on timeout or cancellation.
        }
        if (truncated) {
            builder.append(TRUNCATION_NOTICE)
        }
        return builder.toString()
    }

    suspend fun runCommand(command: String, timeoutMs: Long = 10000): ShellResult = withContext(Dispatchers.IO) {
        val startTime = System.currentTimeMillis()
        var process: Process? = null
        var stdout = ""
        var stderr = ""
        var exitCode = -1

        try {
            val startedProcess = ProcessBuilder("sh", "-c", command).start()
            process = startedProcess

            val stdoutReader = BufferedReader(InputStreamReader(startedProcess.inputStream))
            val stderrReader = BufferedReader(InputStreamReader(startedProcess.errorStream))

            val stdoutJob = async(Dispatchers.IO) { readStreamBounded(stdoutReader) }
            val stderrJob = async(Dispatchers.IO) { readStreamBounded(stderrReader) }

            val safeTimeoutMs = timeoutMs.coerceAtLeast(1L)
            val completedInTime = startedProcess.waitFor(safeTimeoutMs, TimeUnit.MILLISECONDS)

            if (completedInTime) {
                exitCode = startedProcess.exitValue()
                val (out, err) = awaitAll(stdoutJob, stderrJob)
                stdout = out
                stderr = err
            } else {
                startedProcess.destroyForcibly()
                startedProcess.waitFor(250, TimeUnit.MILLISECONDS)
                val (out, err) = awaitAll(stdoutJob, stderrJob)
                stdout = out
                stderr = "$err\n[Error: Command execution timed out after ${safeTimeoutMs}ms]"
            }
        } catch (e: Exception) {
            stderr = "$stderr\n[Exception: ${e.localizedMessage ?: e.message}]"
        } finally {
            process?.destroyForcibly()
        }

        val executionTimeMs = System.currentTimeMillis() - startTime
        ShellResult(
            command = command,
            exitCode = exitCode,
            stdout = stdout.trim(),
            stderr = stderr.trim(),
            executionTimeMs = executionTimeMs
        )
    }
}
