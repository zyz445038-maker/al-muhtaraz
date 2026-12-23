type Delivery = { success: boolean; outcome?: 'sent' | 'failed' | 'retryable' | 'unknown'; error?: string };

// The caller must use an atomic database compare-and-set to implement claim.
// In particular, neither a failed claim nor a lost result may cause a resend.
export async function dispatchClaimedNotification(
  claim: () => Promise<boolean>,
  send: () => Promise<Delivery>,
  finalize: (delivery: Delivery) => Promise<boolean>,
) {
  if (!await claim()) return { state: 'already_claimed' as const };
  let delivery: Delivery;
  try {
    delivery = await send();
  } catch {
    delivery = { success: false, outcome: 'unknown', error: 'تعذر تأكيد نتيجة الإرسال.' };
  }
  try {
    if (!await finalize(delivery)) return { state: 'review_required' as const };
  } catch {
    return { state: 'review_required' as const };
  }
  return { state: 'finalized' as const, delivery };
}
