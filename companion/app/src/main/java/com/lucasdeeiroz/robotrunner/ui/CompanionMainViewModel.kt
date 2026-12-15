package com.lucasdeeiroz.robotrunner.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.lucasdeeiroz.robotrunner.hardware.HardwareSpecsProvider
import com.lucasdeeiroz.robotrunner.model.LiveTelemetry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

class CompanionMainViewModel(application: Application) : AndroidViewModel(application) {

    private val _telemetry = MutableStateFlow(LiveTelemetry())
    val telemetry: StateFlow<LiveTelemetry> = _telemetry.asStateFlow()

    @Volatile
    private var serverRunningFlag: Boolean = false

    @Volatile
    private var activeClientsCount: Int = 0

    init {
        viewModelScope.launch(Dispatchers.IO) {
            while (true) {
                _telemetry.value = HardwareSpecsProvider.getLiveTelemetry(
                    context = getApplication(),
                    isServerRunning = serverRunningFlag,
                    activeClients = activeClientsCount
                )
                delay(2000)
            }
        }
    }

    fun updateServerStatus(isRunning: Boolean, clientsCount: Int) {
        serverRunningFlag = isRunning
        activeClientsCount = clientsCount
    }
}
