CREATE TABLE manufacturing_registrations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  submission_id uuid NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('freelancer', 'business')),
  email text NOT NULL,
  contact_name text NOT NULL,
  phone text NOT NULL,
  location text NOT NULL,
  specialties text[] NOT NULL,
  company text,
  description text,
  category text,
  brief text,
  created_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);

CREATE UNIQUE INDEX manufacturing_freelancer_email
  ON manufacturing_registrations (email) WHERE kind = 'freelancer';
