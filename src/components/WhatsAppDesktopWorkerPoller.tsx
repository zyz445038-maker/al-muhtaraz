'use client';

import { useEffect } from 'react';
import { supabaseBrowser } from '@/lib/supabaseBrowser';
import { getWhatsAppApiHeaders } from '@/lib/whatsappApiClient';

const WORKER_INTERVAL_MS = 15_000;

export function WhatsAppDesktopWorkerPoller() {
  useEffect(() => {
    if (!navigator.userAgent.toLowerCase().includes('electron/')) return;
    let active = true;
    let running = false;
    const processQueue = async () => {
      if (!active || running) return;
      running = true;
      try {
        const { data: { session } } = await supabaseBrowser.auth.getSession();
        if (!session?.access_token || !active) return;
        await fetch('/api/whatsapp/process-pending', {
          method: 'POST',
          headers: await getWhatsAppApiHeaders(),
          cache: 'no-store',
          signal: AbortSignal.timeout(65_000)
        });
      } catch {
        // Next interval will retry connectivity, not uncertain delivery outcomes.
      } finally {
        running = false;
      }
    };
    void processQueue();
    const timer = window.setInterval(() => void processQueue(), WORKER_INTERVAL_MS);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);
  return null;
}
