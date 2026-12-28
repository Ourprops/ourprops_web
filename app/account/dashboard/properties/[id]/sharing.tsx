import { ArrowUpRight, Eye, LockKeyhole } from "lucide-react"
import Link from "next/link"

import { ActionForm } from "@/components/action-form"
import { ShareRecord } from "@/components/owner/share-record"
import { buttonVariants } from "@/components/ui/button"
import type { OwnProperty } from "@/lib/supabase/owner-properties"

import { setPropertySharing } from "./actions"

// Who can see a verified property, and the owner's switch for it. Private until they turn sharing on.
export function Sharing({ property }: { property: Pick<OwnProperty, "id" | "prop_id" | "name" | "status" | "visibility"> }) {
    if (property.visibility === "private") {
        return (
            <div className="grid gap-3 border-t border-ink/10 pt-4">
                <div className="grid gap-1">
                    <h3 className="flex items-center gap-2 text-sm font-semibold">
                        <LockKeyhole size={16} className="shrink-0" aria-hidden /> Private
                    </h3>
                    <p className="text-sm text-copy">
                        Only you and our team can see this property. If you share it, anyone with the link can see its name, type, town, size
                        and what we checked. They never see your name, your documents, the exact address or the boundary.
                    </p>
                </div>
                <ActionForm
                    action={setPropertySharing.bind(null, property.id, true)}
                    submitLabel="Share this property"
                    successMessage="Sharing is on. Send the link to anyone you choose."
                    variant="cta"
                />
            </div>
        )
    }

    return (
        <div className="grid gap-3 border-t border-ink/10 pt-4">
            <div className="grid gap-1">
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                    <Eye size={16} className="shrink-0" aria-hidden /> Shared by link
                </h3>
                <p className="text-sm text-copy">
                    Anyone with the link can see its public record. If you make it private, links you&apos;ve already sent stop working.
                </p>
            </div>
            <div className="flex flex-wrap gap-2">
                <Link href={`/record/${property.prop_id}`} className={buttonVariants({ variant: "cta", className: "h-10 px-4" })}>
                    View public record <ArrowUpRight aria-hidden />
                </Link>
                {/* Its message says the property is verified, so not while it's paused */}
                {property.status === "active" ? (
                    <ShareRecord path={`/record/${property.prop_id}`} name={property.name ?? "My property"} />
                ) : null}
            </div>
            <ActionForm
                action={setPropertySharing.bind(null, property.id, false)}
                submitLabel="Make it private"
                successMessage="Private again. The link no longer works."
                variant="outline"
            />
        </div>
    )
}
