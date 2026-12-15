package com.lucasdeeiroz.robotrunner.logcat

import androidx.compose.runtime.Immutable

enum class LogLevel {
    VERBOSE,
    DEBUG,
    INFO,
    WARN,
    ERROR,
    FATAL,
    UNKNOWN
}

@Immutable
data class LogcatMessage(
    val timestamp: String,
    val pid: String,
    val tid: String,
    val level: LogLevel,
    val tag: String,
    val message: String,
    val rawLine: String = ""
)
