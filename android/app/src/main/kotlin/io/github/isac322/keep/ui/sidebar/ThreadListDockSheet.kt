package io.github.isac322.keep.ui.sidebar

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.WidthNormal
import androidx.compose.runtime.Composable
import androidx.compose.ui.res.stringResource
import io.github.isac322.keep.R
import io.github.isac322.keep.ui.ThreadSheet
import io.github.isac322.keep.ui.ThreadSheetRow

@Composable
internal fun ThreadListDockSheet(onDismiss: () -> Unit, onPin: () -> Unit, onResize: () -> Unit) {
    ThreadSheet(onDismiss, stringResource(R.string.j_thread_list)) {
        ThreadSheetRow(stringResource(R.string.j_pin_dock), Icons.Default.PushPin, action = onPin)
        ThreadSheetRow(stringResource(R.string.j_resize_again), Icons.Default.WidthNormal, action = onResize)
    }
}
