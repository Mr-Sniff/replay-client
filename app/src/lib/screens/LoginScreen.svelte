<script lang="ts">
  import { auth } from '../stores/auth.svelte';
  import { friendlyError } from '../api/subsonic';

  let server = $state('');
  let user = $state('');
  let password = $state('');
  let busy = $state(false);
  let error = $state('');

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (busy) return;
    busy = true;
    error = '';
    try {
      await auth.login(server, user, password);
    } catch (err) {
      error = friendlyError(err);
    } finally {
      busy = false;
    }
  }
</script>

<div class="login-screen">
  <div class="login-inner">
    <div class="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 32 32" width="40" height="40" fill="none">
        <path
          d="M16 5.5a10.5 10.5 0 1 1-10.3 12.5"
          stroke="currentColor"
          stroke-width="2.6"
          stroke-linecap="round"
        />
        <path
          d="M5.2 12v5.8h5.8"
          stroke="currentColor"
          stroke-width="2.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <circle cx="16" cy="16" r="2.6" fill="currentColor" />
      </svg>
    </div>

    <p class="kicker">A player that remembers</p>
    <h1 class="login-title">Replay</h1>
    <p class="hero-line login-line">
      Your own Navidrome library, every listen written down exactly, and the numbers to prove it.
    </p>

    <form class="login-form" onsubmit={submit}>
      <label class="field">
        <span>Server</span>
        <input
          class="input"
          type="text"
          inputmode="url"
          autocomplete="url"
          autocapitalize="none"
          spellcheck="false"
          placeholder="https://music.example.com"
          bind:value={server}
          disabled={busy}
          required
        />
      </label>
      <label class="field">
        <span>Username</span>
        <input
          class="input"
          autocomplete="username"
          autocapitalize="none"
          bind:value={user}
          disabled={busy}
          required
        />
      </label>
      <label class="field">
        <span>Password</span>
        <input
          class="input"
          type="password"
          autocomplete="current-password"
          bind:value={password}
          disabled={busy}
          required
        />
      </label>

      {#if error}
        <div class="error-box" role="alert">{error}</div>
      {/if}

      <button class="btn wide" type="submit" disabled={busy}>
        {busy ? 'Connecting…' : 'Connect'}
      </button>
    </form>

    <p class="login-note">
      Subsonic token login. The password is used once to make a salted token and is never stored
      on the device.
    </p>
  </div>
</div>
