package com.lucasdeeiroz.robotrunner.ui.pages

import android.Manifest
import android.app.AppOpsManager
import android.app.LocaleManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.LocaleList
import android.os.Process
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.lucasdeeiroz.robotrunner.R
import com.lucasdeeiroz.robotrunner.hardware.HardwareSpecsProvider
import com.lucasdeeiroz.robotrunner.settings.CompanionSettingsStore
import com.lucasdeeiroz.robotrunner.settings.ThemeMode
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.Locale

private data class PermissionCheckItem(
    val titleRes: Int,
    val descRes: Int,
    val icon: ImageVector,
    val granted: Boolean,
    val onOpen: () -> Unit
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsPage(
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val coroutineScope = rememberCoroutineScope()
    val settings by CompanionSettingsStore.settings.collectAsStateWithLifecycle()

    BackHandler(onBack = onBack)

    var permissionRefreshTick by remember { mutableIntStateOf(0) }
    var cacheSizeBytes by remember { mutableLongStateOf(0L) }
    var isClearingCache by remember { mutableStateOf(false) }

    // Re-evaluate permission states whenever the user returns from Android system settings
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                permissionRefreshTick++
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LaunchedEffect(permissionRefreshTick) {
        cacheSizeBytes = withContext(Dispatchers.IO) {
            calculateDirectorySize(context.cacheDir)
        }
    }

    val permissions = remember(permissionRefreshTick) {
        listOf(
            PermissionCheckItem(
                titleRes = R.string.settings_perm_accessibility,
                descRes = R.string.settings_perm_accessibility_desc,
                icon = Icons.Rounded.AccessibilityNew,
                granted = HardwareSpecsProvider.isAccessibilityServiceEnabled(context),
                onOpen = {
                    safeStartActivity(context, Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
                }
            ),
            PermissionCheckItem(
                titleRes = R.string.settings_perm_overlay,
                descRes = R.string.settings_perm_overlay_desc,
                icon = Icons.Rounded.Layers,
                granted = Settings.canDrawOverlays(context),
                onOpen = {
                    safeStartActivity(
                        context,
                        Intent(
                            Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                            Uri.parse("package:${context.packageName}")
                        )
                    )
                }
            ),
            PermissionCheckItem(
                titleRes = R.string.settings_perm_notifications,
                descRes = R.string.settings_perm_notifications_desc,
                icon = Icons.Rounded.Notifications,
                granted = NotificationManagerCompat.from(context).areNotificationsEnabled(),
                onOpen = {
                    val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                        putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                    }
                    safeStartActivity(context, intent)
                }
            ),
            PermissionCheckItem(
                titleRes = R.string.settings_perm_camera,
                descRes = R.string.settings_perm_camera_desc,
                icon = Icons.Rounded.CameraAlt,
                granted = ContextCompat.checkSelfPermission(
                    context,
                    Manifest.permission.CAMERA
                ) == PackageManager.PERMISSION_GRANTED,
                onOpen = {
                    safeStartActivity(
                        context,
                        Intent(
                            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:${context.packageName}")
                        )
                    )
                }
            ),
            PermissionCheckItem(
                titleRes = R.string.settings_perm_usage,
                descRes = R.string.settings_perm_usage_desc,
                icon = Icons.Rounded.BarChart,
                granted = hasUsageStatsPermission(context),
                onOpen = {
                    safeStartActivity(context, Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS))
                }
            )
        )
    }

    var currentLanguageTag by remember {
        mutableStateOf(readCurrentLanguageTag(context))
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        text = stringResource(id = R.string.menu_settings),
                        fontWeight = FontWeight.Bold
                    )
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = stringResource(id = R.string.btn_back)
                        )
                    }
                },
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = MaterialTheme.colorScheme.surface
                )
            )
        },
        containerColor = MaterialTheme.colorScheme.surface
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 12.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(16.dp)
        ) {
            // 1. Appearance & Material You
            SettingsSectionCard(
                title = stringResource(id = R.string.settings_section_appearance),
                icon = Icons.Rounded.Palette
            ) {
                Text(
                    text = stringResource(id = R.string.settings_theme_mode),
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onSurface
                )
                Spacer(modifier = Modifier.height(8.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    val modes = listOf(
                        ThemeMode.SYSTEM to R.string.settings_theme_system,
                        ThemeMode.LIGHT to R.string.settings_theme_light,
                        ThemeMode.DARK to R.string.settings_theme_dark
                    )
                    modes.forEach { (mode, labelRes) ->
                        FilterChip(
                            selected = settings.themeMode == mode,
                            onClick = { CompanionSettingsStore.setThemeMode(context, mode) },
                            label = {
                                Text(
                                    text = stringResource(id = labelRes),
                                    maxLines = 1,
                                    fontSize = 12.sp
                                )
                            },
                            modifier = Modifier.weight(1f)
                        )
                    }
                }

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    Spacer(modifier = Modifier.height(12.dp))
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.4f))
                    Spacer(modifier = Modifier.height(12.dp))
                    SettingsToggleRow(
                        title = stringResource(id = R.string.settings_dynamic_color),
                        subtitle = stringResource(id = R.string.settings_dynamic_color_desc),
                        checked = settings.useDynamicColor,
                        onCheckedChange = { CompanionSettingsStore.setUseDynamicColor(context, it) }
                    )
                }

                Spacer(modifier = Modifier.height(12.dp))
                HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.4f))
                Spacer(modifier = Modifier.height(12.dp))
                SettingsToggleRow(
                    title = stringResource(id = R.string.settings_sync_desktop_theme),
                    subtitle = stringResource(id = R.string.settings_sync_desktop_theme_desc),
                    checked = settings.syncDesktopTheme,
                    onCheckedChange = { CompanionSettingsStore.setSyncDesktopTheme(context, it) }
                )
            }

            // 2. Language (Android 13+ native per-app language)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                SettingsSectionCard(
                    title = stringResource(id = R.string.settings_section_language),
                    icon = Icons.Rounded.Translate
                ) {
                    Text(
                        text = stringResource(id = R.string.settings_language_desc),
                        fontSize = 12.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                    Spacer(modifier = Modifier.height(10.dp))
                    val languages = listOf(
                        "" to stringResource(id = R.string.settings_theme_system),
                        "en" to "English",
                        "pt" to "Português",
                        "es" to "Español"
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        languages.take(2).forEach { (tag, label) ->
                            FilterChip(
                                selected = currentLanguageTag == tag,
                                onClick = {
                                    applyAppLanguage(context, tag)
                                    currentLanguageTag = tag
                                },
                                label = { Text(label, fontSize = 12.sp, maxLines = 1) },
                                modifier = Modifier.weight(1f)
                            )
                        }
                    }
                    Spacer(modifier = Modifier.height(6.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        languages.drop(2).forEach { (tag, label) ->
                            FilterChip(
                                selected = currentLanguageTag == tag,
                                onClick = {
                                    applyAppLanguage(context, tag)
                                    currentLanguageTag = tag
                                },
                                label = { Text(label, fontSize = 12.sp, maxLines = 1) },
                                modifier = Modifier.weight(1f)
                            )
                        }
                    }
                }
            }

            // 3. REST Server Idle Watchdog
            SettingsSectionCard(
                title = stringResource(id = R.string.settings_section_server),
                icon = Icons.Rounded.Dns
            ) {
                Text(
                    text = stringResource(id = R.string.settings_manual_timeout),
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = MaterialTheme.colorScheme.onSurface
                )
                Spacer(modifier = Modifier.height(4.dp))
                Text(
                    text = stringResource(id = R.string.settings_manual_timeout_desc),
                    fontSize = 12.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(modifier = Modifier.height(10.dp))
                val timeoutOptions = listOf(
                    300 to "5m",
                    900 to "15m",
                    1800 to "30m",
                    3600 to "60m"
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    timeoutOptions.forEach { (seconds, label) ->
                        FilterChip(
                            selected = settings.manualServerTimeoutSeconds == seconds,
                            onClick = {
                                CompanionSettingsStore.setManualServerTimeoutSeconds(context, seconds)
                            },
                            label = { Text(label, fontSize = 12.sp, maxLines = 1) },
                            modifier = Modifier.weight(1f)
                        )
                    }
                }
            }

            // 4. Permissions Hub
            SettingsSectionCard(
                title = stringResource(id = R.string.settings_section_permissions),
                icon = Icons.Rounded.VerifiedUser
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    permissions.forEachIndexed { idx, perm ->
                        if (idx > 0) {
                            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f))
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Row(
                                modifier = Modifier.weight(1f).padding(end = 8.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(
                                    imageVector = perm.icon,
                                    contentDescription = null,
                                    tint = if (perm.granted) {
                                        MaterialTheme.colorScheme.primary
                                    } else {
                                        MaterialTheme.colorScheme.onSurfaceVariant
                                    },
                                    modifier = Modifier.size(20.dp)
                                )
                                Spacer(modifier = Modifier.width(12.dp))
                                Column {
                                    Text(
                                        text = stringResource(id = perm.titleRes),
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        color = MaterialTheme.colorScheme.onSurface
                                    )
                                    Text(
                                        text = stringResource(id = perm.descRes),
                                        fontSize = 11.sp,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                            }

                            FilledTonalButton(
                                onClick = perm.onOpen,
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                                shape = RoundedCornerShape(10.dp),
                                colors = ButtonDefaults.filledTonalButtonColors(
                                    containerColor = if (perm.granted) {
                                        MaterialTheme.colorScheme.primaryContainer
                                    } else {
                                        MaterialTheme.colorScheme.errorContainer
                                    },
                                    contentColor = if (perm.granted) {
                                        MaterialTheme.colorScheme.onPrimaryContainer
                                    } else {
                                        MaterialTheme.colorScheme.onErrorContainer
                                    }
                                )
                            ) {
                                Text(
                                    text = stringResource(
                                        id = if (perm.granted) {
                                            R.string.settings_perm_granted
                                        } else {
                                            R.string.settings_perm_grant
                                        }
                                    ),
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.Bold
                                )
                            }
                        }
                    }
                }
            }

            // 5. Storage & Cache
            SettingsSectionCard(
                title = stringResource(id = R.string.settings_section_storage),
                icon = Icons.Rounded.CleaningServices
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
                        Text(
                            text = stringResource(id = R.string.settings_cache_title),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = MaterialTheme.colorScheme.onSurface
                        )
                        Text(
                            text = stringResource(
                                id = R.string.settings_cache_size,
                                formatBytes(cacheSizeBytes)
                            ),
                            fontSize = 11.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }

                    OutlinedButton(
                        onClick = {
                            if (isClearingCache) return@OutlinedButton
                            isClearingCache = true
                            coroutineScope.launch {
                                val remaining = withContext(Dispatchers.IO) {
                                    clearDirectoryContents(context.cacheDir)
                                    calculateDirectorySize(context.cacheDir)
                                }
                                cacheSizeBytes = remaining
                                isClearingCache = false
                                Toast.makeText(
                                    context,
                                    context.getString(R.string.settings_cache_cleared),
                                    Toast.LENGTH_SHORT
                                ).show()
                            }
                        },
                        enabled = !isClearingCache && cacheSizeBytes > 0L,
                        shape = RoundedCornerShape(10.dp)
                    ) {
                        Text(
                            text = stringResource(id = R.string.settings_clear_cache),
                            fontSize = 12.sp
                        )
                    }
                }
            }

            Spacer(modifier = Modifier.height(16.dp))
        }
    }
}

@Composable
private fun SettingsSectionCard(
    title: String,
    icon: ImageVector,
    content: @Composable ColumnScope.() -> Unit
) {
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(18.dp),
        colors = CardDefaults.cardColors(
            containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f)
        ),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.3f))
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(18.dp)
                )
                Spacer(modifier = Modifier.width(8.dp))
                Text(
                    text = title.uppercase(),
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = 0.8.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            Spacer(modifier = Modifier.height(12.dp))
            content()
        }
    }
}

@Composable
private fun SettingsToggleRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween
    ) {
        Column(modifier = Modifier.weight(1f).padding(end = 12.dp)) {
            Text(
                text = title,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                color = MaterialTheme.colorScheme.onSurface
            )
            Text(
                text = subtitle,
                fontSize = 11.sp,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

private fun safeStartActivity(context: Context, intent: Intent) {
    try {
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(intent)
    } catch (_: Exception) {
        try {
            val fallback = Intent(Settings.ACTION_SETTINGS).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(fallback)
        } catch (_: Exception) {}
    }
}

@Suppress("DEPRECATION")
private fun hasUsageStatsPermission(context: Context): Boolean {
    return try {
        val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as? AppOpsManager
            ?: return false
        val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            appOps.unsafeCheckOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName
            )
        } else {
            appOps.checkOpNoThrow(
                AppOpsManager.OPSTR_GET_USAGE_STATS,
                Process.myUid(),
                context.packageName
            )
        }
        mode == AppOpsManager.MODE_ALLOWED
    } catch (_: Exception) {
        false
    }
}

private fun readCurrentLanguageTag(context: Context): String {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        val localeManager = context.getSystemService(LocaleManager::class.java)
        val locales = localeManager?.applicationLocales
        if (locales != null && !locales.isEmpty) {
            return locales[0]?.language ?: ""
        }
    }
    return ""
}

private fun applyAppLanguage(context: Context, languageTag: String) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        val localeManager = context.getSystemService(LocaleManager::class.java)
        localeManager?.applicationLocales = if (languageTag.isBlank()) {
            LocaleList.getEmptyLocaleList()
        } else {
            LocaleList.forLanguageTags(languageTag)
        }
    }
}

private fun calculateDirectorySize(dir: File?): Long {
    if (dir == null || !dir.exists()) return 0L
    var total = 0L
    dir.listFiles()?.forEach { child ->
        total += if (child.isDirectory) calculateDirectorySize(child) else child.length()
    }
    return total
}

private fun clearDirectoryContents(dir: File?) {
    if (dir == null || !dir.exists()) return
    dir.listFiles()?.forEach { child ->
        try {
            if (child.isDirectory) child.deleteRecursively() else child.delete()
        } catch (_: Exception) {}
    }
}

private fun formatBytes(bytes: Long): String {
    return when {
        bytes < 1024L -> "$bytes B"
        bytes < 1024L * 1024L -> String.format(Locale.US, "%.1f KB", bytes / 1024.0)
        else -> String.format(Locale.US, "%.2f MB", bytes / (1024.0 * 1024.0))
    }
}
