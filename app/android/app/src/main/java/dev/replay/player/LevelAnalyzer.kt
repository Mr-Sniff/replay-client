package dev.replay.player

import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.max
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Turns PCM frames from [LevelTap] into the 'levels' payload: overall RMS, a fast peak follower,
 * 8 auto-gained log-spaced bands, a bass-onset flag and a mid/side vocal estimate.
 *
 * DSP only: no Android or player objects, no allocations while audio is flowing. One instance is
 * only ever touched by the audio thread (except [reset] / the volatile reads from the UI thread).
 */
@OptIn(UnstableApi::class)
internal class LevelAnalyzer(private val ring: LevelRing) {

    companion object {
        /** Analysis window in samples (~23 ms at 44.1 kHz). */
        const val WINDOW = 1024

        /**
         * Hop between windows. No overlap: ~43 analyses per second, still above the 30 Hz the UI
         * polls, at half the FFT work of 50 % overlap. Time constants scale with the hop.
         */
        const val HOP = WINDOW

        const val BAND_COUNT = 8

        private const val FFT_SIZE = WINDOW
        private const val BAND_LOW_HZ = 60f
        private const val BAND_HIGH_HZ = 12_000f

        private const val RMS_TIME_S = 0.080f
        private const val PEAK_RELEASE_S = 0.120f
        private const val BAND_ATTACK_S = 0.030f
        private const val BAND_RELEASE_S = 0.180f
        private const val BAND_AGC_DECAY_S = 5.0f
        private const val BEAT_AVERAGE_S = 1.0f
        private const val BEAT_RATIO = 1.18f
        private const val BEAT_MIN_AMPLITUDE = 0.004f
        private const val BEAT_MIN_INTERVAL_S = 0.26f

        /* Vocal estimate: mid minus a scaled side, summed over the singing range only. */
        private const val VOCAL_LOW_HZ = 250f
        private const val VOCAL_HIGH_HZ = 4_000f
        private const val VOCAL_CORE_LOW_HZ = 300f
        private const val VOCAL_CORE_HIGH_HZ = 3_400f
        private const val VOCAL_SIDE_K = 1.2f
        private const val VOCAL_CORE_GAIN = 1.5f
        private const val VOCAL_ATTACK_S = 0.030f
        private const val VOCAL_RELEASE_S = 0.150f
    }

    /** Frames (for all channels) written since the last flush. Read by the UI thread. */
    @Volatile
    var framesSinceFlush: Long = 0L
        private set

    /** Input sample rate of the current epoch, 0 until the sink is configured. */
    @Volatile
    var sampleRate: Int = 0
        private set

    /** Completed analysis windows; read by the battery breakdown. */
    @Volatile
    var analysisFrames: Long = 0L
        private set

    private var channelCount = 0
    private var bytesPerSample = 0
    private var supported = false

    private val mono = FloatArray(WINDOW)
    private val mid = FloatArray(WINDOW)
    private val side = FloatArray(WINDOW)
    private var monoFill = 0

    /* Per-epoch coefficients, derived from the sample rate in [flush]. */
    private var rmsCoef = 0f
    private var attackCoef = 0f
    private var releaseCoef = 0f
    private var peakDecay = 0f
    private var agcDecay = 0f
    private var beatAverageCoef = 0f
    private var beatMinFrames = 0L
    private var vocalAttackCoef = 0f
    private var vocalReleaseCoef = 0f

    /* Smoothing / auto-gain state. */
    private var rmsSmooth = 0f
    private var peakFollower = 0f
    private val bandMax = FloatArray(BAND_COUNT)
    private val bandValue = FloatArray(BAND_COUNT)
    private val bandRaw = FloatArray(BAND_COUNT)
    private var bassAverage = 0f
    private var lastBeatFrame = Long.MIN_VALUE / 4
    private var vocalValue = 0f

    /* FFT scratch and tables (fixed 1024-point radix-2). */
    private val re = FloatArray(FFT_SIZE)
    private val im = FloatArray(FFT_SIZE)
    private val hann = FloatArray(FFT_SIZE) { i ->
        (0.5 * (1.0 - cos(2.0 * Math.PI * i / (FFT_SIZE - 1)))).toFloat()
    }
    private val cosTable = FloatArray(FFT_SIZE / 2) { k ->
        cos(2.0 * Math.PI * k / FFT_SIZE).toFloat()
    }
    private val sinTable = FloatArray(FFT_SIZE / 2) { k ->
        sin(2.0 * Math.PI * k / FFT_SIZE).toFloat()
    }
    private val bitReverse = IntArray(FFT_SIZE) { i ->
        Integer.reverse(i) ushr (32 - Integer.numberOfTrailingZeros(FFT_SIZE))
    }
    private val bandStart = IntArray(BAND_COUNT)
    private val bandEnd = IntArray(BAND_COUNT)
    /** Per-bin power of the mid window, kept between the mid and side FFTs. */
    private val midPower = FloatArray(FFT_SIZE / 2)
    /** Per-bin vocal weighting (1 outside 300–3400 Hz, VOCAL_CORE_GAIN inside). */
    private val vocalWeight = FloatArray(FFT_SIZE / 2)
    private var vocalWeightSum = 1f
    private var vocalStart = 0
    private var vocalEnd = 0

    /**
     * New stream epoch (initial configure, seek, gapless transition, end of stream): the frame
     * counter restarts at zero, so any frame not yet consumed is meaningless.
     */
    @Synchronized
    fun flush(sampleRateHz: Int, channels: Int, encoding: Int) {
        sampleRate = sampleRateHz
        channelCount = channels.coerceAtLeast(0)
        bytesPerSample = when (encoding) {
            C.ENCODING_PCM_16BIT -> 2
            C.ENCODING_PCM_FLOAT -> 4
            else -> 0
        }
        supported = sampleRateHz > 0 && channelCount > 0 && bytesPerSample > 0
        framesSinceFlush = 0L
        monoFill = 0
        resetState()
        configureBands()
        ring.reset()
    }

    /** Cheap restart used when the visualizer is switched on; keeps the current audio format. */
    @Synchronized
    fun reset() {
        framesSinceFlush = 0L
        monoFill = 0
        resetState()
        ring.reset()
    }

    /** Called on the playback thread for every buffer the tee sees. */
    @Synchronized
    fun handleBuffer(buffer: ByteBuffer) {
        if (!supported || bytesPerSample == 0) return
        val bytesPerFrame = channelCount * bytesPerSample
        if (bytesPerFrame <= 0) return
        val frames = buffer.remaining() / bytesPerFrame
        if (frames <= 0) return

        buffer.order(ByteOrder.LITTLE_ENDIAN)
        val isFloat = bytesPerSample == 4
        var frame = 0
        while (frame < frames) {
            var sum = 0f
            var first = 0f
            var second = 0f
            var channel = 0
            while (channel < channelCount) {
                val sample = if (isFloat) buffer.getFloat() else buffer.getShort() / 32_768f
                if (channel == 0) first = sample
                if (channel == 1) second = sample
                sum += sample
                channel++
            }
            val value = sum / channelCount
            mono[monoFill] = value
            if (channelCount >= 2) {
                mid[monoFill] = (first + second) * 0.5f
                side[monoFill] = (first - second) * 0.5f
            } else {
                // Mono: there is no side signal, so the vocal estimate is band-limited mid energy.
                mid[monoFill] = value
                side[monoFill] = 0f
            }
            monoFill++
            framesSinceFlush++
            if (monoFill == WINDOW) {
                analyze()
                // Keep the overlap (none at HOP == WINDOW), drop the rest.
                if (WINDOW > HOP) {
                    System.arraycopy(mono, HOP, mono, 0, WINDOW - HOP)
                    System.arraycopy(mid, HOP, mid, 0, WINDOW - HOP)
                    System.arraycopy(side, HOP, side, 0, WINDOW - HOP)
                }
                monoFill = WINDOW - HOP
            }
            frame++
        }
    }

    private fun resetState() {
        rmsSmooth = 0f
        peakFollower = 0f
        bassAverage = 0f
        lastBeatFrame = Long.MIN_VALUE / 4
        vocalValue = 0f
        bandMax.fill(0f)
        bandValue.fill(0f)
        bandRaw.fill(0f)
        val dt = HOP.toFloat() / sampleRate.coerceAtLeast(1)
        rmsCoef = 1f - exp(-dt / RMS_TIME_S)
        attackCoef = 1f - exp(-dt / BAND_ATTACK_S)
        releaseCoef = 1f - exp(-dt / BAND_RELEASE_S)
        peakDecay = exp(-dt / PEAK_RELEASE_S)
        agcDecay = exp(-dt / BAND_AGC_DECAY_S)
        beatAverageCoef = 1f - exp(-dt / BEAT_AVERAGE_S)
        beatMinFrames = (BEAT_MIN_INTERVAL_S * sampleRate).toLong()
        vocalAttackCoef = 1f - exp(-dt / VOCAL_ATTACK_S)
        vocalReleaseCoef = 1f - exp(-dt / VOCAL_RELEASE_S)
    }

    private fun configureBands() {
        if (sampleRate <= 0) return
        val ratio = Math.pow((BAND_HIGH_HZ / BAND_LOW_HZ).toDouble(), 1.0 / BAND_COUNT)
        val maxBin = FFT_SIZE / 2
        for (band in 0 until BAND_COUNT) {
            val low = BAND_LOW_HZ * Math.pow(ratio, band.toDouble())
            val high = BAND_LOW_HZ * Math.pow(ratio, (band + 1).toDouble())
            val start = ceil(low * FFT_SIZE / sampleRate).toInt().coerceIn(1, maxBin - 1)
            val end = ceil(high * FFT_SIZE / sampleRate).toInt().coerceIn(start + 1, maxBin)
            bandStart[band] = start
            bandEnd[band] = end
        }
        configureVocalBins(maxBin)
    }

    /** Bin range and weighting for the vocal estimate, derived from the sample rate. */
    private fun configureVocalBins(maxBin: Int) {
        vocalWeight.fill(0f)
        val start = ceil(VOCAL_LOW_HZ * FFT_SIZE / sampleRate).toInt().coerceIn(1, maxBin - 1)
        val end = ceil(VOCAL_HIGH_HZ * FFT_SIZE / sampleRate).toInt().coerceIn(start + 1, maxBin)
        vocalStart = start
        vocalEnd = end
        var weightSum = 0f
        for (bin in start until end) {
            val hz = bin * sampleRate.toFloat() / FFT_SIZE
            val weight = if (hz >= VOCAL_CORE_LOW_HZ && hz <= VOCAL_CORE_HIGH_HZ) {
                VOCAL_CORE_GAIN
            } else {
                1f
            }
            vocalWeight[bin] = weight
            weightSum += weight
        }
        vocalWeightSum = weightSum.coerceAtLeast(1f)
    }

    private fun analyze() {
        analysisFrames++
        var sumSquares = 0f
        var windowPeak = 0f
        for (i in 0 until WINDOW) {
            val sample = mono[i]
            sumSquares += sample * sample
            val magnitude = abs(sample)
            if (magnitude > windowPeak) windowPeak = magnitude
        }
        fft(mono)

        val rms = sqrt(sumSquares / WINDOW)
        rmsSmooth += (rms - rmsSmooth) * rmsCoef
        peakFollower = max(windowPeak, peakFollower * peakDecay)

        val scale = 2f / WINDOW
        for (band in 0 until BAND_COUNT) {
            var power = 0f
            val end = bandEnd[band]
            for (bin in bandStart[band] until end) {
                val r = re[bin]
                val i = im[bin]
                power += r * r + i * i
            }
            val bins = (end - bandStart[band]).coerceAtLeast(1)
            val amplitude = sqrt(power / bins) * scale
            bandRaw[band] = amplitude

            val previousMax = bandMax[band]
            bandMax[band] = if (previousMax <= 0f) {
                amplitude.coerceAtLeast(1e-4f)
            } else {
                max(amplitude, previousMax * agcDecay)
            }
            val normalised = (amplitude / bandMax[band]).coerceIn(0f, 1f)
            val current = bandValue[band]
            val coefficient = if (normalised > current) attackCoef else releaseCoef
            bandValue[band] = current + (normalised - current) * coefficient
        }

        val bass = (bandRaw[0] + bandRaw[1]) * 0.5f
        bassAverage += (bass - bassAverage) * beatAverageCoef
        var beat = false
        if (bass > BEAT_MIN_AMPLITUDE &&
            bass > bassAverage * BEAT_RATIO &&
            framesSinceFlush - lastBeatFrame >= beatMinFrames
        ) {
            beat = true
            lastBeatFrame = framesSinceFlush
        }

        // Vocal estimate: the mid signal minus a scaled side signal. Wide/panned instruments live
        // mostly in the side channel, so subtracting it leaves centred singing. Two FFTs per window
        // (mid, then side) keep the same HOP; only the vocal bins are summed.
        fft(mid)
        for (bin in 0 until FFT_SIZE / 2) {
            val r = re[bin]
            val i = im[bin]
            midPower[bin] = r * r + i * i
        }
        fft(side)
        var vocalEnergy = 0f
        for (bin in vocalStart until vocalEnd) {
            val r = re[bin]
            val i = im[bin]
            val residual = midPower[bin] - VOCAL_SIDE_K * (r * r + i * i)
            if (residual > 0f) vocalEnergy += residual * vocalWeight[bin]
        }
        // Weighted average bin amplitude: 0..1-ish and, unlike an AGC value, it keeps phrase-to-
        // phrase dynamics so DotMatrix can rank it honestly over the last 30 s.
        val vocalAmplitude = sqrt(vocalEnergy / vocalWeightSum) * (2f / WINDOW)
        val vocalCoefficient = if (vocalAmplitude > vocalValue) vocalAttackCoef else vocalReleaseCoef
        vocalValue += (vocalAmplitude - vocalValue) * vocalCoefficient

        // The window just analysed covers [framesSinceFlush - WINDOW, framesSinceFlush); its
        // centre (a half hop back) is the timestamp that best matches what is being heard.
        ring.push(framesSinceFlush - WINDOW / 2, rmsSmooth, peakFollower, bandValue, beat, vocalValue)
    }

    /** In-place iterative radix-2 Cooley-Tukey FFT of [input], windowed into [re]/[im]. */
    private fun fft(input: FloatArray) {
        for (i in 0 until FFT_SIZE) {
            re[i] = input[i] * hann[i]
            im[i] = 0f
        }
        for (i in 1 until FFT_SIZE) {
            val j = bitReverse[i]
            if (j > i) {
                var tmp = re[i]; re[i] = re[j]; re[j] = tmp
                tmp = im[i]; im[i] = im[j]; im[j] = tmp
            }
        }
        var length = 2
        while (length <= FFT_SIZE) {
            val half = length / 2
            val step = FFT_SIZE / length
            var start = 0
            while (start < FFT_SIZE) {
                for (k in 0 until half) {
                    val cosValue = cosTable[k * step]
                    val sinValue = sinTable[k * step]
                    val j = start + k + half
                    val tRe = re[j] * cosValue + im[j] * sinValue
                    val tIm = im[j] * cosValue - re[j] * sinValue
                    val aRe = re[start + k]
                    val aIm = im[start + k]
                    re[start + k] = aRe + tRe
                    im[start + k] = aIm + tIm
                    re[j] = aRe - tRe
                    im[j] = aIm - tIm
                }
                start += length
            }
            length = length shl 1
        }
    }
}

/** One analysed 1024-sample window, stamped in input frames since the last flush. */
internal class LevelFrame {
    var stampFrames: Long = 0L
    var rms: Float = 0f
    var peak: Float = 0f
    val bands: FloatArray = FloatArray(LevelAnalyzer.BAND_COUNT)
    var beat: Boolean = false
    /** Mid-minus-side singing-range amplitude, smoothed, 0..1-ish. */
    var vocal: Float = 0f
}

/**
 * Fixed-capacity ring between the audio thread and the ~30 Hz UI poller. Frames are preallocated;
 * [push] and [read] only copy numbers. [read] hands out the newest frame at or before the target
 * stamp (with one reusable output object) and drops anything older.
 */
internal class LevelRing(private val capacity: Int = 128) {

    private val lock = Any()
    private val frames = Array(capacity) { LevelFrame() }
    private var start = 0
    private var size = 0
    private var epochCounter = 0

    /** Incremented on every flush/reset so the UI can rebase its position mapping. */
    val epoch: Int
        get() = synchronized(lock) { epochCounter }

    fun reset() {
        synchronized(lock) {
            start = 0
            size = 0
            epochCounter++
        }
    }

    fun push(stampFrames: Long, rms: Float, peak: Float, bands: FloatArray, beat: Boolean, vocal: Float) {
        synchronized(lock) {
            val index: Int
            if (size < capacity) {
                index = (start + size) % capacity
                size++
            } else {
                index = start
                start = (start + 1) % capacity
            }
            val frame = frames[index]
            frame.stampFrames = stampFrames
            frame.rms = rms
            frame.peak = peak
            frame.beat = beat
            frame.vocal = vocal
            System.arraycopy(bands, 0, frame.bands, 0, frame.bands.size)
        }
    }

    fun read(targetFrames: Long, out: LevelFrame): Boolean {
        synchronized(lock) {
            if (size == 0) return false
            var chosen = -1
            for (i in 0 until size) {
                val frame = frames[(start + i) % capacity]
                if (frame.stampFrames <= targetFrames) {
                    chosen = i
                } else {
                    break
                }
            }
            if (chosen < 0) return false
            if (chosen > 0) {
                start = (start + chosen) % capacity
                size -= chosen
            }
            val frame = frames[start]
            out.stampFrames = frame.stampFrames
            out.rms = frame.rms
            out.peak = frame.peak
            out.beat = frame.beat
            out.vocal = frame.vocal
            System.arraycopy(frame.bands, 0, out.bands, 0, out.bands.size)
            return true
        }
    }
}
