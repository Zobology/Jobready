import { useEffect, useState, type FormEvent } from 'react'
import { Results } from './App'
import { api } from './api'
import { industries, roles } from './data'
import { internStatuses, type InternAccess, type InternDirectory, type InternReport, type InternStatus } from './portalAccess'

const statusLabels: Record<InternStatus, string> = {
  not_started: 'Not Started',
  in_progress: 'In Progress',
  submitted: 'Submitted',
  report_generated: 'Report Generated',
}

const dateFormat = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeZone: 'Asia/Kolkata' })
const formatDate = (value: string) => dateFormat.format(new Date(value))
const initialQuery = new URLSearchParams()

export function InternWorkspace() {
  const [query, setQuery] = useState(initialQuery)
  const [directory, setDirectory] = useState<InternDirectory | null>(null)
  const [report, setReport] = useState<InternReport | null>(null)
  const [openingReport, setOpeningReport] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let mounted = true
    api.internCandidates(query).then(
      (result) => { if (mounted) setDirectory(result) },
      (failure: Error) => {
        if (!mounted) return
        setDirectory(null)
        setError(failure.message)
      },
    ).finally(() => { if (mounted) setLoading(false) })
    return () => { mounted = false }
  }, [query])

  async function openReport(id: string) {
    setError('')
    setOpeningReport(id)
    try {
      setReport(await api.internReport(id))
      window.scrollTo(0, 0)
    } catch (failure) {
      setError((failure as Error).message)
    } finally {
      setOpeningReport(null)
    }
  }

  function load(next: URLSearchParams) {
    setLoading(true)
    setError('')
    setQuery(next)
  }

  function applyFilters(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const next = new URLSearchParams()
    new FormData(event.currentTarget).forEach((value, key) => {
      if (typeof value === 'string' && value.trim()) next.set(key, value.trim())
    })
    load(next)
  }

  function movePage(page: number) {
    const next = new URLSearchParams(query)
    next.set('page', String(page))
    load(next)
  }

  if (report) return <Results {...report} audience="intern" reviewerName="" onBack={() => setReport(null)} />

  const page = Number(query.get('page') ?? 1)
  const summary = directory?.summary
  const completion = summary?.registered ? ((summary.submitted + summary.report_generated) / summary.registered * 100).toFixed(1) : '0'
  const metrics = summary ? [
    ['Total registered candidates', summary.registered],
    ['Assessments not started', summary.not_started],
    ['Assessments in progress', summary.in_progress],
    ['Assessments submitted', summary.submitted],
    ['Assessment reports generated', summary.report_generated],
    ['Assessment completion rate', `${completion}%`],
  ] : []

  return (
    <section className="admin-page intern-workspace">
      <div className="workspace-heading"><h1>Intern Admin Panel</h1></div>
      {summary && <section aria-label="Dashboard summary">
        <dl className="admin-metrics intern-metrics">
          {metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
        <p className="intern-summary-note">Counts use each candidate’s current draft or latest submission. The completion rate includes submitted assessments and generated reports.</p>
      </section>}

      <h2>Registered candidates</h2>
      <form className="intern-filters" onSubmit={applyFilters} onReset={() => load(new URLSearchParams())}>
        <label className="field"><span>Name or email</span><input name="search" maxLength={160} /></label>
        <label className="field"><span>College or institution</span><input name="college" maxLength={160} /></label>
        <label className="field"><span>Role</span><select name="role"><option value="">Any role</option>{roles.map((role) => <option key={role.id} value={role.id}>{role.name}</option>)}</select></label>
        <label className="field"><span>Industry</span><select name="industry"><option value="">Any industry</option>{industries.map((industry) => <option key={industry.id} value={industry.id}>{industry.name}</option>)}</select></label>
        <label className="field"><span>Registered from</span><input name="from" type="date" /></label>
        <label className="field"><span>Registered through</span><input name="to" type="date" /></label>
        <label className="field"><span>Assessment status</span><select name="status"><option value="">Any status</option>{internStatuses.map((status) => <option key={status} value={status}>{statusLabels[status]}</option>)}</select></label>
        <div className="intern-filter-actions"><button className="primary-button compact">Search</button><button type="reset" className="secondary-button">Clear</button></div>
      </form>
      {error && <p role="alert" className="auth-error">{error}</p>}
      {loading && <p role="status">Loading candidates…</p>}
      {!loading && directory && <>
        <p role="status">{directory.total} {directory.total === 1 ? 'candidate' : 'candidates'} found</p>
        {directory.candidates.map((candidate) => (
          <article className="intern-candidate" key={candidate.id}>
            <div className="intern-candidate-heading">
              <div><h3>{candidate.name}</h3>{candidate.name !== candidate.email && <p>{candidate.email}</p>}</div>
              <strong>{statusLabels[candidate.status]}</strong>
            </div>
            <dl>
              <div><dt>Registered</dt><dd>{formatDate(candidate.registeredAt)}</dd></div>
              <div><dt>College</dt><dd>{candidate.college ?? 'Not provided'}</dd></div>
              <div><dt>Education</dt><dd>{candidate.education ?? 'Not provided'}</dd></div>
              <div><dt>Role</dt><dd>{roles.find((role) => role.id === candidate.roleId)?.name ?? candidate.roleId ?? 'Not selected'}</dd></div>
              <div><dt>Industry</dt><dd>{industries.find((industry) => industry.id === candidate.industryId)?.name ?? candidate.industryId ?? 'Not selected'}</dd></div>
              <div><dt>Target level</dt><dd>{candidate.level ?? 'Not selected'}</dd></div>
            </dl>
            {candidate.assessments.length > 0 && (
              <ul className="intern-assessments">
                {candidate.assessments.map((assessment) => (
                  <li key={assessment.id}>
                    <span><strong>{assessment.roleName} · {assessment.industryName}</strong><small>{statusLabels[assessment.status]} · {formatDate(assessment.submittedAt)}</small></span>
                    {assessment.hasReport && <button className="secondary-button" disabled={openingReport !== null} onClick={() => void openReport(assessment.id)}>
                      {openingReport === assessment.id ? 'Opening report…' : 'View report'}
                    </button>}
                  </li>
                ))}
              </ul>
            )}
          </article>
        ))}
        {directory.total > directory.pageSize && <nav className="intern-filter-actions" aria-label="Candidate pages">
          <button className="secondary-button" disabled={page === 1} onClick={() => movePage(page - 1)}>Previous</button>
          <span>Page {page} of {Math.ceil(directory.total / directory.pageSize)}</span>
          <button className="secondary-button" disabled={page * directory.pageSize >= directory.total} onClick={() => movePage(page + 1)}>Next</button>
        </nav>}
      </>}
    </section>
  )
}

export function InternAccessPanel() {
  const [grant, setGrant] = useState<InternAccess | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let mounted = true
    api.internAccess().then(
      (result) => { if (mounted) setGrant(result) },
      (failure: Error) => { if (mounted) setError(failure.message) },
    )
    return () => { mounted = false }
  }, [])

  async function revoke() {
    if (!window.confirm('Revoke Intern Admin access and sign out this account?')) return
    setBusy(true)
    setError('')
    try { setGrant(await api.revokeInternAccess()) }
    catch (failure) { setError((failure as Error).message) }
    finally { setBusy(false) }
  }

  return <section className="intern-candidate" aria-label="Intern Admin grant">
    {error && <p role="alert" className="auth-error">{error}</p>}
    {!grant && !error && <p role="status">Loading access status…</p>}
    {grant && <>
      <h2>{grant.email}</h2>
      <p>{grant.revokedAt ? `Revoked on ${formatDate(grant.revokedAt)}` : grant.verifiedAt ? 'Active' : 'Awaiting email verification'}</p>
      {!grant.revokedAt && <button className="secondary-button" disabled={busy} onClick={() => void revoke()}>{busy ? 'Revoking…' : 'Revoke access'}</button>}
    </>}
  </section>
}
