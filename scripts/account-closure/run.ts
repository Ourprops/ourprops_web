// Closes and deletes accounts by hand: see docs/account-closure.md. Shows what it would do and changes nothing, unless
// given --apply and the name of the project it is meant for.
import { parseArgs } from "node:util"

import { createClient } from "@supabase/supabase-js"

import { ClosureError, listClosures, planClose, planDeleteEvidence, planErase, planReopen, projectOf, type Plan } from "./closure"

const USAGE = `Usage: npm run account -- <command> [options]

  list                                           Accounts being closed, and closed ones
  close           --email <address>              Step 1: block sign-in, hide public pages, delete the ID photo
  reopen          --id <account>                 Undo step 1 during the grace period
  erase           --id <account>                 Step 2, after 30 days: delete the account, or remove personal details
                  [--keep-fingerprint]           ...but keep the ID fingerprint (closed for fraud)
  delete-evidence --id <account> --retention-years <n>
                                                 Step 3: delete documents and written notes

Nothing changes without both: --apply --project <Supabase project reference, or "local">`

async function main() {
    const { values, positionals } = parseArgs({
        allowPositionals: true,
        options: {
            email: { type: "string" },
            id: { type: "string" },
            "keep-fingerprint": { type: "boolean", default: false },
            "retention-years": { type: "string" },
            apply: { type: "boolean", default: false },
            project: { type: "string" },
        },
    })
    const [command] = positionals

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY
    if (!url || !key) throw new ClosureError("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set.")
    const project = projectOf(url)
    const db = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })

    console.log(`Project: ${project}\n`)

    if (command === "list") {
        const closures = await listClosures(db)
        if (closures.length === 0) console.log("No accounts have been closed.")
        for (const { profileId, action, at } of closures) console.log(`${profileId}  ${at.slice(0, 10)}  ${action}`)
        return
    }

    const need = (name: "email" | "id" | "retention-years") => {
        const value = values[name]
        if (!value) throw new ClosureError(`${command} needs --${name}.\n\n${USAGE}`)
        return value
    }

    let plan: Plan
    if (command === "close") plan = await planClose(db, need("email"))
    else if (command === "reopen") plan = await planReopen(db, need("id"))
    else if (command === "erase") plan = await planErase(db, need("id"), { keepFingerprint: values["keep-fingerprint"] })
    else if (command === "delete-evidence") {
        plan = await planDeleteEvidence(db, need("id"), { retentionYears: Number(need("retention-years")) })
    } else throw new ClosureError(USAGE)

    console.log(`Account: ${plan.profileId}\n`)
    if (plan.holds.length > 0) {
        throw new ClosureError(`On hold. Resolve these first, and tell the person why it is paused:\n${plan.holds.map((hold) => `  - ${hold}`).join("\n")}`)
    }
    console.log(`Check by hand first:\n${plan.checkByHand.map((check) => `  - ${check}`).join("\n")}\n`)

    if (!values.apply) {
        console.log(`Would do:\n${plan.steps.map((step, index) => `  ${index + 1}. ${step.label}`).join("\n")}\n`)
        console.log(`Nothing was changed. To do it, add: --apply --project ${project}`)
        return
    }
    if (values.project !== project) {
        throw new ClosureError(`These settings are for "${project}". To go ahead, add --project ${project}. Nothing was changed.`)
    }

    for (const [index, step] of plan.steps.entries()) {
        try {
            await step.run()
        } catch (error) {
            console.error(`  ${index + 1}. FAILED: ${step.label}`)
            console.error(`\nThe steps above it are done and the rest are not. Fix the cause, then run the same command again.`)
            throw error
        }
        console.log(`  ${index + 1}. Done: ${step.label}`)
    }
    console.log("\nFinished.")
}

main().catch((error: unknown) => {
    console.error(error instanceof ClosureError ? error.message : error)
    process.exitCode = 1
})
