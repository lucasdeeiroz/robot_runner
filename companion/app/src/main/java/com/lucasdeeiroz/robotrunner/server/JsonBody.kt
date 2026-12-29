package com.lucasdeeiroz.robotrunner.server

import com.google.gson.Gson
import com.google.gson.JsonObject

/** Parses REST request bodies sent by the desktop. */
object JsonBody {
    private val gson = Gson()

    /** NanoHTTPD decodes bodies as US-ASCII unless a charset is declared; JSON is always UTF-8. */
    fun withUtf8Charset(contentType: String): String =
        if (contentType.startsWith("application/json", ignoreCase = true) &&
            !contentType.contains("charset", ignoreCase = true)
        ) "$contentType; charset=utf-8" else contentType

    /**
     * Drops explicit JSON nulls so they behave like absent fields. The desktop serializes unset
     * options as null, and `JsonNull.asString` throws instead of returning null.
     */
    fun parse(body: String?): JsonObject? {
        val json = gson.fromJson(body, JsonObject::class.java) ?: return null
        json.entrySet().filter { it.value.isJsonNull }.map { it.key }.forEach { json.remove(it) }
        return json
    }
}
