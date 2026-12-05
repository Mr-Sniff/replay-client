package dev.replay.player

import android.content.Context
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.audio.AudioOffloadSupport
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.audio.TeeAudioProcessor
import java.nio.ByteBuffer

/**
 * Bridges Media3's [TeeAudioProcessor] to [LevelAnalyzer]. The tee sits in the audio processor
 * chain, so it sees decoded PCM without any microphone permission. When the visualizer is off,
 * [handleBuffer] returns immediately: that is the cheap no-op the 'levels' contract asks for.
 */
@OptIn(UnstableApi::class)
internal class LevelTap(private val ring: LevelRing) : TeeAudioProcessor.AudioBufferSink {

    @Volatile
    private var enabled = false

    private val analyzer = LevelAnalyzer(ring)

    /** Sample rate of the current stream, 0 until the sink has been configured. */
    val sampleRate: Int
        get() = analyzer.sampleRate

    /** Input frames written since the last flush; used to stamp analysis frames. */
    val framesSinceFlush: Long
        get() = analyzer.framesSinceFlush

    /** Total analysis windows computed so far; 0 while the visualizer is off. */
    val analysisFrames: Long
        get() = analyzer.analysisFrames

    fun setEnabled(value: Boolean) {
        if (enabled == value) return
        enabled = value
        // Drop anything half-analysed from the old state and start a new epoch.
        analyzer.reset()
    }

    override fun flush(sampleRateHz: Int, channelCount: Int, encoding: Int) {
        analyzer.flush(sampleRateHz, channelCount, encoding)
    }

    override fun handleBuffer(buffer: ByteBuffer) {
        if (!enabled) return
        analyzer.handleBuffer(buffer)
    }
}

/**
 * Renderers factory whose audio sink taps the decoded PCM. It keeps Media3's default processor
 * chain (silence skipping and speed/pitch via Sonic) with the tee in front of them, so the
 * analysis gets every decoded frame. Audio offload is explicitly reported as unsupported: an
 * offloaded track would bypass the audio processors and therefore the visualizer.
 */
@OptIn(UnstableApi::class)
internal class LevelsRenderersFactory(
    context: Context,
    private val tap: LevelTap,
) : DefaultRenderersFactory(context) {

    override fun buildAudioSink(
        context: Context,
        enableFloatOutput: Boolean,
        enableAudioOutputPlaybackParameters: Boolean,
    ): AudioSink {
        val tee = TeeAudioProcessor(tap)
        // DefaultAudioProcessorChain applies the given processors first, then silence skipping
        // and Sonic. Tapping before those two keeps gapless and playback-rate handling untouched.
        val chain = DefaultAudioSink.DefaultAudioProcessorChain(tee)
        return DefaultAudioSink.Builder(context)
            .setEnableFloatOutput(enableFloatOutput)
            .setEnableAudioOutputPlaybackParameters(enableAudioOutputPlaybackParameters)
            .setAudioProcessorChain(chain)
            .setAudioOffloadSupportProvider { _, _ -> AudioOffloadSupport.DEFAULT_UNSUPPORTED }
            .build()
    }
}
