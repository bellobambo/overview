const assert = require('node:assert/strict');
const test = require('node:test');
const { once } = require('node:events');
const express = require('express');
const { GoogleGenerativeAI, GoogleGenerativeAIAbortError, GoogleGenerativeAIFetchError,
  GoogleGenerativeAIResponseError } = require('@google/generative-ai');
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input.url ?? input);
  if (url.hostname !== '127.0.0.1') throw new Error('Fixture allows only loopback HTTP');
  return originalFetch(input, init);
};
const essay = [
  'On Monday our class set out three trays of seedlings by the south window. I marked each tray with a different paper label and drew the starting heights in a notebook.',
  'After lunch I noticed that water had collected under the middle tray. We moved the tray and recorded the change before measuring the stems a second time.',
  'Some stems bent toward the light while others stayed upright. We could measure the change in height, but the marks did not tell us when each stem bent.',
  'On Tuesday we repeated the measurements at the same hour. The smaller tray had grown less than the other two, although its soil felt just as damp.',
  'For the next round I would rotate the trays before each reading and use a ruler fixed to the sill. That would make it easier to distinguish growth from a change in the angle of the stem.'
].join(' ');

function step(ts, from, text, to = from) {
  const change = {stepType: 'replace', from, to};
  if (text) change.slice = {content:[{type:'text',text}]};
  return {type:'step', timestamp:ts, stepJSON:change};
}
const typed = Array.from(essay, (c, i) => step(1000 + 150*i, 1+i, c));
const count = Math.ceil(essay.length / 4);
const blocks = [0,1,2,3].map(i => step(1000 + i*3000, 1+i*count, essay.slice(i*count,(i+1)*count)));
const legacy = blocks.map(e => ({type:'paste', position:e.stepJSON.from-1, content:e.stepJSON.slice.content[0].text, timestamp:e.timestamp}));
const withFocus = blocks.flatMap(e=>[
  ...['blur','blur','focus','focus'].map((action,i)=>({type:'window',action,timestamp:e.timestamp - 80 + 10*i})), e
]);
let active, row, mode, calls, receivedText;
GoogleGenerativeAI.prototype.getGenerativeModel = function({model}) {
  return {generateContent: async prompt => {
    const segment = prompt.includes('\nPASSAGES\n');
    calls.push({part:segment?'passages':'essay', model});
    if (mode instanceof Error) throw mode;
    if (mode==='failure' || (mode==='partial' && !segment)) throw Object.assign(new Error('fixture model unavailable'),{status:404});
    if (mode === 'invalid') return {response:{text:()=>'{bad json'}};
    if (mode === 'fallback' && model === 'test-primary') throw Object.assign(new Error('busy'), {status:429});
    let data;
    if (segment) {
      const items = JSON.parse(prompt.split('\nPASSAGES\n')[1]);
      receivedText.segments = items.map(x=>x.text);
      data = {segment_analyses:items.map(item=>({segmentId:item.segmentId,verdict:'suspicious',aiProbability:90,riskTags:[],linguisticEvidence:'Fixture observation',telemetryEvidence:'Fixture measurement',tooltipExplanation:'Controlled model response'}))};
    } else {
      receivedText.document = JSON.parse(prompt.split('\nESSAY\n')[1]);
      data = {aiProbability:90,verdict:'mixed',confidence:'low',summary:'The account describes concrete observations from the writing task.',observations:[{excerpt:essay.slice(0,essay.indexOf('.')+1),observation:'The writer names the setting and the objects being observed.'},{excerpt:'Invented quotation',observation:'Must be discarded'}]};
    }
    return {response:{text:()=>JSON.stringify(data)}};
  }};
};
const fixture = express();
fixture.use(express.json());
fixture.get('/auth/v1/user', (req,res)=>res.json({id:'teacher',email:'reviewer@example.test',app_metadata:{},user_metadata:{}}));
fixture.all('/rest/v1/:table', (req,res)=>{
  if (req.method==='PATCH') {
    Object.assign(row,req.body);
    return res.status(204).end();
  }
  const tables={
    profiles:[{role:'teacher'}], submissions:[row],
    assignments:[{id:'assignment',teacher_id:'teacher',class_id:'class',ai_policy:'forbidden'}],
    teacher_settings:[{flag_threshold:70}],
    keystroke_logs: active.length ? [{id:'chunk',chunk_seq:1,events:active}] : []
  };
  const rows=tables[req.params.table];
  if (!rows) return res.sendStatus(404);
  return res.json(req.get('Accept')?.includes('vnd.pgrst.object') ? rows[0] : rows);
});
test('submission review uses captured edits and reports the outcome of each text check', async t => {
  const server = fixture.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  Object.assign(process.env, { SUPABASE_URL: origin, SUPABASE_SECRET_KEY: 'sb_secret_fixture',
    SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_fixture', GEMINI_REVIEW_MODEL: 'test-primary',
    GEMINI_REVIEW_FALLBACK_MODEL: 'test-fallback' });
  fixture.use('/app', require('../dist/index').app);

  async function review(events, provider, retry = false) {
    active = events;
    if (!retry) row = { id:'s', student_id:'student', assignment_id:'assignment', status:'submitted',
      final_text:essay, submission_version:1 };
    mode = provider; calls = []; receivedText = {};
    process.env.GEMINI_API_KEY = provider === 'off' ? '' : 'fixture';
    const res = await fetch(origin + '/app/analysis/s?deep=true', {
      method: 'POST', headers: { Authorization: 'Bearer fixture', 'Content-Type':'application/json' }, body: '{"deep":true}'
    });
    const payload = await res.json();
    assert.equal(res.status, 200, JSON.stringify(payload));
    return payload.data;
  }
  await t.test('typed and corrected passages retain spaces and use verbatim essay quotations', async () => {
    const corrected = [...typed, step(122000,essay.length+1,'x'), step(122150,essay.length+1,'',essay.length+2)];
    const result = await review(corrected, 'success');
    assert.equal(receivedText.segments.join(''), essay);
    assert.equal(receivedText.document, essay);
    assert.equal(result.assessmentStatus, 'complete');
    assert.equal(result.textForensics.observations.length, 1);
    assert.equal(result.confidence, 'low'); // provider reported low confidence
  });
  await t.test('four insertions give process-only evidence with no provider key', async () => {
    const result = await review(blocks, 'off');
    assert.equal(result.aiLikelihood, 52);
    assert.equal(result.sessionStats.totalPasteEvents, 4);
    assert.equal(result.textChecks.passages.status, 'not_configured');
    assert.equal(result.textChecks.document.status, 'not_configured');
    assert.equal(result.assessmentStatus, 'behavioral_only');
    assert.equal(calls.length, 0);
  });
  await t.test('repeated focus notifications count once per episode and never count as text edits', async () => {
    const result = await review(withFocus, 'success');
    assert.equal(result.sessionStats.totalTabSwitches, 4);
    assert.equal(result.confidence, 'low');
    assert.equal(result.aiLikelihood, 55);
  });
  await t.test('legacy paste records and explicit short pastes remain observable', async () => {
    const older = await review(legacy, 'off');
    assert.equal(older.sessionStats.totalPasteEvents, 4);
    const recent = await review([{...step(1000,1,'On Monday'),inputType:'paste'}], 'off');
    assert.equal(recent.sessionStats.totalPasteEvents, 1);
  });
  await t.test('retry retains the successful passage review and only runs the missing essay check', async () => {
    const partial = await review(typed, 'partial');
    assert.equal(partial.assessmentStatus, 'partial');
    assert.equal(partial.textChecks.document.status, 'model_unavailable');
    const complete = await review(typed, 'success', true);
    assert.deepEqual(calls.map(c => c.part), ['essay']);
    assert.deepEqual(complete.segments, partial.segments);
    assert.equal(complete.assessmentStatus, 'complete');
  });
  await t.test('model failures, invalid JSON and rate-limit fallback have distinct outcomes', async () => {
    const failed = await review(blocks, 'failure');
    assert.equal(failed.textChecks.document.status, 'model_unavailable');
    const invalid = await review(blocks, 'invalid');
    assert.equal(invalid.textChecks.passages.status, 'invalid_response');
    assert.equal(invalid.hasDeepAnalysis, false);
    const fallback = await review(blocks, 'fallback');
    assert.equal(fallback.textChecks.document.model, 'test-fallback');
    assert.equal(fallback.textChecks.passages.status, 'completed');
  });
  await t.test('provider diagnostics distinguish Google responses from transport failures and omit raw error data', async () => {
    const privateText = 'fixture-private-provider-detail';
    const cases = [
      [new GoogleGenerativeAIFetchError(privateText, 400, 'Bad Request', [{reason:'API_KEY_INVALID'}]), 'access_denied', 400, /API key/, 2],
      [new GoogleGenerativeAIFetchError(privateText, 503, 'Unavailable'), 'provider_error', 503, /server error/, 4],
      [new GoogleGenerativeAIAbortError(privateText), 'provider_error', undefined, /timed out/, 4],
      [new Error('Error fetching from the provider: fetch failed. ' + privateText), 'provider_error', undefined, /HTTP response/, 4],
      [new GoogleGenerativeAIResponseError(privateText, {}), 'invalid_response', undefined, /without usable text/, 2],
    ];
    for (const [error, status, httpStatus, reason, attempts] of cases) {
      const result = await review(blocks, error);
      assert.equal(calls.length, attempts);
      for (const check of Object.values(result.textChecks)) {
        assert.equal(check.status, status);
        assert.equal(check.httpStatus, httpStatus);
        assert.match(check.detail, reason);
        assert.equal(check.model, attempts === 2 ? 'test-primary' : 'test-fallback');
      }
      assert.ok(!JSON.stringify(result).includes(privateText));
    }
  });
});
