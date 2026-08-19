-- ============================================================================
-- Add per-device contact info: the name, phone number, and role/title of the
-- person responsible for a device.
--
-- These fields are ALWAYS manually entered. Datakom's cloud tree has no
-- concept of a responsible contact, so datakom-sync.js never reads or writes
-- these columns — see the note next to createDevice() in that file.
--
-- Idempotent: safe to re-run (Postgres ADD COLUMN IF NOT EXISTS).
-- Also mirrored into migrations/postgres/001_init.sql for fresh installs.
-- ============================================================================

ALTER TABLE devices
  ADD COLUMN IF NOT EXISTS contact_name  VARCHAR(150),
  ADD COLUMN IF NOT EXISTS contact_phone VARCHAR(40),
  ADD COLUMN IF NOT EXISTS contact_role  VARCHAR(100);
