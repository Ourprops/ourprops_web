# Closing and deleting accounts

How a developer closes an account when its owner asks. The app has no button for it yet.

An account that never submitted a property is deleted. Any other account loses its personal details, but its properties keep their review history: it is evidence if there is a later dispute.

| Step | Command | When | What it does |
|---|---|---|---|
| 1 | `close` | The day of the request | Blocks sign-in, hides public pages, deletes the ID photo and number |
| 2 | `erase` | 30 days later | Deletes drafts and the ID record. Never submitted a property: deletes the account. Otherwise: replaces the name with "Closed account" and removes the email, phone number, password, sessions and notifications |
| 3 | `delete-evidence` | After the retention period | Deletes documents, seller contacts, addresses and written notes. Keeps the reference, town, boundary, statuses and dates |

`reopen` undoes step 1 during the 30 days. A deleted ID photo doesn't come back. **Steps 2 and 3 can't be undone.**

**Not decided yet:** the 30 days (`GRACE_DAYS` in `scripts/account-closure/closure.ts`), and the retention period, which a lawyer should set. `delete-evidence` has no default, so it can't be run without one.

## Before you start

1. Check the request came from the account's own email address.
2. Check no dispute, court request or fraud investigation involves the person. The script stops for an unresolved overlap or an open court case, but it can't see support messages, and it only warns about a suspended property.
3. Put the project's settings in a file git ignores, `.env.account-closure`, and delete it when you finish. Don't call it `.env.production.local`: Next.js loads that by itself, so a local build would use production. The service role key can read and delete everything.

```bash
NEXT_PUBLIC_SUPABASE_URL=https://<project reference>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<service role key>
```

## Running it

Without `--apply`, a command only shows what it would do. Read that first, then run it again with `--apply --project <project reference>`. If the reference doesn't match the settings file, nothing changes.

```bash
# Step 1: look, then do it. It prints the account's id; note it for later.
npx tsx --env-file=.env.account-closure scripts/account-closure/run.ts close --email owner@example.com
npx tsx --env-file=.env.account-closure scripts/account-closure/run.ts close --email owner@example.com --apply --project <project reference>

# Who is being closed, and since when
npx tsx --env-file=.env.account-closure scripts/account-closure/run.ts list

# They changed their mind
npx tsx --env-file=.env.account-closure scripts/account-closure/run.ts reopen --id <account id>

# Step 2, 30 days later. Add --keep-fingerprint if it was closed for fraud, so the same ID can't be used again.
npx tsx --env-file=.env.account-closure scripts/account-closure/run.ts erase --id <account id>

# Step 3, once the retention period is over
npx tsx --env-file=.env.account-closure scripts/account-closure/run.ts delete-evidence --id <account id> --retention-years <years>
```

If a step fails, the ones before it are done and the rest are not. Fix the cause and run the same command again. For a local database, use `npm run account` with the variables from `.env.local` set, or `--env-file=.env.local`.

## What it doesn't remove

- **Supabase's sign-in log**, a database table that holds email addresses and which the script can't reach. After step 2, run the snippet below in the SQL editor.
- **Supabase's backups.** Check how long our plan keeps them.
- **Emails already sent**, in Resend's log, and WhatsApp messages.
- **Court case references** (`property_encumbrances.reference`), which can include names. Look at them by hand in step 3.
- **The closure record:** the account's id and the dates, in `audit_logs`.

After step 2, in Supabase's SQL editor. Run the `select` first and check the rows are only this account's:

```sql
select created_at, payload from auth.audit_log_entries
where payload->>'actor_id' = '<account id>' or payload->'traits'->>'user_id' = '<account id>';

delete from auth.audit_log_entries
where payload->>'actor_id' = '<account id>' or payload->'traits'->>'user_id' = '<account id>';
```

## Good to know

- Someone signed in when step 1 runs can keep using that session for up to an hour. Step 2 checks for files again.
- A closed account's property keeps its status, so one still in review stays in the admin queue. Its history says the owner closed their account. A `withdrawn` status is planned (docs/admin.md, section 5).

## Tests

`npm run test:account-closure` runs every command against the local Supabase (`npx supabase start`) with throwaway accounts, which it then deletes. It refuses any other database. `npm test` runs only the parts that need no database.
