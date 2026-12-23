import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import { authenticateApiKey } from './middleware/auth.js';
import { sessionRouter } from './routes/sessionRoutes.js';
import { messageRouter } from './routes/messageRoutes.js';
import { sessionManager } from './engine/sessionManager.js';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const desktopMode = process.env.WHATSAPP_DESKTOP_MODE === '1';
const PORT = desktopMode ? 0 : Number(process.env.PORT || 5050);

if (!process.env.API_KEY?.trim()) {
  throw new Error('API_KEY must be configured before starting the WhatsApp add-on server.');
}

// Enable CORS and JSON parsing
if (!desktopMode) app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ extended: true, limit: '50mb' }));

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

// Serve interactive UI test scanner at root and /scanner
app.get(['/', '/scanner'], (req, res) => {
  let filePath = path.join(__dirname, '../test-scanner.html');
  if (!fs.existsSync(filePath)) {
    filePath = path.join(process.cwd(), 'test-scanner.html');
  }
  
  if (fs.existsSync(filePath)) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(fs.readFileSync(filePath, 'utf8'));
  } else {
    res.send('<h1>WhatsApp Add-on Server is Running</h1><p>API is active</p>');
  }
});

const VOICE_MAP: Record<string, string> = {
  zariyah: 'ar-SA-ZariyahNeural',
  hamed: 'ar-SA-HamedNeural',
  fatima: 'ar-AE-FatimaNeural',
  salma: 'ar-EG-SalmaNeural'
};

// 🎙️ High-Speed Cloud Neural Voice Endpoint (Free, 100% human authenticity, no API key required for fast audio preview)
if (desktopMode) app.use('/api/voice', authenticateApiKey);
app.get('/api/voice/neural-tts', async (req, res) => {
  try {
    const text = req.query.text as string;
    const voiceKey = (req.query.voice as string) || 'zariyah';
    const rate = (req.query.rate as string) || '+0%';

    if (!text || !text.trim()) {
      return res.status(400).json({ error: 'Text query parameter is required' });
    }

    const voiceId = VOICE_MAP[voiceKey] || VOICE_MAP.zariyah;
    const tts = new MsEdgeTTS();
    await tts.setMetadata(voiceId, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);

    let rateFactor = 1.0;
    if (rate) {
      const cleanNum = parseFloat(rate.replace('%', '').trim());
      if (!isNaN(cleanNum)) {
        rateFactor = Math.max(0.5, Math.min(2.0, 1.0 + (cleanNum / 100)));
      }
    }
    const { audioStream } = tts.toStream(text, { rate: rateFactor });

    const chunks: Buffer[] = [];
    audioStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    audioStream.on('end', () => {
      const buffer = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Length', buffer.length.toString());
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(buffer);
    });
    audioStream.on('error', (err: any) => {
      console.error('Audio stream error:', err);
      res.status(500).json({ error: 'Audio synthesis failed', details: err?.message });
    });
  } catch (err: any) {
    console.error('TTS endpoint error:', err);
    res.status(500).json({ error: 'TTS Server Error', details: err?.message });
  }
});

// Protect WhatsApp session & messages routes with API Key middleware
app.use('/api/session', authenticateApiKey, sessionRouter);
app.use('/api/messages', authenticateApiKey, messageRouter);

// Start HTTP Server
const server = app.listen(PORT, desktopMode ? '127.0.0.1' : '0.0.0.0', async () => {
  const address = server.address();
  if (desktopMode && address && typeof address !== 'string') {
    console.log('[desktop-whatsapp-ready] port=' + address.port);
    const parent = (process as NodeJS.Process & { parentPort?: { postMessage: (message: unknown) => void } }).parentPort;
    parent?.postMessage({ type: 'desktop-whatsapp-ready', port: address.port });
  }
  console.log(`=======================================================`);
  console.log(`🚀 [WhatsApp & Voice Server] Running on port ${PORT}`);
  console.log(`🔑 [Auth] API Key Security: ${process.env.API_KEY ? 'ENABLED' : 'DISABLED'}`);
  console.log(`🎙️ [Voice] Neural TTS Endpoint: Active at /api/voice/neural-tts`);
  console.log(`=======================================================`);

  // Auto-initialize session on startup (restores session if exists, or waits for QR scan)
  if (process.env.WHATSAPP_START_SESSION === '0') return;
  try {
    await sessionManager.initSession();
  } catch (err) {
    console.error('Initial session start error:', err);
  }
});

// Internal endpoint is available only on the loopback-bound desktop runtime.
if (desktopMode) {
  app.post('/api/internal/shutdown', authenticateApiKey, async (_req, res) => {
    try {
      await sessionManager.shutdown();
      res.json({ success: true });
      server.close(() => process.exit(0));
      server.closeIdleConnections?.();
    } catch {
      res.status(500).json({ success: false });
    }
  });
}
