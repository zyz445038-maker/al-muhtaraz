// The packaged Windows process supplies both values at runtime. Never use a
// public/add-on URL or fall back to a hosted provider in a client installation.
export function isDesktopWhatsAppRuntime(): boolean {
  return process.env.WHATSAPP_DESKTOP_MODE === '1';
}

export async function getWhatsAppAddonConfig(): Promise<{ baseUrl: string; apiKey: string } | null> {
  if (!isDesktopWhatsAppRuntime()) return null;
  const environmentUrl = process.env.WHATSAPP_ADDON_URL?.trim() || '';
  const apiKey = process.env.WHATSAPP_ADDON_API_KEY?.trim() || '';
  if (!environmentUrl || !apiKey) return null;
  try {
    const url = new URL(environmentUrl);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1'
      || !url.port || url.username || url.password || url.pathname !== '/'
      || url.search || url.hash) return null;
    return { baseUrl: url.origin, apiKey };
  } catch {
    return null;
  }
}
