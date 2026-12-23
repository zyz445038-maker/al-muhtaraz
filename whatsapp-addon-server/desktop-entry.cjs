// Electron utility processes enter through CommonJS; use asynchronous import for
// the ESM-only WhatsApp engine, including dependencies with top-level await.
import('./dist/server.js').catch((error) => {
  // Fixed, non-sensitive categories only. Never print raw QR/session data.
  const allowed = new Set([
    'ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND', 'ERR_REQUIRE_ESM',
    'ERR_REQUIRE_ASYNC_MODULE', 'ERR_DLOPEN_FAILED', 'ERR_INVALID_ARG_TYPE',
    'ERR_UNKNOWN_FILE_EXTENSION', 'EACCES', 'EPERM', 'ENOENT',
  ]);
  const category = allowed.has(error?.code) ? error.code : 'STARTUP_ERROR';
  const knownModules = ['@whiskeysockets/baileys', 'whatsapp-rust-bridge', 'libsignal', 'sharp', 'dotenv', 'express', 'msedge-tts', 'pino', 'qrcode'];
  const dependency = knownModules.find(name => String(error?.message || '').includes(name)) || 'unknown';
  console.error('[desktop-whatsapp-error] ' + category + ' ' + dependency);
  process.exitCode = 1;
});
