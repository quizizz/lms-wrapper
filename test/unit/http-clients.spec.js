/* eslint camelcase: 0 */
// Offline tests for the axios based clients (Canvas, Schoology/OAuth1, oauth2 helper).
// They pin the behaviour consumers rely on across the axios 0.21 -> 1.x upgrade:
// response.data shapes, custom transformResponse on text responses, error shapes,
// header access on errors and pagination.

const { expect } = require('chai');
const nock = require('nock');

const { Canvas, Schoology, LMSError } = require('../../src');
const OAuth = require('../../src/oauth');
const oauth2 = require('../../src/oauth2');

const CANVAS = 'https://canvas.example.com';
const SCHOOLOGY_API = 'https://api.schoology.com';

function newCanvas(fxs = {}) {
  return new Canvas({
    orgName: 'org',
    hostedUrl: CANVAS,
    redirectUri: 'https://quizizz.com/cb',
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    clientId: 'cid',
    clientSecret: 'csecret',
    userId: 'mongo-user',
    fxs,
  });
}

function newSchoology() {
  return new Schoology({
    hostedUrl: 'https://app.schoology.com',
    redirectUri: 'https://quizizz.com/schoology/cb',
    clientId: 'key',
    clientSecret: 'secret',
    userId: 'mongo-user',
    schoologyProfileId: '42',
    accessToken: { token: 'tok', secret: 'sec' },
  });
}

describe('axios clients (offline)', () => {
  before(() => nock.disableNetConnect());
  after(() => nock.enableNetConnect());
  afterEach(() => {
    const pending = nock.pendingMocks();
    nock.cleanAll();
    expect(pending, 'unused HTTP mocks').to.deep.equal([]);
  });

  describe('Canvas', () => {
    it('getProfile parses the text body and stringifies the numeric id', async () => {
      nock(CANVAS, { reqheaders: { authorization: 'Bearer access-1' } })
        .get('/api/v1/users/self/profile')
        .reply(200, '{"id": 12345678901234567, "name":"T"}', { 'Content-Type': 'application/json' });

      const canvas = newCanvas();
      const profile = await canvas.getProfile();
      expect(profile).to.deep.equal({ id: '12345678901234567', name: 'T' });
      expect(canvas.canvasUserId).to.equal('12345678901234567');
    });

    it('getSubmission parses the text body and stringifies user_id', async () => {
      nock(CANVAS)
        .get('/api/v1/courses/5/assignments/6/submissions/7')
        .reply(200, '{"id":1,"user_id":12345678901234567,"score":3}');

      const sub = await newCanvas().getSubmission({ courseId: 5, assignmentId: 6, studentCanvasId: 7 });
      expect(sub).to.deep.equal({ id: 1, user_id: '12345678901234567', score: 3 });
    });

    it('makeRequest still sends a JSON body on GET and returns { data, status }', async () => {
      nock(CANVAS)
        .get('/api/v1/courses/5/users', { enrollment_type: ['student'] }).query({ page: '1' })
        .reply(200, [{ id: 3 }]);

      const res = await newCanvas().makeRequest({
        url: '/api/v1/courses/5/users', method: 'GET', query: { page: 1 }, data: { enrollment_type: ['student'] },
      });
      expect(res).to.deep.equal({ data: [{ id: 3 }], status: 200 });
    });

    // Paginated Canvas lists (getCourses, listStudents, ...) are not covered here: on main the
    // text-mode "[]" page is never seen as empty by paginatedCollect, so they keep paging until
    // Canvas errors. Reproduced with axios 0.21.1 too; tracked as a follow-up, not changed here.

    it('createAssignment returns response.data', async () => {
      nock(CANVAS)
        .post('/api/v1/courses/5/assignments')
        .reply(200, { id: 77, name: 'quiz' });

      const assignment = await newCanvas().createAssignment({
        courseId: 5, assignmentName: 'quiz', assignmentDescription: 'd', dueAt: null, unlockAt: null,
        studentIds: [], pointsPossible: 10, isGraded: true,
      });
      expect(assignment).to.include({ id: 77, name: 'quiz' });
    });

    it('refreshes the token and retries on a 401 with WWW-Authenticate', async () => {
      const saved = [];
      nock(CANVAS)
        .get('/api/v1/users/self/profile')
        .matchHeader('authorization', 'Bearer access-1')
        .reply(401, '{"errors":[{"message":"expired"}]}', { 'WWW-Authenticate': 'Bearer realm="canvas-lms"' })
        .post('/login/oauth2/token', { grant_type: 'refresh_token', client_id: 'cid', client_secret: 'csecret', refresh_token: 'refresh-1' })
        .reply(200, { access_token: 'access-2', user: { id: 555 } })
        .get('/api/v1/users/self/profile')
        .matchHeader('authorization', 'Bearer access-2')
        .reply(200, '{"id": 555}');

      const canvas = newCanvas({ setToken: (userId, token) => saved.push({ userId, token }) });
      const profile = await canvas.getProfile();
      expect(profile.id).to.equal('555');
      expect(saved).to.have.length(1);
      expect(saved[0].token.access_token).to.equal('access-2');
    });

    it('wraps other API errors in LMSError canvas.UKW with the response body', async () => {
      nock(CANVAS)
        .post('/api/v1/courses/5/assignments')
        .reply(500, { errors: ['boom'] });

      try {
        await newCanvas().createAssignment({ courseId: 5, studentIds: [] });
        expect.fail('should throw');
      } catch (err) {
        expect(err).to.be.instanceOf(LMSError);
        expect(err.type).to.equal('canvas.UKW');
        expect(err.cause.err).to.deep.equal({ errors: ['boom'] });
      }
    });

    it('getTokensFromCode posts JSON and returns the tokens', async () => {
      nock(CANVAS)
        .post('/login/oauth2/token', {
          client_id: 'cid', client_secret: 'csecret', grant_type: 'authorization_code', code: 'abc', redirect_uri: 'https://quizizz.com/cb',
        })
        .matchHeader('content-type', /application\/json/)
        .reply(200, { access_token: 'a', refresh_token: 'r' });

      const tokens = await newCanvas().getTokensFromCode('abc');
      expect(tokens).to.deep.equal({ accessToken: 'a', refreshToken: 'r' });
    });
  });

  describe('Schoology / OAuth1', () => {
    it('parses the form-encoded request token body (responseType json falls back to text)', async () => {
      nock(SCHOOLOGY_API)
        .get('/v1/oauth/request_token')
        .query(true)
        .reply(200, 'oauth_token=rt&oauth_token_secret=rs&xoauth_token_ttl=600', { 'Content-Type': 'application/x-www-form-urlencoded' });

      const cached = [];
      const schoology = newSchoology();
      schoology.cacheRequestToken = (t) => cached.push(t);
      const url = await schoology.getAuthorizationURL();
      expect(url).to.match(/^https:\/\/app\.schoology\.com\/oauth\/authorize\?oauth_token=rt&oauth_callback=/);
      expect(cached[0]).to.include({ token: 'rt', secret: 'rs' });
    });

    it('sends the OAuth header and follows absolute links.next URLs', async () => {
      nock(SCHOOLOGY_API)
        .get('/v1/sections/9/enrollments')
        .query({ type: 'member' })
        .matchHeader('authorization', /^OAuth realm="Schoology API", .*oauth_consumer_key=key/)
        .reply(200, { enrollment: [{ id: 1 }], links: { next: `${SCHOOLOGY_API}/v1/sections/9/enrollments?type=member&start=20` } })
        // existing behaviour: the original query is appended again to links.next
        .get('/v1/sections/9/enrollments')
        .query({ type: ['member', 'member'], start: '20' })
        .reply(200, { enrollment: [{ id: 2 }], links: {} });

      const students = await newSchoology().listStudents({ sectionId: 9 });
      expect(students).to.deep.equal([{ id: 1 }, { id: 2 }]);
    });

    it('maps 403 to schoology.INVALID_OAUTH_HEADER', async () => {
      nock(SCHOOLOGY_API).get('/v1/users/me').reply(403, { error: 'nope' });
      try {
        await newSchoology().getProfile();
        expect.fail('should throw');
      } catch (err) {
        expect(err.type).to.equal('schoology.INVALID_OAUTH_HEADER');
        expect(err.cause.response).to.deep.include({ status: 403, data: { error: 'nope' } });
      }
    });

    it('maps a 401 with WWW-Authenticate to schoology.EXPIRED_TOKEN', async () => {
      nock(SCHOOLOGY_API).get('/v1/users/me').reply(401, {}, { 'WWW-Authenticate': 'OAuth' });
      try {
        await newSchoology().getProfile();
        expect.fail('should throw');
      } catch (err) {
        expect(err.type).to.equal('schoology.EXPIRED_TOKEN');
      }
    });

    it('OAuth.makeRequest treats relative paths as relative to apiBase', async () => {
      nock(SCHOOLOGY_API).get('/v1/users/42/sections').query({ start: '0' }).reply(200, { ok: true });
      const client = new OAuth({ apiBase: SCHOOLOGY_API, requestToken: {}, accessToken: { token: 't', secret: 's' } });
      const res = await client.makeRequest({ url: 'v1/users/42/sections', method: 'GET', query: { start: 0 } });
      expect(res).to.deep.equal({ data: { ok: true }, status: 200 });
    });
  });

  describe('oauth2 helper', () => {
    it('get resolves { status, data }', async () => {
      nock('https://www.googleapis.com').get('/userinfo/v2/me').reply(200, { email: 'a@b.c' });
      const res = await oauth2.get('https://www.googleapis.com', 'userinfo/v2/me', {}, { Authorization: 'Bearer x' });
      expect(res).to.deep.equal({ status: 200, data: { email: 'a@b.c' } });
    });

    it('get maps a 403 Forbidden to LMSError edmodo.FORBIDDEN', async () => {
      nock('https://www.googleapis.com').get('/userinfo/v2/me').reply(403, { error: 'Forbidden' });
      try {
        await oauth2.get('https://www.googleapis.com', 'userinfo/v2/me', {}, {});
        expect.fail('should throw');
      } catch (err) {
        expect(err).to.be.instanceOf(LMSError);
        expect(err.type).to.equal('edmodo.FORBIDDEN');
      }
    });

    it('get maps network failures to edmodo.ERROR with the message', async () => {
      nock('https://www.googleapis.com').get('/userinfo/v2/me').replyWithError('socket hang up');
      try {
        await oauth2.get('https://www.googleapis.com', 'userinfo/v2/me', {}, {});
        expect.fail('should throw');
      } catch (err) {
        expect(err.type).to.equal('edmodo.ERROR');
        expect(err.cause.message).to.match(/socket hang up/);
      }
    });
  });
});
