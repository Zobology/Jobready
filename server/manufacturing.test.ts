import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { registration } from './manufacturing.js'
import { projectListing, suggestCategory } from '../src/manufacturingData.js'

const contact = {
  submissionId: randomUUID(), name: 'Test User', email: 'Test@example.org',
  phone: '+91 9876543210', location: 'Delhi', skills: ['PAUT PCN Level 2', 'Boiler expert'],
}

test('both registration paths use the same specialty list and normalize emails', () => {
  const freelancer = { ...contact, kind: 'freelancer' }
  assert.equal(registration.parse(freelancer).email, 'test@example.org')
  for (const skills of [[], ['unknown']]) {
    assert.equal(registration.safeParse({ ...freelancer, skills }).success, false)
  }
  const business = { ...contact, kind: 'business', company: 'Example', startDate: '2030-01-01', duration: '2', durationUnit: 'weeks', description: 'We build turbines' }
  const category = suggestCategory(business.description)
  assert.equal(category, 'Power & energy')
  assert.equal(registration.safeParse({ ...business, category }).success, false)
  assert.deepEqual(registration.parse({ ...business, category, brief: 'Inspection' }).skills, contact.skills)
  assert.equal(suggestCategory('Unclassified services'), 'Other')
})

test('project listings expose only location and skills and mask contact-like locations', () => {
  const project = { ...contact, company: 'Example', brief: 'Internal project' }
  assert.deepEqual(projectListing(project), { location: 'Delhi', skills: contact.skills })
  for (const location of ['Delhi, test@example.org', 'Call 98765 43210', 'example.org']) {
    assert.equal(projectListing({ ...project, location }).location, 'Location pending')
  }
})

test('business projects require a calendar date and positive whole duration with a supported unit', () => {
  const project = {
    ...contact, kind: 'business', company: 'Example', description: 'Steel fabrication',
    category: 'Metals & fabrication', brief: 'Inspection', startDate: '2030-01-01',
    duration: '3', durationUnit: 'weeks',
  }
  assert.equal(registration.safeParse(project).success, true)
  for (const invalid of [{ startDate: '2030-02-30' }, { startDate: '' }, { duration: 0 }, { duration: 1.5 }, { durationUnit: 'unknown' }]) {
    assert.equal(registration.safeParse({ ...project, ...invalid }).success, false)
  }
})
