package io.github.isac322.keep.ui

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
import io.github.isac322.keep.data.Session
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

private fun defaultMachineColorIndex(coreId: String): Int =
    Math.floorMod(coreId.hashCode(), machinePalette.size)

internal fun machineColorIndices(coreIds: Collection<String>, overrides: Map<String, Int>): Map<String, Int> = buildMap {
    // Reserve explicit choices first. Only automatic assignments probe for an unused color.
    var used = 0
    for (coreId in coreIds) {
        val index = overrides[coreId]?.takeIf { it in machinePalette.indices } ?: continue
        put(coreId, index)
        used = used or (1 shl index)
    }
    val allUsed = (1 shl machinePalette.size) - 1
    for (coreId in coreIds.sorted()) {
        if (coreId in this) continue
        var index = defaultMachineColorIndex(coreId)
        if (used != allUsed) {
            while (used and (1 shl index) != 0) index = (index + 1) % machinePalette.size
            used = used or (1 shl index)
        }
        put(coreId, index)
    }
}

@Composable
private fun rememberMachineNames(state: HubState): Map<String, String> {
    val routes = state.cores
    // Hub derives sessions from routes, but a direct connection can know its ID before Keep is ready.
    val sessions = if (routes.isEmpty()) state.sessions else emptyList()
    return remember(routes, sessions, state.machines) {
        buildMap {
            for (route in routes) put(route.coreId, route.machineName)
            for (session in sessions) put(session.coreId, session.machineName)
            // A directly connected machine shows the name the user gave it, not its host address.
            for ((entry, snap) in state.machines) {
                snap.localCoreId?.let { coreId -> entry.label.takeIf(String::isNotBlank)?.let { put(coreId, it) } }
            }
        }
    }
}

@Composable
internal fun rememberMachineColorIndices(state: HubState, settings: Settings): Map<String, Int> {
    val coreIds = rememberMachineNames(state).keys
    return remember(coreIds, settings.machineColors) { machineColorIndices(coreIds, settings.machineColors) }
}

@Composable
fun rememberMachineTags(state: HubState, settings: Settings): MachineTags {
    val names = rememberMachineNames(state)
    val overrides = settings.machineColors
    val isLight = K.isLight
    return remember(names, overrides, isLight) {
        val enabled = names.size > 1
        val tags = if (enabled) {
            machineColorIndices(names.keys, overrides).mapValues { (coreId, index) ->
                MachineTag(names.getValue(coreId), machinePalette[index].color(isLight))
            }
        } else emptyMap()
        MachineTags(enabled, tags)
    }
}
