export type AccountRole = 'candidate' | 'reviewer' | 'admin' | 'intern'
export type SubmissionStatus = 'awaiting_review' | 'under_review' | 'adjudication' | 'published'

export const internStatuses = ['not_started', 'in_progress', 'submitted', 'report_generated'] as const
export type InternStatus = typeof internStatuses[number]

export interface InternAccess {
  email: string
  verifiedAt: string | null
  revokedAt: string | null
}

export interface InternDirectory {
  candidates: InternCandidate[]
  total: number
  pageSize: number
  summary: Record<InternStatus | 'registered', number>
}

export interface InternCandidate {
  id: string
  name: string
  email: string
  registeredAt: string
  college: string | null
  education: string | null
  level: string | null
  roleId: string | null
  industryId: string | null
  status: InternStatus
  assessments: {
    id: string
    roleName: string
    industryName: string
    submittedAt: string
    status: 'submitted' | 'report_generated'
    hasReport: boolean
  }[]
}

export interface InternReport {
  profile: { name: string; level: string }
  role: { name: string; coreWeight: number; roleWeight: number; industryWeight: number; competencies: string[] }
  industry: { name: string; contexts: string[] }
  questions: {
    id: string
    dimension: 'core' | 'role' | 'industry' | 'simulation'
    competency: string
    responseType: 'audio' | 'written'
  }[]
  answers: Record<string, { score: number; feedback: string }>
}
