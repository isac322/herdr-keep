package io.github.isac322.keep.ui

import io.github.isac322.keep.core.machineColorIndices
import androidx.annotation.StringRes
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.isac322.keep.R
import io.github.isac322.keep.data.HubState
import io.github.isac322.keep.core.Session
import io.github.isac322.keep.data.Settings
import io.github.isac322.keep.ui.sidebar.SidebarText

@Immutable
data class MachineTag(val label: String, val color: Color)

@Composable
internal fun MachineLabel(tag: MachineTag, modifier: Modifier = Modifier) {
    Row(modifier.background(K.raised, RoundedCornerShape(4.dp)).padding(horizontal = 6.dp, vertical = 2.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(6.dp).background(tag.color, CircleShape))
        SidebarText(tag.label, K.fg, 11.sp, weight = FontWeight.Medium)
    }
}

@Stable
class MachineTags(val enabled: Boolean, private val byCore: Map<String, MachineTag>) {
    fun of(session: Session): MachineTag? = if (enabled) byCore[session.coreId] else null
}

internal data class MachineSwatch(@StringRes val label: Int, val light: Color, val dark: Color) {
    fun color(isLight: Boolean): Color = if (isLight) light else dark
}

internal val machinePalette = listOf(
    MachineSwatch(R.string.machine_color_teal, Color(0xFF007F80), Color(0xFF44C9BB)),
    MachineSwatch(R.string.machine_color_violet, Color(0xFF853BB1), Color(0xFFCE91F0)),
    MachineSwatch(R.string.machine_color_blue, Color(0xFF1D68AD), Color(0xFF71BAF4)),
    MachineSwatch(R.string.machine_color_pink, Color(0xFFAD3E83), Color(0xFFF287C4)),
    MachineSwatch(R.string.machine_color_green, Color(0xFF547923), Color(0xFF9DC96D)),
    MachineSwatch(R.string.machine_color_indigo, Color(0xFF4C54AC), Color(0xFF9B9CFC)),
)

@Composable
private fun rememberMachineNames(state: HubState): Map<String, String> =
    remember(state.view) { state.view.machineNames().associate { it.coreId to it.name } }

private fun colorIndices(coreIds: Set<String>, chosen: Map<String, Int>) =
    machineColorIndices(coreIds.toList(), chosen, machinePalette.size)

@Composable
internal fun rememberMachineColorIndices(state: HubState, settings: Settings): Map<String, Int> {
    val coreIds = rememberMachineNames(state).keys
    return remember(coreIds, settings.machineColors) { colorIndices(coreIds, settings.machineColors) }
}

@Composable
fun rememberMachineTags(state: HubState, settings: Settings): MachineTags {
    val names = rememberMachineNames(state)
    val overrides = settings.machineColors
    val isLight = K.isLight
    return remember(names, overrides, isLight) {
        val enabled = names.size > 1
        val tags = if (enabled) {
            colorIndices(names.keys, overrides).mapValues { (coreId, index) ->
                MachineTag(names.getValue(coreId), machinePalette[index].color(isLight))
            }
        } else emptyMap()
        MachineTags(enabled, tags)
    }
}
