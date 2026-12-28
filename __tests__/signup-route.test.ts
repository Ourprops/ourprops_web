import { beforeEach, describe, expect, test, vi } from "vitest"

import { POST } from "../app/api/auth/signup/route"

const signUp = vi.fn()
const deleteUser = vi.fn()
const insert = vi.fn()
const fetchPages = vi.fn()

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: { signUp } }) }))
vi.mock("@/lib/supabase/service-role", () => ({
    createClient: () => ({
        from: (table: string) => ({ insert: (rows: unknown) => insert(table, rows) }),
        auth: { admin: { deleteUser } },
    }),
}))
vi.mock("@/sanity/lib/client", () => ({ client: { withConfig: () => ({ fetch: fetchPages }) } }))

const send = () =>
    POST(
        new Request("http://localhost/api/auth/signup", {
            method: "POST",
            body: JSON.stringify({ fullName: "Ama Mensah", email: "ama@example.test", password: "password1" }),
        }) as Parameters<typeof POST>[0]
    )

const agreements = () => insert.mock.calls.find(([table]) => table === "legal_agreements")?.[1]

beforeEach(() => {
    vi.resetAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
    signUp.mockResolvedValue({ data: { user: { id: "user-1", identities: [{}] } }, error: null })
    deleteUser.mockResolvedValue({ error: null })
    insert.mockResolvedValue({ error: null })
    fetchPages.mockResolvedValue([
        { _id: "privacyPolicy", _rev: "rev-p", lastUpdated: "2026-12-20" },
        { _id: "termsAndConditions", _rev: "rev-t", lastUpdated: "2026-12-28" },
    ])
})

describe("signing up records what was agreed to", () => {
    test("saves the version of each document with the account", async () => {
        expect((await send()).status).toBe(201)
        expect(agreements()).toEqual([
            { profile_id: "user-1", document: "terms", version: "2026-12-28", revision: "rev-t" },
            { profile_id: "user-1", document: "privacy", version: "2026-12-20", revision: "rev-p" },
        ])
    })

    test("still signs people up, and records that they agreed, when Sanity can't be reached", async () => {
        fetchPages.mockRejectedValue(new Error("down"))
        expect((await send()).status).toBe(201)
        expect(agreements()).toEqual([
            { profile_id: "user-1", document: "terms", version: null, revision: null },
            { profile_id: "user-1", document: "privacy", version: null, revision: null },
        ])
    })

    test("removes the account when the agreement can't be saved, so none exists without one", async () => {
        insert.mockImplementation(async (table) => ({ error: table === "legal_agreements" ? { message: "no" } : null }))
        expect((await send()).status).toBe(500)
        expect(deleteUser).toHaveBeenCalledWith("user-1")
    })

    test("records nothing for an email that already has an account", async () => {
        signUp.mockResolvedValue({ data: { user: { id: "fake", identities: [] } }, error: null })
        expect((await send()).status).toBe(201)
        expect(insert).not.toHaveBeenCalled()
    })
})
