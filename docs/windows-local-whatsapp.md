# Windows local WhatsApp — deployment and verification

## Embedded WhatsApp for Windows

The Windows installer includes the existing Baileys-based WhatsApp add-on.
Electron starts it automatically on a private loopback-only port, generates a
fresh process-local API key, and starts the existing local Next.js server with
that configuration. No Railway account, additional Node installation, or
developer's computer is needed for WhatsApp delivery. An internet connection
is still required to reach WhatsApp and the application's existing Supabase
database. The WhatsApp integration is unofficial; avoid unsolicited messages
and follow WhatsApp's terms and recipients' consent.

The session and idempotency ledger are persisted under
`userData/whatsapp/sessions` outside the installer. Closing the app shuts down
the service without logging out. An admin of each installation should pair
their own WhatsApp once via the existing WhatsApp settings QR/code UI.
The existing Railway session is not copied automatically; re-pair on Windows.
Do not delete the old volume or local session directory as part of a rollout.

Scheduled reminders continue to be queued by GitHub Actions/Vercel, but the
cloud cron no longer sends messages. The signed-in Windows admin's local
worker checks the automatic-sending setting and linked WhatsApp status, then
atomically claims one due record. An unknown result stays blocked for review;
old pending rows with an error and confirmed retryable failures require
review rather than automatically replaying an uncertain send on another PC.
Each installation's shared database authorization remains unchanged; this
does not introduce a multi-tenant database architecture. If a business uses
multiple Windows devices, any linked, authorized admin device can claim a
new due reminder from that business's existing queue. When no admin device
is open and online, reminders stay queued.

Manual sends use the existing unique notification idempotency key as a
database reservation before contacting the local add-on. Existing image and
PDF base64 attachments are supported; remote file URLs are rejected on Windows
to prevent unauthorized reads of the customer's local network and files.
The web version does not deliver or pair WhatsApp directly; use Windows.
Other published application APIs, accounting, archiving and updates remain
unchanged.

### Safe rollout

1. Run the Windows development build/test workflow and check its artifact on a
   test Windows machine. Smoke tests do not initialize or pair real WhatsApp.
2. Confirm one authorized admin can pair a test account, send to a consenting
   test recipient, restart without having to re-pair, and process a test
   scheduled notification exactly once across two devices.
3. Deploy the new queue-only cloud cron before distributing the new Windows
   version. This prevents the former Railway worker from competing for jobs.
   Do not turn on the old hosted sender or release a client while the old
   cloud sender is active.
4. Review old failed or uncertain notifications before any retry. Do not
   erase the Railway volume or reinitialize the same persistent ledger.
5. Use the existing signed Windows release workflow only after review and testing.

