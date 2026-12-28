package app.clipbridge

/** Just what pruning needs to know about a clip. */
data class PruneItem(val id: String, val createdTime: String, val pinned: Boolean, val batch: Boolean = false)

/**
 * Which clips to delete from Drive. MUST stay identical to chrome-extension/logic.js (planPrune).
 * Keep the newest [keep] clips that are NOT pinned. Pinned clips are never deleted here, and clips
 * sent together (a "batch") are kept for [BATCH_GRACE_MS] however many there are, so the other
 * device can fetch all of them.
 */
object PrunePlan {
    const val MAX_PINS = 10
    const val BATCH_GRACE_MS = 24 * 60 * 60 * 1000L

    fun idsToDelete(items: List<PruneItem>, keep: Int, now: Long = System.currentTimeMillis()): List<String> {
        val newestFirst = items.sortedWith(compareByDescending<PruneItem> { it.createdTime }.thenBy { it.id })
        var unpinned = 0
        val out = ArrayList<String>()
        for (c in newestFirst) {
            if (c.pinned) continue
            unpinned++
            if (unpinned <= keep) continue
            if (c.batch) {
                val created = runCatching { java.time.Instant.parse(c.createdTime).toEpochMilli() }.getOrNull()
                if (created != null && now - created < BATCH_GRACE_MS) continue
            }
            out.add(c.id)
        }
        return out
    }
}
