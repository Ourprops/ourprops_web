// What closing an account does, one plan per command (docs/account-closure.md). A plan only reads: it says what stands
// in the way (holds) and lists the steps, and nothing changes until its steps are run. Every step can be run again, so
// a command that failed halfway is finished by running it again; the audit entry that completes it is written last.
//
// Runs with the service role, which skips row level security. For run.ts only: never import this from the app.
import type { SupabaseClient } from "@supabase/supabase-js"

export const GRACE_DAYS = 30

const DOCUMENTS_BUCKET = "property-documents"
const PREVIEWS_BUCKET = "property-document-previews"
const IDENTITY_BUCKET = "identity-documents"

// Supabase has no permanent ban, so this is 100 years
const BANNED = "876000h"

// Free text in the audit log's metadata, which can name people. Everything else there is keys, statuses and ids.
const FREE_TEXT_KEYS = ["note", "public_note", "internal_note", "reason", "message"]

// Each is written once with no property, naming the account, and is how a command knows what has been done and when
export const CLOSURE_ACTIONS = [
    "account_closing",
    "account_reopened",
    "account_closed",
    "account_deleted",
    "account_evidence_deleted",
] as const
export type ClosureAction = (typeof CLOSURE_ACTIONS)[number]
export type ClosureState = { action: ClosureAction; at: string }

export type Step = { label: string; run: () => Promise<void> }
export type Plan = { profileId: string; holds: string[]; checkByHand: string[]; steps: Step[] }

type Property = { id: string; prop_id: string; status: string; visibility: string }
type Metadata = Record<string, unknown>

/** A reason to stop that the operator can act on, shown without a stack trace */
export class ClosureError extends Error {}

function must<T>({ data, error }: { data: T; error: { message: string } | null }): T {
    if (error) throw new Error(error.message)
    return data
}

/** The day something falls due, counted from an ISO timestamp */
export function dueDate(from: string, after: { days?: number; years?: number }): Date {
    const date = new Date(from)
    date.setUTCFullYear(date.getUTCFullYear() + (after.years ?? 0))
    date.setUTCDate(date.getUTCDate() + (after.days ?? 0))
    return date
}

/** The audit metadata without its free text; the keys stay, so it still shows that there was a note */
export function redactMetadata(metadata: Metadata): Metadata {
    return Object.fromEntries(
        Object.entries(metadata).map(([key, value]) => [key, FREE_TEXT_KEYS.includes(key) && value !== null ? "[removed]" : value])
    )
}

/** The Supabase project a URL belongs to: its reference, or "local" */
export function projectOf(url: string): string {
    const { hostname } = new URL(url)
    return ["127.0.0.1", "localhost"].includes(hostname) ? "local" : hostname.split(".")[0]
}

// ---------------------------------------------------------------- reading

/** The last thing done to an account, or null if closing it was never started */
export async function closureState(db: SupabaseClient, profileId: string): Promise<ClosureState | null> {
    const [latest] = must(
        await db
            .from("audit_logs")
            .select("action, created_at")
            .is("property_id", null)
            .in("action", [...CLOSURE_ACTIONS])
            .eq("metadata->>profile_id", profileId)
            .order("created_at", { ascending: false })
            .limit(1)
    ) as { action: ClosureAction; created_at: string }[]
    return latest ? { action: latest.action, at: latest.created_at } : null
}

/** Every account with a closure on record, by its latest state */
export async function listClosures(db: SupabaseClient): Promise<(ClosureState & { profileId: string })[]> {
    const latest = new Map<string, ClosureState & { profileId: string }>()
    for (let from = 0; ; from += 1000) {
        const rows = must(
            await db
                .from("audit_logs")
                .select("action, created_at, metadata")
                .is("property_id", null)
                .in("action", [...CLOSURE_ACTIONS])
                .order("created_at")
                .order("id")
                .range(from, from + 999)
        ) as { action: ClosureAction; created_at: string; metadata: { profile_id: string } }[]
        for (const row of rows) {
            latest.set(row.metadata.profile_id, { profileId: row.metadata.profile_id, action: row.action, at: row.created_at })
        }
        if (rows.length < 1000) return [...latest.values()]
    }
}

async function findUserByEmail(db: SupabaseClient, email: string): Promise<string> {
    const wanted = email.trim().toLowerCase()
    for (let page = 1; ; page++) {
        const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 })
        if (error) throw new Error(error.message)
        const user = data.users.find((each) => each.email?.toLowerCase() === wanted)
        if (user) return user.id
        if (data.users.length < 1000) throw new ClosureError("No account has that email address.")
    }
}

async function readAccount(db: SupabaseClient, profileId: string) {
    const profile = must(await db.from("profiles").select("role").eq("id", profileId).maybeSingle()) as { role: string } | null
    if (!profile) throw new ClosureError("No account has that id.")
    // Staff are named as the reviewer throughout the records; removing one is a role change, not this
    if (!["owner", "developer"].includes(profile.role)) {
        throw new ClosureError(`This is a staff account (${profile.role}). Change its role first (docs/admin.md, section 4).`)
    }

    const properties = must(
        await db.from("properties").select("id, prop_id, status, visibility").eq("submitted_by", profileId)
    ) as Property[]
    const submitted = properties.filter((property) => property.status !== "draft")
    return { drafts: properties.filter((property) => property.status === "draft"), submitted, ...(await findHolds(db, submitted)) }
}

// Open disputes the database knows about stop every command. What it can't know is left for the operator to check.
async function findHolds(db: SupabaseClient, submitted: Property[]) {
    const holds: string[] = []
    const checkByHand = ["No dispute, court request or fraud investigation involves this person (look in support messages too)."]
    if (submitted.length === 0) return { holds, checkByHand }

    const reference = new Map(submitted.map((property) => [property.id, property.prop_id]))
    const ids = [...reference.keys()]

    const flags = must(
        await db
            .from("property_overlap_flags")
            .select("property_id, conflicting_property_id")
            .in("status", ["detected", "investigating"])
            .or(`property_id.in.(${ids.join(",")}),conflicting_property_id.in.(${ids.join(",")})`)
    ) as { property_id: string; conflicting_property_id: string }[]
    if (flags.length > 0) {
        // An overlap with somebody's draft isn't a dispute yet: admins can't see drafts, so nobody could resolve it
        const both = [...new Set(flags.flatMap((flag) => [flag.property_id, flag.conflicting_property_id]))]
        const real = new Set(
            (must(await db.from("properties").select("id").in("id", both).neq("status", "draft")) as { id: string }[]).map((row) => row.id)
        )
        for (const flag of flags) {
            if (!real.has(flag.property_id) || !real.has(flag.conflicting_property_id)) continue
            holds.push(`${reference.get(flag.property_id) ?? reference.get(flag.conflicting_property_id)} has an unresolved overlap.`)
        }
    }

    const cases = must(
        await db.from("property_encumbrances").select("property_id").eq("kind", "litigation").eq("status", "open").in("property_id", ids)
    ) as { property_id: string }[]
    holds.push(...cases.map((each) => `${reference.get(each.property_id)} has an open court case.`))

    for (const property of submitted) {
        if (property.status === "suspended") checkByHand.push(`${property.prop_id} is suspended. Its history says why: make sure it isn't suspected fraud.`)
    }
    return { holds: [...new Set(holds)], checkByHand }
}

// ---------------------------------------------------------------- changing

async function audit(db: SupabaseClient, action: ClosureAction, profileId: string, propertyId: string | null = null, extra: Metadata = {}) {
    // No actor: it is run by hand with the service role, not by a signed-in person
    must(await db.from("audit_logs").insert({ actor_id: null, property_id: propertyId, action, metadata: { profile_id: profileId, ...extra } }))
}

// Every file under a folder, however deep. Listed from storage, not from the records, so files whose record is gone
// are found too.
async function filesUnder(db: SupabaseClient, bucket: string, folder: string): Promise<string[]> {
    const paths: string[] = []
    for (let offset = 0; ; offset += 1000) {
        const entries = must(await db.storage.from(bucket).list(folder, { limit: 1000, offset })) ?? []
        for (const entry of entries) {
            const path = `${folder}/${entry.name}`
            // Storage lists a folder as an entry with no id
            if (entry.id === null) paths.push(...(await filesUnder(db, bucket, path)))
            else paths.push(path)
        }
        if (entries.length < 1000) return paths
    }
}

async function deleteFolder(db: SupabaseClient, bucket: string, folder: string) {
    const paths = await filesUnder(db, bucket, folder)
    for (let start = 0; start < paths.length; start += 100) {
        must(await db.storage.from(bucket).remove(paths.slice(start, start + 100)))
    }
    // remove() reports no error for a file it didn't delete, so look again
    const left = await filesUnder(db, bucket, folder)
    if (left.length > 0) throw new Error(`${left.length} file(s) are still in ${bucket}/${folder}.`)
}

function deleteDraftSteps(db: SupabaseClient, drafts: Property[]): Step[] {
    return drafts.map((draft) => ({
        label: `Delete draft ${draft.prop_id} and its files`,
        run: async () => {
            // Files first: once the row is gone, nothing says whose they were
            await deleteFolder(db, DOCUMENTS_BUCKET, draft.id)
            await deleteFolder(db, PREVIEWS_BUCKET, draft.id)
            must(await db.from("properties").delete().eq("id", draft.id).eq("status", "draft"))
        },
    }))
}

// ---------------------------------------------------------------- the commands

/** Step 1, on the day of the request: block sign-in, hide public pages, delete the ID photo and number */
export async function planClose(db: SupabaseClient, email: string): Promise<Plan> {
    const profileId = await findUserByEmail(db, email)
    const state = await closureState(db, profileId)
    if (state && state.action !== "account_reopened") throw new ClosureError(`Already done: ${state.action} on ${state.at.slice(0, 10)}.`)
    const { submitted, holds, checkByHand } = await readAccount(db, profileId)

    return {
        profileId,
        holds,
        checkByHand: ["The request came from the account's own email address.", ...checkByHand],
        steps: [
            {
                label: "Block sign-in (a session already open ends within the hour)",
                run: async () => {
                    const { error } = await db.auth.admin.updateUserById(profileId, { ban_duration: BANNED })
                    if (error) throw new Error(error.message)
                },
            },
            ...submitted.map((property) => ({
                label: `Hide ${property.prop_id} from the public (${property.status}, was ${property.visibility})`,
                run: async () => {
                    // The entry goes first, and only while the page is still visible: it is what reopen restores from
                    if (property.visibility === "private") return
                    await audit(db, "account_closing", profileId, property.id, { previous_visibility: property.visibility })
                    must(await db.from("properties").update({ visibility: "private" }).eq("id", property.id))
                },
            })),
            {
                label: "Delete the ID photo and number (a verified ID keeps its fingerprint for now)",
                run: async () => {
                    await deleteFolder(db, IDENTITY_BUCKET, profileId)
                    must(
                        await db
                            .from("identity_documents")
                            .update({ file_path: null, document_number: null })
                            .eq("profile_id", profileId)
                            .eq("verification_status", "verified")
                    )
                    // The database doesn't let an unverified ID lose its number, so its whole record goes
                    must(await db.from("identity_documents").delete().eq("profile_id", profileId).neq("verification_status", "verified"))
                },
            },
            { label: "Record that closing has started", run: () => audit(db, "account_closing", profileId) },
        ],
    }
}

/** Undoes step 1 during the grace period. A deleted ID photo doesn't come back: the owner adds it again if asked. */
export async function planReopen(db: SupabaseClient, profileId: string): Promise<Plan> {
    const state = await closureState(db, profileId)
    if (state?.action !== "account_closing") throw new ClosureError("Only an account in its grace period can be reopened.")
    const { submitted } = await readAccount(db, profileId)

    const entries = submitted.length
        ? (must(
              await db
                  .from("audit_logs")
                  .select("property_id, metadata")
                  .eq("action", "account_closing")
                  .in("property_id", submitted.map((property) => property.id))
                  .order("created_at")
          ) as { property_id: string; metadata: { previous_visibility: string } }[])
        : []
    const previous = new Map(entries.map((entry) => [entry.property_id, entry.metadata.previous_visibility]))

    return {
        profileId,
        holds: [],
        checkByHand: ["The request came from the account's own email address."],
        steps: [
            ...submitted
                .filter((property) => previous.has(property.id))
                .map((property) => ({
                    label: `Set ${property.prop_id} back to ${previous.get(property.id)}`,
                    run: async () => {
                        must(await db.from("properties").update({ visibility: previous.get(property.id) }).eq("id", property.id))
                    },
                })),
            {
                label: "Allow sign-in again",
                run: async () => {
                    const { error } = await db.auth.admin.updateUserById(profileId, { ban_duration: "none" })
                    if (error) throw new Error(error.message)
                },
            },
            { label: "Record that the account was reopened", run: () => audit(db, "account_reopened", profileId) },
        ],
    }
}

/**
 * Step 2, after the grace period: delete the account if nothing was ever submitted, or else remove who it belonged to.
 * keepFingerprint is for an account closed for fraud: it stops the same ID opening another one.
 */
export async function planErase(
    db: SupabaseClient,
    profileId: string,
    { keepFingerprint = false, now = new Date() }: { keepFingerprint?: boolean; now?: Date } = {}
): Promise<Plan> {
    const state = await closureState(db, profileId)
    if (state?.action !== "account_closing") {
        throw new ClosureError(state ? `The account's last step was ${state.action}, so there is nothing to erase.` : "Run close first.")
    }
    const due = dueDate(state.at, { days: GRACE_DAYS })
    if (now < due) throw new ClosureError(`The grace period runs until ${due.toISOString().slice(0, 10)}.`)

    const { drafts, submitted, holds, checkByHand } = await readAccount(db, profileId)
    // Again, in case a file was added in the last minutes of an open session
    const start: Step[] = [
        ...deleteDraftSteps(db, drafts),
        { label: "Delete any ID photo", run: () => deleteFolder(db, IDENTITY_BUCKET, profileId) },
    ]

    if (submitted.length === 0 && !keepFingerprint) {
        return {
            profileId,
            holds,
            checkByHand,
            steps: [
                ...start,
                {
                    label: "Delete the account, with its profile, ID record and notifications",
                    run: async () => {
                        // The audit log refers to the account, and the database refuses to delete one it refers to
                        must(await db.from("audit_logs").update({ actor_id: null }).eq("actor_id", profileId))
                        const { error } = await db.auth.admin.deleteUser(profileId)
                        if (error) throw new Error(error.message)
                    },
                },
                { label: "Record that the account was deleted", run: () => audit(db, "account_deleted", profileId) },
            ],
        }
    }

    return {
        profileId,
        holds,
        checkByHand,
        steps: [
            ...start,
            keepFingerprint
                ? {
                      label: "Keep the ID fingerprint (closed for fraud), if the ID was verified",
                      run: async () => {
                          must(await db.from("identity_documents").delete().eq("profile_id", profileId).neq("verification_status", "verified"))
                      },
                  }
                : {
                      label: "Delete the ID record and its fingerprint",
                      run: async () => {
                          must(await db.from("identity_documents").delete().eq("profile_id", profileId))
                      },
                  },
            {
                label: "Delete their notifications",
                run: async () => {
                    must(await db.from("notifications").delete().eq("recipient_id", profileId))
                },
            },
            {
                label: 'Replace the name with "Closed account" and remove the phone number',
                run: async () => {
                    must(await db.from("profiles").update({ full_name: "Closed account", phone_number: null }).eq("id", profileId))
                },
            },
            {
                label: "Remove the email, password, sign-in codes and sessions",
                run: async () => {
                    // A soft delete: Supabase scrambles the email and clears the rest, but keeps the row the profile,
                    // and so the property's history, hangs from. It can't be undone.
                    const { error } = await db.auth.admin.deleteUser(profileId, true)
                    if (error) throw new Error(error.message)
                },
            },
            ...submitted.map((property) => ({
                label: `Note on ${property.prop_id} that its owner's account was closed`,
                run: () => audit(db, "account_closed", profileId, property.id),
            })),
            { label: "Record that the account was closed", run: () => audit(db, "account_closed", profileId) },
        ],
    }
}

/**
 * Step 3, after the retention period: delete the documents and written notes, and keep the reference, boundary,
 * decisions and dates. The period has no default on purpose: it is the lawyer's to set.
 */
export async function planDeleteEvidence(
    db: SupabaseClient,
    profileId: string,
    { retentionYears, now = new Date() }: { retentionYears: number; now?: Date }
): Promise<Plan> {
    if (!Number.isInteger(retentionYears) || retentionYears < 1) throw new ClosureError("Give the retention period in whole years.")
    const state = await closureState(db, profileId)
    if (state?.action !== "account_closed") throw new ClosureError("Only a closed account's evidence can be deleted, once.")
    const due = dueDate(state.at, { years: retentionYears })
    if (now < due) throw new ClosureError(`The retention period runs until ${due.toISOString().slice(0, 10)}.`)

    const { submitted, holds, checkByHand } = await readAccount(db, profileId)
    return {
        profileId,
        holds,
        checkByHand,
        steps: [
            ...submitted.map((property) => ({
                label: `Delete ${property.prop_id}'s documents, contacts, address and written notes`,
                run: () => deleteEvidence(db, property),
            })),
            { label: "Remove written notes from the account's own audit entries", run: () => redactAudit(db, { profileId }) },
            { label: "Record that the evidence was deleted", run: () => audit(db, "account_evidence_deleted", profileId) },
        ],
    }
}

async function deleteEvidence(db: SupabaseClient, { id, status }: Property) {
    await deleteFolder(db, DOCUMENTS_BUCKET, id)
    await deleteFolder(db, PREVIEWS_BUCKET, id)
    // Requests first: they point to the documents that answered them
    for (const table of ["property_document_requests", "property_documents", "property_co_owners", "data_room_access_requests"]) {
        must(await db.from(table).delete().eq("property_id", id))
    }

    // The database requires both of these while changes are requested, and neither otherwise
    const waiting = status === "action_required"
    must(
        await db
            .from("properties")
            .update({
                name: "Closed property",
                description: null,
                address: null,
                digital_address: null,
                landmark: null,
                acquisition_metadata: {},
                answers_at_request: waiting ? {} : null,
                changes_requested_message: waiting ? "[removed]" : null,
            })
            .eq("id", id)
    )
    must(await db.from("property_checkpoints").update({ public_notes: null, internal_notes: null }).eq("property_id", id))
    must(await db.from("property_encumbrances").update({ internal_notes: null }).eq("property_id", id))
    await redactAudit(db, { propertyId: id })
}

async function redactAudit(db: SupabaseClient, about: { propertyId: string } | { profileId: string }) {
    for (let from = 0; ; from += 1000) {
        const query = db.from("audit_logs").select("id, metadata").order("id").range(from, from + 999)
        const rows = must(
            await ("propertyId" in about
                ? query.eq("property_id", about.propertyId)
                : query.is("property_id", null).eq("metadata->>profile_id", about.profileId))
        ) as { id: string; metadata: Metadata | null }[]
        for (const { id, metadata } of rows) {
            if (!metadata || !FREE_TEXT_KEYS.some((key) => key in metadata)) continue
            must(await db.from("audit_logs").update({ metadata: redactMetadata(metadata) }).eq("id", id))
        }
        if (rows.length < 1000) return
    }
}
