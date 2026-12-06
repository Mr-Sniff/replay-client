'use strict';

/**
 * Linux firewall helpers for casting.
 *
 * Cast devices fetch audio from the LAN relay; a default-deny firewall silently drops those
 * connections, which looks exactly like a TV that cannot reach the PC. Detection needs no root
 * (systemctl / `firewall-cmd --state`). Granting the port does need root: pkexec shows the
 * desktop's own password dialog, and it only ever receives fixed, validated arguments (never a
 * shell string built from renderer input).
 */

const { execFile } = require('node:child_process');

const FIREWALL_TOOLS = new Set(['ufw', 'firewalld']);
const DETECT_TIMEOUT_MS = 4_000;
const PKEXEC_TIMEOUT_MS = 180_000;

/** Run a command without a shell; resolve with its result instead of throwing. */
function run(command, args, timeout = DETECT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, windowsHide: true }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error && typeof error.code === 'number' ? error.code : null,
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
        error: error || null,
      });
    });
  });
}

async function serviceActive(name) {
  const result = await run('systemctl', ['is-active', name]);
  return result.ok && /^active$/i.test(result.stdout);
}

/**
 * The active Linux firewall that blocks the cast relay, or null.
 * ufw and firewalld are checked through systemd first so no root is needed.
 * @param {string} [platform]
 * @returns {Promise<'ufw'|'firewalld'|null>}
 */
async function detectFirewall(platform = process.platform) {
  if (platform !== 'linux') return null;
  if (await serviceActive('ufw')) return 'ufw';
  if (await serviceActive('firewalld')) return 'firewalld';
  // firewalld can run without systemd (containers), where systemctl is unavailable.
  const state = await run('firewall-cmd', ['--state']);
  if (state.ok && /^running$/i.test(state.stdout)) return 'firewalld';
  return null;
}

/**
 * Normalise an IPv4 CIDR to its network address, e.g. 192.168.3.57/24 -> 192.168.3.0/24.
 * Returns null for anything that is not a valid IPv4 CIDR.
 */
function normalizeCidr(cidr) {
  const match = /^((?:\d{1,3}\.){3}\d{1,3})\/(\d{1,2})$/.exec(String(cidr || '').trim());
  if (!match) return null;
  const parts = match[1].split('.').map(Number);
  const prefix = Number(match[2]);
  if (prefix > 32 || parts.some((part) => part > 255)) return null;
  const base = (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (base & mask) >>> 0;
  const octets = [
    network >>> 24,
    (network >>> 16) & 0xff,
    (network >>> 8) & 0xff,
    network & 0xff,
  ];
  return `${octets.join('.')}/${prefix}`;
}

function validateRequest(raw) {
  const tool = raw && raw.tool;
  if (!FIREWALL_TOOLS.has(tool)) return { error: 'Unknown firewall' };
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    return { error: 'Invalid cast relay port' };
  }
  const subnet = normalizeCidr(raw.subnet);
  if (!subnet) return { error: 'Invalid network' };
  return { tool, port, subnet };
}

/** The equivalent command for a terminal, shown when pkexec fails or is cancelled. */
function manualFirewallCommand(tool, port, subnet) {
  if (tool === 'firewalld') {
    return `sudo firewall-cmd --permanent --add-port=${port}/tcp && sudo firewall-cmd --reload`;
  }
  return `sudo ufw allow from ${subnet} to any port ${port} proto tcp`;
}

function describeFailure(result, tool) {
  const code = result.code;
  if (code === 126 || code === 127) return 'Permission was not granted.';
  if (result.error && result.error.code === 'ENOENT') return 'pkexec is not installed.';
  if (result.error && (result.error.killed || result.error.signal)) {
    return 'The password prompt timed out.';
  }
  const detail = (result.stderr || (result.error && result.error.message) || '')
    .split('\n')[0]
    .trim();
  if (detail) return detail;
  return `Could not update ${tool === 'ufw' ? 'ufw' : 'firewalld'}.`;
}

/**
 * Allow the relay port through the detected firewall. pkexec opens the desktop password dialog.
 * @param {{ tool: 'ufw'|'firewalld', port: number, subnet: string }} raw
 * @returns {Promise<{ ok: boolean, error?: string }>}
 */
async function allowFirewallPort(raw) {
  const request = validateRequest(raw || {});
  if (request.error) return { ok: false, error: request.error };
  const { tool, port, subnet } = request;

  if (tool === 'ufw') {
    const result = await run(
      'pkexec',
      ['ufw', 'allow', 'from', subnet, 'to', 'any', 'port', String(port), 'proto', 'tcp'],
      PKEXEC_TIMEOUT_MS,
    );
    if (result.ok) return { ok: true };
    return { ok: false, error: describeFailure(result, tool) };
  }

  // firewalld needs add + reload. Two fixed pkexec calls, never a shell string: the only
  // interpolated value is the port, validated as an integer above.
  const add = await run(
    'pkexec',
    ['firewall-cmd', '--permanent', `--add-port=${port}/tcp`],
    PKEXEC_TIMEOUT_MS,
  );
  if (!add.ok) return { ok: false, error: describeFailure(add, tool) };
  const reload = await run('pkexec', ['firewall-cmd', '--reload'], PKEXEC_TIMEOUT_MS);
  if (!reload.ok) return { ok: false, error: describeFailure(reload, tool) };
  return { ok: true };
}

module.exports = {
  detectFirewall,
  normalizeCidr,
  allowFirewallPort,
  manualFirewallCommand,
};
