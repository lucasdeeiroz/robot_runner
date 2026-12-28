package com.lucasdeeiroz.robotrunner.ui.pages

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.graphics.drawable.toBitmap
import com.google.gson.JsonParser
import com.lucasdeeiroz.robotrunner.R
import com.lucasdeeiroz.robotrunner.hardware.HardwareSpecsProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.net.HttpURLConnection
import java.net.URL

private const val GITHUB_REPO_URL = "https://github.com/lucasdeeiroz/robot_runner"
private const val GITHUB_RELEASES_URL = "https://github.com/lucasdeeiroz/robot_runner/releases"
private const val GITHUB_LATEST_API_URL = "https://api.github.com/repos/lucasdeeiroz/robot_runner/releases/latest"
private const val WEB_EDITION_URL = "https://lucasdeeiroz.github.io/robot_runner/"

private sealed class UpdateCheckState {
    data object Idle : UpdateCheckState()
    data object Checking : UpdateCheckState()
    data object UpToDate : UpdateCheckState()
    data class Available(val latestTag: String, val downloadUrl: String) : UpdateCheckState()
    data class Error(val message: String) : UpdateCheckState()
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AboutPage(
    isServerRunning: Boolean,
    port: Int,
    onBack: () -> Unit
) {
    val context = LocalContext.current
    val coroutineScope = rememberCoroutineScope()

    BackHandler(onBack = onBack)

    val (versionName, versionCode) = remember(context) { readAppVersion(context) }
    val appIconBitmap = remember(context) {
        try {
            context.packageManager.getApplicationIcon(context.packageName)
                .toBitmap(width = 160, height = 160)
                .asImageBitmap()
        } catch (_: Exception) {
            null
        }
    }
    val accessibilityActive = remember(context) {
        HardwareSpecsProvider.isAccessibilityServiceEnabled(context)
    }

    var updateState by remember { mutableStateOf<UpdateCheckState>(UpdateCheckState.Idle) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Text(
                        text = stringResource(id = R.string.menu_about),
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
            // 1. Hero App Identity Card
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(22.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f)
                ),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.3f))
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    if (appIconBitmap != null) {
                        Image(
                            bitmap = appIconBitmap,
                            contentDescription = stringResource(id = R.string.app_name),
                            modifier = Modifier
                                .size(72.dp)
                                .clip(RoundedCornerShape(18.dp))
                        )
                    }
                    Spacer(modifier = Modifier.height(14.dp))
                    Text(
                        text = stringResource(id = R.string.app_name),
                        fontSize = 20.sp,
                        fontWeight = FontWeight.Bold,
                        color = MaterialTheme.colorScheme.onSurface
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    Surface(
                        color = MaterialTheme.colorScheme.primaryContainer,
                        shape = RoundedCornerShape(999.dp)
                    ) {
                        Text(
                            text = stringResource(id = R.string.label_version, versionName, versionCode),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = MaterialTheme.colorScheme.onPrimaryContainer,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 4.dp)
                        )
                    }
                    Spacer(modifier = Modifier.height(10.dp))
                    Text(
                        text = stringResource(id = R.string.about_tagline),
                        fontSize = 12.sp,
                        textAlign = TextAlign.Center,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
            }

            // 2. Updates Card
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
                            imageVector = Icons.Rounded.SystemUpdate,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(18.dp)
                        )
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = stringResource(id = R.string.about_section_updates).uppercase(),
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 0.8.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    Spacer(modifier = Modifier.height(12.dp))

                    when (val state = updateState) {
                        is UpdateCheckState.Idle -> {
                            Text(
                                text = stringResource(id = R.string.about_update_idle),
                                fontSize = 12.sp,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                        is UpdateCheckState.Checking -> {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(18.dp),
                                    strokeWidth = 2.dp
                                )
                                Text(
                                    text = stringResource(id = R.string.about_update_checking),
                                    fontSize = 12.sp,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                        }
                        is UpdateCheckState.UpToDate -> {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.CheckCircle,
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.primary,
                                    modifier = Modifier.size(18.dp)
                                )
                                Text(
                                    text = stringResource(id = R.string.about_update_up_to_date),
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    color = MaterialTheme.colorScheme.onSurface
                                )
                            }
                        }
                        is UpdateCheckState.Available -> {
                            Text(
                                text = stringResource(id = R.string.about_update_available, state.latestTag),
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Bold,
                                color = MaterialTheme.colorScheme.primary
                            )
                            Spacer(modifier = Modifier.height(10.dp))
                            Button(
                                onClick = { openExternalUrl(context, state.downloadUrl) },
                                modifier = Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(12.dp)
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Download,
                                    contentDescription = null,
                                    modifier = Modifier.size(18.dp)
                                )
                                Spacer(modifier = Modifier.width(8.dp))
                                Text(text = stringResource(id = R.string.about_btn_download_apk))
                            }
                        }
                        is UpdateCheckState.Error -> {
                            Text(
                                text = stringResource(id = R.string.about_update_error, state.message),
                                fontSize = 12.sp,
                                color = MaterialTheme.colorScheme.error
                            )
                        }
                    }

                    Spacer(modifier = Modifier.height(12.dp))
                    FilledTonalButton(
                        onClick = {
                            if (updateState is UpdateCheckState.Checking) return@FilledTonalButton
                            updateState = UpdateCheckState.Checking
                            coroutineScope.launch {
                                updateState = checkLatestGithubRelease(versionName)
                            }
                        },
                        enabled = updateState !is UpdateCheckState.Checking,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(12.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Refresh,
                            contentDescription = null,
                            modifier = Modifier.size(16.dp)
                        )
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(text = stringResource(id = R.string.about_btn_check_updates))
                    }
                }
            }

            // 3. Runtime Diagnostics Card
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f)
                ),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.3f))
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Icon(
                            imageVector = Icons.Rounded.Info,
                            contentDescription = null,
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(18.dp)
                        )
                        Spacer(modifier = Modifier.width(8.dp))
                        Text(
                            text = stringResource(id = R.string.about_section_runtime).uppercase(),
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 0.8.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    Spacer(modifier = Modifier.height(4.dp))
                    AboutInfoRow(
                        label = stringResource(id = R.string.about_label_device),
                        value = "${Build.MANUFACTURER.replaceFirstChar { it.uppercaseChar() }} ${Build.MODEL}"
                    )
                    AboutInfoRow(
                        label = stringResource(id = R.string.spec_android_version),
                        value = "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})"
                    )
                    AboutInfoRow(
                        label = stringResource(id = R.string.about_label_rest_server),
                        value = if (isServerRunning) {
                            "127.0.0.1:$port"
                        } else {
                            stringResource(id = R.string.about_server_idle)
                        }
                    )
                    AboutInfoRow(
                        label = stringResource(id = R.string.settings_perm_accessibility),
                        value = stringResource(
                            id = if (accessibilityActive) R.string.settings_perm_granted else R.string.about_status_inactive
                        )
                    )
                }
            }

            // 4. Links & License Card
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(18.dp),
                colors = CardDefaults.cardColors(
                    containerColor = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.55f)
                ),
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.3f))
            ) {
                Column(modifier = Modifier.padding(vertical = 6.dp)) {
                    AboutLinkRow(
                        icon = Icons.Rounded.Code,
                        title = stringResource(id = R.string.about_link_github),
                        subtitle = "lucasdeeiroz/robot_runner",
                        onClick = { openExternalUrl(context, GITHUB_REPO_URL) }
                    )
                    HorizontalDivider(
                        modifier = Modifier.padding(horizontal = 16.dp),
                        color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f)
                    )
                    AboutLinkRow(
                        icon = Icons.Rounded.Language,
                        title = stringResource(id = R.string.about_link_web),
                        subtitle = "lucasdeeiroz.github.io/robot_runner",
                        onClick = { openExternalUrl(context, WEB_EDITION_URL) }
                    )
                    HorizontalDivider(
                        modifier = Modifier.padding(horizontal = 16.dp),
                        color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f)
                    )
                    AboutLinkRow(
                        icon = Icons.Rounded.NewReleases,
                        title = stringResource(id = R.string.about_link_releases),
                        subtitle = stringResource(id = R.string.about_license_mit),
                        onClick = { openExternalUrl(context, GITHUB_RELEASES_URL) }
                    )
                }
            }

            Spacer(modifier = Modifier.height(16.dp))
        }
    }
}

@Composable
private fun AboutInfoRow(label: String, value: String) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(
            text = label,
            fontSize = 12.sp,
            color = MaterialTheme.colorScheme.onSurfaceVariant
        )
        Text(
            text = value,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            color = MaterialTheme.colorScheme.onSurface
        )
    }
}

@Composable
private fun AboutLinkRow(
    icon: ImageVector,
    title: String,
    subtitle: String,
    onClick: () -> Unit
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween
    ) {
        Row(
            modifier = Modifier.weight(1f),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.primary,
                modifier = Modifier.size(20.dp)
            )
            Spacer(modifier = Modifier.width(12.dp))
            Column {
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
        }
        Icon(
            imageVector = Icons.AutoMirrored.Rounded.OpenInNew,
            contentDescription = null,
            tint = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.size(16.dp)
        )
    }
}

private fun readAppVersion(context: Context): Pair<String, Long> {
    return try {
        val pkgInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            context.packageManager.getPackageInfo(
                context.packageName,
                PackageManager.PackageInfoFlags.of(0)
            )
        } else {
            @Suppress("DEPRECATION")
            context.packageManager.getPackageInfo(context.packageName, 0)
        }
        val name = pkgInfo.versionName ?: "unknown"
        val code = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            pkgInfo.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            pkgInfo.versionCode.toLong()
        }
        name to code
    } catch (_: Exception) {
        "unknown" to 0L
    }
}

private fun openExternalUrl(context: Context, url: String) {
    try {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    } catch (e: Exception) {
        Toast.makeText(context, e.message ?: "Unable to open link", Toast.LENGTH_SHORT).show()
    }
}

private suspend fun checkLatestGithubRelease(currentVersionName: String): UpdateCheckState =
    withContext(Dispatchers.IO) {
        try {
            val conn = (URL(GITHUB_LATEST_API_URL).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 8_000
                readTimeout = 8_000
                setRequestProperty("Accept", "application/vnd.github+json")
                setRequestProperty("User-Agent", "RobotRunnerCompanion/$currentVersionName")
            }
            val code = conn.responseCode
            if (code !in 200..299) {
                return@withContext UpdateCheckState.Error("HTTP $code")
            }
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            val json = JsonParser.parseString(body).asJsonObject
            val latestTag = json.get("tag_name")?.asString?.trim() ?: ""
            if (latestTag.isBlank()) {
                return@withContext UpdateCheckState.Error("Empty release tag")
            }

            val normalizedLatest = latestTag.removePrefix("v")
            val normalizedCurrent = currentVersionName.removePrefix("v")
            if (normalizedLatest == normalizedCurrent) {
                return@withContext UpdateCheckState.UpToDate
            }

            // Look for companion.apk asset URL, falling back to release HTML page
            var downloadUrl = json.get("html_url")?.asString ?: GITHUB_RELEASES_URL
            val assets = json.getAsJsonArray("assets")
            if (assets != null) {
                for (el in assets) {
                    val assetObj = el.asJsonObject
                    val name = assetObj.get("name")?.asString ?: ""
                    if (name.equals("companion.apk", ignoreCase = true)) {
                        val url = assetObj.get("browser_download_url")?.asString
                        if (!url.isNullOrBlank()) {
                            downloadUrl = url
                            break
                        }
                    }
                }
            }

            if (compareVersions(normalizedLatest, normalizedCurrent) > 0) {
                UpdateCheckState.Available(latestTag = latestTag, downloadUrl = downloadUrl)
            } else {
                UpdateCheckState.UpToDate
            }
        } catch (e: Exception) {
            UpdateCheckState.Error(e.localizedMessage ?: "Network error")
        }
    }

private fun compareVersions(a: String, b: String): Int {
    fun parse(v: String): List<Int> {
        val core = v.substringBefore('-')
        val parts = core.split('.').map { it.toIntOrNull() ?: 0 }
        val suffix = v.substringAfter('-', "")
        val stageRank = when {
            suffix.isEmpty() -> 99
            suffix.startsWith("stable", ignoreCase = true) -> 70 + (suffix.filter { it.isDigit() }.toIntOrNull() ?: 0)
            suffix.startsWith("rc", ignoreCase = true) -> 50 + (suffix.filter { it.isDigit() }.toIntOrNull() ?: 0)
            suffix.startsWith("beta", ignoreCase = true) -> 30 + (suffix.filter { it.isDigit() }.toIntOrNull() ?: 0)
            else -> 10 + (suffix.filter { it.isDigit() }.toIntOrNull() ?: 0)
        }
        return listOf(
            parts.getOrElse(0) { 0 },
            parts.getOrElse(1) { 0 },
            parts.getOrElse(2) { 0 },
            stageRank
        )
    }
    val pa = parse(a)
    val pb = parse(b)
    for (i in 0 until 4) {
        if (pa[i] != pb[i]) return pa[i].compareTo(pb[i])
    }
    return 0
}
