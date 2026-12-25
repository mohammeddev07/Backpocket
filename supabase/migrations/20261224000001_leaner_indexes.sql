-- Search, "more like this" and reminder picks only ever rank one user's links.
-- A vector index over everyone's returns the nearest rows from all users and
-- filters by owner afterwards, so other people's closer links can crowd out a
-- user's own. Reading just that user's rows and ranking them exactly is complete,
-- cheap at a few thousand links each, and spares every write the index upkeep.
drop index if exists public.links_embedding_hnsw;

-- Nothing queries by these: sync pages on synced_at, and duplicate checks run on
-- the device.
drop index if exists public.folders_user_updated;
drop index if exists public.links_user_updated;
drop index if exists public.plans_user_updated;
drop index if exists public.links_user_normalized_url;
