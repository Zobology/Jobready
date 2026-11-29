alter table candidate_profiles add column college text;

create table intern_admin_access (
  email citext primary key,
  first_name text,
  last_name text,
  token_hash text unique,
  expires_at timestamptz,
  verified_at timestamptz,
  revoked_at timestamptz
);

insert into intern_admin_access (email) values ('28-laiba.arzoo@fiib.edu.in');

alter table notification_outbox drop constraint notification_outbox_event_type_check;
alter table notification_outbox add constraint notification_outbox_event_type_check
  check (event_type in (
    'candidate_welcome', 'assessment_submitted', 'password_reset', 'review_assigned',
    'reviewer_application_received', 'reviewer_approved', 'reviewer_rejected',
    'results_ready', 'intern_email_verification'
  ));

alter table password_reset_tokens add column issued_role text;
