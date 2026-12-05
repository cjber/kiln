package com.cjber.kiln

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.LruCache
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request

private const val webLimit = 10 * 1024 * 1024
private const val maxEdge = 2048
private val thumbHeight = 220.dp

/**
 * Web images load through this client alone: it holds no credentials, so the host token never
 * leaves the host.
 */
private val webClient =
    OkHttpClient.Builder()
        .followSslRedirects(false)
        .connectTimeout(10, TimeUnit.SECONDS)
        .callTimeout(30, TimeUnit.SECONDS)
        .build()

private val cache =
    object : LruCache<String, Bitmap>((Runtime.getRuntime().maxMemory() / 8).toInt()) {
        override fun sizeOf(key: String, value: Bitmap) = value.byteCount
    }

/** The body of a public image, refused past 10 MB. */
internal fun readWeb(client: OkHttpClient, url: String): ByteArray =
    client.newCall(Request.Builder().url(url).build()).execute().use { response ->
        if (!response.isSuccessful) error("The site answered ${response.code}")
        readAtMost(response.body!!.byteStream(), webLimit).also {
            if (it.size > webLimit) error("Over 10 MB")
        }
    }

private fun decode(bytes: ByteArray): Bitmap {
    val bounds =
        BitmapFactory.Options().apply {
            inJustDecodeBounds = true
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, this)
        }
    var sample = 1
    while (maxOf(bounds.outWidth, bounds.outHeight) / sample > maxEdge) sample *= 2
    val options = BitmapFactory.Options().apply { inSampleSize = sample }
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) ?: error("Not an image")
}

private fun cacheKey(file: SharedFile, client: SessionClient) =
    if (file.via == "web") file.ref else client.fileKey(file.ref)

private fun loadImage(file: SharedFile, client: SessionClient): Bitmap {
    cache.get(cacheKey(file, client))?.let {
        return it
    }
    val bytes =
        if (file.via == "web") {
            require(file.ref.startsWith("https://")) { "Only https images load" }
            readWeb(webClient, file.ref)
        } else {
            val (code, body) = client.image(file.ref)
            if (code != 200) error(errorText(code, body.decodeToString()))
            body
        }
    return decode(bytes).also { cache.put(cacheKey(file, client), it) }
}

/** What an agent shared under a line: images as thumbnails, other files as cards to save. */
@Composable
fun SharedFiles(files: List<SharedFile>, client: SessionClient) {
    val (images, others) = files.partition { it.image }
    var open by remember { mutableStateOf<Bitmap?>(null) }
    Column(Modifier.padding(top = 6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (images.isNotEmpty())
            Row(
                Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                images.forEach { Thumbnail(it, client) { bitmap -> open = bitmap } }
            }
        others.forEach { FileCard(it, client) }
    }
    open?.let { ImageViewer(it) { open = null } }
}

@Composable
private fun Thumbnail(file: SharedFile, client: SessionClient, open: (Bitmap) -> Unit) {
    var bitmap by remember(file.ref) { mutableStateOf(cache.get(cacheKey(file, client))) }
    var failed by remember(file.ref) { mutableStateOf<String?>(null) }
    // A web image waits for a tap: loading it unasked would tell any site the agent names that
    // the line was read, and whatever the agent put in its URL.
    var asked by remember(file.ref) { mutableStateOf(file.via != "web") }
    LaunchedEffect(file.ref, asked) {
        if (bitmap != null || !asked) return@LaunchedEffect
        try {
            bitmap = withContext(Dispatchers.IO) { loadImage(file, client) }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            failed = e.message ?: "Could not load it"
        }
    }
    val shape = RoundedCornerShape(8.dp)
    val loaded = bitmap
    if (loaded != null)
        Image(
            loaded.asImageBitmap(),
            contentDescription = file.name,
            contentScale = ContentScale.Fit,
            modifier =
                Modifier.height(thumbHeight)
                    .aspectRatio(loaded.width.toFloat() / loaded.height)
                    .clip(shape)
                    .clickable { open(loaded) },
        )
    else
        Box(
            Modifier.height(thumbHeight)
                .width(thumbHeight)
                .clip(shape)
                .background(Tui.bg2)
                .clickable(enabled = !asked) { asked = true }
                .padding(10.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                failed
                    ?: if (asked) "loading ${file.name}"
                    else "Tap to load ${file.name} from ${Uri.parse(file.ref).host}",
                color = if (failed != null) Tui.red else Tui.comment,
                style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
            )
        }
}

@Composable
private fun ImageViewer(bitmap: Bitmap, close: () -> Unit) {
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    Dialog(
        onDismissRequest = close,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            Modifier.fillMaxSize()
                .background(Color.Black)
                .pointerInput(Unit) { detectTapGestures { close() } }
                .pointerInput(Unit) {
                    detectTransformGestures { _, pan, zoom, _ ->
                        scale = (scale * zoom).coerceIn(1f, 8f)
                        offset = if (scale == 1f) Offset.Zero else offset + pan
                    }
                }
        ) {
            Image(
                bitmap.asImageBitmap(),
                contentDescription = null,
                contentScale = ContentScale.Fit,
                modifier =
                    Modifier.fillMaxSize().graphicsLayer {
                        scaleX = scale
                        scaleY = scale
                        translationX = offset.x
                        translationY = offset.y
                    },
            )
        }
    }
}

@Composable
private fun FileCard(file: SharedFile, client: SessionClient) {
    val context = LocalContext.current
    var status by remember(file.ref) { mutableStateOf("") }
    var target by remember(file.ref) { mutableStateOf<Uri?>(null) }
    val pick =
        rememberLauncherForActivityResult(
            ActivityResultContracts.CreateDocument("application/octet-stream")
        ) {
            target = it
        }
    LaunchedEffect(target) {
        val uri = target ?: return@LaunchedEffect
        status = "saving"
        status =
            try {
                withContext(Dispatchers.IO) {
                    client.save(file.ref) { context.contentResolver.openOutputStream(uri) }
                } ?: "saved"
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                e.message ?: "Could not save it"
            }
        target = null
    }
    val mono = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace)
    Row(
        Modifier.fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(Tui.bg2)
            .clickable { pick.launch(file.name) }
            .padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(file.name, color = Tui.fg, style = mono, maxLines = 1, modifier = Modifier.weight(1f))
        if (status.isNotEmpty())
            Text(
                status,
                color = Tui.comment,
                style = mono,
                modifier = Modifier.padding(end = 10.dp),
            )
        Text("Save", color = Tui.orange, style = mono)
    }
}
