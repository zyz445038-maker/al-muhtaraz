const fs = require('node:fs/promises');
const path = require('node:path');

async function copyWhatsAppDependencies(source, destination) {
  // electron-builder's dependency filtering can exclude nested node_modules
  // from extraResources. The addon has its own pruned production dependency tree.
  await fs.mkdir(destination, { recursive: true });
  await fs.cp(source, destination, {
    recursive: true,
    force: true,
    filter: (file) => path.basename(file) !== '.bin' && !/^\.env(?:\.|$)/.test(path.basename(file)),
  });

  for (const dependency of ['dotenv', 'express', '@whiskeysockets/baileys', 'qrcode', 'pino', 'msedge-tts', 'whatsapp-rust-bridge']) {
    await fs.access(path.join(destination, dependency, 'package.json'));
  }
}

async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  if (process.platform !== 'win32') {
    throw new Error('Build the Windows WhatsApp runtime on Windows so native dependencies match the target.');
  }
  const source = path.resolve(__dirname, '..', 'whatsapp-addon-server', 'node_modules');
  const addon = path.join(context.appOutDir, 'resources', 'whatsapp-addon-server');
  await fs.access(path.join(addon, 'desktop-entry.cjs'));
  await fs.access(path.join(addon, 'dist', 'server.js'));
  await copyWhatsAppDependencies(source, path.join(addon, 'node_modules'));
  console.log('Packaged and verified embedded WhatsApp production dependencies.');
}

module.exports = afterPack;
module.exports.copyWhatsAppDependencies = copyWhatsAppDependencies;
