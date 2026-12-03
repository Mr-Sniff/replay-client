package dev.replay.player

import android.os.Bundle
import com.getcapacitor.BridgeActivity

class MainActivity : BridgeActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        // Must be registered before super.onCreate(): BridgeActivity builds the bridge there.
        registerPlugin(ReplayPlayerPlugin::class.java)
        super.onCreate(savedInstanceState)
    }
}
