import { NextResponse } from "next/server"

import { isFromDatabase, sendDueNotificationEmails } from "@/lib/notifications/email"
import { createClient } from "@/lib/supabase/service-role"

// Called by the database every 10 minutes when something is due (request_notification_email_retry, via pg_cron):
// emails notifications that failed, or that were never asked for. Supabase schedules it rather than Vercel Cron,
// which runs at most once a day on the Hobby plan.
export async function POST(request: Request) {
    if (!isFromDatabase(request)) {
        return NextResponse.json({ error: "Not allowed" }, { status: 401 })
    }

    try {
        const results = await sendDueNotificationEmails(createClient())
        return NextResponse.json(results)
    } catch (error) {
        console.error("Notification email retry failed", { error: error instanceof Error ? error.message : "unknown" })
        return NextResponse.json({ error: "Retry failed" }, { status: 500 })
    }
}
