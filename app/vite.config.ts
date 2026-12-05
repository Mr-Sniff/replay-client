import { svelte } from '@sveltejs/vite-plugin-svelte'
import { defineConfig } from 'vite'

// scripts/build-apk.sh exports REPLAY_APP_VERSION (0.<commits>-<sha>) before `npm run build`, so
// Settings → App updates can show the installed build before the first server check. A plain
// `npm run dev` / `npm run build` keeps 0.0.0; Android overrides it with PackageManager's value.
const appVersion = process.env.REPLAY_APP_VERSION || '0.0.0'

// https://vite.dev/config/
export default defineConfig({
  plugins: [svelte()],
  define: {
    __APP_VERSION__: JSON.stringify(appVersion),
  },
})
