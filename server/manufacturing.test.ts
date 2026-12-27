import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { registration } from './manufacturing.js'
import { suggestCategory } from '../src/manufacturingData.js'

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
  const business = { ...contact, kind: 'business', company: 'Example', description: 'We build turbines' }
  const category = suggestCategory(business.description)
  assert.equal(category, 'Power & energy')
  assert.equal(registration.safeParse({ ...business, category }).success, false)
  assert.deepEqual(registration.parse({ ...business, category, brief: 'Inspection' }).skills, contact.skills)
  assert.equal(suggestCategory('Unclassified services'), 'Other')
})
