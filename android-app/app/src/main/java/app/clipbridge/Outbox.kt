package app.clipbridge

import android.content.Context
import org.json.JSONObject
import java.io.File

/** Something waiting for a connection. [content] is the plain file or text, in app-private storage. */
data class Queued(val content: File, val meta: File, val name: String, val mime: String, val kind: String, val at: Long)

/**
 * Holds what couldn't be sent. Each item is a content file plus a small .json beside it; the .json
 * is written last, so a half-written item is never picked up. Encryption happens when it is sent.
 */
class Outbox(private val ctx: Context) {
    private val dir get() = File(ctx.filesDir, "outbox").apply { mkdirs() }

    fun isEmpty(): Boolean = list().isEmpty()

    /** Takes over [file] (moves it in). */
    fun add(file: File, name: String, mime: String, kind: String) {
        val content = File(dir, newStem() + ".bin")
        if (!file.renameTo(content)) { file.copyTo(content, overwrite = true); file.delete() }
        commit(content, name, mime, kind)
    }

    fun addText(text: String) {
        val content = File(dir, newStem() + ".bin")
        content.writeText(text, Charsets.UTF_8)
        commit(content, "clip.txt", "text/plain", "text")
    }

    /** Oldest first. */
    fun list(): List<Queued> = (dir.listFiles { f -> f.name.endsWith(".json") } ?: emptyArray())
        .sortedBy { it.name }
        .mapNotNull { m ->
            val content = File(m.parentFile, m.name.removeSuffix(".json") + ".bin")
            val o = runCatching { JSONObject(m.readText()) }.getOrNull()
            if (o == null || !content.exists()) { m.delete(); content.delete(); null }
            else Queued(content, m, o.optString("name"), o.optString("mime"), o.optString("kind"), o.optLong("at"))
        }

    fun remove(q: Queued) { q.meta.delete(); q.content.delete() }

    fun clear() { dir.listFiles()?.forEach { it.delete() } }

    private fun commit(content: File, name: String, mime: String, kind: String) {
        val o = JSONObject().put("name", name).put("mime", mime).put("kind", kind).put("at", System.currentTimeMillis())
        File(dir, content.name.removeSuffix(".bin") + ".json").writeText(o.toString())
        list().dropLast(MAX_ITEMS).forEach { remove(it) } // oldest make room
    }

    private var counter = 0
    @Synchronized private fun newStem() = "%013d-%04d-%d".format(java.util.Locale.ROOT, System.currentTimeMillis(), counter++ % 10_000, System.nanoTime() % 1_000_000)

    companion object {
        const val MAX_ITEMS = 50
        const val MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000L
    }
}
