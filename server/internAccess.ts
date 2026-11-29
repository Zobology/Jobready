import { createHash, randomBytes } from 'node:crypto'
import { pool, transaction } from './db.js'

export const internAdminEmail = '28-laiba.arzoo@fiib.edu.in'
const hashToken = (token: string) => createHash('sha256').update(token).digest('hex')

export async function requestInternVerification(firstName: string, lastName: string) {
  await transaction(async (client) => {
    const grant = (await client.query<{ revoked_at: Date | null; verified_at: Date | null; expires_at: Date | null }>(
      'select revoked_at, verified_at, expires_at from intern_admin_access where email=$1 for update',
      [internAdminEmail],
    )).rows[0]
    if (!grant || grant.revoked_at || grant.verified_at || (grant.expires_at && grant.expires_at.getTime() > Date.now())) return

    // A placeholder account lets the existing notification worker deliver the verification email.
    // It has no usable password and cannot open a session before verification.
    const recipient = (await client.query<{ id: string }>(
      `insert into users (email, password_hash, first_name, last_name, role)
       values ($1, 'pending-email-verification', $2, $3, 'intern')
       on conflict (email) do update set email=excluded.email
         where users.role in ('candidate', 'intern')
       returning id`,
      [internAdminEmail, firstName, lastName],
    )).rows[0]
    if (!recipient) return

    await client.query(
      "delete from notification_outbox where recipient_id=$1 and event_type='intern_email_verification' and sent_at is null",
      [recipient.id],
    )
    const token = randomBytes(32).toString('base64url')
    await client.query(
      "update intern_admin_access set first_name=$2, last_name=$3, token_hash=$4, expires_at=now()+interval '30 minutes' where email=$1",
      [internAdminEmail, firstName, lastName, hashToken(token)],
    )
    await client.query(
      `insert into notification_outbox(recipient_id,event_type,payload)
       values($1,'intern_email_verification',jsonb_build_object('token',$2::text,'subject','Verify your Zobology email'))`,
      [recipient.id, token],
    )
  })
}

export async function verifyInternEmail(token: string, passwordHash: string) {
  return transaction(async (client) => {
    const grant = (await client.query<{ first_name: string; last_name: string }>(
      `select first_name, last_name from intern_admin_access
       where email=$1 and token_hash=$2 and expires_at > now() and verified_at is null and revoked_at is null for update`,
      [internAdminEmail, hashToken(token)],
    )).rows[0]
    if (!grant) return false

    const account = (await client.query<{ id: string }>(
      `update users set role='intern', password_hash=$2, first_name=$3, last_name=$4, updated_at=now()
       where email=$1 and role in ('candidate', 'intern') returning id`,
      [internAdminEmail, passwordHash, grant.first_name, grant.last_name],
    )).rows[0]
    if (!account) return false
    await client.query('delete from user_sessions where user_id=$1', [account.id])
    await client.query('update intern_admin_access set verified_at=now(), token_hash=null, expires_at=null where email=$1', [internAdminEmail])
    await client.query(
      `insert into audit_log (actor_id, action, entity_type, entity_id)
       values ($1::uuid, 'intern_admin_email_verified', 'user', ($1::uuid)::text)`,
      [account.id],
    )
    return true
  })
}

export async function getInternAccess() {
  const { rows: [grant] } = await pool.query(
    `select email::text, verified_at as "verifiedAt", revoked_at as "revokedAt" from intern_admin_access where email=$1`,
    [internAdminEmail],
  )
  return grant
}

export async function revokeInternAccess(actorId: string) {
  await transaction(async (client) => {
    const { rowCount } = await client.query(
      'update intern_admin_access set revoked_at=now(), token_hash=null, expires_at=null where email=$1 and revoked_at is null',
      [internAdminEmail],
    )
    if (!rowCount) return
    await client.query(
      `delete from notification_outbox n using users u where n.recipient_id=u.id and u.email=$1
       and n.event_type='intern_email_verification' and n.sent_at is null`,
      [internAdminEmail],
    )
    await client.query(
      "delete from user_sessions where user_id in (select id from users where email=$1 and role='intern')",
      [internAdminEmail],
    )
    await client.query(
      `insert into audit_log (actor_id, action, entity_type, entity_id, metadata)
       values ($1, 'intern_admin_access_revoked', 'intern_admin_access', $2::text, jsonb_build_object('email',$2::text))`,
      [actorId, internAdminEmail],
    )
  })
}
