-- ============================================================================
-- Visual page-builder layouts. Each row stores ONE page's full element tree as
-- JSON (the universal schema from the frontend's src/lib/pageSchema.js): a
-- nested container/heading/text/image/button structure. page_key scopes a
-- layout to a page/route so the same table backs many editable pages.
--
-- This is distinct from:
--   • page_content    — text/style overrides on FIXED existing elements
--   • dashboard_widgets — draggable widget grid on the dashboard
-- page_layouts is the general Wix/Webflow-style tree the page builder renders.
--
-- Idempotent. Mirrored into migrations/postgres/001_init.sql.
-- ============================================================================

CREATE TABLE IF NOT EXISTS page_layouts (
  page_key    VARCHAR(64) PRIMARY KEY,
  layout_json JSONB NOT NULL,
  updated_by  INTEGER,
  updated_at  TIMESTAMP NOT NULL DEFAULT NOW()
);
