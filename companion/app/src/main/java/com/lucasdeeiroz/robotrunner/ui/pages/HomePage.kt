package com.lucasdeeiroz.robotrunner.ui.pages

import coil.compose.AsyncImage
import coil.ImageLoader
import coil.decode.SvgDecoder
import coil.request.ImageRequest

import android.content.Context
import android.content.Intent
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.List
import androidx.compose.material.icons.automirrored.rounded.FormatAlignLeft
import androidx.compose.material.icons.rounded.*
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.clickable
import androidx.compose.material.icons.filled.AccountCircle
import androidx.compose.material3.*
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.runtime.*
import com.lucasdeeiroz.robotrunner.ui.components.tabs.home.HomeSubTab
import com.lucasdeeiroz.robotrunner.ui.components.tabs.home.ConnectSubTab
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lucasdeeiroz.robotrunner.R
import com.lucasdeeiroz.robotrunner.ui.components.tabs.toolbox.AppsSubTab
import com.lucasdeeiroz.robotrunner.ui.components.tabs.run.TestsSubTab
import com.lucasdeeiroz.robotrunner.ui.components.tabs.run.InspectorSubTab
import com.lucasdeeiroz.robotrunner.ui.components.tabs.run.ExplorerSubTab
import com.lucasdeeiroz.robotrunner.ui.components.tabs.toolbox.LogcatSubTab
import com.lucasdeeiroz.robotrunner.model.HardwareSpecCategory
import com.lucasdeeiroz.robotrunner.model.LiveTelemetry
import com.lucasdeeiroz.robotrunner.ui.components.tabs.home.ConnectSubTab
import com.lucasdeeiroz.robotrunner.ui.components.tabs.toolbox.PerformanceSubTab
import com.lucasdeeiroz.robotrunner.ui.components.tabs.toolbox.CommandsSubTab
import com.lucasdeeiroz.robotrunner.ui.components.tabs.toolbox.StopwatchSubTab
import com.lucasdeeiroz.robotrunner.ui.components.tabs.toolbox.CheckupSubTab
import kotlinx.coroutines.launch
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.draw.clip
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ScrollableTabRow
import androidx.compose.material3.TabRowDefaults
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.PlayArrow

import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Build
import com.lucasdeeiroz.robotrunner.settings.CompanionSettingsStore
import com.lucasdeeiroz.robotrunner.settings.ThemeMode
import com.lucasdeeiroz.robotrunner.ui.theme.RobotRunnerTheme
import com.lucasdeeiroz.robotrunner.ui.components.glassmorphicBackground


@Composable
fun HomePage(
    isServerRunning: Boolean,
    telemetry: LiveTelemetry,
    detailedSpecs: List<HardwareSpecCategory>,
    ipAddress: String,
    port: Int,
    onToggleServer: () -> Unit,
    onLaunchDisplayTest: () -> Unit,
    shortcutAction: String? = null,
    onShortcutConsumed: () -> Unit = {}
) {
    var currentSection by remember { mutableIntStateOf(0) } // 0: Home, 1: Run, 2: Toolbox
    var subTabHome by remember { mutableIntStateOf(0) } // 0: Dashboard, 1: Connect
    var subTabRun by remember { mutableIntStateOf(0) } // 0: BDD, 1: Inspector, 2: Explorer
    var subTabToolbox by remember { mutableIntStateOf(0) } // 0: Logcat, 1: Perf, 2: Stopwatch, 3: Shell, 4: Apps, 5: Checkup
    var activeOverlayPage by remember { mutableStateOf<String?>(null) } // null, "settings", "about"
    
    var profileMenuExpanded by remember { mutableStateOf(false) }

    val context = LocalContext.current

    val themeState by com.lucasdeeiroz.robotrunner.sync.ThemeSyncManager.themeState.collectAsStateWithLifecycle()
    val companionSettings by CompanionSettingsStore.settings.collectAsStateWithLifecycle()

    LaunchedEffect(shortcutAction) {
        when (shortcutAction) {
            "hardware_checkup" -> {
                activeOverlayPage = null
                currentSection = 2
                subTabToolbox = 5
                onShortcutConsumed()
            }
            "ui_inspector" -> {
                activeOverlayPage = null
                currentSection = 1
                subTabRun = 1
                onShortcutConsumed()
            }
            "connect_server" -> {
                activeOverlayPage = null
                currentSection = 0
                subTabHome = 1
                onShortcutConsumed()
            }
        }
    }

    LaunchedEffect(Unit) {
        com.lucasdeeiroz.robotrunner.stopwatch.ScannerStopwatchEngine.navigateToScannerFlow.collect {
            activeOverlayPage = null
            currentSection = 2
            subTabToolbox = 2
        }
    }

    BackHandler(
        enabled = activeOverlayPage == null && (currentSection != 0 || subTabHome != 0 || subTabRun != 0 || subTabToolbox != 0)
    ) {
        when (currentSection) {
            0 -> if (subTabHome != 0) subTabHome = 0
            1 -> if (subTabRun != 0) subTabRun = 0 else currentSection = 0
            2 -> if (subTabToolbox != 0) subTabToolbox = 0 else currentSection = 0
            else -> currentSection = 0
        }
    }

    val useDesktopOverride = companionSettings.syncDesktopTheme && themeState.isDesktopSynced
    val resolvedDarkTheme = if (useDesktopOverride) {
        themeState.theme == "dark"
    } else {
        when (companionSettings.themeMode) {
            ThemeMode.SYSTEM -> isSystemInDarkTheme()
            ThemeMode.LIGHT -> false
            ThemeMode.DARK -> true
        }
    }

    val primaryColorVal: Color? = if (useDesktopOverride && !themeState.primaryColor.isNullOrBlank()) {
        try {
            when (themeState.primaryColor!!.lowercase()) {
                "blue" -> Color(0xFF4338CA)
                "red" -> Color(0xFFE11D48)
                "green" -> Color(0xFF059669)
                "purple" -> Color(0xFF7C3AED)
                "orange" -> Color(0xFFD97706)
                "cyan" -> Color(0xFF0D9488)
                "pink" -> Color(0xFFBE123C)
                else -> Color(android.graphics.Color.parseColor(themeState.primaryColor))
            }
        } catch (_: Exception) {
            null
        }
    } else {
        null
    }

    RobotRunnerTheme(
        darkTheme = resolvedDarkTheme,
        dynamicPrimaryColor = primaryColorVal,
        useDynamicColor = companionSettings.useDynamicColor
    ) {
        when (activeOverlayPage) {
            "settings" -> {
                SettingsPage(onBack = { activeOverlayPage = null })
                return@RobotRunnerTheme
            }
            "about" -> {
                AboutPage(
                    isServerRunning = isServerRunning,
                    port = port,
                    onBack = { activeOverlayPage = null }
                )
                return@RobotRunnerTheme
            }
        }

        val colorScheme = MaterialTheme.colorScheme
        Scaffold(
            contentWindowInsets = WindowInsets.safeDrawing,
            bottomBar = {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 8.dp)
                        .windowInsetsPadding(WindowInsets.navigationBars),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    when (currentSection) {
                        0 -> {
                            PillTabBar(
                                tabs = listOf(
                                    PillTabItem(stringResource(id = R.string.tab_dashboard), Icons.Rounded.Dashboard),
                                    PillTabItem(stringResource(id = R.string.tab_connect), Icons.Rounded.Wifi)
                                ),
                                selectedIndex = subTabHome,
                                onTabSelected = { subTabHome = it }
                            )
                        }
                        1 -> {
                            PillTabBar(
                                tabs = listOf(
                                    PillTabItem(stringResource(id = R.string.tab_bdd_runner), Icons.Rounded.PlayArrow),
                                    PillTabItem(stringResource(id = R.string.tab_ui_inspector), Icons.Rounded.Search),
                                    PillTabItem(stringResource(id = R.string.tab_explorer), Icons.Rounded.Explore)
                                ),
                                selectedIndex = subTabRun,
                                onTabSelected = { subTabRun = it }
                            )
                        }
                        2 -> {
                            PillTabBar(
                                tabs = listOf(
                                    PillTabItem(stringResource(id = R.string.tab_logcat), Icons.AutoMirrored.Rounded.FormatAlignLeft),
                                    PillTabItem(stringResource(id = R.string.tab_performance), Icons.Rounded.Speed),
                                    PillTabItem(stringResource(id = R.string.tab_stopwatch), Icons.Rounded.Timer),
                                    PillTabItem(stringResource(id = R.string.tab_shell), Icons.Rounded.Terminal),
                                    PillTabItem(stringResource(id = R.string.tab_apps), Icons.Rounded.Apps),
                                    PillTabItem(stringResource(id = R.string.tab_checkup), Icons.Rounded.Memory)
                                ),
                                selectedIndex = subTabToolbox,
                                onTabSelected = { subTabToolbox = it }
                            )
                        }
                    }
                }
            },
            topBar = {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colorScheme.surface)
                        .windowInsetsPadding(WindowInsets.statusBars)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            if (!themeState.logoBase64.isNullOrEmpty()) {
                                val imageLoader = remember(context) {
                                    ImageLoader.Builder(context)
                                        .components { add(SvgDecoder.Factory()) }
                                        .build()
                                }
                                    
                                val logoBytes = remember(themeState.logoBase64) {
                                    try {
                                        android.util.Base64.decode(themeState.logoBase64, android.util.Base64.DEFAULT)
                                    } catch (e: Exception) { null }
                                }

                                if (logoBytes != null) {
                                    AsyncImage(
                                        model = logoBytes,
                                        contentDescription = stringResource(id = R.string.desc_logo),
                                        imageLoader = imageLoader,
                                        modifier = Modifier.height(28.dp)
                                    )
                                }
                            } else {
                                Text(
                                    text = stringResource(id = R.string.app_name),
                                    fontSize = 18.sp,
                                    fontWeight = FontWeight.Bold,
                                    color = colorScheme.onSurface
                                )
                            }
                        }

                        Box {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                modifier = Modifier
                                    .background(colorScheme.surfaceVariant, RoundedCornerShape(16.dp))
                                    .clip(RoundedCornerShape(16.dp))
                                    .clickable { profileMenuExpanded = true }
                                    .padding(horizontal = 8.dp, vertical = 4.dp)
                            ) {
                                if (!themeState.userPhotoBase64.isNullOrEmpty()) {
                                    AsyncImage(
                                        model = themeState.userPhotoBase64,
                                        contentDescription = stringResource(id = R.string.desc_user_avatar),
                                        modifier = Modifier
                                            .size(24.dp)
                                            .clip(CircleShape)
                                    )
                                } else {
                                    androidx.compose.material3.Icon(
                                        imageVector = Icons.Default.AccountCircle,
                                        contentDescription = stringResource(id = R.string.desc_user_avatar),
                                        modifier = Modifier.size(24.dp),
                                        tint = colorScheme.onSurfaceVariant
                                    )
                                }
                            }
                            
                            MaterialTheme(
                                shapes = MaterialTheme.shapes.copy(extraSmall = RoundedCornerShape(16.dp))
                            ) {
                                DropdownMenu(
                                    expanded = profileMenuExpanded,
                                    onDismissRequest = { profileMenuExpanded = false },
                                    modifier = Modifier.background(colorScheme.surface)
                                ) {
                                    DropdownMenuItem(
                                    text = { Text(stringResource(id = R.string.menu_settings), color = colorScheme.onSurface) },
                                    leadingIcon = { 
                                        androidx.compose.material3.Icon(
                                            imageVector = Icons.Default.Settings,
                                            contentDescription = null,
                                            tint = colorScheme.onSurfaceVariant
                                        )
                                    },
                                    onClick = {
                                        profileMenuExpanded = false
                                        activeOverlayPage = "settings"
                                    }
                                )
                                DropdownMenuItem(
                                    text = { Text(stringResource(id = R.string.menu_about), color = colorScheme.onSurface) },
                                    leadingIcon = { 
                                        androidx.compose.material3.Icon(
                                            imageVector = Icons.Default.Info,
                                            contentDescription = null,
                                            tint = colorScheme.onSurfaceVariant
                                        )
                                    },
                                    onClick = {
                                        profileMenuExpanded = false
                                        activeOverlayPage = "about"
                                    }
                                )
                            }
                        }
                    }
                }
                    
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 4.dp, horizontal = 16.dp)
                            .clip(RoundedCornerShape(16.dp))
                            .background(colorScheme.surface),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        val tabs = listOf(
                            stringResource(id = R.string.tab_main_home) to Icons.Rounded.Home,
                            stringResource(id = R.string.tab_main_run) to Icons.Rounded.PlayArrow,
                            stringResource(id = R.string.tab_main_tests) to Icons.AutoMirrored.Rounded.List
                        )
                        tabs.forEachIndexed { index, (label, icon) ->
                            val isSelected = currentSection == index
                            Box(
                                modifier = Modifier
                                    .weight(if (isSelected) 1.6f else 1f)
                                    .heightIn(min = 48.dp)
                                    .clip(RoundedCornerShape(16.dp))
                                    .background(if (isSelected) MaterialTheme.colorScheme.primary.copy(alpha = 0.15f) else Color.Transparent)
                                    .clickable { currentSection = index }
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                contentAlignment = Alignment.Center
                            ) {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    androidx.compose.material3.Icon(
                                        imageVector = icon,
                                        contentDescription = label,
                                        tint = if (isSelected) MaterialTheme.colorScheme.primary else colorScheme.onSurfaceVariant,
                                        modifier = Modifier.size(18.dp)
                                    )
                                    AnimatedVisibility(visible = isSelected) {
                                        Row(verticalAlignment = Alignment.CenterVertically) {
                                            Spacer(modifier = Modifier.width(6.dp))
                                            Text(
                                                label,
                                                fontSize = 13.sp,
                                                fontWeight = FontWeight.Bold,
                                                color = MaterialTheme.colorScheme.primary,
                                                maxLines = 1,
                                                softWrap = false
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        ) { paddingValues ->
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(
                        top = paddingValues.calculateTopPadding(),
                        bottom = 0.dp
                    )
                    .background(MaterialTheme.colorScheme.surface)
            ) {


                // Active Sub-Tab View Content
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 16.dp, vertical = 12.dp)
                ) {
                    when (currentSection) {
                        0 -> when (subTabHome) {
                            0 -> HomeSubTab(
                                isServerRunning = isServerRunning,
                                telemetry = telemetry,
                                ipAddress = ipAddress,
                                port = port,
                                onToggleServer = onToggleServer,
                                context = context
                            )
                            
                            1 -> ConnectSubTab(
                                ipAddress = ipAddress,
                                port = port,
                                isServerRunning = telemetry.isServerRunning,
                                activeClients = telemetry.activeClientsCount,
                                onToggleServer = onToggleServer
                            )
                        }
                        1 -> when (subTabRun) {
                            0 -> TestsSubTab()
                            1 -> InspectorSubTab()
                            2 -> ExplorerSubTab()
                            else -> TestsSubTab()
                        }
                        2 -> when (subTabToolbox) {
                            0 -> LogcatSubTab()
                            1 -> PerformanceSubTab()
                            2 -> StopwatchSubTab()
                            3 -> CommandsSubTab()
                            4 -> AppsSubTab()
                            5 -> CheckupSubTab(
                                detailedSpecs = detailedSpecs,
                                onLaunchDisplayTest = onLaunchDisplayTest
                            )
                            else -> LogcatSubTab()
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun GaugeCard(
    title: String,
    value: String,
    subtitle: String,
    color: Color,
    modifier: Modifier = Modifier
) {
    Card(
        modifier = modifier,
        shape = RoundedCornerShape(16.dp),
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceVariant)
    ) {
        Column(modifier = Modifier.padding(14.dp)) {
            Text(text = title, fontSize = 11.sp, color = MaterialTheme.colorScheme.onSurfaceVariant, fontWeight = FontWeight.SemiBold)
            Spacer(modifier = Modifier.height(4.dp))
            Text(text = value, fontSize = 20.sp, color = color, fontWeight = FontWeight.Bold)
            Spacer(modifier = Modifier.height(2.dp))
            Text(text = subtitle, fontSize = 10.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}



data class PillTabItem(val label: String, val icon: androidx.compose.ui.graphics.vector.ImageVector)

@Composable
fun PillTabBar(
    tabs: List<PillTabItem>,
    selectedIndex: Int,
    onTabSelected: (Int) -> Unit
) {
    val colorScheme = MaterialTheme.colorScheme
    val primaryColorVal = MaterialTheme.colorScheme.primary // match active theme primary color

    Row(
        modifier = Modifier
            .background(colorScheme.surfaceContainerHigh, RoundedCornerShape(16.dp))
            .border(1.dp, colorScheme.outlineVariant.copy(alpha = 0.45f), RoundedCornerShape(16.dp))
            .clip(RoundedCornerShape(16.dp))
            .padding(4.dp)
            .horizontalScroll(androidx.compose.foundation.rememberScrollState()),
        horizontalArrangement = androidx.compose.foundation.layout.Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically
    ) {
        tabs.forEachIndexed { index, tabItem ->
            Tab(
                selected = selectedIndex == index,
                onClick = { onTabSelected(index) },
                modifier = Modifier
                    .padding(horizontal = 4.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(if (selectedIndex == index) MaterialTheme.colorScheme.primary.copy(alpha = 0.15f) else Color.Transparent),
                text = {
                    Row(
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(
                            imageVector = tabItem.icon,
                            contentDescription = tabItem.label,
                            modifier = Modifier.size(18.dp)
                        )
                        AnimatedVisibility(visible = selectedIndex == index) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Spacer(modifier = Modifier.width(5.dp))
                                Text(
                                    text = tabItem.label,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Bold,
                                    maxLines = 1
                                )
                            }
                        }
                    }
                },
                selectedContentColor = MaterialTheme.colorScheme.primary,
                unselectedContentColor = colorScheme.onSurfaceVariant
            )
        }
    }
}
