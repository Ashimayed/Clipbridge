package app.clipbridge

import android.content.ClipboardManager
import android.content.Context
import android.net.Uri
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.File
import java.io.IOException
import java.time.Instant

/** Just enough of Drive, answering OkHttp calls without any network. */
private class FakeDrive : Interceptor {
    class Stored(val id: String, val meta: JSONObject, val data: ByteArray, val created: String)
    val files = LinkedHashMap<String, Stored>()
    var offline = false
    private var n = 0

    fun add(meta: JSONObject, data: ByteArray): String {
        val id = "fileid%08d".format(++n)
        files[id] = Stored(id, meta, data, Instant.now().minusSeconds(600).plusMillis(n.toLong()).toString())
        return id
    }

    override fun intercept(chain: Interceptor.Chain): Response {
        if (offline) throw IOException("offline")
        val req = chain.request()
        val url = req.url
        val path = url.encodedPath
        val body = Buffer().also { req.body?.writeTo(it) }.readByteArray()
        var code = 200
        var out = "{}".toByteArray()
        when {
            path.startsWith("/upload/") -> {
                // multipart/related: --b, headers, blank, JSON, --b, headers, blank, bytes, --b--
                val text = String(body, Charsets.ISO_8859_1)
                val boundary = "--" + req.body!!.contentType()!!.toString().substringAfter("boundary=")
                val parts = text.split(boundary).drop(1).dropLast(1).map { it.substringAfter("\r\n\r\n").removeSuffix("\r\n") }
                val meta = JSONObject(String(parts[0].toByteArray(Charsets.ISO_8859_1), Charsets.UTF_8))
                out = JSONObject().put("id", add(meta, parts[1].toByteArray(Charsets.ISO_8859_1))).toString().toByteArray()
            }
            path.endsWith("/files") -> {
                val list = files.values.sortedByDescending { it.created }.map {
                    JSONObject().put("id", it.id).put("size", it.data.size.toString()).put("createdTime", it.created)
                        .put("description", it.meta.optString("description")).put("appProperties", it.meta.getJSONObject("appProperties"))
                }
                out = JSONObject().put("files", JSONArray(list)).toString().toByteArray()
            }
            else -> {
                val f = files[path.substringAfterLast('/')]
                if (f == null) code = 404
                else if (req.method == "DELETE") { files.remove(f.id); code = 204; out = ByteArray(0) }
                else out = f.data
            }
        }
        return Response.Builder().request(req).protocol(Protocol.HTTP_1_1).code(code).message("x")
            .body(out.toResponseBody("application/octet-stream".toMediaType())).build()
    }
}

/** The real vault needs the Android Keystore, which the JVM doesn't have. */
private class MemoryVault(ctx: Context) : KeyVault(ctx) {
    private val keys = ArrayList<ByteArray>()
    override fun save(key: ByteArray) { keys.removeAll { it.contentEquals(key) }; keys.add(0, key.copyOf()) }
    override fun load(): ByteArray? = keys.firstOrNull()
    override fun loadAll(): List<ByteArray> = keys.toList()
    override fun clear() = keys.clear()
}

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = android.app.Application::class)
class RepositoryTest {
    private val ctx: Context = ApplicationProvider.getApplicationContext()
    private val drive = FakeDrive()
    private lateinit var prefs: Prefs
    private lateinit var vault: MemoryVault
    private lateinit var repo: ClipRepository
    private val key = ByteArray(32) { it.toByte() }

    @Before fun setUp() {
        Dispatchers.setMain(UnconfinedTestDispatcher())
        Notifier.createChannels(ctx)
        prefs = Prefs(ctx).apply { email = "tester@example.com"; seenIds = null; lastHash = null }
        vault = MemoryVault(ctx)
        repo = ClipRepository(ctx, prefs, vault, DriveApi(drive)) { "token" }
        repo.outbox.clear()
        repo.saveKey(key)
    }

    @After fun tearDown() = Dispatchers.resetMain()

    /** A clip as the other device would have uploaded it. */
    private fun fromOtherDevice(name: String, mime: String, kind: String, bytes: ByteArray, batch: Boolean = false, using: ByteArray = key): String {
        val prefix = Crypto.newPrefix()
        val header = ClipHeader(name, mime, kind, "Laptop", bytes.size.toLong())
        val meta = JSONObject().put("description", Crypto.sealHeader(using, prefix, header))
            .put("appProperties", JSONObject().put("origin", "laptop").apply { if (batch) put("batch", "1") })
        return drive.add(meta, Crypto.encryptBytes(using, prefix, bytes))
    }

    private fun clipboardText() = ctx.getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.text?.toString()
    private fun incoming(id: String) = File(File(ctx.filesDir, "incoming"), id)

    @Test fun sentTextShowsItsOwnPreview() = runBlocking {
        assertEquals(SendResult.SENT, repo.sendText("hello from the phone", force = true))
        assertEquals("hello from the phone", repo.previews[drive.files.keys.single()])
    }

    @Test fun offlineSendsWaitAndGoOutInOrder() = runBlocking {
        drive.offline = true
        assertEquals(SendResult.QUEUED, repo.sendText("first", force = true))
        assertEquals(SendResult.QUEUED, repo.sendText("second", force = true))
        assertFalse(repo.flushOutbox())
        assertEquals(2, repo.outbox.list().size)
        drive.offline = false
        assertTrue(repo.flushOutbox())
        assertTrue(repo.outbox.isEmpty())
        val sent = drive.files.values.map { String(Crypto.decryptBytes(key, Crypto.openHeader(key, it.meta.getString("description")).first, it.data)) }
        assertEquals(listOf("first", "second"), sent)
        assertTrue(drive.files.values.all { it.meta.getJSONObject("appProperties").optString("batch") == "1" })
    }

    @Test fun aBatchOfFifteenIsNotPruned() = runBlocking {
        repeat(15) { fromOtherDevice("f$it.txt", "text/plain", "file", byteArrayOf(1), batch = true) }
        repo.sendText("something newer", force = true) // pruning runs after every send
        assertEquals(16, drive.files.size)
    }

    @Test fun olderSingleClipsAreStillPruned() = runBlocking {
        repeat(15) { fromOtherDevice("f$it.txt", "text/plain", "file", byteArrayOf(1)) }
        repo.sendText("something newer", force = true)
        assertEquals(10, drive.files.size)
    }

    @Test fun incomingTextReachesTheClipboard() = runBlocking {
        repo.poll() // first run marks what is there as seen
        fromOtherDevice("clip.txt", "text/plain", "text", "from the laptop".toByteArray())
        repo.poll()
        assertEquals("from the laptop", clipboardText())
    }

    @Test fun receivedImageCopiesGoWhenTheClipDoes() = runBlocking {
        repo.poll()
        val first = fromOtherDevice("a.png", "image/png", "image", ByteArray(64) { 1 })
        repo.poll()
        assertTrue(incoming(first).isDirectory)
        drive.files.remove(first) // deleted on the other device
        repo.poll()
        assertFalse(incoming(first).exists())

        val second = fromOtherDevice("b.png", "image/png", "image", ByteArray(64) { 2 })
        repo.poll()
        assertTrue(incoming(second).isDirectory)
        repo.deleteAllClips()
        assertFalse(incoming(second).exists())
        assertNull(prefs.lastHash)
    }

    @Test fun clipsFromBeforeAPassphraseChangeStillOpen() = runBlocking {
        fromOtherDevice("old.txt", "text/plain", "file", byteArrayOf(1))
        repo.saveKey(ByteArray(32) { 9 })
        repo.refreshHistory(withPreviews = false)
        assertEquals("old.txt", repo.history.value.single().header?.name)
    }

    @Test fun onlyOtherAppsOwnContentCanBeShared() = runBlocking {
        for (bad in listOf("file:///data/data/app.clipbridge/shared_prefs/clipbridge.xml", "content://${ctx.packageName}.files/incoming/x", "content://0@${ctx.packageName}.files/incoming/x")) {
            val result = runCatching { repo.stage(Uri.parse(bad), hash = false, fromOtherApp = true) }
            assertTrue(bad, result.exceptionOrNull() is PermanentException)
        }
    }
}
