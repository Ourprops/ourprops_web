import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { setPropertySharing } from "../app/account/dashboard/properties/[id]/actions"
import { Sharing } from "../app/account/dashboard/properties/[id]/sharing"
import { PropertyCard } from "../app/account/dashboard/property-card"

const ID = "aaaaaaaa-0000-4000-8000-000000000001"
const rpc = vi.fn()
const getClaims = vi.fn()
const refresh = vi.fn()

vi.mock("@/lib/supabase/server", () => ({ createClient: async () => ({ auth: { getClaims }, rpc }) }))
vi.mock("next/cache", () => ({ refresh: () => refresh() }))
vi.mock("next/navigation", () => ({
    redirect: (path: string) => {
        throw new Error(`NEXT_REDIRECT ${path}`)
    },
}))

afterEach(cleanup)
beforeEach(() => {
    vi.resetAllMocks()
    vi.spyOn(console, "error").mockImplementation(() => {})
    getClaims.mockResolvedValue({ data: { claims: { sub: "owner" } } })
    rpc.mockResolvedValue({ error: null })
})

describe("setPropertySharing", () => {
    test("sends a signed-out visitor to log in, without touching the property", async () => {
        getClaims.mockResolvedValue({ data: null })
        await expect(setPropertySharing(ID, true, null)).rejects.toThrow("NEXT_REDIRECT /account/login")
        expect(rpc).not.toHaveBeenCalled()
    })

    test("refuses values that aren't an id and a yes or no", async () => {
        expect(await setPropertySharing("nope", true, null)).toEqual({ error: "Property not found." })
        expect(await setPropertySharing(ID, "yes" as unknown as boolean, null)).toEqual({ error: "Property not found." })
        expect(rpc).not.toHaveBeenCalled()
    })

    test("shares, and says why when the database refuses", async () => {
        expect(await setPropertySharing(ID, true, null)).toBeNull()
        expect(rpc).toHaveBeenCalledWith("set_property_sharing", { property_id: ID, shared: true })
        expect(refresh).toHaveBeenCalledOnce()

        rpc.mockResolvedValue({ error: { code: "23514", message: "You can share a property once it is verified." } })
        expect(await setPropertySharing(ID, true, null)).toEqual({ error: "You can share a property once it is verified." })
    })
})

describe("what the owner sees", () => {
    const property = { id: ID, prop_id: "PROP-abc123", name: "Plot", status: "active", visibility: "private" }

    test("a private property offers sharing, and no link that wouldn't work", () => {
        render(<Sharing property={property} />)
        expect(screen.getByRole("button", { name: "Share this property" })).toBeTruthy()
        expect(screen.queryByRole("link")).toBeNull()
    })

    test("a shared one has its link and a way to make it private", () => {
        render(<Sharing property={{ ...property, visibility: "unlisted" }} />)
        expect(screen.getByRole("link", { name: /View public record/ }).getAttribute("href")).toBe("/record/PROP-abc123")
        expect(screen.getByRole("button", { name: "Copy link" })).toBeTruthy()
        expect(screen.getByRole("button", { name: "Make it private" })).toBeTruthy()
    })

    test("a paused one can be made private, but not sent round as verified", () => {
        render(<Sharing property={{ ...property, status: "suspended", visibility: "unlisted" }} />)
        expect(screen.getByRole("button", { name: "Make it private" })).toBeTruthy()
        expect(screen.queryByRole("link", { name: /WhatsApp/ })).toBeNull()
    })

    test("the property list links to the record only when it is shared", () => {
        const summary = { ...property, city_town: "Accra", region: "Greater Accra", changes_requested_message: null, identity_requested: false, updated_at: "2026-12-28T10:00:00Z" }
        const { rerender } = render(<PropertyCard property={summary} />)
        expect(screen.getByText(/Private: only you and our team/)).toBeTruthy()
        expect(screen.queryByRole("link", { name: /View public record/ })).toBeNull()
        rerender(<PropertyCard property={{ ...summary, visibility: "unlisted" }} />)
        expect(screen.getByRole("link", { name: /View public record/ })).toBeTruthy()
    })
})
