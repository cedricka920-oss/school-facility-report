-- =============================================================================
-- School Facility Report System - Card MRI Development Inc.
-- Neon (PostgreSQL) Database Schema
-- =============================================================================
-- Note: server.js also runs this schema automatically on startup.

CREATE SEQUENCE IF NOT EXISTS ticket_number_seq START 1001;

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  full_name TEXT NOT NULL CHECK (char_length(trim(full_name)) >= 2),
  role TEXT NOT NULL DEFAULT 'Student' CHECK (
    role IN ('Student', 'Admin', 'Utility Head', 'Maintenance 1', 'Maintenance 2', 'Maintenance 3')
  ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY DEFAULT ('REP-' || nextval('ticket_number_seq')::text),
  reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reporter_email TEXT NOT NULL,
  reporter_name TEXT NOT NULL,
  location TEXT NOT NULL CHECK (char_length(trim(location)) BETWEEN 1 AND 120),
  category TEXT NOT NULL,
  urgency TEXT NOT NULL DEFAULT 'Medium' CHECK (urgency IN ('Low', 'Medium', 'High')),
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (status IN ('Pending', 'In Progress', 'Resolved')),
  assigned_to TEXT NOT NULL DEFAULT 'Unassigned' CHECK (
    assigned_to IN ('Unassigned', 'Maintenance 1', 'Maintenance 2', 'Maintenance 3')
  ),
  assignment_status TEXT NOT NULL DEFAULT 'None' CHECK (
    assignment_status IN ('None', 'Pending Approval', 'Approved', 'Cancelled')
  ),
  description TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 1000),
  image_data TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tickets_reporter_id ON tickets(reporter_id);
CREATE INDEX IF NOT EXISTS idx_tickets_created_at ON tickets(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  target_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ticket_id TEXT,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_created
  ON notifications(target_user_id, created_at DESC);
