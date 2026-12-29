package com.lucasdeeiroz.robotrunner.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class LocatorCriteriaTest {
    private fun pick(criteria: LocatorCriteria, texts: List<String>) =
        criteria.select(texts) { criteria.isExactMatch(null, it, null) }

    @Test
    fun looseCriteriaPrefersExactMatchOverEarlierSubstring() {
        val criteria = LocatorCriteria(contentDescMatch = "Testes", isOrMatch = true)
        assertEquals("Testes", pick(criteria, listOf("Execuções de testes recentes", "Testes")))
    }

    @Test
    fun looseCriteriaFallsBackToFirstSubstring() {
        val criteria = LocatorCriteria(textMatch = "Test", isOrMatch = true)
        assertEquals("Testes A", pick(criteria, listOf("Testes A", "Testes B")))
        assertNull(pick(criteria, emptyList()))
    }

    @Test
    fun strictCriteriaKeepsRequestedInstance() {
        val criteria = LocatorCriteria(textMatch = "Item", instance = 1)
        assertEquals("Item 2", pick(criteria, listOf("Item", "Item 2")))
    }

    @Test
    fun exactMatchIgnoresCaseAndUnsetCriteria() {
        val criteria = LocatorCriteria(textMatch = " run ", isOrMatch = true)
        assertTrue(criteria.isExactMatch(null, "RUN", null))
        assertFalse(criteria.isExactMatch("", "", ""))
    }
}
