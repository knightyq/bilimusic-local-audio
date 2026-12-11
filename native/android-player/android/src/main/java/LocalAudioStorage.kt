package app.bilimusic.player

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.util.Base64
import app.tauri.plugin.JSObject
import org.json.JSONArray
import java.io.ByteArrayOutputStream
import java.security.MessageDigest

internal const val LOCAL_COVER_PREFIX = "data:image/jpeg;base64,"
internal const val LOCAL_COVER_MAX_BYTES = 8192

internal class LocalAudioStorage(private val context: Context) {
    private val resolver = context.contentResolver
    private val preferences = context.getSharedPreferences("local_audio", Context.MODE_PRIVATE)
    private val projection =
        arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_LAST_MODIFIED)

    private data class Entry(
        val uri: Uri,
        val name: String,
        val mime: String,
        val modifiedAt: Long = 0,
        val parent: Uri? = null,
    ) {
        val directory get() = mime == Document.MIME_TYPE_DIR
        val audio get() = !directory && (mime.startsWith("audio/") || name.substringAfterLast('.', "").lowercase() in audioExtensions)

        fun json() =
            JSObject()
                .put("uri", uri.toString())
                .put("name", name)
                .put("directory", directory)
                .put("modifiedAt", modifiedAt)
                .put("parent", parent?.toString())
    }

    fun pickerIntent() =
        Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)

    fun select(tree: Uri, flags: Int): JSObject {
        require(tree.scheme == "content" && DocumentsContract.isTreeUri(tree)) { "请选择音频文件夹" }
        require(flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0) { "文件夹没有授予读取权限" }
        resolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        val root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        val result = browse(requireNotNull(entry(root)) { "无法读取所选文件夹" }, false)
        val roots = preferences.getStringSet("roots", emptySet()).orEmpty().toMutableSet()
        roots.add(tree.toString())
        check(preferences.edit().putStringSet("roots", roots).putString("current", root.toString()).commit()) { "无法保存所选文件夹" }
        return result
    }

    fun list(parent: String?, recursive: Boolean, filesOnly: Boolean, settingsOnly: Boolean): JSObject {
        val uri = parent ?: preferences.getString("current", null) ?: return JSObject()
        val directory = requireNotNull(entry(allowedUri(uri))) { "找不到文件夹，请重新选择" }
        if (settingsOnly) {
            require(directory.directory) { "请选择文件夹" }
            return JSObject()
                .put("directory", directory.json())
                .put("excluded", JSONArray(excludedEntries(directory.uri).map(Entry::json)))
        }
        if (filesOnly) {
            require(directory.directory) { "请选择文件夹" }
            val files = if (directory.uri in excludedPaths()) emptyList() else children(directory.uri).filter(Entry::audio)
            return JSObject().put("directory", directory.json()).put("entries", JSONArray(files.map(Entry::json)))
        }
        return browse(directory, recursive && parent == null)
    }

    fun thumbnail(value: String): JSObject {
        val uri = allowedUri(value)
        if (entry(uri)?.audio != true) return JSObject()
        return JSObject()
            .put("id", identity(uri))
            .put("coverUrl", readMetadata(uri, ::embeddedCover).orEmpty())
    }

    fun setExcluded(value: String, excluded: Boolean): JSObject {
        val root = allowedUri(requireNotNull(preferences.getString("current", null)) { "请先选择音乐文件夹" })
        val uri = allowedUri(value)
        require(uri != root && treeFor(uri) == treeFor(root)) { "请选择当前音乐目录下的子文件夹" }
        val paths = excludedPaths().map(Uri::toString).toMutableSet()
        if (excluded) {
            require(entry(uri)?.directory == true) { "找不到要排除的文件夹" }
            paths.add(value)
        } else {
            paths.remove(value)
        }
        check(preferences.edit().putStringSet("excluded", paths).commit()) { "无法保存排除设置" }
        return JSObject()
    }

    fun details(selection: List<String>, singleTrack: Boolean): JSObject {
        val selected = LinkedHashMap<String, Entry>()
        val excluded = excludedPaths()
        val lookup = HashMap<Uri, List<Entry>>()
        for (value in selection) {
            val file = requireNotNull(entry(allowedUri(value))) { "找不到所选文件，请刷新目录" }
            if (singleTrack) require(file.audio) { "请选择一个音频文件" }
            val files = if (file.directory) musicBelow(file.uri, excluded, lookup) else sequenceOf(file).filter { it.audio }
            for (audio in files) {
                val id = requireNotNull(identity(audio.uri))
                selected.putIfAbsent(id, audio)
                require(selected.size <= 5000) { "一次最多添加 5000 首歌曲，请分批选择" }
            }
        }
        return JSObject().put("tracks", JSONArray(selected.map { (id, file) -> metadata(id, file) }))
    }

    fun canRead(uri: Uri): Boolean = runCatching {
        if (uri.scheme != "content" || !DocumentsContract.isTreeUri(uri) || !DocumentsContract.isDocumentUri(context, uri)) return false
        val tree = treeFor(uri)
        val configured = preferences.getStringSet("roots", emptySet()).orEmpty()
        tree.toString() in configured && resolver.persistedUriPermissions.any { it.uri == tree && it.isReadPermission }
    }.getOrDefault(false)

    private fun treeFor(uri: Uri) =
        DocumentsContract.buildTreeDocumentUri(requireNotNull(uri.authority), DocumentsContract.getTreeDocumentId(uri))

    private fun allowedUri(value: String): Uri = Uri.parse(value).also {
        check(canRead(it)) { "文件夹读取权限已失效，请重新选择" }
    }

    private fun excludedPaths(): Set<Uri> =
        preferences.getStringSet("excluded", emptySet()).orEmpty().map(Uri::parse).toSet()

    private fun browse(directory: Entry, recursive: Boolean): JSObject {
        require(directory.directory) { "请选择文件夹" }
        val excluded = excludedPaths()
        val lookup = HashMap<Uri, List<Entry>>()
        val direct = children(directory.uri)
        lookup[directory.uri] = direct
        val entries =
            if (recursive) {
                musicBelow(directory.uri, excluded, lookup).toList()
            } else {
                direct.filter { item -> item.audio || (item.uri !in excluded && musicBelow(item.uri, excluded, lookup).any()) }
            }
        return JSObject()
            .put("directory", directory.json())
            .put("entries", JSONArray(entries.map(Entry::json)))
    }

    private fun excludedEntries(root: Uri): List<Entry> {
        val tree = treeFor(root)
        return excludedPaths().filter { runCatching { treeFor(it) == tree }.getOrDefault(false) }.map { uri ->
            runCatching { entry(uri) }.getOrNull()
                ?: Entry(uri, uri.lastPathSegment.orEmpty().substringAfterLast('/'), Document.MIME_TYPE_DIR)
        }
    }

    private fun musicBelow(
        root: Uri,
        excluded: Set<Uri>,
        lookup: MutableMap<Uri, List<Entry>>,
    ): Sequence<Entry> = sequence {
        val visited = HashSet<Uri>()
        val pending = ArrayDeque<Uri>()
        pending.addLast(root)
        while (pending.isNotEmpty()) {
            val directory = pending.removeLast()
            if (directory in excluded || !visited.add(directory)) continue
            val entries = lookup.getOrPut(directory) { runCatching { children(directory) }.getOrDefault(emptyList()) }
            for (entry in entries) {
                if (entry.audio) yield(entry)
            }
            entries.asReversed().filter { it.directory }.forEach { pending.addLast(it.uri) }
        }
    }

    private fun children(uri: Uri): List<Entry> {
        val parent = DocumentsContract.buildChildDocumentsUriUsingTree(uri, DocumentsContract.getDocumentId(uri))
        return query(parent, uri, uri).filter { it.directory || it.audio }
    }

    private fun entry(uri: Uri) = query(uri, uri, null).firstOrNull()

    private fun query(queryUri: Uri, tree: Uri, parent: Uri?): List<Entry> {
        val cursor = checkNotNull(resolver.query(queryUri, projection, null, null, null)) { "无法读取本地文件" }
        return cursor.use {
            val modified = cursor.getColumnIndex(Document.COLUMN_LAST_MODIFIED)
            buildList {
                while (cursor.moveToNext()) {
                    val id = cursor.getString(0) ?: continue
                    val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
                    val time = if (modified >= 0) cursor.getLong(modified) else 0
                    add(Entry(uri, cursor.getString(1) ?: "未知文件", cursor.getString(2).orEmpty(), time, parent))
                }
            }
        }
    }

    private fun metadata(id: String, file: Entry): JSObject {
        val result = JSObject().put("id", id).put("uri", file.uri.toString())
            .put("title", file.name.substringBeforeLast('.').ifBlank { file.name }.take(1000))
            .put("durationSeconds", 0)
            .put("coverUrl", "")
        readMetadata(file.uri) { reader ->
            fun tag(key: Int) = reader.extractMetadata(key)?.trim()?.take(1000)?.takeIf { it.isNotEmpty() }
            tag(MediaMetadataRetriever.METADATA_KEY_TITLE)?.let { result.put("title", it) }
            tag(MediaMetadataRetriever.METADATA_KEY_ARTIST)?.let { result.put("artist", it) }
            tag(MediaMetadataRetriever.METADATA_KEY_ALBUM)?.let { result.put("album", it) }
            tag(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()?.let { result.put("durationSeconds", (it / 1000).coerceAtLeast(0)) }
            embeddedCover(reader)?.let { result.put("coverUrl", it) }
        }
        return result
    }

    private inline fun <T> readMetadata(uri: Uri, read: (MediaMetadataRetriever) -> T): T? {
        val reader = MediaMetadataRetriever()
        return try {
            reader.setDataSource(context, uri)
            read(reader)
        } catch (_: RuntimeException) {
            // Some decoders can play formats the system metadata reader cannot inspect.
            null
        } finally {
            runCatching { reader.release() }
        }
    }

    private fun embeddedCover(reader: MediaMetadataRetriever) =
        runCatching { reader.embeddedPicture?.let(::coverThumbnail) }.getOrNull()

    companion object {
        private val audioExtensions = setOf("aac", "amr", "flac", "m4a", "mp3", "oga", "ogg", "opus", "wav")

        fun identity(uri: Uri): String? = runCatching {
            val document = requireNotNull(uri.authority) + "\u0000" + DocumentsContract.getDocumentId(uri)
            val digest = MessageDigest.getInstance("SHA-256").digest(document.toByteArray(Charsets.UTF_8))
            "local:android:" + digest.joinToString("") { "%02x".format(it) }
        }.getOrNull()
    }
}

private fun coverThumbnail(bytes: ByteArray): String? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    val longest = maxOf(bounds.outWidth, bounds.outHeight)
    bounds.inSampleSize = 1
    while (longest / bounds.inSampleSize > 320) bounds.inSampleSize *= 2
    bounds.inJustDecodeBounds = false
    val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds) ?: return null
    val scale = minOf(1.0, 160.0 / maxOf(decoded.width, decoded.height))
    val bitmap = Bitmap.createScaledBitmap(decoded, (decoded.width * scale).toInt().coerceAtLeast(1), (decoded.height * scale).toInt().coerceAtLeast(1), true)
    try {
        for (quality in listOf(83, 65, 45, 25)) {
            val jpeg = ByteArrayOutputStream()
            if (bitmap.compress(Bitmap.CompressFormat.JPEG, quality, jpeg) && jpeg.size() <= LOCAL_COVER_MAX_BYTES) {
                return LOCAL_COVER_PREFIX + Base64.encodeToString(jpeg.toByteArray(), Base64.NO_WRAP)
            }
        }
        return null
    } finally {
        if (bitmap !== decoded) bitmap.recycle()
        decoded.recycle()
    }
}

internal fun playbackUriAllowed(context: Context, url: String, id: String, source: String?): Boolean {
    val uri = Uri.parse(url)
    if (source != "local-file") return uri.scheme == "http" && uri.host == "127.0.0.1"
    return LocalAudioStorage.identity(uri) == id && LocalAudioStorage(context).canRead(uri)
}
