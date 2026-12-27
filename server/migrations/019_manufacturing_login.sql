ALTER TABLE notification_outbox
  DROP CONSTRAINT notification_recipient_check,
  DROP CONSTRAINT notification_outbox_event_type_check,
  ADD CONSTRAINT notification_recipient_check CHECK (
    CASE WHEN event_type IN ('manufacturing_business', 'manufacturing_freelancer', 'manufacturing_login')
      THEN recipient_id IS NULL AND manufacturing_email IS NOT NULL
      ELSE recipient_id IS NOT NULL AND manufacturing_email IS NULL END
  ),
  ADD CONSTRAINT notification_outbox_event_type_check CHECK (event_type IN (
    'candidate_welcome', 'assessment_submitted', 'password_reset', 'review_assigned',
    'reviewer_application_received', 'reviewer_approved', 'reviewer_rejected',
    'results_ready', 'intern_email_verification', 'manufacturing_business', 'manufacturing_freelancer',
    'manufacturing_login'
  ));

DROP INDEX manufacturing_welcome_once;
CREATE UNIQUE INDEX manufacturing_welcome_once ON notification_outbox (event_type, manufacturing_email)
  WHERE event_type IN ('manufacturing_business', 'manufacturing_freelancer');

CREATE TABLE manufacturing_login_links (
  token_hash text PRIMARY KEY,
  email text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('business','freelancer')),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '30 minutes'
);
