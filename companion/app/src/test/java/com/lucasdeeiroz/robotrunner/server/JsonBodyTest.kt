package com.lucasdeeiroz.robotrunner.server

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class JsonBodyTest {
    @Test
    fun explicitNullsBehaveLikeAbsentFields() {
        val json = JsonBody.parse("""{"resourceId":null,"text":"Run","action":"click","value":null}""")
        assertNull(json?.get("resourceId")?.asString)
        assertNull(json?.get("value")?.asString)
        assertEquals("Run", json?.get("text")?.asString)
        assertEquals("click", json?.get("action")?.asString)
    }

    @Test
    fun jsonBodiesDefaultToUtf8() {
        assertEquals("application/json; charset=utf-8", JsonBody.withUtf8Charset("application/json"))
        assertEquals("application/json; charset=x", JsonBody.withUtf8Charset("application/json; charset=x"))
        assertEquals("multipart/form-data", JsonBody.withUtf8Charset("multipart/form-data"))
    }

    @Test
    fun missingBodyReturnsNull() {
        assertNull(JsonBody.parse(null))
        assertNull(JsonBody.parse(""))
    }
}
