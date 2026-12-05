package dev.replay.player

import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import androidx.core.view.WindowCompat
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // Must be registered before super.onCreate(): BridgeActivity builds the bridge there.
        registerPlugin(ReplayPlayerPlugin::class.java)
        super.onCreate(savedInstanceState)
        drawBehindSystemBars()
    }

    /**
     * While a Cast/DLNA renderer owns the sound, the volume rocker adjusts that device instead of
     * the phone's media stream (the on-screen slider in Now playing does the same).
     */
    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (keyCode == KeyEvent.KEYCODE_VOLUME_UP || keyCode == KeyEvent.KEYCODE_VOLUME_DOWN) {
            val service = ServiceHub.current()
            if (service != null && service.isCastingNow()) {
                val delta = if (keyCode == KeyEvent.KEYCODE_VOLUME_UP) 5 else -5
                service.adjustCastVolume(delta)
                return true
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    /**
     * Edge to edge: the app draws behind the status bar and the navigation/gesture bar, which are
     * made transparent. Android 15+ does this by default; older versions need it set. The web page
     * keeps its content clear of the bars through env(safe-area-inset-*) (viewport-fit=cover),
     * which Capacitor's SystemBars passes through to the WebView.
     */
    @Suppress("DEPRECATION")
    private fun drawBehindSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
            window.isStatusBarContrastEnforced = false
        }
    }
}
