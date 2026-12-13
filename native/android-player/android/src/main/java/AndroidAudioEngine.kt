package app.bilimusic.player

import android.content.Context
import android.media.audiofx.LoudnessEnhancer
import android.os.Handler
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.audio.TeeAudioProcessor
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.extractor.mp4.FragmentedMp4Extractor

internal interface AndroidAudioEngine {
    var onStateChanged: (() -> Unit)?
    var onError: ((Int) -> Unit)?
    val state: Int
    val isPlaying: Boolean
    val currentPosition: Long
    val duration: Long
    var volume: Float
    var boostMillibels: Int
    var rate: Float

    fun coverSpectrum(): FloatArray? = null

    fun prepare(url: String)

    fun seekTo(position: Long)

    fun play()

    fun pause()

    fun release()
}

@OptIn(UnstableApi::class)
internal class ExoAudioEngine(
    context: Context,
    private val handler: Handler,
) : AndroidAudioEngine {
    private val sources =
        ProgressiveMediaSource.Factory(
            DefaultDataSource.Factory(
                context,
                DefaultHttpDataSource
                    .Factory()
                    .setConnectTimeoutMs(8000)
                    .setReadTimeoutMs(8000)
                    .setAllowCrossProtocolRedirects(true),
            ),
            DefaultExtractorsFactory().setFragmentedMp4ExtractorFlags(FragmentedMp4Extractor.FLAG_WORKAROUND_IGNORE_EDIT_LISTS),
        )
    private val spectrum = if (context.packageName == "app.bilimusic.fix") CoverSpectrum() else null
    private val renderers =
        spectrum?.let { tap ->
            object : DefaultRenderersFactory(context) {
                override fun buildAudioSink(
                    context: Context,
                    enableFloatOutput: Boolean,
                    enableAudioOutputPlaybackParams: Boolean,
                ): AudioSink =
                    DefaultAudioSink.Builder(context)
                        .setEnableFloatOutput(enableFloatOutput)
                        .setEnableAudioOutputPlaybackParameters(enableAudioOutputPlaybackParams)
                        .setAudioProcessors(arrayOf(TeeAudioProcessor(tap)))
                        .build()
            }
        } ?: DefaultRenderersFactory(context)
    private val player =
        ExoPlayer
            .Builder(context, renderers.setEnableDecoderFallback(true))
            .setLooper(handler.looper)
            .setAudioAttributes(
                AudioAttributes
                    .Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .build(),
                false,
            ).setWakeMode(C.WAKE_MODE_LOCAL)
            .build()
            .apply {
                trackSelectionParameters = trackSelectionParameters.buildUpon().setTrackTypeDisabled(C.TRACK_TYPE_VIDEO, true).build()
            }

    override var onStateChanged: (() -> Unit)? = null
    override var onError: ((Int) -> Unit)? = null
    private val dispatchState = Runnable { onStateChanged?.invoke() }
    private var targetBoostMillibels = 0
    private var enhancer: LoudnessEnhancer? = null
    private var enhancerSessionId = C.AUDIO_SESSION_ID_UNSET

    init {
        player.addListener(
            object : Player.Listener {
                override fun onEvents(
                    player: Player,
                    events: Player.Events,
                ) {
                    if (events.contains(Player.EVENT_AUDIO_SESSION_ID)) syncEnhancer()
                    if (events.containsAny(
                            Player.EVENT_PLAYBACK_STATE_CHANGED,
                            Player.EVENT_IS_PLAYING_CHANGED,
                            Player.EVENT_POSITION_DISCONTINUITY,
                            Player.EVENT_TIMELINE_CHANGED,
                        )
                    ) {
                        scheduleState()
                    }
                }

                override fun onPlayerError(error: PlaybackException) {
                    val code = error.errorCode
                    handler.post { onError?.invoke(code) }
                }
            },
        )
    }

    override fun coverSpectrum(): FloatArray? = spectrum?.read()

    override val state: Int get() = player.playbackState
    override val isPlaying: Boolean get() = player.isPlaying
    override val currentPosition: Long get() = player.currentPosition
    override val duration: Long get() = if (player.duration == C.TIME_UNSET) 0 else player.duration

    override var volume: Float
        get() = player.volume
        set(value) {
            player.volume = value
        }

    override var boostMillibels: Int
        get() = targetBoostMillibels
        set(value) {
            if (targetBoostMillibels == value) return
            targetBoostMillibels = value
            syncEnhancer()
        }

    override var rate: Float
        get() = player.playbackParameters.speed
        set(value) {
            player.playbackParameters = PlaybackParameters(value)
        }

    override fun prepare(url: String) {
        player.setMediaSource(sources.createMediaSource(MediaItem.fromUri(url)))
        player.prepare()
    }

    override fun seekTo(position: Long) {
        player.seekTo(position)
        // A seek within the current buffer can leave the player READY.
        scheduleState()
    }

    override fun play() = player.play()

    override fun pause() = player.pause()

    override fun release() {
        onStateChanged = null
        onError = null
        handler.removeCallbacks(dispatchState)
        targetBoostMillibels = 0
        releaseEnhancer()
        player.release()
    }

    private fun syncEnhancer() {
        if (targetBoostMillibels <= 0) {
            enhancer?.let { effect ->
                runCatching {
                    effect.enabled = false
                    effect.setTargetGain(0)
                }
            }
            return
        }
        val sessionId = player.audioSessionId
        if (sessionId == C.AUDIO_SESSION_ID_UNSET || sessionId == 0) return
        if (enhancerSessionId != sessionId) {
            releaseEnhancer()
            enhancer = runCatching { LoudnessEnhancer(sessionId) }.getOrNull()
            if (enhancer != null) enhancerSessionId = sessionId
        }
        enhancer?.let { effect ->
            runCatching {
                effect.setTargetGain(targetBoostMillibels)
                effect.enabled = true
            }
        }
    }

    private fun releaseEnhancer() {
        runCatching { enhancer?.release() }
        enhancer = null
        enhancerSessionId = C.AUDIO_SESSION_ID_UNSET
    }

    private fun scheduleState() {
        handler.removeCallbacks(dispatchState)
        handler.post(dispatchState)
    }
}

internal enum class AndroidAudioFailure {
    IO,
    INCOMPATIBLE,
    OTHER,
}

internal fun classifyAndroidAudioFailure(code: Int): AndroidAudioFailure =
    when (code) {
        PlaybackException.ERROR_CODE_TIMEOUT, in 2000..2999 -> AndroidAudioFailure.IO
        in 3000..4999, in 5000..5999 -> AndroidAudioFailure.INCOMPATIBLE
        else -> AndroidAudioFailure.OTHER
    }
