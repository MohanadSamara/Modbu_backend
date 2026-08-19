-- ============================================================================
-- Bitfield register support. Some D-300/500/700 registers are 256-bit alarm
-- blocks (16 consecutive 16-bit registers = 16 named alarm bits each), not
-- plain scaled numbers like the rest of the catalog. These two columns are
-- only meaningful when registers.data_size = 'bitfield':
--
--   word_count  how many consecutive registers to read (16 for a 256-bit block)
--   bit_labels  { [bitIndex]: label } naming which alarm each set bit means
--
-- Idempotent. Also mirrored into migrations/postgres/001_init.sql.
-- ============================================================================

ALTER TABLE registers
  ADD COLUMN IF NOT EXISTS word_count INTEGER,
  ADD COLUMN IF NOT EXISTS bit_labels JSONB;
