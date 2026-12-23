const { randomBytes } = require('node:crypto');
const { mkdir } = require('node:fs/promises');
const path = require('node:path');

const READY_MARKER = /\[desktop-whatsapp-ready\] port=(\d{1,5})\r?\n/;
const STARTUP_TIMEOUT_MS = 20_000;

async function startLocalWhatsApp({ utilityProcess, directory, sessionDir, env, smokeTestMode, log }) {
  await mkdir(sessionDir, { recursive: true });
  const apiKey = randomBytes(32).toString('hex');
  const child = utilityProcess.fork(path.join(directory, 'desktop-entry.cjs'), [], {
    cwd: directory,
    env: {
      ...env,
      NODE_ENV: 'production',
      API_KEY: apiKey,
      PORT: '0',
      SESSION_DIR: sessionDir,
      WHATSAPP_DESKTOP_MODE: '1',
      WHATSAPP_START_SESSION: smokeTestMode ? '0' : '1',
    },
    serviceName: 'Al-Muhtaraz WhatsApp',
    stdio: 'pipe',
  });

  // The service binds port 0 itself; it reports the actual port once listening.
  // Never copy add-on stdout/stderr into desktop logs: QR/session data is private.
  let safeDiagnostic = '';
  let diagnosticBuffer = '';
  let stage = 'process-created';
  const categories = new Set(['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_REQUIRE_ESM', 'ERR_REQUIRE_ASYNC_MODULE', 'ERR_DLOPEN_FAILED', 'ERR_INVALID_ARG_TYPE', 'ERR_UNKNOWN_FILE_EXTENSION', 'EACCES', 'EPERM', 'ENOENT', 'STARTUP_ERROR']);
  const dependencies = new Set(['@whiskeysockets/baileys','whatsapp-rust-bridge','libsignal','sharp','dotenv','express','msedge-tts','pino','qrcode','unknown']);
  child.stderr?.on('data', (chunk) => {
    diagnosticBuffer = (diagnosticBuffer + chunk.toString()).slice(-1024);
    const match = diagnosticBuffer.match(/\[desktop-whatsapp-error\] (ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|ERR_REQUIRE_ESM|ERR_REQUIRE_ASYNC_MODULE|ERR_DLOPEN_FAILED|ERR_INVALID_ARG_TYPE|ERR_UNKNOWN_FILE_EXTENSION|EACCES|EPERM|ENOENT|STARTUP_ERROR) (@whiskeysockets\/baileys|whatsapp-rust-bridge|libsignal|sharp|dotenv|express|msedge-tts|pino|qrcode|unknown)\r?\n/);
    if (match) safeDiagnostic = ' [' + match[1] + ': ' + match[2] + ']';
  });
  let output = '';
  let exitCode;
  child.once('exit', (code) => { exitCode = code; });
  try {
    const port = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => finish(new Error('Local WhatsApp readiness timed out at ' + stage + '.' + safeDiagnostic)), STARTUP_TIMEOUT_MS);
      const onExit = (code) => finish(new Error('Local WhatsApp exited during startup (code ' + code + ', stage ' + stage + ').' + safeDiagnostic));
      const onData = (chunk) => {
        output = (output + chunk.toString()).slice(-2048);
        const match = output.match(READY_MARKER);
        if (match && Number(match[1]) > 0 && Number(match[1]) <= 65535) finish(null, Number(match[1]));
      };
      const onMessage = (message) => {
        if (message?.type === 'desktop-whatsapp-stage' && ['launcher-started', 'module-loaded'].includes(message.stage)) stage = message.stage;
        if (message?.type === 'desktop-whatsapp-error' && categories.has(message.category) && dependencies.has(message.dependency)) {
          safeDiagnostic = ' [' + message.category + ': ' + message.dependency + ']';
          finish(new Error('Local WhatsApp startup error at ' + stage + '.' + safeDiagnostic));
        }
        if (message?.type === 'desktop-whatsapp-ready' && Number.isInteger(message.port) && message.port > 0 && message.port <= 65535) finish(null, message.port);
      };
      function finish(error, result) {
        clearTimeout(timeout);
        child.removeListener('exit', onExit);
        child.removeListener('message', onMessage);
        child.stdout?.removeListener('data', onData);
        child.stdout?.on('data', () => {});
        if (error) reject(error);
        else resolve(result);
      }
      child.once('exit', onExit);
      child.on('message', onMessage);
      child.stdout?.on('data', onData);
    });
    const url = 'http://127.0.0.1:' + port;
    const health = await fetch(url + '/health', { signal: AbortSignal.timeout(3000) });
    if (!health.ok || (await health.json()).status !== 'ok' || exitCode !== undefined) {
      throw new Error('Local WhatsApp health check failed.');
    }
    if (smokeTestMode) {
      const denied = await fetch(url + '/api/session/status', { signal: AbortSignal.timeout(3000) });
      if (denied.status !== 401) throw new Error('Local WhatsApp API must require authentication.');
      const authorized = await fetch(url + '/api/session/status', {
        headers: { Authorization: 'Bearer ' + apiKey },
        signal: AbortSignal.timeout(3000),
      });
      if (!authorized.ok || (await authorized.json()).success !== true) {
        throw new Error('Authenticated local WhatsApp status check failed.');
      }
    }
    log('Local WhatsApp service is ready at ' + url + '.');
    return { child, url, apiKey, hasExited: () => exitCode !== undefined };
  } catch (error) {
    if (exitCode === undefined) child.kill();
    throw error;
  }
}

async function stopLocalWhatsApp(runtime) {
  if (!runtime || runtime.hasExited()) return;
  const child = runtime.child;
  let exitListener;
  const exited = new Promise((resolve) => {
    exitListener = () => resolve();
    child.once('exit', exitListener);
  });
  try {
    await fetch(runtime.url + '/api/internal/shutdown', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + runtime.apiKey },
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
    if (!runtime.hasExited()) {
      let timer;
      await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, 1500); })]);
      clearTimeout(timer);
    }
  } finally {
    child.removeListener('exit', exitListener);
    if (!runtime.hasExited()) child.kill();
  }
}

module.exports = { startLocalWhatsApp, stopLocalWhatsApp };
