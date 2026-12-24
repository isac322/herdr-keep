package io.github.isac322.keep.ui.sidebar

/** The least height of the list above the shelves, unless its rows need less. Not a whole number of rows, so a cut row shows that it scrolls. */
internal const val ListFloorDp = 168

/**
 * The height that open shelves can share. [space] holds the list, the shelf headers and the shelves. A list of
 * height [list] keeps all of it or, when that is too much, 35% of the space and at least [floor].
 */
internal fun shelfSpace(space: Int, headers: Int, list: Int, floor: Int): Int =
    (space - headers - minOf(list, maxOf(floor, (space * 0.35f).toInt()))).coerceAtLeast(0)

/**
 * The height of the shelf at [index] when it and the [open] ones share [space]. A shelf takes no more than its
 * content, and what it leaves goes to the longer ones. A closed shelf gets what it would have open, so that its
 * height holds while it opens and closes.
 */
internal fun shelfLimit(index: Int, contents: List<Int>, open: List<Boolean>, space: Int): Int {
    var left = space
    val sharing = contents.filterIndexed { i, _ -> i == index || open[i] }.sorted()
    sharing.forEachIndexed { i, content ->
        val share = left / (sharing.size - i)
        if (content > share) return minOf(contents[index], share)
        left -= content
    }
    return contents[index]
}
