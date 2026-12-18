import { NextResponse } from "next/server"
import { z } from "zod"

import { isFromDatabase, sendNotificationEmail } from "@/lib/notifications/email"
import { createClient } from "@/lib/supabase/service-role"

const Body = z.object({ notification_id: z.uuid() })

// Called by the database (notifications_request_email, via pg_net) each time a notification is written: emails it.
// Only the database knows the secret, so nobody else can make us send email or learn which notifications exist.
export async function POST(request: Request) {
    if (!isFromDatabase(request)) {
        return NextResponse.json({ error: "Not allowed" }, { status: 401 })
    }

    const parsed = Body.safeParse(await request.json().catch(() => null))
    if (!parsed.success) {
        return NextResponse.json({ error: "Expected a notification_id" }, { status: 400 })
    }

    const result = await sendNotificationEmail(createClient(), parsed.data.notification_id)
    // a failure is retried by the database's schedule (/api/notifications/retry), so the caller has nothing to do
    return NextResponse.json({ result }, { status: result === "failed" ? 502 : 200 })
}
