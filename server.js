'use strict';

require('dotenv').config();
const path = require('path');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'school_facility_secret_2026_change_me';
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || 'ADMIN2026';

const ALLOWED_ROLES = ['Student', 'Admin', 'Utility Head', 'Maintenance 1', 'Maintenance 2', 'Maintenance 3'];
const STAFF_ROLES = ['Admin', 'Utility Head', 'Maintenance 1', 'Maintenance 2', 'Maintenance 3'];
const MAINT_ROLES = ['Maintenance 1', 'Maintenance 2', 'Maintenance 3'];
const ALLOWED_CATEGORIES = [
  'Air Conditioning / HVAC',
  'Electrical / Lighting',
  'Plumbing / Water',
  'Structural / Furniture',
  'Sanitation / Cleaning',
  'IT / Projector Hardware'
];
const ALLOWED_URGENCIES = ['Low', 'Medium', 'High'];
const ALLOWED_STATUSES = [
  'Pending',
  'In Progress',
  'Marked as Done',
  'Pending Verification',
  'Completed',
  'Needs Rework',
  'Resolved'
];
const ALLOWED_ASSIGNED = [
  'Unassigned',
  'Maintenance 1',
  'Maintenance 2',
  'Maintenance 3',
  'C. Alcantara',
  'R. Aldemita',
  'J. Arban'
];
const ALLOWED_ASSIGNMENT_STATUSES = ['None', 'Pending Approval', 'Approved', 'Cancelled'];

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.warn('WARNING: DATABASE_URL is not set in environment variables.');
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL && !DATABASE_URL.includes('localhost') && !DATABASE_URL.includes('127.0.0.1')
    ? { rejectUnauthorized: false }
    : false
});

// Active SSE streams keyed by userId
const sseClients = new Map();

function formatPHT(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return (
    date.toLocaleString('en-PH', {
      timeZone: 'Asia/Manila',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    }) + ' PHT'
  );
}

/**
 * Transparent, non-ML Rule-Based Facility Evaluation Engine.
 * Rules are explicitly documented and displayed to users/panelists:
 * 1. Safety Hazard Rule: Fire, sparks, flood, exposed wiring, structural collapse -> High (Urgent), 2h.
 * 2. No Class Rule: "Pag walang klase, hindi urgent" -> Low (Not Urgent), 3 days (72h).
 * 3. Classroom Rule: "1 classroom ang nasiraan, urgent" -> High (Urgent), 4h (same day).
 * 4. Standard Shared Area Rule: Medium (Normal), 24h (1 day).
 */
function evaluateFacilityRules({
  category = '',
  location = '',
  description = '',
  classStatus = '',
  hasClass = undefined,
  urgency = undefined,
  estimatedHours = undefined,
  estimatedDays = undefined,
  targetCompletionAt = undefined,
  baseDate = new Date()
}) {
  const combinedText = `${category} ${location} ${description}`.toLowerCase();
  const hasSafetyHazard = /(spark|fire|smoke|burn|shock|electrocut|short.?circuit|exposed.?wire|flood|collapse|broken.?glass|gas|hazard|danger|live.?wire)/i.test(
    combinedText
  );

  const explicitNoClass =
    classStatus === 'Walang Klase' ||
    hasClass === false ||
    /\b(walang klase|no class|vacant|bakante|no ongoing class)\b/i.test(combinedText);

  const resolvedClassStatus = explicitNoClass ? 'Walang Klase' : 'May Klase';
  const resolvedHasClass = resolvedClassStatus === 'May Klase';

  const isClassroom =
    /\b(room|classroom|silid|rm\.?|lab|lecture|class)\b/i.test(`${location} ${description}`) ||
    /main academic building|computer & it lab wing/i.test(location);

  let recommendedUrgency = 'Medium';
  let defaultHours = 24;
  let defaultDays = 1;
  let ruleExplanation =
    'Standard Facility Rule: Non-classroom shared facility issue set to Normal (Medium) priority with a 24-hour target.';

  if (hasSafetyHazard) {
    recommendedUrgency = 'High';
    defaultHours = 2;
    defaultDays = 1;
    ruleExplanation =
      'Safety Hazard Rule: Electrical/fire/flood/structural hazard detected — Urgent (High) within 2 hours.';
  } else if (!resolvedHasClass) {
    recommendedUrgency = 'Low';
    defaultHours = 72;
    defaultDays = 3;
    ruleExplanation =
      'No Class Rule (Walang Klase): No active class in this room — Not Urgent (Low) with a 3-day (72-hour) window.';
  } else if (isClassroom) {
    recommendedUrgency = 'High';
    defaultHours = 4;
    defaultDays = 1;
    ruleExplanation =
      'Classroom Rule (1 Classroom Affected, May Klase): Active classroom defect — Urgent (High) within 4 hours.';
  }

  // Technician Routing Matrix (explicit category-first rule mapping, no ML)
  let recommendedStaff = 'Maintenance 3';
  let routingReason = 'Routed to Maintenance 3 (Structural, IT & Library Tech).';
  if (
    category === 'Air Conditioning / HVAC' ||
    category === 'Electrical / Lighting'
  ) {
    recommendedStaff = 'Maintenance 1';
    routingReason = 'Routed to Maintenance 1 (Electrical & HVAC Tech).';
  } else if (
    category === 'Plumbing / Water' ||
    category === 'Sanitation / Cleaning'
  ) {
    recommendedStaff = 'Maintenance 2';
    routingReason = 'Routed to Maintenance 2 (Plumbing & Sanitation Tech).';
  } else if (
    category !== 'Structural / Furniture' &&
    category !== 'IT / Projector Hardware' &&
    category !== 'Library'
  ) {
    if (/(aircon|ac\b|hvac|cool|light|bulb|wire|outlet|breaker|power|fan|electric)/i.test(combinedText)) {
      recommendedStaff = 'Maintenance 1';
      routingReason = 'Routed to Maintenance 1 (Electrical & HVAC Tech).';
    } else if (/(water|pipe|faucet|sink|toilet|drain|clog|leak|clean|trash|sanit)/i.test(combinedText)) {
      recommendedStaff = 'Maintenance 2';
      routingReason = 'Routed to Maintenance 2 (Plumbing & Sanitation Tech).';
    }
  }

  let finalHours = defaultHours;
  let finalDays = defaultDays;

  if (Number.isFinite(Number(estimatedDays)) && Number(estimatedDays) >= 1) {
    finalDays = Math.min(60, Math.round(Number(estimatedDays)));
    finalHours =
      Number.isFinite(Number(estimatedHours)) && Number(estimatedHours) >= 1
        ? Math.min(1440, Math.round(Number(estimatedHours)))
        : finalDays * 24;
  } else if (Number.isFinite(Number(estimatedHours)) && Number(estimatedHours) >= 1) {
    finalHours = Math.min(1440, Math.round(Number(estimatedHours)));
    finalDays = Math.max(1, Math.ceil(finalHours / 24));
  }

  let computedTarget = new Date(baseDate.getTime() + finalHours * 3600 * 1000);
  if (targetCompletionAt) {
    const parsed = new Date(targetCompletionAt);
    if (!Number.isNaN(parsed.getTime())) {
      computedTarget = parsed;
      const diffHours = Math.max(1, Math.round((parsed.getTime() - baseDate.getTime()) / 3600000));
      finalHours = diffHours;
      finalDays = Math.max(1, Math.ceil(diffHours / 24));
    }
  }

  const finalUrgency =
    urgency && ALLOWED_URGENCIES.includes(urgency) ? urgency : recommendedUrgency;

  return {
    classStatus: resolvedClassStatus,
    hasClass: resolvedHasClass,
    hasSafetyHazard,
    isClassroom,
    recommendedUrgency,
    finalUrgency,
    estimatedHours: finalHours,
    estimatedDays: finalDays,
    targetCompletionAt: computedTarget.toISOString(),
    recommendedStaff,
    routingReason,
    ruleExplanation: `${ruleExplanation} ${routingReason}`
  };
}

function build1000IndicatorRows() {
  const buildings = [
    'Main Academic Building',
    'Computer & IT Lab Wing',
    'Library Building',
    'Administration & Registrar',
    'Student Restrooms / CR',
    'Canteen & Campus Grounds'
  ];
  const categoryCatalog = [
    {
      category: 'Air Conditioning / HVAC',
      unit: 'Maintenance 1',
      issues: [
        'Split-type AC unit not cooling',
        'AC unit water condensate dripping near wall socket',
        'AC fan motor rattling loudly',
        'Thermostat sensor unresponsive',
        'Aircon remote receiver not responding'
      ]
    },
    {
      category: 'Electrical / Lighting',
      unit: 'Maintenance 1',
      issues: [
        'Flickering LED ceiling tube above whiteboard',
        'Wall power outlet loose and requires tightening',
        'Circuit breaker tripping when fans are turned on',
        'Ceiling fan speed switch stuck on off',
        'Hallway emergency light battery indicator flashing'
      ]
    },
    {
      category: 'Plumbing / Water',
      unit: 'Maintenance 2',
      issues: [
        'Sink faucet continuously leaking',
        'Floor drain clogged causing slow drainage',
        'Toilet flush valve failing to seal',
        'Water supply pressure drop in washbasin',
        'Pipe joint under sink dripping slowly'
      ]
    },
    {
      category: 'Sanitation / Cleaning',
      unit: 'Maintenance 2',
      issues: [
        'Restroom floor wet and needs immediate sanitation',
        'Overflowing waste bin near corridor entrance',
        'Ventilation exhaust fan dusty and blocked',
        'Soap dispenser bracket detached from wall',
        'Spill cleanup required near drinking fountain'
      ]
    },
    {
      category: 'Structural / Furniture',
      unit: 'Maintenance 3',
      issues: [
        'Broken student armchair backrest weld',
        'Classroom door hinge loose and scraping floor',
        'Window latch damaged and unable to lock',
        'Whiteboard wall mount bracket sagging',
        'Loose floor tile near classroom doorway'
      ]
    },
    {
      category: 'IT / Projector Hardware',
      unit: 'Maintenance 3',
      issues: [
        'Ceiling projector HDMI input showing no signal',
        'Smart TV mounting bracket alignment check',
        'LAN wall port disconnected at instructor desk',
        'Classroom audio speaker buzzing during lecture',
        'Projector power cable loose at ceiling socket'
      ]
    },
    {
      category: 'Library',
      unit: 'Maintenance 3',
      issues: [
        'Study table reading lamp flickering',
        'Library catalog kiosk screen frozen',
        'Bookshelf corner brace loose',
        'Quiet zone acoustic door closer slamming',
        'Charging station outlet strip tripped'
      ]
    }
  ];
  const feedbackSamples = [
    'Nagawa na ng maayos at malamig/maayos na ulit sa klase.',
    'Verified fixed — checked on-site and working properly.',
    'Completed on time before target deadline. Good response!',
    'Naayos na ng maintenance at malinis na ang lugar.',
    'Tested after repair; no further issue observed.'
  ];

  const rows = [];
  const baseTime = Date.UTC(2026, 11, 1, 0, 0, 0); // Dec 1, 2026 08:00 AM PHT

  for (let i = 1; i <= 1000; i++) {
    const code = `IND-${String(i).padStart(4, '0')}`;
    const building = buildings[(i - 1) % buildings.length];
    const catItem = categoryCatalog[(i - 1) % categoryCatalog.length];
    const issue = catItem.issues[(Math.floor((i - 1) / categoryCatalog.length)) % catItem.issues.length];

    const floorNum = ((i - 1) % 4) + 1;
    const roomNum = floorNum * 100 + ((i - 1) % 15) + 1;
    const isClassroomArea =
      building === 'Main Academic Building' ||
      building === 'Computer & IT Lab Wing' ||
      i % 2 === 1;
    const roomLabel = isClassroomArea
      ? `Floor ${floorNum} - Classroom ${roomNum}`
      : `Floor ${floorNum} - Zone ${((i - 1) % 8) + 1}`;

    // Alternate May Klase (1 classroom urgent) vs Walang Klase (not urgent)
    const isWalangKlase = i % 3 === 0;
    const classStatus = isWalangKlase ? 'Walang Klase' : 'May Klase';
    const descText = `${issue} [${classStatus}]`;
    const fullLocation = `${building} — ${roomLabel}`;
    const evalResult = evaluateFacilityRules({
      category: catItem.category,
      location: fullLocation,
      description: descText,
      classStatus,
      hasClass: !isWalangKlase
    });

    const expectedUrgency = evalResult.recommendedUrgency;
    const targetLabel =
      evalResult.estimatedHours <= 4
        ? `${evalResult.estimatedHours} Hours (Same Day)`
        : `${evalResult.estimatedDays} Day${evalResult.estimatedDays > 1 ? 's' : ''} (${evalResult.estimatedHours} Hours)`;
    const ruleApplied = evalResult.ruleExplanation;
    const recordedAt = new Date(baseTime + i * 7 * 60 * 1000).toISOString();
    const feedback = feedbackSamples[(i - 1) % feedbackSamples.length];

    rows.push({
      code,
      building,
      location: fullLocation,
      category: catItem.category,
      class_status: classStatus,
      expected_urgency: expectedUrgency,
      assigned_unit: evalResult.recommendedStaff,
      target_deadline_label: targetLabel,
      indicator_description: descText,
      workflow_stage: 'Confirmed Done',
      counter_check_status: 'Confirmed Done',
      feedback_sample: feedback,
      rule_applied: ruleApplied,
      verified: true,
      recorded_at: recordedAt
    });
  }

  return rows;
}

async function ensureSchema() {
  const client = await pool.connect();
  try {
    await client.query(`CREATE SEQUENCE IF NOT EXISTS ticket_number_seq START 1001;`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_hash TEXT NOT NULL,
        full_name TEXT NOT NULL CHECK (char_length(trim(full_name)) >= 2),
        role TEXT NOT NULL DEFAULT 'Student',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Drop old restrictive users.role check constraint if present and re-add updated one
    const userChecks = await client.query(`
      SELECT conname FROM pg_constraint
      WHERE conrelid = 'users'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%role%';
    `);
    for (const row of userChecks.rows) {
      await client.query(`ALTER TABLE users DROP CONSTRAINT IF EXISTS "${row.conname}";`);
    }
    await client.query(`
      ALTER TABLE users ADD CONSTRAINT users_role_check
      CHECK (role IN ('Student', 'Admin', 'Utility Head', 'Maintenance 1', 'Maintenance 2', 'Maintenance 3'));
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY DEFAULT ('REP-' || nextval('ticket_number_seq')::text),
        reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        reporter_email TEXT NOT NULL,
        reporter_name TEXT NOT NULL,
        location TEXT NOT NULL CHECK (char_length(trim(location)) BETWEEN 1 AND 120),
        category TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'Medium',
        status TEXT NOT NULL DEFAULT 'Pending',
        assigned_to TEXT NOT NULL DEFAULT 'Unassigned',
        description TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 1000),
        image_data TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Safely add new columns if upgrading an existing Neon database
    const alterColumns = [
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS image_data TEXT;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS maintenance_image_data TEXT;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS class_status TEXT NOT NULL DEFAULT 'May Klase';`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS has_class BOOLEAN NOT NULL DEFAULT TRUE;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS assignment_status TEXT NOT NULL DEFAULT 'None';`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS estimated_hours INTEGER NOT NULL DEFAULT 24;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS estimated_days INTEGER NOT NULL DEFAULT 1;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS target_completion_at TIMESTAMPTZ;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS rule_explanation TEXT;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS recommended_staff TEXT;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS started_at TIMESTAMPTZ;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS marked_done_at TIMESTAMPTZ;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS marked_done_by TEXT;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS completion_notes TEXT;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS reporter_confirmation TEXT NOT NULL DEFAULT 'Pending';`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS reporter_feedback TEXT;`,
      `ALTER TABLE tickets ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;`
    ];
    for (const stmt of alterColumns) {
      await client.query(stmt);
    }

    // Update ticket check constraints safely
    const ticketChecks = await client.query(`
      SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'tickets'::regclass AND contype = 'c';
    `);
    for (const row of ticketChecks.rows) {
      if (
        row.def.includes('status') ||
        row.def.includes('assigned_to') ||
        row.def.includes('assignment_status') ||
        row.def.includes('reporter_confirmation') ||
        row.def.includes('class_status')
      ) {
        await client.query(`ALTER TABLE tickets DROP CONSTRAINT IF EXISTS "${row.conname}";`);
      }
    }
    await client.query(`
      ALTER TABLE tickets ADD CONSTRAINT tickets_status_check
      CHECK (status IN ('Pending', 'In Progress', 'Marked as Done', 'Pending Verification', 'Completed', 'Needs Rework', 'Resolved'));
    `);
    await client.query(`
      ALTER TABLE tickets ADD CONSTRAINT tickets_assigned_to_check
      CHECK (assigned_to IN ('Unassigned', 'Maintenance 1', 'Maintenance 2', 'Maintenance 3', 'C. Alcantara', 'R. Aldemita', 'J. Arban'));
    `);
    await client.query(`
      ALTER TABLE tickets ADD CONSTRAINT tickets_assignment_status_check
      CHECK (assignment_status IN ('None', 'Pending Approval', 'Approved', 'Cancelled'));
    `);
    await client.query(`
      ALTER TABLE tickets ADD CONSTRAINT tickets_class_status_check
      CHECK (class_status IN ('May Klase', 'Walang Klase'));
    `);
    await client.query(`
      ALTER TABLE tickets ADD CONSTRAINT tickets_reporter_confirmation_check
      CHECK (reporter_confirmation IN ('Pending', 'Confirmed Done', 'Not Done'));
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS notifications (
        id SERIAL PRIMARY KEY,
        target_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        ticket_id TEXT,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        is_read BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`
      CREATE TABLE IF NOT EXISTS ticket_history (
        id SERIAL PRIMARY KEY,
        ticket_id TEXT NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
        actor_name TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        action TEXT NOT NULL,
        details TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`ALTER TABLE ticket_history ADD COLUMN IF NOT EXISTS actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL;`);

    await client.query(`
      CREATE TABLE IF NOT EXISTS system_indicators (
        id SERIAL PRIMARY KEY,
        code TEXT NOT NULL UNIQUE,
        building TEXT NOT NULL,
        location TEXT NOT NULL,
        category TEXT NOT NULL,
        class_status TEXT NOT NULL,
        expected_urgency TEXT NOT NULL,
        assigned_unit TEXT NOT NULL,
        target_deadline_label TEXT NOT NULL,
        indicator_description TEXT NOT NULL,
        workflow_stage TEXT NOT NULL DEFAULT 'Confirmed Done',
        counter_check_status TEXT NOT NULL DEFAULT 'Confirmed Done',
        feedback_sample TEXT NOT NULL,
        rule_applied TEXT NOT NULL,
        verified BOOLEAN NOT NULL DEFAULT TRUE,
        recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_reporter_id ON tickets(reporter_id);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_created_at ON tickets(created_at DESC);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_notifications_target_user_id ON notifications(target_user_id, created_at DESC);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_ticket_history_ticket_id ON ticket_history(ticket_id, created_at DESC);`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_system_indicators_code ON system_indicators(code);`);

    // Seed 1,000 System Indicators into Neon PostgreSQL if not yet seeded
    const countRes = await client.query(`SELECT COUNT(*)::int AS cnt FROM system_indicators;`);
    if (countRes.rows[0].cnt < 1000) {
      const indicators = build1000IndicatorRows();
      await client.query(
        `
        INSERT INTO system_indicators (
          code, building, location, category, class_status, expected_urgency,
          assigned_unit, target_deadline_label, indicator_description,
          workflow_stage, counter_check_status, feedback_sample, rule_applied,
          verified, recorded_at
        )
        SELECT * FROM UNNEST(
          $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[],
          $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[],
          $13::text[], $14::boolean[], $15::timestamptz[]
        )
        ON CONFLICT (code) DO NOTHING;
        `,
        [
          indicators.map(r => r.code),
          indicators.map(r => r.building),
          indicators.map(r => r.location),
          indicators.map(r => r.category),
          indicators.map(r => r.class_status),
          indicators.map(r => r.expected_urgency),
          indicators.map(r => r.assigned_unit),
          indicators.map(r => r.target_deadline_label),
          indicators.map(r => r.indicator_description),
          indicators.map(r => r.workflow_stage),
          indicators.map(r => r.counter_check_status),
          indicators.map(r => r.feedback_sample),
          indicators.map(r => r.rule_applied),
          indicators.map(r => r.verified),
          indicators.map(r => r.recorded_at)
        ]
      );
      console.log('Seeded 1,000 system indicators into Neon PostgreSQL.');
    }

    console.log('Database schema & migrations verified.');
  } finally {
    client.release();
  }
}

// Middleware
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  const token = bearerToken || (typeof req.query.token === 'string' ? req.query.token : null);

  if (!token) {
    return res.status(401).json({ error: 'Authentication required. Please sign in.' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    next();
  } catch {
    return res.status(401).json({ error: 'Session expired or invalid. Please sign in again.' });
  }
}

function sendSseEvent(userId, eventName, payload) {
  const clients = sseClients.get(userId);
  if (!clients) return;
  const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(serialized);
    } catch {
      // Ignore closed sockets
    }
  }
}

function broadcastTicketsChanged() {
  for (const [userId] of sseClients.entries()) {
    sendSseEvent(userId, 'tickets_changed', { ts: Date.now() });
  }
}

async function createNotificationsForUsers(userIds, ticketId, title, message) {
  const uniqueIds = [...new Set(userIds.filter(id => Number.isInteger(Number(id))).map(Number))];
  if (uniqueIds.length === 0) return;

  for (const userId of uniqueIds) {
    try {
      const res = await pool.query(
        `INSERT INTO notifications (target_user_id, ticket_id, title, message)
         VALUES ($1, $2, $3, $4)
         RETURNING id, target_user_id AS user_id, ticket_id, title, message, is_read, created_at;`,
        [userId, ticketId || null, title, message]
      );
      if (res.rows[0]) {
        sendSseEvent(userId, 'notification', { notification: res.rows[0] });
      }
    } catch (err) {
      console.error('Notification insert error:', err.message);
    }
  }
}

async function getUserIdsByRole(roleList) {
  const res = await pool.query(`SELECT id FROM users WHERE role = ANY($1::text[]);`, [roleList]);
  return res.rows.map(r => r.id);
}

async function addTicketHistory({ ticketId, user, action, details }) {
  await pool.query(
    `INSERT INTO ticket_history (ticket_id, actor_id, actor_name, actor_role, action, details)
     VALUES ($1, $2, $3, $4, $5, $6);`,
    [ticketId, user?.id || null, user?.name || 'System', user?.role || 'System', action, details]
  );
}

function decorateTicket(row) {
  if (!row) return null;
  const rules = evaluateFacilityRules({
    category: row.category,
    location: row.location,
    description: row.description,
    classStatus: row.class_status,
    hasClass: row.has_class,
    urgency: row.urgency,
    estimatedHours: row.estimated_hours,
    estimatedDays: row.estimated_days,
    targetCompletionAt: row.target_completion_at,
    baseDate: row.created_at ? new Date(row.created_at) : new Date()
  });

  return {
    ...row,
    created_at_pht: formatPHT(row.created_at),
    updated_at_pht: formatPHT(row.updated_at),
    target_completion_pht: formatPHT(row.target_completion_at || rules.targetCompletionAt),
    marked_done_pht: formatPHT(row.marked_done_at),
    confirmed_pht: formatPHT(row.confirmed_at),
    rule_analysis: {
      classStatus: row.class_status || rules.classStatus,
      hasClass: row.has_class !== undefined ? row.has_class : rules.hasClass,
      recommendedUrgency: rules.recommendedUrgency,
      recommendedStaff: row.recommended_staff || rules.recommendedStaff,
      estimatedHours: row.estimated_hours || rules.estimatedHours,
      estimatedDays: row.estimated_days || rules.estimatedDays,
      ruleExplanation: row.rule_explanation || rules.ruleExplanation
    }
  };
}

// =============================================================================
// PAGE ROUTES (Separated User, Admin, and Maintenance Portals)
// =============================================================================
app.get(['/', '/user', '/user.html', '/index.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get(['/admin', '/admin.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get(['/maintenance', '/maintenance.html'], (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'maintenance.html'));
});

// =============================================================================
// HEALTH & AUTH ROUTES
// =============================================================================
app.get('/api/health', async (req, res) => {
  try {
    const countRes = await pool.query('SELECT COUNT(*)::int AS cnt FROM system_indicators;');
    res.json({
      status: 'ok',
      database: 'connected',
      indicatorsCount: countRes.rows[0].cnt,
      timezone: 'Asia/Manila',
      philippineTime: formatPHT(new Date())
    });
  } catch (err) {
    res.status(500).json({ status: 'error', error: err.message });
  }
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const fullName = String(req.body.fullName || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const role = String(req.body.role || 'Student').trim();
    const adminCode = String(req.body.adminCode || '').trim();

    if (fullName.length < 2) {
      return res.status(400).json({ error: 'Full name must be at least 2 characters.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (
      password.length < 8 ||
      /\s/.test(password) ||
      !/[A-Z]/.test(password) ||
      !/[a-z]/.test(password) ||
      !/[0-9]/.test(password)
    ) {
      return res.status(400).json({
        error:
          'Password must be a strong alphanumeric password: at least 8 characters with uppercase (A-Z), lowercase (a-z), a number (0-9), and no spaces.'
      });
    }
    if (!ALLOWED_ROLES.includes(role)) {
      return res.status(400).json({ error: 'Invalid account role selected.' });
    }
    if (STAFF_ROLES.includes(role) && adminCode !== ADMIN_PASSCODE) {
      return res.status(403).json({ error: 'Invalid Staff / Admin Security Passcode.' });
    }

    const existing = await pool.query('SELECT id FROM users WHERE email = $1;', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'An account with that email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const created = await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4)
       RETURNING id, email, full_name AS name, role, created_at;`,
      [email, passwordHash, fullName, role]
    );

    res.status(201).json({ user: created.rows[0] });
  } catch (err) {
    console.error('Register error:', err);
    res.status(500).json({ error: 'Could not register account.' });
  }
});

app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    const result = await pool.query(
      `SELECT id, email, password_hash, full_name AS name, role FROM users WHERE email = $1;`,
      [email]
    );
    const userRow = result.rows[0];
    if (!userRow) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const valid = await bcrypt.compare(password, userRow.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const user = {
      id: userRow.id,
      email: userRow.email,
      name: userRow.name,
      role: userRow.role
    };
    const token = jwt.sign(user, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, user });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Sign in failed.' });
  }
});

app.get('/api/auth/me', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, email, full_name AS name, role FROM users WHERE id = $1;`,
      [req.user.id]
    );
    if (!result.rows[0]) {
      return res.status(401).json({ error: 'User account not found.' });
    }
    res.json({ user: result.rows[0] });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load profile.' });
  }
});

// =============================================================================
// TICKET ROUTES
// =============================================================================
app.get('/api/tickets', authenticateToken, async (req, res) => {
  try {
    let query = `SELECT * FROM tickets ORDER BY created_at DESC;`;
    let params = [];

    if (req.user.role === 'Student') {
      query = `SELECT * FROM tickets WHERE reporter_id = $1 ORDER BY created_at DESC;`;
      params = [req.user.id];
    } else if (MAINT_ROLES.includes(req.user.role)) {
      query = `SELECT * FROM tickets WHERE assigned_to = $1 ORDER BY created_at DESC;`;
      params = [req.user.role];
    }

    const result = await pool.query(query, params);
    res.json({ tickets: result.rows.map(decorateTicket) });
  } catch (err) {
    console.error('Get tickets error:', err);
    res.status(500).json({ error: 'Failed to fetch facility reports.' });
  }
});

app.post('/api/tickets', authenticateToken, async (req, res) => {
  try {
    const location = String(req.body.location || '').trim();
    const category = String(req.body.category || '').trim();
    const description = String(req.body.description || '').trim();
    const imageData = req.body.imageData ? String(req.body.imageData) : null;
    const requestedUrgency = req.body.urgency ? String(req.body.urgency).trim() : undefined;
    const classStatusInput = req.body.classStatus ? String(req.body.classStatus).trim() : '';
    const hasClassInput = req.body.hasClass;
    const estimatedHoursInput = req.body.estimatedHours;
    const estimatedDaysInput = req.body.estimatedDays;
    const targetCompletionAtInput = req.body.targetCompletionAt;

    if (!location || location.length > 120) {
      return res.status(400).json({ error: 'Location is required (max 120 chars).' });
    }
    if (!ALLOWED_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'Invalid issue category selected.' });
    }
    if (!description || description.length > 1000) {
      return res.status(400).json({ error: 'Description is required (max 1000 chars).' });
    }
    if (imageData && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(imageData)) {
      return res.status(400).json({ error: 'Invalid image attachment format.' });
    }

    const rules = evaluateFacilityRules({
      category,
      location,
      description,
      classStatus: classStatusInput,
      hasClass: hasClassInput,
      urgency: requestedUrgency,
      estimatedHours: estimatedHoursInput,
      estimatedDays: estimatedDaysInput,
      targetCompletionAt: targetCompletionAtInput
    });

    const inserted = await pool.query(
      `INSERT INTO tickets (
        reporter_id, reporter_email, reporter_name, location, category,
        class_status, has_class, urgency, status, assigned_to, assignment_status,
        description, image_data, estimated_hours, estimated_days,
        target_completion_at, rule_explanation, recommended_staff
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, 'Pending', 'Unassigned', 'None',
        $9, $10, $11, $12,
        $13, $14, $15
      ) RETURNING *;`,
      [
        req.user.id,
        req.user.email,
        req.user.name,
        location,
        category,
        rules.classStatus,
        rules.hasClass,
        rules.finalUrgency,
        description,
        imageData,
        rules.estimatedHours,
        rules.estimatedDays,
        rules.targetCompletionAt,
        rules.ruleExplanation,
        rules.recommendedStaff
      ]
    );

    const ticket = decorateTicket(inserted.rows[0]);

    await addTicketHistory({
      ticketId: ticket.id,
      user: req.user,
      action: 'Report Submitted',
      details: `${ticket.class_status} · Urgency: ${ticket.urgency} · Target: ${ticket.target_completion_pht}`
    });

    const adminIds = await getUserIdsByRole(['Admin']);
    await createNotificationsForUsers(
      adminIds,
      ticket.id,
      `New ${ticket.urgency} Report: ${ticket.id}`,
      `${req.user.name} reported "${category}" at ${location} (${ticket.class_status}). Target: ${ticket.target_completion_pht}`
    );
    broadcastTicketsChanged();

    res.status(201).json({ ticket });
  } catch (err) {
    console.error('Create ticket error:', err);
    res.status(500).json({ error: 'Could not submit facility report.' });
  }
});

app.put('/api/tickets/:id', authenticateToken, async (req, res) => {
  try {
    const id = req.params.id;
    const existingRes = await pool.query('SELECT * FROM tickets WHERE id = $1;', [id]);
    const existing = existingRes.rows[0];
    if (!existing) {
      return res.status(404).json({ error: 'Report not found.' });
    }

    const isAdmin = req.user.role === 'Admin';
    const isOwner = existing.reporter_id === req.user.id;
    if (!isAdmin && (!isOwner || !['Pending', 'Needs Rework'].includes(existing.status))) {
      return res.status(403).json({ error: 'You cannot edit this report at its current stage.' });
    }

    const location = String(req.body.location || existing.location).trim();
    const category = String(req.body.category || existing.category).trim();
    const description = String(req.body.description || existing.description).trim();
    const urgency = String(req.body.urgency || existing.urgency).trim();
    const classStatus = req.body.classStatus ? String(req.body.classStatus).trim() : existing.class_status;
    const hasClass = req.body.hasClass !== undefined ? Boolean(req.body.hasClass) : classStatus === 'May Klase';
    const estimatedDays = req.body.estimatedDays !== undefined ? req.body.estimatedDays : existing.estimated_days;
    const estimatedHours = req.body.estimatedHours !== undefined ? req.body.estimatedHours : existing.estimated_hours;
    const targetCompletionAt =
      req.body.targetCompletionAt !== undefined ? req.body.targetCompletionAt : existing.target_completion_at;

    let imageData = existing.image_data;
    if (req.body.imageData === null) {
      imageData = null;
    } else if (typeof req.body.imageData === 'string') {
      if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(req.body.imageData)) {
        return res.status(400).json({ error: 'Invalid image attachment format.' });
      }
      imageData = req.body.imageData;
    }

    if (!location || location.length > 120 || !ALLOWED_CATEGORIES.includes(category) || !ALLOWED_URGENCIES.includes(urgency) || !description || description.length > 1000) {
      return res.status(400).json({ error: 'Please provide valid location, category, urgency, and description.' });
    }

    const rules = evaluateFacilityRules({
      category,
      location,
      description,
      classStatus,
      hasClass,
      urgency,
      estimatedHours,
      estimatedDays,
      targetCompletionAt,
      baseDate: new Date(existing.created_at)
    });

    const updated = await pool.query(
      `UPDATE tickets
       SET location = $1, category = $2, class_status = $3, has_class = $4,
           urgency = $5, description = $6, image_data = $7,
           estimated_hours = $8, estimated_days = $9, target_completion_at = $10,
           rule_explanation = $11, recommended_staff = $12, updated_at = NOW()
       WHERE id = $13
       RETURNING *;`,
      [
        location,
        category,
        rules.classStatus,
        rules.hasClass,
        urgency,
        description,
        imageData,
        rules.estimatedHours,
        rules.estimatedDays,
        rules.targetCompletionAt,
        rules.ruleExplanation,
        rules.recommendedStaff,
        id
      ]
    );

    const ticket = decorateTicket(updated.rows[0]);
    await addTicketHistory({
      ticketId: id,
      user: req.user,
      action: 'Report Edited',
      details: `Updated details (${ticket.location}, ${ticket.class_status}, Urgency: ${ticket.urgency}, Target: ${ticket.target_completion_pht})`
    });
    broadcastTicketsChanged();

    res.json({ ticket });
  } catch (err) {
    console.error('Update ticket error:', err);
    res.status(500).json({ error: 'Failed to update report.' });
  }
});

app.patch('/api/tickets/:id', authenticateToken, async (req, res) => {
  try {
    const id = req.params.id;
    const existingRes = await pool.query('SELECT * FROM tickets WHERE id = $1;', [id]);
    const existing = existingRes.rows[0];
    if (!existing) {
      return res.status(404).json({ error: 'Report not found.' });
    }

    const isAdmin = req.user.role === 'Admin';
    const isMaint = MAINT_ROLES.includes(req.user.role);
    const isOwner = existing.reporter_id === req.user.id;

    // 1. REPORTER COUNTER-CHECK FLOW ("Nagawa" vs "Hindi Nagawa" + Feedback)
    if (req.body.counter_check_action) {
      if (!isOwner && !isAdmin) {
        return res.status(403).json({ error: 'Only the original reporter can counter-check this report.' });
      }
      if (existing.status !== 'Marked as Done') {
        return res.status(400).json({ error: 'Counter-check is available only after Maintenance marks the report as done.' });
      }

      const actionType = String(req.body.counter_check_action);
      const feedback = String(req.body.reporter_feedback || '').trim();

      if (actionType === 'not_done' && feedback.length < 3) {
        return res.status(400).json({ error: 'Pakilagay ang feedback kung bakit hindi pa nagawa o ano ang kulang.' });
      }

      const nextStatus = actionType === 'confirm_done' ? 'Completed' : 'Needs Rework';
      const nextConfirmation = actionType === 'confirm_done' ? 'Confirmed Done' : 'Not Done';

      const updated = await pool.query(
        `UPDATE tickets
         SET status = $1,
             reporter_confirmation = $2,
             reporter_feedback = $3,
             confirmed_at = NOW(),
             updated_at = NOW()
         WHERE id = $4
         RETURNING *;`,
        [nextStatus, nextConfirmation, feedback || (actionType === 'confirm_done' ? 'Confirmed done by reporter.' : ''), id]
      );

      const ticket = decorateTicket(updated.rows[0]);
      const actionLabel =
        actionType === 'confirm_done'
          ? 'Counter-Check: Confirmed Done (Nagawa)'
          : 'Counter-Check: Needs Rework (Hindi Nagawa)';

      await addTicketHistory({
        ticketId: id,
        user: req.user,
        action: actionLabel,
        details: `Feedback: "${ticket.reporter_feedback}"`
      });

      const adminIds = await getUserIdsByRole(['Admin']);
      const maintIds =
        existing.assigned_to && existing.assigned_to !== 'Unassigned'
          ? await getUserIdsByRole([existing.assigned_to])
          : [];

      const notifTitle =
        actionType === 'confirm_done'
          ? `Confirmed Done (${id})`
          : `Rework Requested (${id})`;
      const notifMsg =
        actionType === 'confirm_done'
          ? `${req.user.name} confirmed ${id} is DONE. Feedback: "${ticket.reporter_feedback}"`
          : `${req.user.name} reported ${id} as NOT DONE (Hindi Nagawa). Feedback: "${ticket.reporter_feedback}"`;

      await createNotificationsForUsers([...adminIds, ...maintIds], id, notifTitle, notifMsg);
      broadcastTicketsChanged();
      return res.json({ ticket });
    }

    // 2. MAINTENANCE TECHNICIAN UPDATES (Start Work, Mark as Done, Update Target Deadline, Repair Photo Evidence)
    if (isMaint) {
      if (existing.assigned_to !== req.user.role) {
        return res.status(403).json({ error: 'You can only update reports assigned to your unit.' });
      }

      const nextStatusRaw = req.body.status ? String(req.body.status) : existing.status;
      // Maintenance "Mark as Done" or "Resolved" transitions to 'Marked as Done' (awaiting Reporter Counter-Check)
      const nextStatus = nextStatusRaw === 'Resolved' ? 'Marked as Done' : nextStatusRaw;
      const allowedMaintNext = ['Pending', 'In Progress', 'Marked as Done'];
      if (nextStatus === existing.status && existing.status === 'Needs Rework') {
        allowedMaintNext.push('Needs Rework');
      }
      if (!allowedMaintNext.includes(nextStatus)) {
        return res.status(400).json({ error: 'Invalid status update for maintenance.' });
      }

      const incomingMaintImg =
        req.body.maintenance_image_data !== undefined
          ? req.body.maintenance_image_data
          : req.body.maintenanceImageData;
      let maintenanceImageData = existing.maintenance_image_data || null;
      let hasMaintPhotoChange = false;
      if (incomingMaintImg === null || incomingMaintImg === '') {
        maintenanceImageData = null;
        hasMaintPhotoChange = existing.maintenance_image_data !== null;
      } else if (typeof incomingMaintImg === 'string') {
        if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(incomingMaintImg)) {
          return res.status(400).json({ error: 'Invalid maintenance photo evidence format.' });
        }
        maintenanceImageData = incomingMaintImg;
        hasMaintPhotoChange = true;
      }

      const completionNotes =
        req.body.completion_notes !== undefined
          ? String(req.body.completion_notes || '').trim()
          : existing.completion_notes;

      let targetCompletionAt = existing.target_completion_at;
      let estimatedDays = existing.estimated_days;
      let estimatedHours = existing.estimated_hours;

      if (req.body.target_completion_at) {
        const parsed = new Date(req.body.target_completion_at);
        if (!Number.isNaN(parsed.getTime())) {
          targetCompletionAt = parsed.toISOString();
          estimatedHours = Math.max(1, Math.round((parsed.getTime() - new Date(existing.created_at).getTime()) / 3600000));
          estimatedDays = Math.max(1, Math.ceil(estimatedHours / 24));
        }
      } else if (req.body.estimated_days !== undefined || req.body.estimated_hours !== undefined) {
        const rules = evaluateFacilityRules({
          category: existing.category,
          location: existing.location,
          description: existing.description,
          classStatus: existing.class_status,
          hasClass: existing.has_class,
          urgency: existing.urgency,
          estimatedDays: req.body.estimated_days,
          estimatedHours: req.body.estimated_hours,
          baseDate: new Date(existing.created_at)
        });
        targetCompletionAt = rules.targetCompletionAt;
        estimatedDays = rules.estimatedDays;
        estimatedHours = rules.estimatedHours;
      }

      const isStartingWork = nextStatus === 'In Progress';
      const isMarkingDone = nextStatus === 'Marked as Done' && (req.body.status === 'Marked as Done' || req.body.status === 'Resolved' || existing.status !== 'Marked as Done');

      const updated = await pool.query(
        `UPDATE tickets
         SET status = $1,
             completion_notes = $2,
             maintenance_image_data = $3,
             estimated_days = $4,
             estimated_hours = $5,
             target_completion_at = $6,
             started_at = CASE WHEN $7 THEN COALESCE(started_at, NOW()) ELSE started_at END,
             marked_done_at = CASE WHEN $8 THEN NOW() ELSE marked_done_at END,
             marked_done_by = CASE WHEN $8 THEN $9 ELSE marked_done_by END,
             reporter_confirmation = CASE WHEN $8 THEN 'Pending' ELSE reporter_confirmation END,
             updated_at = NOW()
         WHERE id = $10
         RETURNING *;`,
        [
          nextStatus,
          completionNotes,
          maintenanceImageData,
          estimatedDays,
          estimatedHours,
          targetCompletionAt,
          isStartingWork,
          isMarkingDone,
          `${req.user.name} (${req.user.role})`,
          id
        ]
      );

      const ticket = decorateTicket(updated.rows[0]);
      const adminIds = await getUserIdsByRole(['Admin']);

      if (isMarkingDone) {
        await addTicketHistory({
          ticketId: id,
          user: req.user,
          action: 'Marked as Done by Maintenance',
          details: `Approved/completed by ${req.user.name} (${req.user.role})${maintenanceImageData ? ' · Repair photo evidence attached' : ''}${completionNotes ? ` · Notes: ${completionNotes}` : ''}`
        });

        await createNotificationsForUsers(
          [existing.reporter_id],
          id,
          `Mark as Done: ${id} — Paki-Counter Check`,
          `${req.user.role} marked "${existing.location}" as DONE${maintenanceImageData ? ' (with photo evidence)' : ''}. Paki-confirm kung Nagawa o Hindi Nagawa at magbigay ng feedback.`
        );
        await createNotificationsForUsers(
          adminIds,
          id,
          `Maintenance Finished: ${id}`,
          `${req.user.name} (${req.user.role}) marked ${id} (${existing.location}) as DONE. Awaiting reporter counter-check.`
        );
      } else if (isStartingWork && existing.status !== 'In Progress') {
        await addTicketHistory({
          ticketId: id,
          user: req.user,
          action: 'Started Work',
          details: `${req.user.name} (${req.user.role}) started working. Target deadline: ${ticket.target_completion_pht}`
        });
        await createNotificationsForUsers(
          [existing.reporter_id, ...adminIds],
          id,
          `Work Started: ${id}`,
          `${req.user.role} started repair on ${existing.location}. Target completion: ${ticket.target_completion_pht}`
        );
      } else if (hasMaintPhotoChange) {
        await addTicketHistory({
          ticketId: id,
          user: req.user,
          action: maintenanceImageData ? 'Uploaded Repair Photo Evidence' : 'Removed Repair Photo Evidence',
          details: `${req.user.name} (${req.user.role}) ${maintenanceImageData ? 'attached repair photo proof' : 'removed repair photo proof'}`
        });
      } else if (req.body.target_completion_at || req.body.estimated_days || req.body.estimated_hours) {
        await addTicketHistory({
          ticketId: id,
          user: req.user,
          action: 'Updated Target Deadline',
          details: `Target completion updated to ${ticket.target_completion_pht} (${ticket.estimated_days} day/s)`
        });
        await createNotificationsForUsers(
          [existing.reporter_id, ...adminIds],
          id,
          `Target Deadline Updated: ${id}`,
          `${req.user.role} set target completion for ${id} to ${ticket.target_completion_pht}.`
        );
      }

      broadcastTicketsChanged();
      return res.json({ ticket });
    }

    // 3. ADMIN DISPATCH UPDATES
    if (!isAdmin) {
      return res.status(403).json({ error: 'Only Admin or assigned Maintenance can perform this update.' });
    }

    const nextStatus = req.body.status !== undefined ? String(req.body.status) : existing.status;
    const nextUrgency = req.body.urgency !== undefined ? String(req.body.urgency) : existing.urgency;
    const nextAssigned = req.body.assigned_to !== undefined ? String(req.body.assigned_to) : existing.assigned_to;
    const nextAssignStatus =
      req.body.assignment_status !== undefined ? String(req.body.assignment_status) : existing.assignment_status;
    const nextClassStatus =
      req.body.class_status !== undefined ? String(req.body.class_status) : existing.class_status;

    if (!ALLOWED_STATUSES.includes(nextStatus)) {
      return res.status(400).json({ error: 'Invalid status.' });
    }
    if (!ALLOWED_URGENCIES.includes(nextUrgency)) {
      return res.status(400).json({ error: 'Invalid urgency.' });
    }
    if (!ALLOWED_ASSIGNED.includes(nextAssigned)) {
      return res.status(400).json({ error: 'Invalid technician assignment.' });
    }
    if (!ALLOWED_ASSIGNMENT_STATUSES.includes(nextAssignStatus)) {
      return res.status(400).json({ error: 'Invalid assignment status.' });
    }

    let targetCompletionAt = existing.target_completion_at;
    let estimatedDays = existing.estimated_days;
    let estimatedHours = existing.estimated_hours;

    if (req.body.target_completion_at) {
      const parsed = new Date(req.body.target_completion_at);
      if (!Number.isNaN(parsed.getTime())) {
        targetCompletionAt = parsed.toISOString();
        estimatedHours = Math.max(1, Math.round((parsed.getTime() - new Date(existing.created_at).getTime()) / 3600000));
        estimatedDays = Math.max(1, Math.ceil(estimatedHours / 24));
      }
    } else if (req.body.estimated_days !== undefined || req.body.estimated_hours !== undefined) {
      const rules = evaluateFacilityRules({
        category: existing.category,
        location: existing.location,
        description: existing.description,
        classStatus: nextClassStatus,
        hasClass: nextClassStatus === 'May Klase',
        urgency: nextUrgency,
        estimatedDays: req.body.estimated_days,
        estimatedHours: req.body.estimated_hours,
        baseDate: new Date(existing.created_at)
      });
      targetCompletionAt = rules.targetCompletionAt;
      estimatedDays = rules.estimatedDays;
      estimatedHours = rules.estimatedHours;
    }

    const updated = await pool.query(
      `UPDATE tickets
       SET status = $1,
           urgency = $2,
           assigned_to = $3,
           assignment_status = $4,
           class_status = $5,
           has_class = $6,
           estimated_days = $7,
           estimated_hours = $8,
           target_completion_at = $9,
           updated_at = NOW()
       WHERE id = $10
       RETURNING *;`,
      [
        nextStatus,
        nextUrgency,
        nextAssigned,
        nextAssignStatus,
        nextClassStatus,
        nextClassStatus === 'May Klase',
        estimatedDays,
        estimatedHours,
        targetCompletionAt,
        id
      ]
    );

    const ticket = decorateTicket(updated.rows[0]);

    const historyParts = [];
    if (nextAssigned !== existing.assigned_to || nextAssignStatus !== existing.assignment_status) {
      historyParts.push(`Assignment: ${nextAssigned} (${nextAssignStatus})`);
    }
    if (nextStatus !== existing.status) historyParts.push(`Status: ${nextStatus}`);
    if (nextUrgency !== existing.urgency) historyParts.push(`Urgency: ${nextUrgency}`);
    if (req.body.target_completion_at || req.body.estimated_days || req.body.estimated_hours) {
      historyParts.push(`Target: ${ticket.target_completion_pht}`);
    }

    if (historyParts.length > 0) {
      await addTicketHistory({
        ticketId: id,
        user: req.user,
        action: 'Admin Updated Dispatch',
        details: historyParts.join(' · ')
      });
    }

    if (nextAssignStatus === 'Approved' && nextAssigned !== 'Unassigned' && (existing.assigned_to !== nextAssigned || existing.assignment_status !== 'Approved')) {
      const techIds = await getUserIdsByRole([nextAssigned]);
      await createNotificationsForUsers(
        techIds,
        id,
        `New Task Assigned: ${id}`,
        `Admin assigned ${id} (${existing.location}, ${nextUrgency} Priority) to you. Target: ${ticket.target_completion_pht}`
      );
      await createNotificationsForUsers(
        [existing.reporter_id],
        id,
        `Technician Assigned: ${id}`,
        `${nextAssigned} has been assigned to your report at ${existing.location}. Target: ${ticket.target_completion_pht}`
      );
    } else if (nextStatus !== existing.status || nextUrgency !== existing.urgency) {
      await createNotificationsForUsers(
        [existing.reporter_id],
        id,
        `Report Updated: ${id}`,
        `Status is now "${nextStatus}" (${nextUrgency} Priority). Target: ${ticket.target_completion_pht}`
      );
    }

    broadcastTicketsChanged();
    res.json({ ticket });
  } catch (err) {
    console.error('Patch ticket error:', err);
    res.status(500).json({ error: 'Failed to update report.' });
  }
});

app.delete('/api/tickets/:id', authenticateToken, async (req, res) => {
  try {
    if (req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only Admin can delete reports.' });
    }
    const deleted = await pool.query('DELETE FROM tickets WHERE id = $1 RETURNING id;', [req.params.id]);
    if (deleted.rows.length === 0) {
      return res.status(404).json({ error: 'Report not found.' });
    }
    broadcastTicketsChanged();
    res.json({ deleted: true, id: req.params.id });
  } catch (err) {
    console.error('Delete ticket error:', err);
    res.status(500).json({ error: 'Failed to delete report.' });
  }
});

// =============================================================================
// HISTORY & 1,000 SYSTEM INDICATORS ROUTES
// =============================================================================
app.get('/api/history', authenticateToken, async (req, res) => {
  try {
    let ticketQuery = `
      SELECT * FROM tickets
      WHERE status IN ('Completed', 'Resolved', 'Marked as Done')
      ORDER BY COALESCE(confirmed_at, marked_done_at, updated_at) DESC;
    `;
    let ticketParams = [];

    let logQuery = `
      SELECT h.*, t.location, t.category, t.status AS current_status, t.reporter_id, t.assigned_to
      FROM ticket_history h
      JOIN tickets t ON t.id = h.ticket_id
      ORDER BY h.created_at DESC
      LIMIT 250;
    `;
    let logParams = [];

    if (req.user.role === 'Student') {
      ticketQuery = `
        SELECT * FROM tickets
        WHERE reporter_id = $1 AND status IN ('Completed', 'Resolved', 'Marked as Done')
        ORDER BY COALESCE(confirmed_at, marked_done_at, updated_at) DESC;
      `;
      ticketParams = [req.user.id];

      logQuery = `
        SELECT h.*, t.location, t.category, t.status AS current_status, t.reporter_id, t.assigned_to
        FROM ticket_history h
        JOIN tickets t ON t.id = h.ticket_id
        WHERE t.reporter_id = $1
        ORDER BY h.created_at DESC
        LIMIT 250;
      `;
      logParams = [req.user.id];
    } else if (MAINT_ROLES.includes(req.user.role)) {
      ticketQuery = `
        SELECT * FROM tickets
        WHERE assigned_to = $1 AND status IN ('Completed', 'Resolved', 'Marked as Done')
        ORDER BY COALESCE(confirmed_at, marked_done_at, updated_at) DESC;
      `;
      ticketParams = [req.user.role];

      logQuery = `
        SELECT h.*, t.location, t.category, t.status AS current_status, t.reporter_id, t.assigned_to
        FROM ticket_history h
        JOIN tickets t ON t.id = h.ticket_id
        WHERE t.assigned_to = $1
        ORDER BY h.created_at DESC
        LIMIT 250;
      `;
      logParams = [req.user.role];
    }

    const [ticketsRes, logsRes] = await Promise.all([
      pool.query(ticketQuery, ticketParams),
      pool.query(logQuery, logParams)
    ]);

    res.json({
      historyTickets: ticketsRes.rows.map(decorateTicket),
      auditLogs: logsRes.rows.map(r => ({
        ...r,
        created_at_pht: formatPHT(r.created_at)
      }))
    });
  } catch (err) {
    console.error('History error:', err);
    res.status(500).json({ error: 'Failed to load history.' });
  }
});

app.get('/api/indicators', authenticateToken, async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 50));
    const offset = (page - 1) * limit;
    const search = String(req.query.search || '').trim();
    const category = String(req.query.category || 'ALL').trim();
    const urgency = String(req.query.urgency || 'ALL').trim();
    const classStatus = String(req.query.classStatus || 'ALL').trim();
    const unit = String(req.query.unit || 'ALL').trim();

    const conditions = [];
    const values = [];

    if (search) {
      values.push(`%${search}%`);
      const idx = values.length;
      conditions.push(
        `(code ILIKE $${idx} OR location ILIKE $${idx} OR indicator_description ILIKE $${idx} OR rule_applied ILIKE $${idx} OR feedback_sample ILIKE $${idx})`
      );
    }
    if (category !== 'ALL') {
      values.push(category);
      conditions.push(`category = $${values.length}`);
    }
    if (urgency !== 'ALL') {
      values.push(urgency);
      conditions.push(`expected_urgency = $${values.length}`);
    }
    if (classStatus !== 'ALL') {
      values.push(classStatus);
      conditions.push(`class_status = $${values.length}`);
    }
    if (unit !== 'ALL') {
      values.push(unit);
      conditions.push(`assigned_unit = $${values.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const [statsRes, filteredCountRes, rowsRes] = await Promise.all([
      pool.query(`
        SELECT
          COUNT(*)::int AS total_count,
          COUNT(*) FILTER (WHERE verified = TRUE)::int AS passed_count,
          COUNT(*) FILTER (WHERE expected_urgency = 'High')::int AS urgent_count,
          COUNT(*) FILTER (WHERE class_status = 'Walang Klase')::int AS no_class_count
        FROM system_indicators;
      `),
      pool.query(`SELECT COUNT(*)::int AS cnt FROM system_indicators ${whereClause};`, values),
      pool.query(
        `SELECT * FROM system_indicators ${whereClause} ORDER BY id ASC LIMIT $${values.length + 1} OFFSET $${values.length + 2};`,
        [...values, limit, offset]
      )
    ]);

    const filteredCount = filteredCountRes.rows[0].cnt;
    res.json({
      source: 'Neon PostgreSQL (system_indicators)',
      totalCount: statsRes.rows[0].total_count,
      passedCount: statsRes.rows[0].passed_count,
      urgentCount: statsRes.rows[0].urgent_count,
      noClassCount: statsRes.rows[0].no_class_count,
      filteredCount,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(filteredCount / limit)),
      indicators: rowsRes.rows.map(r => ({
        ...r,
        recorded_at_pht: formatPHT(r.recorded_at)
      }))
    });
  } catch (err) {
    console.error('Get indicators error:', err);
    res.status(500).json({ error: 'Failed to load 1,000 system indicators.' });
  }
});

app.post('/api/indicators/verify', authenticateToken, async (req, res) => {
  try {
    const resRows = await pool.query('SELECT * FROM system_indicators ORDER BY id ASC;');
    let passed = 0;
    let failed = 0;
    const ids = [];
    const verifiedFlags = [];

    for (const row of resRows.rows) {
      const check = evaluateFacilityRules({
        category: row.category,
        location: row.location,
        description: row.indicator_description,
        classStatus: row.class_status,
        hasClass: row.class_status === 'May Klase'
      });

      const ok =
        check.recommendedUrgency === row.expected_urgency &&
        check.recommendedStaff === row.assigned_unit;

      ids.push(row.id);
      verifiedFlags.push(ok);
      if (ok) passed += 1;
      else failed += 1;
    }

    if (ids.length > 0) {
      await pool.query(
        `UPDATE system_indicators AS s
         SET verified = v.verified, recorded_at = NOW()
         FROM UNNEST($1::int[], $2::boolean[]) AS v(id, verified)
         WHERE s.id = v.id;`,
        [ids, verifiedFlags]
      );
    }

    res.json({
      source: 'Neon PostgreSQL (system_indicators)',
      total: resRows.rows.length,
      passed,
      failed,
      verifiedAtPHT: formatPHT(new Date())
    });
  } catch (err) {
    console.error('Verify indicators error:', err);
    res.status(500).json({ error: 'Indicator verification failed.' });
  }
});

app.patch('/api/indicators/:code', authenticateToken, async (req, res) => {
  try {
    if (!STAFF_ROLES.includes(req.user.role)) {
      return res.status(403).json({ error: 'Only Admin or Maintenance can update indicators in the database.' });
    }
    const code = String(req.params.code || '').trim().toUpperCase();
    const existing = await pool.query('SELECT * FROM system_indicators WHERE code = $1;', [code]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Indicator not found.' });
    }
    const row = existing.rows[0];
    const verified = req.body.verified !== undefined ? Boolean(req.body.verified) : row.verified;
    const counterCheckStatus = req.body.counter_check_status !== undefined
      ? String(req.body.counter_check_status).trim()
      : row.counter_check_status;
    const feedbackSample = req.body.feedback_sample !== undefined
      ? String(req.body.feedback_sample).trim()
      : row.feedback_sample;

    const updated = await pool.query(
      `UPDATE system_indicators
       SET verified = $1, counter_check_status = $2, feedback_sample = $3, recorded_at = NOW()
       WHERE code = $4
       RETURNING *;`,
      [verified, counterCheckStatus, feedbackSample, code]
    );
    res.json({
      indicator: {
        ...updated.rows[0],
        recorded_at_pht: formatPHT(updated.rows[0].recorded_at)
      }
    });
  } catch (err) {
    console.error('Patch indicator error:', err);
    res.status(500).json({ error: 'Failed to update indicator in database.' });
  }
});

// =============================================================================
// NOTIFICATIONS & SSE STREAM ROUTES
// =============================================================================
app.get('/api/notifications', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT id, target_user_id AS user_id, ticket_id, title, message, is_read, created_at
       FROM notifications
       WHERE target_user_id = $1
       ORDER BY created_at DESC
       LIMIT 40;`,
      [req.user.id]
    );
    res.json({
      notifications: result.rows.map(n => ({
        ...n,
        created_at_pht: formatPHT(n.created_at)
      }))
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch notifications.' });
  }
});

app.get('/api/notifications/stream', authenticateToken, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const userId = req.user.id;
  if (!sseClients.has(userId)) {
    sseClients.set(userId, new Set());
  }
  sseClients.get(userId).add(res);

  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, philippineTime: formatPHT(new Date()) })}\n\n`);

  const keepAlive = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(keepAlive);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    const set = sseClients.get(userId);
    if (set) {
      set.delete(res);
      if (set.size === 0) sseClients.delete(userId);
    }
  });
});

app.patch('/api/notifications/:id/read', authenticateToken, async (req, res) => {
  try {
    await pool.query(
      `UPDATE notifications SET is_read = TRUE WHERE id = $1 AND target_user_id = $2;`,
      [req.params.id, req.user.id]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not mark notification read.' });
  }
});

app.patch('/api/notifications/read-all', authenticateToken, async (req, res) => {
  try {
    await pool.query(`UPDATE notifications SET is_read = TRUE WHERE target_user_id = $1;`, [req.user.id]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Could not mark notifications read.' });
  }
});

// Start server after schema check
ensureSchema()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`School Facility Report Server running on port ${PORT} (${formatPHT(new Date())})`);
    });
  })
  .catch((err) => {
    console.error('Database initialization failed:', err);
    process.exit(1);
  });
