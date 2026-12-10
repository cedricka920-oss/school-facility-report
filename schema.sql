-- =============================================================================
-- School Facility Report System - Card MRI Development Inc.
-- Neon (PostgreSQL) Database Schema & 1,000 Indicators Seed
-- Note: server.js also runs these migrations and seed automatically on startup.
-- =============================================================================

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
  class_status TEXT NOT NULL DEFAULT 'May Klase' CHECK (class_status IN ('May Klase', 'Walang Klase')),
  has_class BOOLEAN NOT NULL DEFAULT TRUE,
  urgency TEXT NOT NULL DEFAULT 'Medium' CHECK (urgency IN ('Low', 'Medium', 'High')),
  status TEXT NOT NULL DEFAULT 'Pending' CHECK (
    status IN ('Pending', 'In Progress', 'Marked as Done', 'Pending Verification', 'Completed', 'Needs Rework', 'Resolved')
  ),
  assigned_to TEXT NOT NULL DEFAULT 'Unassigned' CHECK (
    assigned_to IN (
      'Unassigned',
      'Maintenance 1',
      'Maintenance 2',
      'Maintenance 3',
      'C. Alcantara',
      'R. Aldemita',
      'J. Arban'
    )
  ),
  assignment_status TEXT NOT NULL DEFAULT 'None' CHECK (
    assignment_status IN ('None', 'Pending Approval', 'Approved', 'Cancelled')
  ),
  description TEXT NOT NULL CHECK (char_length(trim(description)) BETWEEN 1 AND 1000),
  image_data TEXT,
  maintenance_image_data TEXT,
  estimated_hours INTEGER NOT NULL DEFAULT 24,
  estimated_days INTEGER NOT NULL DEFAULT 1,
  target_completion_at TIMESTAMPTZ,
  rule_explanation TEXT,
  recommended_staff TEXT,
  started_at TIMESTAMPTZ,
  marked_done_at TIMESTAMPTZ,
  marked_done_by TEXT,
  completion_notes TEXT,
  reporter_confirmation TEXT NOT NULL DEFAULT 'Pending' CHECK (
    reporter_confirmation IN ('Pending', 'Confirmed Done', 'Not Done')
  ),
  reporter_feedback TEXT,
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  target_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ticket_id TEXT,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

CREATE INDEX IF NOT EXISTS idx_tickets_reporter_id ON tickets(reporter_id);
CREATE INDEX IF NOT EXISTS idx_tickets_created_at ON tickets(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets(status);
CREATE INDEX IF NOT EXISTS idx_notifications_target_user_id ON notifications(target_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ticket_history_ticket_id ON ticket_history(ticket_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_system_indicators_code ON system_indicators(code);

-- =============================================================================
-- Seed 1,000 System Verification Indicators (IND-0001 to IND-1000) into Neon
-- =============================================================================
INSERT INTO system_indicators (
  code, building, location, category, class_status, expected_urgency,
  assigned_unit, target_deadline_label, indicator_description,
  workflow_stage, counter_check_status, feedback_sample, rule_applied,
  verified, recorded_at
)
SELECT
  'IND-' || lpad(gs::text, 4, '0') AS code,
  b.building,
  b.building || ' — Floor ' || (((gs - 1) % 4) + 1)::text || ' - ' ||
    CASE
      WHEN b.building IN ('Main Academic Building', 'Computer & IT Lab Wing') OR (gs % 2 = 1)
        THEN 'Classroom ' || ((((gs - 1) % 4) + 1) * 100 + ((gs - 1) % 15) + 1)::text
      ELSE 'Zone ' || (((gs - 1) % 8) + 1)::text
    END AS location,
  c.category,
  CASE WHEN gs % 3 = 0 THEN 'Walang Klase' ELSE 'May Klase' END AS class_status,
  CASE
    WHEN gs % 3 = 0 THEN 'Low'
    WHEN b.building IN ('Main Academic Building', 'Computer & IT Lab Wing') OR (gs % 2 = 1) THEN 'High'
    ELSE 'Medium'
  END AS expected_urgency,
  c.unit AS assigned_unit,
  CASE
    WHEN gs % 3 = 0 THEN '3 Days (72 Hours)'
    WHEN b.building IN ('Main Academic Building', 'Computer & IT Lab Wing') OR (gs % 2 = 1) THEN '4 Hours (Same Day)'
    ELSE '1 Day (24 Hours)'
  END AS target_deadline_label,
  c.issue || ' [' || CASE WHEN gs % 3 = 0 THEN 'Walang Klase' ELSE 'May Klase' END || ']' AS indicator_description,
  'Confirmed Done',
  'Confirmed Done',
  (ARRAY[
    'Nagawa na ng maayos at malamig/maayos na ulit sa klase.',
    'Verified fixed — checked on-site and working properly.',
    'Completed on time before target deadline. Good response!',
    'Naayos na ng maintenance at malinis na ang lugar.',
    'Tested after repair; no further issue observed.'
  ])[((gs - 1) % 5) + 1] AS feedback_sample,
  CASE
    WHEN gs % 3 = 0 THEN 'No Class Rule (Walang Klase): Not Urgent (Low) within 3 days. Routed to ' || c.unit || '.'
    WHEN b.building IN ('Main Academic Building', 'Computer & IT Lab Wing') OR (gs % 2 = 1)
      THEN 'Classroom Rule (1 Classroom Affected, May Klase): Urgent (High) within 4 hours. Routed to ' || c.unit || '.'
    ELSE 'Standard Area Rule: Normal (Medium) within 24 hours. Routed to ' || c.unit || '.'
  END AS rule_applied,
  TRUE,
  TIMESTAMPTZ '2026-12-01 08:00:00+08' + (gs * INTERVAL '7 minutes')
FROM generate_series(1, 1000) AS gs
CROSS JOIN LATERAL (
  SELECT (ARRAY[
    'Main Academic Building',
    'Computer & IT Lab Wing',
    'Library Building',
    'Administration & Registrar',
    'Student Restrooms / CR',
    'Canteen & Campus Grounds'
  ])[((gs - 1) % 6) + 1] AS building
) AS b
CROSS JOIN LATERAL (
  SELECT * FROM (VALUES
    (1, 'Air Conditioning / HVAC', 'Maintenance 1', 'Split-type AC unit not cooling'),
    (2, 'Electrical / Lighting', 'Maintenance 1', 'Flickering LED ceiling tube above whiteboard'),
    (3, 'Plumbing / Water', 'Maintenance 2', 'Sink faucet continuously leaking'),
    (4, 'Sanitation / Cleaning', 'Maintenance 2', 'Restroom floor wet and needs immediate sanitation'),
    (5, 'Structural / Furniture', 'Maintenance 3', 'Broken student armchair backrest weld'),
    (6, 'IT / Projector Hardware', 'Maintenance 3', 'Ceiling projector HDMI input showing no signal'),
    (7, 'Library', 'Maintenance 3', 'Study table reading lamp flickering')
  ) AS t(idx, category, unit, issue)
  WHERE t.idx = ((gs - 1) % 7) + 1
) AS c
ON CONFLICT (code) DO NOTHING;
