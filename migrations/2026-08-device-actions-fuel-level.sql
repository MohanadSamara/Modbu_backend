-- Captures the most recently known fuel level (%) alongside each device
-- action, so the Events log (and its Excel export) can show what the fuel
-- level actually was when a START/STOP/alarm happened, not just the action
-- itself. Nullable — older rows and any device with no fuel data simply have
-- no value here.
ALTER TABLE device_actions ADD COLUMN IF NOT EXISTS fuel_level NUMERIC(5,2);
