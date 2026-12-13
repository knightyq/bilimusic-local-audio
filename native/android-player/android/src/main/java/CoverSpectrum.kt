package app.bilimusic.player

import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.audio.TeeAudioProcessor
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.ln1p
import kotlin.math.max
import kotlin.math.sqrt

/** Samples the decoder's playback PCM without microphone or recording permission. */
@OptIn(UnstableApi::class)
internal class CoverSpectrum : TeeAudioProcessor.AudioBufferSink {
    private val frequencies = intArrayOf(55, 74, 99, 132, 176, 235, 315, 420, 560, 750, 1000, 1330, 1780, 2370, 3160, 4220)
    private val samples = FloatArray(256)
    private val window = FloatArray(samples.size) { i -> (0.5 - 0.5 * cos(2 * PI * i / (samples.size - 1))).toFloat() }
    private val coefficients = DoubleArray(frequencies.size)
    private var sampleRate = 0
    private var stride = 1
    private var frameBytes = 0
    private var offset = 0
    private var lastSampleAt = 0L
    @Volatile private var requestedUntil = 0L
    @Volatile private var latest: FloatArray? = null

    fun read(): FloatArray? {
        requestedUntil = SystemClock.elapsedRealtime() + 350L
        return latest
    }

    override fun flush(sampleRateHz: Int, channelCount: Int, encoding: Int) {
        sampleRate = sampleRateHz
        frameBytes = if (encoding == C.ENCODING_PCM_16BIT && channelCount in 1..16) channelCount * 2 else 0
        stride = max(1, sampleRateHz / 12000)
        for (i in frequencies.indices) coefficients[i] = 2 * cos(2 * PI * frequencies[i] * stride / max(1, sampleRateHz))
        offset = 0
        latest = null
    }

    override fun handleBuffer(buffer: ByteBuffer) {
        if (frameBytes == 0 || sampleRate <= 0) return
        val now = SystemClock.elapsedRealtime()
        if (now > requestedUntil) {
            offset = 0
            latest = null
            return
        }
        if (now - lastSampleAt < 32) return
        val pcm = buffer.duplicate().order(ByteOrder.LITTLE_ENDIAN)
        val strideBytes = stride * frameBytes
        var index = pcm.position()
        while (offset < samples.size && index + frameBytes <= pcm.limit()) {
            val left = pcm.getShort(index).toInt()
            val value = if (frameBytes > 2) (left + pcm.getShort(index + 2)) * 0.5f else left.toFloat()
            samples[offset] = value * window[offset] / 32768f
            offset++
            index += strideBytes
        }
        if (offset != samples.size) return
        offset = 0
        lastSampleAt = now
        latest = FloatArray(frequencies.size) { band ->
            if (frequencies[band] * 2 * stride >= sampleRate) return@FloatArray 0f
            val coefficient = coefficients[band]
            var s1 = 0.0
            var s2 = 0.0
            for (sample in samples) {
                val next = sample + coefficient * s1 - s2
                s2 = s1
                s1 = next
            }
            val power = max(0.0, s1 * s1 + s2 * s2 - coefficient * s1 * s2)
            (ln1p(sqrt(power) / samples.size * 220) / 3).toFloat().coerceIn(0f, 1f)
        }
    }
}
