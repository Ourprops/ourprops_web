import { timingSafeEqual } from "node:crypto"

import { renderEmail } from "@/emails/layout"
import { SITE_URL } from "@/lib/site"

// Emails a notification through Resend (docs/notification-emails.md). The database asks for each one through
// /api/notifications/email, and for any that failed through /api/notifications/retry; both land here.
//
// Server only: it uses the service role, which reads email addresses and skips row level security. Nothing that
// identifies the person (their address, or what the email says) is logged: only the notification's id.

export type ClaimedNotification = {
    id: string
    email: string
    type: string
    title: string
    body: string
    action_url: string | null
}

/** The parts of a Supabase client this needs: the service role's, from lib/supabase/service-role.ts */
export type EmailDatabase = {
    rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: { message: string } | null }>
}

export type SendResult = "sent" | "skipped" | "failed"

const RESEND_URL = "https://api.resend.com/emails"

const isForAdmins = (type: string) => type.startsWith("admin.")

// action_url is written by our own database functions, but an email link is worth checking anyway: our own pages only
function linkFor(notification: Pick<ClaimedNotification, "type" | "action_url">, siteUrl: string) {
    const fallback = isForAdmins(notification.type) ? "/admin" : "/account/dashboard"
    const path = notification.action_url
    const safe = path && path.startsWith("/") && !path.startsWith("//") && !path.includes("\\") ? path : fallback
    return new URL(safe, siteUrl).toString()
}

// Subjects are one line, whatever the title holds
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim()

/** The email for a notification: the same words as in the app, and a button to where it happened */
export function renderNotificationEmail(
    notification: Pick<ClaimedNotification, "type" | "title" | "body" | "action_url">,
    siteUrl = SITE_URL,
) {
    const forAdmins = isForAdmins(notification.type)
    const subject = oneLine(notification.title)
    const url = linkFor(notification, siteUrl)
    const button = { label: forAdmins ? "Open in the admin console" : "See the update", url }
    const note = forAdmins
        ? "You're getting this because you're an OurProps admin."
        : "You're getting this because something changed on your OurProps account. All your updates are on your dashboard."

    const html = renderEmail(
        {
            subject,
            preheader: oneLine(notification.body).slice(0, 140),
            heading: subject,
            paragraphs: [notification.body],
            button,
            notes: [note],
        },
        siteUrl.replace(/\/$/, ""),
    )

    // for mail apps that show plain text, and for spam filters, which trust emails that have it
    const text = [subject, "", notification.body, "", `${button.label}: ${url}`, "", note, "", "OurProps · Clear property records for Ghana"].join("\n")

    return { subject, html, text }
}

/** Is this request from our database? It carries the shared secret, compared in constant time. */
export function isFromDatabase(request: Request, secret = process.env.NOTIFICATIONS_WEBHOOK_SECRET) {
    if (!secret) return false
    const given = request.headers.get("authorization") ?? ""
    const expected = `Bearer ${secret}`
    const a = Buffer.from(given)
    const b = Buffer.from(expected)
    return a.length === b.length && timingSafeEqual(a, b)
}

type Mail = { to: string; subject: string; html: string; text: string; idempotencyKey: string }

/** Sends one email through Resend's API. Throws if Resend refuses it or can't be reached. */
export async function sendWithResend(mail: Mail, fetcher: typeof fetch = fetch) {
    const apiKey = process.env.RESEND_API_KEY
    const from = process.env.EMAIL_FROM
    if (!apiKey || !from) throw new Error("RESEND_API_KEY or EMAIL_FROM is not set")

    const response = await fetcher(RESEND_URL, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            // Resend sends an email once per key for 24 hours, so a retry after a lost reply can't send it twice
            "Idempotency-Key": mail.idempotencyKey,
        },
        body: JSON.stringify({ from, to: [mail.to], subject: mail.subject, html: mail.html, text: mail.text }),
        signal: AbortSignal.timeout(10_000),
    })

    if (!response.ok) {
        // Resend's error names the problem (a bad key, an unverified domain), never the recipient
        const detail = await response.json().catch(() => null) as { name?: string; message?: string } | null
        const message = `${detail?.name ?? ""} ${detail?.message ?? ""}`.split(mail.to).join("[recipient]")
        throw new Error(`Resend refused the email: ${response.status} ${message}`.trim())
    }
}

/**
 * Emails one notification, once. Claiming it first means a second request for the same notification (the database
 * asking twice, or the retry overlapping) finds it taken and sends nothing. A failure gives it back for the retry.
 */
export async function sendNotificationEmail(
    database: EmailDatabase,
    notificationId: string,
    send: (mail: Mail) => Promise<void> = (mail) => sendWithResend(mail),
): Promise<SendResult> {
    const { data, error } = await database.rpc("claim_notification_email", { notification_id: notificationId })
    if (error) {
        console.error("Notification email: couldn't claim", { notificationId, error: error.message })
        return "failed"
    }

    const notification = (data as ClaimedNotification[] | null)?.[0]
    // already sent, being sent, out of tries, too old, or the person has no email address
    if (!notification) return "skipped"

    try {
        const { subject, html, text } = renderNotificationEmail(notification)
        await send({ to: notification.email, subject, html, text, idempotencyKey: `notification-${notification.id}` })
        return "sent"
    } catch (sendError) {
        console.error("Notification email: couldn't send", {
            notificationId,
            error: sendError instanceof Error ? sendError.message : "unknown",
        })
        const { error: releaseError } = await database.rpc("notification_email_failed", { notification_id: notificationId })
        if (releaseError) console.error("Notification email: couldn't mark failed", { notificationId, error: releaseError.message })
        return "failed"
    }
}

/** Emails everything that failed or was never asked for, oldest first */
export async function sendDueNotificationEmails(
    database: EmailDatabase,
    send?: (mail: Mail) => Promise<void>,
    maxCount = 20,
) {
    const { data, error } = await database.rpc("notifications_due_for_email", { max_count: maxCount })
    if (error) throw new Error(`Couldn't list notifications to email: ${error.message}`)

    const results: Record<SendResult, number> = { sent: 0, skipped: 0, failed: 0 }
    // one at a time: a handful at most, and Resend limits how fast we may send
    for (const id of (data as string[] | null) ?? []) {
        results[await sendNotificationEmail(database, id, send)] += 1
    }
    return results
}
