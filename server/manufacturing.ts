import { Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import type { Pool } from 'pg'
import { z } from 'zod'
import { categories, specialties } from '../src/manufacturingData.js'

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
    kind: z.literal('business'), company: field(160), description: field(500),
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
      res.status(400).json({ error: 'Check your contact details, location and selected specialties.' })
      return
    }
    const data = parsed.data
    const project = data.kind === 'business' ? data : null
    await pool.query(`INSERT INTO manufacturing_registrations
      (kind,email,contact_name,phone,location,specialties,company,description,category,brief,submission_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
      [data.kind, data.email, data.name, data.phone, data.location, data.skills,
        project?.company, project?.description, project?.category, project?.brief, data.submissionId])
    res.sendStatus(204)
  })
  return router
}
