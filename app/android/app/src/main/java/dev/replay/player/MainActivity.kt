package dev.replay.player

import android.graphics.Color
import android.os.Build
import android.os.Bundle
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
