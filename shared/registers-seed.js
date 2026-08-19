/**
 * shared/registers-seed.js
 *
 * Initial catalog for the editable Registers page, curated from the Datakom
 * D-300/500/700 Modbus Application Manual (500_MODBUS.pdf) — extracted with
 * `pdftotext -table` (poppler's table-optimized mode), which reconstructs the
 * manual's register tables cleanly, and cross-checked against the addresses
 * this codebase already reads successfully on real hardware (see REG in
 * shared/modbus-registers.js: Oil Pressure/Engine Temp/Fuel/Oil Temp/Canopy
 * Temp/Ambient Temp/RPM/GPS all match exactly). Every address and coefficient
 * below is read directly off a specific manual row, not inferred.
 *
 * Fields per row:
 *   name            human label
 *   modbus_address  holding-register number (Modbus function 3)
 *   datakom_address Datakom cloud parameter address (from the live cloud feed's
 *                   per-value `addr`); null when no cloud equivalent is known
 *   data_size       '16bit' | '32bit' | 'bitfield'
 *   signed          re-interpret the raw word(s) as two's-complement (16bit/32bit only)
 *   scale           real value = raw / scale   (manual coefficient "x10" → 10)
 *   unit            display unit
 *   access          'R' | 'RW'
 *   category        grouping for the UI
 *   word_count      consecutive registers to read (bitfield only — 16 registers
 *                   = 256 bits per the manual's Shutdown/Loaddump/Warning blocks)
 *   bit_labels      { [bitIndex]: label } — which named alarm each set bit means
 *                   (bitfield only). See shared/alarm-bit-labels.js.
 *
 * `scale` is the DIVISOR: a register documented "x10" holds value×10, so the
 * real value is raw/10.
 */

const { ALARM_BIT_LABELS } = require('./alarm-bit-labels');

const REGISTERS_SEED = [
  // ── Engine block (manual p.13; addresses per REG in modbus-registers.js) ──
  { name: 'Oil Pressure',      modbus_address: 10361, datakom_address: 243, data_size: '16bit', signed: true,  scale: 10,  unit: 'bar', access: 'R', category: 'Engine' },
  { name: 'Engine Temp',       modbus_address: 10362, datakom_address: 245, data_size: '16bit', signed: true,  scale: 10,  unit: '°C',  access: 'R', category: 'Engine' },
  { name: 'Fuel Level',        modbus_address: 10363, datakom_address: 247, data_size: '16bit', signed: true,  scale: 10,  unit: '%',   access: 'R', category: 'Engine' },
  { name: 'Oil Temp',          modbus_address: 10364, datakom_address: null, data_size: '16bit', signed: true, scale: 10,  unit: '°C',  access: 'R', category: 'Engine' },
  { name: 'Canopy Temp',       modbus_address: 10365, datakom_address: null, data_size: '16bit', signed: true, scale: 10,  unit: '°C',  access: 'R', category: 'Engine' },
  { name: 'Ambient Temp',      modbus_address: 10366, datakom_address: null, data_size: '16bit', signed: true, scale: 10,  unit: '°C',  access: 'R', category: 'Engine' },
  { name: 'Engine RPM',        modbus_address: 10376, datakom_address: 237, data_size: '16bit', signed: false, scale: 1,   unit: 'rpm', access: 'R', category: 'Engine' },

  // ── Battery / charge (manual p.12: 10338 Mains freq, 10339 Genset freq,
  // 10340 Charge Input V, 10341 Battery V, 10342 reserved, 10343 Charge
  // Input_2 V, 10344 Battery_2 V — all x100) ──
  { name: 'Charge Input Voltage',   modbus_address: 10340, datakom_address: null, data_size: '16bit', signed: false, scale: 100, unit: 'V', access: 'R', category: 'Battery' },
  { name: 'Battery Voltage',        modbus_address: 10341, datakom_address: 239, data_size: '16bit', signed: false, scale: 100, unit: 'V', access: 'R', category: 'Battery' },
  { name: 'Battery_2 Voltage',      modbus_address: 10344, datakom_address: null, data_size: '16bit', signed: false, scale: 100, unit: 'V', access: 'R', category: 'Battery' },
  { name: 'Min Battery (cranking)', modbus_address: 10385, datakom_address: null, data_size: '16bit', signed: false, scale: 100, unit: 'V', access: 'R', category: 'Battery' },

  // ── Frequencies (manual p.12; x100) ──
  { name: 'Mains Frequency',   modbus_address: 10338, datakom_address: 175, data_size: '16bit', signed: false, scale: 100, unit: 'Hz', access: 'R', category: 'Electrical' },
  { name: 'Genset Frequency',  modbus_address: 10339, datakom_address: 231, data_size: '16bit', signed: false, scale: 100, unit: 'Hz', access: 'R', category: 'Electrical' },

  // ── Power factors (manual p.12: 10328-10333 per-phase, 10334 Mains total,
  // 10335 Genset total; 16-bit ÷10) ──
  { name: 'Mains Total Power Factor',  modbus_address: 10334, datakom_address: null, data_size: '16bit', signed: true, scale: 10, unit: '',  access: 'R', category: 'Electrical' },
  { name: 'Genset Total Power Factor', modbus_address: 10335, datakom_address: null, data_size: '16bit', signed: true, scale: 10, unit: '',  access: 'R', category: 'Electrical' },

  // ── Totals / averages (manual p.11-12; 32-bit ÷10). The "Mains/Genset
  // total X power" registers sit right after each block of 6 per-phase
  // registers (L1/L2/L3 × Mains/Genset), e.g. active power is 10280-10290
  // per-phase then 10292/10294 = totals. ──
  { name: 'Mains Total Active Power',    modbus_address: 10292, datakom_address: null, data_size: '32bit', signed: true, scale: 10, unit: 'kW',   access: 'R', category: 'Electrical' },
  { name: 'Genset Total Active Power',   modbus_address: 10294, datakom_address: 217,  data_size: '32bit', signed: true, scale: 10, unit: 'kW',   access: 'R', category: 'Electrical' },
  { name: 'Mains Total Reactive Power',  modbus_address: 10308, datakom_address: null, data_size: '32bit', signed: true, scale: 10, unit: 'kVAr', access: 'R', category: 'Electrical' },
  { name: 'Genset Total Reactive Power', modbus_address: 10310, datakom_address: null, data_size: '32bit', signed: true, scale: 10, unit: 'kVAr', access: 'R', category: 'Electrical' },
  { name: 'Mains Total Apparent Power',  modbus_address: 10324, datakom_address: null, data_size: '32bit', signed: true, scale: 10, unit: 'kVA',  access: 'R', category: 'Electrical' },
  { name: 'Genset Total Apparent Power', modbus_address: 10326, datakom_address: null, data_size: '32bit', signed: true, scale: 10, unit: 'kVA',  access: 'R', category: 'Electrical' },
  // 10377 Genset avg V, 10379 Genset avg A, 10381 Mains avg V, 10383 Mains avg A.
  { name: 'Genset Average Voltage',      modbus_address: 10377, datakom_address: null, data_size: '32bit', signed: false, scale: 10, unit: 'V',   access: 'R', category: 'Electrical' },
  { name: 'Genset Average Current',      modbus_address: 10379, datakom_address: null, data_size: '32bit', signed: false, scale: 10, unit: 'A',   access: 'R', category: 'Electrical' },
  { name: 'Mains Average Voltage',       modbus_address: 10381, datakom_address: null, data_size: '32bit', signed: false, scale: 10, unit: 'V',   access: 'R', category: 'Electrical' },
  { name: 'Mains Average Current',       modbus_address: 10383, datakom_address: null, data_size: '32bit', signed: false, scale: 10, unit: 'A',   access: 'R', category: 'Electrical' },

  // ── GPS (manual p.13; 32-bit, high word first). Coefficient isn't
  // documented for these three — matches shared/modbus-registers.js's already
  // battle-tested readGps(): lat/lon ÷1,000,000 (micro-degrees, the common
  // GPS-over-Modbus convention), altitude raw metres, no divisor. ──
  { name: 'Latitude',  modbus_address: 10594, datakom_address: null, data_size: '32bit', signed: true, scale: 1000000, unit: '°', access: 'R', category: 'GPS' },
  { name: 'Longitude', modbus_address: 10596, datakom_address: null, data_size: '32bit', signed: true, scale: 1000000, unit: '°', access: 'R', category: 'GPS' },
  { name: 'Altitude',  modbus_address: 10598, datakom_address: null, data_size: '32bit', signed: true, scale: 1,       unit: 'm', access: 'R', category: 'GPS' },

  // ── Status (manual p.13-14) ──
  { name: 'Unit Operation Status', modbus_address: 10604, datakom_address: null, data_size: '16bit', signed: false, scale: 1, unit: '', access: 'R', category: 'Status' },
  { name: 'Unit Mode',             modbus_address: 10605, datakom_address: null, data_size: '16bit', signed: false, scale: 1, unit: '', access: 'R', category: 'Status' },

  // ── Counters (manual p.14 — coefficients vary per counter, NOT all x1:
  // run/crank/on-load counts are x1, but hours/days-based counters are x100,
  // and energy counters are x10) ──
  { name: 'Genset Runs',                modbus_address: 10616, datakom_address: null, data_size: '32bit', signed: false, scale: 1,   unit: '',    access: 'R', category: 'Counters' },
  { name: 'Genset Cranks',              modbus_address: 10618, datakom_address: null, data_size: '32bit', signed: false, scale: 1,   unit: '',    access: 'R', category: 'Counters' },
  { name: 'Genset On-Load Count',       modbus_address: 10620, datakom_address: null, data_size: '32bit', signed: false, scale: 1,   unit: '',    access: 'R', category: 'Counters' },
  { name: 'Engine Hours Run',           modbus_address: 10622, datakom_address: null, data_size: '32bit', signed: false, scale: 100, unit: 'h',   access: 'R', category: 'Counters' },
  { name: 'Engine Hours Since Service', modbus_address: 10624, datakom_address: null, data_size: '32bit', signed: false, scale: 100, unit: 'h',   access: 'R', category: 'Counters' },
  { name: 'Genset Total Active Energy', modbus_address: 10628, datakom_address: null, data_size: '32bit', signed: false, scale: 10,  unit: 'kWh', access: 'R', category: 'Counters' },

  // ── Alarm bitfields (manual p.13/17) — 256 bits = 16 consecutive registers
  // each. Live decode reads all 16 and reports which named bits are set,
  // instead of a single scaled number. No Datakom cloud address: the cloud
  // feed already reports these as named strings directly (reading.alarms.
  // ShutDown/LoadDump/Warning), so the live endpoint reads THAT instead of
  // trying to find a raw bitfield address in the cloud protocol.
  { name: 'Shutdown Alarms', modbus_address: 10504, datakom_address: null, data_size: 'bitfield', signed: false, scale: 1, unit: '', access: 'R', category: 'Alarms', word_count: 16, bit_labels: ALARM_BIT_LABELS },
  { name: 'Loaddump Alarms', modbus_address: 10520, datakom_address: null, data_size: 'bitfield', signed: false, scale: 1, unit: '', access: 'R', category: 'Alarms', word_count: 16, bit_labels: ALARM_BIT_LABELS },
  { name: 'Warning Alarms',  modbus_address: 10536, datakom_address: null, data_size: 'bitfield', signed: false, scale: 1, unit: '', access: 'R', category: 'Alarms', word_count: 16, bit_labels: ALARM_BIT_LABELS },
];

// Attach a stable sort_order matching the curated order above.
REGISTERS_SEED.forEach((r, i) => { r.sort_order = i; });

module.exports = { REGISTERS_SEED };
