// @vitest-environment node
import { randomUUID } from "node:crypto"

import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { afterAll, beforeAll, describe, expect, test } from "vitest"

import {
    closureState,
    dueDate,
    listClosures,
    planClose,
    planDeleteEvidence,
    planErase,
    planReopen,
    projectOf,
    redactMetadata,
    type Plan,
} from "../scripts/account-closure/closure"

describe("the rules that need no database", () => {
    test("counts the grace and retention periods from the day of the last step", () => {
        expect(dueDate("2026-01-15T10:00:00Z", { days: 30 }).toISOString()).toBe("2026-02-14T10:00:00.000Z")
        expect(dueDate("2026-01-15T10:00:00Z", { years: 6 }).toISOString()).toBe("2032-01-15T10:00:00.000Z")
    })

    test("removes written notes from audit metadata and keeps the decision", () => {
        expect(redactMetadata({ checkpoint_key: "boundary_mapped", new_status: "verified", internal_note: "Spoke to Ama", public_note: null })).toEqual({
            checkpoint_key: "boundary_mapped",
            new_status: "verified",
            internal_note: "[removed]",
            public_note: null,
        })
    })

    test("names the project a URL belongs to, so --project can catch the wrong one", () => {
        expect(projectOf("https://abcdefgh.supabase.co")).toBe("abcdefgh")
        expect(projectOf("http://127.0.0.1:54321")).toBe("local")
    })
})

// Against the local Supabase, never any other: npm run test:account-closure (docs/account-closure.md)
const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? ""
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? ""
const local = process.env.TEST_ACCOUNT_CLOSURE === "1" && url !== "" && key !== "" && projectOf(url) === "local"

describe.skipIf(!local)("against the local database", () => {
    let db: SupabaseClient
    const users: string[] = []
    const properties: string[] = []
    const LATER = new Date(Date.now() + 31 * 86_400_000)
    const YEARS_LATER = new Date(Date.now() + 7 * 366 * 86_400_000)
    const PNG = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: "image/png" })

    beforeAll(() => {
        db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } })
    })

    // Leaves the local database as it was
    afterAll(async () => {
        for (const id of properties) {
            await db.from("audit_logs").delete().eq("property_id", id)
            await db.from("properties").delete().eq("id", id)
        }
        for (const id of users) {
            await db.from("audit_logs").delete().eq("metadata->>profile_id", id)
            await db.from("audit_logs").delete().eq("actor_id", id)
            await db.auth.admin.deleteUser(id)
        }
    })

    async function ok<T>(request: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
        const { data, error } = await request
        if (error) throw new Error(error.message)
        return data
    }

    async function run(plan: Plan) {
        expect(plan.holds).toEqual([])
        for (const step of plan.steps) await step.run()
    }

    async function owner(role = "owner") {
        const email = `closure-${randomUUID()}@example.com`
        const { data, error } = await db.auth.admin.createUser({
            email,
            password: "test-password-1",
            email_confirm: true,
            user_metadata: { full_name: "Ama Test" },
        })
        if (error) throw error
        const id = data.user.id
        users.push(id)
        await ok(db.from("profiles").insert({ id, full_name: "Ama Test", phone_number: "+233200000000", role }))
        return { id, email }
    }

    async function property(submittedBy: string, status = "draft", more: Record<string, unknown> = {}) {
        const id = randomUUID()
        properties.push(id)
        await ok(
            db.from("properties").insert({
                id,
                submitted_by: submittedBy,
                status,
                name: "Ama's house",
                slug: `closure-${id}`,
                property_type: "residential",
                region: "Greater Accra",
                city_town: "Accra",
                acquisition_method: "purchase_from_owner",
                acquisition_metadata: { transferred_by: { name: "Kofi Seller", phone: "0200000001" } },
                ...more,
            })
        )
        const documentId = randomUUID()
        const path = `${id}/${documentId}/indenture.png`
        await ok(db.storage.from("property-documents").upload(path, PNG, { contentType: "image/png" }))
        await ok(
            db.from("property_documents").insert({
                id: documentId,
                property_id: id,
                uploaded_by: submittedBy,
                slot: "ownership",
                file_path: path,
                file_name: "indenture.png",
                file_size_bytes: 4,
                mime_type: "image/png",
            })
        )
        return id
    }

    async function identity(profileId: string, status: "unreviewed" | "verified") {
        const path = `${profileId}/${randomUUID()}.png`
        await ok(db.storage.from("identity-documents").upload(path, PNG, { contentType: "image/png" }))
        await ok(
            db.from("identity_documents").insert({
                profile_id: profileId,
                document_type: "passport",
                issuing_country: "GH",
                document_number: randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase(),
                expires_on: "2040-01-01",
                file_path: path,
            })
        )
        // As review_identity_document does it: verifying clears the number. The photo is still there, as when deleting
        // it failed, so closing has something to delete.
        if (status === "verified") {
            await ok(db.from("identity_documents").update({ verification_status: "verified", document_number: null }).eq("profile_id", profileId))
        }
    }

    const files = async (bucket: string, folder: string) => (await ok(db.storage.from(bucket).list(folder)))!.length
    const signIn = (email: string) =>
        createClient(url, key, { auth: { persistSession: false } }).auth.signInWithPassword({ email, password: "test-password-1" })

    test("planning changes nothing", async () => {
        const { id, email } = await owner()
        await property(id, "active", { visibility: "unlisted" })
        await planClose(db, email)
        expect(await closureState(db, id)).toBeNull()
        expect((await signIn(email)).error).toBeNull()
    })

    test("an account that never submitted anything is deleted, files and all, though the audit log names it", async () => {
        const { id, email } = await owner()
        const draft = await property(id)
        await identity(id, "unreviewed")
        await ok(db.from("audit_logs").insert({ actor_id: id, action: "identity_document_saved", metadata: {} }))

        await run(await planClose(db, email))
        expect((await signIn(email)).error).not.toBeNull()
        expect(await files("identity-documents", id)).toBe(0)

        await expect(planErase(db, id)).rejects.toThrow("grace period runs until")
        await run(await planErase(db, id, { now: LATER }))

        expect(await ok(db.from("profiles").select("id").eq("id", id))).toEqual([])
        expect(await ok(db.from("properties").select("id").eq("id", draft))).toEqual([])
        expect(await files("property-documents", draft)).toBe(0)
        expect((await db.auth.admin.getUserById(id)).data.user).toBeNull()
        expect((await closureState(db, id))?.action).toBe("account_deleted")
    })

    test("an account with a verified property loses its personal details, then its evidence, and keeps its history", async () => {
        const { id, email } = await owner()
        const active = await property(id, "active", { visibility: "unlisted" })
        await identity(id, "verified")
        await ok(db.from("notifications").insert({ recipient_id: id, type: "property.approved", entity_type: "property", entity_id: active, title: "t", body: "b" }))
        await ok(db.from("audit_logs").insert({ property_id: active, action: "property_approved", metadata: { note: "Met Ama" } }))
        const [{ prop_id }] = (await ok(db.from("properties").select("prop_id").eq("id", active))) as { prop_id: string }[]
        const publicRecord = () => ok(db.rpc("public_property_record", { reference: prop_id }))
        expect(await publicRecord()).toHaveLength(1)

        await run(await planClose(db, email))
        expect(await publicRecord()).toEqual([])
        expect(await ok(db.from("identity_documents").select("file_path, document_number").eq("profile_id", id))).toEqual([
            { file_path: null, document_number: null },
        ])

        await run(await planErase(db, id, { now: LATER }))
        expect(await ok(db.from("profiles").select("full_name, phone_number").eq("id", id))).toEqual([
            { full_name: "Closed account", phone_number: null },
        ])
        expect(await ok(db.from("identity_documents").select("id").eq("profile_id", id))).toEqual([])
        expect(await ok(db.from("notifications").select("id").eq("recipient_id", id))).toEqual([])
        const { data } = await db.auth.admin.getUserById(id)
        expect(JSON.stringify(data.user ?? {})).not.toContain(email)
        expect(JSON.stringify(data.user ?? {})).not.toContain("Ama Test")
        // The evidence is still there until the retention period ends
        expect(await files("property-documents", active)).toBe(1)

        await expect(planDeleteEvidence(db, id, { retentionYears: 6 })).rejects.toThrow("retention period runs until")
        await run(await planDeleteEvidence(db, id, { retentionYears: 6, now: YEARS_LATER }))
        expect(await files("property-documents", active)).toBe(0)
        expect(await ok(db.from("property_documents").select("id").eq("property_id", active))).toEqual([])
        expect(await ok(db.from("properties").select("prop_id, status, name, acquisition_metadata").eq("id", active))).toEqual([
            { prop_id, status: "active", name: "Closed property", acquisition_metadata: {} },
        ])
        expect(await ok(db.from("audit_logs").select("metadata").eq("property_id", active).eq("action", "property_approved"))).toEqual([
            { metadata: { note: "[removed]" } },
        ])
        expect((await listClosures(db)).find((each) => each.profileId === id)?.action).toBe("account_evidence_deleted")
    })

    test("evidence can be deleted from a property that was waiting for changes", async () => {
        const { id, email } = await owner()
        const waiting = await property(id, "action_required", { changes_requested_message: "Call Ama", answers_at_request: { name: "Ama's house" } })
        await run(await planClose(db, email))
        await run(await planErase(db, id, { now: LATER }))
        await run(await planDeleteEvidence(db, id, { retentionYears: 6, now: YEARS_LATER }))
        expect(await ok(db.from("properties").select("changes_requested_message, answers_at_request").eq("id", waiting))).toEqual([
            { changes_requested_message: "[removed]", answers_at_request: {} },
        ])
    })

    test("reopening gives back sign-in and the public page", async () => {
        const { id, email } = await owner()
        const active = await property(id, "active", { visibility: "unlisted" })
        await run(await planClose(db, email))
        await run(await planReopen(db, id))
        expect((await signIn(email)).error).toBeNull()
        expect(await ok(db.from("properties").select("visibility").eq("id", active))).toEqual([{ visibility: "unlisted" }])
        await expect(planErase(db, id, { now: LATER })).rejects.toThrow("account_reopened")
    })

    test("an account closed for fraud keeps its ID fingerprint", async () => {
        const { id, email } = await owner()
        await identity(id, "verified")
        await run(await planClose(db, email))
        await run(await planErase(db, id, { keepFingerprint: true, now: LATER }))
        const [kept] = (await ok(db.from("identity_documents").select("document_number, document_number_hmac").eq("profile_id", id))) as Record<string, unknown>[]
        expect(kept.document_number).toBeNull()
        expect(kept.document_number_hmac).toMatch(/^[0-9a-f]{64}$/)
    })

    test("an unresolved overlap holds everything, unless it is with a draft", async () => {
        const { id, email } = await owner()
        const other = await owner()
        const mine = await property(id, "submitted")
        const theirs = await property(other.id, "submitted")
        await ok(db.from("property_overlap_flags").insert({ property_id: theirs, conflicting_property_id: mine, overlap_area_sqm: 10, overlap_percentage_subject: 5 }))
        expect((await planClose(db, email)).holds).toEqual([expect.stringContaining("unresolved overlap")])

        await ok(db.from("properties").update({ status: "draft" }).eq("id", theirs))
        expect((await planClose(db, email)).holds).toEqual([])
    })

    test("an open court case holds everything", async () => {
        const { id, email } = await owner()
        const mine = await property(id, "submitted")
        await ok(
            db.from("property_encumbrances").insert({
                property_id: mine, kind: "litigation", reference: "LD/1/2026", blocks_activation: false, status: "open", recorded_by: id,
            })
        )
        expect((await planClose(db, email)).holds).toEqual([expect.stringContaining("open court case")])
    })

    test("staff accounts are refused", async () => {
        const { email } = await owner("admin")
        await expect(planClose(db, email)).rejects.toThrow("staff account")
    })
})
