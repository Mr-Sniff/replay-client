package dev.replay.player

import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Handler
import android.os.Looper

data class OutputInfo(val type: String, val name: String?)

/**
 * The output the sound currently goes to, mapped to the EVENTS.md `output.type` names.
 *
 * Android has no "current media route" query that works without a MediaRouter controller, so this
 * follows the routing priority the platform itself uses for media: a connected Bluetooth device
 * wins, then wired, USB, cast/HDMI, car dock, and finally the built-in speaker. AudioDeviceCallback
 * keeps it current when a headset is plugged in or a Bluetooth device connects mid-play.
 */
object AudioOutputTracker {

    private val main = Handler(Looper.getMainLooper())
    private var manager: AudioManager? = null

    @Volatile
    private var current = OutputInfo("speaker", null)

    fun init(context: Context) {
        if (manager != null) return
        val audio = context.applicationContext
            .getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        manager = audio
        refresh()
        try {
            audio.registerAudioDeviceCallback(object : AudioDeviceCallback() {
                override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>?) {
                    refresh()
                }

                override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>?) {
                    refresh()
                }
            }, main)
        } catch (_: Exception) {
            // Without callbacks getDevices() is still sampled whenever a play starts/ends.
        }
    }

    fun current(): OutputInfo = current

    private fun refresh() {
        current = detect()
    }

    private fun detect(): OutputInfo {
        val audio = manager ?: return OutputInfo("speaker", null)
        val devices = try {
            audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
        } catch (_: Exception) {
            emptyArray()
        }
        val bluetooth = devices.firstOrNull { it.type in BLUETOOTH_TYPES }
        val wired = devices.firstOrNull { it.type in WIRED_TYPES }
        val usb = devices.firstOrNull { it.type in USB_TYPES }
        val cast = devices.firstOrNull { it.type in CAST_TYPES }
        val car = devices.firstOrNull { it.type in CAR_TYPES }
        val chosen = bluetooth ?: wired ?: usb ?: cast ?: car ?: devices.firstOrNull {
            it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        }
        if (chosen == null) return OutputInfo("speaker", null)
        val type = typeName(chosen.type)
        return OutputInfo(type, nameFor(type, chosen))
    }

    private fun typeName(type: Int): String = when {
        type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker"
        type in WIRED_TYPES -> "wired"
        type in BLUETOOTH_TYPES -> "bluetooth"
        type in USB_TYPES -> "usb"
        type in CAST_TYPES -> "cast"
        type in CAR_TYPES -> "car"
        else -> "other"
    }

    /** Only hardware names Replay shows, and only for the outputs where they are useful. */
    private fun nameFor(type: String, device: AudioDeviceInfo): String? {
        if (type != "bluetooth" && type != "usb" && type != "cast" && type != "car") return null
        return device.productName?.toString()?.trim()?.takeIf { it.isNotEmpty() }
    }

    private val BLUETOOTH_TYPES = intArrayOf(
        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
    )

    private val WIRED_TYPES = intArrayOf(
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_WIRED_HEADSET,
        AudioDeviceInfo.TYPE_LINE_ANALOG,
        AudioDeviceInfo.TYPE_LINE_DIGITAL,
        AudioDeviceInfo.TYPE_AUX_LINE,
    )

    private val USB_TYPES = intArrayOf(
        AudioDeviceInfo.TYPE_USB_DEVICE,
        AudioDeviceInfo.TYPE_USB_HEADSET,
        AudioDeviceInfo.TYPE_USB_ACCESSORY,
    )

    private val CAST_TYPES = intArrayOf(
        AudioDeviceInfo.TYPE_HDMI,
    )

    private val CAR_TYPES = intArrayOf(
        AudioDeviceInfo.TYPE_DOCK,
    )
}
