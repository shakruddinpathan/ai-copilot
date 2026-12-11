// In-memory Postgres for tests (PGlite) with the pgvector extension loaded, as Neon has it.
// Every test database goes through newPg(): migration 009 needs CREATE EXTENSION vector.
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";

export const newPg = (opts = {}) => new PGlite({ ...opts, extensions: { vector, ...opts.extensions } });
