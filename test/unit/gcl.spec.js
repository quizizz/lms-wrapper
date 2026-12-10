/* eslint camelcase: 0 */
// Offline tests for the Google Classroom client. They pin the public behaviour
// consumers rely on across the googleapis 27 -> current upgrade: return shapes
// (response.data unwrapped, tokenInfo returning the full response), request
// bodies, paging, token refresh + setToken, and the LMSError mapping.

const { EventEmitter } = require('events');
const { expect } = require('chai');
const nock = require('nock');

const { GCL, LMSError } = require('../../src');

const CLASSROOM = 'https://classroom.googleapis.com';
// google-auth-library moved the token endpoint; match the old and new one.
const TOKEN_HOST = /^https:\/\/(oauth2|www)\.googleapis\.com(:443)?$/;
const TOKEN_PATH = /^\/(oauth2\/v4\/)?token$/;

function freshTokens() {
  return {
    access_token: 'at-1',
    refresh_token: 'rt-1',
    token_type: 'Bearer',
    lastRefresh: new Date().toISOString(),
  };
}

function newGCL(tokens = freshTokens()) {
  const saved = [];
  const gcl = new GCL('lms.gcl.test', new EventEmitter(), {
    client_id: 'client-id',
    client_secret: 'client-secret',
    redirect_uri: 'https://quizizz.com/lms/gcl/callback',
    scope: ['https://www.googleapis.com/auth/classroom.courses.readonly', 'email'],
  }, {}, {
    getToken: () => Promise.resolve(tokens),
    setToken: (userId, token) => {
      saved.push({ userId, token });
      return Promise.resolve();
    },
  });
  return { gcl, saved };
}

async function expectLMSError(promise, type) {
  try {
    await promise;
  } catch (err) {
    expect(err).to.be.instanceOf(LMSError);
    expect(err.type).to.equal(type);
    return err;
  }
  throw new Error(`expected LMSError ${type}`);
}

describe('GCL (offline)', () => {
  before(() => nock.disableNetConnect());
  after(() => nock.enableNetConnect());
  afterEach(() => {
    const pending = nock.pendingMocks();
    nock.cleanAll();
    expect(pending, 'unused HTTP mocks').to.deep.equal([]);
  });

  describe('auth', () => {
    it('getAuthorizationURL keeps offline access, granted scopes and extras', () => {
      const { gcl } = newGCL();
      const url = new URL(gcl.getAuthorizationURL({ state: 'xyz', login_hint: 'a@b.c' }));
      expect(url.origin + url.pathname).to.equal('https://accounts.google.com/o/oauth2/v2/auth');
      const q = Object.fromEntries(url.searchParams);
      expect(q).to.include({
        access_type: 'offline',
        include_granted_scopes: 'true',
        client_id: 'client-id',
        redirect_uri: 'https://quizizz.com/lms/gcl/callback',
        response_type: 'code',
        state: 'xyz',
        login_hint: 'a@b.c',
        scope: 'https://www.googleapis.com/auth/classroom.courses.readonly email',
      });
    });

    it('getTokens exchanges the code and returns the legacy token shape', async () => {
      nock(TOKEN_HOST)
        .post(TOKEN_PATH, (body) => body.code === 'the-code' && body.grant_type === 'authorization_code'
          && body.redirect_uri === 'https://quizizz.com/lms/gcl/callback')
        .reply(200, { access_token: 'new-at', refresh_token: 'new-rt', token_type: 'Bearer', expires_in: 3599, id_token: 'x' });

      const tokens = await newGCL().gcl.getTokens('the-code');
      expect(tokens).to.deep.equal({
        access_token: 'new-at', expires_in: 3600, token_type: 'Bearer', refresh_token: 'new-rt',
      });
    });

    it('refreshToken refreshes and returns the legacy token shape', async () => {
      nock(TOKEN_HOST)
        .post(TOKEN_PATH, (body) => body.grant_type === 'refresh_token' && body.refresh_token === 'rt-1')
        .reply(200, { access_token: 'at-2', token_type: 'Bearer', expires_in: 3599 });

      const tokens = await newGCL().gcl.refreshToken(freshTokens());
      expect(tokens).to.deep.include({ access_token: 'at-2', expires_in: 3600, token_type: 'Bearer' });
      // google-auth-library keeps the refresh token it already had
      expect(tokens.refresh_token).to.equal('rt-1');
    });

    it('tokenInfo resolves the full response so callers can read response.data', async () => {
      nock('https://www.googleapis.com')
        .post('/oauth2/v2/tokeninfo').query({ access_token: 'at-1' })
        .reply(200, { email: 't@school.edu', scope: 'email', expires_in: 100, verified_email: true });
      // googleapis 27 used GET for the same endpoint
      nock('https://www.googleapis.com')
        .get('/oauth2/v2/tokeninfo').query({ access_token: 'at-1' })
        .reply(200, { email: 't@school.edu', scope: 'email', expires_in: 100, verified_email: true });

      const response = await newGCL().gcl.tokenInfo('user-1');
      expect(response.status).to.equal(200);
      expect(response.data).to.deep.include({ email: 't@school.edu', verified_email: true });
      nock.cleanAll(); // only one of the two verbs is used
    });
  });

  describe('makeRequest', () => {
    it('getCourses returns response.data.courses with a fresh token and does not save it', async () => {
      nock(CLASSROOM, { reqheaders: { authorization: 'Bearer at-1' } })
        .get('/v1/courses').query({ courseStates: 'ACTIVE', teacherId: 'me' })
        .reply(200, { courses: [{ id: 'c1' }] });

      const { gcl, saved } = newGCL();
      expect(await gcl.getCourses('user-1')).to.deep.equal([{ id: 'c1' }]);
      expect(saved).to.deep.equal([]);
    });

    it('getCourses returns [] when the response has no courses', async () => {
      nock(CLASSROOM).get('/v1/courses').query(true).reply(200, {});
      expect(await newGCL().gcl.getCourses('user-1')).to.deep.equal([]);
    });

    it('refreshes a token without lastRefresh, retries, and calls setToken with the new credentials', async () => {
      nock(TOKEN_HOST)
        .post(TOKEN_PATH, (body) => body.refresh_token === 'rt-1')
        .reply(200, { access_token: 'at-2', token_type: 'Bearer', expires_in: 3599 });
      nock(CLASSROOM, { reqheaders: { authorization: 'Bearer at-2' } })
        .get('/v1/courses').query(true)
        .reply(200, { courses: [] });

      const tokens = { access_token: 'at-1', refresh_token: 'rt-1' };
      const { gcl, saved } = newGCL(tokens);
      await gcl.getCourses('user-1');
      expect(saved).to.have.length(1);
      expect(saved[0].userId).to.equal('user-1');
      expect(saved[0].token).to.include({ access_token: 'at-2', refresh_token: 'rt-1' });
    });

    it('maps invalid_grant on refresh to gcl.FORBIDDEN', async () => {
      nock(TOKEN_HOST)
        .post(TOKEN_PATH)
        .reply(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });

      const { gcl } = newGCL({ access_token: 'at-1', refresh_token: 'rt-1' });
      const err = await expectLMSError(gcl.getCourses('user-1'), 'gcl.FORBIDDEN');
      expect(err.cause).to.deep.equal({ userId: 'user-1' });
    });

    it('maps "invalid authentication credentials" to gcl.FORBIDDEN', async () => {
      nock(CLASSROOM).get('/v1/courses').query(true).reply(401, {
        error: { code: 401, message: 'Request had invalid authentication credentials. Expected OAuth 2 access token.', status: 'UNAUTHENTICATED' },
      });
      await expectLMSError(newGCL().gcl.getCourses('user-1'), 'gcl.FORBIDDEN');
    });

    it('maps @ClassroomDisabled to gcl.DISABLED', async () => {
      nock(CLASSROOM).get('/v1/courses').query(true).reply(403, {
        error: { code: 403, message: '@ClassroomDisabled The user is not permitted to access the Classroom API.', status: 'PERMISSION_DENIED' },
      });
      await expectLMSError(newGCL().gcl.getCourses('user-1'), 'gcl.DISABLED');
    });

    it('rethrows other API errors with the API message and code', async () => {
      nock(CLASSROOM).get('/v1/courses/c1/courseWork/w1').reply(404, {
        error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND' },
      });
      try {
        await newGCL().gcl.getAssignment('user-1', { courseId: 'c1', courseWorkId: 'w1' });
        expect.fail('should throw');
      } catch (err) {
        expect(err).not.to.be.instanceOf(LMSError);
        expect(err.message).to.equal('Requested entity was not found.');
        expect(err.code).to.equal(404);
      }
    });

    it('requestWithToken still accepts a node-callback style api function', async () => {
      const seen = [];
      const api = (params, cb) => {
        seen.push(params);
        setImmediate(() => cb(null, { data: { ok: true } }));
      };
      const res = await newGCL().gcl.requestWithToken(freshTokens(), api, { foo: 1 });
      expect(res).to.deep.equal({ data: { ok: true } });
      expect(seen[0].foo).to.equal(1);
      expect(seen[0].auth.credentials.access_token).to.equal('at-1');
    });
  });

  describe('classroom calls', () => {
    const game = { createdAt: Date.UTC(2026, 0, 15, 10, 0, 0), expiry: 3600 };

    it('createAssignment sends the coursework body and returns the created resource', async () => {
      let body;
      nock(CLASSROOM)
        .post('/v1/courses/c1/courseWork', (b) => {
          body = b;
          return true;
        })
        .reply(200, { id: 'w1', state: 'PUBLISHED' });

      const res = await newGCL().gcl.createAssignment('user-1', {
        courseId: 'c1', title: 'Quiz', description: 'desc', link: { url: 'https://quizizz.com/x' }, game,
        grading: { isGraded: true, maxPoints: 20 },
      });
      expect(res).to.deep.equal({ id: 'w1', state: 'PUBLISHED' });
      expect(body).to.deep.include({
        title: 'Quiz',
        description: 'desc',
        materials: [{ link: { url: 'https://quizizz.com/x' } }],
        state: 'PUBLISHED',
        workType: 'ASSIGNMENT',
        maxPoints: 20,
      });
      const due = new Date(game.createdAt + 3600 * 1000);
      expect(body.dueDate).to.deep.equal({ year: due.getFullYear(), month: due.getMonth() + 1, day: due.getDate() });
      expect(body.dueTime).to.deep.equal({ hours: due.getHours(), minutes: due.getMinutes(), seconds: 0, nanos: 0 });
    });

    it('createIndividualAssignments with startDate creates a scheduled draft for the given students', async () => {
      let body;
      nock(CLASSROOM)
        .post('/v1/courses/c1/courseWork', (b) => {
          body = b;
          return true;
        })
        .reply(200, { id: 'w2' });

      await newGCL().gcl.createIndividualAssignments('user-1', {
        courseId: 'c1', title: 'Quiz', link: [{ url: 'u1' }, { url: 'u2' }], game, studentIds: ['s1', 's2'],
        startDate: '2026-02-01T00:00:00Z',
      });
      expect(body).to.deep.include({
        assigneeMode: 'INDIVIDUAL_STUDENTS',
        individualStudentsOptions: { studentIds: ['s1', 's2'] },
        state: 'DRAFT',
        scheduledTime: '2026-02-01T00:00:00Z',
        maxPoints: 0,
      });
      expect(body.materials).to.have.length(2);
    });

    it('restartAssignment fetches the coursework and patches dueDate/dueTime', async () => {
      let body;
      nock(CLASSROOM)
        .get('/v1/courses/c1/courseWork/w1')
        .reply(200, { id: 'w1', title: 'Quiz' })
        .patch('/v1/courses/c1/courseWork/w1', (b) => {
          body = b;
          return true;
        })
        .query({ updateMask: 'dueDate,dueTime' })
        .reply(200, { id: 'w1', title: 'Quiz', patched: true });

      const res = await newGCL().gcl.restartAssignment('user-1', { courseId: 'c1', courseWorkId: 'w1', game });
      expect(res).to.deep.equal({ id: 'w1', title: 'Quiz', patched: true });
      expect(body).to.include.keys('id', 'title', 'dueDate', 'dueTime');
    });

    it('announce posts the announcement', async () => {
      nock(CLASSROOM)
        .post('/v1/courses/c1/announcements', {
          text: 'hello', materials: [{ link: { url: 'u' } }], state: 'PUBLISHED',
        })
        .reply(200, { id: 'a1' });
      expect(await newGCL().gcl.announce('user-1', { courseId: 'c1', text: 'hello', links: [{ url: 'u' }] }))
        .to.deep.equal({ id: 'a1' });
    });

    it('getCourseStudents follows nextPageToken', async () => {
      nock(CLASSROOM)
        .get('/v1/courses/c1/students').query({ pageSize: '20' })
        .reply(200, { students: [{ userId: 's1' }], nextPageToken: 'p2' })
        .get('/v1/courses/c1/students').query({ pageSize: '20', pageToken: 'p2' })
        .reply(200, { students: [{ userId: 's2' }] });

      const students = await newGCL().gcl.getCourseStudents('user-1', { courseId: 'c1' });
      expect(students).to.deep.equal([{ userId: 's1' }, { userId: 's2' }]);
    });

    it('getAllSubmissions follows nextPageToken', async () => {
      nock(CLASSROOM)
        .get('/v1/courses/c1/courseWork/w1/studentSubmissions').query({ pageSize: '20' })
        .reply(200, { studentSubmissions: [{ id: 'sub1' }], nextPageToken: 'p2' })
        .get('/v1/courses/c1/courseWork/w1/studentSubmissions').query({ pageSize: '20', pageToken: 'p2' })
        .reply(200, {});

      const subs = await newGCL().gcl.getAllSubmissions('user-1', { courseId: 'c1', courseWorkId: 'w1' });
      expect(subs).to.deep.equal([{ id: 'sub1' }]);
    });

    it('getSingleCourseStudent returns the student', async () => {
      nock(CLASSROOM).get('/v1/courses/c1/students/s1').reply(200, { userId: 's1' });
      expect(await newGCL().gcl.getSingleCourseStudent('teacher-1', 'c1', 's1')).to.deep.equal({ userId: 's1' });
    });

    it('gradeAssignment patches the submission with the grade update mask', async () => {
      nock(CLASSROOM)
        .patch('/v1/courses/c1/courseWork/w1/studentSubmissions/sub1', { assignedGrade: 5, draftGrade: 5 })
        .query({ updateMask: 'assignedGrade,draftGrade' })
        .reply(200, { id: 'sub1', assignedGrade: 5 });

      const res = await newGCL().gcl.gradeAssignment('user-1', {
        courseId: 'c1', courseWorkId: 'w1', subId: 'sub1', newSub: { assignedGrade: 5, draftGrade: 5 },
      });
      expect(res).to.deep.equal({ id: 'sub1', assignedGrade: 5 });
    });

    it('getPaginatedDomainUsers pages through the admin directory API', async () => {
      nock('https://admin.googleapis.com')
        .get('/admin/directory/v1/users').query({ customer: 'my_customer', pageSize: '20' })
        .reply(200, { users: [{ id: 'u1' }], nextPageToken: 'n' })
        .get('/admin/directory/v1/users').query({ customer: 'my_customer', pageSize: '20', pageToken: 'n' })
        .reply(200, { users: [{ id: 'u2' }] });

      const users = await newGCL().gcl.getPaginatedDomainUsers('user-1', { customer: 'my_customer' });
      expect(users).to.deep.equal([{ id: 'u1' }, { id: 'u2' }]);
    });

    it('createRegistration validates params and posts the roster feed', async () => {
      await expectLMSError(newGCL().gcl.createRegistration({ userId: 1, courseId: 'c1' }), 'gcl.INVALID_PARAMS');

      nock(CLASSROOM)
        .post('/v1/registrations', {
          feed: { feedType: 'COURSE_ROSTER_CHANGES', courseRosterChangesInfo: { courseId: 'c1' } },
          cloudPubsubTopic: { topicName: 'projects/p/topics/t' },
        })
        .reply(200, { registrationId: 'r1' });

      const res = await newGCL().gcl.createRegistration({ userId: 'user-1', courseId: 'c1', topicName: 'projects/p/topics/t' });
      expect(res).to.deep.equal({ status: true, registrationId: 'r1' });
    });

    it('deleteRegistration validates params and deletes', async () => {
      await expectLMSError(newGCL().gcl.deleteRegistration({ userId: 'u', registrationId: null }), 'gcl.INVALID_PARAMS');

      nock(CLASSROOM).delete('/v1/registrations/r1').reply(200, {});
      await newGCL().gcl.deleteRegistration({ userId: 'user-1', registrationId: 'r1' });
    });
  });
});
