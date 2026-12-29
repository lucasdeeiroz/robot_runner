package com.lucasdeeiroz.robotrunner

import com.lucasdeeiroz.robotrunner.ui.pages.HomePage

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.IBinder
import android.text.format.Formatter
import android.util.Log
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.*
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.lucasdeeiroz.robotrunner.hardware.HardwareSpecsProvider
import com.lucasdeeiroz.robotrunner.settings.CompanionSettingsStore
import com.lucasdeeiroz.robotrunner.ui.CompanionMainViewModel
import java.io.File
import java.net.NetworkInterface
import java.util.Collections

class MainActivity : ComponentActivity() {

    companion object {
        @Volatile
        private var crashHandlerInstalled = false
    }

    private var companionService: CompanionServerService? = null
    private var isBound by mutableStateOf(false)
    private var isServerRunning by mutableStateOf(false)
    private var activeClients by mutableStateOf(0)
    private var pendingShortcutAction by mutableStateOf<String?>(null)

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            val binder = service as CompanionServerService.LocalBinder
            companionService = binder.getService().apply {
                onStatusChangedListener = {
                    updateState()
                }
            }
            isBound = true
            updateState()
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            companionService?.onStatusChangedListener = null
            companionService = null
            isBound = false
            isServerRunning = false
            activeClients = 0
        }
    }

    private fun updateState() {
        companionService?.let { s ->
            isServerRunning = s.isRunning
            activeClients = s.activeClientsCount
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        CompanionSettingsStore.init(this)

        // Log uncaught exceptions while delegating to the system default handler so fatal crashes
        // are not silently swallowed into an ANR/freeze.
        if (!crashHandlerInstalled) {
            crashHandlerInstalled = true
            val previousHandler = Thread.getDefaultUncaughtExceptionHandler()
            Thread.setDefaultUncaughtExceptionHandler { thread, throwable ->
                Log.e("CompanionCrash", "Uncaught exception on thread ${thread.name}", throwable)
                previousHandler?.uncaughtException(thread, throwable)
            }
        }

        // Bind to CompanionServerService safely without starting the HTTP server automatically
        try {
            val serviceIntent = Intent(this, CompanionServerService::class.java)
            bindService(serviceIntent, connection, Context.BIND_AUTO_CREATE)
        } catch (e: Exception) {
            Log.e("MainActivity", "Error binding service", e)
        }

        handleStartServerIntent(intent)
        handleShortcutIntent(intent)

        setContent {
            val mainViewModel: CompanionMainViewModel = viewModel()
            LaunchedEffect(isServerRunning, activeClients) {
                mainViewModel.updateServerStatus(isServerRunning, activeClients)
            }

            val telemetry by mainViewModel.telemetry.collectAsStateWithLifecycle()
            val additionalSpecs by HardwareSpecsProvider.additionalSpecsFlow.collectAsStateWithLifecycle()
            val detailedSpecs = remember(additionalSpecs) { HardwareSpecsProvider.getDetailedSpecs(this@MainActivity, additionalSpecs) }

            HomePage(
                isServerRunning = isServerRunning,
                telemetry = telemetry,
                detailedSpecs = detailedSpecs,
                ipAddress = getLocalIpAddress(),
                port = CompanionServerService.SERVER_PORT,
                onToggleServer = {
                    if (isServerRunning) {
                        try {
                            val stopIntent = Intent(this@MainActivity, CompanionServerService::class.java).apply {
                                action = CompanionServerService.ACTION_STOP_SERVER
                            }
                            startService(stopIntent)
                            companionService?.stopServer()
                        } catch (e: Exception) {
                            Log.e("MainActivity", "Error stopping service", e)
                        }
                    } else {
                        val manualTimeout = CompanionSettingsStore.settings.value.manualServerTimeoutSeconds
                        startServerInternal(manualTimeout)
                    }
                    updateState()
                },
                onLaunchDisplayTest = {
                    try {
                        val intent = Intent(this, com.lucasdeeiroz.robotrunner.hardware.DisplayTestActivity::class.java)
                        startActivity(intent)
                    } catch (e: Exception) {
                        Toast.makeText(this, "Failed to launch display test", Toast.LENGTH_SHORT).show()
                    }
                },
                shortcutAction = pendingShortcutAction,
                onShortcutConsumed = { pendingShortcutAction = null }
            )
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleStartServerIntent(intent)
        handleShortcutIntent(intent)
    }

    private fun handleShortcutIntent(intent: Intent?) {
        val action = intent?.getStringExtra("shortcut_action")
        if (!action.isNullOrBlank()) {
            pendingShortcutAction = action
        }
    }

    private fun handleStartServerIntent(intent: Intent?) {
        val shouldStart = intent?.getBooleanExtra("START_SERVER", false) == true ||
                intent?.action == CompanionServerService.ACTION_START_SERVER
        if (shouldStart) {
            // MainActivity is exported: any AUTH_TOKEN extra is deliberately ignored here.
            // Only the DUMP-protected CompanionCommandReceiver may set the session token.
            val timeout = CompanionServerService.clampIdleTimeout(
                intent.getIntExtra(
                    CompanionServerService.EXTRA_IDLE_TIMEOUT_SECONDS,
                    CompanionServerService.DEFAULT_DESKTOP_TIMEOUT_SECONDS
                )
            )
            startServerInternal(timeout)
        }
    }

    private fun startServerInternal(requestedTimeoutSeconds: Int) {
        val timeoutSeconds = CompanionServerService.clampIdleTimeout(requestedTimeoutSeconds)
        try {
            val startIntent = Intent(this, CompanionServerService::class.java).apply {
                action = CompanionServerService.ACTION_START_SERVER
                putExtra(CompanionServerService.EXTRA_IDLE_TIMEOUT_SECONDS, timeoutSeconds)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                startForegroundService(startIntent)
            } else {
                startService(startIntent)
            }
            companionService?.startServer(timeoutSeconds)
            updateState()
            Log.i("MainActivity", "Started CompanionServerService from MainActivity with timeout ${timeoutSeconds}s")
        } catch (e: Exception) {
            Log.e("MainActivity", "Failed to start server internal", e)
        }
    }

    override fun onDestroy() {
        companionService?.onStatusChangedListener = null
        if (isBound) {
            try {
                unbindService(connection)
            } catch (ignored: Exception) {}
            isBound = false
        }
        companionService = null
        super.onDestroy()
    }

    private fun getLocalIpAddress(): String {
        try {
            val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            @Suppress("DEPRECATION")
            val ipInt = wifiManager.connectionInfo.ipAddress
            if (ipInt != 0) {
                @Suppress("DEPRECATION")
                return Formatter.formatIpAddress(ipInt)
            }
            val interfaces = Collections.list(NetworkInterface.getNetworkInterfaces())
            for (intf in interfaces) {
                val addrs = Collections.list(intf.inetAddresses)
                for (addr in addrs) {
                    if (!addr.isLoopbackAddress && addr.hostAddress?.contains(':') == false) {
                        return addr.hostAddress ?: "127.0.0.1"
                    }
                }
            }
        } catch (ignored: Exception) {}
        return "127.0.0.1"
    }
}
