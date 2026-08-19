const express = require('express');
const readline = require('readline');
const singleInstance = require('./single-instance');

// CLI-only globals: which device the interactive menu is pointed at. HTTP
// requests are per-device (addressed by ?device_id=) and never rely on these.
let currentDeviceConfig = null;
let currentDeviceId = null;
let lastConnectAttemptAt = 0;

// Device alarm snooze timestamps: { deviceId → snooze_until_ms }
// Shared across all users/browsers so multiple users on the same device respect
// each other's alarm accepts. This Map is a write-through cache in front of the
// device_snoozes table — it is seeded from the DB at startup (loadSnoozes) and
// every write also persists, so snoozes now survive a server restart.
const deviceSnoozes = new Map();

require('dotenv').config();
// Direct Modbus TCP to devices on a network this server can reach.
const { connectModbus, disconnectModbus, closeAll, getSession, isConnected, stopButton, startButton, readFuel, readGps, readRegisters, readTelemetry, getDeviceConfig } = require('./modbus_connect');
const telemetryWs = require('./telemetry-ws');
const { bucketEvents } = require('./lib/telemetry-math');
// Per-brand read-only data sources (e.g. Datakom Rainbow over WebSocket). Modbus
// brands don't use this — they're read via modbus_connect. See brand-adapters.js.
const brandAdapters = require('./brand-adapters');

// Build a per-device target ({ deviceId | ip, port }) from request query params.
// Every read/write op is addressed to a specific device's connection so two
// users never operate on each other's device.
function targetFromReq(req) {
  const deviceId = req.query.device_id ? parseInt(req.query.device_id) : null;
  const ip = req.query.ip || null;
  const port = req.query.port ? parseInt(req.query.port) : undefined;
  return { deviceId, ip, port };
}

// Parse a body value to an integer, or null for empty/blank/non-numeric input
// (used by register CRUD where address fields are optional).
function intOrNull(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = parseInt(v);
  return Number.isInteger(n) ? n : null;
}

// A register's data_size must be one of exactly these three shapes; anything
// else falls back to '16bit' rather than writing garbage into the column.
function registerDataSize(v) {
  return v === '32bit' || v === 'bitfield' ? v : '16bit';
}
const { initPool, closePool, getConnection, logDeviceAction, logFuelReading, getConsumptionRate, getFuelHistory, getEventTimes, checkFuelAlarms, ensureAlarmsTable, insertAlarm, getActiveAlarms, acknowledgeAlarm, ensureSnoozeTable, getActiveSnoozes, setSnooze, ensureDatakomNodeNamesTable, getDatakomNodeNames, setDatakomNodeName, ensureDatakomNodeContainersTable, getDatakomNodeContainers, setDatakomNodeContainer, ensureProjectParentColumn, ensureDeviceContactColumns, ensureDeviceActionsFuelColumn, projectParentWouldCycle, ensurePageContentTable, ensureDashboardWidgetsTable, ensureRegistersTable, ensureRegisterBitfieldColumns, ensureRegistersSeed, ensureRegistersTopUp, ensurePageLayoutsTable, getPageLayout, savePageLayout, getPageContent, savePageContent, ensureSettingsTables, ensureRbacSeed, ensureUiElementCatalog, ensurePermissionElementLevels, ensureDatakomSyncTables, getSystemSetting, setSystemSetting } = require('./db');
// Datakom cloud→DB sync job: materialises the Rainbow tree as editable
// projects/locations/devices rows (see datakom-sync.js).
const datakomSync = require('./datakom-sync');
const { query, execute } = require('./db-helpers');
const authRoutes  = require('./routes-auth');
const userRoutes  = require('./routes-users');
const { authenticate, requirePermission, requireAnyPermission, requirePermissionIfBodyPresent, optionalAuthenticate, enforceMappedPermissions } = require('./middleware');
const { visibleProjects, visibleLocationIds, filterVisibleDevices } = require('./nav-scope');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const app = express();

// Railway (and Cloudflare in front of it) sit between the client and this
// process, so req.ip would otherwise be the proxy's address — trust the
// nearest hop's X-Forwarded-For so rate limiting and audit-log IPs reflect
// the real client.
app.set('trust proxy', 1);

// Security headers. CSP is left off: the frontend loads Google Fonts from
// fonts.googleapis.com/fonts.gstatic.com, and helmet's default CSP would
// block that unless explicitly allow-listed — the other headers (frame
// protection, MIME sniffing, HSTS) are worth having without that risk.
app.use(helmet({ contentSecurityPolicy: false }));
app.use(compression());

// Support --port <n> passed via CLI (e.g. npm run dev -- --port 5400)
const _cliArgs = process.argv.slice(2);
const _portArgIdx = _cliArgs.indexOf('--port');
const PORT = (_portArgIdx !== -1 ? parseInt(_cliArgs[_portArgIdx + 1], 10) : null)
          || parseInt(process.env.PORT, 10)
          || 3000;

const _allowedOrigins = (process.env.CORS_ORIGINS || 'http://localhost:5173,http://localhost:3000')
  .split(',').map(o => o.trim()).filter(Boolean);
app.use(cors({ origin: _allowedOrigins }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static files from public directory
app.use(express.static('public'));

// Data-driven authorization: enforce admin-defined permission→endpoint mappings
// on top of the built-in route guards. Runs after body parsing so it can read
// project/location/device ids from the request for scoped checks.
app.use(optionalAuthenticate, enforceMappedPermissions);

// CLI Full Menu
function printMenu() {
  console.log('\n=== MODBUS MENU ===');
  console.log('1) Connect device_id');
  console.log('2) Connect IP:port');
  console.log('3) Status');
  console.log('4) Start');
  console.log('5) Stop');
  console.log('6) Fuel');
  console.log('7) Disconnect');
  console.log('8) Add device');
  console.log('9) Menu');
  console.log('0) Exit');
}

function ask(question) {
  return new Promise((resolve) => rl.question(question, (answer) => resolve(answer.trim())));
}

async function menuConnectDevice() {
  const deviceId = parseInt(await ask('Device ID: '));
  if (!deviceId) return;
  try {
    const config = await getDeviceConfig(deviceId);
    if (config) {
      const result = await connectModbus(deviceId);
      if (result.ok) {
        currentDeviceConfig = config;
        currentDeviceId = config.device_id;
        console.log(`✅ Connected ${config.name}`);
      } else {
        console.log('Connect fail:', result.error);
      }
    }
  } catch (err) {
    console.log('Connect fail:', err.message);
  }
}

async function menuConnectManual() {
  const ip = await ask('IP: ');
  const port = parseInt(await ask('Port (502): ') || '502');
  try {
    const result = await connectModbus(null, ip, port);
    if (result.ok) {
      currentDeviceConfig = { name: 'Manual', ip, port };
      currentDeviceId = null;
      console.log(`✅ Manual ${ip}:${port}`);
    } else {
      console.log('Fail:', result.error);
    }
  } catch (err) {
    console.log('Fail:', err.message);
  }
}

// The device the CLI is currently pointed at, as a hub target.
function cliTarget() {
  if (currentDeviceId) return { deviceId: currentDeviceId };
  if (currentDeviceConfig?.ip) return { ip: currentDeviceConfig.ip, port: currentDeviceConfig.port };
  return {};
}

function menuStatus() {
  console.log(isConnected(cliTarget()) ? 'Connected' : 'Disconnected');
  console.log('ID:', currentDeviceId || 'N/A');
  console.log('Config:', JSON.stringify(currentDeviceConfig || null));
}

async function menuStart() {
  if (!isConnected(cliTarget())) return console.log('Connect first!');
  try {
    await startButton(cliTarget());
    if (currentDeviceId) await logDeviceAction(currentDeviceId, 'START');
    console.log('Start OK');
  } catch (err) {
    console.log('Start fail:', err.message);
  }
}

async function menuStop() {
  if (!isConnected(cliTarget())) return console.log('Connect first!');
  try {
    const ok = await stopButton(cliTarget());
    if (ok && currentDeviceId) await logDeviceAction(currentDeviceId, 'STOP');
    console.log(ok ? 'Stop OK' : 'Stop fail');
  } catch (err) {
    console.log('Stop fail:', err.message);
  }
}

async function menuFuel() {
  if (!isConnected(cliTarget())) return console.log('Connect first!');
  try {
    const f = await readFuel(cliTarget());
    console.log('Fuel:', f ? f + '%' : 'Fail');
  } catch (err) {
    console.log('Fuel fail:', err.message);
  }
}

async function menuDisconnect() {
  await disconnectModbus(cliTarget());
  currentDeviceConfig = currentDeviceId = null;
  console.log('Disconnected');
}

async function menuAddDevice() {
  const id = parseInt(await ask('ID: '));
  const name = await ask('Name: ');
  const ip = await ask('IP: ');
  const port = parseInt(await ask('Port: ') || '502');
  const status = await ask('Status: ') || 'offline';
  const conn = await getConnection();
  if (conn) {
    try {
      await conn.execute(
`INSERT INTO devices (device_id, device_name, device_ip, device_port, status) VALUES (:device_id, :device_name, :device_ip, :device_port, :status)`,
        { device_id: id, device_name: name, device_ip: ip, device_port: port, status },
        { autoCommit: true }
      );
      console.log('Added OK');
    } catch (err) {
      console.log('Add fail:', err.message);
    } finally {
      await conn.close();
    }
  }
}

async function startCLI() {
  printMenu();
  while (true) {
    const ch = await ask('Choice: ');
    switch (ch) {
      case '1': await menuConnectDevice(); break;
      case '2': await menuConnectManual(); break;
      case '3': menuStatus(); break;
      case '4': await menuStart(); break;
      case '5': await menuStop(); break;
      case '6': await menuFuel(); break;
      case '7': await menuDisconnect(); break;
      case '8': await menuAddDevice(); break;
      case '9': printMenu(); break;
      case '0': rl.close(); return;
      default: console.log('Invalid');
    }
  }
}

// ── Auth & user-management routes ────────────────────────────────────────
// /api/auth/*  : login, logout, refresh, me, change-password (no /register —
//                user creation is admin-only via /api/users)
// /api/users/* : admin user CRUD, role assignment
// /api/roles, /api/permissions, /api/audit  (also under userRoutes)
// Unauthenticated health probe — the frontend header pill polls this to show
// live backend reachability. Must be registered BEFORE the /api routers,
// whose router-level authenticate would otherwise 401 it. Exposes nothing
// beyond liveness.
app.get('/api/health', (_, res) => res.json({ ok: true, uptime: Math.floor(process.uptime()) }));

app.use('/api/auth', authRoutes);
app.use('/api',      userRoutes);

// API
// The root path intentionally has no route: when deploy/www exists it serves
// the hosted frontend (see the block near the bottom of this file); health
// probes use /api/health above.

// ── Session endpoint — returns current Modbus connection state ────────────
// The frontend calls this on every Projects tab mount to restore UI state
// without triggering a new TCP connect.
app.get('/api/modbus/session', authenticate, requirePermission('device.read'), (_, res) => {
  const session = getSession();

  // Inject Datakom Rainbow connections into the devices list so the health
  // dashboard's "Device Connections" section shows them alongside Modbus devices.
  const dkAdapter = brandAdapters.getAdapter('datakom');
  if (dkAdapter?.isReady?.()) {
    // Only a CONNECTED Modbus entry suppresses the cloud injection (local Modbus
    // wins when it's actually up). A disconnected/failed Modbus entry — e.g. left
    // behind by a Connect attempt that timed out because we're off the device's
    // LAN — must NOT block the cloud path, or clicking Connect would knock the
    // device offline instead of falling back to Datakom.
    const connectedIds = new Set(
      session.devices
        .filter((d) => d.connected && d.deviceId != null)
        .map((d) => Number(d.deviceId))
    );
    for (const [devId, did] of _deviceIdToDid) {
      if (connectedIds.has(devId)) continue;
      const r = dkAdapter.getReading(did);
      if (r?.reading) {
        session.devices.push({
          connected: true,
          deviceId:  devId,
          method:    'datakom-rainbow',
          did,
          readAt:    r.reading.readAt,
        });
        connectedIds.add(devId);
      }
    }
    if (!session.connected && session.devices.some((d) => d.connected)) {
      session.connected = true;
    }
  }

  res.json(session);
});

// ── Register catalog (Registers page) ─────────────────────────────────────
// DB-backed, user-editable register map. Live values resolve on either
// carrier: Modbus holding register (by modbus_address) or the Datakom cloud
// feed (by datakom_address), since the two use different address spaces.

// GET /api/registers — the catalog (definitions only, no live values).
app.get('/api/registers', authenticate, requirePermission('register.read'), async (req, res) => {
  try {
    const rows = await query(
      `SELECT register_id, name, modbus_address, datakom_address, data_size, signed,
              scale, unit, access, category, description, sort_order, enabled,
              word_count, bit_labels
         FROM registers
        ORDER BY sort_order, register_id`
    );
    res.json(rows);
  } catch (e) {
    console.error('GET /api/registers error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/registers', authenticate, requirePermission('register.write'), async (req, res) => {
  const b = req.body || {};
  const name = String(b.name || '').trim();
  if (!name) return res.status(400).json({ error: 'name is required' });
  try {
    const result = await execute(
      `INSERT INTO registers
         (name, modbus_address, datakom_address, data_size, signed, scale, unit, access, category, description, sort_order, enabled, word_count, bit_labels, created_by, updated_by)
       VALUES
         (:name, :modbus_address, :datakom_address, :data_size, :signed, :scale, :unit, :access, :category, :description, :sort_order, :enabled, :word_count, :bit_labels, :userId, :userId)
       RETURNING register_id`,
      {
        name,
        modbus_address: intOrNull(b.modbus_address),
        datakom_address: intOrNull(b.datakom_address),
        data_size: registerDataSize(b.data_size),
        signed: !!b.signed,
        scale: Number.isFinite(Number(b.scale)) && Number(b.scale) !== 0 ? Number(b.scale) : 1,
        unit: b.unit ? String(b.unit) : null,
        access: b.access === 'RW' ? 'RW' : 'R',
        category: b.category ? String(b.category) : null,
        description: b.description ? String(b.description) : null,
        sort_order: Number.isFinite(Number(b.sort_order)) ? Number(b.sort_order) : 0,
        enabled: b.enabled === undefined ? true : !!b.enabled,
        word_count: intOrNull(b.word_count),
        bit_labels: b.bit_labels && typeof b.bit_labels === 'object' ? b.bit_labels : null,
        userId: req.user?.id ?? null,
      }
    );
    res.status(201).json({ success: true, register_id: result.rows?.[0]?.REGISTER_ID ?? null });
  } catch (e) {
    console.error('POST /api/registers error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/registers/:id', authenticate, requirePermission('register.write'), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid register id' });
  const b = req.body || {};
  const updates = ['updated_at = NOW()', 'updated_by = :userId'];
  const binds = { id, userId: req.user?.id ?? null };
  const setField = (col, key, transform) => {
    if (b[key] !== undefined) { updates.push(`${col} = :${key}`); binds[key] = transform ? transform(b[key]) : b[key]; }
  };
  if (b.name !== undefined) {
    const nm = String(b.name).trim();
    if (!nm) return res.status(400).json({ error: 'name cannot be empty' });
    updates.push('name = :name'); binds.name = nm;
  }
  setField('modbus_address', 'modbus_address', intOrNull);
  setField('datakom_address', 'datakom_address', intOrNull);
  setField('data_size', 'data_size', registerDataSize);
  setField('signed', 'signed', (v) => !!v);
  setField('scale', 'scale', (v) => (Number.isFinite(Number(v)) && Number(v) !== 0 ? Number(v) : 1));
  setField('unit', 'unit', (v) => (v === '' || v == null ? null : String(v)));
  setField('access', 'access', (v) => (v === 'RW' ? 'RW' : 'R'));
  setField('category', 'category', (v) => (v === '' || v == null ? null : String(v)));
  setField('description', 'description', (v) => (v === '' || v == null ? null : String(v)));
  setField('sort_order', 'sort_order', (v) => (Number.isFinite(Number(v)) ? Number(v) : 0));
  setField('enabled', 'enabled', (v) => !!v);
  setField('word_count', 'word_count', intOrNull);
  // bit_labels is intentionally NOT patchable via the ordinary edit form (no UI
  // for hand-editing a 100+ entry bit map) — omit it from the request body and
  // it's left untouched, same as any other field the client doesn't send.
  setField('bit_labels', 'bit_labels', (v) => (v && typeof v === 'object' ? v : null));

  try {
    const result = await execute(
      `UPDATE registers SET ${updates.join(', ')} WHERE register_id = :id`,
      binds
    );
    if ((result.rowsAffected || 0) === 0) return res.status(404).json({ error: 'Register not found' });
    res.json({ success: true, updated: id });
  } catch (e) {
    console.error('PUT /api/registers/:id error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/registers/:id', authenticate, requirePermission('register.write'), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid register id' });
  try {
    const result = await execute(`DELETE FROM registers WHERE register_id = :id`, { id });
    if ((result.rowsAffected || 0) === 0) return res.status(404).json({ error: 'Register not found' });
    res.json({ success: true, deleted: id });
  } catch (e) {
    console.error('DELETE /api/registers/:id error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Decode a raw holding-register block into a scaled number. `words` is the
// array of 16-bit register values (1 for 16bit, 2 for 32bit high-word-first).
function decodeRegisterValue(words, { data_size, signed, scale }) {
  if (!Array.isArray(words) || words.length === 0) return null;
  let raw;
  if (data_size === '32bit') {
    if (words.length < 2) return null;
    raw = (words[0] * 65536) + words[1];           // high word first (manual p.9)
    if (signed && raw >= 0x80000000) raw -= 0x100000000;
  } else {
    raw = words[0];
    if (signed && raw > 0x7fff) raw -= 0x10000;
  }
  const s = Number(scale) || 1;
  return raw / s;
}

// Decode a 256-bit (or however many registers) alarm block into the list of
// SET bit names. `words` is the raw register array (index 0 = lowest 16
// bits, per the manual's bit-array convention: LSB of word 0 is bit_0, MSB of
// word 0 is bit_15, LSB of word 1 is bit_16, etc). Unlabeled bits that come
// back set still show up, just as "Bit N", so nothing active is ever hidden.
function decodeBitfield(words, bitLabels) {
  if (!Array.isArray(words) || words.length === 0) return [];
  const labels = bitLabels || {};
  const active = [];
  for (let wordIdx = 0; wordIdx < words.length; wordIdx++) {
    const word = words[wordIdx];
    for (let bit = 0; bit < 16; bit++) {
      if ((word >> bit) & 1) {
        const globalBit = wordIdx * 16 + bit;
        active.push(labels[globalBit] || `Bit ${globalBit}`);
      }
    }
  }
  return active;
}

// Datakom's cloud feed already parses its own alarm bits into named strings
// (reading.alarms = { ShutDown:[...], LoadDump:[...], Warning:[...] } — see
// ingestCloudAlarms) rather than exposing a raw bitfield address, so a
// bitfield register on a cloud device is resolved by matching its NAME to one
// of those three categories and returning that array directly, instead of
// trying to find a raw address that doesn't exist in the cloud protocol.
function datakomAlarmCategoryFor(registerName) {
  const n = String(registerName || '').toLowerCase();
  if (n.includes('shutdown')) return 'ShutDown';
  if (n.includes('loaddump')) return 'LoadDump';
  if (n.includes('warning')) return 'Warning';
  return null;
}

// GET /api/registers/live?device_id=X — current value per register for one
// device, resolved from whichever carrier is available. Never throws per row:
// unresolved registers come back with value:null, source:null.
app.get('/api/registers/live', authenticate, requirePermission('register.read'), async (req, res) => {
  const deviceId = req.query.device_id ? parseInt(req.query.device_id) : null;
  const target = targetFromReq(req);
  try {
    const regs = await query(
      `SELECT register_id, name, modbus_address, datakom_address, data_size, signed, scale, unit, word_count, bit_labels
         FROM registers WHERE enabled = true ORDER BY sort_order, register_id`
    );
    const readAt = new Date().toISOString();

    // Prefer a live Modbus connection; else fall back to the Datakom cloud feed.
    const modbusUp = isConnected(target);
    let cloudByAddr = null;
    let cloudReading = null;
    if (!modbusUp && deviceId != null) {
      const did = _deviceIdToDid.get(Number(deviceId));
      const dkAdapter = brandAdapters.getAdapter('datakom');
      if (did != null && dkAdapter?.isReady?.()) {
        cloudReading = dkAdapter.getReading(did)?.reading || null;
        if (cloudReading?.values) {
          cloudByAddr = new Map();
          for (const v of Object.values(cloudReading.values)) {
            if (v && v.addr != null) cloudByAddr.set(Number(v.addr), v);
          }
        }
      }
    }

    const out = [];
    for (const r of regs) {
      let value = null;
      let source = null;

      if (r.DATA_SIZE === 'bitfield') {
        if (modbusUp && r.MODBUS_ADDRESS != null) {
          const count = r.WORD_COUNT || 16;
          const block = await readRegisters(target, r.MODBUS_ADDRESS, count).catch(() => null);
          if (block?.values) { value = decodeBitfield(block.values, r.BIT_LABELS); source = 'modbus'; }
        } else if (cloudReading?.alarms) {
          const category = datakomAlarmCategoryFor(r.NAME);
          if (category) { value = (cloudReading.alarms[category] || []).map((m) => String(m).trim()); source = 'datakom'; }
        }
      } else if (modbusUp && r.MODBUS_ADDRESS != null) {
        const count = r.DATA_SIZE === '32bit' ? 2 : 1;
        const block = await readRegisters(target, r.MODBUS_ADDRESS, count).catch(() => null);
        if (block?.values) {
          value = decodeRegisterValue(block.values, { data_size: r.DATA_SIZE, signed: r.SIGNED, scale: r.SCALE });
          source = 'modbus';
        }
      } else if (cloudByAddr && r.DATAKOM_ADDRESS != null) {
        const hit = cloudByAddr.get(Number(r.DATAKOM_ADDRESS));
        if (hit && hit.value != null) { value = hit.value; source = 'datakom'; }
      }

      out.push({
        register_id: r.REGISTER_ID,
        name: r.NAME,
        unit: r.UNIT,
        address: modbusUp ? r.MODBUS_ADDRESS : r.DATAKOM_ADDRESS,
        value: Number.isFinite(value) ? Math.round(value * 1000) / 1000 : value,
        source,
        readAt,
      });
    }
    res.json(out);
  } catch (e) {
    console.error('GET /api/registers/live error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/events', authenticate, requirePermission('alarm.read'), async (_, res) => {
  const conn = await getConnection();
  if (conn) {
    try {
const r = await conn.execute('SELECT * FROM device_actions ORDER BY action_id DESC');
      res.json(r.rows.map(row => ({id: row.ACTION_ID, device: row.DEVICE_ID, type: row.ACTION_TYPE, time: row.ACTION_TIME || null, severity: 'info' })));
    } catch (e) {
      console.error('/api/events error:', e.message);
      res.json([]);
    } finally {
      conn.close();
    }
  } else {
    res.json([]);
  }
});

// Real activity stats for charts. Buckets device_readings ("packets") and
// ALARM_* device_actions ("errors") over the requested period. Replaces the
// old hardcoded three-point stub.
//   ?period=1h|6h|24h|7d|30d   ?device_id=<n> (optional scope to one device)
const STATS_PERIODS = {
  '1h':  { spanMs: 60 * 60_000,            buckets: 12 },
  '6h':  { spanMs: 6 * 60 * 60_000,        buckets: 12 },
  '24h': { spanMs: 24 * 60 * 60_000,       buckets: 24 },
  '7d':  { spanMs: 7 * 24 * 60 * 60_000,   buckets: 14 },
  '30d': { spanMs: 30 * 24 * 60 * 60_000,  buckets: 30 },
};

app.get('/api/stats', authenticate, requirePermission('device.read'), async (req, res) => {
  const period = STATS_PERIODS[req.query.period] ? req.query.period : '24h';
  const { spanMs, buckets } = STATS_PERIODS[period];
  const deviceId = req.query.device_id ? parseInt(req.query.device_id) : null;
  try {
    const windowMinutes = Math.ceil(spanMs / 60_000);
    const { readings, alarms } = await getEventTimes(windowMinutes, deviceId);
    const now = Date.now();
    const events = [
      ...readings.map((t) => ({ t, kind: 'packet' })),
      ...alarms.map((t) => ({ t, kind: 'error' })),
    ];
    const series = bucketEvents(events, { now, spanMs, buckets, errorKind: 'error' })
      .map((b) => ({ timestamp: b.timestamp, packets: b.total - b.errors, errors: b.errors }));
    res.json(series);
  } catch (e) {
    console.error('GET /api/stats error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Superset dashboard data (real charts, not a screenshot or a live embed) ──
// Fetches whatever charts currently sit on the "Modbus Fleet Analytics"
// dashboard — data only, via Superset's query API — and hands them to the
// frontend to render as actual recharts components. Nothing here is
// hardcoded per chart: which charts exist, their type, and their data all
// come from Superset itself each time this is called, so adding/editing a
// chart in Superset is what makes it "show up" — no code change needed here.
const SUPERSET_URL = process.env.SUPERSET_URL || '';
const SUPERSET_ADMIN_USER = process.env.SUPERSET_ADMIN_USER || '';
const SUPERSET_ADMIN_PASSWORD = process.env.SUPERSET_ADMIN_PASSWORD || '';
const SUPERSET_DASHBOARD_ID = process.env.SUPERSET_DASHBOARD_ID || '';

function supersetConfigured() {
  return !!(SUPERSET_URL && SUPERSET_ADMIN_USER && SUPERSET_ADMIN_PASSWORD && SUPERSET_DASHBOARD_ID);
}

async function supersetLogin() {
  const r = await fetch(`${SUPERSET_URL}/api/v1/security/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: SUPERSET_ADMIN_USER, password: SUPERSET_ADMIN_PASSWORD, provider: 'db', refresh: true }),
  });
  if (!r.ok) throw new Error(`Superset login failed: ${r.status}`);
  return (await r.json()).access_token;
}

// Runs one chart's query and reshapes the result into a small, generic
// {kind, ...} payload the frontend can render without knowing the chart by
// name. `kind` is derived from shape, not from a hardcoded chart-id map:
//   'table'      — chart.viz_type === 'table': columns + rows as-is.
//   'timeseries' — the chart has an x_axis (time) field: rows are pivoted
//                  from Superset's long format (one row per bucket-per-series)
//                  into wide format (one row per bucket, one key per series).
//   'categorical'— everything else: already one row per dimension value.
async function fetchSupersetChartPayload(token, chartId) {
  const chartRes = await fetch(`${SUPERSET_URL}/api/v1/chart/${chartId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!chartRes.ok) return null;
  const chart = (await chartRes.json()).result;
  const params = JSON.parse(chart.params || '{}');
  // Every chart's params carries its own "<datasetId>__table" datasource
  // string (set when the chart was created) — read it back instead of
  // maintaining a separate chart→dataset map here.
  const dsMatch = /^(\d+)__/.exec(params.datasource || '');
  if (!dsMatch) return null;
  const dsId = Number(dsMatch[1]);
  const xAxis = params.x_axis || null;
  const groupby = params.groupby || [];
  const isTable = chart.viz_type === 'table';
  const columns = isTable ? (params.all_columns || []) : [...(xAxis ? [xAxis] : []), ...groupby];

  const query = {
    datasource: { id: dsId, type: 'table' },
    force: false,
    queries: [{
      columns,
      metrics: isTable ? [] : (params.metrics || []),
      orderby: [],
      annotation_layers: [],
      row_limit: params.row_limit || 1000,
      time_range: params.time_range || 'No filter',
      extras: params.time_grain_sqla ? { time_grain_sqla: params.time_grain_sqla } : {},
      post_processing: [],
      ...(xAxis ? { granularity: xAxis } : {}),
    }],
    form_data: { ...params, viz_type: chart.viz_type, datasource: `${dsId}__table` },
    result_format: 'json',
    result_type: 'full',
  };
  const dataRes = await fetch(`${SUPERSET_URL}/api/v1/chart/data`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(query),
  });
  if (!dataRes.ok) return null;
  const result = (await dataRes.json()).result?.[0];
  if (!result) return null;
  const rows = result.data || [];

  const metricLabel = (params.metrics || [])
    .map((m) => (typeof m === 'string' ? m : m.label))
    .filter(Boolean)[0] || null;

  if (isTable) {
    return { id: chart.id, name: chart.slice_name, vizType: chart.viz_type, kind: 'table', columns, rows };
  }

  if (xAxis) {
    const seriesDim = groupby[0] || null;
    const byX = new Map();
    const seriesKeys = new Set();
    for (const row of rows) {
      const xVal = row[xAxis];
      if (!byX.has(xVal)) byX.set(xVal, { [xAxis]: xVal });
      const bucket = byX.get(xVal);
      const seriesName = seriesDim ? String(row[seriesDim] ?? 'value') : (metricLabel || 'value');
      bucket[seriesName] = row[metricLabel];
      seriesKeys.add(seriesName);
    }
    const pivoted = [...byX.values()].sort((a, b) => a[xAxis] - b[xAxis]);
    return { id: chart.id, name: chart.slice_name, vizType: chart.viz_type, kind: 'timeseries', xKey: xAxis, seriesKeys: [...seriesKeys], metricLabel, rows: pivoted };
  }

  return { id: chart.id, name: chart.slice_name, vizType: chart.viz_type, kind: 'categorical', xKey: groupby[0] || null, metricLabel, rows };
}

app.get('/api/superset/dashboard-charts', authenticate, requirePermission('alarm.read'), async (req, res) => {
  if (!supersetConfigured()) return res.status(503).json({ error: 'Superset is not configured' });
  try {
    const token = await supersetLogin();
    const listRes = await fetch(`${SUPERSET_URL}/api/v1/dashboard/${SUPERSET_DASHBOARD_ID}/charts`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!listRes.ok) throw new Error(`Failed to list dashboard charts: ${listRes.status}`);
    const chartList = (await listRes.json()).result || [];

    const charts = (await Promise.all(chartList.map((c) => fetchSupersetChartPayload(token, c.id)))).filter(Boolean);
    res.json({ charts });
  } catch (e) {
    console.error('GET /api/superset/dashboard-charts error:', e.message);
    res.status(502).json({ error: 'Failed to fetch Superset chart data' });
  }
});

// Note: The /api/devices route with filters is defined below. This route handles both:
// - GET /api/devices (returns all devices)
// - GET /api/devices?location_id=X (filters by location)
// - GET /api/devices?project_id=X (filters by project)

const CHILD_TABLES = [
  'device_readings',
  'device_actions',
  'device_settings',
];

app.delete('/api/devices/:deviceId', authenticate, requirePermission('device.write'), async (req, res) => {
  const rawId = req.params.deviceId;
  const deviceId = Number.parseInt(rawId, 10);

  if (!Number.isInteger(deviceId) || deviceId <= 0) {
    return res.status(400).json({ error: 'Invalid device id' });
  }

  const conn = await getConnection();
  if (!conn) {
    return res.status(503).json({ error: 'DB unavailable' });
  }

  try {
    for (const table of CHILD_TABLES) {
      await conn.execute(
        `DELETE FROM ${table} WHERE device_id = :id`,
        { id: deviceId }
      );
    }

    const result = await conn.execute(
      'DELETE FROM devices WHERE device_id = :id',
      { id: deviceId }
    );

    if ((result.rowsAffected || 0) === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'Device not found' });
    }

    await conn.commit();
    return res.json({ success: true, deleted: deviceId });

  } catch (e) {
    try { await conn.rollback(); } catch (_) { /* ignore */ }

    console.error('DELETE /api/devices/:id error:', {
      rawId,
      parsedId: deviceId,
      message: e.message
    });

    if (e.code === '23503') {
      return res.status(409).json({
        error: 'Device has related records and cannot be deleted. ' +
               'Remove dependent rows first or enable ON DELETE CASCADE.'
      });
    }

    return res.status(500).json({ error: e.message });

  } finally {
    try { await conn.close(); } catch (_) { /* ignore */ }
  }
});




// Optional query filters (all optional, combine with AND):
//   device_id  → one device
//   type       → exact action_type match (e.g. START, STOP)
//   from / to  → ISO timestamps, inclusive, applied to action_time
//   limit      → caps the row count (max 5000). Omitted = unlimited, same as
//                before this route took filters, so the Dashboard's 7-day
//                run-hours calc (which reads every action with no limit)
//                keeps working unchanged.
// device is now the device's NAME (falls back to "Device <id>" for a row
// whose device was since deleted) instead of the raw device_id — deviceId is
// still included for anything that needs the exact id.
app.get('/api/device-actions', authenticate, requirePermission('alarm.read'), async (req, res) => {
  const conn = await getConnection();
  if (!conn) return res.json([]);
  try {
    const deviceId = req.query.device_id ? parseInt(req.query.device_id) : null;
    const type = req.query.type ? String(req.query.type).toUpperCase() : null;
    const from = req.query.from || null;
    const to = req.query.to || null;
    const limit = req.query.limit ? Math.min(parseInt(req.query.limit) || 500, 5000) : null;

    const binds = {};
    let where = '';
    if (Number.isInteger(deviceId)) { where += ' AND da.device_id = :deviceId'; binds.deviceId = deviceId; }
    if (type) { where += ' AND da.action_type = :type'; binds.type = type; }
    if (from) { where += ' AND da.action_time >= :from'; binds.from = from; }
    if (to) { where += ' AND da.action_time <= :to'; binds.to = to; }
    let limitClause = '';
    if (limit) { limitClause = ' LIMIT :limit'; binds.limit = limit; }

    const r = await conn.execute(
      `SELECT da.action_id, da.device_id, d.device_name, da.action_type, da.action_time, da.fuel_level
         FROM device_actions da
         LEFT JOIN devices d ON d.device_id = da.device_id
        WHERE 1=1${where}
        ORDER BY da.action_id DESC${limitClause}`,
      binds
    );
    res.json(r.rows.map(row => ({
      id: row.ACTION_ID,
      deviceId: row.DEVICE_ID,
      device: row.DEVICE_NAME || `Device ${row.DEVICE_ID}`,
      type: row.ACTION_TYPE,
      time: row.ACTION_TIME || null,
      fuelLevel: row.FUEL_LEVEL != null ? Number(row.FUEL_LEVEL) : null,
    })));
  } catch (e) {
    console.error('GET /api/device-actions error:', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    conn.close();
  }
});

app.get('/api/modbus/connect', authenticate, requirePermission('device.connect'), async (req, res) => {
  const deviceId = req.query.device_id ? parseInt(req.query.device_id) : null;
  const ip = req.query.ip;
  const port = parseInt(req.query.port || 502);

  try {
    if (deviceId) {
      const config = await getDeviceConfig(deviceId);
      if (!config) {
        return res.status(404).json({ success: false, error: `Device ${deviceId} not found in database` });
      }

      const result = await connectModbus(deviceId);
      lastConnectAttemptAt = Date.now();

      if (result.ok) {
        currentDeviceConfig = config;
        currentDeviceId = deviceId;
        // Mark the device online in the DB now that the TCP connect succeeded.
        setDeviceStatus(deviceId, 'online');
        // Pre-warm thresholds cache so the first /fuel poll's background
        // work is just an INSERT (no SELECT for thresholds).
        getEffectiveThresholds(deviceId).catch(() => {});
        // Fire-and-forget: read live GPS and store it so the map is up to date.
        backgroundGpsRead(deviceId);
        return res.json({ success: true, device: config });
      }

      return res.status(503).json({
        success: false,
        error: result.error || `Unable to connect to ${config.name || 'device'} at ${config.ip}:${config.port}`
      });
    }

    if (ip) {
      const result = await connectModbus(null, ip, port);
      lastConnectAttemptAt = Date.now();

      if (result.ok) {
        currentDeviceConfig = { name: 'Manual', ip, port };
        currentDeviceId = null;
        return res.json({ success: true, device: { name: 'Manual', ip, port } });
      }

      return res.status(503).json({
        success: false,
        error: result.error || `Unable to connect to ${ip}:${port}`
      });
    }

    return res.status(400).json({
      success: false,
      error: 'Provide either device_id or ip query parameter (port defaults to 502)'
    });
  } catch (e) {
    lastConnectAttemptAt = Date.now();
    return res.status(500).json({ success: false, error: e.message });
  }
});

app.get('/api/modbus/start', authenticate, requireAnyPermission(['device.start', 'device.control']), async (req, res) => {
  const target = targetFromReq(req);
  if (!isConnected(target)) return res.status(503).json({ error: 'No connection' });
  try {
    const ok = await startButton(target);
    if (ok && target.deviceId) await logDeviceAction(target.deviceId, 'START');
    res.json({ success: ok });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/modbus/stop', authenticate, requireAnyPermission(['device.stop', 'device.control']), async (req, res) => {
  const target = targetFromReq(req);
  if (!isConnected(target)) return res.status(503).json({ error: 'No connection' });
  try {
    const ok = await stopButton(target);
    if (ok && target.deviceId) await logDeviceAction(target.deviceId, 'STOP');
    res.json({ success: ok });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/modbus/disconnect', authenticate, requirePermission('device.connect'), async (req, res) => {
  try {
    const target = targetFromReq(req);
    await disconnectModbus(target);   // closes only this device's hub
    // Mark the device offline in the DB now that its hub is closed.
    if (target.deviceId) setDeviceStatus(target.deviceId, 'offline');
    // Clear the CLI globals only if they pointed at the same device.
    if (target.deviceId && target.deviceId === currentDeviceId) {
      currentDeviceConfig = null;
      currentDeviceId     = null;
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Resolve effective thresholds for a device (system defaults + per-device overrides)
// Cached per deviceId for THRESHOLDS_CACHE_MS. Thresholds change rarely (only
// when an admin edits settings), so re-running 2 SQL queries on every fuel
// poll is wasteful. Use invalidateThresholdsCache() after writes to settings.
const _thresholdsCache = new Map(); // deviceId|null -> { value, ts }
const THRESHOLDS_CACHE_MS = 60_000; // 60s

function invalidateThresholdsCache(deviceId) {
  if (deviceId === undefined) {
    _thresholdsCache.clear();
  } else {
    _thresholdsCache.delete(deviceId ?? 'null');
  }
}

async function getEffectiveThresholds(deviceId) {
  const cacheKey = deviceId ?? 'null';
  const cached   = _thresholdsCache.get(cacheKey);
  if (cached && (Date.now() - cached.ts) < THRESHOLDS_CACHE_MS) {
    return cached.value;
  }

  // Start with system defaults
  const defaults = {
    lowTank:         parseFloat(SETTING_DEFAULTS.LOW_TANK_THRESHOLD.value),
    criticalTank:    parseFloat(SETTING_DEFAULTS.CRITICAL_TANK_THRESHOLD.value),
    consumptionRate: parseFloat(SETTING_DEFAULTS.CONSUMPTION_RATE_THRESHOLD.value),
    alertsEnabled:   SETTING_DEFAULTS.FUEL_ALERTS_ENABLED.value === 'true',
    cooldownMinutes: parseFloat(SETTING_DEFAULTS.ALARM_COOLDOWN_MINUTES.value),
  };

  const conn = await getConnection();
  if (!conn) {
    _thresholdsCache.set(cacheKey, { value: defaults, ts: Date.now() });
    return defaults;
  }

  try {
    // System settings (overrides defaults)
    const sysRes = await conn.execute(
      `SELECT setting_key, setting_value, setting_type
         FROM system_settings
        WHERE setting_key IN ('LOW_TANK_THRESHOLD','CRITICAL_TANK_THRESHOLD','CONSUMPTION_RATE_THRESHOLD','FUEL_ALERTS_ENABLED','ALARM_COOLDOWN_MINUTES')`
    );
    for (const row of sysRes.rows || []) {
      const k = row.SETTING_KEY, v = row.SETTING_VALUE;
      if (k === 'LOW_TANK_THRESHOLD')         defaults.lowTank         = parseFloat(v);
      else if (k === 'CRITICAL_TANK_THRESHOLD')   defaults.criticalTank    = parseFloat(v);
      else if (k === 'CONSUMPTION_RATE_THRESHOLD') defaults.consumptionRate = parseFloat(v);
      else if (k === 'FUEL_ALERTS_ENABLED')       defaults.alertsEnabled   = v === 'true';
      else if (k === 'ALARM_COOLDOWN_MINUTES')    defaults.cooldownMinutes = parseFloat(v);
    }

    // Per-device overrides take precedence
    if (deviceId) {
      const devRes = await conn.execute(
        `SELECT setting_key, setting_value
           FROM device_settings
          WHERE device_id = :deviceId
            AND setting_key IN ('LOW_TANK_THRESHOLD','CRITICAL_TANK_THRESHOLD','CONSUMPTION_RATE_THRESHOLD','FUEL_ALERTS_ENABLED','ALARM_COOLDOWN_MINUTES')`,
        { deviceId }
      );
      for (const row of devRes.rows || []) {
        const k = row.SETTING_KEY, v = row.SETTING_VALUE;
        if (k === 'LOW_TANK_THRESHOLD')         defaults.lowTank         = parseFloat(v);
        else if (k === 'CRITICAL_TANK_THRESHOLD')   defaults.criticalTank    = parseFloat(v);
        else if (k === 'CONSUMPTION_RATE_THRESHOLD') defaults.consumptionRate = parseFloat(v);
        else if (k === 'FUEL_ALERTS_ENABLED')       defaults.alertsEnabled   = v === 'true';
        else if (k === 'ALARM_COOLDOWN_MINUTES')    defaults.cooldownMinutes = parseFloat(v);
      }
    }
  } catch (e) {
    console.warn('[Thresholds] load error, using defaults:', e.message);
  } finally {
    try { await conn.close(); } catch (_) {}
  }

  _thresholdsCache.set(cacheKey, { value: defaults, ts: Date.now() });
  return defaults;
}

// ── /api/modbus/fuel — hot path ───────────────────────────────────────────
// Goal: respond as fast as possible. Critical path is just:
//   isConnected check → readFuel() (Modbus TCP) → res.json(...)
// Everything else (DB insert, threshold lookup, alarm evaluation,
// auto-reconnect attempts) runs in the background.
//
// To keep the response shape unchanged we cache the most-recent
// alarm/consumption result per device and return that snapshot
// alongside the fresh fuel value. The background worker refreshes
// the snapshot for the next call.
const _lastAlarmInfo = new Map();   // deviceId -> { triggered, consumption, ts }
let _bgInflight = new Map();        // deviceId -> Promise (dedup background work)

function _backgroundFuelWork(deviceId, fuelValue) {
  // No usable reading (sensor unavailable / sentinel decoded to null). Skip so
  // we neither persist a bogus sample nor evaluate alarms against a non-value.
  if (typeof fuelValue !== 'number' || !Number.isFinite(fuelValue)) return;

  // Coalesce: if we're already running a background pass for this device,
  // don't queue another one — the in-flight one will pick up the new value
  // on its next iteration via the most recent log.
  if (_bgInflight.has(deviceId)) return;

  const p = (async () => {
    try {
      // Run the persist + threshold lookup in parallel — they don't
      // depend on each other. logFuelReading already deduplicates
      // unchanged readings, so most polls do zero DB work here.
      const [, thresholds] = await Promise.all([
        logFuelReading(deviceId, fuelValue),
        getEffectiveThresholds(deviceId),
      ]);

      const info = await checkFuelAlarms(deviceId, fuelValue, thresholds, {
        cooldownMinutes: thresholds.cooldownMinutes,
      });
      _lastAlarmInfo.set(deviceId, {
        triggered:   info.triggered || [],
        consumption: info.consumption || null,
        ts:          Date.now(),
      });
      // Push the refreshed alarm/consumption snapshot to live subscribers.
      telemetryWs.broadcastTelemetry(deviceId, {
        fuel:            fuelValue,
        consumptionRate: info.consumption ? info.consumption.ratePerHour : null,
        consumption:     info.consumption || null,
        alarms:          info.triggered   || [],
        at:              new Date().toISOString(),
      });
    } catch (err) {
      console.error('[Fuel] background work error:', err.message);
    } finally {
      _bgInflight.delete(deviceId);
    }
  })();

  _bgInflight.set(deviceId, p);
}

// ── Live telemetry poll loop ───────────────────────────────────────────────
// Continuously reads every connected device and pushes fresh fuel/consumption/
// alarm frames to WebSocket subscribers, so browsers get live updates WITHOUT
// polling REST. One read serves every viewer. It self-gates two ways to avoid
// needless Modbus traffic:
//   • skips entirely when no browser is listening (clientCount === 0)
//   • never overlaps a slow tick with the next (_telemetryPolling guard)
// _backgroundFuelWork() does the logging, threshold/alarm evaluation and the
// broadcast — the same path the /api/modbus/fuel route uses — so live-pushed
// data is identical to a REST read.
const TELEMETRY_POLL_MS = Math.max(1000, Number(process.env.TELEMETRY_POLL_MS) || 2000);
let _telemetryPolling = false;

async function telemetryPollTick() {
  if (_telemetryPolling) return;                 // previous tick still running
  if (telemetryWs.clientCount() === 0) return;   // nobody listening
  _telemetryPolling = true;
  try {
    const connected = getSession().devices.filter((d) => d.connected && d.deviceId != null);
    await Promise.all(
      connected.map(async (d) => {
        const deviceId = Number(d.deviceId);
        try {
          const f = await readFuel({ deviceId });
          if (typeof f === 'number' && Number.isFinite(f)) {
            _backgroundFuelWork(deviceId, f);    // logs, evaluates alarms, broadcasts
          } else {
            // No usable reading — mirror the "unavailable" state so live clients
            // agree with what a REST read would have returned.
            telemetryWs.broadcastTelemetry(deviceId, {
              fuel: null, reading: 'unavailable', alarms: [], at: new Date().toISOString(),
            });
          }
        } catch (_) {
          // Transient read error — the hub flips itself to disconnected and
          // schedules a reconnect. Nothing to push this tick.
        }
      })
    );

  } finally {
    _telemetryPolling = false;
  }
}

// Datakom cloud alarm/fuel evaluation, on its OWN cadence independent of the
// WebSocket-gated telemetry loop above — cloud devices push data to the adapter
// continuously, so their alarms should be evaluated whether or not a browser is
// currently watching. Cloud-linked devices with NO live Modbus connection never
// hit the Modbus fuel path, so this is the only place their alarms fire.
const CLOUD_TICK_MS = 15_000;
let _cloudTicking = false;

async function cloudDevicesTick() {
  if (_cloudTicking) return;
  const dkAdapter = brandAdapters.getAdapter('datakom');
  if (!dkAdapter?.isReady?.()) return;
  _cloudTicking = true;
  try {
    const modbusIds = new Set(
      getSession().devices.filter((d) => d.connected && d.deviceId != null).map((d) => Number(d.deviceId))
    );
    for (const [deviceId, did] of _deviceIdToDid) {
      if (did == null || modbusIds.has(Number(deviceId))) continue; // Modbus path owns it
      const reading = dkAdapter.getReading(did)?.reading;
      if (!reading) continue;
      // (a) same fuel-threshold evaluation as Modbus, against the cloud fuel value
      const fm = reading.metrics ? reading.metrics.fuelLevel : null;
      const fuel = fm && fm.value != null && (fm.unit == null || /%/.test(String(fm.unit))) ? fm.value : null;
      if (typeof fuel === 'number' && Number.isFinite(fuel)) _backgroundFuelWork(Number(deviceId), fuel);
      // (b) the controller's own active alarm flags
      await ingestCloudAlarms(Number(deviceId), reading);
    }
  } catch (e) {
    console.error('[Cloud] alarm tick error:', e.message);
  } finally {
    _cloudTicking = false;
  }
}

// The Datakom controller reports its own active alarms in the cloud feed:
//   reading.alarms = { ShutDown: [...], LoadDump: [...], Warning: [...] }
// Surface them in the same alarms table the dashboard reads. Cooldown is
// enforced by checking the DB directly (see ingestCloudAlarms) rather than
// in-memory state, so it survives a process restart without re-firing.
const CLOUD_ALARM_COOLDOWN_MS = 5 * 60_000;

async function ingestCloudAlarms(deviceId, reading) {
  const a = reading && reading.alarms;
  if (!a) return;
  const active = [];
  for (const m of (a.ShutDown || [])) active.push({ type: 'ALARM_DK_SHUTDOWN', severity: 'critical', message: String(m).trim() });
  for (const m of (a.LoadDump || [])) active.push({ type: 'ALARM_DK_LOADDUMP', severity: 'critical', message: String(m).trim() });
  for (const m of (a.Warning  || [])) active.push({ type: 'ALARM_DK_WARNING',  severity: 'warning',  message: String(m).trim() });

  const now = Date.now();
  for (const item of active) {
    if (!item.message) continue;
    try {
      // Always check the DB for a recent alarm with this exact (device, type,
      // message) before inserting — never trust in-memory state alone, since
      // a process restart wipes any in-memory Map back to empty and would
      // otherwise look identical to "never fired before", causing an
      // immediate re-fire regardless of how recently it actually fired (this
      // is what produced dozens of duplicate rows for one ongoing Datakom
      // warning during dev restarts).
      const recent = await query(
        `SELECT triggered_at FROM alarms
          WHERE device_id = :deviceId AND alarm_type = :type AND message = :message
          ORDER BY triggered_at DESC LIMIT 1`,
        { deviceId, type: item.type, message: item.message }
      );
      const lastAt = recent[0]?.TRIGGERED_AT ? new Date(recent[0].TRIGGERED_AT).getTime() : null;
      if (lastAt != null && (now - lastAt) < CLOUD_ALARM_COOLDOWN_MS) continue; // still in cooldown

      await insertAlarm(deviceId, { type: item.type, severity: item.severity, message: item.message });
      console.warn(`[ALARM] device=${deviceId} ${item.type} — ${item.message} (Datakom cloud)`);
    } catch (e) {
      console.error('[ALARM] cloud ingest failed:', e.message);
    }
  }
}

app.get('/api/modbus/fuel', authenticate, requirePermission('fuel.read'), async (req, res) => {
  const target = targetFromReq(req);
  try {
    if (!isConnected(target)) {
      // Not connected to THIS device over Modbus/IP. If it is also linked to a
      // Datakom cloud device, fail over to the live cloud reading so a dual-homed
      // device keeps serving fuel from whichever source is up.
      const dk = target.deviceId ? datakomFuelForDevice(target.deviceId) : null;
      if (dk) return _sendCloudFuel(res, target.deviceId, dk);
      // Its hub (if any) auto-reconnects on its own timer, so just report
      // unavailable — no global reconnect here.
      return res.status(503).json({
        error: 'Modbus device unavailable',
        detail: 'No active connection to this device. Verify device power/network and TCP port 502, then reconnect.',
        code: 'MODBUS_UNAVAILABLE'
      });
    }

    // Hot path: only the Modbus read is awaited.
    const f = await readFuel(target);
    if (f === null || f === undefined) {
      // A null reading covers two very different situations:
      //   • the read threw (socket dropped) — readFuel flips the hub to
      //     disconnected and schedules a reconnect. Report a transient 502 so
      //     the client keeps its last value and retries.
      //   • the device is still connected but the tank sensor has no usable
      //     value (e.g. the 0x7FFF "unavailable" sentinel). That is a steady,
      //     expected state — not an error. Return 200 with fuel:null so the UI
      //     shows a calm "No reading" instead of a red error every few seconds.
      if (!isConnected(target)) {
        // Socket dropped mid-read. Fail over to the Datakom cloud reading if this
        // device is also linked to one, so the value survives a Modbus blip.
        const dk = target.deviceId ? datakomFuelForDevice(target.deviceId) : null;
        if (dk) return _sendCloudFuel(res, target.deviceId, dk);
        return res.status(502).json({
          error: 'Fuel read failed',
          code: 'MODBUS_READ_FAILED'
        });
      }
      const noSnap = target.deviceId ? _lastAlarmInfo.get(target.deviceId) : null;
      res.json({
        fuel:            null,
        reading:         'unavailable',
        consumptionRate: null,
        consumption:     noSnap?.consumption || null,
        alarms:          [],
      });
      // Mirror the no-reading state to live subscribers so WS clients agree.
      if (target.deviceId) {
        telemetryWs.broadcastTelemetry(target.deviceId, {
          fuel: null, reading: 'unavailable', alarms: [], at: new Date().toISOString(),
        });
      }
      return;
    }

    // Pull the most recent alarm/consumption snapshot computed by the
    // previous background pass so the response shape stays identical.
    const snap = target.deviceId ? _lastAlarmInfo.get(target.deviceId) : null;

    res.json({
      fuel: f,
      consumptionRate: snap?.consumption ? snap.consumption.ratePerHour : null,
      consumption:     snap?.consumption || null,
      alarms:          snap?.triggered   || [],
    });

    // Push the fresh fuel value to live subscribers immediately (alarms follow
    // from the background pass below).
    if (target.deviceId) {
      telemetryWs.broadcastTelemetry(target.deviceId, {
        fuel:            f,
        consumptionRate: snap?.consumption ? snap.consumption.ratePerHour : null,
        consumption:     snap?.consumption || null,
        alarms:          snap?.triggered   || [],
        at:              new Date().toISOString(),
      });
    }

    // Fire-and-forget: persist + alarm check happen after response is sent.
    if (target.deviceId) {
      _backgroundFuelWork(target.deviceId, f);
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Device online/offline status ─────────────────────────────────────────────
// Flip the persisted status column so the Projects/Dashboard lists reflect the
// live connection state. Fire-and-forget: never block a connect/disconnect on it.
async function setDeviceStatus(deviceId, status) {
  if (!deviceId) return;
  try {
    // Going online also refreshes last_seen (the device is reachable right now).
    const sql = status === 'online'
      ? `UPDATE devices SET status = :status, last_seen = NOW() WHERE device_id = :id`
      : `UPDATE devices SET status = :status WHERE device_id = :id`;
    await execute(sql, { status, id: parseInt(deviceId) });
    console.log(`[Status] Device ${deviceId} -> ${status}`);
  } catch (e) {
    console.warn(`[Status] update failed for device ${deviceId}:`, e.message);
  }
}

// ── Live status reconciliation ───────────────────────────────────────────────
// The persisted `status` column is only written 'online' on a successful connect
// and 'offline' on an *explicit* user disconnect. It is NOT updated when a socket
// silently drops, when an agent tunnel closes, or across a server restart — and
// new devices default to 'online' — so a stored 'online' is often stale.
//
// The authoritative "connected right now" signal is the live hub/agent registry
// (getSession, covering both direct-TCP and remote-agent devices). Reconcile
// every device list against it before returning:
//   • connected right now              → 'online'
//   • stored 'online' but no live link  → 'offline'  (stale write)
//   • stored 'offline' / 'shutdown'     → left unchanged

// Cache: platform device_id → Datakom did. Built at startup and refreshed after
// any device create/update, so the session merge and connectedDeviceIds() can
// resolve Rainbow connections to platform IDs without a synchronous DB query.
// Keyed by device_id (NOT did) on purpose: two platform devices can be linked to
// the SAME did, and a did→device map would collapse them so only one ever shows
// the cloud connection. It also lets a device that carries BOTH an IP and a
// datakom_did resolve its linked cloud reading, so the Modbus/IP and Datakom
// cloud sources can serve it interchangeably (failover).
const _deviceIdToDid = new Map();
async function refreshDidMap() {
  try {
    // query() resolves to the rows array itself (not a {rows} wrapper).
    const rows = await query(
      `SELECT device_id, datakom_did FROM devices WHERE datakom_did IS NOT NULL`
    );
    _deviceIdToDid.clear();
    for (const r of (rows || [])) {
      const did   = Number(r.DATAKOM_DID  ?? r.datakom_did);
      const devId = Number(r.DEVICE_ID    ?? r.device_id);
      if (Number.isFinite(did) && Number.isFinite(devId)) {
        _deviceIdToDid.set(devId, did);
      }
    }
  } catch (_) { /* non-fatal — map keeps its last good values */ }
}

// Live Datakom Rainbow fuel reading for a platform device linked to a cloud
// device (datakom_did). Returns { fuel, readAt } when the cloud has a fresh,
// percentage-scaled reading, else null. Used as the failover source on
// /api/modbus/fuel so a device configured with both an IP and a Datakom link
// keeps serving fuel from the cloud whenever its Modbus/IP connection is down
// (and from Modbus whenever that is up).
function datakomFuelForDevice(deviceId) {
  const did = _deviceIdToDid.get(Number(deviceId));
  if (did == null) return null;
  const dkAdapter = brandAdapters.getAdapter('datakom');
  if (!dkAdapter?.isReady?.()) return null;
  const r = dkAdapter.getReading(did);
  const reading = r && r.reading;
  if (!reading) return null;
  const fm = reading.metrics ? reading.metrics.fuelLevel : null;
  // Only trust a percentage-scaled fuel value (matches the gauges' %-scale),
  // mirroring datakom-rainbow.summarizeDevice().
  const fuel = fm && fm.value != null && (fm.unit == null || /%/.test(String(fm.unit)))
    ? fm.value : null;
  if (fuel == null) return null;
  return { fuel, readAt: reading.readAt || null };
}

// Send a fuel response sourced from the Datakom cloud (used when Modbus/IP is
// unavailable for a dual-homed device). Mirrors the shape of the Modbus fuel
// response, tagged with source:'datakom', and pushes the value to live
// subscribers so WS clients agree. Alarm/consumption come from the last snapshot.
function _sendCloudFuel(res, deviceId, dk) {
  const snap = deviceId ? _lastAlarmInfo.get(deviceId) : null;
  const payload = {
    fuel:            dk.fuel,
    consumptionRate: snap?.consumption ? snap.consumption.ratePerHour : null,
    consumption:     snap?.consumption || null,
    alarms:          snap?.triggered   || [],
    source:          'datakom',
    readAt:          dk.readAt,
  };
  res.json(payload);
  if (deviceId) {
    telemetryWs.broadcastTelemetry(deviceId, {
      fuel:            dk.fuel,
      consumptionRate: payload.consumptionRate,
      consumption:     payload.consumption,
      alarms:          payload.alarms,
      source:          'datakom',
      at:              dk.readAt || new Date().toISOString(),
    });
  }
}

function connectedDeviceIds() {
  const ids = new Set();
  try {
    for (const d of getSession().devices) {
      if (d.connected && d.deviceId != null) ids.add(Number(d.deviceId));
    }
  } catch { /* session not ready — treat as nothing connected */ }
  // Also count devices live via Datakom Rainbow as connected. Every platform
  // device linked to a live did is included — including multiple devices sharing
  // one did — so a dual-homed device shows online whenever its cloud side is up.
  const dkAdapter = brandAdapters.getAdapter('datakom');
  if (dkAdapter?.isReady?.()) {
    const liveDids = new Set(Array.from(dkAdapter.connectedDids(), Number));
    for (const [devId, did] of _deviceIdToDid) {
      if (liveDids.has(Number(did))) ids.add(devId);
    }
  }
  return ids;
}

function effectiveStatus(deviceId, stored, connectedIds) {
  if (connectedIds.has(Number(deviceId))) return 'online';
  const s = String(stored ?? 'offline').toLowerCase();
  return s === 'online' ? 'offline' : s;
}

// Rewrite the STATUS field of query() row objects in place (Oracle upper-cases
// unaliased columns, so the key is STATUS; tolerate a lowercase `status` too).
function reconcileDeviceRows(rows) {
  const connectedIds = connectedDeviceIds();
  for (const r of rows) {
    const id  = r.ID ?? r.id;
    const eff = effectiveStatus(id, r.STATUS ?? r.status, connectedIds);
    if ('STATUS' in r) r.STATUS = eff; else r.status = eff;
  }
  return rows;
}

// ── GPS position ────────────────────────────────────────────────────────────
// Persist a live GPS reading onto the device row so the Dashboard map can show
// the device even when it later goes offline.
async function persistDeviceGps(deviceId, gps) {
  if (!deviceId || !gps || !gps.valid || !gps.hasFix) return;
  try {
    await execute(
      `UPDATE devices
          SET latitude = :lat, longitude = :lon, altitude = :alt, gps_updated_at = :ts
        WHERE device_id = :id`,
      { lat: gps.latitude, lon: gps.longitude, alt: gps.altitude, ts: new Date(), id: parseInt(deviceId) }
    );
    console.log(`[GPS] Stored ${gps.latitude},${gps.longitude} for device ${deviceId}`);
  } catch (e) {
    console.warn(`[GPS] persist failed for device ${deviceId}:`, e.message);
  }
}

// Fire-and-forget live GPS read used right after a device connects.
function backgroundGpsRead(deviceId) {
  if (!deviceId) return;
  (async () => {
    try {
      const gps = await readGps({ deviceId });
      if (gps) await persistDeviceGps(deviceId, gps);
    } catch (e) {
      console.warn(`[GPS] background read error for device ${deviceId}:`, e.message);
    }
  })();
}

// GET /api/modbus/gps — read the live GPS position of a connected device,
// store it, and return it. Mirrors the /fuel endpoint's target handling.
app.get('/api/modbus/gps', authenticate, requirePermission('device.read'), async (req, res) => {
  const target = targetFromReq(req);
  if (!isConnected(target)) {
    return res.status(503).json({
      error: 'Modbus device unavailable',
      detail: 'No active connection to this device. Connect it to read GPS.',
      code: 'MODBUS_UNAVAILABLE',
    });
  }
  try {
    const gps = await readGps(target);
    if (!gps) return res.status(502).json({ error: 'GPS read failed', code: 'MODBUS_READ_FAILED' });
    if (target.deviceId) await persistDeviceGps(target.deviceId, gps);
    res.json(gps);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Combined telemetry snapshot ───────────────────────────────────────────
// One call returns live fuel + GPS + the most-recent alarm/consumption snapshot
// for a connected device. Cheaper than calling /fuel and /gps separately.
app.get('/api/modbus/telemetry', authenticate, requirePermission('device.read'), async (req, res) => {
  const target = targetFromReq(req);
  if (!isConnected(target)) {
    return res.status(503).json({
      error: 'Modbus device unavailable',
      detail: 'No active connection to this device.',
      code: 'MODBUS_UNAVAILABLE',
    });
  }
  try {
    const t = await readTelemetry(target);
    if (!t) return res.status(502).json({ error: 'Telemetry read failed', code: 'MODBUS_READ_FAILED' });

    // Persist GPS so the map stays fresh (same as /gps), fire-and-forget.
    if (target.deviceId && t.gps) persistDeviceGps(target.deviceId, t.gps);

    const snap = target.deviceId ? _lastAlarmInfo.get(target.deviceId) : null;
    // Engine/analog fields decoded from the shared register map.
    const engine = {
      oilPressure:    t.oilPressure    ?? null,
      engineTemp:     t.engineTemp     ?? null,
      oilTemp:        t.oilTemp        ?? null,
      canopyTemp:     t.canopyTemp     ?? null,
      ambientTemp:    t.ambientTemp    ?? null,
      rpm:            t.rpm            ?? null,
      batteryVoltage: t.batteryVoltage ?? null,
    };
    const payload = {
      deviceId:        target.deviceId ?? null,
      fuel:            t.fuel,
      ...engine,
      gps:             t.gps,
      consumptionRate: snap?.consumption ? snap.consumption.ratePerHour : null,
      consumption:     snap?.consumption || null,
      alarms:          snap?.triggered   || [],
      readAt:          t.readAt,
    };
    res.json(payload);

    // Push the full engine+GPS snapshot to live WebSocket subscribers.
    if (target.deviceId) {
      telemetryWs.broadcastTelemetry(target.deviceId, {
        fuel: t.fuel, ...engine, gps: t.gps, at: t.readAt,
      });
      // Feed the same background pipeline as /fuel (persist + alarm eval + push).
      _backgroundFuelWork(target.deviceId, t.fuel);
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Raw holding-register read (Modbus function 3) ─────────────────────────
// Engineer tool: read any register block off a connected device.
//   GET /api/modbus/registers/read?device_id=1&start=10363&count=1
app.get('/api/modbus/registers/read', authenticate, requirePermission('device.read'), async (req, res) => {
  const target = targetFromReq(req);
  const start  = parseInt(req.query.start);
  const count  = req.query.count ? parseInt(req.query.count) : 1;
  if (!Number.isInteger(start) || start < 0) {
    return res.status(400).json({ error: 'Provide a valid start register (?start=)' });
  }
  if (!Number.isInteger(count) || count < 1 || count > 125) {
    return res.status(400).json({ error: 'count must be between 1 and 125' });
  }
  if (!isConnected(target)) {
    return res.status(503).json({
      error: 'Modbus device unavailable',
      detail: 'No active connection to this device.',
      code: 'MODBUS_UNAVAILABLE',
    });
  }
  try {
    const result = await readRegisters(target, start, count);
    if (!result) return res.status(502).json({ error: 'Register read failed', code: 'MODBUS_READ_FAILED' });
    res.json({ ...result, readAt: new Date().toISOString() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Fuel history (for charts) ─────────────────────────────────────────────
// Returns raw FUEL samples for a device over the last ?window minutes (default
// 24h), oldest first, capped by ?limit (default 500). Reads from device_readings
// — no live Modbus connection required.
app.get('/api/fuel-history/:deviceId', authenticate, requirePermission('fuel.read'), async (req, res) => {
  const deviceId = parseInt(req.params.deviceId);
  if (!Number.isInteger(deviceId) || deviceId <= 0) {
    return res.status(400).json({ error: 'Invalid device ID' });
  }
  const windowMinutes = Math.max(1, Math.min(parseInt(req.query.window) || 1440, 43_200)); // ≤ 30d
  const limit         = parseInt(req.query.limit) || 500;
  try {
    const history = await getFuelHistory(deviceId, windowMinutes, limit);
    res.json({ deviceId, windowMinutes, count: history.length, history });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Consumption rate endpoint ─────────────────────────────────────────────
app.get('/api/consumption-rate/:deviceId', authenticate, requirePermission('fuel.read'), async (req, res) => {
  const deviceId = parseInt(req.params.deviceId);
  if (!Number.isInteger(deviceId) || deviceId <= 0) {
    return res.status(400).json({ error: 'Invalid device ID' });
  }
  const windowMinutes = parseInt(req.query.window) || 60;
  try {
    const consumption = await getConsumptionRate(deviceId, windowMinutes);
    if (!consumption) {
      return res.json({
        deviceId,
        ratePerHour: null,
        message: 'Not enough recent readings to compute consumption rate'
      });
    }
    res.json({ deviceId, ...consumption });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Recent alarms endpoint ────────────────────────────────────────────────
// Reads the dedicated alarms table (every triggered alarm is saved
// there), returning only UN-acknowledged rows. A row disappears as soon as the
// user accepts it (POST /api/alarms/:id/acknowledge). Because checkFuelAlarms
// uses a 5-min cooldown, a new alarm row appears after that cooldown if the
// device is still in an alarm condition — giving the "temporary dismiss" behaviour.
app.get('/api/alarms', authenticate, requirePermission('alarm.read'), async (req, res) => {
  const deviceId = req.query.device_id ? parseInt(req.query.device_id) : null;
  const limit    = Math.min(parseInt(req.query.limit) || 50, 500);
  try {
    const rows = await getActiveAlarms({ deviceId, limit });
    res.json(rows);
  } catch (e) {
    console.error('GET /api/alarms error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Acknowledge a specific alarm ─────────────────────────────────────────
// Marks the alarm row acknowledged in the alarms table so GET /api/alarms
// hides it. Idempotent: acknowledging the same alarm twice is a no-op.
// A NEW alarm row appears if checkFuelAlarms fires again for the same device
// after the cooldown period (currently 5 min).
app.post('/api/alarms/:id/acknowledge', authenticate, requirePermission('alarm.read'), async (req, res) => {
  const alarmId = parseInt(req.params.id);
  if (!Number.isInteger(alarmId) || alarmId <= 0) {
    return res.status(400).json({ error: 'Invalid alarm ID' });
  }
  try {
    const result = await acknowledgeAlarm(alarmId, req.user?.id ?? null);
    if (result.error === 'DB unavailable') return res.status(503).json({ error: 'DB unavailable' });
    if (!result.found) return res.status(404).json({ error: 'Alarm not found' });
    res.json({ success: true, id: alarmId, deviceId: result.deviceId });
  } catch (e) {
    console.error('POST /api/alarms/:id/acknowledge error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Device alarm snooze ────────────────────────────────────────────────────
// When a user accepts an alarm on any page, ALL users on that device should stop
// hearing the sound. These endpoints maintain a shared snooze timestamp per device.
//
// GET /api/devices/:deviceId/snooze
//   → Returns { snoozeUntilMs: <timestamp> | null }
//
// PUT /api/devices/:deviceId/snooze
//   → Body: { snoozeUntilMs: <timestamp> }
//   → Stores the snooze so all users on the device respect it

app.get('/api/devices/:deviceId/snooze', authenticate, requirePermission('alarm.read'), (req, res) => {
  const deviceId = parseInt(req.params.deviceId);
  if (!Number.isInteger(deviceId) || deviceId <= 0) {
    return res.status(400).json({ error: 'Invalid device ID' });
  }
  const snoozeUntilMs = deviceSnoozes.get(deviceId) || null;
  res.json({ deviceId, snoozeUntilMs });
});

app.put('/api/devices/:deviceId/snooze', authenticate, requirePermission('alarm.read'), (req, res) => {
  const deviceId = parseInt(req.params.deviceId);
  const { snoozeUntilMs } = req.body || {};
  
  if (!Number.isInteger(deviceId) || deviceId <= 0) {
    return res.status(400).json({ error: 'Invalid device ID' });
  }
  if (typeof snoozeUntilMs !== 'number' || snoozeUntilMs < 0) {
    return res.status(400).json({ error: 'Invalid snoozeUntilMs' });
  }
  
  // Store the snooze for this device (shared across all users/browsers).
  // Write-through: update the in-memory cache immediately, then persist so the
  // snooze survives a server restart. DB write is best-effort — a DB blip must
  // not break the live "stop the alarm sound" behaviour.
  if (snoozeUntilMs > 0) {
    deviceSnoozes.set(deviceId, snoozeUntilMs);
  } else {
    deviceSnoozes.delete(deviceId);
  }
  setSnooze(deviceId, snoozeUntilMs, req.user?.id ?? null).catch((e) =>
    console.warn(`[Snooze] persist failed for device ${deviceId}:`, e.message)
  );

  res.json({ success: true, deviceId, snoozeUntilMs });
});

// ── Live alarms endpoints ─────────────────────────────────────────────────
// Source: in-memory _lastAlarmInfo snapshot updated by the fuel polling loop.
// An alarm entry is "live" when it was computed within LIVE_ALARM_TTL_MS.
//
// GET /api/alarms/live
//   → Summary list for dashboard cards. Returns one entry per device that
//     currently has at least one active alarm. No DB round-trip for alarm
//     data — only a single device-name lookup query.
//
// GET /api/alarms/live/:deviceId
//   → Full detail for one device: device info, all triggered alarms with
//     fuel/threshold/rate values, consumption snapshot, and last-10 history.
const LIVE_ALARM_TTL_MS = 5 * 60_000; // treat snapshot as live for 5 min

app.get('/api/alarms/live', authenticate, requirePermission('alarm.read'), async (req, res) => {
  const now = Date.now();

  // Collect devices with non-stale, non-empty alarm snapshots
  const active = [];
  for (const [deviceId, snap] of _lastAlarmInfo) {
    if (!snap.triggered || snap.triggered.length === 0) continue;
    if (now - snap.ts > LIVE_ALARM_TTL_MS) continue;
    active.push({ deviceId, snap });
  }

  if (active.length === 0) return res.json([]);

  // Single batch query for device names / location ids
  const conn = await getConnection();
  const nameMap = {};
  if (conn) {
    try {
      const ids = active.map(a => a.deviceId);
      const binds = {};
      const placeholders = ids.map((id, i) => { binds[`d${i}`] = id; return `:d${i}`; });
      const r = await conn.execute(
        `SELECT device_id, device_name, location_id
           FROM devices
          WHERE device_id IN (${placeholders.join(', ')})`,
        binds
      );
      for (const row of r.rows || []) nameMap[row.DEVICE_ID] = { name: row.DEVICE_NAME, locationId: row.LOCATION_ID };
    } catch (_) {}
    finally { await conn.close().catch(() => {}); }
  }

  // Scope filter — only return devices visible to this user
  const visibleRows = await filterVisibleDevices(
    req.user.id,
    active.map(({ deviceId }) => ({ id: deviceId }))
  ).catch(() => active.map(({ deviceId }) => ({ id: deviceId })));
  const visibleIds = new Set(visibleRows.map(r => r.id));

  const result = active
    .filter(({ deviceId }) => visibleIds.has(deviceId))
    .map(({ deviceId, snap }) => {
      const dev      = nameMap[deviceId] || {};
      const severity = snap.triggered.some(a => a.severity === 'critical') ? 'critical' : 'warning';
      return {
        deviceId,
        deviceName: dev.name       || `Device ${deviceId}`,
        locationId: dev.locationId || null,
        severity,
        alarmCount: snap.triggered.length,
        // Compact alarm list — just enough for a card badge
        alarms: snap.triggered.map(a => ({
          type:     a.type,
          severity: a.severity || (a.type === 'ALARM_CRITICAL_FUEL' ? 'critical' : 'warning'),
          message:  a.message,
          time:     a.time,
        })),
        checkedAt: new Date(snap.ts).toISOString(),
      };
    });

  res.json(result);
});

app.get('/api/alarms/live/:deviceId', authenticate, requirePermission('alarm.read'), async (req, res) => {
  const deviceId = parseInt(req.params.deviceId);
  if (!deviceId) return res.status(400).json({ error: 'Invalid deviceId' });

  // Scope check — user must have visibility over this device
  const visible = await filterVisibleDevices(req.user.id, [{ id: deviceId }]).catch(() => []);
  if (!visible.length) return res.status(403).json({ error: 'Access denied' });

  const snap = _lastAlarmInfo.get(deviceId);
  const now  = Date.now();
  const isLive = !!(snap && snap.triggered && snap.triggered.length > 0 &&
                    (now - snap.ts) <= LIVE_ALARM_TTL_MS);

  const conn = await getConnection();
  if (!conn) return res.status(503).json({ error: 'DB unavailable' });

  try {
    // Device + location + project info in one query
    const devR = await conn.execute(
      `SELECT d.device_id, d.device_name, d.device_ip, d.device_port, d.status,
              l.name AS location_name, p.name AS project_name
         FROM devices d
         LEFT JOIN locations l ON l.id        = d.location_id
         LEFT JOIN projects  p ON p.id        = l.project_id
        WHERE d.device_id = :deviceId`,
      { deviceId }
    );
    const dev = (devR.rows || [])[0];
    if (!dev) return res.status(404).json({ error: 'Device not found' });

    // Last 10 alarm history rows from DB
    const histR = await conn.execute(
      `SELECT action_id, action_type, action_time
         FROM device_actions
        WHERE device_id = :deviceId AND action_type LIKE 'ALARM_%'
        ORDER BY action_time DESC
        LIMIT 10`,
      { deviceId }
    );
    const recentHistory = (histR.rows || []).map(row => ({
      id:       row.ACTION_ID,
      type:     row.ACTION_TYPE,
      time:     row.ACTION_TIME,
      severity: row.ACTION_TYPE === 'ALARM_CRITICAL_FUEL'    ? 'critical' : 'warning',
      message:  row.ACTION_TYPE === 'ALARM_CRITICAL_FUEL'    ? 'Fuel critically low'
               : row.ACTION_TYPE === 'ALARM_LOW_FUEL'         ? 'Fuel low'
               : row.ACTION_TYPE === 'ALARM_HIGH_CONSUMPTION' ? 'High consumption rate'
               : row.ACTION_TYPE,
    }));

    res.json({
      deviceId,
      deviceName:   dev.DEVICE_NAME,
      ip:           dev.DEVICE_IP,
      port:         dev.DEVICE_PORT,
      status:       effectiveStatus(dev.DEVICE_ID, dev.STATUS, connectedDeviceIds()),
      locationName: dev.LOCATION_NAME || null,
      projectName:  dev.PROJECT_NAME || null,
      live: {
        active:    isLive,
        checkedAt: snap ? new Date(snap.ts).toISOString() : null,
        // Full alarm detail — includes fuel%, threshold, consumption rate
        alarms: isLive ? snap.triggered.map(a => ({
          type:      a.type,
          severity:  a.severity || (a.type === 'ALARM_CRITICAL_FUEL' ? 'critical' : 'warning'),
          message:   a.message,
          time:      a.time,
          fuel:      a.fuel      ?? null,
          threshold: a.threshold ?? null,
          rate:      a.rate      ?? null,
          samples:   a.samples   ?? null,
        })) : [],
        consumption: snap?.consumption || null,
      },
      recentHistory,
    });
  } catch (e) {
    console.error('GET /api/alarms/live/:deviceId error:', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    await conn.close().catch(() => {});
  }
});

// ============================================================================
// PROJECTS API
// ============================================================================
app.get('/api/projects', authenticate, async (req, res) => {
  try {
    // A user sees a project when they have ANY grant that reaches it — global,
    // a project grant, or a location/device grant whose project resolves to it.
    // This lets a device/location-scoped user reach the project that contains
    // their scope (read-only navigation).
    const { global, ids } = await visibleProjects(req.user.id);

    // BRAND_ID / METHOD carry the project's connection profile (see POST below):
    // METHOD is 'cloud' (Datakom Rainbow) or 'ip' (Modbus TCP) and drives the
    // default connection type of devices created under the project. BRAND_NAME is
    // joined in so the frontend can badge the project without a second lookup.
    if (global) {
      const rows = await query(
        `SELECT p.ID, p.NAME, p.DESCRIPTION, p.CREATED_AT, p.UPDATED_AT,
                p.BRAND_ID, p.METHOD, p.PARENT_ID, b.brand_name AS BRAND_NAME
           FROM projects p
           LEFT JOIN brands b ON b.brand_id = p.brand_id
          ORDER BY p.ID`);
      return res.json(rows);
    }

    if (!ids || ids.size === 0) return res.json([]);

    const arr = [...ids];
    const names = arr.map((_, i) => `:p${i}`);
    const binds = {};
    arr.forEach((v, i) => { binds[`p${i}`] = v; });

    const rows = await query(
      `SELECT p.ID, p.NAME, p.DESCRIPTION, p.CREATED_AT, p.UPDATED_AT,
              p.BRAND_ID, p.METHOD, p.PARENT_ID, b.brand_name AS BRAND_NAME
         FROM projects p
         LEFT JOIN brands b ON b.brand_id = p.brand_id
        WHERE p.ID IN (${names.join(', ')})
        ORDER BY p.ID`, binds);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/projects', authenticate, requirePermission('project.write'), async (req, res) => {
  const { name, description, brand_id, method, parent_id } = req.body;
  if (!name || name.trim().length === 0) return res.status(400).json({ error: 'Name required' });
  // Optional container: parent_id nests this project inside another.
  const parentId = (parent_id === '' || parent_id === null || parent_id === undefined) ? null : parseInt(parent_id);
  // A project carries a brand + a connection METHOD ('cloud' = Datakom Rainbow,
  // 'ip' = Modbus TCP). The method drives the default connection type of devices
  // created under the project. If the caller doesn't send an explicit method, it
  // is derived from the brand: a "Datakom" brand starts in cloud method, every
  // other brand in ip method.
  const bId = (brand_id === '' || brand_id === null || brand_id === undefined) ? null : parseInt(brand_id);
  let resolvedMethod = (method === 'cloud' || method === 'ip') ? method : null;
  try {
    if (!resolvedMethod && bId != null) {
      const brows = await query('SELECT brand_name FROM brands WHERE brand_id = :id', [bId]);
      const bname = String(brows[0]?.BRAND_NAME ?? brows[0]?.brand_name ?? '');
      // Match both "Datakom" (real name) and the "Datacom" spelling → cloud.
      resolvedMethod = /data[ck]om/i.test(bname) ? 'cloud' : 'ip';
    }
    resolvedMethod = resolvedMethod || 'ip';
    await execute(
      'INSERT INTO projects (name, description, brand_id, method, parent_id) VALUES (:name, :description, :brand_id, :method, :parent_id)',
      { name: name.trim(), description: description || null, brand_id: bId, method: resolvedMethod, parent_id: parentId }
    );
    res.status(201).json({ success: true });
  } catch (e) {
    if (/uq_projects_name/i.test(e.message)) {
      res.status(409).json({ error: 'Project name must be unique' });
    } else {
      res.status(500).json({ error: e.message });
    }
  }
});

app.get('/api/projects/:id', authenticate, requirePermission('project.read'), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid project ID' });
  try {
    const rows = await query(
      `SELECT p.id, p.name, p.description, p.created_at, p.updated_at,
              p.brand_id, p.method, b.brand_name
         FROM projects p
         LEFT JOIN brands b ON b.brand_id = p.brand_id
        WHERE p.id = :id`, [id]);
    if (rows.length === 0) return res.status(404).json({ error: 'Project not found' });
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/projects/:id', authenticate, requirePermission('project.write'), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid project ID' });
  const { name, description, brand_id, method, parent_id } = req.body;
  if (!name || name.trim().length === 0) return res.status(400).json({ error: 'Name required' });
  try {
    // Name/description always update. brand_id and method are optional — only
    // touched when the caller sends them, so a plain rename never wipes them.
    const sets = ['name = :name', 'description = :description'];
    const binds = { name: name.trim(), description: description || null, id };
    if (brand_id !== undefined) {
      sets.push('brand_id = :brand_id');
      binds.brand_id = (brand_id === '' || brand_id === null) ? null : parseInt(brand_id);
    }
    if (method === 'cloud' || method === 'ip') {
      sets.push('method = :method');
      binds.method = method;
    }
    // Container move: parent_id nests this project under another. Reject a move
    // that would create a cycle (a project inside itself or its own descendant).
    if (parent_id !== undefined) {
      const parentId = (parent_id === '' || parent_id === null) ? null : parseInt(parent_id);
      if (parentId != null && await projectParentWouldCycle(id, parentId)) {
        return res.status(400).json({ error: 'A project cannot be placed inside itself or its own sub-project' });
      }
      sets.push('parent_id = :parent_id');
      binds.parent_id = parentId;
    }
    const result = await execute(
      `UPDATE projects SET ${sets.join(', ')} WHERE id = :id`,
      binds
    );
    if ((result.rowsAffected || 0) === 0) return res.status(404).json({ error: 'Project not found' });
    res.json({ success: true });
  } catch (e) {
    if (/uq_projects_name/i.test(e.message)) {
      res.status(409).json({ error: 'Project name must be unique' });
    } else {
      res.status(500).json({ error: e.message });
    }
  }
});

app.delete('/api/projects/:id', authenticate, requirePermission('project.write'), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    return res.status(400).json({ error: 'Invalid project ID' });
  }

  const conn = await getConnection();
  if (!conn) return res.status(503).json({ error: 'DB unavailable' });

  try {
    // If this project is a container, promote its child projects to top-level
    // (parent_id = NULL) rather than orphaning them at a dangling parent.
    await conn.execute(
      'UPDATE projects SET parent_id = NULL WHERE parent_id = :id',
      { id }
    );
    const result = await conn.execute(
      'DELETE FROM projects WHERE id = :id',
      { id }
    );

    if ((result.rowsAffected || 0) === 0) {
      await conn.rollback();
      return res.status(404).json({ error: 'Project not found' });
    }

    await conn.commit();
    return res.json({ success: true, deleted: id });
  } catch (e) {
    try { await conn.rollback(); } catch (_) {}
    console.error('DELETE /api/projects/:id error:', { projectId: id, message: e.message });
    return res.status(500).json({ error: e.message });
  } finally {
    try { await conn.close(); } catch (_) {}
  }
});


// List locations for project
app.get('/api/projects/:projectId/locations', authenticate, async (req, res) => {
  const projectId = parseInt(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) return res.status(400).json({ error: 'Invalid project ID' });
  try {
    // First get all locations for the project as flat list
    const rows = await query(`
      SELECT id, project_id, parent_id, name, description, address, created_at, updated_at
      FROM locations
      WHERE project_id = :projectId
      ORDER BY name
    `, [projectId]);
    
    // If no rows, return empty array
    if (rows.length === 0) {
      return res.json([]);
    }
    
    // Debug: Log what we get from DB
    console.log('Raw rows count:', rows.length, 'first row keys:', Object.keys(rows[0]));
    
    // Process rows to ensure IDs are numbers - handle various Oracle output formats
    const items = rows.map(row => {
      const id = Number(row.ID);
      const pidStr = row.PARENT_ID;
      // Handle Oracle's various null/empty representations
      let pid = null;
      if (pidStr !== undefined && pidStr !== null && pidStr !== '') {
        pid = Number(pidStr);
      }
      return {
        ID: id,
        PROJECT_ID: Number(row.PROJECT_ID),
        PARENT_ID: pid,
        NAME: row.NAME,
        DESCRIPTION: row.DESCRIPTION,
        ADDRESS: row.ADDRESS,
        CREATED_AT: row.CREATED_AT,
        UPDATED_AT: row.UPDATED_AT
      };
    });
    
    // Debug: Log first item
    console.log('First processed item:', JSON.stringify(items[0]));
    
// Build hierarchical tree - if parent_id is null or equals its own ID (bad data), treat as top-level
    // Added depth limit and visited tracking to prevent infinite recursion
    const buildTree = (allItems, parentId = null, depth = 0, visited = new Set()) => {
      // Prevent infinite recursion - max depth of 10
      if (depth > 10) {
        console.warn('Max depth reached, stopping recursion');
        return [];
      }
      
      const children = allItems.filter(item => {
        // Skip already visited items to prevent circular reference issues
        if (visited.has(item.ID)) return false;
        
        if (parentId === null) {
          // Top-level: parent_id is null OR parent_id equals its own ID (self-referential = bad data)
          return item.PARENT_ID === null || item.PARENT_ID === item.ID;
        }
        return item.PARENT_ID === parentId;
      });
      
      return children.map(child => {
        // Mark this ID as visited before recursing
        visited.add(child.ID);
        
        return {
          id: child.ID,
          project_id: child.PROJECT_ID,
          parent_id: child.PARENT_ID,
          name: child.NAME,
          description: child.DESCRIPTION,
          address: child.ADDRESS,
          created_at: child.CREATED_AT,
          updated_at: child.UPDATED_AT,
          depth: parentId === null ? 1 : depth + 1,
          path: '/' + child.NAME,
          children: buildTree(allItems, child.ID, depth + 1, new Set(visited))
        };
      });
    };
    
    // Scope filter: a device/location-scoped user only sees the path to (and
    // subtree of) their grant. null => full project visible; empty Set => the
    // user has no grant reaching this project.
    const visible = await visibleLocationIds(req.user.id, projectId, items);
    if (visible && visible.size === 0) {
      return res.status(403).json({ error: 'Forbidden: no access to this project', code: 'AUTH_FORBIDDEN' });
    }
    const scopedItems = visible ? items.filter(it => visible.has(it.ID)) : items;

    const tree = buildTree(scopedItems);
    console.log('Tree built, count:', tree.length);
    res.json(tree);
  } catch (e) {
    console.error('List locations error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// LOCATIONS API
// ============================================================================
app.post('/api/projects/:projectId/locations', authenticate, requireAnyPermission(['project.write', 'location.write']), async (req, res) => {
  const projectId = parseInt(req.params.projectId);
  if (!Number.isInteger(projectId) || projectId <= 0) return res.status(400).json({ error: 'Invalid project ID' });
  const { name, description, address, parent_id } = req.body;
  if (!name || name.trim().length === 0) return res.status(400).json({ error: 'Name required' });
  
  // Validate parent_id belongs to same project if provided
  if (parent_id) {
    const parent = await query('SELECT project_id FROM locations WHERE id = :id', [parent_id]);
    if (parent.length === 0) return res.status(400).json({ error: 'Parent location not found' });
    if (parent[0].PROJECT_ID != projectId) return res.status(400).json({ error: 'Parent must be in same project' });
  }

  try {
    if (parent_id) {
      await execute(
        'INSERT INTO locations (project_id, name, description, address, parent_id) VALUES (:projectId, :name, :description, :address, :parentId)',
        { projectId, name: name.trim(), description: description || null, address: address || null, parentId: parent_id }
      );
    } else {
      await execute(
        'INSERT INTO locations (project_id, name, description, address) VALUES (:projectId, :name, :description, :address)',
        { projectId, name: name.trim(), description: description || null, address: address || null }
      );
    }
    res.status(201).json({ success: true });
  } catch (e) {
    if (/uq_locations_proj_parent_name/i.test(e.message)) {
      res.status(409).json({ error: 'Location name must be unique within project/parent' });
    } else {
      res.status(500).json({ error: e.message });
    }
  }
});

app.get('/api/locations/:id', authenticate, requireAnyPermission(['project.read', 'location.read']), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid location ID' });
  try {
    const rows = await query(
      'SELECT id, project_id, parent_id, name, description, address, created_at, updated_at FROM locations WHERE id = :id',
      [id]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Location not found' });
    res.json(rows[0]);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/locations/:id', authenticate, requireAnyPermission(['project.write', 'location.write']), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid location ID' });
  const { name, description, address, parent_id } = req.body;
  if (!name || name.trim().length === 0) return res.status(400).json({ error: 'Name required' });
  try {
    // Validate parent_id same project if provided
    if (parent_id !== undefined) {
      const loc = await query('SELECT project_id FROM locations WHERE id = :id', [id]);
      if (loc.length === 0) return res.status(404).json({ error: 'Location not found' });
      const projectId = loc[0].PROJECT_ID;
      if (parent_id) {
        const parent = await query('SELECT project_id FROM locations WHERE id = :pid', [parent_id]);
        if (parent.length === 0) return res.status(400).json({ error: 'Parent location not found' });
        if (parent[0].PROJECT_ID != projectId) return res.status(400).json({ error: 'Parent must be in same project' });
      }
    }
    const updates = ['name = :name', 'description = :description', 'address = :address'];
    const binds = { name: name.trim(), description: description || null, address: address || null, id };
    if (parent_id !== undefined) {
      updates.push('parent_id = :parentId');
      binds.parentId = parent_id || null;
    }
    const result = await execute(
      `UPDATE locations SET ${updates.join(', ')} WHERE id = :id`,
      binds
    );
    if ((result.rowsAffected || 0) === 0) return res.status(404).json({ error: 'Location not found' });
    res.json({ success: true });
  } catch (e) {
    if (/uq_locations_proj_parent_name/i.test(e.message)) {
      res.status(409).json({ error: 'Location name must be unique within project/parent' });
    } else {
      res.status(500).json({ error: e.message });
    }
  }
});

app.delete('/api/locations/:id', authenticate, requireAnyPermission(['project.write', 'location.write']), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid location ID' });
  try {
    const result = await execute(
      'DELETE FROM locations WHERE id = :id',
      { id }
    );
    if ((result.rowsAffected || 0) === 0) return res.status(404).json({ error: 'Location not found' });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Devices by location
app.get('/api/locations/:locationId/devices', authenticate, requirePermission('device.read'), async (req, res) => {
  const locationId = parseInt(req.params.locationId);
  if (!Number.isInteger(locationId) || locationId <= 0) return res.status(400).json({ error: 'Invalid location ID' });
  try {
    const rows = await query(
      `SELECT d.device_id as id, d.device_name as name, d.device_ip as ip, d.device_port as port, d.status, d.location_id, d.latitude, d.longitude, d.altitude, d.last_seen, d.brand_id, d.datakom_did, b.brand_name
         FROM devices d
         LEFT JOIN brands b ON b.brand_id = d.brand_id
        WHERE d.location_id = :locationId ORDER BY d.device_name`,
      [locationId]
    );
    res.json(reconcileDeviceRows(rows));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET sub-locations
app.get('/api/locations/:id/children', authenticate, requireAnyPermission(['project.read', 'location.read']), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid location ID' });
  try {
    const rows = await query(
      'SELECT id, project_id, parent_id, name, description, address, created_at, updated_at FROM locations WHERE parent_id = :id ORDER BY name',
      [id]
    );
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Project tree view — the whole projects/locations/devices tree in ONE round
// trip (three bulk queries), instead of the frontend fetching locations per
// project and devices per location (1 + P + L requests for P projects and L
// locations). Returns flat arrays; the frontend nests them by parent_id.
//
// No requirePermission gate: this replaces three endpoints (GET /api/projects,
// GET /api/projects/:id/locations, GET /api/devices) that only ever required
// being authenticated — a fuel.read-only or device.read-only user still needs
// to browse the tree to reach their devices. Actual visibility is enforced by
// the scope filters below (visibleProjects/visibleLocationIds/filterVisibleDevices),
// same as those three endpoints always did.
app.get('/api/project-tree', authenticate, async (req, res) => {
  try {
    const { global, ids } = await visibleProjects(req.user.id);

    let projects;
    if (global) {
      projects = await query(
        `SELECT p.id, p.name, p.description, p.created_at, p.updated_at,
                p.brand_id, p.method, p.parent_id, b.brand_name
           FROM projects p
           LEFT JOIN brands b ON b.brand_id = p.brand_id
          ORDER BY p.id`
      );
    } else if (ids.size === 0) {
      projects = [];
    } else {
      const arr = [...ids];
      const binds = {};
      const placeholders = arr.map((v, i) => { binds[`p${i}`] = v; return `:p${i}`; });
      projects = await query(
        `SELECT p.id, p.name, p.description, p.created_at, p.updated_at,
                p.brand_id, p.method, p.parent_id, b.brand_name
           FROM projects p
           LEFT JOIN brands b ON b.brand_id = p.brand_id
          WHERE p.id IN (${placeholders.join(', ')})
          ORDER BY p.id`,
        binds
      );
    }

    const projectIds = projects.map((p) => p.ID);
    let locations = [];
    if (projectIds.length) {
      if (global) {
        locations = await query(
          `SELECT id, project_id, parent_id, name, description, address, created_at, updated_at
             FROM locations
            WHERE project_id = ANY(:ids)
            ORDER BY name`,
          [projectIds]
        );
      } else {
        // Scoped users may hold a grant on just one location/device inside a
        // project, not the whole project — filter each project's locations
        // down to that grant's visible subtree (visibleLocationIds already
        // does this per-project; only scoped users pay this per-project cost).
        for (const pid of projectIds) {
          const projLocations = await query(
            `SELECT id, project_id, parent_id, name, description, address, created_at, updated_at
               FROM locations WHERE project_id = :pid ORDER BY name`,
            { pid }
          );
          const visibleIds = await visibleLocationIds(req.user.id, pid, projLocations);
          locations.push(...(visibleIds ? projLocations.filter((l) => visibleIds.has(l.ID)) : projLocations));
        }
      }
    }

    const locationIds = locations.map((l) => l.ID);
    let devices = [];
    if (locationIds.length) {
      const deviceRows = await query(
        `SELECT d.device_id AS id, d.device_name AS name, d.device_ip AS ip, d.device_port AS port,
                d.status, d.location_id, d.latitude, d.longitude, d.altitude, d.last_seen,
                d.brand_id, d.datakom_did, b.brand_name
           FROM devices d
           LEFT JOIN brands b ON b.brand_id = d.brand_id
          WHERE d.location_id = ANY(:ids)
          ORDER BY d.device_name`,
        [locationIds]
      );
      devices = reconcileDeviceRows(await filterVisibleDevices(req.user.id, deviceRows));
    }

    res.json({ projects, locations, devices });
  } catch (e) {
    console.error('GET /api/project-tree error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Update /api/devices to support filters and location_id
app.get('/api/devices', authenticate, async (req, res) => {
  const { location_id, project_id, status } = req.query;
  let sql = `SELECT d.device_id as id, d.device_name as name, d.device_ip as ip, d.device_port as port, d.status, d.location_id, d.latitude, d.longitude, d.altitude, d.last_seen, d.brand_id, d.datakom_did, d.contact_name, d.contact_phone, d.contact_role, b.brand_name
               FROM devices d
               LEFT JOIN brands b ON b.brand_id = d.brand_id`;
  const binds = [];
  const conditions = [];
  if (location_id) {
    conditions.push('d.location_id = :location_id');
    binds.push(parseInt(location_id));
  }
  if (project_id) {
    conditions.push('d.location_id IN (SELECT id FROM locations WHERE project_id = :project_id)');
    binds.push(parseInt(project_id));
  }
  if (status) {
    conditions.push('d.status = :status');
    binds.push(status);
  }
  if (conditions.length > 0) {
    sql += ' WHERE ' + conditions.join(' AND ');
  }
  sql += ' ORDER BY d.device_name';
  try {
    const rows = await query(sql, binds);
    // Scope filter: return only devices the user can see (global sees all;
    // otherwise their granted devices + devices in projects/locations they hold).
    const visibleRows = await filterVisibleDevices(req.user.id, rows);
    res.json(reconcileDeviceRows(visibleRows));
  } catch (e) {
    console.error('GET /api/devices error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Update POST /api/devices to support location_id
app.post('/api/devices', authenticate, requirePermission('device.write'), requirePermissionIfBodyPresent('datakom_did', 'datakom.write'), async (req, res) => {
  const { id, name, ip, port, status, location_id, latitude, longitude, brand_id, datakom_did, contact_name, contact_phone, contact_role } = req.body;
  console.log('POST devices body:', req.body);
  try {
    let device_id = parseInt(id);
    if (!device_id || isNaN(device_id)) {
      const result = await query('SELECT COALESCE(MAX(device_id), 0) + 1 as next_id FROM devices');
      device_id = result[0].NEXT_ID;
    }
    const columns = ['device_id', 'device_name', 'device_ip', 'device_port', 'status'];
    const bindsObj = {
      device_id,
      device_name: name,
      device_ip: ip,
      device_port: parseInt(port) || 502,
      // A freshly-added device has never been connected — it is offline until a
      // connect succeeds (which flips it to 'online' via setDeviceStatus).
      status: status || 'offline'
    };
    if (location_id) {
      columns.push('location_id');
      bindsObj.location_id = parseInt(location_id);
    }
    if (brand_id !== undefined && brand_id !== null && brand_id !== '') {
      columns.push('brand_id');
      bindsObj.brand_id = parseInt(brand_id);
    }
    // Link to a Datakom Rainbow device (did) — only for brand=Datakom devices.
    if (datakom_did !== undefined && datakom_did !== null && datakom_did !== '' && !isNaN(parseInt(datakom_did))) {
      columns.push('datakom_did');
      bindsObj.datakom_did = parseInt(datakom_did);
    }
    // Optional manual GPS coordinates (also auto-filled from Modbus when connected)
    if (latitude !== undefined && latitude !== null && latitude !== '' && !isNaN(parseFloat(latitude))) {
      columns.push('latitude');
      bindsObj.latitude = parseFloat(latitude);
    }
    if (longitude !== undefined && longitude !== null && longitude !== '' && !isNaN(parseFloat(longitude))) {
      columns.push('longitude');
      bindsObj.longitude = parseFloat(longitude);
    }
    if (bindsObj.latitude !== undefined || bindsObj.longitude !== undefined) {
      columns.push('gps_updated_at');
      bindsObj.gps_updated_at = new Date(); // pg binds a JS Date to TIMESTAMP
    }
    // Contact info for the person responsible for this device — always
    // manually entered, Datakom cloud sync never sets these.
    if (contact_name !== undefined && contact_name !== null && contact_name !== '') {
      columns.push('contact_name');
      bindsObj.contact_name = contact_name;
    }
    if (contact_phone !== undefined && contact_phone !== null && contact_phone !== '') {
      columns.push('contact_phone');
      bindsObj.contact_phone = contact_phone;
    }
    if (contact_role !== undefined && contact_role !== null && contact_role !== '') {
      columns.push('contact_role');
      bindsObj.contact_role = contact_role;
    }
    const placeholders = columns.map(c => ':' + c).join(', ');
    const values = columns.map(c => `:${c}`).join(', ');
    await execute(
      `INSERT INTO devices (${columns.join(', ')}) VALUES (${values})`,
      bindsObj
    );
    if (bindsObj.datakom_did != null) refreshDidMap().catch(() => {});
    res.json({ success: true, device: { id: device_id, name, ip, port: parseInt(port), status: status || 'offline', location_id, latitude: bindsObj.latitude ?? null, longitude: bindsObj.longitude ?? null } });
  } catch (e) {
    console.error('POST /api/devices error:', req.body, e.message);
    res.status(500).json({ error: e.message });
  }
});

// Update PUT /api/devices/:id to support location_id
app.put('/api/devices/:deviceId', authenticate, requirePermission('device.write'), requirePermissionIfBodyPresent('datakom_did', 'datakom.write'), async (req, res) => {
  const deviceId = parseInt(req.params.deviceId);
  const { name, ip, port, status, location_id, latitude, longitude, last_seen, brand_id, datakom_did, contact_name, contact_phone, contact_role } = req.body;
  // Partial update: only touch the columns actually present in the request, so
  // a coordinates-only save doesn't null out (or NaN) name/ip/port/status.
  const updates = [];
  const bindsObj = { id: deviceId };

  if (name !== undefined)   { updates.push('device_name = :name'); bindsObj.name = name; }
  if (ip !== undefined)     { updates.push('device_ip = :ip');     bindsObj.ip = ip; }
  if (port !== undefined) {
    const p = parseInt(port);
    if (Number.isNaN(p)) return res.status(400).json({ error: 'Invalid port' });
    updates.push('device_port = :port'); bindsObj.port = p;
  }
  if (status !== undefined) { updates.push('status = :status'); bindsObj.status = status; }
  // Optional last_seen: accept an ISO-8601 string, or send now via NOW()
  // when the client passes the literal "now".
  if (last_seen !== undefined) {
    if (last_seen === 'now' || last_seen === null) {
      updates.push('last_seen = NOW()');
    } else {
      const d = new Date(last_seen);
      if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid last_seen' });
      updates.push('last_seen = :last_seen');
      bindsObj.last_seen = d;
    }
  }
  if (location_id !== undefined) {
    updates.push('location_id = :location_id');
    bindsObj.location_id = location_id ? parseInt(location_id) : null;
  }
  // Brand assignment. Empty string / null clears it.
  if (brand_id !== undefined) {
    updates.push('brand_id = :brand_id');
    bindsObj.brand_id = (brand_id === '' || brand_id === null) ? null : parseInt(brand_id);
  }
  // Datakom device link (did). Empty string / null clears it.
  if (datakom_did !== undefined) {
    updates.push('datakom_did = :datakom_did');
    bindsObj.datakom_did = (datakom_did === '' || datakom_did === null) ? null : parseInt(datakom_did);
  }
  // Manual GPS coordinate edits. Empty string clears the coordinate.
  if (latitude !== undefined) {
    const lat = (latitude === '' || latitude === null) ? null : parseFloat(latitude);
    if (lat !== null && Number.isNaN(lat)) return res.status(400).json({ error: 'Invalid latitude' });
    updates.push('latitude = :latitude');
    bindsObj.latitude = lat;
    if (bindsObj.gps_updated_at === undefined) {
      updates.push('gps_updated_at = :gps_updated_at');
      bindsObj.gps_updated_at = new Date();
    }
  }
  if (longitude !== undefined) {
    const lon = (longitude === '' || longitude === null) ? null : parseFloat(longitude);
    if (lon !== null && Number.isNaN(lon)) return res.status(400).json({ error: 'Invalid longitude' });
    updates.push('longitude = :longitude');
    bindsObj.longitude = lon;
    if (bindsObj.gps_updated_at === undefined) {
      updates.push('gps_updated_at = :gps_updated_at');
      bindsObj.gps_updated_at = new Date();
    }
  }
  // Contact info for the person responsible for this device. Empty string
  // clears the field, same convention as ip/brand_id above.
  if (contact_name !== undefined) {
    updates.push('contact_name = :contact_name');
    bindsObj.contact_name = contact_name === '' ? null : contact_name;
  }
  if (contact_phone !== undefined) {
    updates.push('contact_phone = :contact_phone');
    bindsObj.contact_phone = contact_phone === '' ? null : contact_phone;
  }
  if (contact_role !== undefined) {
    updates.push('contact_role = :contact_role');
    bindsObj.contact_role = contact_role === '' ? null : contact_role;
  }

  if (updates.length === 0) {
    return res.status(400).json({ error: 'No fields to update' });
  }

  const setClause = updates.join(', ');
  try {
    const result = await execute(
      `UPDATE devices SET ${setClause} WHERE device_id = :id`,
      bindsObj
    );
    if ((result.rowsAffected || 0) === 0) {
      res.status(404).json({ error: 'Device not found' });
    } else {
      if (datakom_did !== undefined) refreshDidMap().catch(() => {});
      res.json({ success: true, updated: deviceId });
    }
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PATCH /api/devices/:id/last-seen — stamp LAST_SEEN = now.
// Called by the frontend right after a successful Modbus connect.
app.patch('/api/devices/:deviceId/last-seen', authenticate, requirePermission('device.write'), async (req, res) => {
  const deviceId = parseInt(req.params.deviceId);
  if (!Number.isInteger(deviceId) || deviceId <= 0) {
    return res.status(400).json({ error: 'Invalid device id' });
  }
  try {
    const result = await execute(
      `UPDATE devices SET last_seen = NOW() WHERE device_id = :id`,
      { id: deviceId }
    );
    if ((result.rowsAffected || 0) === 0) {
      return res.status(404).json({ error: 'Device not found' });
    }
    res.json({ success: true, last_seen: new Date().toISOString() });
  } catch (e) {
    console.error('PATCH /api/devices/:id/last-seen error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Update DELETE to handle location_id dependencies if needed (existing handles child tables)


// ============================================================================
// BRANDS API
// ============================================================================
// Brands are a small lookup table (id + name). Devices reference a brand via
// devices.brand_id (nullable FK, ON DELETE SET NULL). Viewing needs
// device.read; managing needs device.write.

app.get('/api/brands', authenticate, requirePermission('brand.read'), async (_, res) => {
  try {
    const rows = await query(
      `SELECT b.brand_id AS id, b.brand_name AS name, b.created_at,
              (SELECT COUNT(*) FROM devices d WHERE d.brand_id = b.brand_id) AS device_count
         FROM brands b
        ORDER BY b.brand_name`
    );
    res.json(rows);
  } catch (e) {
    console.error('GET /api/brands error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/brands', authenticate, requirePermission('brand.write'), async (req, res) => {
  const name = String(req.body?.name ?? '').trim();
  if (!name) return res.status(400).json({ error: 'Name required' });
  try {
    const result = await execute(
      `INSERT INTO brands (brand_name) VALUES (:name)
         RETURNING brand_id`,
      { name }
    );
    res.status(201).json({ success: true, id: result.rows?.[0]?.BRAND_ID ?? null, name });
  } catch (e) {
    if (/uq_brands_name|unique constraint/i.test(e.message)) {
      return res.status(409).json({ error: 'Brand name must be unique' });
    }
    console.error('POST /api/brands error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/brands/:id', authenticate, requirePermission('brand.write'), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid brand id' });
  const name = String(req.body?.name ?? '').trim();
  if (!name) return res.status(400).json({ error: 'Name required' });
  try {
    const result = await execute(
      `UPDATE brands SET brand_name = :name WHERE brand_id = :id`,
      { name, id }
    );
    if ((result.rowsAffected || 0) === 0) return res.status(404).json({ error: 'Brand not found' });
    res.json({ success: true, id, name });
  } catch (e) {
    if (/uq_brands_name|unique constraint/i.test(e.message)) {
      return res.status(409).json({ error: 'Brand name must be unique' });
    }
    console.error('PUT /api/brands/:id error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/brands/:id', authenticate, requirePermission('brand.write'), async (req, res) => {
  const id = parseInt(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid brand id' });
  try {
    // FK is ON DELETE SET NULL, so any devices using this brand keep existing
    // with brand_id cleared.
    const result = await execute(`DELETE FROM brands WHERE brand_id = :id`, { id });
    if ((result.rowsAffected || 0) === 0) return res.status(404).json({ error: 'Brand not found' });
    res.json({ success: true, deleted: id });
  } catch (e) {
    console.error('DELETE /api/brands/:id error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ============================================================================
// BRAND DATA SOURCES  (read-only)
// ============================================================================
// A few brands expose live values through their own portal rather than Modbus
// (e.g. Datakom Rainbow over WebSocket — see datakom-rainbow.js). These routes
// surface that per-brand adapter's cached data. `:brand` is the brand NAME
// (case-insensitive), matching brands.brand_name. Data is read-only; the only
// write path is the scaffolded control route at the bottom (inert until an
// adapter implements sendControl with a real command frame).

// Connection + session diagnostics. Also returns the last raw frames the adapter
// received, which is what you use to finalize an undocumented protocol's mapping.
app.get('/api/brands/:brand/status', authenticate, requireAnyPermission(['device.read', 'datakom.read']), (req, res) => {
  const adapter = brandAdapters.getAdapter(req.params.brand);
  if (!adapter) return res.status(404).json({ error: `No data-source adapter for brand '${req.params.brand}'` });
  const status = adapter.getStatus();
  // recentFrames is heavy (raw protocol frames, kept for calibration) — only
  // include it when explicitly asked for with ?raw=1.
  if (req.query.raw !== '1' && status && typeof status === 'object') delete status.recentFrames;
  res.json(status);
});

// ── Datakom adapter runtime control ─────────────────────────────────────────
// Start/stop the cloud connection at runtime (no server restart needed). The
// enabled flag persists in system_settings (DK_ADAPTER_ENABLED) and overrides
// the DK_ENABLED env default at boot. A manual start also recovers from the
// "gave up after N failed attempts" state.
function datakomAdapterOr404(req, res) {
  const adapter = brandAdapters.getAdapter('datakom');
  if (!adapter || typeof adapter.stop !== 'function') {
    res.status(404).json({ error: 'Datakom adapter not available' });
    return null;
  }
  return adapter;
}

app.post('/api/brands/datakom/adapter/start', authenticate, requirePermission('datakom.write'), async (req, res) => {
  const adapter = datakomAdapterOr404(req, res);
  if (!adapter) return;
  try {
    await setSystemSetting('DK_ADAPTER_ENABLED', '1', 'boolean');
    adapter.setEnabled(true);
    adapter.start();
    const status = adapter.getStatus();
    delete status.recentFrames;
    res.json({ success: true, status });
  } catch (e) {
    console.error('POST /api/brands/datakom/adapter/start error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/brands/datakom/adapter/stop', authenticate, requirePermission('datakom.write'), async (req, res) => {
  const adapter = datakomAdapterOr404(req, res);
  if (!adapter) return;
  try {
    await setSystemSetting('DK_ADAPTER_ENABLED', '0', 'boolean');
    adapter.setEnabled(false);
    adapter.stop();
    const status = adapter.getStatus();
    delete status.recentFrames;
    res.json({ success: true, status });
  } catch (e) {
    console.error('POST /api/brands/datakom/adapter/stop error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/brands/datakom/adapter/restart', authenticate, requirePermission('datakom.write'), (req, res) => {
  const adapter = datakomAdapterOr404(req, res);
  if (!adapter) return;
  try {
    adapter.stop();
    adapter.setEnabled(true);
    adapter.start();
    const status = adapter.getStatus();
    delete status.recentFrames;
    res.json({ success: true, status });
  } catch (e) {
    console.error('POST /api/brands/datakom/adapter/restart error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Datakom cloud→DB sync ───────────────────────────────────────────────────
// Materialise the cloud tree into editable projects/locations/devices rows.
// Runs automatically on a timer (see startup); these routes trigger/inspect it.
app.post('/api/brands/datakom/sync', authenticate, requirePermission('datakom.write'), async (_req, res) => {
  try {
    const summary = await datakomSync.runSync();
    res.json(summary);
  } catch (e) {
    console.error('POST /api/brands/datakom/sync error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/brands/datakom/sync/status', authenticate, requireAnyPermission(['datakom.read', 'device.read']), (_req, res) => {
  res.json(datakomSync.getSyncStatus());
});

// Devices the brand's portal exposes, each with its latest cached reading.
app.get('/api/brands/:brand/devices', authenticate, requireAnyPermission(['device.read', 'datakom.read']), (req, res) => {
  const adapter = brandAdapters.getAdapter(req.params.brand);
  if (!adapter) return res.status(404).json({ error: `No data-source adapter for brand '${req.params.brand}'` });
  if (!adapter.isReady?.()) {
    return res.status(503).json({ error: `Brand '${req.params.brand}' data source not connected yet`, status: adapter.getStatus() });
  }
  res.json(adapter.listDevices());
});

// One device's latest reading. `:id` may be the brand's device id or its name.
// fuel.read is accepted too: the Fuel pages read cloud fuel through this route,
// and a fuel-only user must not see empty gauges for cloud-linked devices.
app.get('/api/brands/:brand/device/:id', authenticate, requireAnyPermission(['device.read', 'datakom.read', 'fuel.read']), (req, res) => {
  const adapter = brandAdapters.getAdapter(req.params.brand);
  if (!adapter) return res.status(404).json({ error: `No data-source adapter for brand '${req.params.brand}'` });
  // A stopped/disconnected adapter still holds the LAST reading in memory —
  // don't serve it as if live, or the UI keeps "streaming" after a Stop.
  if (!adapter.isReady?.()) {
    return res.status(503).json({ error: `Brand '${req.params.brand}' data source not connected`, status: adapter.getStatus?.()?.stopped ? 'stopped' : 'disconnected' });
  }
  const data = adapter.getReading(req.params.id);
  if (!data || (!data.device && !data.reading)) {
    return res.status(404).json({ error: `Device '${req.params.id}' not found for brand '${req.params.brand}'` });
  }
  res.json(data);
});

// The brand's node hierarchy (nodes → devices), nested — a read-only project
// tree. Only adapters that expose getTree() support this (Datakom does); others
// 404 so the frontend can fall back gracefully.
app.get('/api/brands/:brand/tree', authenticate, requireAnyPermission(['device.read', 'datakom.read']), (req, res) => {
  const adapter = brandAdapters.getAdapter(req.params.brand);
  if (!adapter) return res.status(404).json({ error: `No data-source adapter for brand '${req.params.brand}'` });
  if (typeof adapter.getTree !== 'function') {
    return res.status(404).json({ error: `Brand '${req.params.brand}' does not expose a device tree` });
  }
  if (!adapter.isReady?.()) {
    return res.status(503).json({ error: `Brand '${req.params.brand}' data source not connected yet`, status: adapter.getStatus() });
  }
  res.json(adapter.getTree());
});

// ── Datakom node name overrides ─────────────────────────────────────────────
// The cloud node names are read-only on Datakom's side, so we let users store a
// local display name per node (keyed by the frontend node id, e.g. dk-node-12).
// Read is open to anyone who can see the tree; write requires datakom.write.
app.get('/api/brands/datakom/node-names', authenticate, requireAnyPermission(['device.read', 'datakom.read', 'fuel.read']), async (_req, res) => {
  try {
    res.json(await getDatakomNodeNames());
  } catch (e) {
    console.error('GET /api/brands/datakom/node-names error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/brands/datakom/node-names/:nodeId', authenticate, requirePermission('datakom.write'), async (req, res) => {
  const nodeId = String(req.params.nodeId || '').trim();
  if (!nodeId) return res.status(400).json({ error: 'Missing node id' });
  const name = (req.body?.name ?? '').toString();
  if (name.length > 200) return res.status(400).json({ error: 'Name too long (max 200)' });
  try {
    const ok = await setDatakomNodeName(nodeId, name, req.user?.id ?? null);
    if (!ok) return res.status(500).json({ error: 'Failed to save node name' });
    res.json({ success: true, nodeId, name: name.trim() || null });
  } catch (e) {
    console.error('PUT /api/brands/datakom/node-names error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Datakom node containers (local grouping) ────────────────────────────────
// Group cloud nodes into local container folders. Read is open to tree viewers;
// write (assign/clear a node's container) requires datakom.write.
app.get('/api/brands/datakom/node-containers', authenticate, requireAnyPermission(['device.read', 'datakom.read', 'fuel.read']), async (_req, res) => {
  try {
    res.json(await getDatakomNodeContainers());
  } catch (e) {
    console.error('GET /api/brands/datakom/node-containers error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/brands/datakom/node-containers/:nodeId', authenticate, requirePermission('datakom.write'), async (req, res) => {
  const nodeId = String(req.params.nodeId || '').trim();
  if (!nodeId) return res.status(400).json({ error: 'Missing node id' });
  const container = (req.body?.container ?? '').toString();
  if (container.length > 200) return res.status(400).json({ error: 'Container name too long (max 200)' });
  try {
    const ok = await setDatakomNodeContainer(nodeId, container, req.user?.id ?? null);
    if (!ok) return res.status(500).json({ error: 'Failed to save container' });
    res.json({ success: true, nodeId, container: container.trim() || null });
  } catch (e) {
    console.error('PUT /api/brands/datakom/node-containers error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Brand cloud control (start/stop) — SCAFFOLD ─────────────────────────────
// Most brand adapters are read-only and omit sendControl → 501. Datakom's adapter
// wires this end-to-end but stays INERT until the Rainbow command frame is known
// (see buildControlFrame in datakom-rainbow.js), so no guessed frame is ever sent.
// `:id` is the brand's device id (did); optional ?device_id=<platform id> logs the
// action against the platform device for Run History. Permission gates mirror the
// Modbus /api/modbus/start|stop routes exactly.
function brandControlHandler(action) {
  return async (req, res) => {
    const { brand, id } = req.params;
    const adapter = brandAdapters.getAdapter(brand);
    if (!adapter) return res.status(404).json({ error: `No data-source adapter for brand '${brand}'` });
    if (typeof adapter.sendControl !== 'function') {
      return res.status(501).json({ error: `Brand '${brand}' does not support cloud control` });
    }
    try {
      const result = await adapter.sendControl(id, action);
      if (!result.ok) {
        const status =
          result.code === 'CONTROL_NOT_CONFIGURED' ? 501 :
          result.code === 'NOT_CONNECTED'          ? 503 :
          result.code === 'UNKNOWN_DEVICE'         ? 404 : 400;
        return res.status(status).json({ error: result.error, code: result.code });
      }
      // Best-effort action log against the platform device, if the caller passed one.
      const deviceId = parseInt(req.query.device_id);
      if (Number.isInteger(deviceId)) logDeviceAction(deviceId, action.toUpperCase()).catch(() => {});
      res.json({ success: true, ...result });
    } catch (e) {
      console.error(`POST /api/brands/${brand}/device/${id}/${action} error:`, e.message);
      res.status(500).json({ error: e.message });
    }
  };
}

app.post('/api/brands/:brand/device/:id/start', authenticate,
  requireAnyPermission(['device.start', 'device.control']), brandControlHandler('start'));

app.post('/api/brands/:brand/device/:id/stop', authenticate,
  requireAnyPermission(['device.stop', 'device.control']), brandControlHandler('stop'));

// ============================================================================
// DEVICE SETTINGS API
// ============================================================================

// GET device settings by device_id
app.get('/api/device-settings/:deviceId', authenticate, requirePermission('tank.read'), async (req, res) => {
  const deviceId = parseInt(req.params.deviceId);
  if (!Number.isInteger(deviceId) || deviceId <= 0) {
    return res.status(400).json({ error: 'Invalid device ID' });
  }

  const conn = await getConnection();
  if (!conn) {
    return res.status(503).json({ error: 'DB unavailable' });
  }

  try {
    const result = await conn.execute(
      'SELECT setting_key, setting_value, setting_type FROM device_settings WHERE device_id = :deviceId',
      { deviceId }
    );

    // Convert rows to key-value object
    const settings = {};
    for (const row of result.rows) {
      const key = row.SETTING_KEY;
      const value = row.SETTING_VALUE;
      const type = row.SETTING_TYPE;
      
      if (type === 'number') {
        settings[key] = parseFloat(value);
      } else if (type === 'boolean') {
        settings[key] = value === 'true';
      } else {
        settings[key] = value;
      }
    }

    res.json(settings);
  } catch (e) {
    console.error('GET /api/device-settings error:', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    try { await conn.close(); } catch (_) {}
  }
});

// PUT (update) device settings
app.put('/api/device-settings/:deviceId', authenticate, requirePermission('tank.write'), async (req, res) => {
  const deviceId = parseInt(req.params.deviceId);
  if (!Number.isInteger(deviceId) || deviceId <= 0) {
    return res.status(400).json({ error: 'Invalid device ID' });
  }

  const { settings } = req.body; // Expect { "LOW_TANK_THRESHOLD": 20, "FUEL_ALERTS_ENABLED": true }
  
  if (!settings || typeof settings !== 'object') {
    return res.status(400).json({ error: 'Settings object required' });
  }

  const conn = await getConnection();
  if (!conn) {
    return res.status(503).json({ error: 'DB unavailable' });
  }

  try {
    // Check if device exists
    const deviceCheck = await conn.execute(
      'SELECT device_id FROM devices WHERE device_id = :deviceId',
      { deviceId }
    );

    if (!deviceCheck.rows || deviceCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Device not found' });
    }

    // Upsert each setting
    for (const [key, value] of Object.entries(settings)) {
      const stringValue = String(value);
      const type = typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string';
      
      // Try update first, then insert if not found
      const updateResult = await conn.execute(
        `UPDATE device_settings
         SET setting_value = :value, setting_type = :type, updated_at = NOW()
         WHERE device_id = :deviceId AND setting_key = :key`,
        { value: stringValue, type, deviceId, key }
      );

      if (updateResult.rowsAffected === 0) {
        // Insert new setting
        await conn.execute(
          `INSERT INTO device_settings (device_id, setting_key, setting_value, setting_type)
           VALUES (:deviceId, :key, :value, :type)`,
          { deviceId, key, value: stringValue, type }
        );
      }
    }

    await conn.commit();
    invalidateThresholdsCache(deviceId); // settings changed — drop cached value
    res.json({ success: true, deviceId, settings });
  } catch (e) {
    try { await conn.rollback(); } catch (_) {}
    console.error('PUT /api/device-settings error:', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    try { await conn.close(); } catch (_) {}
  }
});

// DELETE — clear every per-device override, falling back to the general
// (system) settings for this device.
app.delete('/api/device-settings/:deviceId', authenticate, requirePermission('tank.write'), async (req, res) => {
  const deviceId = parseInt(req.params.deviceId);
  if (!Number.isInteger(deviceId) || deviceId <= 0) {
    return res.status(400).json({ error: 'Invalid device ID' });
  }

  const conn = await getConnection();
  if (!conn) {
    return res.status(503).json({ error: 'DB unavailable' });
  }

  try {
    await conn.execute('DELETE FROM device_settings WHERE device_id = :deviceId', { deviceId });
    await conn.commit();
    invalidateThresholdsCache(deviceId);
    res.json({ success: true, deviceId });
  } catch (e) {
    try { await conn.rollback(); } catch (_) {}
    console.error('DELETE /api/device-settings error:', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    try { await conn.close(); } catch (_) {}
  }
});

// ============================================================================
// GLOBAL/SYSTEM SETTINGS API
// ============================================================================

// Complete set of defaults — mirrors frontend defaultSettings
const SETTING_DEFAULTS = {
  // Fuel & Alarm
  LOW_TANK_THRESHOLD:       { value: '20',       type: 'number'  },
  CRITICAL_TANK_THRESHOLD:  { value: '10',       type: 'number'  },
  CONSUMPTION_RATE_THRESHOLD:{ value: '5',       type: 'number'  },
  FUEL_ALERTS_ENABLED:      { value: 'true',     type: 'boolean' },
  ALARM_COOLDOWN_MINUTES:   { value: '60',       type: 'number'  },
  // Tank capacity
  TANK_CAPACITY_LITERS:     { value: '1000',     type: 'number'  },
  TANK_CAPACITY_UNIT:       { value: 'liters',   type: 'string'  },
  SHOW_TANK_AS_PERCENTAGE:  { value: 'true',     type: 'boolean' },
  // Connection
  DEFAULT_PORT:             { value: '502',      type: 'number'  },
  CONNECTION_TIMEOUT:       { value: '5000',     type: 'number'  },
  RETRY_ATTEMPTS:           { value: '3',        type: 'number'  },
  AUTO_RECONNECT:           { value: 'false',    type: 'boolean' },
  // Display
  SHOW_OFFLINE_DEVICES:     { value: 'true',     type: 'boolean' },
  DEFAULT_PROJECT_VIEW:     { value: 'expanded', type: 'string'  },
};

function castSetting(value, type) {
  if (type === 'number')  return parseFloat(value);
  if (type === 'boolean') return value === 'true';
  return value;
}

// GET global system settings
app.get('/api/settings', authenticate, requirePermission('settings.read'), async (_, res) => {
  const conn = await getConnection();
  if (!conn) {
    // No DB — return full defaults so the frontend always gets a complete object
    const fallback = {};
    for (const [k, { value, type }] of Object.entries(SETTING_DEFAULTS)) {
      fallback[k] = castSetting(value, type);
    }
    return res.json(fallback);
  }

  try {
    const result = await conn.execute(
      'SELECT setting_key, setting_value, setting_type FROM system_settings'
    );

    // Build DB map
    const dbMap = {};
    for (const row of result.rows) {
      dbMap[row.SETTING_KEY] = { value: row.SETTING_VALUE, type: row.SETTING_TYPE };
    }

    // Merge: start with defaults, overlay DB values
    const settings = {};
    const toInsert = []; // keys that are missing from the DB

    for (const [key, def] of Object.entries(SETTING_DEFAULTS)) {
      if (dbMap[key] !== undefined) {
        settings[key] = castSetting(dbMap[key].value, dbMap[key].type);
      } else {
        // Use default value and schedule insert
        settings[key] = castSetting(def.value, def.type);
        toInsert.push(key);
      }
    }

    // Also include any extra keys that exist in DB but aren't in SETTING_DEFAULTS
    for (const [key, { value, type }] of Object.entries(dbMap)) {
      if (!(key in settings)) {
        settings[key] = castSetting(value, type);
      }
    }

    // Auto-insert missing defaults into DB (fire-and-forget, don't block response)
    if (toInsert.length > 0) {
      (async () => {
        const insertConn = await getConnection();
        if (!insertConn) return;
        try {
          for (const key of toInsert) {
            const def = SETTING_DEFAULTS[key];
            await insertConn.execute(
              `INSERT INTO system_settings (setting_key, setting_value, setting_type)
               VALUES (:key, :value, :type)`,
              { key, value: def.value, type: def.type }
            );
          }
          await insertConn.commit();
          console.log(`[Settings] Auto-inserted ${toInsert.length} missing default(s):`, toInsert.join(', '));
        } catch (insertErr) {
          // Could be a race condition duplicate — ignore
          try { await insertConn.rollback(); } catch (_) {}
        } finally {
          await insertConn.close().catch(() => {});
        }
      })();
    }

    res.json(settings);
  } catch (e) {
    console.error('GET /api/settings error:', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    try { await conn.close(); } catch (_) {}
  }
});

// PUT (update) global system settings
app.put('/api/settings', authenticate, requirePermission('settings.write'), async (req, res) => {
  const { settings } = req.body;
  
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return res.status(400).json({ error: 'Settings object required' });
  }

  const conn = await getConnection();
  if (!conn) {
    return res.status(503).json({ error: 'DB unavailable' });
  }

  try {
    // Upsert each setting
    for (const [key, value] of Object.entries(settings)) {
      const stringValue = String(value);
      // Infer type: prefer the known type from SETTING_DEFAULTS, fall back to JS typeof
      const knownType = SETTING_DEFAULTS[key]?.type;
      const type = knownType
        ?? (typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string');

      const updateResult = await conn.execute(
        `UPDATE system_settings
         SET setting_value = :value, setting_type = :type, updated_at = NOW()
         WHERE setting_key = :key`,
        { value: stringValue, type, key }
      );

      if ((updateResult.rowsAffected || 0) === 0) {
        await conn.execute(
          `INSERT INTO system_settings (setting_key, setting_value, setting_type)
           VALUES (:key, :value, :type)`,
          { key, value: stringValue, type }
        );
      }
    }

    await conn.commit();
    // System settings affect every device's effective thresholds.
    invalidateThresholdsCache();
    console.log(`[Settings] Saved ${Object.keys(settings).length} key(s)`);
    res.json({ success: true, settings });
  } catch (e) {
    try { await conn.rollback(); } catch (_) {}
    console.error('PUT /api/settings error:', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    try { await conn.close(); } catch (_) {}
  }
});

// ============================================================================
// PAGE CONTENT API (admin visual page editor)
// ============================================================================
// Stores the frontend's <Editable> overrides so an admin's design edits are
// global. READ is available to every authenticated user (the overrides must
// render for everyone); WRITE is gated to settings.write (admins).

// GET current page-content overrides — returns {} when none set.
app.get('/api/page-content', authenticate, async (_, res) => {
  try {
    const overrides = await getPageContent();
    res.json(overrides);
  } catch (e) {
    console.error('GET /api/page-content error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// PUT (replace) page-content overrides. Body: { overrides: { ... } }.
app.put('/api/page-content', authenticate, requirePermission('settings.write'), async (req, res) => {
  const { overrides } = req.body;
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) {
    return res.status(400).json({ error: 'overrides object required' });
  }
  try {
    const ok = await savePageContent(overrides, req.user?.id ?? null);
    if (!ok) return res.status(500).json({ error: 'Failed to save page content' });
    console.log(`[PageContent] Saved ${Object.keys(overrides).length} override(s)`);
    res.json({ success: true, overrides });
  } catch (e) {
    console.error('PUT /api/page-content error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Visual page builder (page_layouts) ────────────────────────────────────
// Full element-tree layouts (Wix/Webflow-style). GET is readable by any
// authenticated user so the live page renders for everyone; PUT requires
// page.edit so only builders can change a layout. The tree is stored/returned
// verbatim — all tree logic lives in the frontend's src/lib/pageSchema.js.
app.get('/api/page-layouts/:pageKey', authenticate, async (req, res) => {
  const pageKey = String(req.params.pageKey || '').slice(0, 64);
  if (!pageKey) return res.status(400).json({ error: 'pageKey required' });
  try {
    const layout = await getPageLayout(pageKey);
    res.json({ pageKey, layout: layout ?? null });
  } catch (e) {
    console.error('GET /api/page-layouts error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/page-layouts/:pageKey', authenticate, requirePermission('page.edit'), async (req, res) => {
  const pageKey = String(req.params.pageKey || '').slice(0, 64);
  if (!pageKey) return res.status(400).json({ error: 'pageKey required' });
  const { layout } = req.body || {};
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) {
    return res.status(400).json({ error: 'layout tree object required' });
  }
  // Minimal shape guard: a layout must be a single root element with an id/type.
  if (!layout.id || !layout.type) {
    return res.status(400).json({ error: 'layout must be a root element with id and type' });
  }
  try {
    const ok = await savePageLayout(pageKey, layout, req.user?.id ?? null);
    if (!ok) return res.status(500).json({ error: 'Failed to save layout' });
    res.json({ success: true, pageKey });
  } catch (e) {
    console.error('PUT /api/page-layouts error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Dashboard widget builder ─────────────────────────────────────────────
// Structural drag-and-drop widgets (add/remove/rearrange/resize), distinct
// from page-content above which only overrides text/style on existing
// elements. See dashboard_widgets in docs/database.md.

app.get('/api/dashboard-widgets', authenticate, async (req, res) => {
  const pageKey = String(req.query.page_key || 'dashboard');
  try {
    const rows = await query(
      `SELECT widget_id, page_key, widget_type, title, config, grid_x, grid_y, grid_w, grid_h, sort_order
         FROM dashboard_widgets
        WHERE page_key = :pageKey
        ORDER BY sort_order, widget_id`,
      { pageKey }
    );
    res.json(rows);
  } catch (e) {
    console.error('GET /api/dashboard-widgets error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/dashboard-widgets', authenticate, requirePermission('dashboard.edit'), async (req, res) => {
  const { page_key, widget_type, title, config, grid_x, grid_y, grid_w, grid_h, sort_order } = req.body;
  const widgetType = String(widget_type || '').trim();
  if (!widgetType) return res.status(400).json({ error: 'widget_type is required' });
  try {
    const result = await execute(
      `INSERT INTO dashboard_widgets
         (page_key, widget_type, title, config, grid_x, grid_y, grid_w, grid_h, sort_order, created_by, updated_by)
       VALUES
         (:page_key, :widget_type, :title, :config, :grid_x, :grid_y, :grid_w, :grid_h, :sort_order, :userId, :userId)
       RETURNING widget_id`,
      {
        page_key: page_key ? String(page_key) : 'dashboard',
        widget_type: widgetType,
        title: title ?? null,
        config: config ?? {},
        grid_x: Number.isFinite(Number(grid_x)) ? Number(grid_x) : 0,
        grid_y: Number.isFinite(Number(grid_y)) ? Number(grid_y) : 0,
        grid_w: Number.isFinite(Number(grid_w)) ? Number(grid_w) : 4,
        grid_h: Number.isFinite(Number(grid_h)) ? Number(grid_h) : 4,
        sort_order: Number.isFinite(Number(sort_order)) ? Number(sort_order) : 0,
        userId: req.user?.id ?? null,
      }
    );
    res.status(201).json({ success: true, widget_id: result.rows?.[0]?.WIDGET_ID ?? null });
  } catch (e) {
    console.error('POST /api/dashboard-widgets error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// Batch position/size update after a drag or resize — react-grid-layout emits
// the full layout array on every drag-stop/resize-stop, so this applies all
// changed widgets in a single transaction rather than one request per widget.
app.put('/api/dashboard-widgets/reorder', authenticate, requirePermission('dashboard.edit'), async (req, res) => {
  const layout = Array.isArray(req.body?.layout) ? req.body.layout : null;
  if (!layout) return res.status(400).json({ error: 'layout array is required' });
  const conn = await getConnection();
  if (!conn) return res.status(500).json({ error: 'DB unavailable' });
  try {
    for (const item of layout) {
      const widgetId = parseInt(item.widget_id);
      if (!Number.isInteger(widgetId)) continue;
      await conn.execute(
        `UPDATE dashboard_widgets
            SET grid_x = :grid_x, grid_y = :grid_y, grid_w = :grid_w, grid_h = :grid_h,
                sort_order = :sort_order, updated_at = NOW()
          WHERE widget_id = :widgetId`,
        {
          grid_x: Number(item.grid_x) || 0,
          grid_y: Number(item.grid_y) || 0,
          grid_w: Number(item.grid_w) || 1,
          grid_h: Number(item.grid_h) || 1,
          sort_order: Number.isFinite(Number(item.sort_order)) ? Number(item.sort_order) : 0,
          widgetId,
        },
        { autoCommit: false }
      );
    }
    await conn.commit();
    res.json({ success: true, updated: layout.length });
  } catch (e) {
    await conn.rollback().catch(() => {});
    console.error('PUT /api/dashboard-widgets/reorder error:', e.message);
    res.status(500).json({ error: e.message });
  } finally {
    await conn.close().catch(() => {});
  }
});

app.put('/api/dashboard-widgets/:widgetId', authenticate, requirePermission('dashboard.edit'), async (req, res) => {
  const widgetId = parseInt(req.params.widgetId);
  if (!Number.isInteger(widgetId) || widgetId <= 0) return res.status(400).json({ error: 'Invalid widget id' });
  const { title, config, grid_x, grid_y, grid_w, grid_h, sort_order } = req.body;
  // Partial update: only touch fields present in the request.
  const updates = ['updated_at = NOW()', 'updated_by = :userId'];
  const bindsObj = { widgetId, userId: req.user?.id ?? null };

  if (title !== undefined) { updates.push('title = :title'); bindsObj.title = title === '' ? null : title; }
  if (config !== undefined) { updates.push('config = :config'); bindsObj.config = config ?? {}; }
  if (grid_x !== undefined) { updates.push('grid_x = :grid_x'); bindsObj.grid_x = Number(grid_x) || 0; }
  if (grid_y !== undefined) { updates.push('grid_y = :grid_y'); bindsObj.grid_y = Number(grid_y) || 0; }
  if (grid_w !== undefined) { updates.push('grid_w = :grid_w'); bindsObj.grid_w = Number(grid_w) || 1; }
  if (grid_h !== undefined) { updates.push('grid_h = :grid_h'); bindsObj.grid_h = Number(grid_h) || 1; }
  if (sort_order !== undefined) { updates.push('sort_order = :sort_order'); bindsObj.sort_order = Number(sort_order) || 0; }

  try {
    const result = await execute(
      `UPDATE dashboard_widgets SET ${updates.join(', ')} WHERE widget_id = :widgetId`,
      bindsObj
    );
    if ((result.rowsAffected || 0) === 0) return res.status(404).json({ error: 'Widget not found' });
    res.json({ success: true, updated: widgetId });
  } catch (e) {
    console.error('PUT /api/dashboard-widgets/:widgetId error:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/dashboard-widgets/:widgetId', authenticate, requirePermission('dashboard.edit'), async (req, res) => {
  const widgetId = parseInt(req.params.widgetId);
  if (!Number.isInteger(widgetId) || widgetId <= 0) return res.status(400).json({ error: 'Invalid widget id' });
  try {
    const result = await execute(`DELETE FROM dashboard_widgets WHERE widget_id = :widgetId`, { widgetId });
    if ((result.rowsAffected || 0) === 0) return res.status(404).json({ error: 'Widget not found' });
    res.json({ success: true, deleted: widgetId });
  } catch (e) {
    console.error('DELETE /api/dashboard-widgets/:widgetId error:', e.message);
    res.status(500).json({ error: e.message });
  }
});


// ── Startup ───────────────────────────────────────────────────────────────
// Auto-creates the alarm_acknowledgments table and the handful of columns it
// and the projects/devices tables depend on, if they don't exist yet — safe to
// call on every startup. On a DB created from migrations/postgres/001_init.sql
// these are all already present, so every statement here is a no-op.
async function ensureAckTable() {
  const conn = await getConnection();
  if (!conn) return;
  try {
    await conn.execute(`ALTER TABLE device_actions ALTER COLUMN action_type TYPE VARCHAR(50)`);
    // Link column: which Datakom Rainbow device (did) a device maps to. Nullable;
    // only set for brand=Datakom devices.
    await conn.execute(`ALTER TABLE devices ADD COLUMN IF NOT EXISTS datakom_did INTEGER`);
    // Project connection profile: brand_id (which brand the project is for) and
    // method ('cloud' = Datakom Rainbow, 'ip' = Modbus TCP) — this is what makes
    // the projects API (GET /api/projects joins p.brand_id) work.
    await conn.execute(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS brand_id INTEGER`);
    await conn.execute(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS method VARCHAR(10) DEFAULT 'ip'`);
    await conn.execute(`
      CREATE TABLE IF NOT EXISTS alarm_acknowledgments (
        ack_id          INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        action_id       INTEGER NOT NULL,
        device_id       INTEGER NOT NULL,
        acknowledged_by INTEGER,
        acknowledged_at TIMESTAMP NOT NULL DEFAULT NOW(),
        CONSTRAINT fk_ack_device FOREIGN KEY (device_id)
          REFERENCES devices(device_id) ON DELETE CASCADE
      )
    `);
    await conn.execute(`CREATE INDEX IF NOT EXISTS ix_ack_action ON alarm_acknowledgments(action_id)`);
    console.log('[DB] alarm_acknowledgments table ready');
  } catch (e) {
    console.warn('[DB] ensureAckTable warning:', e.message);
  } finally {
    await conn.close().catch(() => {});
  }
}

// ── Hosted frontend ─────────────────────────────────────────────────────────
// Serve the built React app from deploy/www so one port (one tunnel/domain)
// carries the whole product: `npm run build` in the frontend repo, then copy
// dist/* into deploy/www. When that folder is absent (normal development —
// frontend runs on Vite :5173) this block is a no-op.
{
  const path = require('path');
  const fs = require('fs');
  const FRONTEND_DIR = process.env.FRONTEND_DIR || path.join(__dirname, 'deploy', 'www');
  const FRONTEND_INDEX = path.join(FRONTEND_DIR, 'index.html');
  if (fs.existsSync(FRONTEND_INDEX)) {
    app.use(express.static(FRONTEND_DIR));
    // SPA fallback: any unknown non-API GET renders the app shell so client-
    // side routes (/fuel-levels, /alarms, …) survive a refresh. Registered
    // after every API route, so real endpoints always win.
    app.use((req, res, next) => {
      if (req.method !== 'GET') return next();
      if (req.path.startsWith('/api/') || req.path.startsWith('/ws/')) return next();
      res.sendFile(FRONTEND_INDEX);
    });
    console.log(`[Startup] Serving frontend from ${FRONTEND_DIR}`);
  }
}

(async () => {
  // Refuse to start if another backend instance is already running on this port.
  // Two instances would fight over the single-session Datakom cloud connection
  // (see single-instance.js), so fail fast with a clear message instead.
  const lock = singleInstance.acquire(PORT);
  if (!lock.ok) {
    console.error(
      `[Startup] Another backend instance is already running on port ${PORT} ` +
      `(PID ${lock.holderPid ?? 'unknown'}). Refusing to start a second instance — ` +
      `two would kick each other off the single-session Datakom cloud connection. ` +
      `Stop the running instance first, then retry.`
    );
    process.exit(1);
  }
  // Release the lock on exit so a clean shutdown lets the next start proceed.
  process.on('exit', () => singleInstance.release(PORT));

  // Initialise the DB connection pool before accepting requests.
  // If the DB is unreachable at startup the server still starts —
  // the pool will retry automatically on first getConnection() call.
  const poolOk = await initPool();
  if (!poolOk) {
    console.warn('[Startup] DB pool not ready — server will retry on first request');
  } else {
    // Auto-create the alarm_acknowledgments table + sequence if they don't exist.
    await ensureAckTable();
    // Auto-create the dedicated alarms table + sequence (source of truth for
    // the Active Alarms panel) if they don't exist yet.
    await ensureAlarmsTable();
    // Auto-create the device_snoozes table, then seed the in-memory cache so
    // snoozes set before the last restart are still honoured.
    await ensureSnoozeTable();
    // Custom names for Datakom cloud nodes (renamed locally, cloud untouched).
    await ensureDatakomNodeNamesTable();
    // Local grouping of Datakom cloud nodes into container folders.
    await ensureDatakomNodeContainersTable();
    // Allow a project to live inside another (container/folder nesting).
    await ensureProjectParentColumn();
    // Per-device contact info (name/phone/role of the responsible person).
    await ensureDeviceContactColumns();
    // fuel_level on device_actions — captures the known fuel % alongside
    // each logged event (START/STOP/alarm), for the Events log + its export.
    await ensureDeviceActionsFuelColumn();
    // Auto-create the page_content table backing the admin visual page editor.
    await ensurePageContentTable();
    // Auto-create the dashboard_widgets table backing the drag-and-drop
    // dashboard builder.
    await ensureDashboardWidgetsTable();
    // Auto-create the editable register catalog and seed it from the manual
    // (only when empty) so the Registers page opens populated.
    await ensureRegistersTable();
    await ensureRegisterBitfieldColumns();
    await ensureRegistersSeed();
    await ensureRegistersTopUp();
    // Auto-create the page_layouts table backing the visual page builder.
    await ensurePageLayoutsTable();
    // Auto-create the system_settings + device_settings tables so the Settings
    // page persists to the DB (they used to live in the now-removed schema.sql).
    await ensureSettingsTables();
    // Seed the built-in permissions + system roles (admin/viewer/operator) so a
    // fresh DB comes up fully populated. Idempotent + non-destructive.
    await ensureRbacSeed();
    // Auto-create + seed the ui_element_catalog so the Permissions editor shows
    // the full catalog of UI elements instead of the small static fallback.
    await ensureUiElementCatalog();
    // Backfill per-element access levels (read/write/both) on existing
    // permission→element mappings, preserving today's inferred behavior.
    await ensurePermissionElementLevels();
    try {
      const snoozes = await getActiveSnoozes();
      for (const [deviceId, until] of snoozes) deviceSnoozes.set(deviceId, until);
      if (snoozes.size > 0) console.log(`[Startup] Loaded ${snoozes.size} active snooze(s) from DB`);
    } catch (e) {
      console.warn('[Startup] Could not load snoozes:', e.message);
    }
    // Auto-create the Datakom cloud→DB sync map tables (node/did anchors).
    await ensureDatakomSyncTables();
    // Seed the did→device_id cache so Rainbow connections resolve immediately.
    await refreshDidMap();
    // Apply the persisted runtime enable/disable override for the Datakom
    // adapter (set from the Datakom connection control page) BEFORE startAll.
    try {
      const dkEnabled = await getSystemSetting('DK_ADAPTER_ENABLED');
      if (dkEnabled != null) {
        const adapter = brandAdapters.getAdapter('datakom');
        adapter?.setEnabled?.(dkEnabled === '1');
        console.log(`[Startup] Datakom adapter runtime override: ${dkEnabled === '1' ? 'enabled' : 'disabled'}`);
      }
    } catch (e) {
      console.warn('[Startup] Could not read DK_ADAPTER_ENABLED:', e.message);
    }
  }

  const server = app.listen(PORT, () => {
    console.log(`[Startup] Server listening on port ${PORT}`);
  });

  // Attach the browser-facing live telemetry stream (/ws/telemetry) so the
  // frontend can subscribe to real-time fuel/alarm/GPS updates instead of polling.
  telemetryWs.attach(server);

  // Drive the live telemetry stream: read every connected device on a timer and
  // push fresh frames to WebSocket subscribers. Self-gates when no browser is
  // listening, so it costs nothing until someone opens a live page.
  const _telemetryLoop = setInterval(telemetryPollTick, TELEMETRY_POLL_MS);
  _telemetryLoop.unref?.();  // don't keep the process alive just for this timer
  console.log(`[TelemetryWS] Live poll loop every ${TELEMETRY_POLL_MS}ms (set TELEMETRY_POLL_MS to tune)`);

  // Evaluate Datakom cloud alarms independently of WebSocket viewers, so
  // cloud-only devices raise alarms whether or not a browser is watching.
  const _cloudLoop = setInterval(cloudDevicesTick, CLOUD_TICK_MS);
  _cloudLoop.unref?.();
  console.log(`[Cloud] Alarm evaluation loop every ${CLOUD_TICK_MS}ms`);

  // Start per-brand read-only data sources (e.g. Datakom Rainbow). Each adapter
  // self-gates on its own env config, so this is a no-op unless a brand's
  // credentials are set (DK_ENABLED/DK_USER/DK_PASS for Datakom).
  brandAdapters.startAll();

  // Datakom cloud→DB sync loop: waits for the adapter to be ready, then
  // imports new cloud nodes/devices as real DB rows on a cadence (DK_SYNC_MS,
  // default 10 min). Creates-only — user renames/moves/deletes are respected.
  datakomSync.configure({ refreshDidMap });
  datakomSync.startSyncLoop();

  // ── Graceful shutdown ─────────────────────────────────────────────────
  async function shutdown(signal) {
    console.log(`\n[Shutdown] ${signal} received — closing gracefully…`);
    server.close(async () => {
      await closeAll().catch(() => {});   // close every Modbus device hub
      await closePool();
      singleInstance.release(PORT);       // free the lock for the next start
      console.log('[Shutdown] Done.');
      process.exit(0);
    });
    // Force-exit after 15 s if something hangs
    setTimeout(() => { console.error('[Shutdown] Timeout — force exit'); process.exit(1); }, 15000);
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT',  () => shutdown('SIGINT'));

  // Last-resort safety net: log the full error before Node's default handler
  // takes over. Without these, an error thrown outside an Express route
  // handler (e.g. inside a setInterval callback or an unawaited promise)
  // crashes the process with no context in the logs.
  process.on('uncaughtException', (err) => {
    console.error('[FATAL] Uncaught exception:', err);
    shutdown('uncaughtException');
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[FATAL] Unhandled promise rejection:', reason);
  });
})();
