import { mount } from 'svelte';
import '@fontsource/manrope/400.css';
import '@fontsource/manrope/500.css';
import '@fontsource/manrope/600.css';
import '@fontsource/manrope/700.css';
import '@fontsource/manrope/800.css';
import './app.css';
import { installDiagnostics } from './lib/diag';
import { cacheReady } from './lib/api/cache';
import App from './App.svelte';

installDiagnostics();

// Start loading the IndexedDB cache mirror immediately; screens await it before peeking.
void cacheReady;

const app = mount(App, {
  target: document.getElementById('app') as HTMLElement,
});

export default app;
