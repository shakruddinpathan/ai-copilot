-- migrate: manual
-- Docs answers step 6: search reads vectors from knowledge_embeddings only, so chunk rows drop their old in-JSON
-- copy (vector, embedModel). Code before step 6 (main) still reads them: once this runs, rolling back to it loses
-- docs vector search. So it is MANUAL (skipped at app startup): apply it with `npm run migrate` LAST, after the
-- step 6 code is deployed and a rollback is no longer needed (docs/specs/docs-answers.md step 12 checklist).
-- data is json (not jsonb): cast to remove the keys, then back
UPDATE knowledge_chunks SET data = (data::jsonb - 'vector' - 'embedModel')::json
WHERE data::jsonb ?| array['vector', 'embedModel'];
