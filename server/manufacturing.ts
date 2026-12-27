import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { Pool } from 'pg'
import { z } from 'zod'
import { categories, specialties, safeLocation, projectListing, durationUnits, type OpenProject } from '../src/manufacturingData.js'

const field = (max: number) => z.string().trim().min(1).max(max)
const skills = Object.values(specialties).flat()
const contact = z.object({
  submissionId: z.uuid(),
  name: field(120),
  email: field(254).email().toLowerCase(),
  phone: field(30).regex(/^[+\d(). -]+$/).refine(value => /^(?:\D*\d){7,15}\D*$/.test(value)),
  location: field(180),
  skills: z.array(z.enum(skills)).min(1).max(skills.length).transform(values => [...new Set(values)]),
})
export const registration = z.discriminatedUnion('kind', [
  contact.extend({ kind: z.literal('freelancer') }),
  contact.extend({
    kind: z.literal('business'), location: field(180).refine(safeLocation), company: field(160), description: field(500),
    startDate: z.iso.date(), duration: z.coerce.number().int().positive().max(2147483647),
    durationUnit: z.enum(durationUnits),
    category: z.enum(categories), brief: field(3000),
  }),
])

export function manufacturingRouter(pool: Pick<Pool, 'query'>) {
  const router = Router()
  router.get('/', async (_req, res) => {
    const result = await pool.query(`SELECT
      count(*) FILTER (WHERE kind = 'freelancer')::int AS freelancers,
      count(*) FILTER (WHERE kind = 'business' AND closed_at IS NULL)::int AS jobs
      FROM manufacturing_registrations`)
    res.set('Cache-Control', 'no-store').json(result.rows[0])
  })
  router.post('/', rateLimit({ windowMs: 900000, limit: 15 }), async (req, res) => {
    const parsed = registration.safeParse(req.body)
    if (!parsed.success) {
      res.status(400).json({ error: 'Check your contact details, location, specialties and any project dates or duration.' })
      return
    }
    const data = parsed.data
    const project = data.kind === 'business' ? data : null
    await pool.query(`WITH saved AS (INSERT INTO manufacturing_registrations
      (kind,email,contact_name,phone,location,specialties,company,description,category,brief,submission_id,project_start,duration,duration_unit)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT DO NOTHING
      RETURNING email, kind)
      INSERT INTO notification_outbox (manufacturing_email, event_type)
      SELECT email, 'manufacturing_' || kind FROM saved ON CONFLICT DO NOTHING`,
      [data.kind, data.email, data.name, data.phone, data.location, data.skills,
        project?.company, project?.description, project?.category, project?.brief, data.submissionId,
        project?.startDate, project?.duration, project?.durationUnit])
    res.set('Cache-Control', 'no-store')
    if (project) {
      const result = await pool.query<{ skill: string; total: number }>(`
        SELECT skill, count(*)::int AS total
        FROM manufacturing_registrations CROSS JOIN LATERAL unnest(specialties) AS skill
        WHERE kind = 'freelancer' AND closed_at IS NULL GROUP BY skill`)
      res.json({ counts: Object.fromEntries(result.rows.map(row => [row.skill, row.total])) })
    } else {
      const session = await pool.query<{ token: string; freelancer_id: string }>(`
        WITH expired AS (DELETE FROM manufacturing_interest_sessions WHERE expires_at <= now())
        INSERT INTO manufacturing_interest_sessions (freelancer_id)
        SELECT id FROM manufacturing_registrations
        WHERE kind = 'freelancer' AND email = $1 AND closed_at IS NULL
          AND regexp_replace(phone, '[^0-9]', '', 'g') = $2
        RETURNING token, freelancer_id`, [data.email, data.phone.replace(/\D/g, '')])
      const access = session.rows[0]
      if (!access) {
        res.status(409).json({ error: 'Please use the email and phone number from your original registration.' })
        return
      }
      const result = await pool.query<OpenProject>(`
        SELECT p.id::text, p.location, p.specialties AS skills, i.project_id IS NOT NULL AS interested
        FROM manufacturing_registrations p
        LEFT JOIN manufacturing_interests i ON i.project_id = p.id AND i.freelancer_id = $1
        WHERE p.kind = 'business' AND p.closed_at IS NULL ORDER BY p.created_at DESC`, [access.freelancer_id])
      res.json({ token: access.token, projects: result.rows.map(row => ({
        ...projectListing(row), id: row.id, interested: row.interested,
      })) })
    }
  })
  router.post('/interest', rateLimit({ windowMs: 60000, limit: 60 }), async (req, res) => {
    const input = z.object({ token: z.uuid(), projectId: z.string().regex(/^[1-9][0-9]{0,17}$/) }).safeParse(req.body)
    if (!input.success) {
      res.status(400).json({ error: 'Invalid project or registration.' })
      return
    }
    const result = await pool.query(`
      WITH eligible AS (
        SELECT s.freelancer_id, p.id AS project_id
        FROM manufacturing_interest_sessions s
        JOIN manufacturing_registrations f ON f.id = s.freelancer_id
        JOIN manufacturing_registrations p ON p.id = $2
        WHERE s.token = $1 AND s.expires_at > now() AND f.kind = 'freelancer'
          AND p.kind = 'business' AND p.closed_at IS NULL AND f.closed_at IS NULL
        FOR SHARE OF p, f
      ), saved AS (
        INSERT INTO manufacturing_interests (freelancer_id, project_id)
        SELECT freelancer_id, project_id FROM eligible ON CONFLICT DO NOTHING
      ) SELECT 1 FROM eligible`, [input.data.token, input.data.projectId])
    if (!result.rows.length) {
      res.status(409).json({ error: 'This project is closed or your session expired. Register again to refresh the list.' })
      return
    }
    res.sendStatus(204)
  })
  return router
}
