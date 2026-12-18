// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
    type ClaimedNotification,
    type EmailDatabase,
    isFromDatabase,
    renderNotificationEmail,
    sendDueNotificationEmails,
    sendNotificationEmail,
    sendWithResend,
} from "@/lib/notifications/email"
import { LOGO_URL } from "@/emails/layout"
import { countUnseenNotifications, listRecentNotifications } from "@/lib/supabase/notifications"

// the routes' service role client
const rpc = vi.hoisted(() => vi.fn())
vi.mock("@/lib/supabase/service-role", () => ({ createClient: () => ({ rpc }) }))

const SITE = "https://ourprops.com"
const SECRET = "test-secret-123"

const ownerUpdate: ClaimedNotification = {
    id: "0b6f3b8e-6f3a-4c55-9b1e-6a2b1e7c4d10",
    email: "ama@example.test",
    type: "property.approved",
    title: "Your property is verified",
    body: "Plot at Oyarifa is now shown as verified.",
    action_url: "/account/dashboard/properties/abc",
}

const adminAlert: ClaimedNotification = {
    ...ownerUpdate,
    id: "5d0c9a7e-2f1b-4b8e-8c3d-1a2b3c4d5e6f",
    email: "kofi@example.test",
    type: "admin.property_submitted",
    title: "New property to review",
    body: "Plot at Oyarifa (PROP-ab12cd) was submitted and is waiting in the review queue.",
    action_url: "/admin/properties/abc",
}

// A stand-in for the service role client: answers each database function from a table of replies
function fakeDatabase(replies: Record<string, unknown> = {}) {
    const calls: { fn: string; args?: Record<string, unknown> }[] = []
    const database: EmailDatabase = {
        rpc: async (fn, args) => {
            calls.push({ fn, args })
            const reply = replies[fn]
            if (reply instanceof Error) return { data: null, error: { message: reply.message } }
            return { data: typeof reply === "function" ? reply(args) : reply ?? null, error: null }
        },
    }
    return { database, calls }
}

const request = (authorization?: string, body: unknown = {}) =>
    new Request("http://localhost:3000/api/notifications/email", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(authorization ? { Authorization: authorization } : {}) },
        body: JSON.stringify(body),
    })

beforeEach(() => {
    vi.stubEnv("NOTIFICATIONS_WEBHOOK_SECRET", SECRET)
    vi.stubEnv("RESEND_API_KEY", "re_test")
    vi.stubEnv("EMAIL_FROM", "OurProps <updates@ourprops.com>")
    vi.spyOn(console, "error").mockImplementation(() => {})
})

afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
})

describe("the notification email", () => {
    it("says what the app says, and links to the page on our site", () => {
        const { subject, html, text } = renderNotificationEmail(ownerUpdate, SITE)
        expect(subject).toBe("Your property is verified")
        expect(html).toContain("Plot at Oyarifa is now shown as verified.")
        expect(html).toContain('href="https://ourprops.com/account/dashboard/properties/abc"')
        expect(html).toContain("See the update")
        expect(text).toContain("See the update: https://ourprops.com/account/dashboard/properties/abc")
    })

    it("fills in the site's address, not Supabase's {{ }} variables, which nobody would fill in", () => {
        const { html } = renderNotificationEmail(ownerUpdate, SITE)
        expect(html).not.toContain("{{")
        expect(html).toContain('href="https://ourprops.com"')
    })

    it("shows the PNG logo from Supabase Storage at its own shape, so it loads in any inbox, before the site is live", () => {
        const { html } = renderNotificationEmail(ownerUpdate, SITE)
        expect(LOGO_URL).toMatch(/^https:\/\/.+\/storage\/v1\/object\/public\/brand\/logo\.png$/)
        expect(html).toContain(`<img src="${LOGO_URL}" width="21" height="28"`)
    })

    it("sends admins to the admin console, and says why they got it", () => {
        const { html } = renderNotificationEmail(adminAlert, SITE)
        expect(html).toContain("Open in the admin console")
        expect(html).toContain('href="https://ourprops.com/admin/properties/abc"')
        expect(html).toContain("because you're an OurProps admin")
    })

    it("escapes what an admin wrote, such as a rejection note", () => {
        const { html } = renderNotificationEmail({ ...ownerUpdate, body: 'Blurred <img src=x onerror="alert(1)"> & cropped' }, SITE)
        expect(html).toContain("Blurred &lt;img src=x onerror=\"alert(1)\"&gt; &amp; cropped")
        expect(html).not.toContain("<img src=x")
    })

    it.each([
        ["another site", "https://evil.example/phish"],
        ["a protocol-relative link", "//evil.example"],
        ["a backslash trick", "/\\evil.example"],
        ["no link", null],
    ])("links only to our own pages, never %s", (_, actionUrl) => {
        const owner = renderNotificationEmail({ ...ownerUpdate, action_url: actionUrl }, SITE)
        expect(owner.text).toContain("See the update: https://ourprops.com/account/dashboard\n")
        const admin = renderNotificationEmail({ ...adminAlert, action_url: actionUrl }, SITE)
        expect(admin.text).toContain("Open in the admin console: https://ourprops.com/admin\n")
    })

    it("keeps the subject to one line", () => {
        expect(renderNotificationEmail({ ...ownerUpdate, title: "Line one\nBcc: someone" }, SITE).subject).toBe("Line one Bcc: someone")
    })
})

describe("checking a request is from our database", () => {
    it("accepts the shared secret", () => {
        expect(isFromDatabase(request(`Bearer ${SECRET}`))).toBe(true)
    })

    it.each([
        ["no secret", undefined],
        ["a wrong secret", "Bearer wrong-secret-12"],
        ["the secret without Bearer", SECRET],
    ])("refuses %s", (_, authorization) => {
        expect(isFromDatabase(request(authorization))).toBe(false)
    })

    it("refuses everything when no secret is set up, rather than accepting an empty one", () => {
        vi.stubEnv("NOTIFICATIONS_WEBHOOK_SECRET", "")
        expect(isFromDatabase(request("Bearer "))).toBe(false)
    })
})

describe("sending through Resend", () => {
    it("sends from our address with an idempotency key, so a retry can't send it twice", async () => {
        const fetcher = vi.fn(async () => new Response("{}", { status: 200 }))
        await sendWithResend({ to: "ama@example.test", subject: "S", html: "<p>H</p>", text: "T", idempotencyKey: "notification-1" }, fetcher)

        const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit]
        expect(url).toBe("https://api.resend.com/emails")
        const headers = init.headers as Record<string, string>
        expect(headers.Authorization).toBe("Bearer re_test")
        expect(headers["Idempotency-Key"]).toBe("notification-1")
        expect(JSON.parse(init.body as string)).toEqual({
            from: "OurProps <updates@ourprops.com>", to: ["ama@example.test"], subject: "S", html: "<p>H</p>", text: "T",
        })
    })

    it("throws when Resend refuses, without the recipient's address in the error", async () => {
        const fetcher = vi.fn(async () => Response.json({ name: "validation_error", message: "Bad to: ama@example.test" }, { status: 422 }))
        const sending = sendWithResend({ to: "ama@example.test", subject: "S", html: "", text: "", idempotencyKey: "k" }, fetcher)
        await expect(sending).rejects.toThrow("Resend refused the email: 422 validation_error Bad to: [recipient]")
    })

    it("sends nothing if it isn't set up", async () => {
        vi.stubEnv("RESEND_API_KEY", "")
        const fetcher = vi.fn()
        await expect(sendWithResend({ to: "a@b.c", subject: "", html: "", text: "", idempotencyKey: "k" }, fetcher)).rejects.toThrow("not set")
        expect(fetcher).not.toHaveBeenCalled()
    })
})

describe("emailing a notification", () => {
    it("claims it, then emails the recipient once", async () => {
        const { database, calls } = fakeDatabase({ claim_notification_email: [ownerUpdate] })
        const send = vi.fn(async () => {})

        expect(await sendNotificationEmail(database, ownerUpdate.id, send)).toBe("sent")
        expect(calls).toEqual([{ fn: "claim_notification_email", args: { notification_id: ownerUpdate.id } }])
        expect(send).toHaveBeenCalledWith(expect.objectContaining({
            to: "ama@example.test", subject: "Your property is verified", idempotencyKey: `notification-${ownerUpdate.id}`,
        }))
    })

    it("sends nothing when it is already sent or being sent (the claim finds nothing)", async () => {
        const { database } = fakeDatabase({ claim_notification_email: [] })
        const send = vi.fn(async () => {})
        expect(await sendNotificationEmail(database, ownerUpdate.id, send)).toBe("skipped")
        expect(send).not.toHaveBeenCalled()
    })

    it("gives it back for the retry when sending fails, and logs no address or content", async () => {
        const { database, calls } = fakeDatabase({ claim_notification_email: [ownerUpdate] })
        const send = vi.fn(async () => { throw new Error("Resend refused the email: 500") })

        expect(await sendNotificationEmail(database, ownerUpdate.id, send)).toBe("failed")
        expect(calls.map((call) => call.fn)).toEqual(["claim_notification_email", "notification_email_failed"])

        const logged = JSON.stringify(vi.mocked(console.error).mock.calls)
        expect(logged).toContain(ownerUpdate.id)
        expect(logged).not.toContain("ama@example.test")
        expect(logged).not.toContain("Plot at Oyarifa")
    })

    it("reports a failure to claim, and sends nothing", async () => {
        const { database } = fakeDatabase({ claim_notification_email: new Error("connection refused") })
        const send = vi.fn(async () => {})
        expect(await sendNotificationEmail(database, ownerUpdate.id, send)).toBe("failed")
        expect(send).not.toHaveBeenCalled()
    })
})

describe("the retry", () => {
    it("emails each notification that is due, and counts what happened", async () => {
        const claims: Record<string, ClaimedNotification[]> = { a: [{ ...ownerUpdate, id: "a" }], b: [], c: [{ ...adminAlert, id: "c" }] }
        const { database, calls } = fakeDatabase({
            notifications_due_for_email: ["a", "b", "c"],
            claim_notification_email: (args: { notification_id: string }) => claims[args.notification_id],
        })
        const send = vi.fn(async (mail: { to: string }) => { if (mail.to === "kofi@example.test") throw new Error("down") })

        expect(await sendDueNotificationEmails(database, send)).toEqual({ sent: 1, skipped: 1, failed: 1 })
        expect(calls[0]).toEqual({ fn: "notifications_due_for_email", args: { max_count: 20 } })
    })
})

describe("the routes the database calls", () => {
    beforeEach(() => {
        rpc.mockReset()
        vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("{}", { status: 200 }))
    })

    it("refuses a request without the secret, and touches nothing", async () => {
        const { POST } = await import("@/app/api/notifications/email/route")
        const response = await POST(request(undefined, { notification_id: ownerUpdate.id }))
        expect(response.status).toBe(401)
        expect(rpc).not.toHaveBeenCalled()
    })

    it("refuses a request that doesn't name a notification", async () => {
        const { POST } = await import("@/app/api/notifications/email/route")
        expect((await POST(request(`Bearer ${SECRET}`, { notification_id: "not-an-id" }))).status).toBe(400)
        expect(rpc).not.toHaveBeenCalled()
    })

    it("emails the notification it is asked about", async () => {
        rpc.mockResolvedValueOnce({ data: [ownerUpdate], error: null })
        const { POST } = await import("@/app/api/notifications/email/route")
        const response = await POST(request(`Bearer ${SECRET}`, { notification_id: ownerUpdate.id }))
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ result: "sent" })
        expect(fetch).toHaveBeenCalledWith("https://api.resend.com/emails", expect.anything())
    })

    it("refuses a retry without the secret", async () => {
        const { POST } = await import("@/app/api/notifications/retry/route")
        expect((await POST(request("Bearer nope"))).status).toBe(401)
        expect(rpc).not.toHaveBeenCalled()
    })

    it("retries what is due", async () => {
        rpc.mockResolvedValueOnce({ data: [], error: null })
        const { POST } = await import("@/app/api/notifications/retry/route")
        const response = await POST(request(`Bearer ${SECRET}`))
        expect(await response.json()).toEqual({ sent: 0, skipped: 0, failed: 0 })
    })
})

describe("the owner dashboard's updates", () => {
    // records how the query is built, and answers with nothing
    function fakeQuery() {
        const steps: unknown[][] = []
        const query: Record<string, unknown> = {}
        for (const step of ["select", "not", "eq", "is", "order", "limit"]) {
            query[step] = (...args: unknown[]) => {
                steps.push([step, ...args])
                return query
            }
        }
        query.then = (resolve: (value: unknown) => void) => resolve({ data: [], count: 0, error: null })
        const supabase = { from: () => query } as unknown as Parameters<typeof listRecentNotifications>[0]
        return { supabase, steps }
    }

    it("leaves out admins' notifications, which are emailed only", async () => {
        const list = fakeQuery()
        await listRecentNotifications(list.supabase)
        expect(list.steps).toContainEqual(["not", "type", "like", "admin.%"])

        const count = fakeQuery()
        await countUnseenNotifications(count.supabase)
        expect(count.steps).toContainEqual(["not", "type", "like", "admin.%"])
    })
})
