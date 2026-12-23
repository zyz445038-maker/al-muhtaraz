const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { mkdtemp, readFile, rm, mkdir, writeFile, access } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { stripTypeScriptTypes } = require('node:module');
const { startLocalWhatsApp, stopLocalWhatsApp } = require('../electron/whatsappRuntime.cjs');

// Pure TypeScript modules have no app/Next dependencies. Use Node's built-in
// type stripper so these tests don't need network access or an actual account.
async function importPureModule(file) {
  const source = stripTypeScriptTypes(await readFile(join(__dirname, '..', file), 'utf8'), { mode: 'strip' });
  return import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
}

test('Windows starts a private process with a random key and shuts it down without logout', async () => {
  const workdir = await mkdtemp(join(tmpdir(), 'muhtaraz-wa-test-'));
  const originalFetch = global.fetch;
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => child.emit('exit', 0);
  let options;
  const logLines = [];
  const calls = [];
  const utilityProcess = {
    fork(entry, args, opts) {
      assert.match(entry, /desktop-entry\.cjs$/);
      options = opts;
      setImmediate(() => {
        child.emit('message', { type: 'desktop-whatsapp-stage', stage: 'launcher-started' });
        child.emit('message', { type: 'desktop-whatsapp-ready', port: 31234 });
      });
      return child;
    }
  };
  global.fetch = async (url, init) => {
    calls.push({ url, auth: init?.headers?.Authorization });
    if (url.endsWith('/health')) return Response.json({ status: 'ok' });
    if (url.endsWith('/api/session/status')) {
      return init?.headers?.Authorization === 'Bearer ' + options.env.API_KEY
        ? Response.json({ success: true })
        : Response.json({}, { status: 401 });
    }
    if (url.endsWith('/api/internal/shutdown')) {
      assert.equal(init.headers.Authorization, 'Bearer ' + options.env.API_KEY);
      setImmediate(() => child.emit('exit', 0));
      return Response.json({ success: true });
    }
    throw new Error('Unexpected request');
  };
  try {
    const runtime = await startLocalWhatsApp({
      utilityProcess, directory: workdir, sessionDir: join(workdir, 'sessions'),
      env: {}, smokeTestMode: true, log: line => logLines.push(line)
    });
    assert.equal(options.env.PORT, '0');
    assert.equal(options.env.WHATSAPP_START_SESSION, '0');
    assert.equal(options.env.WHATSAPP_DESKTOP_MODE, '1');
    assert.match(options.env.API_KEY, /^[a-f0-9]{64}$/);
    assert.equal(runtime.url, 'http://127.0.0.1:31234');
    assert.equal(logLines.some(line => line.includes(options.env.API_KEY)), false);
    await stopLocalWhatsApp(runtime);
    assert.ok(runtime.hasExited());
    assert.equal(calls.some(call => call.url.includes('/logout')), false);
  } finally {
    global.fetch = originalFetch;
    await rm(workdir, { recursive: true, force: true });
  }
});

test('configuration rejects hosted or non-loopback add-ons and has no cloud fallback', async () => {
  const { getWhatsAppAddonConfig } = await importPureModule('src/lib/whatsappAddonConfig.ts');
  const prior = Object.fromEntries(['WHATSAPP_DESKTOP_MODE', 'WHATSAPP_ADDON_URL', 'WHATSAPP_ADDON_API_KEY'].map(key => [key, process.env[key]]));
  try {
    process.env.WHATSAPP_ADDON_API_KEY = 'test-key';
    process.env.WHATSAPP_ADDON_URL = 'http://127.0.0.1:31234';
    delete process.env.WHATSAPP_DESKTOP_MODE;
    assert.equal(await getWhatsAppAddonConfig(), null);
    process.env.WHATSAPP_DESKTOP_MODE = '1';
    assert.deepEqual(await getWhatsAppAddonConfig(), { baseUrl: 'http://127.0.0.1:31234', apiKey: 'test-key' });
    for (const url of ['https://host.example', 'http://192.168.1.1:3000', 'http://127.0.0.1:31234/path', 'http://user@127.0.0.1:31234']) {
      process.env.WHATSAPP_ADDON_URL = url;
      assert.equal(await getWhatsAppAddonConfig(), null);
    }
  } finally {
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value;
  }
});

test('two local workers sharing an atomic reservation send a reminder only once', async () => {
  const { dispatchClaimedNotification } = await importPureModule('src/lib/desktopNotificationDispatch.ts');
  let claimed = false;
  let sends = 0;
  const claim = async () => {
    if (claimed) return false;
    claimed = true;
    return true;
  };
  const send = async () => { sends++; return { success: true, outcome: 'sent' }; };
  const results = await Promise.all([
    dispatchClaimedNotification(claim, send, async () => true),
    dispatchClaimedNotification(claim, send, async () => true),
  ]);
  assert.equal(sends, 1);
  assert.deepEqual(results.map(r => r.state).sort(), ['already_claimed', 'finalized']);
});

test('missing delivery confirmation stays blocked, including failure to save the result', async () => {
  const { dispatchClaimedNotification } = await importPureModule('src/lib/desktopNotificationDispatch.ts');
  let claimed = false;
  let sends = 0;
  const claim = async () => {
    if (claimed) return false;
    claimed = true;
    return true;
  };
  const send = async () => { sends++; throw new Error('Connection lost'); };
  const first = await dispatchClaimedNotification(claim, send, async result => {
    assert.equal(result.outcome, 'unknown');
    return false;
  });
  assert.equal(first.state, 'review_required');
  const second = await dispatchClaimedNotification(claim, send, async () => true);
  assert.equal(second.state, 'already_claimed');
  assert.equal(sends, 1);
});


test('packaging copies the separately pruned WhatsApp dependencies and excludes sensitive env files', async () => {
  const { copyWhatsAppDependencies } = require('./package-whatsapp-runtime.cjs');
  const root = await mkdtemp(join(tmpdir(), 'wa-package-test-'));
  const from = join(root, 'source');
  const to = join(root, 'dest');
  try {
    for (const name of ['dotenv', 'express', '@whiskeysockets/baileys', 'qrcode', 'pino', 'msedge-tts', 'whatsapp-rust-bridge']) {
      const dir = join(from, name);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'package.json'), '{}');
    }
    await writeFile(join(from, 'dotenv', '.env'), 'synthetic-test-marker');
    await copyWhatsAppDependencies(from, to);
    await access(join(to, 'dotenv', 'package.json'));
    await access(join(to, '@whiskeysockets', 'baileys', 'package.json'));
    await assert.rejects(access(join(to, 'dotenv', '.env')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
