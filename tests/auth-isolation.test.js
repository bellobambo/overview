const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const express = require('express');

const serverKey = 'sb_secret_local_fixture';
const publicKey = 'sb_publishable_local_fixture';
const teacher = { id: 'teacher-1', email: 'teacher@example.test', user_metadata: { role: 'teacher' } };
const student = { id: 'student-1', email: 'student@example.test', user_metadata: { role: 'student' } };
const users = [teacher, student];
const profiles = new Map();
const sessions = new Map();
const refreshTokens = new Map();
const writes = [];
let denyProfileRead;
let origin;
let server;

function issueSession(res, user) {
  if (!user) return res.status(401).json({ message: 'Unknown test user' });
  const access = 'access-' + (sessions.size + 1);
  const refresh = 'refresh-' + (sessions.size + 1);
  sessions.set(access, user);
  refreshTokens.set(refresh, user);
  return res.json({ user, access_token: access, refresh_token: refresh, token_type: 'bearer', expires_in: 3600 });
}

test.before(async () => {
  // Exercise the real Express routes, Supabase SDK and HTTP headers on loopback.
  const fixture = express();
  fixture.use(express.json());
  fixture.post('/auth/v1/signup', (req, res) => issueSession(res, users.find(user => user.email === req.body.email)));
  fixture.post('/auth/v1/token', (req, res) => {
    const user = req.query.grant_type === 'refresh_token'
      ? refreshTokens.get(req.body.refresh_token)
      : users.find(user => user.email === req.body.email);
    return issueSession(res, user);
  });
  fixture.get('/auth/v1/user', (req, res) => {
    const user = sessions.get(req.get('authorization')?.slice(7));
    return user ? res.json(user) : res.status(401).json({ message: 'Invalid token' });
  });
  fixture.post('/auth/v1/logout', (req, res) => {
    const valid = sessions.has(req.get('authorization')?.slice(7));
    return res.sendStatus(valid ? 204 : 401);
  });
  fixture.all('/rest/v1/:table', (req, res) => {
    const table = req.params.table;
    const bearer = req.get('authorization');
    if (req.method !== 'GET') writes.push({ table, prefer: req.get('prefer') });
    if (req.get('apikey') !== serverKey || (bearer && bearer !== 'Bearer ' + serverKey) ||
        (table === 'profiles' && req.method === 'GET' && denyProfileRead)) {
      return res.status(403).json({ code: '42501', message: 'permission denied for table ' + table });
    }
    if (table === 'profiles') {
      if (req.method === 'POST') {
        if (!profiles.has(req.body.id)) profiles.set(req.body.id, req.body);
        return res.status(201).end();
      }
      const id = req.query.id.slice('eq.'.length);
      const profile = profiles.get(id);
      if (req.query.select === 'role') return res.json(profile ? [{ role: profile.role }] : []);
      return res.json(profile);
    }
    if (table === 'class_members') return res.json([{ class_id: 'class-1' }]);
    if (table === 'classes') return res.json([{ id: 'class-1' }]);
    if (table === 'assignments') return res.json([{ id: 'assignment-1', class_id: 'class-1' }]);
    return res.sendStatus(404);
  });

  server = fixture.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
  Object.assign(process.env, {
    SUPABASE_URL: origin,
    SUPABASE_SECRET_KEY: serverKey,
    SUPABASE_SERVICE_ROLE_KEY: serverKey,
    SUPABASE_PUBLISHABLE_KEY: publicKey,
    SUPABASE_ANON_KEY: '',
  });
  fixture.use('/api', require('../dist/index').app);
});

test.beforeEach(() => {
  profiles.clear();
  sessions.clear();
  refreshTokens.clear();
  writes.length = 0;
  denyProfileRead = false;
  for (const user of users) {
    user.app_metadata = {};
    profiles.set(user.id, { id: user.id, role: user.user_metadata.role, full_name: user.id, class_ids: [] });
  }
});

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
});

async function request(path, { body, token } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(origin + '/api' + path, {
    method: body ? 'POST' : 'GET',
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, payload: await response.json() };
}

async function signIn(user) {
  const result = await request('/auth/signin', { body: { email: user.email, password: 'fixture-password' } });
  assert.equal(result.status, 200);
  return result.payload.data.session;
}

async function checkViews(token, user) {
  const [profile, classes, assignments] = await Promise.all(
    ['/profile', '/classes', '/assignments'].map(path => request(path, { token }))
  );
  assert.equal(profile.status, 200, JSON.stringify(profile.payload));
  assert.equal(profile.payload.data.user.id, user.id);
  assert.equal(classes.status, 200);
  assert.equal(classes.payload.data.classes[0].id, 'class-1');
  assert.equal(assignments.status, 200);
  assert.equal(assignments.payload.data.assignments[0].id, 'assignment-1');
}

test('signup keeps backend access when the profile trigger has already inserted a row', async () => {
  const signup = await request('/auth/signup', {
    body: { email: teacher.email, password: 'fixture-password', role: 'teacher', full_name: 'Test Teacher' },
  });
  assert.equal(signup.status, 201);
  await checkViews(signup.payload.data.session.access_token, teacher);
  assert.equal(writes.length, 1);
  assert.match(writes[0].prefer, /resolution=ignore-duplicates/);
  assert.equal(profiles.get(teacher.id).full_name, teacher.id);
});

test('signin and refresh preserve backend table access across two users', async () => {
  // A session issued before this backend process started can already read its data.
  sessions.set('existing-session', teacher);
  await checkViews('existing-session', teacher);
  const first = await signIn(teacher);
  const second = await signIn(student);
  await Promise.all([checkViews(first.access_token, teacher), checkViews(second.access_token, student)]);

  const refresh = await request('/auth/refresh', { body: { refresh_token: second.refresh_token } });
  assert.equal(refresh.status, 200);
  const renewed = refresh.payload.data.session.access_token;
  assert.notEqual(renewed, second.access_token);
  await checkViews(renewed, student);
  assert.equal((await request('/auth/signout', { body: {}, token: renewed })).status, 200);
  await checkViews(first.access_token, teacher);
});

test('a profile read permission error returns 500 without a profile write', async () => {
  teacher.app_metadata.role = 'teacher';
  const { access_token } = await signIn(teacher);
  denyProfileRead = true;
  const result = await request('/classes', { token: access_token });
  assert.equal(result.status, 500);
  assert.equal(result.payload.error, undefined);
  assert.deepEqual(writes, []);
});

test('a missing profile or a row with a missing role returns 403', async () => {
  const { access_token } = await signIn(student);
  profiles.delete(student.id);
  assert.equal((await request('/profile', { token: access_token })).status, 403);
  student.app_metadata.role = 'student';
  profiles.set(student.id, { id: student.id, role: null });
  assert.equal((await request('/profile', { token: access_token })).status, 403);
  assert.deepEqual(writes, []);
});

test('a missing row can be restored from a server-managed role', async () => {
  const { access_token } = await signIn(student);
  profiles.delete(student.id);
  student.app_metadata.role = 'student';
  const result = await request('/profile', { token: access_token });
  assert.equal(result.status, 200);
  assert.equal(result.payload.data.user.role, 'student');
  assert.match(writes[0].prefer, /resolution=ignore-duplicates/);
});
