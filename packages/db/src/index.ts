import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import * as schema from "./schema";

export * from "./schema";
export { schema };

/**
 * Driver-agnostic database handle. Production uses postgres.js through
 * Hyperdrive; tests use PGlite. Code that takes a `Db` must stick to the query
 * builder, because `execute()` returns driver-specific shapes.
 */
export type Db = PgDatabase<PgQueryResultHKT, typeof schema>;

export type CardStatus = (typeof schema.cardStatus.enumValues)[number];
export type IntroStatus = (typeof schema.introStatus.enumValues)[number];
