# Notification emails

Every notification is emailed as well as shown in the app, through [Resend](https://resend.com). Sign-in emails (password reset, confirm signup) are separate: Supabase sends those through its own SMTP settings (docs/auth-emails.md).

## Who is told what

**Owners** get an email for every update they see on their dashboard: the review starting, changes requested, approved, suspended, a checkpoint flagged, and their identity document's outcome (docs/admin.md, section 5). The email says what the app says, with a button to the page.

**Admins** get an email, and nothing in the app yet, when:

| Type | When | Not when |
|---|---|---|
| `admin.property_submitted` | An owner submits a property | |
| `admin.property_resubmitted` | An owner sends a property back after changes were requested | |
| `admin.overlap_detected` | Either of the above, and its boundary overlaps a submitted property in a way nobody has looked at yet (`detected`) | The overlap is with a draft (admins can't see drafts), or is already `investigating` or resolved |
| `admin.identity_submitted` | An owner adds or replaces an identity document while one of their properties is `submitted` or `under_review` | Their property is waiting on them (they resubmit next, which tells admins), or they have none in review yet |

Overlaps are not told as they are found: boundaries are saved over and over while a draft is drawn.

Like owners' notifications, admins' never hold an ID number, a document's contents or a person's name: a property's name and reference, and a link to its review page. Every admin (`profiles.role = 'admin'`) is told.

## How it works

```text
review function or trigger ──writes──▶ notifications
                                             │ after insert: notifications_request_email (pg_net, after commit)
                                             ▼
                              POST /api/notifications/email  { notification_id }   (Bearer secret)
                                             │ claim_notification_email: sets emailed_at, returns the address
                                             ▼
                                        Resend API  (Idempotency-Key: notification-<id>)
                                             │ on failure: notification_email_failed (emailed_at back to null)
                                             ▼
pg_cron, every 10 minutes ──if anything is due──▶ POST /api/notifications/retry ──▶ the same, for each
```

- **Sent once.** The claim is one update that only matches while `emailed_at` is empty, so a second request for the same notification finds it taken. Resend's idempotency key covers the case where Resend sent it but the reply was lost.
- **Retried, then given up.** Failed sends, and notifications whose request never arrived (5 minutes on), are tried again every 10 minutes, up to 3 tries and for 24 hours. After that it stays in the app only. The retry is scheduled by Supabase (`pg_cron`), not Vercel Cron, which runs at most once a day on the Hobby plan, and it only calls the app when something is due.
- **An email never undoes what caused it.** If asking for the email fails inside the database, it's a warning, and the property change still goes through. The retry picks it up.
- **Nothing personal is logged.** The routes log the notification's id and the error, never the address or what the email says.
- **Notifications from before this was built are not sent.** The migration marks them as out of tries.

| Where | What |
|---|---|
| `supabase/migrations/20261218120000_notification_emails.sql` | Admin notifications, the request trigger, the claim, the retry schedule |
| `lib/notifications/email.ts` | Renders the email, checks the secret, sends through Resend |
| `app/api/notifications/email/route.ts`, `app/api/notifications/retry/route.ts` | What the database calls |
| `emails/layout.ts` | The same design as the sign-in emails |

Known gap: if the app crashes between claiming a notification and sending it, that notification isn't emailed (it looks sent). It is still in the app.

## Setting it up

### 1. Resend

1. **Domains → Add domain.** Add the DNS records Resend shows. They are a DKIM key at `resend._domainkey` and records on a `send.` subdomain for bounces, so your Zoho mail (MX and SPF on the root domain) is unaffected.
2. **API Keys → Create.** Permission: *Sending access*, for that domain only.

### 2. Vercel (Settings → Environment Variables, Production)

| Name | Value |
|---|---|
| `RESEND_API_KEY` | The key from step 1 |
| `EMAIL_FROM` | e.g. `OurProps <updates@yourdomain>`, on the verified domain |
| `NOTIFICATIONS_WEBHOOK_SECRET` | A long random string: `openssl rand -hex 32` |
| `SUPABASE_SERVICE_ROLE_KEY` | Already set |
| `NEXT_PUBLIC_SITE_URL` | The live address, for the links in emails |

Redeploy after adding them.

### 3. Supabase

Push the migration (`supabase db push`). It turns on `pg_net` and `pg_cron`. Then, in the **SQL editor**, store the app's address and the same secret in Vault:

```sql
select vault.create_secret('https://yourdomain', 'notifications_site_url');
select vault.create_secret('<the NOTIFICATIONS_WEBHOOK_SECRET value>', 'notifications_webhook_secret');
```

Until both are set, nothing is emailed. To change one later: `select vault.update_secret((select id from vault.secrets where name = 'notifications_site_url'), 'https://new-address');`

If Vercel's Deployment Protection covers production, the database's requests are refused: it protects preview deployments only by default, which is fine.

### Checking it works

- **Send one:** have a test owner submit a property. Every admin should get "New property to review".
- **What the database asked for:** `select status_code, content, created from net._http_response order by created desc limit 10;` (kept for a few hours).
- **Each notification:** `select type, emailed_at, email_failed, email_attempts from notifications order by created_at desc limit 20;`
- **The retry schedule:** `select status, return_message, start_time from cron.job_run_details order by start_time desc limit 10;`
- **What Resend sent:** Resend's dashboard, **Emails**.

### Locally

The database runs in Docker, so it reaches your dev server at `host.docker.internal`, not `localhost`. Set the two secrets as above with `http://host.docker.internal:3000`, and put a Resend key and `EMAIL_FROM` in `.env.local`. While your domain isn't verified, Resend only delivers to your own address from `onboarding@resend.dev`. Without the secrets nothing is asked for, and the in-app updates work as before.
