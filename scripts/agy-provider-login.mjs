#!/usr/bin/env node
// Invoke in an operator's terminal, never in a Pi tool or managed worker.
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, closeSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { MANAGED_PERSONAL_AGY_SHA256, MANAGED_PERSONAL_AGY_LIVE_LIMITS } from '../dist/worker-host/extensions/_shared/agy-personal-contract.js';
import { addAgyAccount, checkAccountName, DEFAULT_AGY_ACCOUNT, readAgyAccounts } from '../dist/worker-host/extensions/_shared/agy-accounts.js';
import { startLocalEgress } from '../extensions/acp-agent/agy-local-egress.mjs';

// Pi's existing directory may be shared with a trusted group. This exception
// never applies to the dedicated login state or its inputs.
function checkAgentDirectory(directory) {
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o002) !== 0 || realpathSync(directory) !== directory) {
    throw new Error('Expected a canonical, user-owned Pi directory without world write access.');
  }
}

function metadata(file) {
  const stat = lstatSync(file);
  if (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0 || realpathSync(file) !== file) {
    throw new Error('agy enrollment input is not private and canonical.');
  }
  return stat;
}

function stageFile(from, to, limit) {
  const stat = metadata(from);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size === 0 || stat.size > limit) throw new Error('Unexpected agy enrollment file.');
  copyFileSync(from, to);
  chmodSync(to, 0o400);
}

function copyCli(from, to) {
  if (!metadata(from).isDirectory()) throw new Error('No dedicated CLI state was saved.');
  const { cliEntries, cliDepth, cliFileBytes, cliTotalBytes, nameBytes } = MANAGED_PERSONAL_AGY_LIVE_LIMITS;
  let count = 0, bytes = 0, files = 0;
  function visit(source, target, depth) {
    mkdirSync(target, { mode: 0o700 });
    for (const entry of readdirSync(source)) {
      if (++count > cliEntries || depth > cliDepth || Buffer.byteLength(entry) > nameBytes || /[\x00-\x1f\x7f]/.test(entry)) throw new Error('Unrecognized agy CLI layout.');
      const input = path.join(source, entry), output = path.join(target, entry);
      // Do not descend into symlinks or include vendor cache links in the reusable source.
      if (lstatSync(input).isSymbolicLink()) continue;
      const stat = metadata(input);
      if (stat.isDirectory()) visit(input, output, depth + 1);
      else {
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > cliFileBytes || (bytes += stat.size) > cliTotalBytes) throw new Error('Unrecognized agy CLI file.');
        copyFileSync(input, output); chmodSync(output, 0o400); files++;
      }
    }
  }
  visit(from, to, 0);
  if (!files) throw new Error('agy did not save its CLI state.');
}

/** Publish only a fresh source reference after official agy exits; never replace existing operator configuration. */
export function sealAgyProviderLogin(agentDir, work, agy, bwrap, name = DEFAULT_AGY_ACCOUNT) {
  checkAccountName(name);
  checkAgentDirectory(agentDir);
  const config = path.join(agentDir, 'agy-primary.json');
  if (Object.hasOwn(readAgyAccounts(config).accounts, name)) throw new Error('Existing agy configuration was not replaced.');
  const target = mkdtempSync(path.join(agentDir, 'agy-login.'));
  let published = false;
  try {
    const keyring = path.join(target, 'keyring');
    mkdirSync(keyring, { mode: 0o700 });
    stageFile(path.join(work, 'home/.local/share/keyrings/login.keyring'), path.join(keyring, 'login.keyring'), 1024 * 1024);
    stageFile(path.join(work, 'unlock'), path.join(keyring, 'unlock'), 4096);
    copyCli(path.join(work, 'home/.gemini/antigravity-cli'), path.join(target, 'antigravity-cli'));
    addAgyAccount(config, name, { version: 1, agy, bwrap, credentialSource: target });
    published = true;
    return target;
  } catch (error) {
    if (!published) rmSync(target, { recursive: true, force: true });
    throw error;
  }
}

const setupKeyring = `umask 077
mkdir -m 0700 -p "$HOME/.local/share/keyrings"
/usr/bin/timeout 5s /usr/bin/gnome-keyring-daemon --unlock --components=secrets < /run/agy/unlock >/dev/null 2>&1
for attempt in {1..20}; do
  if /usr/bin/dbus-send --session --print-reply --reply-timeout=500 --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.NameHasOwner string:org.freedesktop.secrets | /usr/bin/grep -q 'boolean true'; then
    exec /usr/bin/timeout --foreground -k 3s 15m /run/pi-bridge/agy --sandbox
  fi
  /usr/bin/sleep 0.1
done
exit 1`;

export async function waitForEnrollmentExit(child) {
  // The stock UI must not inherit a usable terminal until we have pinned the
  // namespace init. The inner shell requires an explicit line, not just EOF.
  const exit = once(child, 'exit');
  void exit.catch(() => {}); // A spawn error can arrive while reading startup info.
  const infoPipe = child.stdio[3], startPipe = child.stdio[4];
  startPipe.on('error', () => {}); // The launcher may exit before reading the line.
  let init;
  try {
    let info = '';
    const startupDeadline = setTimeout(() => infoPipe.destroy(new Error('Bubblewrap startup info timed out.')), 10_000);
    try {
      for await (const chunk of infoPipe) {
        info += chunk.toString();
        if (info.length > 4096) throw new Error('Unexpected Bubblewrap startup info.');
      }
    } finally { clearTimeout(startupDeadline); }
    const pid = JSON.parse(info)['child-pid'];
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Invalid Bubblewrap child PID.');
    init = openSync(`/proc/${pid}/stat`, 'r');
    startPipe.end('start\n');
    const result = await exit;
    // The monitor can exit before Linux finishes reaping its PID namespace.
    const stat = Buffer.alloc(4096), deadline = performance.now() + 3000;
    for (;;) {
      let length;
      // Keep the procfs handle rather than repeatedly resolving a reusable PID.
      try { length = readSync(init, stat, 0, stat.length, 0); }
      catch (error) { if (error.code === 'ESRCH' || error.code === 'ENOENT') return result; throw error; }
      const text = stat.toString('utf8', 0, length), state = text[text.lastIndexOf(')') + 2];
      if (state === 'Z' || state === 'X') return result;
      if (performance.now() >= deadline) throw new Error('agy enrollment sandbox did not finish exiting.');
      await delay(10);
    }
  } catch (error) {
    // No valid startup info means the inner shell never got the start line.
    // Reap the exact launcher before closing work state or returning the TTY.
    startPipe.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit.catch(() => {});
    throw error;
  } finally { if (init !== undefined) closeSync(init); }
}

async function login([directory, vendorPath = '/usr/local/bin/agy', launcherPath = '/usr/bin/bwrap', name = DEFAULT_AGY_ACCOUNT]) {
  checkAccountName(name);
  if (process.platform !== 'linux' || !process.stdin.isTTY || !process.stdout.isTTY || process.env.PI_WORKER_HOST_RPC === '1') {
    throw new Error('agy provider sign-in requires your interactive host terminal.');
  }
  if (!directory || !path.isAbsolute(directory) || !path.isAbsolute(vendorPath) || !path.isAbsolute(launcherPath)) throw new Error('Absolute runtime and Pi user directory paths required.');
  const agentDir = realpathSync(directory), agy = realpathSync(vendorPath), bwrap = realpathSync(launcherPath);
  checkAgentDirectory(agentDir);
  if (Object.hasOwn(readAgyAccounts(path.join(agentDir, 'agy-primary.json')).accounts, name)) throw new Error('agy is already configured.');
  const binary = lstatSync(agy), launcher = lstatSync(bwrap);
  if (!binary.isFile() || (binary.mode & 0o7022) !== 0 || binary.size > 512 * 1024 * 1024 ||
      createHash('sha256').update(readFileSync(agy)).digest('hex') !== MANAGED_PERSONAL_AGY_SHA256 ||
      !launcher.isFile() || (launcher.mode & 0o7022) !== 0 || (launcher.uid !== 0 && launcher.uid !== process.getuid())) {
    throw new Error('Expected the pinned stock agy binary and a trusted, non-setuid Bubblewrap executable.');
  }

  // The broker uses a filesystem Unix socket: do not inherit an arbitrarily deep TMPDIR.
  const work = mkdtempSync('/tmp/agy-enroll-');
  let close;
  try {
    const home = path.join(work, 'home'), socket = path.join(work, 'egress.sock');
    mkdirSync(home, { mode: 0o700 });
    for (const [name, value] of Object.entries({ unlock: randomBytes(32).toString('base64url'),
      passwd: `agy:x:${process.getuid()}:${process.getgid()}:agy:/home/agy:/bin/sh\n`, group: `agy:x:${process.getgid()}:\n`,
      'machine-id': `${randomBytes(16).toString('hex')}\n`,
      'bus.conf': '<busconfig><type>session</type><listen>unix:path=/run/agy/bus</listen><auth>EXTERNAL</auth><policy context="default"><allow own="*"/><allow send_destination="*"/><allow receive_sender="*"/></policy></busconfig>\n' })) {
      writeFileSync(path.join(work, name), value, { mode: 0o400, flag: 'wx' });
    }
    close = await startLocalEgress(socket, 'sign-in');
    const args = ['--unshare-user', '--unshare-pid', '--unshare-ipc', '--unshare-uts', '--unshare-net', '--die-with-parent', '--info-fd', '3', '--clearenv',
      '--setenv', 'HOME', '/home/agy', '--setenv', 'XDG_RUNTIME_DIR', '/run/agy', '--setenv', 'PATH', '/usr/local/bin:/usr/bin:/bin',
      '--setenv', 'TERM', 'xterm-256color', '--setenv', 'HTTPS_PROXY', 'http://127.0.0.1:18443',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/home', '--dir', '/run/agy',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--bind', home, '/home/agy', '--ro-bind', agy, '/run/pi-bridge/agy',
      '--ro-bind', realpathSync('/etc/ssl/certs/ca-certificates.crt'), '/etc/ssl/certs/ca-certificates.crt',
      '--ro-bind', socket, '/run/pi-bridge/egress.sock', '--ro-bind', fileURLToPath(new URL('../extensions/acp-agent/agy-local-egress.mjs', import.meta.url)), '/run/pi-bridge/egress.mjs',
      ...['passwd', 'group', 'machine-id'].flatMap(name => ['--ro-bind', path.join(work, name), `/etc/${name}`]),
      ...['unlock', 'bus.conf'].flatMap(name => ['--ro-bind', path.join(work, name), `/run/agy/${name}`]),
      '--chdir', '/home/agy', '--', '/bin/bash', '-ceu', 'IFS= read -r start <&4 && [[ $start == start ]] || exit 1; exec 4<&-; exec "$@"', 'agy-enroll-start',
      '/usr/bin/node', '/run/pi-bridge/egress.mjs', 'inside', '/usr/bin/dbus-run-session', '--config-file=/run/agy/bus.conf', '--', '/bin/bash', '-ceu', setupKeyring];
    console.error('Use the official agy prompts for your dedicated, authorized account. Do not enable billing or send a model prompt. Exit agy when sign-in completes.');
    const child = spawn(bwrap, args, { cwd: work, stdio: ['inherit', 'inherit', 'inherit', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin' } });
    let interrupted = false;
    const stop = () => { interrupted = true; child.kill('SIGTERM'); };
    const signals = ['SIGTERM', 'SIGINT', 'SIGQUIT', 'SIGHUP'];
    for (const signal of signals) process.on(signal, stop);
    try {
      const [code] = await waitForEnrollmentExit(child);
      if (interrupted || code !== 0) throw new Error('agy sign-in did not complete. Nothing enrolled.');
    } finally { for (const signal of signals) process.off(signal, stop); }
    sealAgyProviderLogin(agentDir, work, agy, bwrap, name);
    console.error(`Saved dedicated agy login: ${name}. Use /agy:accounts in Pi to manage it.`);
  } finally {
    try { await close?.(); } finally { rmSync(work, { recursive: true, force: true }); }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await login(process.argv.slice(2)); }
  catch (error) {
    // Never echo vendor output or exception details from filesystem or profile parsing.
    process.exitCode = 1;
    console.error('agy enrollment refused or incomplete. Use /agy:login in Pi and check the runtime prerequisites; existing configuration was not replaced.');
  }
}
