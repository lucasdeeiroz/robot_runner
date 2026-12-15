package com.lucasdeeiroz.robotrunner.hardware

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import com.lucasdeeiroz.robotrunner.R
import com.lucasdeeiroz.robotrunner.ui.theme.RobotRunnerTheme

class TouchTestActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            RobotRunnerTheme {
                TouchTestScreen(onExit = { finish() })
            }
        }
    }
}

@Composable
fun TouchTestScreen(onExit: () -> Unit = {}) {
    val paths = remember { mutableStateListOf<Path>() }
    var currentPath by remember { mutableStateOf<Path?>(null) }
    var recomposeTrigger by remember { mutableIntStateOf(0) }
    val bgColor = MaterialTheme.colorScheme.surface
    val strokeColor = MaterialTheme.colorScheme.primary

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(bgColor)
    ) {
        Canvas(
            modifier = Modifier
                .fillMaxSize()
                .pointerInput(Unit) {
                    detectDragGestures(
                        onDragStart = { offset ->
                            val newPath = Path().apply { moveTo(offset.x, offset.y) }
                            currentPath = newPath
                        },
                        onDragEnd = {
                            currentPath?.let { paths.add(it) }
                            currentPath = null
                        },
                        onDragCancel = {
                            currentPath = null
                        },
                        onDrag = { change, _ ->
                            currentPath?.lineTo(change.position.x, change.position.y)
                            recomposeTrigger++
                        }
                    )
                }
        ) {
            @Suppress("UNUSED_VARIABLE")
            val dummy = recomposeTrigger

            paths.forEach { path ->
                drawPath(
                    path = path,
                    color = strokeColor,
                    style = Stroke(width = 15f, cap = StrokeCap.Round)
                )
            }
            currentPath?.let { path ->
                drawPath(
                    path = path,
                    color = strokeColor,
                    style = Stroke(width = 15f, cap = StrokeCap.Round)
                )
            }
        }

        Row(
            modifier = Modifier
                .align(Alignment.TopEnd)
                .windowInsetsPadding(WindowInsets.safeDrawing)
                .padding(12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            FilledTonalIconButton(onClick = { paths.clear(); currentPath = null }) {
                Icon(imageVector = Icons.Default.Delete, contentDescription = stringResource(id = R.string.btn_clear))
            }
            FilledTonalButton(onClick = onExit) {
                Icon(imageVector = Icons.Default.Close, contentDescription = null)
                Text(
                    text = stringResource(id = android.R.string.cancel),
                    modifier = Modifier.padding(start = 4.dp)
                )
            }
        }
    }
}
