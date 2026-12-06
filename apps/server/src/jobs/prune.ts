import { Effect, Layer, Schedule } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { AppConfig } from "../config.ts"

/**
 * A withdrawn generated listing is kept until it was listed this long ago,
 * so its page and the watch pages that showed it still open for a day.
 */
export const KEEP_WITHDRAWN_HOURS = 24

/**
 * Listings deleted per pass, in one short transaction. Small passes keep the
 * write-ahead log small too, which matters on a small database volume: a
 * month of backlog (about 59,000 listings) clears in a couple of hours.
 */
export const PRUNE_BATCH = 500

export interface PruneOptions {
  readonly keepHours?: number
  readonly batch?: number
}

/**
 * Deletes generated listings that were withdrawn and listed more than
 * KEEP_WITHDRAWN_HOURS ago, with their match decisions and the vault items
 * no other listing uses. The generator lists a card every 45 seconds and
 * only withdraws old ones, so without this every listing it ever made stays
 * in the database, each with a 384-number vector.
 *
 * A listing that a purchase or an agent run points to is kept, so proposals,
 * purchases and the agent's log never lose their card. Seed listings, sold
 * listings and active ones are never touched. Two servers can prune at once
 * (an old and a new deploy): each skips the rows the other has locked.
 */
export const pruneOnce = Effect.fn("prune.once")(function* (options: PruneOptions = {}) {
  const sql = yield* SqlClient
  const keepHours = options.keepHours ?? KEEP_WITHDRAWN_HOURS
  const batch = options.batch ?? PRUNE_BATCH
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const doomed = yield* sql<{ readonly id: string; readonly vaultItemId: string }>`
        SELECT l.id, l.vault_item_id FROM listings l
        WHERE l.source = 'generator' AND l.status = 'withdrawn'
          AND l.listed_at < now() - make_interval(hours => ${keepHours})
          AND NOT EXISTS (SELECT 1 FROM purchases p WHERE p.listing_id = l.id)
          AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.listing_id = l.id)
        ORDER BY l.listed_at
        LIMIT ${batch}
        FOR UPDATE OF l SKIP LOCKED`
      if (doomed.length === 0) return 0
      const ids = doomed.map((d) => d.id)
      const vaultItemIds = [...new Set(doomed.map((d) => d.vaultItemId))]
      yield* sql`DELETE FROM match_decisions WHERE listing_id IN ${sql.in(ids)}`
      // listing_search rows go with their listing (ON DELETE CASCADE); withdrawn listings have none anyway.
      yield* sql`DELETE FROM listings WHERE id IN ${sql.in(ids)}`
      // A vault item listed twice is one of the traps, so another listing may still use it.
      yield* sql`
        DELETE FROM vault_items v
        WHERE v.id IN ${sql.in(vaultItemIds)}
          AND NOT EXISTS (SELECT 1 FROM listings l WHERE l.vault_item_id = v.id)`
      return ids.length
    })
  )
})

/** Runs every PRUNE_INTERVAL_SECONDS for the life of the server; 0 turns it off. */
export const PruneLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const { pruneIntervalSeconds } = yield* AppConfig
    if (pruneIntervalSeconds <= 0) return
    const tick = pruneOnce().pipe(
      Effect.tap((deleted) =>
        deleted > 0 ? Effect.logInfo(`pruned ${deleted} withdrawn generated listings`) : Effect.void
      ),
      Effect.catchCause((cause) => Effect.logWarning("prune run failed", cause))
    )
    yield* tick.pipe(Effect.repeat(Schedule.spaced(`${pruneIntervalSeconds} seconds`)), Effect.forkScoped)
  })
)
