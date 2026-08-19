/**
 * shared/alarm-bit-labels.js
 *
 * Bit-index → human label for the D-300/500/700's 256-bit alarm registers
 * (manual p.17, "LIST OF ALARM BITS"). The SAME bit numbering applies to all
 * three alarm blocks (Shutdown/Loaddump/Warning) — which register you read
 * determines the alarm's severity class, not the bit number itself.
 *
 * Bits 0-7 and 8-47 are documented only as generic ranges ("on-board digital
 * input alarms" / "extension input alarms"), not individually named, so they
 * get a generic per-bit label. Bits 48-141 are individually named in the
 * manual. Bits 142-255 are marked "Reserved Alarms" and are intentionally
 * left out of this map — an unlabeled bit that comes back set just displays
 * as "Bit N" in the decoder.
 */

const ALARM_BIT_LABELS = {};
for (let i = 0; i <= 7; i++) ALARM_BIT_LABELS[i] = `Digital Input ${i + 1}`;
for (let i = 8; i <= 47; i++) ALARM_BIT_LABELS[i] = `Extension Input ${i - 7}`;

Object.assign(ALARM_BIT_LABELS, {
  48: 'Genset Low Frequency',
  49: 'Genset High Frequency',
  50: 'Genset Low RPM',
  51: 'Genset High RPM',
  52: 'Genset Low Voltage',
  53: 'Genset High Voltage',
  54: 'Low Oil Pressure',
  55: 'High Oil Pressure',
  56: 'Low Engine Temp',
  57: 'High Engine Temp',
  58: 'Low Fuel Level',
  59: 'High Fuel Level',
  60: 'Low Oil Temp',
  61: 'High Oil Temp',
  62: 'Low Canopy Temp',
  63: 'High Canopy Temp',
  64: 'Low Ambient Temp',
  65: 'High Ambient Temp',
  66: 'Sender 1 Low Level',
  67: 'Sender 2 Low Level',
  68: 'Sender 3 Low Level',
  69: 'Sender 4 Low Level',
  70: 'Sender 5 Low Level',
  71: 'Sender 6 Low Level',
  72: 'Sender 7 Low Level',
  73: 'Sender 8 Low Level',
  74: 'Sender 1 High Level',
  75: 'Sender 2 High Level',
  76: 'Sender 3 High Level',
  77: 'Sender 4 High Level',
  78: 'Sender 5 High Level',
  79: 'Sender 6 High Level',
  80: 'Sender 7 High Level',
  81: 'Sender 8 High Level',
  82: 'Oil Pressure Sender Open',
  83: 'Engine Temp Sender Open',
  84: 'Fuel Level Sender Open',
  85: 'Oil Temp Sender Open',
  86: 'Canopy Temp Sender Open',
  87: 'Ambient Temp Sender Open',
  88: 'Sender 1 Open Circuit',
  89: 'Sender 2 Open Circuit',
  90: 'Sender 3 Open Circuit',
  91: 'Sender 4 Open Circuit',
  92: 'Sender 5 Open Circuit',
  93: 'Sender 6 Open Circuit',
  94: 'Sender 7 Open Circuit',
  95: 'Sender 8 Open Circuit',
  96: 'Low Battery Voltage',
  97: 'High Battery Voltage',
  98: 'Fail To Start',
  99: 'Fail To Stop',
  100: 'Low Charge Voltage',
  101: 'J1939 ECU Error',
  102: 'High Air Inlet Temp',
  103: 'Low Coolant Level',
  104: 'Voltage Unbalance',
  105: 'Current Unbalance',
  106: 'Over Current',
  107: 'Over Load',
  108: 'Reverse Power',
  109: 'Gen Phase Order Fail',
  110: 'Mains Phase Order Fail',
  111: 'Gen CB Fail To Close',
  112: 'Gen CB Fail To Open',
  113: 'Mains CB Fail To Close',
  114: 'Mains CB Fail To Open',
  115: 'Device Address Fail',
  116: 'Comm. Bus Error',
  117: 'Excitation Lost',
  118: 'Service 1 Request',
  119: 'Service 2 Request',
  120: 'Service 3 Request',
  121: 'G59: No Mains Frequency',
  122: 'G59: Mains Freq Fail',
  123: 'G59: Mains Reverse Power',
  124: 'G59: R.o.c.o.f. df/dt',
  125: 'G59: Vector Shift',
  126: 'NVM Function Failure',
  127: 'Communication Lost',
  128: 'Synchronization Fail',
  129: 'Loss Of Pick-Up Signal',
  130: 'Unit Not Tested',
  131: 'Wrong Expansion Order',
  132: 'Busbar Voltage Fail',
  133: 'Busbar Frequency Fail',
  134: 'Min Genset Not Reached',
  135: 'Dead Bus Voltage Exceeded',
  136: 'Insufficient Startup Power',
  137: 'Fuel Pump Failure',
  138: 'Unit Locked',
  139: 'EEPROM Write Fault',
  140: 'Low Battery-2 Voltage',
  141: 'High Battery-2 Voltage',
});

module.exports = { ALARM_BIT_LABELS };
