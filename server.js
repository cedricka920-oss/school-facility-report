require('dotenv').config();

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const ADMIN_PASSCODE = process.env.ADMIN_PASSCODE || 'ADMIN2026';

let jwtSecret = process.env.JWT_SECRET;
if (!jwtSecret) {
  jwtSecret = crypto.randomBytes(32).toString('hex');
  console.warn('Warning: JWT_SECRET is not set. Using an ephemeral secret for this process.');
}

if (!process.env.DATABASE_URL) {
  console.error('Missing DATABASE_URL environment variable. Set it to your Neon PostgreSQL connection string.');
  process.exit(1);
}

const isLocalDb =
  process.env.DATABASE_URL.includes('localhost') ||
  process.env.DATABASE_URL.includes('127.0.0.1');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: isLocalDb ? false : { rejectUnauthorized: false }
});

const ALLOWED_ROLES = new Set(['Student', 'Admin', 'Utility Head', 'Maintenance 1', 'Maintenance 2', 'Maintenance 3']);
const DISPATCH_ROLES = new Set(['Admin', 'Utility Head']);
const MAINTENANCE_ROLES = new Set(['Maintenance 1', 'Maintenance 2', 'Maintenance 3']);
function isDispatchRole(role) {
  return DISPATCH_ROLES.has(role);
}
const ALLOWED_URGENCIES = new Set(['Low', 'Medium', 'High']);
const ALLOWED_STATUSES = new Set(['Pending', 'In Progress', 'Resolved']);
const ALLOWED_ASSIGNMENT_STATUSES = new Set(['None', 'Pending Approval', 'Approved', 'Cancelled']);
const STAFF_ROLES = {
  'Maintenance 1': 'Electrical & HVAC Tech',
  'Maintenance 2': 'Plumbing & Sanitation Tech',
  'Maintenance 3': 'Structural, IT & Library Tech'
};
const ALLOWED_STAFF = new Set(['Unassigned', ...Object.keys(STAFF_ROLES)]);

function formatStaffLabel(name) {
  if (!name || name === 'Unassigned') return 'Unassigned';
  const role = STAFF_ROLES[name];
  return role ? `${name} (${role})` : name;
}

/**
 * Deterministic Decision Tree Classifier predicting ticket urgency,
 * recommended maintenance specialist, SLA hours, and decision path.
 */
function predictTicketDecisionTree({ category = '', location = '', description = '', urgency = 'Medium' }) {
  const combinedText = `${category} ${location} ${description}`.toLowerCase();
  const hasSafetyHazard = /(spark|fire|smoke|burn|shock|electrocut|short.?circuit|exposed.?wire|flood|collapse|broken.?glass|gas|hazard|danger|live.?wire)/i.test(combinedText);
  const hasServiceDisruption = /(leak|no.?power|blackout|outage|clog|overflow|broken|not.?working|won't|cannot|dead|burst|drip|malfunction|offline|jammed|damaged)/i.test(combinedText);
  const isHighTrafficArea = /(lab|library|auditorium|clinic|hall|stair|restroom|cr\b|comfort.?room|canteen|lobby|office|faculty|registrar|room)/i.test(location);

  const path = [];
  let predictedUrgency = 'Low';
  let confidence = 88;
  let estimatedHours = 36;
  let priorityReason = 'Routine maintenance item with low operational risk.';

  if (hasSafetyHazard) {
    path.push('Safety Hazard = YES');
    predictedUrgency = 'High';
    confidence = 95;
    estimatedHours = 2;
    priorityReason = 'Safety hazard keywords detected (electrical/flood/structural risk).';
  } else {
    path.push('Safety Hazard = NO');
    if (hasServiceDisruption) {
      path.push('Service Disruption = YES');
      if (isHighTrafficArea || urgency === 'High') {
        path.push(isHighTrafficArea ? 'Shared/High-Traffic Area = YES' : 'User Urgency = High');
        predictedUrgency = 'High';
        confidence = 89;
        estimatedHours = 4;
        priorityReason = 'Active equipment/facility failure in an operational campus area.';
      } else {
        path.push('Shared/High-Traffic Area = NO');
        predictedUrgency = 'Medium';
        confidence = 84;
        estimatedHours = 16;
        priorityReason = 'Functional defect requiring scheduled technician repair.';
      }
    } else {
      path.push('Service Disruption = NO');
      if (urgency === 'High') {
        path.push('User Urgency = High');
        predictedUrgency = 'Medium';
        confidence = 78;
        estimatedHours = 20;
        priorityReason = 'Elevated reporter urgency without severe hazard indicators.';
      } else {
        path.push('User Urgency = Normal/Low');
        predictedUrgency = 'Low';
        confidence = 88;
        estimatedHours = 36;
        priorityReason = 'Minor defect with no immediate safety or service outage.';
      }
    }
  }

  let recommendedStaff = 'Maintenance 3';
  let routingReason = 'Category/keywords route to Structural, IT & Library specialist.';
  if (
    category === 'Air Conditioning / HVAC' ||
    category === 'Electrical / Lighting' ||
    /(aircon|ac\b|hvac|cool|light|bulb|wire|outlet|breaker|power|fan|electric)/i.test(combinedText)
  ) {
    recommendedStaff = 'Maintenance 1';
    routingReason = 'HVAC/Electrical node matched Electrical & HVAC Tech.';
  } else if (
    category === 'Plumbing / Water' ||
    category === 'Sanitation / Cleaning' ||
    /(water|pipe|faucet|sink|toilet|drain|clog|leak|clean|trash|sanit)/i.test(combinedText)
  ) {
    recommendedStaff = 'Maintenance 2';
    routingReason = 'Plumbing/Sanitation node matched Plumbing & Sanitation Tech.';
  }

  return {
    predictedUrgency,
    confidence,
    estimatedHours,
    recommendedStaff,
    recommendedStaffLabel: formatStaffLabel(recommendedStaff),
    priorityReason,
    routingReason,
    decisionPath: path
  };
}
const ALLOWED_CATEGORIES = new Set([
  'Air Conditioning / HVAC',
  'Electrical / Lighting',
  'Plumbing / Water',
  'Structural / Furniture',
  'Sanitation / Cleaning',
  'IT / Projector Hardware',
  'Library'
]);

const DATA_URL_IMAGE_RE = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_IMAGE_DATA_LENGTH = 2_900_000; // ~2 MB binary encoded in base64

// Allow requests from file://, VS Code Live Server, localhost, and Render origin
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
});

app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

async function initDatabase() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  await pool.query(schemaSql);

  // Idempotently migrate legacy technician names and CHECK constraint to Maintenance 1-3
  await pool.query(`
    DO $$
    DECLARE r RECORD;
    BEGIN
      FOR r IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'public.tickets'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%assigned_to%'
      LOOP
        EXECUTE format('ALTER TABLE public.tickets DROP CONSTRAINT %I', r.conname);
      END LOOP;
    END $$;
  `);

  await pool.query(`
    UPDATE tickets
    SET assigned_to = CASE assigned_to
      WHEN 'C. Alcantara' THEN 'Maintenance 1'
      WHEN 'R. Aldemita' THEN 'Maintenance 2'
      WHEN 'J. Arban' THEN 'Maintenance 3'
      ELSE assigned_to
    END
    WHERE assigned_to IN ('C. Alcantara', 'R. Aldemita', 'J. Arban');
  `);

  await pool.query(`
    ALTER TABLE public.tickets
    ADD CONSTRAINT tickets_assigned_to_check
    CHECK (assigned_to IN ('Unassigned', 'Maintenance 1', 'Maintenance 2', 'Maintenance 3'));
  `);

  // Add assignment_status column and constraint idempotently
  await pool.query(`
    ALTER TABLE public.tickets
    ADD COLUMN IF NOT EXISTS assignment_status TEXT NOT NULL DEFAULT 'None';
  `);

  await pool.query(`
    DO $$
    DECLARE r RECORD;
    BEGIN
      FOR r IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'public.tickets'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%assignment_status%'
      LOOP
        EXECUTE format('ALTER TABLE public.tickets DROP CONSTRAINT %I', r.conname);
      END LOOP;
    END $$;
  `);

  await pool.query(`
    ALTER TABLE public.tickets
    ADD CONSTRAINT tickets_assignment_status_check
    CHECK (assignment_status IN ('None', 'Pending Approval', 'Approved', 'Cancelled'));
  `);

  // Expand users.role CHECK constraint to include Utility Head and Maintenance 1-3
  await pool.query(`
    DO $$
    DECLARE r RECORD;
    BEGIN
      FOR r IN
        SELECT conname FROM pg_constraint
        WHERE conrelid = 'public.users'::regclass
          AND contype = 'c'
          AND pg_get_constraintdef(oid) LIKE '%role%'
      LOOP
        EXECUTE format('ALTER TABLE public.users DROP CONSTRAINT %I', r.conname);
      END LOOP;
    END $$;
  `);

  await pool.query(`
    ALTER TABLE public.users
    ADD CONSTRAINT users_role_check
    CHECK (role IN ('Student', 'Admin', 'Utility Head', 'Maintenance 1', 'Maintenance 2', 'Maintenance 3'));
  `);

  // Idempotently seed default Utility Head and Maintenance 1-3 accounts if absent
  const defaultStaffHash = await bcrypt.hash('admin1234', 10);
  await pool.query(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (email) DO NOTHING`,
    ['utilityhead@school.edu', defaultStaffHash, 'Utility Head (Campus Operations)', 'Utility Head']
  );

  const defaultMaintHash = await bcrypt.hash('password123', 10);
  const defaultMaintAccounts = [
    ['maint1@school.edu', 'Maintenance 1 (Electrical & HVAC)', 'Maintenance 1'],
    ['maint2@school.edu', 'Maintenance 2 (Plumbing & Sanitation)', 'Maintenance 2'],
    ['maint3@school.edu', 'Maintenance 3 (Structural, IT & Library)', 'Maintenance 3']
  ];
  for (const [email, fullName, role] of defaultMaintAccounts) {
    await pool.query(
      `INSERT INTO users (email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (email) DO NOTHING`,
      [email, defaultMaintHash, fullName, role]
    );
  }

  console.log('Neon PostgreSQL schema verified.');
}

function signToken(user) {
  return jwt.sign(
    { sub: user.id, email: user.email, role: user.role },
    jwtSecret,
    { expiresIn: '7d' }
  );
}

async function authenticateToken(token) {
  if (!token) {
    throw new Error('Authentication required.');
  }
  const payload = jwt.verify(token, jwtSecret);
  const { rows } = await pool.query(
    'SELECT id, email, full_name, role FROM users WHERE id = $1',
    [payload.sub]
  );
  if (rows.length === 0) {
    throw new Error('Session is no longer valid.');
  }
  return {
    id: rows[0].id,
    email: rows[0].email,
    name: rows[0].full_name,
    role: rows[0].role
  };
}

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  try {
    req.user = await authenticateToken(token);
    return next();
  } catch (err) {
    return res.status(401).json({ error: err.message === 'Session is no longer valid.' ? err.message : 'Invalid or expired session. Please sign in again.' });
  }
}

// REAL-TIME SSE CLIENT REGISTRY
const sseClients = new Map();

function addSseClient(userId, res, role) {
  if (!sseClients.has(userId)) {
    sseClients.set(userId, new Set());
  }
  const entry = { res, role };
  sseClients.get(userId).add(entry);
  return entry;
}

function removeSseClient(userId, entry) {
  const set = sseClients.get(userId);
  if (!set) return;
  set.delete(entry);
  if (set.size === 0) {
    sseClients.delete(userId);
  }
}

function sendSseEvent(userId, eventName, payload) {
  const set = sseClients.get(Number(userId));
  if (!set || set.size === 0) return;
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const entry of set) {
    try {
      entry.res.write(frame);
    } catch {
      removeSseClient(Number(userId), entry);
    }
  }
}

function pushNotificationsToClients(notifRows) {
  for (const row of notifRows || []) {
    sendSseEvent(row.target_user_id, 'notification', {
      notification: {
        id: row.id,
        ticket_id: row.ticket_id,
        title: row.title,
        message: row.message,
        is_read: row.is_read,
        created_at: row.created_at
      }
    });
  }
}

function broadcastTicketsChanged(reporterId, ...assignedRoles) {
  const payload = { ts: Date.now() };
  const roleSet = new Set(assignedRoles.filter(r => r && r !== 'Unassigned'));
  for (const [uid, set] of sseClients.entries()) {
    const entries = Array.from(set);
    const isDispatcher = entries.some(entry => isDispatchRole(entry.role));
    const isAssignedMaint = entries.some(entry => roleSet.has(entry.role));
    if (isDispatcher || isAssignedMaint || Number(uid) === Number(reporterId)) {
      sendSseEvent(uid, 'tickets_changed', payload);
    }
  }
}

function attachPrediction(row) {
  return {
    ...row,
    ai_prediction: predictTicketDecisionTree(row)
  };
}

async function createRoleNotifications(roleName, ticketId, title, message) {
  const { rows } = await pool.query(
    `INSERT INTO notifications (target_user_id, ticket_id, title, message)
     SELECT id, $1, $2, $3
     FROM users
     WHERE role = $4
     RETURNING id, target_user_id, ticket_id, title, message, is_read, created_at`,
    [ticketId, title, message, roleName]
  );
  pushNotificationsToClients(rows);
}

async function createDispatchNotifications(ticketId, title, message) {
  const { rows } = await pool.query(
    `INSERT INTO notifications (target_user_id, ticket_id, title, message)
     SELECT id, $1, $2, $3
     FROM users
     WHERE role IN ('Admin', 'Utility Head')
     RETURNING id, target_user_id, ticket_id, title, message, is_read, created_at`,
    [ticketId, title, message]
  );
  pushNotificationsToClients(rows);
}

function requireDispatchAccess(req, res, next) {
  if (!req.user || !isDispatchRole(req.user.role)) {
    return res.status(403).json({ error: 'Administrator or Utility Head access required.' });
  }
  return next();
}

function requireDispatchOrMaintenance(req, res, next) {
  if (!req.user || (!isDispatchRole(req.user.role) && !MAINTENANCE_ROLES.has(req.user.role))) {
    return res.status(403).json({ error: 'Admin, Utility Head, or Maintenance access required.' });
  }
  return next();
}

// HEALTH CHECK
app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true, database: 'connected' });
  } catch (err) {
    console.error('Database health check failed:', err.message);
    res.status(500).json({ ok: false, error: 'Database connection failed.' });
  }
});

// REGISTER
app.post('/api/auth/register', async (req, res) => {
  try {
    const fullName = String(req.body.fullName || '').trim();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const role = String(req.body.role || 'Student');
    const adminCode = String(req.body.adminCode || '').trim();

    if (fullName.length < 2 || fullName.length > 80) {
      return res.status(400).json({ error: 'Full name must be between 2 and 80 characters.' });
    }
    if (!email || !email.includes('@') || email.length > 160) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Your password must contain at least 8 characters.' });
    }
    if (!ALLOWED_ROLES.has(role)) {
      return res.status(400).json({ error: 'Invalid role selected.' });
    }
    if ((isDispatchRole(role) || MAINTENANCE_ROLES.has(role)) && adminCode !== ADMIN_PASSCODE) {
      return res.status(403).json({ error: 'Invalid Staff / Admin Security Passcode.' });
    }

    const existing = await pool.query('SELECT id FROM users WHERE LOWER(email) = $1', [email]);
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'An account with this email already exists.' });
    }

    const passwordHash = await bcrypt.hash(password, 10);
    await pool.query(
      'INSERT INTO users (email, password_hash, full_name, role) VALUES ($1, $2, $3, $4)',
      [email, passwordHash, fullName, role]
    );

    return res.status(201).json({ message: 'Account created successfully.' });
  } catch (err) {
    console.error('Register error:', err);
    return res.status(500).json({ error: 'Unable to create account right now.' });
  }
});

// LOGIN
app.post('/api/auth/login', async (req, res) => {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const { rows } = await pool.query(
      'SELECT id, email, password_hash, full_name, role FROM users WHERE LOWER(email) = $1',
      [email]
    );

    if (rows.length === 0) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const userRow = rows[0];
    const validPassword = await bcrypt.compare(password, userRow.password_hash);
    if (!validPassword) {
      return res.status(401).json({ error: 'Invalid email or password.' });
    }

    const user = {
      id: userRow.id,
      email: userRow.email,
      name: userRow.full_name,
      role: userRow.role
    };

    const token = signToken(user);
    return res.json({ token, user });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Unable to sign in right now.' });
  }
});

// CURRENT USER
app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// DECISION TREE PREDICTOR ENDPOINT
app.post('/api/predict', requireAuth, (req, res) => {
  const prediction = predictTicketDecisionTree({
    category: String(req.body.category || ''),
    location: String(req.body.location || ''),
    description: String(req.body.description || ''),
    urgency: String(req.body.urgency || 'Medium')
  });
  return res.json({ prediction });
});

// LIST TICKETS (Admin / Utility Head sees ALL; Maintenance sees ONLY assigned; Student sees OWN)
app.get('/api/tickets', requireAuth, async (req, res) => {
  try {
    let result;
    if (isDispatchRole(req.user.role)) {
      result = await pool.query('SELECT * FROM tickets ORDER BY created_at DESC');
    } else if (MAINTENANCE_ROLES.has(req.user.role)) {
      result = await pool.query(
        'SELECT * FROM tickets WHERE assigned_to = $1 ORDER BY created_at DESC',
        [req.user.role]
      );
    } else {
      result = await pool.query(
        'SELECT * FROM tickets WHERE reporter_id = $1 ORDER BY created_at DESC',
        [req.user.id]
      );
    }
    return res.json({ tickets: result.rows.map(attachPrediction) });
  } catch (err) {
    console.error('Fetch tickets error:', err);
    return res.status(500).json({ error: 'Failed to load reports from database.' });
  }
});

// CREATE TICKET
app.post('/api/tickets', requireAuth, async (req, res) => {
  try {
    const location = String(req.body.location || '').trim();
    const category = String(req.body.category || '').trim();
    const urgency = String(req.body.urgency || 'Medium').trim();
    const description = String(req.body.description || '').trim();
    const imageData = req.body.imageData ? String(req.body.imageData) : null;

    if (!location || location.length > 120) {
      return res.status(400).json({ error: 'Location is required (max 120 characters).' });
    }
    if (!ALLOWED_CATEGORIES.has(category)) {
      return res.status(400).json({ error: 'Invalid issue category.' });
    }
    if (!ALLOWED_URGENCIES.has(urgency)) {
      return res.status(400).json({ error: 'Invalid urgency level.' });
    }
    if (!description || description.length > 1000) {
      return res.status(400).json({ error: 'Description is required (max 1000 characters).' });
    }
    if (imageData !== null) {
      if (imageData.length > MAX_IMAGE_DATA_LENGTH || !DATA_URL_IMAGE_RE.test(imageData)) {
        return res.status(400).json({ error: 'Invalid image attachment. Use JPG, PNG, or WebP under 2 MB.' });
      }
    }

    const { rows } = await pool.query(
      `INSERT INTO tickets (
        reporter_id, reporter_email, reporter_name, location, category, urgency, status, assigned_to, assignment_status, description, image_data
      ) VALUES ($1, $2, $3, $4, $5, $6, 'Pending', 'Unassigned', 'None', $7, $8)
      RETURNING *`,
      [
        req.user.id,
        req.user.email,
        req.user.name,
        location,
        category,
        urgency,
        description,
        imageData
      ]
    );

    const createdTicket = attachPrediction(rows[0]);

    await createDispatchNotifications(
      createdTicket.id,
      'New Facility Report',
      `${req.user.name} reported ${category} at ${location} (${createdTicket.id} · ${urgency} Priority).`
    );
    broadcastTicketsChanged(req.user.id);

    return res.status(201).json({ ticket: createdTicket });
  } catch (err) {
    console.error('Create ticket error:', err);
    return res.status(500).json({ error: 'Could not submit report.' });
  }
});

// EDIT TICKET DETAILS (Reporter while Pending, or Admin / Utility Head anytime)
app.put('/api/tickets/:id', requireAuth, async (req, res) => {
  try {
    const ticketId = String(req.params.id || '').trim();
    const existingRes = await pool.query('SELECT * FROM tickets WHERE id = $1', [ticketId]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Report not found.' });
    }
    const existing = existingRes.rows[0];

    const isDispatcher = isDispatchRole(req.user.role);
    const isOwner = Number(existing.reporter_id) === Number(req.user.id);
    if (!isDispatcher && !isOwner) {
      return res.status(403).json({ error: 'You do not have permission to edit this report.' });
    }
    if (!isDispatcher && existing.status !== 'Pending') {
      return res.status(400).json({ error: 'Only Pending reports can be edited by the reporter.' });
    }

    const location = req.body.location !== undefined ? String(req.body.location || '').trim() : existing.location;
    const category = req.body.category !== undefined ? String(req.body.category || '').trim() : existing.category;
    const urgency = req.body.urgency !== undefined ? String(req.body.urgency || '').trim() : existing.urgency;
    const description = req.body.description !== undefined ? String(req.body.description || '').trim() : existing.description;

    let imageData = existing.image_data;
    if (req.body.imageData !== undefined) {
      imageData = req.body.imageData ? String(req.body.imageData) : null;
    }

    if (!location || location.length > 120) {
      return res.status(400).json({ error: 'Location is required (max 120 characters).' });
    }
    if (!ALLOWED_CATEGORIES.has(category)) {
      return res.status(400).json({ error: 'Invalid issue category.' });
    }
    if (!ALLOWED_URGENCIES.has(urgency)) {
      return res.status(400).json({ error: 'Invalid urgency level.' });
    }
    if (!description || description.length > 1000) {
      return res.status(400).json({ error: 'Description is required (max 1000 characters).' });
    }
    if (imageData !== null) {
      if (imageData.length > MAX_IMAGE_DATA_LENGTH || !DATA_URL_IMAGE_RE.test(imageData)) {
        return res.status(400).json({ error: 'Invalid image attachment. Use JPG, PNG, or WebP under 2 MB.' });
      }
    }

    const { rows } = await pool.query(
      `UPDATE tickets
       SET location = $1, category = $2, urgency = $3, description = $4, image_data = $5, updated_at = NOW()
       WHERE id = $6
       RETURNING *`,
      [location, category, urgency, description, imageData, ticketId]
    );

    const updated = attachPrediction(rows[0]);

    if (isDispatcher && !isOwner) {
      await createAndPushNotification(
        existing.reporter_id,
        ticketId,
        'Report Details Edited',
        `${req.user.role} updated details on your report ${ticketId} (${location} · ${urgency} Priority).`
      );
    } else if (!isDispatcher) {
      await createDispatchNotifications(
        ticketId,
        'Report Edited by Reporter',
        `${req.user.name} edited report ${ticketId} (${location} · ${category} · ${urgency} Priority).`
      );
    }

    if (existing.assigned_to && existing.assigned_to !== 'Unassigned') {
      await createRoleNotifications(
        existing.assigned_to,
        ticketId,
        'Assigned Report Edited',
        `Details for ${ticketId} (${location} · ${urgency} Priority) were updated by ${req.user.name}.`
      );
    }

    broadcastTicketsChanged(existing.reporter_id, existing.assigned_to);
    return res.json({ ticket: updated });
  } catch (err) {
    console.error('Edit ticket error:', err);
    return res.status(500).json({ error: 'Could not edit report.' });
  }
});

async function createAndPushNotification(targetUserId, ticketId, title, message) {
  const { rows } = await pool.query(
    `INSERT INTO notifications (target_user_id, ticket_id, title, message)
     VALUES ($1, $2, $3, $4)
     RETURNING id, target_user_id, ticket_id, title, message, is_read, created_at`,
    [targetUserId, ticketId, title, message]
  );
  pushNotificationsToClients(rows);
}

// UPDATE TICKET STATUS / APPROVE OR CANCEL ASSIGNMENT (ADMIN, UTILITY HEAD & ASSIGNED MAINTENANCE)
app.patch('/api/tickets/:id', requireAuth, requireDispatchOrMaintenance, async (req, res) => {
  try {
    const ticketId = String(req.params.id || '').trim();
    const existingRes = await pool.query('SELECT * FROM tickets WHERE id = $1', [ticketId]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Report not found.' });
    }
    const existing = existingRes.rows[0];
    const isMaintenanceUser = MAINTENANCE_ROLES.has(req.user.role);

    if (isMaintenanceUser && existing.assigned_to !== req.user.role) {
      return res.status(403).json({ error: 'You can only work on tickets assigned to your maintenance role.' });
    }

    let nextStatus = existing.status;
    let nextUrgency = existing.urgency;
    let nextAssigned = existing.assigned_to;
    let nextAssignmentStatus = existing.assignment_status || 'None';

    if (isMaintenanceUser) {
      if (req.body.status === undefined) {
        return res.status(400).json({ error: 'Status is required.' });
      }
      const status = String(req.body.status);
      if (!ALLOWED_STATUSES.has(status) || status === 'Pending') {
        return res.status(400).json({ error: 'Maintenance technicians can set status to In Progress or Resolved.' });
      }
      nextStatus = status;
    } else {
      if (req.body.urgency !== undefined) {
        const urgency = String(req.body.urgency);
        if (!ALLOWED_URGENCIES.has(urgency)) {
          return res.status(400).json({ error: 'Invalid urgency value.' });
        }
        nextUrgency = urgency;
      }

      if (req.body.assigned_to !== undefined) {
        const assigned = String(req.body.assigned_to || 'Unassigned');
        if (!ALLOWED_STAFF.has(assigned)) {
          return res.status(400).json({ error: 'Invalid technician value.' });
        }
        nextAssigned = assigned;
      }

      if (req.body.assignment_status !== undefined) {
        const assignStatus = String(req.body.assignment_status);
        if (!ALLOWED_ASSIGNMENT_STATUSES.has(assignStatus)) {
          return res.status(400).json({ error: 'Invalid assignment status.' });
        }
        nextAssignmentStatus = assignStatus;
        if (assignStatus === 'Cancelled') {
          nextAssigned = 'Unassigned';
          if (req.body.status === undefined && existing.status === 'In Progress') {
            nextStatus = 'Pending';
          }
        } else if (assignStatus === 'Approved') {
          if (nextAssigned === 'Unassigned') {
            return res.status(400).json({ error: 'Select a technician before approving assignment.' });
          }
          if (req.body.status === undefined && existing.status === 'Pending') {
            nextStatus = 'In Progress';
          }
        }
      } else if (req.body.assigned_to !== undefined) {
        if (nextAssigned === 'Unassigned') {
          nextAssignmentStatus = 'None';
        } else {
          nextAssignmentStatus = 'Approved';
          if (existing.status === 'Pending' && req.body.status === undefined) {
            nextStatus = 'In Progress';
          }
        }
      }

      if (req.body.status !== undefined) {
        const status = String(req.body.status);
        if (!ALLOWED_STATUSES.has(status)) {
          return res.status(400).json({ error: 'Invalid status value.' });
        }
        nextStatus = status;
      }
    }

    const assignedLabel = formatStaffLabel(nextAssigned);

    if (nextStatus === 'Resolved') {
      await pool.query('DELETE FROM tickets WHERE id = $1', [ticketId]);
      await createAndPushNotification(
        existing.reporter_id,
        ticketId,
        'Report Resolved',
        `Your report ${ticketId} (${existing.location}) handled by ${assignedLabel} was marked Resolved and closed.`
      );
      if (isMaintenanceUser) {
        await createDispatchNotifications(
          ticketId,
          'Task Completed',
          `${req.user.role} marked ${ticketId} (${existing.location}) as Resolved.`
        );
      }
      broadcastTicketsChanged(existing.reporter_id, existing.assigned_to, nextAssigned);
      return res.json({
        deleted: true,
        id: ticketId,
        ticket: attachPrediction({
          ...existing,
          status: 'Resolved',
          urgency: nextUrgency,
          assigned_to: nextAssigned,
          assignment_status: nextAssignmentStatus
        })
      });
    }

    const { rows } = await pool.query(
      `UPDATE tickets
       SET status = $1, urgency = $2, assigned_to = $3, assignment_status = $4, updated_at = NOW()
       WHERE id = $5
       RETURNING *`,
      [nextStatus, nextUrgency, nextAssigned, nextAssignmentStatus, ticketId]
    );

    if (nextAssignmentStatus === 'Cancelled' && existing.assignment_status !== 'Cancelled') {
      await createAndPushNotification(
        existing.reporter_id,
        ticketId,
        'Assignment Cancelled',
        `Technician assignment for your report ${ticketId} (${existing.location}) was cancelled by ${req.user.role} · Status: ${nextStatus}.`
      );
      if (existing.assigned_to && existing.assigned_to !== 'Unassigned') {
        await createRoleNotifications(
          existing.assigned_to,
          ticketId,
          'Assignment Cancelled',
          `Assignment for ${ticketId} (${existing.location}) was cancelled by ${req.user.role}.`
        );
      }
    } else if (nextAssigned !== existing.assigned_to || (nextAssignmentStatus === 'Approved' && existing.assignment_status !== 'Approved')) {
      await createAndPushNotification(
        existing.reporter_id,
        ticketId,
        nextAssigned === 'Unassigned' ? 'Technician Unassigned' : 'Technician Approved & Assigned',
        nextAssigned === 'Unassigned'
          ? `Your report ${ticketId} (${existing.location}) is currently Unassigned · Status: ${nextStatus}.`
          : `${assignedLabel} was approved and assigned to ${ticketId} (${existing.location}) · Status: ${nextStatus}.`
      );
      if (existing.assigned_to && existing.assigned_to !== 'Unassigned' && existing.assigned_to !== nextAssigned) {
        await createRoleNotifications(
          existing.assigned_to,
          ticketId,
          'Task Reassigned',
          `${ticketId} (${existing.location}) was reassigned from you to ${assignedLabel} by ${req.user.role}.`
        );
      }
      if (nextAssigned !== 'Unassigned' && nextAssignmentStatus === 'Approved') {
        await createRoleNotifications(
          nextAssigned,
          ticketId,
          'New Assigned Task',
          `${req.user.role} assigned ${ticketId} (${existing.location} · ${nextUrgency} Priority) to ${nextAssigned}.`
        );
      }
    } else if (nextStatus !== existing.status || nextUrgency !== existing.urgency) {
      await createAndPushNotification(
        existing.reporter_id,
        ticketId,
        'Report Updated',
        `Your report ${ticketId} (${existing.location}) is now ${nextStatus} (${nextUrgency} Priority) · Assigned: ${assignedLabel}.`
      );
      if (isMaintenanceUser) {
        await createDispatchNotifications(
          ticketId,
          'Maintenance Status Update',
          `${req.user.role} updated ${ticketId} (${existing.location}) to ${nextStatus}.`
        );
      } else if (nextAssigned && nextAssigned !== 'Unassigned') {
        await createRoleNotifications(
          nextAssigned,
          ticketId,
          'Assigned Task Updated',
          `${req.user.role} updated ${ticketId} (${existing.location}) to ${nextStatus} (${nextUrgency} Priority).`
        );
      }
    }

    broadcastTicketsChanged(existing.reporter_id, existing.assigned_to, nextAssigned);
    return res.json({ deleted: false, ticket: attachPrediction(rows[0]) });
  } catch (err) {
    console.error('Update ticket error:', err);
    return res.status(500).json({ error: 'Failed to update report.' });
  }
});

// DELETE TICKET (ADMIN / UTILITY HEAD)
app.delete('/api/tickets/:id', requireAuth, requireDispatchAccess, async (req, res) => {
  try {
    const ticketId = String(req.params.id || '').trim();
    const { rows } = await pool.query(
      'DELETE FROM tickets WHERE id = $1 RETURNING reporter_id, assigned_to',
      [ticketId]
    );
    if (rows.length === 0) {
      return res.status(404).json({ error: 'Report not found.' });
    }
    broadcastTicketsChanged(rows[0].reporter_id, rows[0].assigned_to);
    return res.json({ ok: true });
  } catch (err) {
    console.error('Delete ticket error:', err);
    return res.status(500).json({ error: 'Could not delete report.' });
  }
});

// REAL-TIME SSE STREAM FOR LIVE NOTIFICATIONS
app.get('/api/notifications/stream', async (req, res) => {
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
  const token = bearerToken || queryToken;

  let user;
  try {
    user = await authenticateToken(token);
  } catch (err) {
    return res.status(401).json({ error: err.message || 'Authentication required.' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }

  const entry = addSseClient(user.id, res, user.role);
  res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, userId: user.id })}\n\n`);

  const heartbeat = setInterval(() => {
    try {
      res.write(': heartbeat\n\n');
    } catch {
      clearInterval(heartbeat);
      removeSseClient(user.id, entry);
    }
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    removeSseClient(user.id, entry);
  });
});

// NOTIFICATIONS FOR CURRENT USER
app.get('/api/notifications', requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, ticket_id, title, message, is_read, created_at
       FROM notifications
       WHERE target_user_id = $1
       ORDER BY created_at DESC
       LIMIT 30`,
      [req.user.id]
    );
    const unreadCount = rows.filter(n => !n.is_read).length;
    return res.json({ notifications: rows, unreadCount });
  } catch (err) {
    console.error('Fetch notifications error:', err);
    return res.status(500).json({ error: 'Failed to load notifications.' });
  }
});

app.patch('/api/notifications/read-all', requireAuth, async (req, res) => {
  try {
    await pool.query(
      'UPDATE notifications SET is_read = TRUE WHERE target_user_id = $1 AND is_read = FALSE',
      [req.user.id]
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error('Mark all notifications read error:', err);
    return res.status(500).json({ error: 'Failed to update notifications.' });
  }
});

app.patch('/api/notifications/:id/read', requireAuth, async (req, res) => {
  try {
    const notifId = Number(req.params.id);
    if (!Number.isInteger(notifId) || notifId <= 0) {
      return res.status(400).json({ error: 'Invalid notification ID.' });
    }
    await pool.query(
      'UPDATE notifications SET is_read = TRUE WHERE id = $1 AND target_user_id = $2',
      [notifId, req.user.id]
    );
    return res.json({ ok: true });
  } catch (err) {
    console.error('Mark notification read error:', err);
    return res.status(500).json({ error: 'Failed to update notification.' });
  }
});

// SPA / FRONTEND FALLBACK
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'API route not found.' });
  }
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initDatabase()
  .then(() => {
    app.listen(PORT, () => {
      console.log(`School Facility Report server running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to initialize Neon PostgreSQL database:', err);
    process.exit(1);
  });
