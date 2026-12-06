import { generateListing, type LabelledListing } from "@slabwatch/seed"
import { expect, layer } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { CatalogRepo } from "../src/catalog/CatalogRepo.ts"
import { makeState } from "../src/jobs/generator.ts"
import { pruneOnce } from "../src/jobs/prune.ts"
import { RuleRepo } from "../src/rules/RuleRepo.ts"
import { seed, testLayer } from "./db.ts"
import { ruleFor } from "./rules.ts"

const TestLive = testLayer("prune")

layer(TestLive, { timeout: "120 seconds", excludeTestServices: true })("prune", (it) => {
  /** A generated listing listed `hoursAgo`, withdrawn unless asked otherwise. */
  const listGenerated = Effect.fnUntraced(function* (hoursAgo: number, status: "active" | "withdrawn" = "withdrawn") {
    const catalog = yield* CatalogRepo
    const sql = yield* SqlClient
    const state = yield* makeState
    const item: LabelledListing = generateListing(state, { prefix: "PR", source: "generator", listedMinutesAgo: hoursAgo * 60 })
    yield* catalog.insertListings([item])
    if (status === "withdrawn") yield* sql`UPDATE listings SET status = 'withdrawn' WHERE id = ${item.listing.id}`
    return item.listing
  })

  const exists = Effect.fnUntraced(function* (table: "listings" | "vault_items" | "match_decisions", column: string, id: string) {
    const sql = yield* SqlClient
    const rows = yield* sql<{ readonly n: number }>`SELECT count(*)::int AS n FROM ${sql(table)} WHERE ${sql(column)} = ${id}`
    return (rows[0]?.n ?? 0) > 0
  })

  it.effect("deletes generated listings withdrawn over a day ago, and keeps what anything still points to", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const rules = yield* RuleRepo
      const catalog = yield* CatalogRepo

      const old = yield* listGenerated(30)
      const recent = yield* listGenerated(2)
      const oldActive = yield* listGenerated(30, "active")
      const proposed = yield* listGenerated(30)
      const ran = yield* listGenerated(30)
      const shared = yield* listGenerated(30)
      // A seed listing is never pruned, whatever its status and age.
      const seeded = seed.listings[0]!.listing
      yield* sql`UPDATE listings SET status = 'withdrawn', listed_at = now() - interval '30 days' WHERE id = ${seeded.id}`
      // A vault item listed twice: the old listing goes, the vault item stays with the other one.
      yield* sql`
        INSERT INTO listings (id, vault_item_id, seller_id, title, description, price_minor, currency, status, listed_at, source)
        SELECT 'PR-twin', vault_item_id, seller_id, title, description, price_minor, currency, 'active', now(), 'generator'
        FROM listings WHERE id = ${shared.id}`

      const view = (yield* catalog.getListing(proposed.id))!
      const rule = ruleFor(view)
      yield* rules.insert({ rule, softEmbedding: null })
      const decide = (listingId: string) => sql`
        INSERT INTO match_decisions (rule_id, listing_id, pipeline_version, verdict, decided_at, field_checks)
        VALUES (${rule.id}, ${listingId}, 'v2', 'reject', 'hard_filter', '[]'::jsonb)`
      yield* decide(old.id)
      yield* decide(proposed.id)
      yield* sql`
        INSERT INTO purchases (id, rule_id, buyer_wallet, listing_id, actor, price_minor, currency, price_usd_cents, status)
        VALUES ('P-prune', ${rule.id}, ${rule.ownerWallet}, ${proposed.id}, 'agent:A-prune', 100, 'USD', 100, 'proposed')`
      yield* sql`
        INSERT INTO agent_runs (id, rule_id, listing_id, trigger, status, outcome)
        VALUES ('A-prune', ${rule.id}, ${ran.id}, 'new_match', 'done', 'no_purchase')`

      expect(yield* pruneOnce()).toBe(2)

      expect(yield* exists("listings", "id", old.id)).toBe(false)
      expect(yield* exists("vault_items", "id", old.vaultItemId)).toBe(false)
      expect(yield* exists("match_decisions", "listing_id", old.id)).toBe(false)

      expect(yield* exists("listings", "id", shared.id)).toBe(false)
      expect(yield* exists("vault_items", "id", shared.vaultItemId)).toBe(true)

      for (const kept of [recent, oldActive, proposed, ran, seeded]) expect(yield* exists("listings", "id", kept.id)).toBe(true)
      expect(yield* exists("match_decisions", "listing_id", proposed.id)).toBe(true)

      // Nothing left to do.
      expect(yield* pruneOnce()).toBe(0)
    }))

  it.effect("deletes at most one batch per pass, oldest first", () =>
    Effect.gen(function* () {
      const oldest = yield* listGenerated(50)
      const older = yield* listGenerated(40)
      const old = yield* listGenerated(26)

      expect(yield* pruneOnce({ batch: 2 })).toBe(2)
      expect(yield* exists("listings", "id", oldest.id)).toBe(false)
      expect(yield* exists("listings", "id", older.id)).toBe(false)
      expect(yield* exists("listings", "id", old.id)).toBe(true)

      expect(yield* pruneOnce({ batch: 2 })).toBe(1)
      expect(yield* pruneOnce({ batch: 2 })).toBe(0)
    }))
})
