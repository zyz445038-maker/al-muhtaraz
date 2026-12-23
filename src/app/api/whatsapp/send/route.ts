export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

import { NextResponse } from 'next/server';
import { getWhatsAppAddonConfig } from '@/lib/whatsappAddonConfig';
import { logError } from '@/lib/eventLogger';
import { sendWhatsAppViaAddon } from '@/lib/whatsappAddonClient';
import { authorizeWhatsAppRequest, isWhatsAppAuthorizationError } from '@/lib/whatsappApiAuth';

export const maxDuration = 60;

export async function POST(request: Request) {
  try {
    if (!await getWhatsAppAddonConfig()) {
      return NextResponse.json({
        success: false, outcome: 'failed',
        error: 'الإرسال متاح من نسخة Windows فقط عند تشغيل خدمة واتساب المحلية.'
      }, { status: 503 });
    }
    const authorization = await authorizeWhatsAppRequest(request);
    if (isWhatsAppAuthorizationError(authorization)) return authorization;
    if (authorization.profile.role !== 'admin'
      && authorization.profile.permissions?.can_send_whatsapp === false) {
      return NextResponse.json({ success: false, error: 'ليس لديك صلاحية إرسال رسائل واتساب.' }, { status: 403 });
    }

    const idempotencyKey = request.headers.get('idempotency-key')?.trim();
    if (!idempotencyKey || !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotencyKey)) {
      return NextResponse.json({ success: false, error: 'مفتاح منع التكرار مطلوب وغير صالح.' }, { status: 400 });
    }

    const body: unknown = await request.json();
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return NextResponse.json({ success: false, error: 'بيانات رسالة واتساب غير صالحة.' }, { status: 400 });
    }
    const { 
      phone, 
      message, 
      mediaUrl, 
      mediaBase64, 
      mediaType, 
      fileName, 
      mimetype, 
      caption, 
      location,
      contract_id, 
      customer_id, 
      recipient_role, 
      notification_type
    } = body as Record<string, unknown>;

    if (typeof phone !== 'string' || (!message && !mediaUrl && !mediaBase64 && !location)) {
      return NextResponse.json({ success: false, error: 'Phone and message or media are required' }, { status: 400 });
    }
    if (message !== undefined && typeof message !== 'string') {
      return NextResponse.json({ success: false, error: 'نص رسالة واتساب غير صالح.' }, { status: 400 });
    }

    // Existing UI provides attachment bytes as base64. Reject remote/file
    // URLs on a customer's PC so an authenticated request cannot read its LAN
    // or local files through the embedded engine.
    if (mediaUrl) {
      return NextResponse.json({
        success: false, outcome: 'failed', error: 'أرفق الملف مباشرة بدلاً من رابط خارجي.'
      }, { status: 400 });
    }

    let cleanPhone = phone.replace(/[^0-9]/g, '');
    if (cleanPhone.startsWith('00966')) {
      cleanPhone = cleanPhone.substring(2);
    }
    if (cleanPhone.startsWith('96605')) {
      cleanPhone = '966' + cleanPhone.substring(4);
    } else if (cleanPhone.startsWith('05')) {
      cleanPhone = '966' + cleanPhone.substring(1);
    } else if (cleanPhone.startsWith('5') && cleanPhone.length === 9) {
      cleanPhone = '966' + cleanPhone;
    }

    if (!/^\d{8,15}$/.test(cleanPhone)) {
      return NextResponse.json({ success: false, outcome: 'failed', error: 'رقم واتساب غير صالح.' }, { status: 400 });
    }

    const messageBody = typeof message === 'string' && message
      ? message : typeof caption === 'string' && caption ? caption : '[media]';
    const db = authorization.supabase;
    const reservation = {
      idempotency_key: idempotencyKey,
      contract_id: typeof contract_id === 'string' && contract_id ? contract_id : null,
      customer_id: typeof customer_id === 'string' && customer_id ? customer_id : null,
      recipient_phone: cleanPhone,
      recipient_name: 'recipient_name' in body && typeof body.recipient_name === 'string'
        ? body.recipient_name : 'مستلم',
      recipient_role: recipient_role === 'employee' || recipient_role === 'admin'
        ? recipient_role : 'customer',
      notification_type: notification_type === 'contract_created'
        ? 'contract_created' : notification_type === 'container_picked_up'
          ? 'container_picked_up' : 'custom_alert',
      message_body: messageBody,
      scheduled_for: new Date().toISOString(),
      status: 'pending',
      delivery_outcome: 'unknown',
      error_message: 'بدأت محاولة الإرسال؛ يجب التأكد من النتيجة قبل الإعادة.'
    };
    // The existing unique DB key provides protection across devices.
    // Do not send if the reservation could not be persisted.
    const inserted = await db.from('notification_logs').insert(reservation).select('id').maybeSingle();
    let logId = inserted.data?.id;
    if (inserted.error) {
      if (inserted.error.code !== '23505') {
        return NextResponse.json({
          success: false, outcome: 'retryable',
          error: 'تعذر إنشاء سجل الإرسال الآمن. لم يتم إرسال الرسالة.'
        }, { status: 503 });
      }
      const existing = await db.from('notification_logs')
        .select('id, recipient_phone, message_body, status, delivery_outcome, error_message')
        .eq('idempotency_key', idempotencyKey).maybeSingle();
      if (existing.error || !existing.data
        || existing.data.recipient_phone !== cleanPhone || existing.data.message_body !== messageBody) {
        return NextResponse.json({
          success: false, outcome: 'unknown', error: 'مفتاح الإرسال مستخدم؛ تحقق من السجل قبل إعادة المحاولة.'
        }, { status: 409 });
      }
      if (existing.data.status === 'sent') {
        return NextResponse.json({ success: true, outcome: 'sent', logPersisted: true, provider: 'desktop' });
      }
      // Retry is safe only if the engine explicitly confirmed that the prior
      // send never started. All unknown or older outcomes remain blocked.
      if (existing.data.delivery_outcome !== 'retryable') {
        return NextResponse.json({
          success: false,
          outcome: existing.data.delivery_outcome === 'failed' ? 'failed' : 'unknown',
          error: existing.data.error_message || 'نتيجة الإرسال السابق غير مؤكدة؛ راجع السجل.'
        }, { status: 409 });
      }
      const claimed = await db.from('notification_logs')
        .update({ status: 'pending', delivery_outcome: 'unknown', error_message: reservation.error_message })
        .eq('id', existing.data.id).eq('status', 'failed')
        .eq('delivery_outcome', 'retryable').select('id').maybeSingle();
      if (claimed.error || !claimed.data) {
        return NextResponse.json({
          success: false, outcome: 'unknown', error: 'هناك محاولة أخرى لمعالجة الرسالة.'
        }, { status: 409 });
      }
      logId = claimed.data.id;
    }
    if (!logId) {
      return NextResponse.json({
        success: false, outcome: 'unknown', error: 'تعذر تأكيد حجز الرسالة؛ لم يبدأ الإرسال.'
      }, { status: 503 });
    }

    const sendResult = await sendWhatsAppViaAddon({
      phone: cleanPhone,
      ...(typeof message === 'string' ? { message } : {}),
      ...(typeof mediaUrl === 'string' ? { mediaUrl } : {}),
      ...(typeof mediaBase64 === 'string' ? { mediaBase64 } : {}),
      ...(typeof mediaType === 'string' ? { mediaType } : {}),
      ...(typeof fileName === 'string' ? { fileName } : {}),
      ...(typeof mimetype === 'string' ? { mimetype } : {}),
      ...(typeof caption === 'string' ? { caption } : {}),
      ...(location && typeof location === 'object' ? { location } : {})
    }, idempotencyKey);

    const finalized = await db.from('notification_logs').update({
      status: sendResult.success ? 'sent' : sendResult.outcome === 'unknown' ? 'pending' : 'failed',
      delivery_outcome: sendResult.outcome,
      sent_at: sendResult.success ? new Date().toISOString() : null,
      error_message: sendResult.error || null
    }).eq('id', logId).eq('delivery_outcome', 'unknown').eq('status', 'pending')
      .select('id').maybeSingle();
    const logPersisted = !finalized.error && Boolean(finalized.data);
    if (!logPersisted) {
      logError('whatsapp.message.log', new Error('Delivery result could not be persisted.'));
      return NextResponse.json({
        ...sendResult,
        outcome: sendResult.success ? 'sent' : 'unknown',
        logPersisted: false,
        logError: 'تعذر حفظ نتيجة الإرسال؛ راجع السجل قبل إعادة المحاولة.',
        provider: 'desktop'
      }, { status: sendResult.success ? 200 : 502 });
    }
    return NextResponse.json({ ...sendResult, logPersisted: true, provider: 'desktop' }, {
      status: sendResult.success ? 200 : 502
    });

  } catch (error: unknown) {
    console.error('Send WhatsApp request failed.');
    const errorMessage = error !== null && typeof error === 'object' && 'message' in error
      && typeof error.message === 'string' ? error.message : undefined;
    return NextResponse.json({
      success: false,
      error: errorMessage
    }, { status: 500 });
  }
}
