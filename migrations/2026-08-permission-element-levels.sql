-- ============================================================================
-- Per-element access level on permission→UI-element mappings. Lets one
-- permission grant DIFFERENT access to different elements it covers (e.g.
-- read-only on one field, full control on another), instead of one level
-- inferred globally from the permission's own key suffix (today's behavior).
--
-- Backfill preserves EXACTLY today's inferred behavior for every existing
-- mapping: a mapping owned by a `.read`-suffixed permission becomes 'read',
-- everything else stays the 'write' default — so no existing canUseElement()
-- check changes behavior until an admin explicitly edits a mapping.
--
-- Idempotent. Mirrored into migrations/postgres/001_init.sql.
-- ============================================================================

ALTER TABLE permission_ui_elements
  ADD COLUMN IF NOT EXISTS access_level VARCHAR(8) NOT NULL DEFAULT 'write';

UPDATE permission_ui_elements pue
   SET access_level = 'read'
  FROM permissions p
 WHERE p.permission_key = pue.permission_key
   AND p.permission_key LIKE '%.read'
   AND pue.access_level = 'write'; -- only touch untouched (still-default) rows
