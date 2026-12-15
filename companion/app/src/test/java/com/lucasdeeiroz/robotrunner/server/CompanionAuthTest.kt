package com.lucasdeeiroz.robotrunner.server

import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CompanionAuthTest {

    @After
    fun tearDown() {
        CompanionAuth.clear()
    }

    @Test
    fun `isValidFormat accepts 32 to 128 url-safe chars and rejects short or invalid`() {
        assertFalse(CompanionAuth.isValidFormat(null))
        assertFalse(CompanionAuth.isValidFormat(""))
        assertFalse(CompanionAuth.isValidFormat("too_short_123456"))
        assertFalse(CompanionAuth.isValidFormat("a".repeat(31)))
        assertFalse(CompanionAuth.isValidFormat("a".repeat(129)))
        assertFalse(CompanionAuth.isValidFormat("invalid!chars_" + "a".repeat(25)))

        assertTrue(CompanionAuth.isValidFormat("a".repeat(32)))
        assertTrue(CompanionAuth.isValidFormat("A1b2C3d4_-".repeat(4)))
        assertTrue(CompanionAuth.isValidFormat("z".repeat(128)))
    }

    @Test
    fun `setToken rejects invalid token without overwriting existing valid token`() {
        val valid = "valid_token_0123456789_abcdefghij"
        assertTrue(CompanionAuth.setToken(valid))
        assertFalse(CompanionAuth.setToken("short"))
        assertTrue(CompanionAuth.matches(valid))
        assertFalse(CompanionAuth.matches("short"))
    }

    @Test
    fun `ensureToken generates usable token when unset and clear invalidates it`() {
        CompanionAuth.clear()
        assertFalse(CompanionAuth.matches("anything"))
        CompanionAuth.ensureToken()
        assertFalse(CompanionAuth.matches(null))
        assertFalse(CompanionAuth.matches(""))
        CompanionAuth.clear()
        assertFalse(CompanionAuth.matches("anything"))
    }
}
