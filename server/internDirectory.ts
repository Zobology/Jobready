import { z } from 'zod'
import { internStatuses, type InternDirectory } from '../src/portalAccess.js'
import { pool } from './db.js'

export const internDirectoryFilters = z.object({
  search: z.string().trim().max(160).optional(),
  college: z.string().trim().max(160).optional(),
  role: z.string().max(120).optional(),
  industry: z.string().max(120).optional(),
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  status: z.enum(internStatuses).optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
}).refine(({ from, to }) => !from || !to || from <= to, 'End date must be on or after the start date')

const pageSize = 25

export async function loadInternDirectory(filters: z.infer<typeof internDirectoryFilters>) {
  const { rows: [directory] } = await pool.query<InternDirectory>(
    `with candidates as (
       select u.id, u.email::text,
         coalesce(nullif(trim(concat_ws(' ', u.first_name, u.last_name)), ''), u.email::text) as name,
         u.created_at as "registeredAt", nullif(trim(p.college), '') as college,
         p.education, p.target_level as level,
         coalesce(p.target_role_id, d.role_snapshot->>'id', latest.role_snapshot->>'id') as "roleId",
         coalesce(p.target_industry_id, d.industry_snapshot->>'id', latest.industry_snapshot->>'id') as "industryId",
         case when d.candidate_id is not null then 'in_progress'
           when latest.id is null then 'not_started'
           when latest.status='published' and jsonb_typeof(latest.final_answers)='object' then 'report_generated'
           else 'submitted' end as status
       from users u
       left join candidate_profiles p on p.user_id=u.id
       left join assessment_drafts d on d.candidate_id=u.id
       left join lateral (
         select a.id, a.status, a.final_answers, a.role_snapshot, a.industry_snapshot
         from assessments a where a.candidate_id=u.id order by a.submitted_at desc, a.id desc limit 1
       ) latest on true
       where u.role='candidate'
     ), filtered as (
       select * from candidates where
         ($1::text is null or strpos(lower(name || ' ' || email), lower($1)) > 0) and
         ($2::text is null or strpos(lower(college), lower($2)) > 0) and
         ($3::text is null or "roleId"=$3) and ($4::text is null or "industryId"=$4) and
         ($5::date is null or "registeredAt" >= ($5::timestamp at time zone 'Asia/Kolkata')) and
         ($6::date is null or "registeredAt" < (($6::date + 1)::timestamp at time zone 'Asia/Kolkata')) and
         ($7::text is null or status=$7)
     ), page as (
       select * from filtered order by "registeredAt" desc, id limit $8 offset $9
     )
     select (select count(*)::int from filtered) as total,
       (select jsonb_build_object(
         'registered', count(*),
         'not_started', count(*) filter (where status='not_started'),
         'in_progress', count(*) filter (where status='in_progress'),
         'submitted', count(*) filter (where status='submitted'),
         'report_generated', count(*) filter (where status='report_generated')
       ) from candidates) as summary,
       coalesce(jsonb_agg(to_jsonb(page) || jsonb_build_object('assessments', (
         select coalesce(jsonb_agg(jsonb_build_object(
           'id', a.id, 'roleName', a.role_snapshot->>'name', 'industryName', a.industry_snapshot->>'name',
           'submittedAt', a.submitted_at,
           'status', case when a.status='published' and jsonb_typeof(a.final_answers)='object' then 'report_generated' else 'submitted' end,
           'hasReport', coalesce(a.status='published' and jsonb_typeof(a.final_answers)='object', false)
         ) order by a.submitted_at desc, a.id desc), '[]'::jsonb)
         from assessments a where a.candidate_id=page.id
       )) order by page."registeredAt" desc, page.id), '[]'::jsonb) as candidates
     from page`,
    [filters.search || null, filters.college || null, filters.role || null, filters.industry || null,
      filters.from || null, filters.to || null, filters.status ?? null, pageSize, (filters.page - 1) * pageSize],
  )
  return { ...directory, pageSize }
}
