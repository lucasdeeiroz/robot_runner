package com.lucasdeeiroz.robotrunner.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.StringReader

class LocalShellRunnerTest {

    @Test
    fun trimConsoleKeepsOnlyTheEndOfLongOutput() {
        assertEquals("a\nb\n", LocalShellRunner.trimConsole("a\nb\n"))

        val longLine = LocalShellRunner.trimConsole("x".repeat(1_000_000) + "END")
        assertTrue(longLine.startsWith(LocalShellRunner.CONSOLE_TRIM_MARKER) && longLine.endsWith("END"))
        assertTrue(longLine.length < 21_000)

        val manyLines = LocalShellRunner.trimConsole((1..5_000).joinToString("\n"))
        assertEquals(501, manyLines.lines().size)
        assertTrue(manyLines.endsWith("\n5000"))
    }

    @Test
    fun readStreamBoundedPreservesSmallOutput() {
        val input = "line1\nline2\n"
        val result = LocalShellRunner.readStreamBounded(BufferedReader(StringReader(input)), maxChars = 1024)
        assertEquals(input, result)
        assertFalse(result.contains(LocalShellRunner.TRUNCATION_NOTICE))
    }

    @Test
    fun readStreamBoundedCapsLargeOutputAndAppendsNotice() {
        val input = "A".repeat(200)
        val result = LocalShellRunner.readStreamBounded(BufferedReader(StringReader(input)), maxChars = 64)
        assertTrue(result.startsWith("A".repeat(64)))
        assertTrue(result.endsWith(LocalShellRunner.TRUNCATION_NOTICE))
        assertEquals(64 + LocalShellRunner.TRUNCATION_NOTICE.length, result.length)
    }
}
