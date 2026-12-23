export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 60;

import { NextResponse } from 'next/server';
import { authorizeWhatsAppRequest, isWhatsAppAuthorizationError } from '@/lib/whatsappApiAuth';
import { getWhatsAppAddonConfig } from '@/lib/whatsappAddonConfig';
import { dispatchClaimedNotification } from '@/lib/desktopNotificationDispatch';
import { sendWhatsAppText } from '@/lib/whatsappTextSender';

// Restrict this worker to the local Windows runtime and an active admin.
// Supabase access uses the verified user session, not a bundled service key.
export async function POST(request: Request) {
  const addon = await getWhatsAppAddonConfig();
  if (!addon) return NextResponse.json({ success: false, error: 'خدمة Windows المحلية غير متاحة.' }, { status: 503 });

  try {
    const auth = await authorizeWhatsAppRequest(request, true);
    if (isWhatsAppAuthorizationError(auth)) return auth;
    const db = auth.supabase;
    const settings = await db.from('whatsapp_settings')
      .select('auto_send_enabled').limit(1).maybeSingle();
    if (settings.error) throw settings.error;
    if (settings.data?.auto_send_enabled !== true) {
      return NextResponse.json({ success: true, skipped: 'automatic_sending_disabled' });
    }

    // Do not reserve or alter pending records while WhatsApp is disconnected.
    const status = await fetch(addon.baseUrl + '/api/session/status', {
      headers: { Authorization: 'Bearer ' + addon.apiKey },
      signal: AbortSignal.timeout(5000),
      cache: 'no-store',
    });
    const info = await status.json().catch(() => null);
    if (!status.ok || info?.data?.isConnected !== true) {
      return NextResponse.json({ success: true, skipped: 'whatsapp_disconnected' });
    }

    const now = new Date().toISOString();
    // Legacy rows with an error or unknown delivery outcome require review.
    // Never replay those automatically on a different device with a new ledger.
    const due = await db.from('notification_logs')
      .select('id, recipient_phone, message_body, idempotency_key')
      .eq('status', 'pending')
      .is('delivery_outcome', null)
      .is('error_message', null)
      .lte('scheduled_for', now)
      .order('scheduled_for', { ascending: true })
      .limit(1);
    if (due.error) throw due.error;
    const row = due.data?.[0];
    if (!row) return NextResponse.json({ success: true, sent_count: 0 });

    const key = row.idempotency_key || 'notification:' + row.id;
    // Atomic compare-and-set: only one client can claim this row. Record an
    // unknown outcome BEFORE sending. A crash or network failure will leave it
    // blocked for human review, rather than delivering it twice.
    const dispatch = await dispatchClaimedNotification(
      async () => {
        const claim = await db.from('notification_logs')
          .update({
            idempotency_key: key,
            delivery_outcome: 'unknown',
            error_message: 'بدأت معالجة الإشعار؛ لا تعاود الإرسال قبل التحقق من النتيجة.'
          })
          .eq('id', row.id)
          .eq('status', 'pending')
          .is('delivery_outcome', null)
          .is('error_message', null)
          .select('id').maybeSingle();
        if (claim.error) throw claim.error;
        return Boolean(claim.data);
      },
      () => sendWhatsAppText(row.recipient_phone, row.message_body, key),
      async delivery => {
        const outcome = delivery.success ? 'sent' : delivery.outcome || 'failed';
        const update = await db.from('notification_logs').update({
          delivery_outcome: outcome,
          status: outcome === 'sent' ? 'sent' : outcome === 'unknown' ? 'pending' : 'failed',
          sent_at: delivery.success ? new Date().toISOString() : null,
          error_message: delivery.success ? null : delivery.error || 'تعذر تأكيد الإرسال؛ راجع الإشعار قبل المحاولة.'
        }).eq('id', row.id).eq('idempotency_key', key)
          .eq('status', 'pending').eq('delivery_outcome', 'unknown')
          .select('id').maybeSingle();
        return !update.error && Boolean(update.data);
      }
    );
    if (dispatch.state === 'already_claimed') {
      return NextResponse.json({ success: true, skipped: 'already_claimed' });
    }
    if (dispatch.state === 'review_required') {
      return NextResponse.json({ success: false, error: 'تعذر حفظ نتيجة الإرسال؛ يلزم مراجعة الإشعار قبل إعادة المحاولة.' }, { status: 503 });
    }
    return NextResponse.json({
      success: true, sent_count: dispatch.delivery.success ? 1 : 0,
      outcome: dispatch.delivery.success ? 'sent' : dispatch.delivery.outcome || 'failed'
    });
  } catch {
    // Don't expose credentials, customer phone numbers or request content.
    return NextResponse.json({ success: false, error: 'تعذرت معالجة قائمة إشعارات واتساب المحلية.' }, { status: 503 });
  }
}
