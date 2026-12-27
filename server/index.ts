import { manufacturingRouter } from './manufacturing.js'
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import bcrypt from 'bcryptjs'
import cookieParser from 'cookie-parser'
import express from 'express'
import rateLimit from 'express-rate-limit'
import helmet from 'helmet'
import multer from 'multer'
import { z } from 'zod'
import { activeAccount, authenticate, createSession, destroySession, requireRole, requireUser } from './auth.js'
import type { AuthenticatedUser } from './auth.js'
import { pool, transaction } from './db.js'
import { loadPortalState } from './state.js'
import { readFile, storageConfigured, uploadFile } from './storage.js'
import { extractResumeSignals } from './resume.js'
import { buildSampleWorkbook, type DataVariant } from './sampleData.js'
import type { InternReport } from '../src/portalAccess.js'
import { buildCoachingPlan, coachingProgressStatus } from '../src/coaching.js'
import { calibrationSummary, processAssessmentAiReview, processPendingAiReviews, recordHumanCalibration, type RubricScores } from './aiReview.js'
import { loadInternDirectory, internDirectoryFilters } from './internDirectory.js'
import { getInternAccess, internAdminEmail, requestInternVerification, revokeInternAccess, verifyInternEmail } from './internAccess.js'
import { expireOverdueMentorReviews } from './reviewExpiry.js'

const app = express()
const port = Number(process.env.PORT ?? 10000)
const appUrl = process.env.APP_URL?.replace(/\/$/, '')
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 1 },
  fileFilter: (_request, file, callback) => {
    const allowed = /^(audio\/(webm|ogg|mpeg|mp4)|application\/(pdf|msword|vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet)))$/
    if (allowed.test(file.mimetype)) callback(null, true)
    else callback(new Error('Unsupported file type'))
  },
})

app.set('trust proxy', 1)
app.use(helmet({ contentSecurityPolicy: false }))
app.use(express.json({ limit: '12mb' }))
app.use(cookieParser())
app.use(authenticate)
app.use((request, response, next) => {
  if (process.env.NODE_ENV !== 'production' || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method)) return next()
  const allowedOrigins = new Set([appUrl, process.env.RENDER_EXTERNAL_URL?.replace(/\/$/, '')].filter(Boolean))
  if (!allowedOrigins.size || allowedOrigins.has(request.get('origin'))) return next()
  response.status(403).json({ error: 'Invalid request origin' })
})

const authLimit = rateLimit({ windowMs: 15 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false })
const passwordResetLimit = rateLimit({ windowMs: 15 * 60_000, limit: 5, standardHeaders: true, legacyHeaders: false })
const dataDownloadLimit = rateLimit({ windowMs: 60_000, limit: 30, standardHeaders: true, legacyHeaders: false })
const credentialsSchema = z.object({ email: z.string().email().max(254), password: z.string().min(8).max(128) })
const publicUser = (user: AuthenticatedUser) => ({
  id: user.id,
  email: user.email,
  firstName: user.first_name ?? '',
  lastName: user.last_name ?? '',
  role: user.role,
})
const linkedinProfileSchema = z.string().trim().url().max(500).refine((value) => {
  const hostname = new URL(value).hostname.toLowerCase()
  return hostname === 'linkedin.com' || hostname.endsWith('.linkedin.com')
}, 'Enter a valid LinkedIn profile URL')
const signupBaseSchema = credentialsSchema.extend({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  confirmPassword: z.string().min(8).max(128),
})
const signupSchema = z.discriminatedUnion('role', [
  signupBaseSchema.extend({ role: z.literal('candidate') }),
  signupBaseSchema.extend({
    role: z.literal('reviewer'),
    linkedinProfile: linkedinProfileSchema,
    roleIds: z.array(z.string()).min(1).max(5),
    industryIds: z.array(z.string()).min(1).max(5),
  }),
]).superRefine((input, context) => {
  if (input.password !== input.confirmPassword) context.addIssue({ code: 'custom', path: ['confirmPassword'], message: 'The passwords do not match' })
})

app.use('/api/manufacturing', manufacturingRouter(pool))

app.get('/api/health', async (_request, response, next) => {
  try {
    await pool.query('select 1')
    response.json({ status: 'ok', database: 'connected', storage: storageConfigured() })
  } catch (error) { next(error) }
})

app.get('/api/assessment-data/core-data-understanding', requireRole('candidate', 'reviewer', 'admin'), dataDownloadLimit, async (request, response, next) => {
  try {
    const query = z.object({
      role: z.string().trim().min(1).max(120),
      industry: z.string().trim().min(1).max(120),
      level: z.string().trim().min(1).max(80),
      education: z.string().trim().min(1).max(160),
      experienceType: z.enum(['fresher', 'experienced']),
      variant: z.enum(['commercial', 'operations', 'people', 'customer', 'technology', 'analytical', 'general']),
      exercise: z.enum(['core', 'role', 'industry']).default('core'),
    }).parse(request.query)
    const workbook = await buildSampleWorkbook({ ...query, variant: query.variant as DataVariant })
    const fileName = `zobology-${query.role}-${query.industry}-data-exercise.xlsx`.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/-+/g, '-')
    response.setHeader('content-type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    response.setHeader('content-disposition', `attachment; filename="${fileName}"`)
    response.setHeader('cache-control', 'private, max-age=300')
    response.send(workbook)
  } catch (error) { next(error) }
})

app.post('/api/auth/signup', authLimit, async (request, response, next) => {
  try {
    const input = signupSchema.parse(request.body)
    if (input.email.toLowerCase() === internAdminEmail) {
      await requestInternVerification(input.firstName, input.lastName)
      return response.status(202).json({ verificationRequired: true })
    }
    const passwordHash = await bcrypt.hash(input.password, 12)
    const userId = await transaction(async (client) => {
      const inserted = await client.query<{ id: string }>(
        'insert into users (email, password_hash, first_name, last_name, role) values ($1, $2, $3, $4, $5) returning id',
        [input.email.toLowerCase(), passwordHash, input.firstName, input.lastName, input.role],
      )
      if (input.role === 'reviewer') {
        await client.query(
          'insert into reviewer_profiles (user_id, role_ids, industry_ids, linkedin_url) values ($1, $2, $3, $4)',
          [inserted.rows[0].id, input.roleIds, input.industryIds, input.linkedinProfile],
        )
        await client.query(
          `insert into notification_outbox (recipient_id, event_type, payload)
           values ($1, 'reviewer_application_received', jsonb_build_object('subject', 'We received your mentor application'))`,
          [inserted.rows[0].id],
        )
      } else {
        await client.query(
          `insert into notification_outbox (recipient_id, event_type, payload)
           values ($1, 'candidate_welcome', jsonb_build_object('subject', 'Welcome to Zobology'))`,
          [inserted.rows[0].id],
        )
      }
      return inserted.rows[0].id
    })
    if (!await createSession(userId, passwordHash, response)) return response.status(409).json({ error: 'Account changed. Please sign in.' })
    const user: AuthenticatedUser = { id: userId, email: input.email.toLowerCase(), first_name: input.firstName, last_name: input.lastName, role: input.role }
    response.status(201).json({ state: await loadPortalState(user), user: publicUser(user) })
  } catch (error) {
    if ((error as { code?: string }).code === '23505') return response.status(409).json({ error: 'An account with this email already exists' })
    next(error)
  }
})

app.post('/api/auth/signin', authLimit, async (request, response, next) => {
  try {
    const input = credentialsSchema.parse(request.body)
    const result = await pool.query<{ id: string; email: string; first_name: string | null; last_name: string | null; password_hash: string; role: AuthenticatedUser['role'] }>(
      `select id, email::text, first_name, last_name, password_hash, role from users u where email = $1 and ${activeAccount}`,
      [input.email.toLowerCase()],
    )
    const user = result.rows[0]
    if (!user || !await bcrypt.compare(input.password, user.password_hash)) return response.status(401).json({ error: 'Email or password is incorrect' })
    if (!await createSession(user.id, user.password_hash, response)) return response.status(401).json({ error: 'Email or password is incorrect' })
    response.json({ state: await loadPortalState(user), user: publicUser(user) })
  } catch (error) { next(error) }
})

const resetRequestSchema = z.object({ email: z.string().email().max(254) })
const resetPasswordSchema = z.object({
  token: z.string().min(20).max(500),
  password: z.string().min(8).max(128),
})
const hashResetToken = (token: string) => createHash('sha256').update(token).digest('hex')

app.post('/api/auth/verify-intern-email', passwordResetLimit, async (request, response, next) => {
  try {
    const input = resetPasswordSchema.extend({ password: z.string().min(12).max(72).refine((password) => Buffer.byteLength(password) <= 72) }).parse(request.body)
    if (!await verifyInternEmail(input.token, await bcrypt.hash(input.password, 12))) {
      return response.status(400).json({ error: 'This verification link is invalid or has expired.' })
    }
    response.status(204).end()
  } catch (error) { next(error) }
})

app.post('/api/auth/forgot-password', passwordResetLimit, async (request, response, next) => {
  try {
    const input = resetRequestSchema.parse(request.body)
    const user = (await pool.query<{ id: string; role: AuthenticatedUser['role'] }>(
      `select id, role from users u where email=$1 and (role in ('candidate','reviewer') or (role='intern' and ${activeAccount}))`,
      [input.email.toLowerCase()],
    )).rows[0]
    if (user) {
      const token = randomBytes(32).toString('base64url')
      await transaction(async (client) => {
        await client.query('update password_reset_tokens set used_at=now() where user_id=$1 and used_at is null', [user.id])
        await client.query(
          `insert into password_reset_tokens(user_id,token_hash,issued_role,expires_at) values($1,$2,$3,now()+interval '60 minutes')`,
          [user.id, hashResetToken(token), user.role],
        )
        await client.query(
          `insert into notification_outbox(recipient_id,event_type,payload)
           values($1,'password_reset',jsonb_build_object('token',$2::text,'subject','Reset your Zobology password'))`,
          [user.id, token],
        )
      })
    }
    response.status(202).json({ message: 'If an eligible account exists for this email, a reset link will be sent shortly.' })
  } catch (error) { next(error) }
})

app.post('/api/auth/reset-password', passwordResetLimit, async (request, response, next) => {
  try {
    const input = resetPasswordSchema.parse(request.body)
    const passwordHash = await bcrypt.hash(input.password, 12)
    const reset = await transaction(async (client) => {
      const record = (await client.query<{ id: string; user_id: string }>(
        `select id,user_id from password_reset_tokens
         where token_hash=$1 and used_at is null and expires_at > now()
         for update`,
        [hashResetToken(input.token)],
      )).rows[0]
      if (!record) return false
      const updated = await client.query(
        `update users u set password_hash=$1,updated_at=now() where id=$2 and (
          u.role in ('candidate','reviewer') or (u.role='intern' and exists (
            select 1 from intern_admin_access access join password_reset_tokens token on token.id=$3
            where access.email=u.email and access.verified_at is not null and access.revoked_at is null and token.issued_role='intern'
          ))
        )`,
        [passwordHash, record.user_id, record.id],
      )
      if (!updated.rowCount) return false
      await client.query('update password_reset_tokens set used_at=now() where user_id=$1 and used_at is null', [record.user_id])
      await client.query('delete from user_sessions where user_id=$1', [record.user_id])
      await client.query(
        `insert into audit_log(action,entity_type,entity_id,metadata)
         values('password_reset_completed','user',$1,jsonb_build_object('reset_token_id',$2::uuid))`,
        [record.user_id, record.id],
      )
      return true
    })
    if (!reset) return response.status(400).json({ error: 'This password reset link is invalid or has expired.' })
    response.status(204).end()
  } catch (error) { next(error) }
})

app.post('/api/auth/signout', requireUser, async (request, response, next) => {
  try { await destroySession(request, response); response.status(204).end() } catch (error) { next(error) }
})

app.get('/api/state', requireUser, async (request, response, next) => {
  try {
    if (request.user!.role !== 'intern') await expireOverdueMentorReviews()
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

app.get('/api/admin/intern-access', requireRole('admin'), async (_request, response, next) => {
  try { response.set('Cache-Control', 'no-store').json(await getInternAccess()) } catch (error) { next(error) }
})

app.delete('/api/admin/intern-access', requireRole('admin'), async (request, response, next) => {
  try {
    await revokeInternAccess(request.user!.id)
    response.set('Cache-Control', 'no-store').json(await getInternAccess())
  } catch (error) { next(error) }
})

app.get('/api/intern/candidates', requireRole('intern'), async (request, response, next) => {
  try {
    const directory = await loadInternDirectory(internDirectoryFilters.parse(request.query))
    response.set('Cache-Control', 'no-store').json(directory)
  } catch (error) { next(error) }
})

app.get('/api/intern/assessments/:id/report', requireRole('intern'), async (request, response, next) => {
  try {
    const id = z.string().uuid().parse(request.params.id)
    const { rows: [assessment] } = await pool.query<{
      profile_snapshot: InternReport['profile']
      role_snapshot: InternReport['role']
      industry_snapshot: InternReport['industry']
      questions: InternReport['questions']
      final_answers: InternReport['answers']
    }>(
      `select a.profile_snapshot, a.role_snapshot, a.industry_snapshot, a.questions, a.final_answers
       from assessments a join users u on u.id = a.candidate_id
       where a.id = $1 and u.role = 'candidate' and a.status = 'published'
         and jsonb_typeof(a.final_answers) = 'object'`,
      [id],
    )
    if (!assessment) return response.status(404).json({ error: 'Published report not found' })
    const { name, level } = assessment.profile_snapshot
    const { name: roleName, coreWeight, roleWeight, industryWeight, competencies } = assessment.role_snapshot
    const { name: industryName, contexts } = assessment.industry_snapshot
    const report: InternReport = {
      profile: { name, level },
      role: { name: roleName, coreWeight, roleWeight, industryWeight, competencies },
      industry: { name: industryName, contexts },
      questions: assessment.questions.map(({ id, dimension, competency, responseType }) => ({ id, dimension, competency, responseType })),
      answers: Object.fromEntries(Object.entries(assessment.final_answers).map(([key, { score, feedback }]) => [key, { score, feedback }])),
    }
    response.set('Cache-Control', 'no-store').json(report)
  } catch (error) { next(error) }
})

const profileSchema = z.object({
  name: z.string().min(1).max(120), education: z.string().min(1).max(160),
  experienceType: z.enum(['fresher', 'experienced']), experienceYears: z.string().max(10),
  roleId: z.string().min(1), industryId: z.string().min(1), level: z.string().min(1).max(80),
  college: z.string().trim().max(160).optional(),
  resumeName: z.string().max(255), resumeKey: z.string().max(1000).optional(),
  resumeSignals: z.array(z.string().max(100)).max(20).optional(),
})

app.put('/api/candidate/profile', requireRole('candidate'), async (request, response, next) => {
  try {
    const profile = profileSchema.parse(request.body)
    await pool.query(
      `insert into candidate_profiles (user_id, full_name, education, experience_type, experience_years, target_role_id, target_industry_id, target_level, resume_key, college)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (user_id) do update set full_name=excluded.full_name, education=excluded.education,
       experience_type=excluded.experience_type, experience_years=excluded.experience_years,
       target_role_id=excluded.target_role_id, target_industry_id=excluded.target_industry_id,
       target_level=excluded.target_level, resume_key=excluded.resume_key,
       college=coalesce(excluded.college, candidate_profiles.college), updated_at=now()`,
      [request.user!.id, profile.name, profile.education, profile.experienceType, profile.experienceYears || null, profile.roleId, profile.industryId, profile.level, profile.resumeKey ?? null, profile.college ?? null],
    )
    response.status(204).end()
  } catch (error) { next(error) }
})

app.post('/api/uploads/:kind', requireRole('candidate', 'reviewer'), upload.single('file'), async (request, response, next) => {
  try {
    const kind = z.enum(['audio', 'resume', 'answer_spreadsheet']).parse(request.params.kind)
    if (request.user!.role === 'reviewer' && kind !== 'resume') return response.status(403).json({ error: 'Mentors can only upload a resume' })
    if (!request.file) return response.status(400).json({ error: 'File is required' })
    const validContentType = kind === 'audio'
      ? request.file.mimetype.startsWith('audio/')
      : kind === 'answer_spreadsheet'
        ? request.file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
        : ['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'].includes(request.file.mimetype)
    if (!validContentType) return response.status(400).json({ error: `The uploaded file is not valid for ${kind.replace('_', ' ')}` })
    if (kind === 'answer_spreadsheet' && (request.file.buffer[0] !== 0x50 || request.file.buffer[1] !== 0x4b)) {
      return response.status(400).json({ error: 'The uploaded workbook is not a valid .xlsx file' })
    }
    const key = await uploadFile(request.user!.id, kind, request.file)
    await pool.query(
      'insert into stored_files (owner_id, object_key, kind, content_type, original_name, size_bytes) values ($1,$2,$3,$4,$5,$6)',
      [request.user!.id, key, kind, request.file.mimetype, request.file.originalname, request.file.size],
    )
    if (request.user!.role === 'reviewer') await pool.query('update reviewer_profiles set resume_key=$1 where user_id=$2', [key, request.user!.id])
    response.status(201).json({ key, url: `/api/files/${encodeURIComponent(key)}` })
  } catch (error) { next(error) }
})

app.post('/api/candidate/resume-analysis', requireRole('candidate'), upload.single('file'), async (request, response, next) => {
  try {
    if (!request.file) return response.status(400).json({ error: 'Resume is required' })
    const analysis = await extractResumeSignals(request.file)
    const key = await uploadFile(request.user!.id, 'resume', request.file)
    await pool.query(
      'insert into stored_files (owner_id, object_key, kind, content_type, original_name, size_bytes) values ($1,$2,$3,$4,$5,$6)',
      [request.user!.id, key, 'resume', request.file.mimetype, request.file.originalname, request.file.size],
    )
    response.status(201).json({ key, signals: analysis.signals })
  } catch (error) { next(error) }
})

app.get('/api/files/:key', requireRole('candidate', 'reviewer', 'admin'), async (request, response, next) => {
  try {
    const key = decodeURIComponent(String(request.params.key))
    const access = await pool.query(
      `select sf.content_type from stored_files sf
       where sf.object_key = $1 and (
         sf.owner_id = $2 or $3 = 'admin' or exists (
           select 1 from review_assignments ra
           where ra.assessment_id = sf.assessment_id and ra.reviewer_id = $2
             and ra.status in ('accepted', 'in_review', 'completed')
         )
       )`,
      [key, request.user!.id, request.user!.role],
    )
    if (!access.rows[0]) return response.status(404).json({ error: 'File not found' })
    const object = await readFile(key)
    response.type(access.rows[0].content_type)
    if (object.ContentLength) response.setHeader('content-length', String(object.ContentLength))
    if (!object.Body) return response.status(404).end()
    for await (const chunk of object.Body as AsyncIterable<Uint8Array>) response.write(chunk)
    response.end()
  } catch (error) { next(error) }
})

const assessmentSchema = z.object({ profile: profileSchema, role: z.record(z.string(), z.unknown()), industry: z.record(z.string(), z.unknown()), questions: z.array(z.record(z.string(), z.unknown())).min(1).max(100), answers: z.record(z.string(), z.unknown()) })
const assessmentDraftSchema = assessmentSchema.extend({ currentQuestionIndex: z.number().int().min(0).max(99) })

app.put('/api/candidate/assessment-draft', requireRole('candidate'), async (request, response, next) => {
  try {
    const input = assessmentDraftSchema.parse(request.body)
    await pool.query(
      `insert into assessment_drafts(candidate_id,profile_snapshot,role_snapshot,industry_snapshot,questions,answers,current_question_index)
       values($1,$2,$3,$4,$5,$6,$7)
       on conflict(candidate_id) do update set profile_snapshot=excluded.profile_snapshot,role_snapshot=excluded.role_snapshot,
         industry_snapshot=excluded.industry_snapshot,questions=excluded.questions,answers=excluded.answers,
         current_question_index=excluded.current_question_index,updated_at=now()`,
      [request.user!.id, JSON.stringify(input.profile), JSON.stringify(input.role), JSON.stringify(input.industry), JSON.stringify(input.questions), JSON.stringify(input.answers), input.currentQuestionIndex],
    )
    response.status(204).end()
  } catch (error) { next(error) }
})

app.delete('/api/candidate/assessment-draft', requireRole('candidate'), async (request, response, next) => {
  try {
    await pool.query('delete from assessment_drafts where candidate_id=$1', [request.user!.id])
    response.status(204).end()
  } catch (error) { next(error) }
})

app.post('/api/candidate/assessments', requireRole('candidate'), async (request, response, next) => {
  try {
    const input = assessmentSchema.parse(request.body)
    const result = await transaction(async (client) => {
      const inserted = await client.query<{ id: string }>(
        `insert into assessments (candidate_id, profile_snapshot, role_snapshot, industry_snapshot, questions, answers)
         values ($1,$2,$3,$4,$5,$6) returning id`,
        [request.user!.id, JSON.stringify(input.profile), JSON.stringify(input.role), JSON.stringify(input.industry), JSON.stringify(input.questions), JSON.stringify(input.answers)],
      )
      const assessmentId = inserted.rows[0].id
      const storageKeys = [...JSON.stringify(input.answers).matchAll(/\/api\/files\/([^"\\]+)/g)].map((match) => decodeURIComponent(match[1]))
      if (input.profile.resumeKey) storageKeys.push(input.profile.resumeKey)
      if (storageKeys.length) await client.query('update stored_files set assessment_id = $1 where owner_id = $2 and object_key = any($3)', [assessmentId, request.user!.id, storageKeys])
      await client.query(
        `insert into notification_outbox (recipient_id, event_type, payload)
         values ($1, 'assessment_submitted', jsonb_build_object('assessment_id', $2::uuid, 'subject', 'We received your Zobology assessment'))`,
        [request.user!.id, assessmentId],
      )
      await client.query(`insert into audit_log (actor_id, action, entity_type, entity_id) values ($1,'assessment_submitted','assessment',$2)`, [request.user!.id, assessmentId])
      await client.query('delete from assessment_drafts where candidate_id=$1', [request.user!.id])
      return assessmentId
    })
    void processAssessmentAiReview(result).catch((error) => console.error('AI assessment review failed:', error))
    response.status(201).json({ id: result, state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) {
    if ((error as { code?: string }).code === '23505') return response.status(409).json({ error: 'You already have an active assessment for this role and industry' })
    next(error)
  }
})

const coachingPlanSchema = z.object({
  totalHours: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16), z.literal(24)]),
  expertHours: z.number().int().min(0).max(24),
  expertPreferences: z.array(z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    time: z.string().regex(/^\d{2}:\d{2}$/),
  })).max(24),
}).superRefine((input, context) => {
  if (input.expertHours > input.totalHours) context.addIssue({ code: 'custom', path: ['expertHours'], message: 'Expert hours cannot exceed total hours' })
  if (input.totalHours === 2 && input.expertHours !== 1) context.addIssue({ code: 'custom', path: ['expertHours'], message: 'The 2-hour interview plan requires one expert hour' })
  if (input.totalHours > 2 && (input.expertHours < 1 || input.expertHours >= input.totalHours)) context.addIssue({ code: 'custom', path: ['expertHours'], message: 'Roadmaps require at least one AI hour and one expert hour' })
  if (input.expertPreferences.length !== input.expertHours) context.addIssue({ code: 'custom', path: ['expertPreferences'], message: 'Provide one preference for every expert hour' })
  if (new Set(input.expertPreferences.map((preference) => preference.date)).size !== input.expertPreferences.length) context.addIssue({ code: 'custom', path: ['expertPreferences'], message: 'Expert sessions must be on different dates' })
  const today = new Date().toISOString().slice(0, 10)
  if (input.expertPreferences.some((preference) => preference.date < today)) context.addIssue({ code: 'custom', path: ['expertPreferences'], message: 'Expert-session preferences must use future dates' })
})

app.post('/api/candidate/assessments/:id/coaching-plan', requireRole('candidate'), async (request, response, next) => {
  try {
    const input = coachingPlanSchema.parse(request.body)
    await transaction(async (client) => {
      const assessment = (await client.query<{
        id: string
        status: string
        role_snapshot: Record<string, unknown>
        industry_snapshot: Record<string, unknown>
        questions: Parameters<typeof buildCoachingPlan>[0]['questions']
        final_answers: Parameters<typeof buildCoachingPlan>[0]['finalAnswers']
      }>(
        `select id,status,role_snapshot,industry_snapshot,questions,final_answers
         from assessments where id=$1 and candidate_id=$2 for update`,
        [request.params.id, request.user!.id],
      )).rows[0]
      if (!assessment) throw Object.assign(new Error('Assessment not found'), { status: 404 })
      if (assessment.status !== 'published' || !assessment.final_answers) throw Object.assign(new Error('Coaching is available after the final evaluation is published'), { status: 409 })
      const plan = buildCoachingPlan({
        assessmentId: assessment.id,
        roleName: String(assessment.role_snapshot.name ?? 'target role'),
        industryName: String(assessment.industry_snapshot.name ?? 'target industry'),
        questions: assessment.questions,
        finalAnswers: assessment.final_answers,
      }, input, 'AI-curated from mentor-validated assessment')
      await client.query(
        `insert into coaching_plans(assessment_id,candidate_id,total_hours,ai_hours,expert_hours,summary,focus_areas,sessions,status,curated_by)
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
         on conflict(assessment_id) do update set
           total_hours=excluded.total_hours,ai_hours=excluded.ai_hours,expert_hours=excluded.expert_hours,
           summary=excluded.summary,focus_areas=excluded.focus_areas,sessions=excluded.sessions,
           status=excluded.status,curated_by=excluded.curated_by,reviewed_by=null,reviewed_at=null,updated_at=now()`,
        [assessment.id, request.user!.id, plan.totalHours, plan.aiHours, plan.expertHours, plan.summary, JSON.stringify(plan.focusAreas), JSON.stringify(plan.sessions), plan.status, plan.curatedBy],
      )
      await client.query(
        `insert into audit_log(actor_id,action,entity_type,entity_id,metadata)
         values($1,'coaching_plan_selected','assessment',$2,jsonb_build_object('total_hours',$3::int,'ai_hours',$4::int,'expert_hours',$5::int))`,
        [request.user!.id, assessment.id, plan.totalHours, plan.aiHours, plan.expertHours],
      )
    })
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

app.put('/api/candidate/coaching-plans/:id/sessions/:sessionId/progress', requireRole('candidate'), async (request, response, next) => {
  try {
    const progressPercent = z.number().int().min(0).max(100).parse(request.body.progressPercent)
    await transaction(async (client) => {
      const plan = (await client.query<{ sessions: Array<{ id: string; mode: string }>; status: string }>(
        `select sessions,status from coaching_plans where id=$1 and candidate_id=$2 for update`,
        [request.params.id, request.user!.id],
      )).rows[0]
      if (!plan || plan.status !== 'published') throw Object.assign(new Error('Published coaching plan not found'), { status: 404 })
      const session = plan.sessions.find((item) => item.id === request.params.sessionId)
      if (!session || session.mode !== 'ai') throw Object.assign(new Error('Only AI self-paced module progress can be updated'), { status: 400 })
      const status = coachingProgressStatus(progressPercent)
      await client.query(
        `insert into coaching_session_progress(coaching_plan_id,candidate_id,session_id,progress_percent,status,completed_at)
         values($1,$2,$3,$4,$5,case when $5='completed' then now() else null end)
         on conflict(coaching_plan_id,session_id) do update set progress_percent=excluded.progress_percent,status=excluded.status,
           completed_at=case when excluded.status='completed' then coalesce(coaching_session_progress.completed_at,now()) else null end,updated_at=now()`,
        [request.params.id, request.user!.id, request.params.sessionId, progressPercent, status],
      )
    })
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

async function approveCoachingPlan(planId: string, actorId: string, role: 'reviewer' | 'admin') {
  await transaction(async (client) => {
    const updated = await client.query<{ assessment_id: string }>(
      `update coaching_plans cp set status='published',reviewed_by=$1,reviewed_at=now(),updated_at=now()
       where cp.id=$2 and cp.status='under_review' and (
         $3='admin' or exists (
           select 1 from review_assignments ra where ra.assessment_id=cp.assessment_id
             and ra.reviewer_id=$1 and ra.review_type='mentor' and ra.status='completed'
         )
       ) returning assessment_id`,
      [actorId, planId, role],
    )
    if (!updated.rows[0]) throw Object.assign(new Error('Coaching roadmap is unavailable or already reviewed'), { status: 409 })
    await client.query(`insert into audit_log(actor_id,action,entity_type,entity_id) values($1,'coaching_roadmap_approved','coaching_plan',$2)`, [actorId, planId])
  })
}

app.post('/api/reviewer/coaching-plans/:id/approve', requireRole('reviewer'), async (request, response, next) => {
  try {
    await approveCoachingPlan(String(request.params.id), request.user!.id, 'reviewer')
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

app.post('/api/admin/coaching-plans/:id/approve', requireRole('admin'), async (request, response, next) => {
  try {
    await approveCoachingPlan(String(request.params.id), request.user!.id, 'admin')
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

const reviewSchema = z.object({ questionReviews: z.record(z.string(), z.unknown()), status: z.enum(['in_review', 'completed']) })

app.post('/api/reviewer/reviews/:id/decision', requireRole('reviewer'), async (request, response, next) => {
  try {
    await expireOverdueMentorReviews()
    const decision = z.enum(['accept', 'decline']).parse(request.body.decision)
    await transaction(async (client) => {
      const assignment = (await client.query<{ id: string; assessment_id: string; status: string; ai_review_status: string }>(
        `select ra.id, ra.assessment_id, ra.status, a.ai_review_status
         from review_assignments ra
         join assessments a on a.id = ra.assessment_id
         where ra.id = $1 and ra.reviewer_id = $2 and ra.review_type = 'mentor'
         for update of ra, a`,
        [request.params.id, request.user!.id],
      )).rows[0]
      if (!assignment) throw Object.assign(new Error('Review opportunity not found'), { status: 404 })
      if (assignment.status !== 'available') throw Object.assign(new Error('This review opportunity is no longer available'), { status: 409 })
      if (!['completed', 'unavailable'].includes(assignment.ai_review_status)) throw Object.assign(new Error('The AI draft is still being prepared'), { status: 409 })

      if (decision === 'decline') {
        await client.query(`update review_assignments set status = 'declined' where id = $1`, [assignment.id])
        await client.query(
          `insert into audit_log(actor_id,action,entity_type,entity_id)
           values($1,'review_opportunity_declined','review_assignment',$2)`,
          [request.user!.id, assignment.id],
        )
        return
      }

      const active = await client.query<{ count: string }>(
        `select count(*) from review_assignments
         where assessment_id = $1 and review_type = 'mentor' and status in ('accepted', 'in_review', 'completed')`,
        [assignment.assessment_id],
      )
      if (Number(active.rows[0].count) >= 2) {
        await client.query(`update review_assignments set status = 'declined' where id = $1`, [assignment.id])
        throw Object.assign(new Error('Two mentors have already accepted this assessment'), { status: 409 })
      }

      await client.query(`update review_assignments set status='accepted',accepted_at=now() where id=$1`, [assignment.id])
      await client.query(`update assessments set status = 'under_review' where id = $1 and status = 'awaiting_review'`, [assignment.assessment_id])
      const accepted = await client.query<{ count: string }>(
        `select count(*) from review_assignments
         where assessment_id = $1 and review_type = 'mentor' and status in ('accepted', 'in_review', 'completed')`,
        [assignment.assessment_id],
      )
      if (Number(accepted.rows[0].count) >= 2) {
        await client.query(
          `update review_assignments set status = 'declined'
           where assessment_id = $1 and review_type = 'mentor' and status = 'available'`,
          [assignment.assessment_id],
        )
      }
      await client.query(
        `insert into audit_log(actor_id,action,entity_type,entity_id)
         values($1,'review_opportunity_accepted','review_assignment',$2)`,
        [request.user!.id, assignment.id],
      )
    })
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

app.put('/api/reviewer/reviews/:id', requireRole('reviewer'), async (request, response, next) => {
  try {
    await expireOverdueMentorReviews()
    const input = reviewSchema.parse(request.body)
    await transaction(async (client) => {
      if (input.status === 'completed') {
        const assessment = await client.query<{ questions: Array<{ id: string; rubric: string[] }>; ai_review_status: string }>(
          `select a.questions,a.ai_review_status from assessments a join review_assignments ra on ra.assessment_id=a.id
           where ra.id=$1 and ra.reviewer_id=$2 and ra.review_type='mentor'`,
          [request.params.id, request.user!.id],
        )
        const row = assessment.rows[0]
        if (!row || !['completed', 'unavailable'].includes(row.ai_review_status)) throw Object.assign(new Error('AI evaluation is not ready for mentor validation'), { status: 409 })
        const reviews = input.questionReviews as Record<string, { validated?: boolean; criteria?: Record<string, { score?: number }> }>
        const complete = row.questions.every((question) => reviews[question.id]?.validated && question.rubric.every((criterion) => {
          const score = reviews[question.id]?.criteria?.[criterion]?.score
          return Number.isInteger(score) && Number(score) >= 1 && Number(score) <= 4
        }))
        if (!complete) throw Object.assign(new Error('Validate every AI recommendation and rubric criterion before finalizing'), { status: 400 })
      }
      const updated = await client.query<{ assessment_id: string; rubric_scores: Record<string, { criteria?: Record<string, { score?: number }>; comment?: string }> }>(
        `update review_assignments set rubric_scores=$1, status=$2,
          started_at=coalesce(started_at, now()), completed_at=case when $2='completed' then now() else completed_at end
         where id=$3 and reviewer_id=$4 and review_type='mentor' and status in ('accepted', 'in_review') returning assessment_id, rubric_scores`,
        [JSON.stringify(input.questionReviews), input.status, request.params.id, request.user!.id],
      )
      if (!updated.rows[0]) {
        const existing = await client.query<{ status: string }>(
          `select status from review_assignments where id=$1 and reviewer_id=$2 and review_type='mentor'`,
          [request.params.id, request.user!.id],
        )
        if (existing.rows[0]?.status === 'completed') return
        if (existing.rows[0]) throw Object.assign(new Error('Accept this review before entering scores'), { status: 409 })
        throw Object.assign(new Error('Review not found'), { status: 404 })
      }
      if (input.status === 'completed') {
        await recordHumanCalibration(client, updated.rows[0].assessment_id, String(request.params.id), updated.rows[0].rubric_scores as RubricScores)
        const counts = await client.query<{ active: string; completed: string }>(
          `select
             count(*) filter (where status in ('accepted','in_review','completed')) active,
             count(*) filter (where status='completed') completed
           from review_assignments where assessment_id=$1 and review_type='mentor'`,
          [updated.rows[0].assessment_id],
        )
        const activeCount = Number(counts.rows[0].active)
        const completedCount = Number(counts.rows[0].completed)
        if (completedCount >= 2) {
          await client.query(`update assessments set status='adjudication' where id=$1`, [updated.rows[0].assessment_id])
        } else if (activeCount >= 2) {
          await client.query(`update assessments set status='under_review' where id=$1`, [updated.rows[0].assessment_id])
        } else {
          const assessment = (await client.query<{
            candidate_id: string
            questions: Array<{ id: string; rubric: string[] }>
            answers: Record<string, Record<string, unknown>>
          }>('select candidate_id,questions,answers from assessments where id=$1 for update', [updated.rows[0].assessment_id])).rows[0]
          const finalAnswers = scoreReview(assessment.questions, assessment.answers, updated.rows[0].rubric_scores)
          await client.query(
            `update assessments set status='published',final_answers=$1,adjudicated_at=now() where id=$2`,
            [JSON.stringify(finalAnswers), updated.rows[0].assessment_id],
          )
          await client.query(
            `update review_assignments set status='declined'
             where assessment_id=$1 and review_type='mentor' and status='available'`,
            [updated.rows[0].assessment_id],
          )
          await client.query(
            `insert into notification_outbox(recipient_id,event_type,payload)
             values($1,'results_ready',jsonb_build_object('assessment_id',$2::uuid,'subject','Your Zobology results are ready'))`,
            [assessment.candidate_id, updated.rows[0].assessment_id],
          )
          await client.query(
            `insert into audit_log(actor_id,action,entity_type,entity_id)
             values($1,'single_review_result_published','assessment',$2)`,
            [request.user!.id, updated.rows[0].assessment_id],
          )
        }
      }
    })
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

app.post('/api/admin/assessments/:id/review', requireRole('admin'), async (request, response, next) => {
  try {
    const reviewId = await transaction(async (client) => {
      const assessment = (await client.query<{ id: string; ai_review_status: string; rubric_scores: Record<string, unknown> }>(
        `select id,ai_review_status,coalesce(ai_review->'rubricScores','{}'::jsonb) rubric_scores
         from assessments where id=$1 for update`,
        [request.params.id],
      )).rows[0]
      if (!assessment) throw Object.assign(new Error('Assessment not found'), { status: 404 })
      if (!['completed', 'unavailable'].includes(assessment.ai_review_status)) {
        throw Object.assign(new Error('The AI evaluation must finish before calibration review can begin'), { status: 409 })
      }
      const existing = (await client.query<{ id: string }>(
        `select id from review_assignments
         where assessment_id=$1 and reviewer_id=$2 and review_type='admin'`,
        [assessment.id, request.user!.id],
      )).rows[0]
      let reviewId = existing?.id
      if (!reviewId) {
        const inserted = await client.query<{ id: string }>(
          `insert into review_assignments(assessment_id,reviewer_id,match_score,status,rubric_scores,review_type,accepted_at)
           values($1,$2,1,'accepted',$3,'admin',now()) returning id`,
          [assessment.id, request.user!.id, JSON.stringify(assessment.rubric_scores)],
        )
        reviewId = inserted.rows[0].id
        await client.query(
          `insert into audit_log(actor_id,action,entity_type,entity_id,metadata)
           values($1,'admin_review_started','assessment',$2,jsonb_build_object('review_id',$3::text))`,
          [request.user!.id, assessment.id, reviewId],
        )
      }
      const removed = await client.query(
        `update review_assignments set status='declined'
         where assessment_id=$1 and review_type='mentor' and status='available'`,
        [assessment.id],
      )
      if (removed.rowCount) {
        await client.query(
          `insert into audit_log(actor_id,action,entity_type,entity_id,metadata)
           values($1,'admin_review_claimed_unaccepted_assessment','assessment',$2,jsonb_build_object('review_id',$3::text,'mentor_opportunities_removed',$4::int))`,
          [request.user!.id, assessment.id, reviewId, removed.rowCount],
        )
      }
      return reviewId
    })
    response.json({ reviewId, state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

app.put('/api/admin/reviews/:id', requireRole('admin'), async (request, response, next) => {
  try {
    const input = reviewSchema.parse(request.body)
    await transaction(async (client) => {
      if (input.status === 'completed') {
        const assessment = await client.query<{ questions: Array<{ id: string; rubric: string[] }>; ai_review_status: string }>(
          `select a.questions,a.ai_review_status from assessments a
           join review_assignments ra on ra.assessment_id=a.id
           where ra.id=$1 and ra.reviewer_id=$2 and ra.review_type='admin'`,
          [request.params.id, request.user!.id],
        )
        const row = assessment.rows[0]
        if (!row || !['completed', 'unavailable'].includes(row.ai_review_status)) {
          throw Object.assign(new Error('AI evaluation is not ready for admin calibration'), { status: 409 })
        }
        const reviews = input.questionReviews as Record<string, { validated?: boolean; criteria?: Record<string, { score?: number }> }>
        const complete = row.questions.every((question) => reviews[question.id]?.validated && question.rubric.every((criterion) => {
          const score = reviews[question.id]?.criteria?.[criterion]?.score
          return Number.isInteger(score) && Number(score) >= 1 && Number(score) <= 4
        }))
        if (!complete) throw Object.assign(new Error('Validate every rubric criterion before finalizing the admin review'), { status: 400 })
      }
      const updated = await client.query<{ assessment_id: string; rubric_scores: RubricScores }>(
        `update review_assignments set rubric_scores=$1,status=$2,
          started_at=coalesce(started_at,now()),completed_at=case when $2='completed' then now() else completed_at end
         where id=$3 and reviewer_id=$4 and review_type='admin' and status in ('accepted','in_review')
         returning assessment_id,rubric_scores`,
        [JSON.stringify(input.questionReviews), input.status, request.params.id, request.user!.id],
      )
      if (!updated.rows[0]) {
        const existing = (await client.query<{ status: string }>(
          `select status from review_assignments where id=$1 and reviewer_id=$2 and review_type='admin'`,
          [request.params.id, request.user!.id],
        )).rows[0]
        if (existing?.status === 'completed') return
        throw Object.assign(new Error(existing ? 'This admin review cannot be edited' : 'Admin review not found'), { status: existing ? 409 : 404 })
      }
      if (input.status === 'completed') {
        await recordHumanCalibration(client, updated.rows[0].assessment_id, String(request.params.id), updated.rows[0].rubric_scores)
        const assessment = (await client.query<{
          candidate_id: string
          status: string
          questions: Array<{ id: string; rubric: string[] }>
          answers: Record<string, Record<string, unknown>>
        }>(
          `select candidate_id,status,questions,answers from assessments where id=$1 for update`,
          [updated.rows[0].assessment_id],
        )).rows[0]
        if (assessment.status !== 'published') {
          const finalAnswers = scoreReview(assessment.questions, assessment.answers, updated.rows[0].rubric_scores)
          await client.query(
            `update assessments
             set status='published',final_answers=$1,adjudicated_at=now(),adjudicated_by=$2
             where id=$3`,
            [JSON.stringify(finalAnswers), request.user!.id, updated.rows[0].assessment_id],
          )
          await client.query(
            `update review_assignments
             set status=case when status='available' then 'declined' else 'expired' end
             where assessment_id=$1 and review_type='mentor' and status in ('available','accepted','in_review')`,
            [updated.rows[0].assessment_id],
          )
          await client.query(
            `insert into notification_outbox(recipient_id,event_type,payload)
             select $1,'results_ready',jsonb_build_object('assessment_id',$2::uuid,'subject','Your Zobology results are ready')
             where not exists (
               select 1 from notification_outbox
               where event_type='results_ready' and payload->>'assessment_id'=$2
             )`,
            [assessment.candidate_id, updated.rows[0].assessment_id],
          )
        }
        await client.query(
          `insert into audit_log(actor_id,action,entity_type,entity_id,metadata)
           values($1,'admin_review_completed_and_published','assessment',$2,jsonb_build_object('review_id',$3::text))`,
          [request.user!.id, updated.rows[0].assessment_id, request.params.id],
        )
      }
    })
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

app.patch('/api/admin/ai-governance', requireRole('admin'), async (request, response, next) => {
  try {
    const input = z.object({
      mode: z.enum(['human_required', 'ai_only']).optional(),
      minimumReviews: z.number().int().min(20).max(10000).optional(),
      maximumMae: z.number().min(0).max(3).optional(),
      minimumExactAgreement: z.number().min(0).max(1).optional(),
    }).refine((value) => Object.keys(value).length > 0).parse(request.body)
    await transaction(async (client) => {
      const summary = await calibrationSummary(client)
      const eligible = summary.reviews >= (input.minimumReviews ?? summary.minimumReviews)
        && summary.mae <= (input.maximumMae ?? summary.maximumMae)
        && summary.exactAgreement >= (input.minimumExactAgreement ?? summary.minimumExactAgreement)
      if (input.mode === 'ai_only' && !eligible) {
        throw Object.assign(new Error('AI-only mode cannot be enabled until the calibration thresholds are met'), { status: 409 })
      }
      await client.query(
        `update ai_governance set mode=coalesce($1,mode),minimum_reviews=coalesce($2,minimum_reviews),maximum_mae=coalesce($3,maximum_mae),minimum_exact_agreement=coalesce($4,minimum_exact_agreement),updated_at=now(),updated_by=$5 where singleton=true`,
        [input.mode ?? null, input.minimumReviews ?? null, input.maximumMae ?? null, input.minimumExactAgreement ?? null, request.user!.id],
      )
      await client.query(`insert into audit_log(actor_id,action,entity_type,entity_id,metadata) values($1,'ai_governance_updated','ai_governance','singleton',$2)`, [request.user!.id, JSON.stringify(input)])
    })
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

app.patch('/api/admin/reviewers/:id', requireRole('admin'), async (request, response, next) => {
  try {
    const status = z.enum(['approved', 'rejected']).parse(request.body.status)
    await transaction(async (client) => {
      const updated = await client.query(
        `update reviewer_profiles set status=$1, approved_at=case when $1='approved' then now() else null end,
         approved_by=$2 where user_id=$3 returning user_id`,
        [status, request.user!.id, request.params.id],
      )
      if (!updated.rows[0]) throw Object.assign(new Error('Mentor not found'), { status: 404 })
      if (status === 'approved') {
        await client.query(
          `insert into notification_outbox (recipient_id,event_type,payload)
           values ($1,'reviewer_approved',jsonb_build_object('subject','Your mentor profile is approved'))`,
          [request.params.id],
        )
        const profile = (await client.query<{ role_ids: string[]; industry_ids: string[] }>('select role_ids, industry_ids from reviewer_profiles where user_id=$1', [request.params.id])).rows[0]
        const openAssessments = await client.query<{ id: string; role_id: string; industry_id: string; match_score: number; rubric_scores: Record<string, unknown> }>(
          `select a.id, a.role_snapshot->>'id' role_id, a.industry_snapshot->>'id' industry_id,coalesce(a.ai_review->'rubricScores','{}'::jsonb) rubric_scores,
            ((case when a.role_snapshot->>'id'=any($2) then 2 else 0 end) + (case when a.industry_snapshot->>'id'=any($3) then 1 else 0 end))::int match_score
           from assessments a
           where a.status in ('awaiting_review','under_review')
             and a.ai_review_status in ('completed','unavailable')
             and (a.role_snapshot->>'id'=any($2) or a.industry_snapshot->>'id'=any($3))
             and (select count(*) from review_assignments where assessment_id=a.id and review_type='mentor' and status in ('accepted','in_review','completed')) < 2
             and not exists(select 1 from review_assignments where assessment_id=a.id and reviewer_id=$1 and review_type='mentor')
           order by a.review_due_at asc limit 25`,
          [request.params.id, profile.role_ids, profile.industry_ids],
        )
        for (const assessment of openAssessments.rows) {
          const assignment = await client.query<{ id: string }>(
            `insert into review_assignments(assessment_id,reviewer_id,match_score,status,rubric_scores)
             values($1,$2,$3,'available',$4) returning id`,
            [assessment.id, request.params.id, assessment.match_score, JSON.stringify(assessment.rubric_scores)],
          )
          await client.query(
            `insert into notification_outbox(recipient_id,event_type,payload) values($1,'review_assigned',jsonb_build_object('assessment_id',$2::uuid,'assignment_id',$3::uuid,'subject','New Assessment Ready for Your Review'))`,
            [request.params.id, assessment.id, assignment.rows[0].id],
          )
        }
      } else {
        await client.query(
          `insert into notification_outbox (recipient_id,event_type,payload)
           values ($1,'reviewer_rejected',jsonb_build_object('subject','Update on your mentor application'))`,
          [request.params.id],
        )
      }
      await client.query(`insert into audit_log(actor_id,action,entity_type,entity_id,metadata) values($1,'reviewer_decision','reviewer',$2,jsonb_build_object('status',$3::text))`, [request.user!.id, request.params.id, status])
    })
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

function scoreReview(questions: Array<{ id: string; rubric: string[] }>, originalAnswers: Record<string, Record<string, unknown>>, rubricScores: Record<string, { criteria?: Record<string, { score?: number }>; comment?: string }>) {
  return Object.fromEntries(questions.map((question) => {
    const evaluation = rubricScores[question.id]
    const values = question.rubric.map((criterion) => evaluation?.criteria?.[criterion]?.score).filter((score): score is number => Number.isFinite(score))
    return [question.id, { ...originalAnswers[question.id], score: values.length ? Math.round(values.reduce((sum, score) => sum + score, 0) / values.length * 25) : 0, feedback: evaluation?.comment || 'Reviewed against the job-specific rubric.' }]
  }))
}

app.post('/api/admin/assessments/:id/publish', requireRole('admin'), async (request, response, next) => {
  try {
    const choice = z.string().min(1).parse(request.body.choice)
    await transaction(async (client) => {
      const assessment = (await client.query('select * from assessments where id=$1 and status=\'adjudication\' for update', [request.params.id])).rows[0]
      if (!assessment) throw Object.assign(new Error('Assessment is not awaiting adjudication'), { status: 409 })
      const reviews = (await client.query(`select * from review_assignments where assessment_id=$1 and review_type='mentor' and status='completed' order by completed_at`, [assessment.id])).rows
      if (reviews.length < 2) throw Object.assign(new Error('Two completed reviews are required'), { status: 409 })
      const scored = reviews.map((review) => ({ id: review.id, answers: scoreReview(assessment.questions, assessment.answers, review.rubric_scores) }))
      let finalAnswers = scored.find((review) => review.id === choice)?.answers
      if (choice === 'average') {
        finalAnswers = Object.fromEntries(assessment.questions.map((question: { id: string }) => {
          const entries = scored.map((review) => review.answers[question.id])
          return [question.id, { ...assessment.answers[question.id], score: Math.round(entries.reduce((sum, answer) => sum + Number(answer.score), 0) / entries.length), feedback: entries.map((answer) => answer.feedback).filter(Boolean).join(' · ') }]
        }))
      }
      if (!finalAnswers) throw Object.assign(new Error('Invalid adjudication choice'), { status: 400 })
      await client.query('update assessments set status=\'published\', final_answers=$1, adjudicated_at=now(), adjudicated_by=$2 where id=$3', [JSON.stringify(finalAnswers), request.user!.id, assessment.id])
      await client.query(`insert into notification_outbox(recipient_id,event_type,payload) values($1,'results_ready',jsonb_build_object('assessment_id',$2::uuid,'subject','Your Zobology results are ready'))`, [assessment.candidate_id, assessment.id])
      await client.query(`insert into audit_log(actor_id,action,entity_type,entity_id,metadata) values($1,'result_published','assessment',$2,jsonb_build_object('choice',$3::text))`, [request.user!.id, assessment.id, choice])
    })
    response.json({ state: await loadPortalState(request.user!), user: publicUser(request.user!) })
  } catch (error) { next(error) }
})

app.use('/api', (_request, response) => response.status(404).json({ error: 'API route not found' }))

const currentDirectory = path.dirname(fileURLToPath(import.meta.url))
const distDirectory = path.resolve(currentDirectory, '../../dist')
const homepageHtml = readFileSync(path.join(distDirectory, 'index.html'), 'utf8')
const studentShareHtml = homepageHtml
  .replace('<link rel="canonical" href="https://www.zobology.in/" />', '<link rel="canonical" href="https://www.zobology.in/students" />')
  .replace('<meta property="og:url" content="https://www.zobology.in/" />', '<meta property="og:url" content="https://www.zobology.in/students" />')

app.get('/students', (_request, response) => {
  response.setHeader('cache-control', 'public, max-age=60, must-revalidate')
  response.type('html').send(studentShareHtml)
})
app.use(express.static(distDirectory, {
  index: false,
  maxAge: process.env.NODE_ENV === 'production' ? '1h' : 0,
  setHeaders: (response, filePath) => {
    if (filePath.includes('zobology-social-card')) {
      response.setHeader('cache-control', 'public, max-age=86400, immutable')
      response.setHeader('cross-origin-resource-policy', 'cross-origin')
      response.setHeader('access-control-allow-origin', '*')
    }
  },
}))
app.use((_request, response) => response.sendFile(path.join(distDirectory, 'index.html')))

app.use((error: unknown, _request: express.Request, response: express.Response, next: express.NextFunction) => {
  void next
  const status = (error as { status?: number }).status ?? (error instanceof z.ZodError ? 400 : 500)
  if (status >= 500) console.error(error)
  response.status(status).json({ error: status >= 500 ? 'Unexpected server error' : (error as Error).message })
})

const server = app.listen(port, '0.0.0.0', () => console.log(`Zobology listening on ${port}`))
const aiReviewPollMs = Math.max(30_000, Number(process.env.AI_REVIEW_POLL_MS ?? 60_000))
const aiReviewTimer = setInterval(() => {
  void processPendingAiReviews(Math.max(1, Math.min(10, Number(process.env.AI_REVIEW_BATCH_SIZE ?? 3))))
    .catch((error) => console.error('AI review worker failed:', error))
}, aiReviewPollMs)
aiReviewTimer.unref()
process.on('SIGTERM', () => {
  clearInterval(aiReviewTimer)
  server.close(() => pool.end().finally(() => process.exit(0)))
})
