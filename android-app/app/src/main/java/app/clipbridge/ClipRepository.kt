package app.clipbridge

import android.graphics.Bitmap
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Environment
import android.os.PersistableBundle
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Log
import androidx.core.content.FileProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.DigestInputStream
import java.security.DigestOutputStream
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

enum class SendResult { SENT, ALREADY_SYNCED, QUEUED }
enum class KeyMatch { MATCHES_OTHER_DEVICE, NO_CLIPS_YET, DIFFERENT_FROM_OTHER_DEVICE }

/** No passphrase set on this device yet. */
class NoKeyException : Exception("Set your passphrase in ClipBridge first")

/** Already at PrunePlan.MAX_PINS pinned clips. */
class PinLimitException : Exception("You can pin up to ${PrunePlan.MAX_PINS} clips. Unpin one first.")

/** A file copied into our cache, ready to encrypt and upload. [hash] is null when not needed. */
data class Staged(val file: File, val name: String, val mime: String, val hash: String?)

/** An upload big enough (5 MB+) to show progress for. */
data class Transfer(val key: Long, val name: String, val sent: Long, val total: Long) {
    val percent: Int get() = if (total <= 0) 0 else ((sent * 100) / total).toInt().coerceIn(0, 100)
}

/** One clip for the UI. [header] is null when this device can't decrypt it. */
data class ClipItem(
    val id: String, val createdTime: String, val mine: Boolean,
    val header: ClipHeader?, val size: Long, val pinned: Boolean = false,
)

class ClipRepository(
    private val ctx: Context,
    private val prefs: Prefs,
    val vault: KeyVault,
    private val drive: DriveApi,
    private val tokens: suspend (String?) -> String = { Auth.token(ctx, it) },
) {
    private val _history = MutableStateFlow<List<ClipItem>>(emptyList())
    val history: StateFlow<List<ClipItem>> = _history

    /** Clips swiped away, waiting out their few seconds of "Undo" before they are deleted. */
    private val hidden = MutableStateFlow<Set<String>>(emptySet())
    private val pendingDeletes = ConcurrentHashMap<String, Job>()

    /** What the list shows: [history] minus clips that are about to be deleted. */
    val visibleHistory: Flow<List<ClipItem>> = combine(_history, hidden) { list, gone -> list.filter { it.id !in gone } }

    private val _transfers = MutableStateFlow<List<Transfer>>(emptyList())
    val transfers: StateFlow<List<Transfer>> = _transfers

    /** One-off messages for whichever screen is open ("Couldn't delete: ..."). */
    private val _events = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val events: SharedFlow<String> = _events

    val thumbs = Thumbs(ctx)
    private val thumbLock = Mutex()

    /** First ~200 chars of text clips, by Drive id. Decrypted, in memory only. */
    val previews = ConcurrentHashMap<String, String>()
    /** What it takes to read a clip: the header, and which of our keys opened it. */
    private class Opened(val prefix: ByteArray, val header: ClipHeader, val key: ByteArray)
    private val headers = ConcurrentHashMap<String, Opened>()
    val outbox = Outbox(ctx)
    private val undecryptableNotified = ConcurrentHashMap.newKeySet<String>()

    private val pollLock = Mutex()
    private val sendLock = Mutex()
    @Volatile private var consentNotified = false

    private fun key(): ByteArray = vault.load() ?: throw NoKeyException()

    // ================================================================ auth + retry

    private suspend fun <T> withToken(block: (String) -> T): T {
        val email = prefs.email
        val token = tokens(email)
        return try {
            withContext(Dispatchers.IO) { block(token) }
        } catch (e: UnauthorizedException) {
            Auth.invalidate(ctx)
            val fresh = tokens(email)
            withContext(Dispatchers.IO) { block(fresh) }
        }
    }

    /** Retries only failures that can fix themselves (offline, busy). 3 tries: now, +2 s, +6 s. */
    private suspend fun <T> withRetry(block: suspend () -> T): T {
        var wait = 2_000L
        repeat(2) {
            try { return block() } catch (e: TransientException) {
                Log.w(TAG, "retrying after: ${e.message}")
                delay(wait); wait *= 3
            }
        }
        return block()
    }

    // ================================================================ passphrase

    /** Slow on purpose (PBKDF2, 1-2 s): makes guessing passphrases expensive. */
    suspend fun deriveKey(passphrase: String, rounds: Int = Crypto.ITERATIONS): ByteArray = withContext(Dispatchers.Default) {
        val email = prefs.email ?: throw IllegalStateException("Sign in first")
        Crypto.deriveKey(passphrase, email, rounds)
    }

    /** Compares a candidate key with what the other device has been using. */
    suspend fun checkAgainstDrive(candidate: ByteArray): KeyMatch {
        val clips = withToken { t -> drive.list(t) }.filter { it.description != null }
        if (clips.isEmpty()) return KeyMatch.NO_CLIPS_YET
        val opens = clips.take(3).any { runCatching { Crypto.openHeader(candidate, it.description) }.isSuccess }
        return if (opens) KeyMatch.MATCHES_OTHER_DEVICE else KeyMatch.DIFFERENT_FROM_OTHER_DEVICE
    }

    fun saveKey(key: ByteArray) {
        vault.save(key)
        headers.clear(); previews.clear(); undecryptableNotified.clear(); thumbs.clear()
        deleteIncoming()
        DebugLog.add("Passphrase saved")
    }

    // ================================================================ pinning

    /** Toggles a clip's pinned state. Pinned clips are excluded from the "keep the newest 10" pruning. */
    suspend fun setPinned(item: ClipItem, pinned: Boolean) {
        if (pinned) {
            val current = withToken { t -> drive.list(t, pageSize = 1000) }.count { it.pinned }
            if (current >= PrunePlan.MAX_PINS) throw PinLimitException()
        }
        withToken { t -> drive.setPinned(t, item.id, pinned) }
        DebugLog.add("Clip ${if (pinned) "pinned" else "unpinned"}")
        ActivityClock.touch()
        runCatching { refreshHistory(withPreviews = false) }
    }

    // ================================================================ sending

    /**
     * Sends text. [force] = an explicit choice (typed in the app, shared from another app): it is
     * sent even if it matches the last clip. Without it (clipboard capture), a repeat is skipped.
     * With no connection it waits in the [outbox].
     */
    suspend fun sendText(text: String, force: Boolean = false): SendResult = sendLock.withLock {
        ActivityClock.touch()
        val hash = Names.sha256Text(text)
        if (!force && hash == prefs.lastHash) return@withLock SendResult.ALREADY_SYNCED
        key() // no passphrase: say so now rather than queueing something that can't be sent
        if (outbox.isEmpty()) { // otherwise it goes behind what is waiting, so order is kept
            try {
                uploadText(text, batch = false)
                prefs.lastHash = hash
                afterUpload()
                return@withLock SendResult.SENT
            } catch (e: TransientException) {
                DebugLog.add("Waiting to send: ${e.message}")
            }
        }
        outbox.addText(text)
        prefs.lastHash = hash
        SendJobService.schedule(ctx)
        SendResult.QUEUED
    }

    /** [batch] = one of several sent together: all of them are kept for a day. */
    suspend fun sendStaged(s: Staged, force: Boolean = false, batch: Boolean = false): SendResult = sendLock.withLock {
        ActivityClock.touch()
        val kind = if (s.mime.startsWith("image/")) "image" else "file"
        try {
            if (!force && s.hash != null && s.hash == prefs.lastHash) return@withLock SendResult.ALREADY_SYNCED
            key()
            if (outbox.isEmpty()) {
                try {
                    uploadFile(s.file, s.name, s.mime, kind, batch)
                    if (s.hash != null) prefs.lastHash = s.hash
                    afterUpload()
                    return@withLock SendResult.SENT
                } catch (e: TransientException) {
                    DebugLog.add("Waiting to send: ${e.message}")
                }
            }
            outbox.add(s.file, s.name, s.mime, kind)
            if (s.hash != null) prefs.lastHash = s.hash
            SendJobService.schedule(ctx)
            SendResult.QUEUED
        } finally {
            s.file.delete() // already gone if it moved to the outbox
        }
    }

    /**
     * Sends whatever is waiting, oldest first. true = nothing is left to retry.
     */
    suspend fun flushOutbox(): Boolean {
        while (true) {
            val done = sendLock.withLock {
                val q = outbox.list().firstOrNull() ?: return true
                if (vault.load() == null) return true // signed out or no passphrase: nothing to retry
                if (System.currentTimeMillis() - q.at > Outbox.MAX_AGE_MS) {
                    outbox.remove(q)
                    Notifier.alert(ctx, "Gave up sending", "${q.label()} waited for more than 3 days.")
                    return@withLock false
                }
                try {
                    if (q.kind == "text" && q.content.length() <= SMALL_UPLOAD) uploadText(q.content.readText(Charsets.UTF_8), batch = true)
                    else uploadFile(q.content, q.name, q.mime, q.kind, batch = true)
                    outbox.remove(q)
                    afterUpload()
                    false
                } catch (e: TransientException) {
                    true
                } catch (e: NeedsConsentException) {
                    Notifier.alert(ctx, "Sign in to ClipBridge again", "Something is waiting to be sent. Tap to open the app.")
                    true
                } catch (e: PermanentException) {
                    outbox.remove(q) // retrying won't help (Drive full, too big...)
                    Notifier.alert(ctx, "Clip not sent", e.message ?: "Drive refused it")
                    false
                }
            }
            if (done) return false
        }
    }

    private fun Queued.label() = if (kind == "text") "A text clip" else name

    private suspend fun uploadText(text: String, batch: Boolean) {
        val bytes = text.toByteArray(Charsets.UTF_8)
        if (bytes.size > SMALL_UPLOAD) { // huge text: stream it like a file instead of holding copies in memory
            val f = File(stagingDir(), "${System.nanoTime()}.txt").apply { writeBytes(bytes) }
            try { uploadFile(f, "clip.txt", "text/plain", "text", batch) } finally { f.delete() }
            return
        }
        val key = key()
        val prefix = Crypto.newPrefix()
        val header = ClipHeader("clip.txt", "text/plain", "text", prefs.deviceLabel, bytes.size.toLong())
        val desc = Crypto.sealHeader(key, prefix, header)
        val cipher = Crypto.encryptBytes(key, prefix, bytes)
        val id = withRetry { withToken { t -> drive.uploadSmall(t, cipher, desc, prefs.deviceId, batch) } }
        if (id != null) previews[id] = text.take(200)
    }

    private suspend fun uploadFile(file: File, name: String, mime: String, kind: String, batch: Boolean) {
        val size = file.length()
        val transfer = if (size >= PROGRESS_MIN) Transfer(System.nanoTime(), name, 0, Crypto.cipherLength(size)) else null
        try {
            val key = key()
            val prefix = Crypto.newPrefix()
            val desc = Crypto.sealHeader(key, prefix, ClipHeader(Names.safeName(name), mime, kind, prefs.deviceLabel, size))
            transfer?.let { t -> _transfers.update { it + t }; Notifier.progress(ctx, t) }
            var lastNotified = 0L
            val progress = transfer?.let { t ->
                Progress { sent, total ->
                    val now = System.currentTimeMillis()
                    _transfers.update { list -> list.map { if (it.key == t.key) it.copy(sent = sent, total = total) else it } }
                    if (now - lastNotified >= 1_000) { lastNotified = now; Notifier.progress(ctx, t.copy(sent = sent, total = total)) }
                }
            }
            val id = withRetry { withToken { t -> drive.uploadEncryptedFile(t, file, key, prefix, desc, prefs.deviceId, progress, batch) } }
            // Our own image: make its preview now, so nobody downloads it again just to show it.
            if (id != null && kind == "image" && size <= 30_000_000L) runCatching { thumbs.store(id, file) }
        } finally {
            transfer?.let { t -> _transfers.update { list -> list.filterNot { it.key == t.key } }; Notifier.cancelProgress(ctx, t) }
        }
    }

    /** The upload already succeeded: pruning/refresh problems must not report it as failed. */
    private suspend fun afterUpload() {
        DebugLog.add("Sent a clip")
        ActivityClock.touch()
        try { withToken { t -> drive.prune(t) } } catch (e: CancellationException) { throw e } catch (_: Exception) {}
        try { refreshHistory(withPreviews = false) } catch (e: CancellationException) { throw e } catch (_: Exception) {}
    }

    /**
     * Copies a content:// Uri into our cache. Call while the Uri is still readable. [hash] only
     * matters for clipboard captures (to skip re-sending the same thing), so it is skipped otherwise.
     *
     * Only content:// is accepted: a file:// path could point at our own private files. Set
     * [fromOtherApp] for anything handed to us, so it can't point at our own file provider either.
     */
    suspend fun stage(uri: Uri, hash: Boolean = true, fromOtherApp: Boolean = false): Staged = withContext(Dispatchers.IO) {
        val ours = uri.authority?.substringAfterLast('@') == "${ctx.packageName}.files"
        if (uri.scheme != "content" || (fromOtherApp && ours)) throw PermanentException("That item can't be shared", 400)
        val cr = ctx.contentResolver
        var name = "file"
        var size = -1L
        cr.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                if (!c.isNull(0)) name = c.getString(0)
                if (!c.isNull(1)) size = c.getLong(1)
            }
        }
        ensureSpace(stagingDir(), size)
        val mime = cr.getType(uri) ?: guessMime(name)
        val out = File(stagingDir(), "${System.nanoTime()}-${Names.safeName(name)}")
        val input = cr.openInputStream(uri) ?: throw IOException("Can't read that item")
        try {
            val digest = input.use { if (hash) copyHashing(it, out) else { out.outputStream().use { o -> it.copyTo(o) }; null } }
            Staged(out, Names.safeName(name), mime, digest)
        } catch (e: Exception) {
            out.delete(); throw e
        }
    }

    // ================================================================ deleting

    /**
     * Hides a clip at once and deletes it from Drive (for every device) after [UNDO_MS], unless
     * [undoDelete] is called first. Runs in [scope] so it completes even if the screen closes.
     */
    fun deleteSoon(id: String, scope: CoroutineScope) {
        DriveApi.checkId(id)
        hidden.update { it + id }
        pendingDeletes.remove(id)?.cancel()
        val job = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            try {
                delay(UNDO_MS)
                withToken { t -> drive.delete(t, id) }
                DebugLog.add("Deleted a clip")
                ActivityClock.touch()
                previews.remove(id); headers.remove(id)
                prefs.lastHash = null // the same thing can be sent again
                incomingDir(id).deleteRecursively()
                _history.update { list -> list.filterNot { it.id == id } }
                thumbs.keepOnly(_history.value.map { it.id })
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                _events.tryEmit("Couldn't delete: ${e.message ?: "no connection"}")
            } finally {
                hidden.update { it - id }
            }
        }
        pendingDeletes[id] = job
        job.invokeOnCompletion { pendingDeletes.remove(id, job) }
        job.start()
    }

    /** true if the clip was still waiting and is now back. */
    fun undoDelete(id: String): Boolean {
        val job = pendingDeletes.remove(id) ?: return false
        job.cancel()
        hidden.update { it - id }
        return true
    }

    // ================================================================ previews

    /** The preview of an image clip, made once and cached; null for anything else. */
    suspend fun thumbnail(item: ClipItem): Bitmap? = withContext(Dispatchers.IO) {
        val h = item.header ?: return@withContext null
        if (h.kind != "image") return@withContext null
        thumbs.cached(item.id)?.let { return@withContext it }
        if (h.size > Thumbs.MAX_DOWNLOAD_FOR_PREVIEW) return@withContext null
        thumbLock.withLock {
            thumbs.cached(item.id)?.let { return@withLock it }
            val opened = headers[item.id] ?: return@withLock null
            val bytes = try {
                Crypto.decryptBytes(opened.key, opened.prefix, withToken { t -> drive.downloadBytes(t, item.id) })
            } catch (e: CancellationException) { throw e } catch (_: Exception) { return@withLock null }
            thumbs.store(item.id, bytes)
        }
    }

    // ================================================================ receiving

    /**
     * One polling round, every few seconds from [SyncService].
     *
     * Everything new from another device is handled, oldest first: every file is saved, so
     * sending five files delivers five files. Only the NEWEST text or image goes on the
     * clipboard (each would overwrite the one before); older images are saved to
     * Downloads/ClipBridge instead, and older texts simply stay in the history.
     */
    suspend fun poll() = pollLock.withLock {
        key()
        val clips = try {
            withToken { t -> drive.list(t, pageSize = LIST_PAGE_SIZE) }
        } catch (e: NeedsConsentException) {
            if (!consentNotified) {
                consentNotified = true
                Notifier.alert(ctx, "Sign in to ClipBridge again", "Google needs you to confirm access. Tap to open the app.")
            }
            throw e
        }
        if (consentNotified) { consentNotified = false; Notifier.clearAlert(ctx) }
        _history.value = visibleOf(clips).map { toItem(it) }
        deleteIncoming(keep = clips.mapTo(HashSet()) { it.id }) // clips deleted elsewhere or pruned
        if (clips.isNotEmpty()) runCatching { ActivityClock.touch(parseTime(clips.first().createdTime)) }

        val seen = prefs.seenIds
        if (seen == null) { prefs.seenIds = clips.map { it.id }; return@withLock } // first run: replay nothing
        val seenSet = seen.toHashSet()
        val fresh = clips.filter { it.id !in seenSet }
        if (fresh.isEmpty()) return@withLock

        val incoming = fresh.asReversed().filter { it.origin != prefs.deviceId }.mapNotNull { c ->
            val opened = openCached(c)
            if (opened == null) {
                DebugLog.add("Couldn't unlock an incoming clip: passphrase mismatch")
                if (undecryptableNotified.add(c.id)) Notifier.alert(ctx, "A clip couldn't be unlocked",
                    "Your devices seem to use different passphrases. Compare the key check codes in Settings.")
            }
            opened?.let { c to it }
        }
        val forClipboard = incoming.lastOrNull { (_, o) -> goesOnClipboard(o.header) }?.first?.id

        val retry = HashSet<String>()
        var failure: Exception? = null
        for ((c, opened) in incoming) {
            val h = opened.header
            if (h.kind == "text" && goesOnClipboard(h) && c.id != forClipboard) continue // a newer text replaced it
            try {
                apply(c.id, opened, notify = true, toClipboard = c.id == forClipboard)
                DebugLog.add("Received a ${h.kind} from ${h.device.ifBlank { "another device" }}")
                ActivityClock.touch()
            } catch (e: CancellationException) {
                throw e
            } catch (e: TransientException) {
                retry += c.id // offline mid-download: try this clip again next round
                DebugLog.add("Couldn't fetch an incoming clip yet: ${e.message}")
                if (failure == null) failure = e
            } catch (e: NeedsConsentException) {
                retry += c.id
                if (failure == null) failure = e
                break
            } catch (e: PermanentException) {
                if (e.code != 404) { DebugLog.add("Couldn't apply an incoming clip: ${e.message}"); if (failure == null) failure = e }
            } catch (e: Exception) {
                DebugLog.add("Rejected an incoming clip: ${e.message}") // e.g. tampered content: never retry forever
                if (failure == null) failure = e
            }
        }
        prefs.seenIds = (fresh.map { it.id } + seen).filter { it !in retry }
        failure?.let { throw it }
    }

    private fun goesOnClipboard(h: ClipHeader) =
        (h.kind == "text" && h.size <= MAX_CLIPBOARD_TEXT) || h.kind == "image"

    suspend fun applyItem(item: ClipItem) {
        key()
        val clip = withToken { t -> drive.list(t, pageSize = LIST_PAGE_SIZE) }.firstOrNull { it.id == item.id }
            ?: throw PermanentException("That clip no longer exists", 404)
        val opened = openCached(clip) ?: throw DecryptException("Can't unlock this clip")
        apply(clip.id, opened, notify = false, toClipboard = true)
    }

    private suspend fun apply(id: String, o: Opened, notify: Boolean, toClipboard: Boolean) {
        val h = o.header
        // Photos also go to the Gallery when asked, but only as they arrive (not on a later "copy").
        val gallery = notify && prefs.saveToGallery && h.kind == "image" && h.mime in GALLERY_TYPES
        when {
            h.kind == "text" && h.size <= MAX_CLIPBOARD_TEXT -> {
                val text = String(Crypto.decryptBytes(o.key, o.prefix, withToken { t -> drive.downloadBytes(t, id) }), Charsets.UTF_8)
                setClipboard(ClipData.newPlainText("ClipBridge", text))
                prefs.lastHash = Names.sha256Text(text)
                previews[id] = text.take(200)
                if (notify) Notifier.incoming(ctx, id, h.device, text.take(200), null, null, isText = true)
            }
            h.kind == "text" -> { // too big for Android's clipboard (~1 MB limit): save as a file instead
                val uri = saveToDownloads(id, o, h.copy(name = "clip-${System.currentTimeMillis()}.txt"))
                if (notify) Notifier.incoming(ctx, id, h.device,
                    "Text too long for the clipboard. Saved to Downloads/ClipBridge. Tap to open.", uri, "text/plain")
            }
            h.kind == "image" && toClipboard -> {
                // One folder per clip, so deleting the clip can delete exactly its copy.
                val dir = incomingDir(id).apply { mkdirs() }
                ensureSpace(dir, h.size)
                val dest = File(dir, Names.safeName(h.name))
                val md = MessageDigest.getInstance("SHA-256")
                try {
                    withToken { t ->
                        drive.download(t, id) { input ->
                            DigestOutputStream(dest.outputStream(), md).use { Crypto.decrypt(o.key, o.prefix, input, it) }
                        }
                    }
                } catch (e: Exception) { dir.deleteRecursively(); throw e }
                runCatching { thumbs.store(id, dest) } // the list's preview, without downloading it again
                val uri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.files", dest)
                setClipboard(ClipData.newUri(ctx.contentResolver, "ClipBridge image", uri))
                prefs.lastHash = Names.hex(md.digest())
                var saved = false
                if (gallery) saved = runCatching {
                    saveToMedia(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, "${Environment.DIRECTORY_PICTURES}/ClipBridge", h) { out ->
                        dest.inputStream().use { it.copyTo(out) }
                    }
                }.isSuccess
                if (notify) Notifier.incoming(ctx, id, h.device,
                    if (saved) "Image copied and saved to Gallery. Paste it, or tap to view." else "Image copied. Paste it, or tap to view.",
                    uri, h.mime, isText = true)
            }
            gallery -> {
                val uri = saveToMedia(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, "${Environment.DIRECTORY_PICTURES}/ClipBridge", h) { out ->
                    decryptInto(id, o, out)
                }
                Notifier.incoming(ctx, id, h.device, "${Names.safeName(h.name)} saved to Gallery. Tap to open.", uri, h.mime)
            }
            else -> { // files, and images that arrived together with a newer one
                val uri = saveToDownloads(id, o, h)
                if (notify) Notifier.incoming(ctx, id, h.device, "${Names.safeName(h.name)} saved to Downloads/ClipBridge. Tap to open.", uri, h.mime)
            }
        }
    }

    suspend fun refreshHistory(withPreviews: Boolean) {
        if (vault.load() == null) return
        val clips = visibleOf(withToken { t -> drive.list(t, pageSize = LIST_PAGE_SIZE) })
        if (withPreviews) {
            for (c in clips) {
                val o = openCached(c) ?: continue
                if (o.header.kind == "text" && o.header.size <= 64_000 && !previews.containsKey(c.id)) {
                    try {
                        val bytes = withToken { t -> drive.downloadBytes(t, c.id) }
                        previews[c.id] = String(Crypto.decryptBytes(o.key, o.prefix, bytes), Charsets.UTF_8).take(200)
                    } catch (e: CancellationException) { throw e } catch (_: Exception) {}
                }
            }
        }
        _history.value = clips.map { toItem(it) }
        withContext(Dispatchers.IO) { runCatching { thumbs.keepOnly(clips.map { it.id }) } }
    }

    /** The newest clips plus every pinned one, however far down it is. */
    private fun visibleOf(clips: List<DriveClip>) = clips.filterIndexed { i, c -> i < MAX_VISIBLE || c.pinned }

    suspend fun fetchEmail(): String? = withToken { t -> drive.email(t) }

    suspend fun deleteAllClips() {
        withToken { t -> drive.deleteAll(t) }
        previews.clear(); headers.clear(); _history.value = emptyList()
        prefs.lastHash = null
        withContext(Dispatchers.IO) { thumbs.clear(); deleteIncoming() }
    }

    /** Sign-out: forget every decrypted copy this phone holds (previews, received images, unsent files). */
    fun forgetLocalCopies() {
        pendingDeletes.values.forEach { it.cancel() }
        previews.clear(); headers.clear(); undecryptableNotified.clear(); _history.value = emptyList()
        thumbs.clear()
        deleteIncoming()
        outbox.clear()
        SendJobService.cancel(ctx)
        stagingDir().listFiles()?.forEach { it.delete() }
    }

    /** Leftovers from an upload that was interrupted (app killed, phone rebooted). */
    fun cleanupStaging() {
        val cutoff = System.currentTimeMillis() - 60 * 60 * 1000L
        stagingDir().listFiles()?.filter { it.lastModified() < cutoff }?.forEach { it.delete() }
    }

    // ================================================================ helpers

    private fun toItem(c: DriveClip) =
        ClipItem(c.id, c.createdTime, c.origin == prefs.deviceId, openCached(c)?.header, c.size, c.pinned)

    private fun parseTime(iso: String): Long =
        runCatching { java.time.Instant.parse(iso).toEpochMilli() }.getOrDefault(System.currentTimeMillis())

    private fun openCached(c: DriveClip): Opened? {
        headers[c.id]?.let { return it }
        for (key in vault.loadAll()) {
            val o = runCatching { Crypto.openHeader(key, c.description) }.getOrNull() ?: continue
            return Opened(o.first, o.second, key).also { headers[c.id] = it }
        }
        return null
    }

    private fun incomingDir(id: String) = File(File(ctx.filesDir, "incoming"), DriveApi.checkId(id))

    /** Removes decrypted copies of received images: all of them, or those whose clip is not in [keep]. */
    private fun deleteIncoming(keep: Set<String> = emptySet()) {
        File(ctx.filesDir, "incoming").listFiles()?.filter { it.name !in keep }?.forEach { it.deleteRecursively() }
    }

    private suspend fun setClipboard(clip: ClipData) = withContext(Dispatchers.Main) {
        // Hides the content from Android 13+'s on-screen "copied" preview.
        clip.description.extras = PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
        ctx.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
    }

    private suspend fun decryptInto(id: String, o: Opened, out: OutputStream) =
        withToken { t -> drive.download(t, id) { input -> Crypto.decrypt(o.key, o.prefix, input, out) } }

    private suspend fun saveToDownloads(id: String, o: Opened, h: ClipHeader): Uri =
        saveToMedia(MediaStore.Downloads.EXTERNAL_CONTENT_URI, Environment.DIRECTORY_DOWNLOADS + "/ClipBridge", h) { out ->
            decryptInto(id, o, out)
        }

    /** Creates a file in shared storage and fills it. It stays hidden until complete; a failure removes it. */
    private suspend fun saveToMedia(
        collection: Uri, folder: String, h: ClipHeader, write: suspend (OutputStream) -> Unit,
    ): Uri {
        val cr = ctx.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, Names.safeName(h.name))
            put(MediaStore.MediaColumns.MIME_TYPE, h.mime)
            put(MediaStore.MediaColumns.RELATIVE_PATH, folder)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val uri = withContext(Dispatchers.IO) { cr.insert(collection, values) }
            ?: throw IOException("Couldn't create the file")
        try {
            val out: OutputStream = cr.openOutputStream(uri) ?: throw IOException("Couldn't open the file")
            out.use { write(it) }
            withContext(Dispatchers.IO) {
                cr.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
            }
            return uri
        } catch (e: Exception) {
            withContext(Dispatchers.IO) { runCatching { cr.delete(uri, null, null) } } // never leave half a file
            throw e
        }
    }

    private fun stagingDir() = File(ctx.cacheDir, "outgoing").apply { mkdirs() }

    private fun ensureSpace(dir: File, needed: Long) {
        if (needed > 0 && dir.usableSpace < needed + 50L * 1024 * 1024) throw PermanentException("Not enough storage on this phone", 507)
    }

    companion object {
        private const val TAG = "ClipBridge"
        private const val SMALL_UPLOAD = 4 * 1024 * 1024
        /** Uploads from this size on show a progress bar (in the app and as a notification). */
        const val PROGRESS_MIN = 5L * 1024 * 1024
        /** How long a swiped-away clip can still be brought back. */
        const val UNDO_MS = 4_000L
        /** Android's clipboard goes through a ~1 MB binder buffer; stay well under it. */
        const val MAX_CLIPBOARD_TEXT = 256 * 1024L
        /** The newest 10 unpinned clips, plus up to 10 pinned ones that can be much older. */
        const val MAX_VISIBLE = DriveApi.MAX_CLIPS + PrunePlan.MAX_PINS
        private const val LIST_PAGE_SIZE = 200 // room for a big batch from another device
        private val GALLERY_TYPES = setOf("image/jpeg", "image/png", "image/gif", "image/webp", "image/heic", "image/heif", "image/bmp")

        fun copyHashing(input: InputStream, dest: File): String {
            val md = MessageDigest.getInstance("SHA-256")
            DigestInputStream(input, md).use { din -> dest.outputStream().use { din.copyTo(it) } }
            return Names.hex(md.digest())
        }

        private fun guessMime(name: String): String =
            android.webkit.MimeTypeMap.getSingleton()
                .getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"
    }
}
