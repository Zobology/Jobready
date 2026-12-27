ALTER TABLE notification_outbox
  ALTER COLUMN recipient_id DROP NOT NULL,
  ADD COLUMN manufacturing_email text,
  DROP CONSTRAINT notification_outbox_event_type_check,
  ADD CONSTRAINT notification_recipient_check CHECK (
    CASE WHEN event_type IN ('manufacturing_business', 'manufacturing_freelancer')
      THEN recipient_id IS NULL AND manufacturing_email IS NOT NULL
      ELSE recipient_id IS NOT NULL AND manufacturing_email IS NULL END
  );

ALTER TABLE notification_outbox ADD CONSTRAINT notification_outbox_event_type_check
  CHECK (event_type IN (
    'candidate_welcome', 'assessment_submitted', 'password_reset', 'review_assigned',
    'reviewer_application_received', 'reviewer_approved', 'reviewer_rejected',
    'results_ready', 'intern_email_verification', 'manufacturing_business', 'manufacturing_freelancer'
  ));

CREATE UNIQUE INDEX manufacturing_welcome_once ON notification_outbox (event_type, manufacturing_email)
  WHERE manufacturing_email IS NOT NULL;
