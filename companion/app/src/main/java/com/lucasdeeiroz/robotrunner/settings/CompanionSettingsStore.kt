package com.lucasdeeiroz.robotrunner.settings

import android.content.Context
import android.content.SharedPreferences
import com.lucasdeeiroz.robotrunner.CompanionServerService
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

enum class ThemeMode(val key: String) {
    SYSTEM("system"),
    LIGHT("light"),
    DARK("dark");

    companion object {
        fun fromKey(key: String?): ThemeMode =
            entries.firstOrNull { it.key.equals(key, ignoreCase = true) } ?: SYSTEM
    }
}

data class CompanionSettings(
    val themeMode: ThemeMode = ThemeMode.SYSTEM,
    val useDynamicColor: Boolean = true,
    val syncDesktopTheme: Boolean = true,
    val manualServerTimeoutSeconds: Int = CompanionServerService.DEFAULT_MANUAL_TIMEOUT_SECONDS
)

object CompanionSettingsStore {
    private const val PREFS_NAME = "robot_runner_companion_settings"
    private const val KEY_THEME_MODE = "theme_mode"
    private const val KEY_DYNAMIC_COLOR = "use_dynamic_color"
    private const val KEY_SYNC_DESKTOP_THEME = "sync_desktop_theme"
    private const val KEY_MANUAL_TIMEOUT = "manual_server_timeout_seconds"

    private var prefs: SharedPreferences? = null

    private val _settings = MutableStateFlow(CompanionSettings())
    val settings: StateFlow<CompanionSettings> = _settings.asStateFlow()

    @Synchronized
    fun init(context: Context) {
        if (prefs != null) return
        val appContext = context.applicationContext
        val sp = appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        prefs = sp
        _settings.value = CompanionSettings(
            themeMode = ThemeMode.fromKey(sp.getString(KEY_THEME_MODE, ThemeMode.SYSTEM.key)),
            useDynamicColor = sp.getBoolean(KEY_DYNAMIC_COLOR, true),
            syncDesktopTheme = sp.getBoolean(KEY_SYNC_DESKTOP_THEME, true),
            manualServerTimeoutSeconds = CompanionServerService.clampIdleTimeout(
                sp.getInt(KEY_MANUAL_TIMEOUT, CompanionServerService.DEFAULT_MANUAL_TIMEOUT_SECONDS),
                CompanionServerService.DEFAULT_MANUAL_TIMEOUT_SECONDS
            )
        )
    }

    fun setThemeMode(context: Context, mode: ThemeMode) {
        init(context)
        prefs?.edit()?.putString(KEY_THEME_MODE, mode.key)?.apply()
        _settings.value = _settings.value.copy(themeMode = mode)
    }

    fun setUseDynamicColor(context: Context, enabled: Boolean) {
        init(context)
        prefs?.edit()?.putBoolean(KEY_DYNAMIC_COLOR, enabled)?.apply()
        _settings.value = _settings.value.copy(useDynamicColor = enabled)
    }

    fun setSyncDesktopTheme(context: Context, enabled: Boolean) {
        init(context)
        prefs?.edit()?.putBoolean(KEY_SYNC_DESKTOP_THEME, enabled)?.apply()
        _settings.value = _settings.value.copy(syncDesktopTheme = enabled)
    }

    fun setManualServerTimeoutSeconds(context: Context, seconds: Int) {
        init(context)
        val clamped = CompanionServerService.clampIdleTimeout(
            seconds,
            CompanionServerService.DEFAULT_MANUAL_TIMEOUT_SECONDS
        )
        prefs?.edit()?.putInt(KEY_MANUAL_TIMEOUT, clamped)?.apply()
        _settings.value = _settings.value.copy(manualServerTimeoutSeconds = clamped)
    }
}
