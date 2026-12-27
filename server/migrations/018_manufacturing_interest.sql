ALTER TABLE manufacturing_registrations
  ADD COLUMN project_start date,
  ADD COLUMN duration integer CHECK (duration > 0),
  ADD COLUMN duration_unit text CHECK (duration_unit IN ('days', 'weeks', 'months', 'years'));

CREATE TABLE manufacturing_interest_sessions (
  token uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  freelancer_id bigint NOT NULL REFERENCES manufacturing_registrations(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours'
);

CREATE TABLE manufacturing_interests (
  freelancer_id bigint NOT NULL REFERENCES manufacturing_registrations(id) ON DELETE CASCADE,
  project_id bigint NOT NULL REFERENCES manufacturing_registrations(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (freelancer_id, project_id)
);
