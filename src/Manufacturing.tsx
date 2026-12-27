import { useEffect, useState, type FormEvent } from 'react'
import { ArrowRight, Factory, HardHat, CheckCircle2 } from 'lucide-react'
import { api, backendEnabled } from './api'
import { categories, specialties, suggestCategory } from './manufacturingData'

const base = '/manufacturing'
const demoKey = 'zobology.manufacturing.demo'
function demoRecords(): { kind: string; email: string; submissionId: string }[] {
  return JSON.parse(sessionStorage.getItem(demoKey) || '[]')
}

function Counts() {
  const [counts, setCounts] = useState<{ freelancers: number; jobs: number }>()
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    function refresh() {
      if (backendEnabled) {
        api.manufacturingCounts().then(result => {
          setCounts(result)
          setFailed(false)
        }).catch(() => setFailed(true))
      } else {
        const records = demoRecords()
        setCounts({
          freelancers: new Set(records.filter(r => r.kind === 'freelancer').map(r => r.email)).size,
          jobs: records.filter(r => r.kind === 'business').length,
        })
      }
    }
    refresh()
    window.addEventListener('pageshow', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('pageshow', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [])
  if (failed) return <p role="alert">Counts are temporarily unavailable.</p>
  return <div className="mf-counts" aria-live="polite">
    <span><strong>{counts?.freelancers ?? '…'}</strong> Registered freelancers</span>
    <span><strong>{counts?.jobs ?? '…'}</strong> Jobs available</span>
  </div>
}

export default function Manufacturing() {
  const kind = location.pathname.replace(/\/$/, '').split('/')[2]
  return <main className="mf">
    <header><a href="/"><img src="/zobology-logo-wordmark-v2.png" alt="Zobology" /></a>
      <a href={kind ? base : '/'}>← {kind ? 'Manufacturing' : 'Home'}</a></header>
    {!backendEnabled && <p>Demo only · Use sample details. Records stay in this browser tab.</p>}
    {kind ? <Registration business={kind === 'business'} /> : <>
      <section className="mf-banner">
        <Factory size={34} /><h1>Manufacturing</h1>
        <p>Find freelance work or bring a specialist onto your next project.</p>
        <Counts />
      </section>
      <div className="mf-grid">
        <a className="mf-card" href={base + '/freelancer'}>
          <HardHat /><h2>Register as Freelancer <ArrowRight /></h2>
          <p>Share your expertise for manufacturing jobs.</p>
        </a>
        <a className="mf-card" href={base + '/business'}>
          <Factory /><h2>Register as Business <ArrowRight /></h2>
          <p>Have a job requirement? Post a project and specify the skills you need.</p>
        </a>
      </div>
    </>}
  </main>
}

function Registration({ business }: { business: boolean }) {
  const [category, setCategory] = useState('Other')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState(false)
  const [submissionId, setSubmissionId] = useState(() => crypto.randomUUID())
  const [another, setAnother] = useState(false)

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const skills = form.getAll('skills')
    if (!skills.length) return setError('Select at least one specialty.')
    const entry = {
      ...Object.fromEntries(form), submissionId, skills,
      kind: business ? 'business' : 'freelancer',
      email: String(form.get('email')).trim().toLowerCase(),
    }
    setBusy(true)
    setError('')
    try {
      if (backendEnabled) await api.registerManufacturing(entry)
      else {
        const records = demoRecords()
        if (!records.some(r => r.submissionId === submissionId || (entry.kind === 'freelancer' && r.email === entry.email && r.kind === entry.kind))) {
          sessionStorage.setItem(demoKey, JSON.stringify([...records, entry]))
        }
      }
      setDone(true)
      window.scrollTo(0, 0)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to register. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  return <section className="mf-card">
    {done && <div role="status">
      <CheckCircle2 /><h1>{business ? 'Project posted' : 'Registration received'}</h1>
      <p>{business ? 'Each project counts as one available job.' : 'Each email counts once. Existing profiles stay unchanged.'}</p>
      <Counts />
      {business && <button className="primary-button" onClick={() => {
        setSubmissionId(crypto.randomUUID())
        setAnother(true)
        setDone(false)
      }}>Post another project <ArrowRight size={16} /></button>}
      <p><a href={base}>Back to Manufacturing</a></p>
    </div>}
    <form hidden={done} onSubmit={submit}>
      <h1>{another ? 'Post another project' : business ? 'Register as Business' : 'Register as Freelancer'}</h1>
      <p>{business ? 'Post one project at a time. You can reuse your business details for the next one.' : 'Register for freelance manufacturing work.'}</p>
      {business && <>
        <label className="field">Business name<input name="company" required maxLength={160} autoComplete="organization" /></label>
        <label className="field">What does your business do?
          <textarea name="description" required maxLength={500} placeholder="We manufacture steam turbines for power plants."
            onChange={e => setCategory(suggestCategory(e.target.value))} />
        </label>
        <label className="field">Suggested category · change if needed
          <select name="category" value={category} onChange={e => setCategory(e.target.value)}>
            {categories.map(item => <option key={item}>{item}</option>)}
          </select>
        </label>
      </>}
      <div key={submissionId}>
        {business && <label className="field">Project brief<textarea required name="brief" rows={4} maxLength={3000} placeholder="Describe the scope, equipment and timeline." /></label>}
        <label className="field">{business ? 'Project location' : 'Your location'}<input required name="location" maxLength={180} placeholder="City, state or region" /></label>
        <fieldset>
          <legend>{business ? 'What expertise do you need?' : 'Your specialties'}</legend>
          <small>Select all that apply.</small>
          {Object.entries(specialties).map(([group, items]) => <div key={group}>
            <h3>{group}</h3>
            <div className="mf-grid">{items.map(skill => <label key={skill}>
              <input type="checkbox" name="skills" value={skill} /> {skill}
            </label>)}</div>
          </div>)}
        </fieldset>
      </div>
      <h2>Contact details</h2>
      <label className="field">Full name<input required name="name" autoComplete="name" maxLength={120} /></label>
      <div className="mf-grid">
        <label className="field">Email<input required name="email" type="email" autoComplete="email" maxLength={254} /></label>
        <label className="field">Phone<input required name="phone" type="tel" autoComplete="tel" maxLength={30} pattern="(?=(?:\D*\d){7,15}\D*$)[+0-9. \(\)\-]+" title="Enter 7 to 15 digits, including your area code." /></label>
      </div>
      <p>Only totals are public. Your contact details stay private.</p>
      {error && <p role="alert">{error}</p>}
      <button className="primary-button" disabled={busy}>{busy ? 'Saving…' : business ? 'Post project' : 'Register as Freelancer'} <ArrowRight size={16} /></button>
    </form>
  </section>
}
