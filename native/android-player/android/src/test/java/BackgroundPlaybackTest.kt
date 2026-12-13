package app.bilimusic.player

import android.app.Activity
import android.app.Notification
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.media.AudioManager
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Handler
import android.os.SystemClock
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.WindowManager
import android.widget.LinearLayout
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import app.tauri.plugin.Invoke
import com.fasterxml.jackson.databind.ObjectMapper
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.RealObject
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowMediaSession
import org.robolectric.shadows.ShadowService
import org.robolectric.shadows.ShadowSettings
import org.robolectric.shadows.ShadowWindowManagerImpl
import org.robolectric.util.ReflectionHelpers.ClassParameter
import java.io.File
import java.util.concurrent.atomic.AtomicLong
import androidx.media3.session.MediaSession as Media3Session

@Implements(Service::class)
class DetachedForegroundServiceShadow : ShadowService() {
    @Implementation
    override fun stopForeground(flags: Int) {
        // Android cannot remove a notification through Service once DETACH drops the association.
        if (flags == Service.STOP_FOREGROUND_REMOVE && !isLastForegroundNotificationAttached) return
        super.stopForeground(flags)
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [28, 35], manifest = Config.NONE, shadows = [RecordingMediaSessionShadow::class, DetachedForegroundServiceShadow::class])
class BackgroundPlaybackTest {
    companion object {
        private val mixRevision = AtomicLong()
    }

    private lateinit var service: PlaybackService
    private lateinit var profile: File
    private val requests = mutableListOf<Pair<Long, JSONObject>>()
    private val lyricRequests = mutableListOf<Pair<Long, JSONObject>>()
    private val checkpointRequests = mutableListOf<Pair<Long, JSONObject>>()
    private val sources = mutableMapOf<String, Long>()
    private val url = "http://127.0.0.1:1234/token/test"

    private fun track(id: String) =
        JSONObject()
            .put("id", id)
            .put("title", "song $id")
            .put("album", "album $id")
            .put("durationSeconds", 120)
            .put(
                "source",
                JSONObject()
                    .put("provider", "bilibili")
                    .put("bvid", "BV123")
                    .put("cid", id.toInt())
                    .put("page", id.toInt()),
            )

    private fun field(name: String): Any? =
        PlaybackService::class.java
            .getDeclaredField(name)
            .apply { isAccessible = true }
            .get(service)

    private fun player() = field("player") as TestAudioEngine

    private fun session() = field("session") as Media3Session

    private fun mediaSession() = checkNotNull(RecordingMediaSessionShadow.active)

    private fun idle() {
        shadowOf(android.os.Looper.getMainLooper()).idle()
    }

    private fun load(
        artist: String = "",
        source: String? = null,
    ) {
        service.onStartCommand(
            Intent(service, PlaybackService::class.java)
                .setAction("load")
                .putExtra("id", "1")
                .putExtra("url", url)
                .putExtra("title", "song 1")
                .putExtra("artist", artist)
                .putExtra("playbackSource", source),
            0,
            1,
        )
        idle()
        assertEquals("playing", service.snapshot().getString("status"))
    }

    private fun reply(
        request: Pair<Long, JSONObject>,
        source: String? = null,
    ) {
        service.resolved(
            request.first,
            JSONObject()
                .put("url", url)
                .put("source", source)
                .put("track", request.second.getJSONObject("track"))
                .put("position", request.second.optDouble("position", 0.0)),
        )
        idle()
    }

    @Before fun setup() {
        RecordingMediaSessionShadow.active = null
        profile = File.createTempFile("bilimusic-native-profile", ".txt").apply { writeText("account") }
        PlaybackService.profilePath = profile.path
        PlaybackService.listener = null
        PlaybackService.queueData =
            JSONObject()
                .put("tracks", JSONArray(listOf(track("1"), track("2"), track("3"))))
                .put("repeatMode", "off")
                .toString()
        PlaybackService.resolveListener = { request, payload ->
            val destination =
                when (payload.optString("kind")) {
                    "lyrics" -> lyricRequests
                    "resume-checkpoint" -> checkpointRequests
                    else -> requests
                }
            destination.add(request to payload)
        }
        PlaybackService.audioEngineFactory = { _, handler -> TestAudioEngine(handler, sources) }
        service = Robolectric.buildService(PlaybackService::class.java).create().get()
    }

    @After fun cleanup() {
        PlaybackService.instance?.onDestroy()
        PlaybackService.configureMixWithOthersPreference(false, mixRevision.incrementAndGet())
        profile.delete()
        PlaybackService.audioEngineFactory = null
        PlaybackService.listener = null
        PlaybackService.resolveListener = null
        PlaybackService.listeningListener = null
        PlaybackService.controllerListener = null
        PlaybackService.queueData = null
        PlaybackService.profilePath = null
    }

    @Test fun stoppingPausedPlaybackRemovesTheDetachedNotificationWithoutRepublishingIt() {
        load()
        service.control("pause")
        val manager = service.getSystemService(NotificationManager::class.java)
        assertFalse(shadowOf(service).isLastForegroundNotificationAttached)
        assertEquals(1001, manager.activeNotifications.single().id)

        service.control("stop")
        idle()
        assertTrue("A queued playback update must not leave a notification after stop", manager.activeNotifications.isEmpty())
        service.onDestroy()
        idle()

        assertTrue("Stopping playback must clear the detached notification", manager.activeNotifications.isEmpty())
    }

    @Test fun widgetFavoriteTracksTheLiveQueueAndRejectsStalePlaybackSessions() {
        fun mirror(
            version: Long,
            firstLiked: Boolean,
            secondLiked: Boolean,
            account: String = "account-session",
        ) {
            service.updateQueue(
                JSONObject()
                    .put("version", version)
                    .put("accountSession", account)
                    .put("tracks", JSONArray(listOf(track("1").put("liked", firstLiked), track("2").put("liked", secondLiked))))
                    .put("repeatMode", "off")
                    .toString(),
            )
        }

        fun playbackSession(): String {
            val state = service.snapshot()
            return "${state.getString("engineInstanceId")}:${state.getString("sessionId")}"
        }

        mirror(2, firstLiked = false, secondLiked = true)
        load()
        val firstSession = playbackSession()
        assertEquals(false, field("liked"))
        service.control("next")
        reply(requests.last())
        assertEquals("2", service.snapshot().getString("id"))
        assertEquals(true, field("liked"))

        mirror(3, firstLiked = true, secondLiked = true)
        mirror(4, firstLiked = false, secondLiked = true)
        mirror(3, firstLiked = true, secondLiked = false)
        service.control("liked", 0.0)
        service.control("liked", 0.0, expectedId = "2", expectedSession = firstSession)
        assertEquals(true, field("liked"))

        load()
        assertNotEquals(firstSession, playbackSession())
        service.control("liked", 1.0, expectedId = "1", expectedSession = firstSession)
        assertEquals(false, field("liked"))
        mirror(5, firstLiked = true, secondLiked = true, account = "new-account-session")
        service.control("liked", 1.0, expectedId = "1", expectedSession = playbackSession())
        assertEquals(false, field("liked"))
    }

    @Test fun removingActivityTaskWhilePausedStopsTheServiceAndClearsTheDetachedNotification() {
        load()
        service.control("seek", 25.0)
        idle()
        service.control("pause")
        idle()
        val manager = service.getSystemService(NotificationManager::class.java)
        assertEquals(1001, manager.activeNotifications.single().id)

        service.onTaskRemoved(null)
        val stopped = shadowOf(service).isStoppedBySelf
        if (stopped) service.onDestroy()
        idle()

        assertTrue("Removing a paused task must stop the started service", stopped)
        assertTrue(manager.activeNotifications.isEmpty())
        assertNull(PlaybackService.instance)
    }

    @Test fun rejectedMediaButtonStartClearsItsTemporaryForegroundNotification() {
        val start = mediaKeyIntent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PLAY))
        val manager = service.getSystemService(NotificationManager::class.java)
        assertTrue(manager.activeNotifications.isEmpty())

        assertEquals(Service.START_NOT_STICKY, service.onStartCommand(start, 0, 2))
        idle()

        val shadow = shadowOf(service)
        assertEquals(1001, shadow.lastForegroundNotificationId)
        assertEquals(2, shadow.stopSelfResultId)
        val titles = manager.activeNotifications.map { it.notification.extras.getCharSequence(Notification.EXTRA_TITLE) }
        assertTrue("Rejected media-button start left: $titles", titles.isEmpty())
    }

    @Test fun idleServicePublishesNoNotificationAndStopsForAnUnrecognizedStart() {
        val manager = service.getSystemService(NotificationManager::class.java)
        service.notifyLyricsChanged()
        idle()
        assertTrue(manager.activeNotifications.isEmpty())

        for ((index, intent) in listOf(null, Intent(), Intent("unrecognized")).withIndex()) {
            val startId = index + 1
            assertEquals(Service.START_NOT_STICKY, service.onStartCommand(intent, 0, startId))
            assertEquals(startId, shadowOf(service).stopSelfResultId)
        }
    }

    @Test fun webViewResumeReportsDestroyedPlaybackService() {
        load()
        service.control("pause")
        val activity = Robolectric.buildActivity(Activity::class.java).setup().get()
        val plugin = PlayerPlugin(activity)
        val resume = """{"action":"resume"}"""
        val responses = mutableListOf<Pair<Long, String>>()

        fun invoke(
            command: String,
            args: String,
        ) = Invoke(
            0,
            command,
            1,
            2,
            { callback, json -> responses.add(callback to json) },
            args,
            ObjectMapper(),
        )

        plugin.control(invoke("control", resume))
        idle()
        assertEquals(1L, responses.single().first)
        assertEquals("playing", service.snapshot().getString("status"))
        service.control("pause")
        service.onDestroy()
        try {
            responses.clear()
            plugin.control(invoke("control", resume))
            idle()
            val rejection = responses.single()
            assertEquals(2L, rejection.first)
            assertEquals("native_not_ready", JSONObject(rejection.second).getString("code"))
            responses.clear()
            plugin.snapshot(invoke("snapshot", "{}"))
            idle()
            val snapshot = responses.single()
            assertEquals(1L, snapshot.first)
            assertTrue(JSONObject(snapshot.second).getBoolean("stopped"))
        } finally {
            service = Robolectric.buildService(PlaybackService::class.java).create().get()
        }
    }

    @Test fun floatingLyricsReopenAtTheDraggedPositionAfterServiceRestart() {
        ShadowSettings.setCanDrawOverlays(true)

        fun enable(enabled: Boolean) {
            val result =
                FloatingLyricsOverlay.command(
                    service,
                    JSONObject().put("action", "enable").put("enabled", enabled).toString(),
                )
            assertEquals(enabled, result.getBoolean("enabled"))
            idle()
        }

        fun overlay(): LinearLayout {
            val manager = service.getSystemService(Context.WINDOW_SERVICE)
            return Shadow
                .extract<ShadowWindowManagerImpl>(manager)
                .views
                .filterIsInstance<LinearLayout>()
                .single()
        }

        fun position(view: LinearLayout): Pair<Int, Int> {
            val params = view.layoutParams as WindowManager.LayoutParams
            return params.x to params.y
        }
        enable(true)
        val row = overlay()
        val initial = position(row)
        val firstLyric = row.getChildAt(0)
        for ((action, y) in listOf(MotionEvent.ACTION_DOWN to 160f, MotionEvent.ACTION_MOVE to 30f, MotionEvent.ACTION_UP to 30f)) {
            val event = MotionEvent.obtain(0, 10, action, 32f, y, 0)
            try {
                assertTrue(firstLyric.dispatchTouchEvent(event))
            } finally {
                event.recycle()
            }
        }
        val moved = position(row)
        assertTrue(moved.second < initial.second)
        enable(false)
        enable(true)
        assertEquals(moved, position(overlay()))
        service.onDestroy()
        service = Robolectric.buildService(PlaybackService::class.java).create().get()
        enable(true)
        assertEquals(moved, position(overlay()))
        enable(false)
    }

    @Test fun defaultOutputIsFullAndExplicitResumeClearsStaleDucking() {
        load()
        assertEquals(1f, player().volume, .000001f)
        val focus = shadowOf(service.getSystemService(AudioManager::class.java)).lastAudioFocusRequest
        assertTrue(focus.audioFocusRequest.willPauseWhenDucked())
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        assertEquals(.2f, player().volume, .000001f)
        service.control("pause")
        assertEquals(1f, player().volume, .000001f)
        service.control("resume")
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        assertEquals(1f, player().volume, .000001f)
        val resumedFocus = shadowOf(service.getSystemService(AudioManager::class.java)).lastAudioFocusRequest
        resumedFocus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals(.2f, player().volume, .000001f)
        resumedFocus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals(1f, player().volume, .000001f)
    }

    @Test fun liveMixingReleasesFocusAndIgnoresQueuedLossUntilDisabled() {
        load()
        val audio = shadowOf(service.getSystemService(AudioManager::class.java))
        val focus = audio.lastAudioFocusRequest
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        val revision = mixRevision.incrementAndGet()
        PlaybackService.configureMixWithOthersPreference(true, revision)
        assertSame(focus.audioFocusRequest, audio.lastAbandonedAudioFocusRequest)
        for (loss in listOf(
            AudioManager.AUDIOFOCUS_LOSS,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT,
            AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK,
        )) {
            focus.listener.onAudioFocusChange(loss)
        }
        assertTrue(player().isPlaying)
        assertEquals(1f, player().volume, .000001f)
        PlaybackService.configureMixWithOthersPreference(false, revision - 1)
        assertSame(focus, audio.lastAudioFocusRequest)
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        PlaybackService.configureMixWithOthersPreference(false, mixRevision.incrementAndGet())
        assertFalse(player().isPlaying)
    }

    @Test fun mixingWorksBeforeTheServiceStartsAndHeadphoneUnplugStillPauses() {
        service.onDestroy()
        PlaybackService.configureMixWithOthersPreference(true, mixRevision.incrementAndGet())
        service = Robolectric.buildService(PlaybackService::class.java).create().get()
        val audio = shadowOf(service.getSystemService(AudioManager::class.java))
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        load()
        assertNull(audio.lastAudioFocusRequest)
        service.sendBroadcast(Intent(AudioManager.ACTION_AUDIO_BECOMING_NOISY))
        idle()
        assertFalse(player().isPlaying)
    }

    @Test fun mixingPausesForCallsAndManualPauseRevokesCallResume() {
        PlaybackService.configureMixWithOthersPreference(true, mixRevision.incrementAndGet())
        load()
        val audio = service.getSystemService(AudioManager::class.java)

        fun mode(value: Int) {
            audio.mode = value
            if (android.os.Build.VERSION.SDK_INT < 31) {
                shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(500))
            } else {
                // ShadowAudioManager changes the mode without dispatching OnModeChangedListener.
                PlaybackService::class.java
                    .getDeclaredMethod("onAudioModeChanged", Int::class.javaPrimitiveType)
                    .apply {
                        isAccessible = true
                    }.invoke(service, value)
                idle()
            }
        }
        mode(AudioManager.MODE_RINGTONE)
        assertFalse(player().isPlaying)
        mode(AudioManager.MODE_IN_COMMUNICATION)
        assertFalse(player().isPlaying)
        mode(AudioManager.MODE_NORMAL)
        assertTrue(player().isPlaying)
        mode(AudioManager.MODE_IN_CALL)
        assertFalse(player().isPlaying)
        service.control("resume")
        assertFalse(player().isPlaying)
        service.control("pause")
        mode(AudioManager.MODE_NORMAL)
        assertFalse(player().isPlaying)
    }

    @Test fun loudnessSurvivesFocusVolumeAndNativeQueueWithoutDoubleAttenuation() {
        service.onStartCommand(
            Intent(service, PlaybackService::class.java)
                .setAction("load")
                .putExtra("id", "1")
                .putExtra("url", url)
                .putExtra("volume", .8)
                .putExtra("loudnessGainDb", -6.0)
                .putExtra("loudnessEnabled", true)
                .putExtra("loudnessRevision", 2L),
            0,
            1,
        )
        idle()
        val expected = (.8 * Math.pow(10.0, -6.0 / 20)).toFloat()
        assertEquals(expected, player().volume, .000001f)
        val focus = shadowOf(service.getSystemService(AudioManager::class.java)).lastAudioFocusRequest
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        assertEquals(expected * .2f, player().volume, .000001f)
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals(expected, player().volume, .000001f)
        service.control("volume", .6)
        assertEquals((.6 * Math.pow(10.0, -6.0 / 20)).toFloat(), player().volume, .000001f)
        service.control("next")
        val request = requests.last()
        service.resolved(
            request.first,
            JSONObject().put("url", url).put("track", request.second.getJSONObject("track")).put("loudnessGainDb", -9.0),
        )
        idle()
        assertEquals((.6 * Math.pow(10.0, -9.0 / 20)).toFloat(), player().volume, .000001f)
        service.configureLoudness(false, 3L)
        shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(340))
        assertEquals(.6f, player().volume, .000001f)
        service.configureLoudness(true, 2L)
        assertEquals(.6f, player().volume, .000001f)
    }

    @Test fun quietTrackBoostFollowsFocusSettingsAndSourceChanges() {
        service.onStartCommand(
            Intent(service, PlaybackService::class.java)
                .setAction("load")
                .putExtra("id", "1")
                .putExtra("url", url)
                .putExtra("loudnessGainDb", 5.0)
                .putExtra("loudnessEnabled", true)
                .putExtra("loudnessRevision", 2L),
            0,
            1,
        )
        idle()
        assertEquals(1f, player().volume, 0f)
        assertEquals(500, player().boostMillibels)

        val focus = shadowOf(service.getSystemService(AudioManager::class.java)).lastAudioFocusRequest
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK)
        assertEquals(.2f, player().volume, 0f)
        assertEquals(0, player().boostMillibels)
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals(500, player().boostMillibels)

        val looper = shadowOf(android.os.Looper.getMainLooper())
        service.configureLoudness(false, 3L)
        assertEquals(500, player().boostMillibels)
        looper.idleFor(java.time.Duration.ofMillis(140))
        assertEquals(267, player().boostMillibels)
        looper.idleFor(java.time.Duration.ofMillis(160))
        assertEquals(0, player().boostMillibels)
        service.configureLoudness(true, 4L)
        assertEquals(0, player().boostMillibels)
        looper.idleFor(java.time.Duration.ofMillis(140))
        assertEquals(233, player().boostMillibels)
        looper.idleFor(java.time.Duration.ofMillis(160))
        assertEquals(500, player().boostMillibels)

        val original = player()
        var switched = false
        service.switchSource("$url/replacement", "1", gainDb = 4.0) {
            assertEquals(null, it)
            switched = true
        }
        idle()
        val candidate = field("sourceCandidate") as TestAudioEngine
        assertEquals(0f, candidate.volume, 0f)
        assertEquals(0, candidate.boostMillibels)
        assertSame(original, player())
        looper.idleFor(java.time.Duration.ofMillis(100))
        assertTrue(switched)
        assertSame(candidate, player())
        assertEquals(400, player().boostMillibels)
    }

    @Test fun completedTracksAdvanceWithoutAnyWebViewListener() {
        load()
        val onEnded = requireNotNull(player().onStateChanged)
        player().complete()
        onEnded()
        assertEquals(
            "2",
            requests
                .single()
                .second
                .getJSONObject("track")
                .getString("id"),
        )
        reply(requests.last())
        assertEquals("2", service.snapshot().getString("id"))
        assertEquals("playing", service.snapshot().getString("status"))
        player().complete()
        reply(requests.last())
        player().complete()
        assertEquals(2, requests.size)
        assertEquals("paused", service.snapshot().getString("status"))
    }

    @Test fun grantingNotificationsRepostsTheCurrentMediaSessionWithoutRestartingPlayback() {
        val manager = service.getSystemService(NotificationManager::class.java)
        service.refreshPlaybackNotification()
        assertTrue(manager.activeNotifications.isEmpty())

        load()
        service.control("next")
        reply(requests.last())
        service.control("seek", 21.0)
        idle()
        val currentPlayer = player()
        val previousNotification = manager.activeNotifications.single()
        manager.cancel(previousNotification.id)
        service.refreshPlaybackNotification()

        val notification = manager.activeNotifications.single().notification
        assertEquals(Notification.CATEGORY_TRANSPORT, notification.category)
        assertEquals("song 2", notification.extras.getCharSequence(Notification.EXTRA_TITLE))
        @Suppress("DEPRECATION")
        assertEquals(
            session().platformToken,
            notification.extras.getParcelable<MediaSession.Token>(Notification.EXTRA_MEDIA_SESSION),
        )
        assertSame(currentPlayer, player())
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(21.0, service.snapshot().getDouble("position"), 0.1)
    }

    @Test fun pauseAndRapidSkipInvalidateLateResolverReplies() {
        load()
        service.control("next")
        val old = requests.last()
        service.control("next")
        val latest = requests.last()
        reply(old)
        assertEquals("3", service.snapshot().getString("id"))
        assertTrue(service.snapshot().getBoolean("stopped"))
        service.control("pause")
        reply(latest)
        assertEquals("paused", service.snapshot().getString("status"))
        assertTrue(service.snapshot().getBoolean("stopped"))
        assertNull(field("transitionWakeLock"))
    }

    @Test fun accountChangeRejectsAnOldBackgroundReply() {
        load()
        service.control("next")
        profile.writeText("different-account")
        reply(requests.last())
        assertEquals("error", service.snapshot().getString("status"))
        assertTrue(service.snapshot().getBoolean("stopped"))
        assertEquals("account_changed", service.snapshot().getString("errorCode"))
    }

    @Test fun aFreshGuestCanAdvanceAndRecoverBeforeTheAccountMarkerExists() {
        assertTrue(profile.delete())
        load()
        service.control("next")
        val next = requests.single()
        assertEquals("", next.second.getString("profile"))
        reply(next)
        assertEquals("2", service.snapshot().getString("id"))
        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED)
        val recovery = requests.last()
        assertTrue(recovery.second.getBoolean("refresh"))
        assertEquals("", recovery.second.getString("profile"))
        reply(recovery)
        assertEquals("playing", service.snapshot().getString("status"))
        assertFalse(service.snapshot().has("errorCode"))
    }

    @Test fun aDamagedProfileMarkerIsNotAnAccountChange() {
        load()
        profile.writeBytes(byteArrayOf(0xff.toByte()))
        service.control("next")
        assertTrue(requests.isEmpty())
        assertEquals("profile_unavailable", service.snapshot().getString("errorCode"))
    }

    @Test fun networkFailureRefreshesNativelyOnceAndExplicitRetryWorks() {
        load()
        service.control("seek", 32.0)
        idle()
        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED)
        assertTrue(requests.last().second.getBoolean("refresh"))
        assertEquals(32.0, requests.last().second.getDouble("position"), 0.1)
        assertFalse(requests.last().second.optBoolean("compatibleAudio"))
        reply(requests.last())
        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED)
        assertEquals(1, requests.size)
        assertEquals("error", service.snapshot().getString("status"))
        service.control("resume")
        reply(requests.last())
        assertEquals("playing", service.snapshot().getString("status"))
        service.control("seek", 45.0)
        idle()
        assertEquals(45.0, service.snapshot().getDouble("position"), 0.1)
    }

    @Test fun networkTimeoutRecreatesTheEngineOnceAtTheCurrentPosition() {
        load()
        service.control("seek", 32.0)
        idle()
        val failed = player()
        failed.fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT)
        val recovery = requests.single()
        assertTrue(recovery.second.getBoolean("refresh"))
        assertEquals(32.0, recovery.second.getDouble("position"), 0.1)
        assertFalse(recovery.second.optBoolean("compatibleAudio"))
        reply(recovery)
        assertNotSame(failed, player())
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(32.0, service.snapshot().getDouble("position"), 0.1)

        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT)
        assertEquals(1, requests.size)
        assertEquals("android_exo:2002", service.snapshot().getString("errorCode"))
    }

    @Test fun failedRefreshReportsBothErrors() {
        load()
        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT)
        val recovery = requests.single()
        service.resolved(recovery.first, JSONObject().put("error", "歌曲不存在").put("errorCode", "invalid_input"))
        val failed = service.snapshot()
        assertEquals("error", failed.getString("status"))
        assertEquals("invalid_input", failed.getString("errorCode"))
        assertEquals("android_exo:2002", failed.getString("initialErrorCode"))
    }

    @Test fun repeatedCachedReadErrorTriesOnlineCompatibleAudioOnce() {
        load()
        service.control("seek", 32.0)
        idle()
        val sessionId = service.snapshot().getString("sessionId")
        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT)
        val firstRecovery = requests.single()
        assertFalse(firstRecovery.second.optBoolean("compatibleAudio"))
        reply(firstRecovery, "cache")

        val cached = player()
        cached.fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT)
        assertEquals(2, requests.size)
        val fallback = requests.last()
        assertTrue(fallback.second.getBoolean("compatibleAudio"))
        assertEquals(32.0, fallback.second.getDouble("position"), 0.1)
        reply(fallback, "online")
        assertNotSame(cached, player())
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(sessionId, service.snapshot().getString("sessionId"))
        assertEquals(32.0, service.snapshot().getDouble("position"), 0.1)

        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT)
        assertEquals(2, requests.size)
        assertEquals("android_exo:2002", service.snapshot().getString("errorCode"))
    }

    @Test fun repeatedCachedReadErrorDoesNotGoOnlineInOfflineMode() {
        service.updateQueue(JSONObject(PlaybackService.queueData!!).put("offlineOnly", true).toString())
        load()
        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT)
        reply(requests.single(), "cache")
        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT)
        assertFalse(requests.single().second.optBoolean("compatibleAudio"))
        assertEquals("android_exo:2002", service.snapshot().getString("errorCode"))
    }

    @Test fun mediaButtonRetryKeepsTheCheckpointAfterCompatibleResolutionFails() {
        val fallback = startCachedFallbackAt32Seconds()
        service.resolved(fallback.first, JSONObject().put("error", "network offline").put("errorCode", "provider_error"))
        assertEquals("error", service.snapshot().getString("status"))
        assertEquals(32.0, service.snapshot().getDouble("position"), 0.1)
        assertCachedFallbackResumesFromCheckpoint()
    }

    @Test fun mediaButtonResumeKeepsTheCheckpointAfterPausingDuringCachedFallback() {
        val fallback = startCachedFallbackAt32Seconds()
        service.control("pause")
        reply(fallback, "online")
        assertEquals("paused", service.snapshot().getString("status"))
        assertCachedFallbackResumesFromCheckpoint()
    }

    private fun startCachedFallbackAt32Seconds(): Pair<Long, JSONObject> {
        load()
        service.control("seek", 32.0)
        idle()
        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT)
        reply(requests.single(), "cache")
        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT)
        val fallback = requests.last()
        assertTrue(fallback.second.getBoolean("compatibleAudio"))
        assertEquals(32.0, fallback.second.getDouble("position"), 0.1)
        return fallback
    }

    private fun assertCachedFallbackResumesFromCheckpoint() {
        service.onStartCommand(Intent(service, PlaybackService::class.java).setAction("resume"), 0, 2)
        assertEquals(3, requests.size)
        assertEquals(32.0, requests.last().second.getDouble("position"), 0.1)
        reply(requests.last(), "online")
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(32.0, service.snapshot().getDouble("position"), 0.1)
    }

    @Test fun unrecognizedStreamRetriesWithCompatibleAudioWithoutLosingResumePosition() {
        val broken = "$url-broken"
        sources[broken] = 1000
        service.onStartCommand(
            Intent(service, PlaybackService::class.java)
                .setAction("load")
                .putExtra("id", "1")
                .putExtra("title", "song 1")
                .putExtra("url", broken)
                .putExtra("position", 32.0),
            0,
            1,
        )
        val sessionId = service.snapshot().getString("sessionId")
        player().fail(PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED)
        val recovery = requests.single()
        assertTrue(recovery.second.getBoolean("compatibleAudio"))
        assertTrue(recovery.second.getBoolean("refresh"))
        assertEquals(32.0, recovery.second.getDouble("position"), 0.1)
        reply(recovery)
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(sessionId, service.snapshot().getString("sessionId"))
        assertEquals(32.0, service.snapshot().getDouble("position"), 0.1)
        player().fail(PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED)
        assertEquals(1, requests.size)
        assertEquals("error", service.snapshot().getString("status"))
        assertEquals("当前音源无法解码，请尝试更换音质", service.snapshot().getString("error"))
        assertEquals("android_exo:4005", service.snapshot().getString("errorCode"))
    }

    @Test fun staleCompatibleAudioCannotReplaceANewerTrack() {
        load()
        player().fail(PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED)
        val recovery = requests.single()
        assertTrue(recovery.second.getBoolean("compatibleAudio"))
        service.control("next")
        reply(recovery)
        assertEquals("2", service.snapshot().getString("id"))
        assertTrue(service.snapshot().getBoolean("stopped"))
        reply(requests.last())
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals("2", service.snapshot().getString("id"))
    }

    @Test fun downloadedAudioOutputFailureFallsBackAtTheCurrentPosition() {
        load(source = "local-download")
        service.control("seek", 32.0)
        idle()
        val sessionId = service.snapshot().getString("sessionId")
        val original = player()
        original.fail(PlaybackException.ERROR_CODE_AUDIO_TRACK_INIT_FAILED)
        val recovery = requests.single()
        assertTrue(recovery.second.getBoolean("compatibleAudio"))
        assertEquals(32.0, recovery.second.getDouble("position"), 0.0)
        reply(recovery, "online")
        assertNotSame(original, player())
        assertEquals(sessionId, service.snapshot().getString("sessionId"))
        assertEquals(32.0, service.snapshot().getDouble("position"), 0.0)
        player().fail(PlaybackException.ERROR_CODE_AUDIO_TRACK_WRITE_FAILED)
        assertEquals(1, requests.size)
        assertEquals("android_exo:5002", service.snapshot().getString("errorCode"))
    }

    @Test fun malformedOfflineAudioDoesNotRequestACompatibleNetworkSource() {
        service.updateQueue(JSONObject(PlaybackService.queueData!!).put("offlineOnly", true).toString())
        load(source = "local-download")
        player().fail(PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED)
        assertTrue(requests.isEmpty())
        assertEquals("本地音频无法播放，请联网后重新下载", service.snapshot().getString("error"))
    }

    @Test fun aSlowQualitySeekRealignsBeforeSwitchingPlayers() {
        val alternate = "$url-slow-quality"
        sources[alternate] = 100
        load()
        val original = player()
        original.moveTo(20_000)
        val replies = mutableListOf<String?>()
        service.switchSource(alternate, "1", reply = { replies.add(it) })
        val candidate = field("sourceCandidate") as TestAudioEngine
        candidate.seekDelay = 400
        shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(100))
        assertSame(original, player())
        original.moveTo(23_000)
        candidate.seekDelay = 0
        // The delayed realign seek completes at the end of the first window.
        shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(400))
        // The candidate then plays muted until it has proven real playback progress
        // before it may replace the audible player.
        shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(100))
        assertSame(candidate, player())
        assertEquals(listOf<String?>(null), replies)
        assertEquals(23.4, service.snapshot().getDouble("position"), 0.25)
    }

    @Test fun qualityChangePreservesPausedPositionAndPlaybackSession() {
        val alternate = "$url-quality"
        sources[alternate] = 0
        load()
        service.control("seek", 27.0)
        idle()
        service.control("pause")
        val previous = service.snapshot()
        val original = player()
        val replies = mutableListOf<String?>()
        service.switchSource(alternate, "1", reply = { replies.add(it) })
        idle()
        val current = service.snapshot()
        assertEquals(listOf<String?>(null), replies)
        assertNotSame(original, player())
        assertEquals("paused", current.getString("status"))
        assertEquals(27.0, current.getDouble("position"), 0.1)
        assertEquals(previous.getString("sessionId"), current.getString("sessionId"))
        assertTrue(current.getLong("sourceRevision") > previous.getLong("sourceRevision"))
        service.control("resume")
        assertEquals("playing", service.snapshot().getString("status"))
    }

    @Test fun seekWhileBufferingPreservesSpeedAndPauseInTheMediaSession() {
        load()
        val media = player()
        val sessionId = service.snapshot().getString("sessionId")
        media.seekDelay = 300
        service.control("rate", 1.5)
        service.control("seek", 32.0)
        service.control("rate", 2.0)
        service.control("pause")
        shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(300))
        assertFalse(media.isPlaying)
        assertEquals(2f, media.rate, 0f)
        assertEquals(32.0, service.snapshot().getDouble("position"), 0.0)
        assertEquals(sessionId, service.snapshot().getString("sessionId"))
        assertEquals(PlaybackState.STATE_PAUSED, mediaSession().publishedPlaybackState?.state)
        service.control("resume")
        idle()
        assertTrue(media.isPlaying)
        assertEquals(PlaybackState.STATE_PLAYING, mediaSession().publishedPlaybackState?.state)
    }

    @Test fun qualityPreparationTimeoutLeavesOriginalPlaying() {
        val alternate = "$url-slow"
        sources[alternate] = 20_000L
        load()
        val original = player()
        val result = mutableListOf<String?>()
        service.switchSource(alternate, "1", reply = { result.add(it) })
        shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(12))
        assertSame(original, player())
        assertTrue(original.isPlaying)
        assertEquals(listOf("新音源准备超时，已保留原音质"), result)
    }

    @Test fun qualityFailureKeepsOriginalAudioAndDoesNotResolveTheQueue() {
        val alternate = "$url-unavailable"
        sources[alternate] = 1000
        load()
        val original = player()
        val revision = service.snapshot().getLong("sourceRevision")
        val replies = mutableListOf<String?>()
        service.switchSource(alternate, "1", reply = { replies.add(it) })
        (field("sourceCandidate") as TestAudioEngine).fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED)
        idle()
        assertEquals(listOf("新音源无法播放，已保留原音质"), replies)
        assertSame(original, player())
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(revision, service.snapshot().getLong("sourceRevision"))
        assertTrue(requests.isEmpty())
    }

    @Test fun backgroundQueueKeepsOfflinePolicyAndAppliesResolvedResumePosition() {
        load()
        service.updateQueue(
            JSONObject()
                .put("tracks", JSONArray(listOf(track("1"), track("2"))))
                .put("version", 1)
                .put("owner", "test")
                .put("repeatMode", "off")
                .put("offlineOnly", true)
                .toString(),
        )
        service.control("next")
        val request = requests.single()
        assertTrue(request.second.getBoolean("offlineOnly"))
        service.resolved(request.first, JSONObject().put("url", url).put("track", track("2")).put("position", 29.0))
        idle()
        assertEquals("2", service.snapshot().getString("id"))
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(29.0, service.snapshot().getDouble("position"), 0.1)
    }

    @Test fun failureBeforePreparationStillAppliesTheAutomaticDurationThreshold() {
        sources[url] = 10_000
        service.onStartCommand(
            Intent(service, PlaybackService::class.java)
                .setAction("load")
                .putExtra("id", "1")
                .putExtra("url", url)
                .putExtra("position", 85.0)
                .putExtra("automaticResume", true)
                .putExtra("resumeEnabled", true)
                .putExtra("resumeThreshold", 600.0),
            0,
            1,
        )
        assertEquals(0.0, service.snapshot().getDouble("position"), 0.0)
        player().fail(PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED)
        assertEquals(85.0, requests.single().second.getDouble("position"), 0.0)
        sources[url] = 0
        reply(requests.single())
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(0.0, service.snapshot().getDouble("position"), 0.0)
    }

    @Test fun explicitZeroReplacesTheResumePositionWhileTheEnginePrepares() {
        sources[url] = 1_000
        service.onStartCommand(
            Intent(service, PlaybackService::class.java)
                .setAction("prepare")
                .putExtra("id", "1")
                .putExtra("position", 35.0),
            0,
            1,
        )
        assertEquals(35.0, service.snapshot().getDouble("position"), 0.0)
        service.onStartCommand(
            Intent(service, PlaybackService::class.java)
                .setAction("load")
                .putExtra("id", "1")
                .putExtra("url", url)
                .putExtra("position", 35.0),
            0,
            2,
        )
        assertEquals(35.0, service.snapshot().getDouble("position"), 0.0)
        service.control("seek", 0.0)
        shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(1))
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(0.0, service.snapshot().getDouble("position"), 0.0)
        assertEquals(0, player().seekCalls)
    }

    @Test fun anotherPlayerTakingFocusDoesNotDestroyThePlayableTimeline() {
        load()
        service.control("seek", 25.0)
        idle()
        val audio = shadowOf(service.getSystemService(AudioManager::class.java))
        val original = audio.lastAudioFocusRequest
        original.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        assertEquals("paused", service.snapshot().getString("status"))
        original.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals("paused", service.snapshot().getString("status"))
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        service.control("resume")
        assertEquals("paused", service.snapshot().getString("status"))
        assertEquals("audio_focus_denied", service.snapshot().getString("errorCode"))
        assertEquals(25.0, service.snapshot().getDouble("position"), .1)
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
        service.control("resume")
        service.control("seek", 40.0)
        idle()
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(40.0, service.snapshot().getDouble("position"), 0.1)
    }

    @Test fun transientFocusReturnsToTheSameTimelineUnlessTheUserPausesOrStops() {
        load()
        service.control("seek", 25.0)
        idle()
        val audio = shadowOf(service.getSystemService(AudioManager::class.java))
        val focus = audio.lastAudioFocusRequest
        shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofSeconds(2))
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        idle()
        val interruptedAt = player().currentPosition.toLong()
        assertTrue(interruptedAt > 25_000)
        assertEquals(interruptedAt, mediaSession().publishedPlaybackState!!.position)
        assertEquals("paused", service.snapshot().getString("status"))
        assertFalse(shadowOf(service).isForegroundStopped)
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        service.control("resume")
        assertEquals("paused", service.snapshot().getString("status"))
        assertEquals("audio_focus_denied", service.snapshot().getString("errorCode"))
        assertFalse(shadowOf(service).isForegroundStopped)
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        idle()
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_GRANTED)
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(interruptedAt / 1000.0, service.snapshot().getDouble("position"), .1)
        assertTrue(requests.isEmpty())
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        service.control("pause")
        assertTrue(shadowOf(service).isForegroundStopped)
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        idle()
        assertEquals("paused", service.snapshot().getString("status"))
        service.control("resume")
        val currentFocus = shadowOf(service.getSystemService(AudioManager::class.java)).lastAudioFocusRequest
        currentFocus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        service.control("stop")
        currentFocus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        idle()
        assertEquals("paused", service.snapshot().getString("status"))
        assertNull(field("player"))
        assertTrue(requests.isEmpty())
    }

    @Test fun manualResumeWaitsForDelayedFocusWithoutReplayingOrRequestingItAgainOnGain() {
        load()
        service.control("seek", 25.0)
        idle()
        val media = player()
        val audio = shadowOf(service.getSystemService(AudioManager::class.java))
        val oldFocus = audio.lastAudioFocusRequest
        oldFocus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_DELAYED)
        service.control("resume")
        val delayed = audio.lastAudioFocusRequest
        assertEquals("paused", service.snapshot().getString("status"))
        assertFalse(media.isPlaying)
        assertFalse(shadowOf(service).isForegroundStopped)
        service.onTaskRemoved(null)
        assertFalse(shadowOf(service).isStoppedBySelf)
        oldFocus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        assertEquals("paused", service.snapshot().getString("status"))
        audio.setNextFocusRequestResponse(AudioManager.AUDIOFOCUS_REQUEST_FAILED)
        delayed.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        idle()
        assertSame(media, player())
        assertTrue(media.isPlaying)
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(25.0, service.snapshot().getDouble("position"), .1)
        assertTrue(requests.isEmpty())
    }

    @Test fun delayedLossFromTheInterruptedRequestCannotPauseAnExplicitResume() {
        load()
        service.control("seek", 25.0)
        idle()
        val media = player()
        val audio = shadowOf(service.getSystemService(AudioManager::class.java))
        val interrupted = audio.lastAudioFocusRequest
        interrupted.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        val handler = android.os.Handler(android.os.Looper.getMainLooper())
        handler.post { interrupted.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS) }

        service.control("resume")
        assertEquals("playing", service.snapshot().getString("status"))
        idle()

        assertEquals("playing", service.snapshot().getString("status"))
        assertSame(media, player())
        assertEquals(25.0, service.snapshot().getDouble("position"), .1)
        assertTrue(requests.isEmpty())

        audio.lastAudioFocusRequest.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS)
        assertEquals("paused", service.snapshot().getString("status"))
    }

    @Test fun interruptionDuringNativeQueueResolutionKeepsTheResolvedTrackAndPosition() {
        load()
        service.control("next")
        val request = requests.single()
        val focus = shadowOf(service.getSystemService(AudioManager::class.java)).lastAudioFocusRequest
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_LOSS_TRANSIENT)
        service.resolved(request.first, JSONObject().put("url", url).put("track", track("2")).put("position", 29.0))
        idle()
        assertEquals("2", service.snapshot().getString("id"))
        assertEquals("paused", service.snapshot().getString("status"))
        assertEquals(29.0, service.snapshot().getDouble("position"), .1)
        assertFalse(player().isPlaying)
        assertFalse(shadowOf(service).isForegroundStopped)
        focus.listener.onAudioFocusChange(AudioManager.AUDIOFOCUS_GAIN)
        idle()
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(29.0, service.snapshot().getDouble("position"), .1)
        assertEquals(1, requests.size)
    }

    @Test fun onlyFreshPlayAndHeadsetToggleEventsCanRestartPausedPlayback() {
        val resumeKeys = listOf(KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_HEADSETHOOK)
        for (code in resumeKeys) {
            assertTrue("initial down for key $code", KeyEvent(KeyEvent.ACTION_DOWN, code).startsPausedPlayback())
            assertFalse("up for key $code", KeyEvent(KeyEvent.ACTION_UP, code).startsPausedPlayback())
            assertFalse("held key $code", KeyEvent(0L, 50L, KeyEvent.ACTION_DOWN, code, 1).startsPausedPlayback())
        }
        val otherKeys =
            listOf(
                KeyEvent.KEYCODE_MEDIA_PAUSE,
                KeyEvent.KEYCODE_MEDIA_STOP,
                KeyEvent.KEYCODE_MEDIA_NEXT,
                KeyEvent.KEYCODE_MEDIA_PREVIOUS,
                KeyEvent.KEYCODE_VOLUME_UP,
            )
        for (code in otherKeys) {
            assertFalse("initial down for key $code", KeyEvent(KeyEvent.ACTION_DOWN, code).startsPausedPlayback())
        }
    }

    @Test fun headsetResumesThePausedTrackAfterTheServiceIsDestroyed() {
        val queue = JSONObject(checkNotNull(PlaybackService.queueData)).put("accountSession", "test-account-session")
        PlaybackService.queueData = queue.toString()
        service.updateQueue(queue.toString())
        load()
        service.control("next")
        val oldRequest = requests.single()
        reply(oldRequest)
        service.control("seek", 25.0)
        idle()
        service.control("pause")
        idle()
        service.onTaskRemoved(null)
        assertTrue(shadowOf(service).isStoppedBySelf)
        service.onDestroy()
        try {
            val app = org.robolectric.RuntimeEnvironment.getApplication()
            val startedServices = shadowOf(app)
            val receiver = MediaButtonReceiver()
            receiver.onReceive(app, mediaKeyIntent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_HEADSETHOOK)))
            receiver.onReceive(app, mediaKeyIntent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PAUSE)))
            assertNull(startedServices.nextStartedService)

            receiver.onReceive(app, mediaKeyIntent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_HEADSETHOOK)))
            val start = checkNotNull(startedServices.nextStartedService)
            assertEquals(PlaybackService::class.java.name, start.component?.className)
            service = Robolectric.buildService(PlaybackService::class.java).create().get()
            service.onStartCommand(start, 0, 1)
            service.onStartCommand(start, 0, 2)

            assertEquals(1, requests.size)
            val checkpoint = checkpointRequests.single()
            assertEquals("2", checkpoint.second.getString("trackId"))
            assertTrue(checkpoint.second.getLong("after") > 0)
            service.onTaskRemoved(null)
            assertFalse(shadowOf(service).isStoppedBySelf)
            service.resolved(checkpoint.first, JSONObject().put("kind", "resume-checkpoint").put("position", 70.0))
            idle()
            assertEquals(2, requests.size)
            val request = requests.last()
            assertNotEquals(oldRequest.first, request.first)
            assertEquals("2", request.second.getJSONObject("track").getString("id"))
            assertEquals("test-account-session", request.second.getString("accountSession"))
            assertTrue(request.second.getBoolean("refresh"))
            assertEquals(70.0, request.second.getDouble("position"), .1)
            reply(oldRequest)
            assertEquals("buffering", service.snapshot().getString("status"))
            reply(request)

            assertEquals("playing", service.snapshot().getString("status"))
            assertEquals(70.0, service.snapshot().getDouble("position"), .1)
            service.control("next")
            assertEquals(
                "3",
                requests
                    .last()
                    .second
                    .getJSONObject("track")
                    .getString("id"),
            )
        } finally {
            if (PlaybackService.instance == null) service = Robolectric.buildService(PlaybackService::class.java).create().get()
        }
    }

    @Test fun notificationResumeUsesTheNewerPositionUnlessTheUserPausesFirst() {
        val queue = JSONObject(checkNotNull(PlaybackService.queueData)).put("accountSession", "test-account-session")
        service.updateQueue(queue.toString())
        load()
        val media = player()
        service.control("seek", 18.0)
        idle()
        service.control("pause")
        val pausedAt = service.snapshot().getLong("positionObservedAt")
        val play = Intent(service, PlaybackService::class.java).setAction("resume")

        service.onStartCommand(play, 0, 2)
        val first = checkpointRequests.single()
        assertEquals(pausedAt, first.second.getLong("after"))
        service.control("pause")
        service.resolved(first.first, JSONObject().put("kind", "resume-checkpoint").put("position", 70.0))
        idle()
        assertEquals("paused", service.snapshot().getString("status"))
        assertEquals(18.0, service.snapshot().getDouble("position"), .1)
        assertEquals(pausedAt, service.snapshot().getLong("positionObservedAt"))

        service.onStartCommand(play, 0, 3)
        val second = checkpointRequests.last()
        assertNotEquals(first.first, second.first)
        service.resolved(second.first, JSONObject().put("kind", "resume-checkpoint").put("position", 70.0))
        idle()
        assertSame(media, player())
        assertEquals("playing", service.snapshot().getString("status"))
        assertEquals(70.0, service.snapshot().getDouble("position"), .1)
    }

    @Test fun headsetReceiverTargetsThisServiceAndConsumesKeyUpOnce() {
        load()
        val receiver = MediaButtonReceiver()
        val keys =
            listOf(
                KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_NEXT),
                KeyEvent(0, 50, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_NEXT, 1),
                KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_MEDIA_NEXT),
            )
        for (key in keys) receiver.onReceive(service, mediaKeyIntent(key))
        assertEquals(1, requests.size)
        assertEquals(
            "2",
            requests
                .single()
                .second
                .getJSONObject("track")
                .getString("id"),
        )
    }

    private fun mediaKeyIntent(key: KeyEvent) = Intent(Intent.ACTION_MEDIA_BUTTON).putExtra(Intent.EXTRA_KEY_EVENT, key)

    private fun waitForHeadsetTap() =
        shadowOf(android.os.Looper.getMainLooper())
            .idleFor(
                java.time.Duration.ofMillis(
                    android.view.ViewConfiguration
                        .getDoubleTapTimeout()
                        .toLong() + 1,
                ),
            )

    @Test fun headsetSingleTapTogglesAndDoubleTapSkipsAcrossDeliveryPaths() {
        load()
        val callback = mediaSession().transportCallback!!
        val receiver = MediaButtonReceiver()

        fun hook(at: Long) = mediaKeyIntent(KeyEvent(at, at, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_HEADSETHOOK, 0))
        assertTrue(callback.onMediaButtonEvent(hook(100)))
        assertEquals("playing", service.snapshot().getString("status"))
        assertTrue(callback.onMediaButtonEvent(mediaKeyIntent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_HEADSETHOOK))))
        receiver.onReceive(service, hook(100))
        assertTrue(requests.isEmpty())
        waitForHeadsetTap()
        assertEquals("paused", service.snapshot().getString("status"))

        callback.onPlay()
        assertTrue(callback.onMediaButtonEvent(hook(600)))
        receiver.onReceive(service, hook(700))
        assertTrue(callback.onMediaButtonEvent(hook(700)))
        receiver.onReceive(service, hook(600))
        assertEquals("buffering", service.snapshot().getString("status"))
        assertEquals(
            "2",
            requests
                .single()
                .second
                .getJSONObject("track")
                .getString("id"),
        )
        reply(requests.single())
        waitForHeadsetTap()
        assertEquals("playing", service.snapshot().getString("status"))
    }

    @Test fun explicitTransportCancelsPendingTapAndPlayDoesNotRestartResolution() {
        load()
        val callback = mediaSession().transportCallback!!
        callback.onMediaButtonEvent(mediaKeyIntent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE)))
        callback.onPause()
        waitForHeadsetTap()
        assertEquals("paused", service.snapshot().getString("status"))

        callback.onSkipToNext()
        callback.onPlay()
        callback.onPlay()
        assertEquals(1, requests.size)
        reply(requests.single())
        assertEquals("2", service.snapshot().getString("id"))
        assertEquals("playing", service.snapshot().getString("status"))
    }

    @Test fun mediaCardMovesOnlyTheLyricLineInBothTitleModes() {
        load("测试歌手")
        val session = mediaSession()
        val originalQueue = session.publishedQueue
        val notifications = service.getSystemService(NotificationManager::class.java)

        fun notification() = notifications.activeNotifications.single().notification

        fun assertCard(
            top: String,
            bottom: String,
        ) {
            idle()
            val metadata = session.publishedMetadata!!
            assertEquals(top, metadata.getString(MediaMetadata.METADATA_KEY_TITLE))
            assertEquals(top, metadata.getString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE))
            assertEquals(top, metadata.description.title.toString())
            assertEquals(bottom, metadata.getString(MediaMetadata.METADATA_KEY_ARTIST))
            assertEquals(bottom, metadata.getString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE))
            assertEquals(bottom, metadata.description.subtitle.toString())
            val extras = notification().extras
            assertEquals(top, extras.getCharSequence(Notification.EXTRA_TITLE).toString())
            assertEquals(bottom, extras.getCharSequence(Notification.EXTRA_TEXT).toString())
            assertSame(originalQueue, session.publishedQueue)
        }

        val playback = service.snapshot()
        val lyricSession = playback.getString("engineInstanceId") + ":" + playback.getString("sessionId")
        assertCard("song 1", "测试歌手")
        try {
            FloatingLyricsOverlay.command(service, """{"action":"subtitle-preference","enabled":true}""")
            FloatingLyricsOverlay.command(
                service,
                """{"action":"update","id":"1","session":"$lyricSession","subtitles":true,"lines":[
                {"timeMs":0,"endTimeMs":2000,"text":"第一行歌词"},{"timeMs":2000,"endTimeMs":4000,"text":"第二行歌词"}]}""",
            )
            assertCard("song 1", "第一行歌词")
            val before = notification()
            service.notifyLyricsChanged()
            assertCard("song 1", "第一行歌词")
            assertSame(before, notification())

            shadowOf(android.os.Looper.getMainLooper()).idleFor(java.time.Duration.ofMillis(2300))
            assertCard("song 1", "第二行歌词")
            FloatingLyricsOverlay.command(service, """{"action":"system-title","enabled":true}""")
            assertCard("第二行歌词", "测试歌手")
            service.control("pause")
            assertCard("第二行歌词", "测试歌手")
            service.control("seek", 1.0)
            assertCard("第一行歌词", "测试歌手")
            service.control("resume")
            assertCard("第一行歌词", "测试歌手")
            service.control("seek", 5.0)
            assertCard("song 1", "测试歌手")
            service.control("seek", 1.0)
            FloatingLyricsOverlay.command(service, """{"action":"system-title","enabled":false}""")
            assertCard("song 1", "第一行歌词")
            assertEquals(
                "song 1",
                session.publishedQueue!!
                    .first()
                    .description.title,
            )
            assertEquals("song 1", service.snapshot().getJSONObject("track").getString("title"))
        } finally {
            FloatingLyricsOverlay.command(service, """{"action":"system-title","enabled":false}""")
            FloatingLyricsOverlay.command(service, """{"action":"subtitle-preference","enabled":false}""")
        }
    }

    @Test fun nativeQueueRefreshesMatchedLyricsAndSubtitlesWithTheWebViewSuspended() {
        fun displayed(field: String = MediaMetadata.METADATA_KEY_TITLE): String {
            idle()
            return mediaSession().publishedMetadata!!.getString(field)
        }

        fun overlayLine(): String {
            val manager = service.getSystemService(Context.WINDOW_SERVICE)
            val row =
                Shadow
                    .extract<ShadowWindowManagerImpl>(manager)
                    .views
                    .filterIsInstance<LinearLayout>()
                    .single()
            return row.getChildAt(0).contentDescription.toString()
        }

        fun lyricsReply(
            request: Pair<Long, JSONObject>,
            text: String,
            subtitles: Boolean = false,
        ) {
            val line = JSONObject().put("timeMs", 0).put("endTimeMs", 2_000).put("text", text)
            service.resolved(
                request.first,
                JSONObject()
                    .put("kind", "lyrics")
                    .put("timeline", JSONObject().put("lines", JSONArray(listOf(line))).put("subtitles", subtitles)),
            )
        }
        ShadowSettings.setCanDrawOverlays(true)
        FloatingLyricsOverlay.command(service, """{"action":"subtitle-preference","enabled":true,"language":"ai-en"}""")
        try {
            load()
            val old = lyricRequests.single()
            assertEquals("lyrics", old.second.getString("kind"))
            assertEquals("1", old.second.getString("id"))

            mediaSession().transportCallback!!.onSkipToNext()
            reply(requests[0])
            val matched = lyricRequests[1]
            assertEquals("2", matched.second.getString("id"))
            assertEquals("playing", service.snapshot().getString("status"))
            lyricsReply(old, "上一首迟到的歌词")
            assertEquals("song 2", displayed())
            lyricsReply(matched, "已匹配歌词")
            assertEquals("song 2", displayed())
            assertEquals("已匹配歌词", displayed(MediaMetadata.METADATA_KEY_ARTIST))
            FloatingLyricsOverlay.command(service, """{"action":"system-title","enabled":true}""")
            FloatingLyricsOverlay.command(service, """{"action":"enable","enabled":true}""")
            assertEquals(2, lyricRequests.size)
            assertEquals("已匹配歌词", displayed())
            assertEquals("已匹配歌词", overlayLine())
            val playback = service.snapshot()
            val scope = playback.getString("engineInstanceId") + ":" + playback.getString("sessionId")
            FloatingLyricsOverlay.command(service, """{"action":"update","id":"2","session":"$scope","lines":[]}""")
            assertEquals("已匹配歌词", displayed())

            mediaSession().transportCallback!!.onSkipToNext()
            reply(requests[1])
            val captions = lyricRequests[2]
            assertTrue(captions.second.getBoolean("subtitles"))
            assertEquals("ai-en", captions.second.getString("subtitleLanguage"))
            assertEquals("3", captions.second.getString("id"))
            FloatingLyricsOverlay.command(service, """{"action":"subtitle-preference","enabled":true,"language":"ai-ja"}""")
            val changed = lyricRequests.last()
            assertEquals("ai-ja", changed.second.getString("subtitleLanguage"))
            lyricsReply(captions, "Previous preference", subtitles = true)
            assertEquals("song 3", displayed())
            lyricsReply(changed, "日本語の字幕", subtitles = true)
            assertEquals("日本語の字幕", displayed())
            assertEquals("日本語の字幕", overlayLine())
            FloatingLyricsOverlay.command(service, """{"action":"subtitle-preference","enabled":false,"language":""}""")
            assertEquals("song 3", displayed())
            assertFalse(lyricRequests.last().second.getBoolean("subtitles"))
        } finally {
            FloatingLyricsOverlay.command(service, """{"action":"subtitle-preference","enabled":false}""")
            FloatingLyricsOverlay.command(service, """{"action":"system-title","enabled":false}""")
            FloatingLyricsOverlay.command(service, """{"action":"enable","enabled":false}""")
        }
    }

    @Test fun freshGuestPlaybackUsesTheNativeTimelineBeforeTheAccountMarkerExists() {
        assertTrue(profile.delete())
        load()
        val request = lyricRequests.single().second
        assertEquals("lyrics", request.getString("kind"))
        assertEquals("", request.getString("profile"))
    }

    @Test fun sessionPublishesMetadataAndControllerWithoutOpeningAnActivity() {
        var controller: android.media.session.MediaController? = null
        PlaybackService.controllerListener = { controller = it }
        service.attachController()
        load()
        assertNotNull(controller)
        assertSame(field("controller"), controller)
        // Robolectric's controller shadow does not receive Binder metadata updates.
        val metadata = mediaSession().publishedMetadata!!
        assertEquals("1", metadata.getString(android.media.MediaMetadata.METADATA_KEY_MEDIA_ID))
        assertEquals(listOf(session()), service.sessions)
    }

    @Test fun systemCoverIsPublishedWithItsTrackAndClearedOnTheNextTrack() {
        load()
        val field = PlaybackService::class.java.getDeclaredField("artwork").apply { isAccessible = true }
        val cover = field.type.getDeclaredConstructor(Bitmap::class.java, ByteArray::class.java).apply { isAccessible = true }
        field.set(service, cover.newInstance(Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888), byteArrayOf(1, 2, 3)))
        service.notifyLyricsChanged()
        idle()
        assertEquals(16, mediaSession().publishedMetadata!!.getBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART).width)
        mediaSession().transportCallback!!.onSkipToNext()
        reply(requests.single())
        val metadata = mediaSession().publishedMetadata!!
        assertEquals("2", metadata.getString(MediaMetadata.METADATA_KEY_MEDIA_ID))
        assertNull(metadata.getBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART))
    }

    @Test fun removingActivityTaskWhileResolvingKeepsTheNativeSessionAvailable() {
        load()
        val token = session().platformToken
        mediaSession().transportCallback!!.onSkipToNext()
        assertEquals("buffering", service.snapshot().getString("status"))
        service.onTaskRemoved(null)
        assertFalse(shadowOf(service).isStoppedBySelf)
        reply(requests.single())
        assertEquals("2", service.snapshot().getString("id"))
        assertSame(token, session().platformToken)
        assertFalse(session().player.isCommandAvailable(Player.COMMAND_SET_MEDIA_ITEM))
        assertFalse(session().player.isCommandAvailable(Player.COMMAND_CHANGE_MEDIA_ITEMS))
    }

    @Test fun bluetoothSeesCommandsAndMetadataAtTheFirstActivation() {
        assertNull(RecordingMediaSessionShadow.active)
        assertTrue(service.sessions.isEmpty())
        load()
        val recording = mediaSession()
        assertTrue(recording.readyAtActivation)
        val initial = recording.stateAtActivation!!
        assertEquals(PlaybackState.STATE_BUFFERING, initial.state)
        for (action in listOf(
            PlaybackState.ACTION_PLAY_PAUSE,
            PlaybackState.ACTION_PAUSE,
            PlaybackState.ACTION_SKIP_TO_NEXT,
            PlaybackState.ACTION_SKIP_TO_PREVIOUS,
        )) {
            assertEquals(action, initial.actions and action)
        }
        assertEquals("song 1", recording.publishedMetadata!!.getString(MediaMetadata.METADATA_KEY_TITLE))
        assertEquals("album 1", recording.publishedMetadata!!.getString(MediaMetadata.METADATA_KEY_ALBUM))
        assertEquals(120_000L, recording.publishedMetadata!!.getLong(MediaMetadata.METADATA_KEY_DURATION))
        assertEquals(PlaybackState.STATE_PLAYING, recording.publishedPlaybackState!!.state)
        recording.transportCallback!!.onPause()
        idle()
        assertEquals(PlaybackState.ACTION_PLAY, recording.publishedPlaybackState!!.actions and PlaybackState.ACTION_PLAY)
    }

    @Test fun remoteTransportCallbacksWorkWithoutAWebView() {
        load()
        val callback = mediaSession().transportCallback!!
        callback.onPause()
        idle()
        assertEquals("paused", service.snapshot().getString("status"))
        callback.onPlay()
        idle()
        assertEquals("playing", service.snapshot().getString("status"))
        callback.onSkipToNext()
        reply(requests.last())
        assertEquals("2", service.snapshot().getString("id"))
        service.control("seek", 20.0)
        idle()
        service.control("previous")
        assertEquals(
            "1",
            requests
                .last()
                .second
                .getJSONObject("track")
                .getString("id"),
        )
        reply(requests.last())
        assertEquals("1", service.snapshot().getString("id"))
        assertEquals(2, requests.size)
        service.control("seek", 20.0)
        idle()
        callback.onSkipToPrevious()
        reply(requests.last())
        assertEquals("3", service.snapshot().getString("id"))
        service.control("seek", 20.0)
        idle()
        val previous =
            Intent(
                Intent.ACTION_MEDIA_BUTTON,
            ).putExtra(Intent.EXTRA_KEY_EVENT, KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PREVIOUS))
        assertTrue(callback.onMediaButtonEvent(previous))
        reply(requests.last())
        assertEquals("2", service.snapshot().getString("id"))
    }

    @Test fun nowPlayingKeepsTimelineIdentityAndRejectsAmbiguousLegacyQueueJumps() {
        load()
        val session = mediaSession()
        val player = session().player
        val uid =
            androidx.media3.common.Timeline
                .Window()
        val third = player.currentTimeline.getWindow(2, uid).uid
        val staleLegacyId = session.publishedQueue!!.first { it.description.mediaId == "1" }.queueId
        service.updateQueue(JSONObject().put("tracks", JSONArray(listOf(track("3"), track("1")))).put("repeatMode", "off").toString())
        idle()
        assertEquals(listOf("3", "1"), session.publishedQueue!!.map { it.description.mediaId })
        assertEquals(session.publishedQueue!!.last().queueId, session.publishedPlaybackState!!.activeQueueItemId)
        assertEquals(third, player.currentTimeline.getWindow(0, uid).uid)
        session.transportCallback!!.onSkipToQueueItem(staleLegacyId)
        idle()
        assertTrue(requests.isEmpty())
        player.seekToDefaultPosition(0)
        reply(requests.single())
        assertEquals("3", service.snapshot().getString("id"))
        assertEquals(session.publishedQueue!!.first().queueId, session.publishedPlaybackState!!.activeQueueItemId)
    }

    @Test fun singleTrackPreviousPublishesZeroBeforeAnAsynchronousSeekCompletes() {
        load()
        service.updateQueue(JSONObject().put("tracks", JSONArray(listOf(track("1")))).put("repeatMode", "off").toString())
        val media = player()
        media.moveTo(20_000)
        media.seekDelay = 300
        val before = media.seekCalls

        service.control("previous")
        assertEquals(0.0, service.snapshot().getDouble("position"), .1)
        service.control("previous")
        assertEquals(before + 1, media.seekCalls)
        assertTrue(requests.isEmpty())
    }

    @Test fun singleTrackKeepsPlayingWithoutAdvertisingUnavailableSkips() {
        load()
        val manager = service.getSystemService(NotificationManager::class.java)

        fun actions() =
            manager.activeNotifications
                .single()
                .notification.actions
                .map { it.title.toString() }
        assertEquals(listOf("上一首", "暂停", "下一首"), actions())
        service.updateQueue(JSONObject().put("tracks", JSONArray(listOf(track("1")))).put("repeatMode", "off").toString())
        val session = mediaSession()
        assertEquals(
            0L,
            session.publishedPlaybackState!!.actions and
                (PlaybackState.ACTION_SKIP_TO_PREVIOUS or PlaybackState.ACTION_SKIP_TO_NEXT),
        )
        assertEquals(listOf("暂停"), actions())
        session.transportCallback!!.onSkipToNext()
        session.transportCallback!!.onSkipToPrevious()
        assertEquals("playing", service.snapshot().getString("status"))
        assertTrue(requests.isEmpty())
    }
}

@Implements(MediaSession::class)
class RecordingMediaSessionShadow : ShadowMediaSession() {
    companion object {
        var active: RecordingMediaSessionShadow? = null
    }

    @RealObject private lateinit var realSession: MediaSession
    var publishedMetadata: android.media.MediaMetadata? = null
        private set
    var publishedPlaybackState: android.media.session.PlaybackState? = null
        private set
    var publishedQueue: List<MediaSession.QueueItem>? = null
        private set
    var stateAtActivation: PlaybackState? = null
        private set
    var readyAtActivation = false
        private set
    var transportCallback: MediaSession.Callback? = null
        private set

    @Implementation protected fun setMetadata(value: android.media.MediaMetadata?) {
        publishedMetadata = value
    }

    @Implementation protected fun setPlaybackState(value: android.media.session.PlaybackState?) {
        publishedPlaybackState = value
    }

    @Implementation protected fun setQueue(value: List<MediaSession.QueueItem>?) {
        publishedQueue = value
    }

    @Implementation protected fun getCurrentControllerInfo() =
        MediaSessionManager.RemoteUserInfo(
            "android",
            1,
            android.os.Process.SYSTEM_UID,
        )

    @Implementation protected fun setActive(value: Boolean) {
        if (value) {
            active = this
            stateAtActivation = publishedPlaybackState
            val active = publishedQueue?.firstOrNull { it.queueId == stateAtActivation?.activeQueueItemId }
            readyAtActivation = transportCallback != null && active?.description?.mediaId != null &&
                active.description.mediaId == publishedMetadata?.getString(MediaMetadata.METADATA_KEY_MEDIA_ID)
        }
        Shadow.directlyOn<Any?, MediaSession>(
            realSession,
            MediaSession::class.java,
            "setActive",
            ClassParameter.from(java.lang.Boolean.TYPE, value),
        )
    }

    @Implementation protected fun setCallback(
        value: MediaSession.Callback?,
        handler: android.os.Handler?,
    ) {
        transportCallback = value
        Shadow.directlyOn<Any?, MediaSession>(
            realSession,
            MediaSession::class.java,
            "setCallback",
            ClassParameter.from(MediaSession.Callback::class.java, value),
            ClassParameter.from(android.os.Handler::class.java, handler),
        )
    }
}

private class TestAudioEngine(
    private val handler: Handler,
    private val sources: Map<String, Long>,
) : AndroidAudioEngine {
    override var onStateChanged: (() -> Unit)? = null
    override var onError: ((Int) -> Unit)? = null
    override var state = Player.STATE_IDLE
        private set
    override var duration = 120_000L
    override var volume = 1f
    override var boostMillibels = 0
    override var rate = 1f
        set(value) {
            moveTo(currentPosition)
            field = value
        }
    private var playWhenReady = false
    override val isPlaying get() = playWhenReady && state == Player.STATE_READY
    private var anchor = 0L
    private var anchorTime = 0L
    override val currentPosition: Long
        get() =
            (anchor + if (isPlaying) ((SystemClock.elapsedRealtime() - anchorTime) * rate).toLong() else 0)
                .coerceAtMost(duration.takeIf { it > 0 } ?: Long.MAX_VALUE)
    private var version = 0
    var seekDelay = 0L
    var seekCalls = 0
        private set
    private var released = false

    fun moveTo(position: Long) {
        anchor = position
        anchorTime = SystemClock.elapsedRealtime()
    }

    override fun prepare(url: String) {
        bufferUntilReady(sources[url] ?: 0)
    }

    override fun seekTo(position: Long) {
        seekCalls++
        moveTo(position)
        bufferUntilReady(seekDelay)
    }

    private fun bufferUntilReady(delay: Long) {
        state = Player.STATE_BUFFERING
        val request = ++version
        handler.postDelayed({
            if (released || version != request) return@postDelayed
            moveTo(anchor)
            state = Player.STATE_READY
            onStateChanged?.invoke()
        }, delay)
    }

    override fun play() {
        if (playWhenReady) return
        moveTo(currentPosition)
        playWhenReady = true
    }

    override fun pause() {
        moveTo(currentPosition)
        playWhenReady = false
    }

    fun fail(code: Int) {
        moveTo(currentPosition)
        state = Player.STATE_IDLE
        onError?.invoke(code)
    }

    fun complete() {
        moveTo(duration)
        state = Player.STATE_ENDED
        onStateChanged?.invoke()
    }

    override fun release() {
        released = true
        onStateChanged = null
        onError = null
    }
}
