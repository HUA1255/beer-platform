// Offline S03 consumer examples. No running home or desktop host.
import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'

function examples(name) {
  return JSON.parse(readFileSync(new URL(`../../contracts/v1/${name}.json`, import.meta.url)))
}

test('only a valid caller-specific catalog enables submission, even after a cached success', () => {
  const { beer, unchanged, other, paused } = examples('catalog')
  const cached = refresh(beer)
  assert.deepEqual(cached.actions, ['meeting.minutes@1/offer-17'])
  assert.deepEqual(refresh(unchanged, cached), cached)
  assert.deepEqual(refresh(other, cached).actions, [])
  assert.deepEqual(refresh(paused, cached).actions, [])
  assert.deepEqual(refresh({ ...unchanged, request: other.request }, cached).actions, [])
  const doc = beer.response.body
  const rejected = response => assert.deepEqual(refresh({ ...beer, response }, cached).actions, [])
  for (const status of [401, 403, 503]) rejected({ status })
  rejected(null)
  rejected({ ...unchanged.response, headers: { ETag: '"foreign"' } })
  const invalid = body => rejected({ ...beer.response, body })
  invalid({ ...doc, home_id: 'foreign' })
  invalid({ ...doc, protocol: 2 })
  for (const node of examples('nodes')) invalid(node)
  for (const field of Object.keys(doc)) invalid({ ...doc, [field]: undefined })
  const [op] = doc.operations
  for (const field of Object.keys(op)) invalid({ ...doc, operations: [{ ...op, [field]: undefined }] })
  invalid({ ...doc, operations: [op, null] })
  for (const delivery_targets of ['work-inbox', {}, null, ['work-inbox', null]]) {
    invalid({ ...doc, operations: [{ ...op, delivery_targets }] })
  }
  invalid({ ...doc, operations: [{ ...op, options: { 0: op.options[0] } }] })
  invalid({ ...doc, operations: [{ ...op, options: [...op.options, null] }] })
  invalid({ ...doc, operations: [{ ...op, data_use: [...op.data_use, null] }] })
  for (const change of [{ required_outputs: [...op.required_outputs, 'unknown'] }, { data_use: {} }, { major: 2 }, { input: {} }, { required_outputs: [] }, { data_use: [] }]) {
    invalid({ ...doc, operations: [{ ...op, ...change }] })
  }
})

// Reference decision for the one operation in this fixture. Failures expose no fallback action.
function refresh({ request, response }, cached) {
  const disabled = { actions: [] }
  const tag = response?.headers?.ETag
  if (!tag || response.headers['Cache-Control'] !== 'private, no-cache') return disabled
  if (response.status === 304 && request.as === cached?.caller &&
      request.headers?.['If-None-Match'] === tag && tag === cached.tag) return cached
  const doc = response.body
  if (response.status !== 200 || doc?.document !== 'app.catalog' || doc.protocol !== 1 ||
      doc.home_id !== 'home-01' || !Number.isInteger(doc.refresh_after_seconds) ||
      doc.refresh_after_seconds <= 0 || !Array.isArray(doc.operations)) return disabled
  const actions = []
  for (const op of doc.operations) {
    if (!op || typeof op !== 'object') return disabled
    if (op.id !== 'meeting.minutes' || op.major !== 1 || op.state !== 'ready') continue
    if (!validOffer(op)) return disabled
    actions.push(`${op.id}@${op.major}/${op.offer_revision}`)
  }
  return { caller: request.as, tag, actions }
}

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function validOffer(op) {
  return nonempty(op.title) && nonempty(op.offer_revision) && op.approval === 'per_run' &&
    op.input?.kind === 'audio.file' && Number.isSafeInteger(op.input.max_bytes) && op.input.max_bytes > 0 &&
    isDeepStrictEqual(op.options, [{ id: 'subtitles', type: 'boolean', default: false }]) &&
    Array.isArray(op.delivery_targets) && op.delivery_targets.every(nonempty) &&
    op.delivery_targets.includes('work-inbox') &&
    isDeepStrictEqual(op.required_outputs, ['transcript.md', 'summary.md', 'original.wav']) &&
    isDeepStrictEqual(op.optional_outputs, ['subtitles.srt']) && Array.isArray(op.data_use) &&
    op.data_use.every(d => nonempty(d?.material) && nonempty(d.destination)) &&
    ['audio', 'transcript'].every(k => op.data_use.some(d => d.material === k))
}

test('only a complete exchange for this installation enables the catalog', () => {
  const { exchanges: pairs } = examples('pairing')
  assert.equal(session(pairs.claim), 'session-1')
  for (const pair of Object.values(pairs)) {
    if (pair !== pairs.claim) assert.equal(session(pair), null)
  }
  for (const change of [{ home_id: 'foreign' }, { app: 'other' }, { session: undefined }]) {
    const bad = structuredClone(pairs.claim)
    Object.assign(bad.response.body, change)
    assert.equal(session(bad), null)
  }
  const cached = refresh(examples('catalog').beer)
  assert.deepEqual(refresh(pairs.blockedRead, cached).actions, [])
})

function session({ request, response: { status, body } }) {
  const issuing = request.path === '/v1/pairings/p1/exchange'
  return issuing && status === 200 && body.home_id === 'home-01' && body.app === 'beer' &&
    body.device_id === 'd1' && body.session ? body.session : null
}

test('approval binds disclosure, caller and target, lost responses trigger lookup, never a new intent', () => {
  const { plan, upload, submit, lookup, conflict, busy, expired } = examples('run')
  const op = examples('catalog').beer.response.body.operations[0]
  const allow = () => canUpload(op, plan, upload, true)
  assert.equal(canUpload(op, plan, upload, false), false)
  assert.equal(allow(), true)
  for (const [obj, key, bad] of [[plan.response.body, 'disclosures', []], [upload.request, 'as', 'other'],
    [plan.request.body, 'major', 2], [plan.request.body, 'operation', 'other'],
    [plan.request.body, 'offer_revision', 'offer-18'], [plan.request.body, 'input', {}],
    [op, 'delivery_targets', 'work-inbox'], [plan.response, 'status', 403],
    [plan.response.body, 'outputs', []], [upload.request.body, 'request_id', null],
    [plan.response.body, 'delivery_target', 'archive'], [op, 'offer_revision', 'offer-18']]) {
    const prev = obj[key]
    obj[key] = bad
    assert.equal(allow(), false)
    obj[key] = prev
  }
  plan.request.as = upload.request.as = 'other'
  assert.equal(allow(), false)
  assert.equal(next(submit.request, null), lookup.request.path)
  assert.equal(next(submit.request, submit.response), lookup.response.body.runs[0].status_url)
  assert.equal(next(conflict.request, conflict.response), 'stop')
  assert.equal(next(expired.request, expired.response), 'replan')
  assert.equal(next(busy.request, busy.response), 'backoff')
  assert.equal(next(submit.request, { status: 503, body: {} }), lookup.request.path)
})

function beerRequest(pair, method, path) {
  const req = pair?.request
  return req?.as === 'beer' && req.method === method && req.path === path
}

function canUpload(op, plan, upload, approved) {
  if (!approved || !beerRequest(plan, 'POST', '/v1/plans') || plan.response?.status !== 200 ||
      !beerRequest(upload, 'POST', '/v1/files')) return false
  const req = plan.request.body
  const res = plan.response.body
  const file = upload.request.body
  return op?.id === 'meeting.minutes' && op.major === 1 && op.state === 'ready' && validOffer(op) &&
    req?.operation === op.id && req.major === op.major && req.offer_revision === op.offer_revision &&
    req.input?.kind === op.input.kind && req.input.bytes > 0 && req.input.bytes <= op.input.max_bytes &&
    typeof file?.bytes_utf8 === 'string' && Buffer.byteLength(file.bytes_utf8) === req.input.bytes &&
    nonempty(file.request_id) && nonempty(res?.plan_id) && res.plan_id === file.plan_id &&
    res.offer_revision === op.offer_revision && res.delivery_target === req.delivery_target &&
    isDeepStrictEqual(res.outputs, [...op.required_outputs, ...op.optional_outputs]) &&
    op.delivery_targets.includes(req.delivery_target) && isDeepStrictEqual(op.data_use, res.disclosures)
}

function next(request, response) {
  const body = response?.body
  if (response?.status === 202) return body.status_url
  if (body?.code === 'PLAN_EXPIRED') return 'replan'
  if (body?.accepted === false && body.retryable === true) return 'backoff'
  if (!response || response.status >= 500) return `/v1/runs?request_id=${request.body.request_id}`
  return 'stop'
}

test('only complete verified bytes from this run and target allow the versioned receipt', () => {
  const exchanges = examples('run')
  const op = examples('catalog').beer.response.body.operations[0]
  assert.deepEqual(receipt(exchanges, op), exchanges.ack.request)
  for (const name of ['plan', 'upload', 'submit', 'progress', 'result', 'deliveries', 'original']) {
    const bad = structuredClone(exchanges)
    bad[name].request.as = 'other'
    assert.equal(receipt(bad, op), null, name)
  }
  for (const mutate of [
    (doc, x) => { x.original.response = { status: 404 } },
    (doc, x) => { x.original.response.bytes_utf8 = 'mismatch' },
    doc => { doc.artifacts.pop() },
    doc => { doc.missing.push('original.wav') },
    doc => { doc.source.file_id = 'foreign' },
    doc => { doc.target = 'archive' },
    doc => { doc.run_id = 'foreign' },
    doc => { doc.delivery_id = 'delivery-20' },
    doc => { doc.manifest_version = 2 },
    (doc, x) => { x.submit.request.body.input.file_id = 'other' },
    (doc, x) => { x.submit.request.body.major = 2 },
    (doc, x) => { delete x.submit.request.body.request_id },
    (doc, x) => { x.submit.request.body.plan_id = 'other' },
    (doc, x) => { x.submit.request.body.options.subtitles = false },
    (doc, x) => { x.progress.response.body.status = 'running' },
    (doc, x) => { x.progress.response.body.run_id = 'other' },
    (doc, x) => { x.deliveries.response.status = 403 },
    (doc, x) => { x.deliveries.response.body.deliveries = {} },
    (doc, x) => { x.deliveries.response.body.deliveries.push(null) },
    doc => { doc.artifacts.push(null) },
    (doc, x) => { delete x.original.response.bytes_utf8 },
    doc => { delete doc.manifest_version },
    doc => { delete doc.delivery_id },
    doc => { delete doc.artifacts[0].sha256 },
  ]) {
    const bad = structuredClone(exchanges)
    mutate(bad.result.response.body, bad)
    assert.equal(receipt(bad, op), null)
  }
})

function completedRun(x, op) {
  if (!canUpload(op, x.plan, x.upload, true) || x.upload.response?.status !== 201 ||
      !beerRequest(x.submit, 'POST', '/v1/runs') || x.submit.response?.status !== 202) return false
  const file_id = x.upload.response.body?.file_id
  const intent = x.submit.request.body
  if (!nonempty(file_id) || !nonempty(intent?.request_id) || !isDeepStrictEqual(intent, {
    ...x.plan.request.body, plan_id: x.plan.response.body.plan_id,
    input: { file_id }, request_id: intent.request_id,
  })) return false
  const run = x.submit.response.body
  return nonempty(run?.run_id) && run.status_url === `/v1/runs/${run.run_id}` &&
    beerRequest(x.progress, 'GET', run.status_url) && x.progress.response?.status === 200 &&
    x.progress.response.body?.run_id === run.run_id && x.progress.response.body.status === 'succeeded' &&
    beerRequest(x.result, 'GET', run.status_url + '/result') && x.result.response?.status === 200
}

function receipt(x, op) {
  if (!completedRun(x, op) || !beerRequest(x.deliveries, 'GET', '/v1/deliveries') ||
      x.deliveries.response?.status !== 200) return null
  const doc = x.result.response.body
  const deliveries = x.deliveries.response.body?.deliveries
  if (!nonempty(doc?.delivery_id) || !Array.isArray(deliveries) ||
      !deliveries.every(d => nonempty(d?.delivery_id))) return null
  const delivery = deliveries.find(d => d.delivery_id === doc.delivery_id)
  if (!delivery || delivery.target !== doc.target || delivery.manifest_version !== doc.manifest_version ||
      delivery.run_id !== doc.run_id || delivery.status !== 'pending' ||
      doc.run_id !== x.submit.response.body.run_id || doc.target !== x.submit.request.body.delivery_target ||
      doc.source?.file_id !== x.upload.response.body.file_id || doc.source.kind !== op.input.kind ||
      !Number.isInteger(doc.manifest_version) || doc.manifest_version < 1 ||
      !Array.isArray(doc.artifacts) || !doc.artifacts.every(a => nonempty(a?.id) && nonempty(a.role)) ||
      !Array.isArray(doc.missing) ||
      !doc.missing.every(role => op.optional_outputs.includes(role))) return null
  for (const role of op.required_outputs) {
    const matches = doc.artifacts.filter(a => a.role === role)
    if (matches.length !== 1 || !matches[0].id) return null
    const [artifact] = matches
    const download = Object.values(x).find(pair => beerRequest(pair, 'GET', `/v1/artifacts/${artifact.id}/content`))
    if (download?.response?.status !== 200 || typeof download.response.bytes_utf8 !== 'string') return null
    const bytes = Buffer.from(download.response.bytes_utf8)
    if (bytes.length !== artifact.bytes || createHash('sha256').update(bytes).digest('hex') !== artifact.sha256 ||
        (role === 'original.wav' && !bytes.equals(Buffer.from(x.upload.request.body.bytes_utf8)))) return null
  }
  const { delivery_id, target, manifest_version } = doc
  return { method: 'POST', path: `/v1/deliveries/${delivery_id}/ack`, as: x.result.request.as,
    body: { delivery_id, target, manifest_version } }
}
