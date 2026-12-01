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

const ALLOWED_ROLES = new Set(['Student', 'Admin']);
const ALLOWED_URGENCIES = new Set(['Low', 'Medium', 'High']);
const ALLOWED_STATUSES = new Set(['Pending', 'In Progress', 'Resolved']);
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
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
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

  console.log('Neon PostgreSQL schema verified.');
}

function signToken(user) {
  return jwt.sign(
    { sub: user.id, email: user.email, role: user.role },
    jwtSecret,
    { expiresIn: '7d' }
  );
}

async function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

  if (!token) {
    return res.status(401).json({ error: 'Authentication required.' });
  }

  try {
    const payload = jwt.verify(token, jwtSecret);
    const { rows } = await pool.query(
      'SELECT id, email, full_name, role FROM users WHERE id = $1',
      [payload.sub]
    );
    if (rows.length === 0) {
      return res.status(401).json({ error: 'Session is no longer valid.' });
    }
    req.user = {
      id: rows[0].id,
      email: rows[0].email,
      name: rows[0].full_name,
      role: rows[0].role
    };
    return next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired session. Please sign in again.' });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'Admin') {
    return res.status(403).json({ error: 'Administrator access required.' });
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
    if (role === 'Admin' && adminCode !== ADMIN_PASSCODE) {
      return res.status(403).json({ error: 'Invalid Admin Security Passcode.' });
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

// LIST TICKETS (Student sees own; Admin sees all)
app.get('/api/tickets', requireAuth, async (req, res) => {
  try {
    let result;
    if (req.user.role === 'Admin') {
      result = await pool.query('SELECT * FROM tickets ORDER BY created_at DESC');
    } else {
      result = await pool.query(
        'SELECT * FROM tickets WHERE reporter_id = $1 ORDER BY created_at DESC',
        [req.user.id]
      );
    }
    return res.json({ tickets: result.rows });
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
        reporter_id, reporter_email, reporter_name, location, category, urgency, status, assigned_to, description, image_data
      ) VALUES ($1, $2, $3, $4, $5, $6, 'Pending', 'Unassigned', $7, $8)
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

    const createdTicket = rows[0];

    await pool.query(
      `INSERT INTO notifications (target_user_id, ticket_id, title, message)
       SELECT id, $1, $2, $3
       FROM users
       WHERE role = 'Admin'`,
      [
        createdTicket.id,
        'New Facility Report',
        `${req.user.name} reported ${category} at ${location} (${createdTicket.id} · ${urgency} Priority).`
      ]
    );

    return res.status(201).json({ ticket: createdTicket });
  } catch (err) {
    console.error('Create ticket error:', err);
    return res.status(500).json({ error: 'Could not submit report.' });
  }
});

// UPDATE TICKET (ADMIN ONLY)
app.patch('/api/tickets/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const ticketId = String(req.params.id || '').trim();
    const existingRes = await pool.query('SELECT * FROM tickets WHERE id = $1', [ticketId]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'Report not found.' });
    }
    const existing = existingRes.rows[0];

    let nextStatus = existing.status;
    let nextUrgency = existing.urgency;
    let nextAssigned = existing.assigned_to;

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
      if (assigned !== 'Unassigned' && existing.status === 'Pending' && req.body.status === undefined) {
        nextStatus = 'In Progress';
      }
    }

    if (req.body.status !== undefined) {
      const status = String(req.body.status);
      if (!ALLOWED_STATUSES.has(status)) {
        return res.status(400).json({ error: 'Invalid status value.' });
      }
      nextStatus = status;
    }

    const assignedLabel = formatStaffLabel(nextAssigned);

    if (nextStatus === 'Resolved') {
      await pool.query('DELETE FROM tickets WHERE id = $1', [ticketId]);
      await pool.query(
        `INSERT INTO notifications (target_user_id, ticket_id, title, message)
         VALUES ($1, $2, $3, $4)`,
        [
          existing.reporter_id,
          ticketId,
          'Report Resolved',
          `Your report ${ticketId} (${existing.location}) handled by ${assignedLabel} was marked Resolved and closed.`
        ]
      );
      return res.json({
        deleted: true,
        id: ticketId,
        ticket: { ...existing, status: 'Resolved', urgency: nextUrgency, assigned_to: nextAssigned }
      });
    }

    const { rows } = await pool.query(
      `UPDATE tickets
       SET status = $1, urgency = $2, assigned_to = $3, updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [nextStatus, nextUrgency, nextAssigned, ticketId]
    );

    if (nextAssigned !== existing.assigned_to) {
      await pool.query(
        `INSERT INTO notifications (target_user_id, ticket_id, title, message)
         VALUES ($1, $2, $3, $4)`,
        [
          existing.reporter_id,
          ticketId,
          nextAssigned === 'Unassigned' ? 'Technician Unassigned' : 'Technician Assigned',
          nextAssigned === 'Unassigned'
            ? `Your report ${ticketId} (${existing.location}) is currently Unassigned · Status: ${nextStatus}.`
            : `${assignedLabel} has been assigned to your report ${ticketId} (${existing.location}) · Status: ${nextStatus}.`
        ]
      );
    } else if (nextStatus !== existing.status || nextUrgency !== existing.urgency) {
      await pool.query(
        `INSERT INTO notifications (target_user_id, ticket_id, title, message)
         VALUES ($1, $2, $3, $4)`,
        [
          existing.reporter_id,
          ticketId,
          'Report Updated',
          `Your report ${ticketId} (${existing.location}) is now ${nextStatus} (${nextUrgency} Priority) · Assigned: ${assignedLabel}.`
        ]
      );
    }

    return res.json({ deleted: false, ticket: rows[0] });
  } catch (err) {
    console.error('Update ticket error:', err);
    return res.status(500).json({ error: 'Failed to update report.' });
  }
});

// DELETE TICKET (ADMIN ONLY)
app.delete('/api/tickets/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    const ticketId = String(req.params.id || '').trim();
    const { rowCount } = await pool.query('DELETE FROM tickets WHERE id = $1', [ticketId]);
    if (rowCount === 0) {
      return res.status(404).json({ error: 'Report not found.' });
    }
    return res.json({ ok: true });
  } catch (err) {
    console.error('Delete ticket error:', err);
    return res.status(500).json({ error: 'Could not delete report.' });
  }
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
