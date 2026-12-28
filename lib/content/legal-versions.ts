import { client } from "@/sanity/lib/client"
import type { LegalPageId } from "@/lib/content/legal"

/** What a legal page said at one moment: the date it showed, and Sanity's id for that exact text */
export type LegalVersion = { document: "terms" | "privacy"; version: string | null; revision: string | null }

const DOCUMENTS: { document: LegalVersion["document"]; id: LegalPageId }[] = [
    { document: "terms", id: "termsAndConditions" },
    { document: "privacy", id: "privacyPolicy" },
]

/**
 * The published versions of the terms and privacy policy, to record with an agreement. A page that isn't published, or
 * a Sanity that doesn't answer, gives nulls rather than stopping someone signing up: when they agreed is still saved.
 */
export async function currentLegalVersions(): Promise<LegalVersion[]> {
    let pages: { _id: string; _rev: string; lastUpdated: string | null }[] = []
    try {
        pages = await client
            // Not from the CDN, which can be a little behind a new version
            .withConfig({ useCdn: false })
            .fetch(
                `*[_id in $ids && count(body) > 0]{_id, _rev, lastUpdated}`,
                { ids: DOCUMENTS.map(({ id }) => id) },
                { cache: "no-store", signal: AbortSignal.timeout(3000) }
            )
    } catch (error) {
        console.error("Reading the legal pages' versions failed", error)
    }

    return DOCUMENTS.map(({ document, id }) => {
        const page = pages.find((each) => each._id === id)
        return { document, version: page?.lastUpdated ?? null, revision: page?._rev ?? null }
    })
}
