import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'dev.replay.player',
  appName: 'Replay',
  webDir: 'dist',
  android: { allowMixedContent: true },
  server: { androidScheme: 'https', cleartext: true },
  plugins: {
    CapacitorHttp: { enabled: true },
    // Draw behind the system bars; the page handles them with env(safe-area-inset-*).
    SystemBars: { initialViewportFitValueHint: 'cover', style: 'DARK' },
  },
};

export default config;
