import { jest } from '@jest/globals';
import type { SpiedFunction } from 'jest-mock';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ConfigSchema } from './config.js';
import { GitLabGraphQLClient } from './gitlab-client.js';
import { GitLabMCPServer, createOriginGuard } from './index.js';

// Exercise SDK schema discovery, validation, routing, and the actual REST client.
describe('MCP tool calls', () => {
  let client: Client;
  let server: Server;
  let fetchMock: SpiedFunction<typeof fetch>;

  beforeEach(async () => {
    const service = new GitLabMCPServer();
    server = (service as unknown as { createServer(): Server }).createServer();
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    client = new Client({ name: 'regression-client', version: '1.0.0' });
    await client.connect(clientTransport);
    fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 123 }), { status: 201 }),
    );
  });

  afterEach(async () => {
    fetchMock.mockRestore();
    await client.close();
    await server.close();
  });

  it.each(['object', 'string'])('sends nested REST bodies supplied as %s (#41)', async format => {
    const body = { body: 'comment text', position: { position_type: 'text', new_line: 1760 } };
    const listed = await client.listTools();
    const schema = listed.tools.find(t => t.name === 'execute_rest_write')!.inputSchema;
    expect(schema.properties).toHaveProperty('body');
    const result = await client.callTool({ name: 'execute_rest_write', arguments: {
      method: 'POST', path: '/projects/foo%2Fbar/merge_requests/18/discussions',
      body: format === 'string' ? JSON.stringify(body) : body,
      userCredentials: { accessToken: 'per-user-test-token' },
    } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/v4/projects/foo%2Fbar/merge_requests/18/discussions');
    expect(JSON.parse(init!.body as string)).toEqual(body);
    expect(new Headers(init!.headers).get('authorization')).toBe('Bearer per-user-test-token');
    expect(result.structuredContent).toEqual({ id: 123 });
    expect(result.content).toEqual([{ type: 'text', text: '{\n  "id": 123\n}' }]);
  });

  it('returns tool errors for invalid input and GitLab failures', async () => {
    const invalid = await client.callTool({ name: 'execute_rest_write', arguments: { method: 'GET' } });
    expect(invalid.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ message: 'Forbidden' }), { status: 403 }));
    const failed = await client.callTool({ name: 'execute_rest_write', arguments: {
      method: 'POST', path: '/projects/42/issues', body: { title: 'x' },
      userCredentials: { accessToken: 'test' },
    } });
    expect(failed.isError).toBe(true);
    expect(failed.content).toEqual([{ type: 'text', text: expect.stringContaining('Forbidden') }]);
  });

  it('rejects malformed JSON body strings before fetching', async () => {
    const result = await client.callTool({ name: 'execute_rest_write', arguments: {
      method: 'POST', path: '/projects', body: '{', userCredentials: { accessToken: 'test' },
    } });
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns valid text for 204 responses', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const result = await client.callTool({ name: 'execute_rest_write', arguments: {
      method: 'DELETE', path: '/projects/42', userCredentials: { accessToken: 'test' },
    } });
    expect(result.content).toEqual([{ type: 'text', text: 'null' }]);
    expect(result.isError).toBeUndefined();
  });

  it('routes achievement awards with per-call credentials and structured output', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: { user: { id: 'gid://gitlab/User/7' } } }), { headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ data: { achievementsAward: { errors: [], userAchievement: { id: 'gid://gitlab/Achievements::UserAchievement/45' } } } }), { headers: { 'Content-Type': 'application/json' } }));
    const result = await client.callTool({ name: 'award_achievement', arguments: {
      achievementId: '12', username: 'alice', userCredentials: { accessToken: 'achievement-user' },
    } });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({ errors: [], userAchievement: { id: 'gid://gitlab/Achievements::UserAchievement/45' } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new Headers(fetchMock.mock.calls[1][1]!.headers).get('authorization')).toBe('Bearer achievement-user');
  });

  describe('repository exploration', () => {
    const args = { projectPath: 'team/sub/project', userCredentials: { accessToken: 'reader' } };
    const filePath = 'src/test #1?.ts';
    function mockFile(content: string) {
      const bytes = Buffer.from(content);
      fetchMock.mockResolvedValueOnce(Response.json({
        encoding: 'base64', content: bytes.toString('base64'), size: bytes.length, commit_id: 'abc123',
      }));
    }

    it('discovers the read-only contracts and renders trace-code with or without arguments', async () => {
      const { tools } = await client.listTools();
      for (const name of ['search_code', 'get_file_lines', 'list_repository_commits']) {
        const tool = tools.find(t => t.name === name);
        expect(tool?.annotations?.readOnlyHint).toBe(true);
        expect(tool?.outputSchema?.type).toBe('object');
      }
      const prompt = (await client.listPrompts()).prompts.find(p => p.name === 'trace-code');
      expect(prompt?.arguments?.every(a => !a.required)).toBe(true);
      const empty = await client.getPrompt({ name: 'trace-code' });
      expect(empty.messages[0].content).toMatchObject({ text: expect.stringContaining('ask if unclear') });
      const filled = await client.getPrompt({ name: 'trace-code', arguments: {
        projectPath: args.projectPath, query: 'renderWidget', ref: 'stable',
      } });
      for (const term of ['renderWidget', 'stable', args.projectPath, 'get_file_lines', 'list_repository_commits']) {
        expect(filled.messages[0].content).toMatchObject({ text: expect.stringContaining(term) });
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('supports a self-managed path prefix and enforces the API root, pinning and page cap', async () => {
      const gitlab = new GitLabGraphQLClient(ConfigSchema.parse({
        gitlabUrl: 'https://example.org/gitlab/', readToken: 'read-only', maxPageSize: 2,
      }));
      fetchMock.mockResolvedValueOnce(Response.json([])).mockResolvedValueOnce(Response.json([]));
      const params = { projectPath: 'g/p', searchTerm: 'demo', page: 1, perPage: 50 };
      expect(await gitlab.searchCode(params)).toMatchObject({ perPage: 2, rows: [] });
      const other = { accessToken: 'user', gitlabUrl: 'https://other.example' };
      await gitlab.searchCode(params, other);
      for (const [i, token] of ['read-only', 'user'].entries()) {
        const [url, init] = fetchMock.mock.calls[i];
        expect(String(url)).toContain('https://example.org/gitlab/api/v4/projects/g%2Fp/search?');
        expect(new URL(String(url)).searchParams.get('per_page')).toBe('2');
        expect(new Headers(init!.headers).get('Authorization')).toBe('Bearer ' + token);
      }
      await expect(gitlab.executeRestRead('/%2e%2e/other', {}, other)).rejects.toThrow(/escapes/);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('searches project blobs with bounded previews and respects explicit end-of-results headers', async () => {
      fetchMock.mockResolvedValueOnce(Response.json([
        { path: filePath, data: 'a'.repeat(700), startline: 9, ref: 'feat/a' },
      ], { headers: { 'x-next-page': '' } }));
      const result = await client.callTool({ name: 'search_code', arguments: {
        ...args, searchTerm: ' a+b & c ', ref: 'feat/a', perPage: 1, page: 2,
      } });
      const [url, init] = fetchMock.mock.calls[0];
      const request = new URL(String(url));
      expect(request.pathname).toBe('/api/v4/projects/team%2Fsub%2Fproject/search');
      expect(Object.fromEntries(request.searchParams)).toEqual({
        scope: 'blobs', search: 'a+b & c', ref: 'feat/a', page: '2', per_page: '1',
      });
      expect(new Headers(init!.headers).get('Authorization')).toBe('Bearer reader');
      expect(result.structuredContent).toEqual({
        page: 2, perPage: 1, nextPage: null,
        matches: [{ path: filePath, startLine: 9, ref: 'feat/a', preview: 'a'.repeat(512), previewTruncated: true }],
      });
    });

    it('reads CRLF and Unicode source at a revision, with line links and no phantom final line', async () => {
      mockFile('zero\r\nπ\r\n\r\nend\r\n');
      const result = await client.callTool({ name: 'get_file_lines', arguments: {
        ...args, filePath, startLine: 2, lineCount: 2, ref: 'feat/a',
      } });
      const request = new URL(String(fetchMock.mock.calls[0][0]));
      expect(request.pathname).toBe('/api/v4/projects/team%2Fsub%2Fproject/repository/files/src%2Ftest%20%231%3F.ts');
      expect(request.searchParams.get('ref')).toBe('feat/a');
      expect(result.structuredContent).toMatchObject({
        content: 'π\n', startLine: 2, endLine: 3, nextStartLine: 4, commitId: 'abc123',
        webUrl: 'https://gitlab.com/team/sub/project/-/blob/abc123/src/test%20%231%3F.ts#L2-3',
      });
      mockFile('zero\r\nπ\r\n\r\nend\r\n');
      const tail = await client.callTool({ name: 'get_file_lines', arguments: {
        ...args, filePath, ref: 'abc123', startLine: 4,
      } });
      expect(tail.structuredContent).toMatchObject({ content: 'end', endLine: 4, nextStartLine: null });
    });

    it('stops at whole source lines under the byte cap and fails explicitly for unreadable content', async () => {
      mockFile('one\n' + 'π'.repeat(17000));
      const call = () => client.callTool({ name: 'get_file_lines', arguments: { ...args, filePath } });
      expect((await call()).structuredContent).toMatchObject({ content: 'one', nextStartLine: 2 });
      mockFile('π'.repeat(16384));
      expect((await call()).structuredContent).toMatchObject({ endLine: 1, nextStartLine: null });
      mockFile('');
      expect((await call()).structuredContent).toMatchObject({ content: '', endLine: 0, nextStartLine: null });
      for (const content of ['π'.repeat(17000), 'a\0b']) {
        mockFile(content);
        expect((await call()).isError).toBe(true);
      }
      fetchMock.mockResolvedValueOnce(Response.json({ message: 'File missing' }, { status: 404 }));
      expect((await call()).content).toEqual([{ type: 'text', text: expect.stringContaining('File missing') }]);
    });

    it('returns compact history with explicit or inferred pagination and rejects repeated pages', async () => {
      const row = { id: 'abc', title: 'Fix bug', author_name: 'Ada', author_email: 'private@example.com',
        committed_date: '2026-12-17T08:00:00Z', web_url: 'https://gitlab.com/p/-/commit/abc' };
      const call = () => client.callTool({ name: 'list_repository_commits', arguments: {
        ...args, ref: 'abc123', path: filePath, perPage: 1,
      } });
      fetchMock.mockResolvedValueOnce(Response.json([row], { headers: { 'X-Next-Page': '2' } }));
      const result = await call();
      expect(result.structuredContent).toEqual({
        page: 1, perPage: 1, nextPage: 2,
        commits: [{ id: 'abc', title: 'Fix bug', authorName: 'Ada', committedDate: row.committed_date, webUrl: row.web_url }],
      });
      const request = new URL(String(fetchMock.mock.calls[0][0]));
      expect(request.pathname).toBe('/api/v4/projects/team%2Fsub%2Fproject/repository/commits');
      expect(request.searchParams.get('ref_name')).toBe('abc123');
      expect(request.searchParams.get('path')).toBe(filePath);
      fetchMock.mockResolvedValueOnce(Response.json([row])).mockResolvedValueOnce(Response.json([]))
        .mockResolvedValueOnce(Response.json([row], { headers: { 'X-Next-Page': '1' } }));
      expect((await call()).structuredContent).toMatchObject({ nextPage: 2 });
      expect((await call()).structuredContent).toMatchObject({ nextPage: null });
      expect((await call()).isError).toBe(true);
    });

    it.each([
      ['search_code', { searchTerm: ' ' }], ['search_code', { searchTerm: 'test', page: 0 }],
      ['get_file_lines', { filePath, startLine: 0 }], ['get_file_lines', { filePath, lineCount: 501 }],
      ['get_file_lines', { filePath: '../file' }], ['list_repository_commits', { projectPath: '..' }],
    ] as const)('rejects invalid %s inputs before contacting GitLab', async (name, input) => {
      const result = await client.callTool({ name, arguments: { ...args, ...input } });
      expect(result.isError).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  it('keeps unknown tools as protocol errors', async () => {
    await expect(client.callTool({ name: 'missing_tool', arguments: {} })).rejects.toThrow(/not found/);
  });

  it('returns a tool error when GitLab violates a declared output contract', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ data: { project: { id: 'gid://gitlab/Project/1', name: 'Project' } } }), {
      headers: { 'Content-Type': 'application/json' },
    }));
    const result = await client.callTool({ name: 'get_project', arguments: {
      fullPath: 'group/project', userCredentials: { accessToken: 'test' },
    } });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: 'text', text: expect.stringContaining('fullPath') }]);
    expect(result.structuredContent).toBeUndefined();
  });
});

describe('HTTP origin validation', () => {
  it.each([undefined, 'https://mcp.example.com', 'null', 'https://evil.example.com'])('validates Origin %s', origin => {
    const guard = createOriginGuard(new Set(['https://mcp.example.com']));
    const next = jest.fn();
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    guard({ headers: { origin } } as any, res as any, next);
    if (origin === undefined || origin === 'https://mcp.example.com') {
      expect(next).toHaveBeenCalledTimes(1);
    } else {
      expect(res.status).toHaveBeenCalledWith(403);
      expect(next).not.toHaveBeenCalled();
    }
  });
});
