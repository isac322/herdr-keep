package io.github.isac322.keep.ui.keybar

/** Widths use the caller's integer units: whole dp in tests, actual pixels on screen. */
internal data class KeyBarLayout(val rows: List<Row>, val overflow: List<KeyBarKey>) {
    data class Slot(val key: KeyBarKey, val width: Int)
    data class Row(val keys: List<Slot>, val moreWidth: Int? = null)

    companion object {
        const val MORE_PITCH_DP = 44

        fun fit(config: KeyBarConfig, width: Int, dpToUnits: (Int) -> Int = { it }): KeyBarLayout {
            val more = dpToUnits(MORE_PITCH_DP).coerceAtMost(width)
            val pitches = IntArray(KeyBarSize.entries.size) { dpToUnits(KeyBarSize.entries[it].pitchDp) }
            var index = 0
            val rows = List(config.rows) { row ->
                val budget = if (row == 0) width - more else width
                val start = index
                var used = 0
                while (index < config.keys.size) {
                    val pitch = pitches[config.keys[index].size.ordinal]
                    if (pitch > budget - used) break
                    used += pitch
                    index++
                }
                var boundary = 0
                var cumulative = 0
                val slots = List(index - start) { offset ->
                    val key = config.keys[start + offset]
                    cumulative += pitches[key.size.ordinal]
                    // Round boundaries, not individual keys, to fill the row exactly.
                    val end = (cumulative.toLong() * budget / used).toInt()
                    Slot(key, end - boundary).also { boundary = end }
                }
                Row(slots, more.takeIf { row == 0 })
            }
            return KeyBarLayout(rows, config.keys.subList(index, config.keys.size))
        }
    }
}
