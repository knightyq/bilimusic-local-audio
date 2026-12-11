package app.bilimusic.player

import android.content.Context
import android.content.Intent
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import app.tauri.plugin.JSObject
import org.json.JSONArray
import java.security.MessageDigest

internal class LocalAudioStorage(private val context: Context) {
    private val resolver = context.contentResolver
    private val preferences = context.getSharedPreferences("local_audio", Context.MODE_PRIVATE)
    private val projection = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE)

    private data class Entry(val uri: Uri, val name: String, val mime: String) {
        val directory get() = mime == Document.MIME_TYPE_DIR
        val audio get() = !directory && (mime.startsWith("audio/") || name.substringAfterLast('.', "").lowercase() in audioExtensions)

        fun json() = JSObject().put("uri", uri.toString()).put("name", name).put("directory", directory)
    }

    fun pickerIntent() = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)

    fun select(tree: Uri, flags: Int): JSObject {
        require(tree.scheme == "content" && DocumentsContract.isTreeUri(tree)) { "请选择音频文件夹" }
        require(flags and Intent.FLAG_GRANT_READ_URI_PERMISSION != 0) { "文件夹没有授予读取权限" }
        resolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        val root = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        val result = browse(requireNotNull(entry(root)) { "无法读取所选文件夹" })
        val roots = preferences.getStringSet("roots", emptySet()).orEmpty().toMutableSet()
        roots.add(tree.toString())
        check(preferences.edit().putStringSet("roots", roots).putString("current", root.toString()).commit()) { "无法保存所选文件夹" }
        return result
    }

    fun list(parent: String?): JSObject {
        val uri = parent ?: preferences.getString("current", null) ?: return JSObject()
        val directory = requireNotNull(entry(allowedUri(uri))) { "找不到文件夹，请重新选择" }
        return browse(directory)
    }

    fun details(selection: List<String>): JSObject {
        val selected = LinkedHashMap<String, Entry>()
        val visited = HashSet<Uri>()
        val pending = ArrayDeque<Entry>()
        selection.asReversed().mapTo(pending) { value ->
            requireNotNull(entry(allowedUri(value))) { "找不到所选文件，请刷新目录" }
        }
        while (pending.isNotEmpty()) {
            val file = pending.removeLast()
            if (file.directory && visited.add(file.uri)) {
                children(file.uri).asReversed().forEach(pending::addLast)
            } else if (file.audio) {
                val id = requireNotNull(identity(file.uri))
                selected.putIfAbsent(id, file)
                require(selected.size <= 5000) { "一次最多添加 5000 首歌曲，请分批选择" }
            }
        }
        return JSObject().put("tracks", JSONArray(selected.map { (id, file) -> metadata(id, file) }))
    }

    fun canRead(uri: Uri): Boolean = runCatching {
        if (uri.scheme != "content" || !DocumentsContract.isTreeUri(uri) || !DocumentsContract.isDocumentUri(context, uri)) return false
        val tree = DocumentsContract.buildTreeDocumentUri(requireNotNull(uri.authority), DocumentsContract.getTreeDocumentId(uri))
        val configured = preferences.getStringSet("roots", emptySet()).orEmpty()
        tree.toString() in configured && resolver.persistedUriPermissions.any { it.uri == tree && it.isReadPermission }
    }.getOrDefault(false)

    private fun allowedUri(value: String): Uri = Uri.parse(value).also {
        check(canRead(it)) { "文件夹读取权限已失效，请重新选择" }
    }

    private fun browse(directory: Entry): JSObject {
        require(directory.directory) { "请选择文件夹" }
        return JSObject().put("directory", directory.json()).put("entries", JSONArray(children(directory.uri).map { it.json() }))
    }

    private fun children(uri: Uri): List<Entry> {
        val parent = DocumentsContract.buildChildDocumentsUriUsingTree(uri, DocumentsContract.getDocumentId(uri))
        return query(parent, uri).filter { it.directory || it.audio }
            .sortedWith(compareBy<Entry> { !it.directory }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.name })
    }

    private fun entry(uri: Uri) = query(uri, uri).firstOrNull()

    private fun query(queryUri: Uri, tree: Uri): List<Entry> {
        val cursor = checkNotNull(resolver.query(queryUri, projection, null, null, null)) { "无法读取本地文件" }
        return cursor.use {
            buildList {
                while (cursor.moveToNext()) {
                    val id = cursor.getString(0) ?: continue
                    val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
                    add(Entry(uri, cursor.getString(1) ?: "未知文件", cursor.getString(2).orEmpty()))
                }
            }
        }
    }

    private fun metadata(id: String, file: Entry): JSObject {
        val reader = MediaMetadataRetriever()
        val result = JSObject().put("id", id).put("uri", file.uri.toString())
            .put("title", file.name.substringBeforeLast('.').ifBlank { file.name }.take(1000))
            .put("durationSeconds", 0)
        try {
            reader.setDataSource(context, file.uri)
            fun tag(key: Int) = reader.extractMetadata(key)?.trim()?.take(1000)?.takeIf { it.isNotEmpty() }
            tag(MediaMetadataRetriever.METADATA_KEY_TITLE)?.let { result.put("title", it) }
            tag(MediaMetadataRetriever.METADATA_KEY_ARTIST)?.let { result.put("artist", it) }
            tag(MediaMetadataRetriever.METADATA_KEY_ALBUM)?.let { result.put("album", it) }
            tag(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()?.let { result.put("durationSeconds", (it / 1000).coerceAtLeast(0)) }
        } catch (_: RuntimeException) {
            // Some decoders can play formats the system metadata reader cannot inspect.
        } finally {
            runCatching { reader.release() }
        }
        return result
    }

    companion object {
        private val audioExtensions = setOf("aac", "amr", "flac", "m4a", "mp3", "oga", "ogg", "opus", "wav")

        fun identity(uri: Uri): String? = runCatching {
            val document = requireNotNull(uri.authority) + "\u0000" + DocumentsContract.getDocumentId(uri)
            val digest = MessageDigest.getInstance("SHA-256").digest(document.toByteArray(Charsets.UTF_8))
            "local:android:" + digest.joinToString("") { "%02x".format(it) }
        }.getOrNull()
    }
}

internal fun playbackUriAllowed(context: Context, url: String, id: String, source: String?): Boolean {
    val uri = Uri.parse(url)
    if (source != "local-file") return uri.scheme == "http" && uri.host == "127.0.0.1"
    return LocalAudioStorage.identity(uri) == id && LocalAudioStorage(context).canRead(uri)
}
