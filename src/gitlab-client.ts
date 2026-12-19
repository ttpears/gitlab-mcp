import { GraphQLClient, gql, ClientError } from 'graphql-request';
import { buildClientSchema, getIntrospectionQuery, IntrospectionQuery, parse } from 'graphql';
import type { Config, UserConfig } from './config.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fetchBuffered, retryAfterSeconds, abortableDelay } from './http.js';

// GitLab-specific error types for better handling
export interface GitLabGraphQLError {
  message: string;
  locations?: Array<{ line: number; column: number }>;
  path?: string[];
  extensions?: {
    code?: string;
    spam?: boolean;
    needsCaptchaResponse?: boolean;
    problems?: Array<{ path: string[]; explanation: string }>;
  };
}

export class GitLabAPIError extends Error {
  public readonly code: string;
  public readonly statusCode?: number;
  public readonly isRetryable: boolean;
  public readonly isRateLimited: boolean;
  public readonly retryAfter?: number;
  public readonly originalError?: Error;

  constructor(
    message: string,
    options: {
      code?: string;
      statusCode?: number;
      isRetryable?: boolean;
      isRateLimited?: boolean;
      retryAfter?: number;
      originalError?: Error;
    } = {}
  ) {
    super(message);
    this.name = 'GitLabAPIError';
    this.code = options.code || 'UNKNOWN_ERROR';
    this.statusCode = options.statusCode;
    this.isRetryable = options.isRetryable ?? false;
    this.isRateLimited = options.isRateLimited ?? false;
    this.retryAfter = options.retryAfter;
    this.originalError = options.originalError;
  }
}

// Retry configuration
const RETRY_CONFIG = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 10000,
  retryableStatusCodes: [408, 429, 500, 502, 503, 504],
  retryableErrorCodes: ['ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN'],
};

export interface PageInfo {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string | null;
  endCursor: string | null;
}

export interface PaginatedResult<T> {
  nodes: T[];
  totalFetched: number;
  hasMore: boolean;
  pageInfo: PageInfo;
}

/**
 * Async counting semaphore. `acquire()` resolves immediately while capacity
 * remains, otherwise queues FIFO within a capacity/wait budget. Overflow and
 * expiry reject explicitly. A non-positive concurrency limit means unlimited.
 */
export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(private readonly max: number, private readonly maxQueued = 128, private readonly waitMs = 15000) {}

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    if (this.max <= 0) return () => {};
    if (this.active < this.max) {
      this.active++;
      return () => this.releaseOne();
    }
    if (this.waiters.length >= this.maxQueued) {
      throw new GitLabAPIError('GitLab request queue is full; retry later', { code: 'OVERLOADED', statusCode: 503 });
    }
    return new Promise<() => void>((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel); };
      const grant = () => {
        cleanup();
        this.active++;
        resolve(() => this.releaseOne());
      };
      const cancel = () => {
        const index = this.waiters.indexOf(grant);
        if (index !== -1) this.waiters.splice(index, 1);
        cleanup();
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(grant);
        if (index !== -1) this.waiters.splice(index, 1);
        cleanup();
        reject(new GitLabAPIError('GitLab request queue wait limit exceeded; retry later', { code: 'OVERLOADED', statusCode: 503 }));
      }, this.waitMs);
      this.waiters.push(grant);
      signal?.addEventListener('abort', cancel, { once: true });
    });
  }

  /** Current number of queued (waiting) acquirers — for observability. */
  get queued(): number {
    return this.waiters.length;
  }

  private releaseOne(): void {
    this.active--;
    const next = this.waiters.shift();
    if (next) next();
  }
}

export class GitLabGraphQLClient {
  // Upper bound on the per-user client cache (see getUserClient). LRU-evicted.
  private static readonly MAX_USER_CLIENTS = 500;
  // Cached clients keyed by token role. At most one of these is set.
  private fullAccessClient?: GraphQLClient;
  private readClient?: GraphQLClient;
  private config: Config;
  private schema: any = null;
  private userClients: Map<string, GraphQLClient> = new Map();
  // Soft cost guard: bounds concurrent in-flight requests to GitLab across all
  // tools/users. Excess requests enter a bounded queue. 0 = explicit unlimited mode.
  private requestGate: Semaphore;
  private readonly requestSignal = new AsyncLocalStorage<AbortSignal>();

  withRequestSignal<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    return this.requestSignal.run(signal, operation);
  }

  constructor(config: Config) {
    this.config = config;
    this.requestGate = new Semaphore(config.maxConcurrency, config.maxQueuedRequests, config.maxQueueWaitMs);

    if (config.token) {
      this.fullAccessClient = this.createClient(config.gitlabUrl, config.token);
    } else if (config.readToken) {
      this.readClient = this.createClient(config.gitlabUrl, config.readToken);
    }
  }

  private createClient(gitlabUrl: string, accessToken: string): GraphQLClient {
    const endpoint = `${gitlabUrl.replace(/\/$/, '')}/api/graphql`;
    const timeoutMs = this.config.defaultTimeout || 30000;

    return new GraphQLClient(endpoint, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      // Route through the concurrency gate (and a per-request timeout).
      fetch: ((url: any, options: any) => this.gatedFetch(url, options || {}, timeoutMs)) as typeof fetch,
    });
  }

  /** Configured cap on projects scanned per group-analytics fan-out (soft guard). */
  getAnalyticsMaxProjects(): number {
    return this.config.analyticsMaxProjects;
  }

  /**
   * Single chokepoint for every outbound GitLab request (GraphQL + REST). Acquires
   * the concurrency gate before issuing the request — queuing rather than rejecting
   * when at capacity — and applies the per-request timeout only once the slot is
   * held, so queued time doesn't eat into the timeout budget.
   */
  private async gatedFetch(url: string | URL, options: RequestInit, timeoutMs: number): Promise<Response> {
    const signals = [options.signal, this.requestSignal.getStore()].filter((s): s is AbortSignal => !!s);
    const signal = signals.length ? AbortSignal.any(signals) : undefined;
    const release = await this.requestGate.acquire(signal);
    try {
      return await fetchBuffered(url, { ...options, signal }, timeoutMs, this.config.maxResponseBytes);
    } finally {
      release();
    }
  }

  /**
   * Parse GraphQL/HTTP errors into structured GitLabAPIError
   */
  private parseError(error: unknown): GitLabAPIError {
    if (error instanceof GitLabAPIError) return error;

    // Handle ClientError from graphql-request (contains response details)
    if (error instanceof ClientError) {
      const response = error.response;
      const statusCode = response.status;
      const errors = response.errors as GitLabGraphQLError[] | undefined;
      
      if (statusCode === 429) {
        const retryAfter = retryAfterSeconds(response.headers?.get('retry-after') ?? null) ?? 60;
        return new GitLabAPIError(
          `Rate limited by GitLab. Retry after ${retryAfter}s`,
          { code: 'RATE_LIMITED', statusCode, isRetryable: true, isRateLimited: true, retryAfter, originalError: error }
        );
      }

      // Check for authentication errors (401)
      if (statusCode === 401) {
        const message = errors?.[0]?.message || 'Invalid or expired token';
        return new GitLabAPIError(
          `Authentication failed: ${message}. Ensure your token has 'read_api' or 'api' scope.`,
          { code: 'AUTH_FAILED', statusCode, isRetryable: false, originalError: error }
        );
      }

      // Check for forbidden (403) - often scope issues
      if (statusCode === 403) {
        return new GitLabAPIError(
          'Access forbidden. Your token may lack required scopes (need read_api for queries, api for mutations).',
          { code: 'FORBIDDEN', statusCode, isRetryable: false, originalError: error }
        );
      }

      // Check for query complexity errors
      const complexityError = errors?.find(e => 
        e.message?.includes('complexity') || e.message?.includes('Query has complexity')
      );
      if (complexityError) {
        return new GitLabAPIError(
          `Query too complex: ${complexityError.message}. Try reducing the number of fields or pagination size.`,
          { code: 'COMPLEXITY_EXCEEDED', statusCode, isRetryable: false, originalError: error }
        );
      }

      // Check for timeout errors
      if (errors?.some(e => e.message?.includes('timeout') || e.message?.includes('Timeout'))) {
        return new GitLabAPIError(
          'Query timed out. Try reducing pagination size or query complexity.',
          { code: 'TIMEOUT', statusCode, isRetryable: true, originalError: error }
        );
      }

      // Check for server errors (5xx) - retryable
      if (statusCode >= 500) {
        return new GitLabAPIError(
          `GitLab server error (${statusCode}): ${errors?.[0]?.message || 'Internal server error'}`,
          { code: 'SERVER_ERROR', statusCode, isRetryable: true, originalError: error }
        );
      }

      // Generic GraphQL errors
      if (errors?.length) {
        const messages = errors.map(e => e.message).join('; ');
        return new GitLabAPIError(
          `GraphQL error: ${messages}`,
          { code: 'GRAPHQL_ERROR', statusCode, isRetryable: false, originalError: error }
        );
      }

      return new GitLabAPIError(
        `HTTP ${statusCode}: ${error.message}`,
        { code: 'HTTP_ERROR', statusCode, isRetryable: RETRY_CONFIG.retryableStatusCodes.includes(statusCode), originalError: error }
      );
    }

    // Handle abort/timeout errors
    if (error instanceof Error) {
      if (error.name === 'TimeoutError') {
        return new GitLabAPIError(
          `Request timed out after ${this.config.defaultTimeout}ms; try reducing query complexity or pagination size.`,
          { code: 'TIMEOUT', isRetryable: true, originalError: error }
        );
      }

      // Network errors
      const errorCode = (error as any).code ?? (error.cause as { code?: string } | undefined)?.code;
      if (errorCode && RETRY_CONFIG.retryableErrorCodes.includes(errorCode)) {
        return new GitLabAPIError(
          `Network error: ${error.message}`,
          { code: errorCode, isRetryable: true, originalError: error }
        );
      }

      return new GitLabAPIError(
        error.message,
        { code: 'UNKNOWN_ERROR', isRetryable: false, originalError: error }
      );
    }

    return new GitLabAPIError(
      String(error),
      { code: 'UNKNOWN_ERROR', isRetryable: false }
    );
  }

  /**
   * Execute request with exponential backoff retry
   */
  private async executeWithRetry<T>(
    fn: () => Promise<T>,
    context: string = 'GraphQL query',
    allowRetry = true,
  ): Promise<T> {
    let lastError: GitLabAPIError | undefined;

    for (let attempt = 0; attempt <= RETRY_CONFIG.maxRetries; attempt++) {
      try {
        this.requestSignal.getStore()?.throwIfAborted();
        return await fn();
      } catch (error) {
        this.requestSignal.getStore()?.throwIfAborted();
        lastError = this.parseError(error);

        // Don't retry non-retryable errors
        if (!allowRetry || !lastError.isRetryable) {
          throw lastError;
        }

        // Don't retry if we've exhausted attempts
        if (attempt >= RETRY_CONFIG.maxRetries) {
          throw new GitLabAPIError(
            `${context} failed after ${RETRY_CONFIG.maxRetries + 1} attempts: ${lastError.message}`,
            { ...lastError, code: 'MAX_RETRIES_EXCEEDED' }
          );
        }

        // Calculate delay with exponential backoff and jitter
        let delay: number;
        if (lastError.isRateLimited && lastError.retryAfter !== undefined) {
          delay = lastError.retryAfter * 1000;
        } else {
          delay = Math.min(
            RETRY_CONFIG.baseDelayMs * Math.pow(2, attempt) + Math.random() * 1000,
            RETRY_CONFIG.maxDelayMs
          );
        }

        console.error(
          `[GitLab] ${context} failed (attempt ${attempt + 1}/${RETRY_CONFIG.maxRetries + 1}): ${lastError.code}. Retrying in ${Math.round(delay / 1000)}s...`
        );

        await abortableDelay(delay, this.requestSignal.getStore());
      }
    }

    // TypeScript: should never reach here, but just in case
    throw lastError || new GitLabAPIError('Unknown error during retry');
  }

  /**
   * Resolve the GitLab base URL to use for a request. When host-pinning is on
   * (the default), any per-call/header-supplied gitlabUrl is ignored and the
   * configured gitlabUrl is always used — this prevents a caller from steering
   * the server at internal/metadata hosts (SSRF). With pinning off, the
   * per-call gitlabUrl wins, falling back to the configured one.
   */
  private effectiveBaseUrl(userConfig?: UserConfig): string {
    if (this.config.pinHost) return this.config.gitlabUrl;
    return userConfig?.gitlabUrl || this.config.gitlabUrl;
  }

  private getUserClient(userConfig: UserConfig): GraphQLClient {
    const baseUrl = this.effectiveBaseUrl(userConfig);
    const userKey = `${baseUrl}:${userConfig.accessToken}`;

    let client = this.userClients.get(userKey);
    if (!client) {
      // Bound the cache: evict the oldest entry once we exceed the cap so a
      // public multi-user server can't grow one client per distinct token forever.
      if (this.userClients.size >= GitLabGraphQLClient.MAX_USER_CLIENTS) {
        const oldestKey = this.userClients.keys().next().value;
        if (oldestKey !== undefined) this.userClients.delete(oldestKey);
      }
      client = this.createClient(baseUrl, userConfig.accessToken);
      this.userClients.set(userKey, client);
    } else {
      // Refresh LRU recency: re-insert so it becomes the most-recently-used.
      this.userClients.delete(userKey);
      this.userClients.set(userKey, client);
    }

    return client;
  }

  /**
   * Guard the open-ended escape-hatch tools (custom GraphQL, arbitrary REST).
   * They run on a user's own credentials by default; using the shared
   * GITLAB_TOKEN for them requires GITLAB_ALLOW_SHARED_ESCAPE_HATCH=true.
   */
  private assertEscapeHatchAllowed(userConfig?: UserConfig): void {
    if (userConfig) return;
    if (this.config.allowSharedEscapeHatch) return;
    throw new Error(
      'This open-ended tool requires per-call user credentials. Provide a token via ' +
      'Authorization: Bearer (HTTP) or userCredentials (stdio). To allow it to use the ' +
      'shared GITLAB_TOKEN instead, set GITLAB_ALLOW_SHARED_ESCAPE_HATCH=true.'
    );
  }

  private getClient(userConfig?: UserConfig, requiresWrite = false): GraphQLClient {
    // 1. Per-call user credentials always win.
    if (userConfig) {
      return this.getUserClient(userConfig);
    }

    // 2. Write operations: only the full-access env token is acceptable.
    if (requiresWrite) {
      if (this.fullAccessClient) {
        return this.fullAccessClient;
      }
      throw new Error(
        'Write operation requires a user token. Provide one via Authorization: Bearer ' +
        '(HTTP) or userCredentials (stdio), or configure GITLAB_TOKEN.'
      );
    }

    // 3. Read operations: either env token is acceptable.
    if (this.fullAccessClient) return this.fullAccessClient;
    if (this.readClient) return this.readClient;

    // 4. No credentials at all.
    throw new Error(
      'This operation requires authentication. Configure GITLAB_TOKEN, ' +
      'GITLAB_READ_TOKEN, or pass per-call user credentials.'
    );
  }

  async introspectSchema(userConfig?: UserConfig): Promise<void> {
    if (this.schema) return;

    try {
      const client = this.getClient(userConfig);
      const introspectionResult = await client.request<IntrospectionQuery>(
        getIntrospectionQuery()
      );
      this.schema = buildClientSchema(introspectionResult);
    } catch (error) {
      throw new Error(`Failed to introspect GitLab GraphQL schema: ${error}`);
    }
  }

  async query<T = any>(query: string, variables?: any, userConfig?: UserConfig, requiresWrite = false): Promise<T> {
    const isWrite = requiresWrite || this.documentHasMutation(query);
    const client = this.getClient(userConfig, isWrite);
    return this.executeWithRetry(
      () => client.request<T>(query, variables),
      isWrite ? 'GraphQL mutation' : 'GraphQL query',
      !isWrite,
    );
  }

  /**
   * Detect whether a GraphQL document contains a mutation operation. Used to
   * force write-gating regardless of a caller-supplied flag. Unparseable input
   * returns false — it will fail at GitLab with a clear syntax error.
   */
  private documentHasMutation(query: string): boolean {
    try {
      return parse(query).definitions.some(
        (def) => def.kind === 'OperationDefinition' && def.operation === 'mutation'
      );
    } catch {
      return false;
    }
  }

  /**
   * Open-ended GraphQL escape hatch. Requires per-call credentials by default
   * (see assertEscapeHatchAllowed) and derives write-gating from the document
   * itself — a caller cannot run a mutation against a read-only token by leaving
   * the requiresWrite flag false.
   */
  async executeCustomQuery<T = any>(
    query: string,
    variables?: any,
    userConfig?: UserConfig,
    declaredWrite = false,
  ): Promise<T> {
    this.assertEscapeHatchAllowed(userConfig);
    const requiresWrite = declaredWrite || this.documentHasMutation(query);
    return this.query<T>(query, variables, userConfig, requiresWrite);
  }

  async fetchAllPages<T = any>(
    query: string,
    variables: Record<string, any>,
    connectionPath: string,
    options: {
      maxItems?: number;
      pageSize?: number;
      userConfig?: UserConfig;
      after?: string;
    } = {}
  ): Promise<PaginatedResult<T>> {
    const maxItems = options.maxItems ?? 100;
    const pageSize = Math.min(options.pageSize ?? 50, this.config.maxPageSize);
    const allNodes: T[] = [];
    let after: string | undefined = options.after;
    const seenCursors = new Set<string>(after ? [after] : []);
    let lastPageInfo: PageInfo = { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null };

    while (allNodes.length < maxItems) {
      const remaining = maxItems - allNodes.length;
      const currentPageSize = Math.min(pageSize, remaining);

      const result = await this.query(query, { ...variables, first: currentPageSize, after }, options.userConfig);

      // Navigate to the connection using the dot-separated path
      const connection = connectionPath.split('.').reduce((obj: any, key: string) => obj?.[key], result);
      if (!connection || !Array.isArray(connection.nodes) || !connection.pageInfo) {
        throw new Error(`GitLab pagination connection ${connectionPath} is missing or inaccessible`);
      }

      allNodes.push(...connection.nodes);
      lastPageInfo = connection.pageInfo || lastPageInfo;

      if (!lastPageInfo.hasNextPage || allNodes.length >= maxItems) {
        break;
      }

      after = lastPageInfo.endCursor ?? undefined;
      if (!after || seenCursors.has(after)) {
        throw new Error(`GitLab pagination cursor did not advance for ${connectionPath}`);
      }
      seenCursors.add(after);
    }

    return {
      nodes: allNodes,
      totalFetched: allNodes.length,
      hasMore: lastPageInfo.hasNextPage && allNodes.length >= maxItems,
      pageInfo: lastPageInfo,
    };
  }

  async getCurrentUser(userConfig?: UserConfig): Promise<any> {
    const query = gql`
      query getCurrentUser {
        currentUser {
          id
          username
          name
          avatarUrl
          webUrl
        }
      }
    `;
    return this.query(query, undefined, userConfig);
  }

  async getProject(fullPath: string, userConfig?: UserConfig): Promise<any> {
    const query = gql`
      query getProject($fullPath: ID!) {
        project(fullPath: $fullPath) {
          id
          name
          description
          fullPath
          webUrl
          createdAt
          updatedAt
          visibility
          repository {
            tree {
              lastCommit {
                sha
                message
                authoredDate
                authorName
              }
            }
          }
        }
      }
    `;
    return this.query(query, { fullPath }, userConfig);
  }

  async getProjects(first: number = 20, after?: string, fetchAll = false, userConfig?: UserConfig, sort?: string): Promise<any> {
    // Recency bias by default. Note the projects sort vocabulary is GitLab's
    // string form (e.g. latest_activity_desc), not the IssueSort UPDATED_DESC enum.
    const effectiveSort = sort || 'latest_activity_desc';
    const query = gql`
      query getProjects($first: Int!, $after: String, $sort: String) {
        projects(first: $first, after: $after, sort: $sort) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes {
              id
              name
              fullPath
              webUrl
              visibility
              lastActivityAt
            }
          }
      }
    `;

    if (fetchAll) {
      return this.fetchAllPages(query, { sort: effectiveSort }, 'projects', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, { first: Math.min(first, this.config.maxPageSize), after, sort: effectiveSort }, userConfig);
  }

  async getIssues(projectPath: string, first: number = 20, after?: string, fetchAll = false, userConfig?: UserConfig, sort?: string): Promise<any> {
    const query = gql`
      query getIssues($projectPath: ID!, $first: Int!, $after: String, $sort: IssueSort) {
        project(fullPath: $projectPath) {
          issues(first: $first, after: $after, sort: $sort) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes {
              id
              iid
              title
              state
              createdAt
              updatedAt
              webUrl
              author { username name }
            }
          }
        }
      }
    `;

    if (fetchAll) {
      return this.fetchAllPages(query, { projectPath, sort: sort || 'UPDATED_DESC' }, 'project.issues', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, { projectPath, first: Math.min(first, this.config.maxPageSize), after, sort: sort || 'UPDATED_DESC' }, userConfig);
  }

  async getMergeRequests(projectPath: string, first: number = 20, after?: string, fetchAll = false, userConfig?: UserConfig, sort?: string): Promise<any> {
    const query = gql`
      query getMergeRequests($projectPath: ID!, $first: Int!, $after: String, $sort: MergeRequestSort) {
        project(fullPath: $projectPath) {
          mergeRequests(first: $first, after: $after, sort: $sort) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes {
              id
              iid
              title
              state
              createdAt
              updatedAt
              mergedAt
              webUrl
              sourceBranch
              targetBranch
              author { username name }
            }
          }
        }
      }
    `;

    if (fetchAll) {
      return this.fetchAllPages(query, { projectPath, sort: sort || 'UPDATED_DESC' }, 'project.mergeRequests', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, { projectPath, first: Math.min(first, this.config.maxPageSize), after, sort: sort || 'UPDATED_DESC' }, userConfig);
  }

  async getWorkItem(id: string, userConfig?: UserConfig): Promise<any> {
    const gid = id.startsWith('gid://') ? id : `gid://gitlab/WorkItem/${id}`;
    const query = gql`
      query getWorkItem($id: WorkItemID!) {
        workItem(id: $id) {
          id
          iid
          title
          state
          confidential
          createdAt
          updatedAt
          closedAt
          webUrl
          workItemType { id name iconName }
          author { username name }
          namespace { id fullPath }
          widgets {
            type
            ... on WorkItemWidgetDescription { description descriptionHtml }
            ... on WorkItemWidgetAssignees {
              assignees { nodes { username name webUrl } }
            }
            ... on WorkItemWidgetLabels {
              labels { nodes { id title color description } }
            }
            ... on WorkItemWidgetHierarchy {
              hasChildren
              hasParent
              parent { id iid title workItemType { name } webUrl }
              children {
                nodes { id iid title state workItemType { name } webUrl }
              }
            }
            ... on WorkItemWidgetMilestone {
              milestone { id title state dueDate webPath }
            }
            ... on WorkItemWidgetStartAndDueDate { startDate dueDate }
            ... on WorkItemWidgetNotes {
              discussions(first: 5) {
                nodes {
                  id
                  notes { nodes { id body author { username } createdAt } }
                }
              }
            }
          }
        }
      }
    `;
    return this.query(query, { id: gid }, userConfig);
  }

  async listWorkItems(
    fullPath: string,
    opts: {
      first?: number;
      after?: string;
      fetchAll?: boolean;
      types?: string[];
      state?: string;
      sort?: string;
    } = {},
    userConfig?: UserConfig
  ): Promise<any> {
    const { first = 20, after, fetchAll = false, types, state, sort = 'UPDATED_DESC' } = opts;
    const query = gql`
      query listWorkItems(
        $fullPath: ID!
        $first: Int!
        $after: String
        $types: [IssueType!]
        $state: IssuableState
        $sort: WorkItemSort
      ) {
        namespace(fullPath: $fullPath) {
          id
          fullPath
          workItems(first: $first, after: $after, types: $types, state: $state, sort: $sort) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes {
              id
              iid
              title
              state
              confidential
              createdAt
              updatedAt
              webUrl
              workItemType { name iconName }
              author { username name }
            }
          }
        }
      }
    `;

    const variables: Record<string, any> = { fullPath, types, state, sort };

    if (fetchAll) {
      return this.fetchAllPages(query, variables, 'namespace.workItems', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(
      query,
      { ...variables, first: Math.min(first, this.config.maxPageSize), after },
      userConfig
    );
  }

  async createIssue(projectPath: string, title: string, description?: string, userConfig?: UserConfig): Promise<any> {
    await this.introspectSchema(userConfig);
    const mutationType = this.schema?.getMutationType();
    const fields = mutationType ? mutationType.getFields() : {};

    const fieldName = fields['createIssue'] ? 'createIssue' : (fields['issueCreate'] ? 'issueCreate' : null);
    if (!fieldName) {
      throw new Error('Neither createIssue nor issueCreate mutation is available on this GitLab instance');
    }

    const hasCreateInput = !!this.schema.getType('CreateIssueInput');
    const hasLegacyInput = !!this.schema.getType('IssueCreateInput');
    const inputType = hasCreateInput ? 'CreateIssueInput' : (hasLegacyInput ? 'IssueCreateInput' : null);
    if (!inputType) {
      throw new Error('Neither CreateIssueInput nor IssueCreateInput input type is available on this GitLab instance');
    }

    const mutation = gql`
      mutation createIssue($input: ${inputType}!) {
        ${fieldName}(input: $input) {
          issue {
            id
            iid
            title
            description
            webUrl
            state
            createdAt
          }
          errors
        }
      }
    `;

    const input = {
      projectPath,
      title,
      description,
    };

    const result = await this.query(mutation, { input }, userConfig, true);
    // Normalize payload to { createIssue: ... }
    const payload = (result as any)[fieldName];
    return { createIssue: payload };
  }

  async createMergeRequest(
    projectPath: string, 
    title: string, 
    sourceBranch: string, 
    targetBranch: string,
    description?: string,
    userConfig?: UserConfig
  ): Promise<any> {
    await this.introspectSchema(userConfig);
    const mutationType = this.schema?.getMutationType();
    const fields = mutationType ? mutationType.getFields() : {};

    const fieldName = fields['createMergeRequest'] ? 'createMergeRequest' : (fields['mergeRequestCreate'] ? 'mergeRequestCreate' : null);
    if (!fieldName) {
      throw new Error('Neither createMergeRequest nor mergeRequestCreate mutation is available on this GitLab instance');
    }

    const hasCreateInput = !!this.schema.getType('CreateMergeRequestInput');
    const hasLegacyInput = !!this.schema.getType('MergeRequestCreateInput');
    const inputType = hasCreateInput ? 'CreateMergeRequestInput' : (hasLegacyInput ? 'MergeRequestCreateInput' : null);
    if (!inputType) {
      throw new Error('Neither CreateMergeRequestInput nor MergeRequestCreateInput input type is available on this GitLab instance');
    }

    const mutation = gql`
      mutation createMergeRequest($input: ${inputType}!) {
        ${fieldName}(input: $input) {
          mergeRequest {
            id
            iid
            title
            description
            webUrl
            state
            sourceBranch
            targetBranch
            createdAt
          }
          errors
        }
      }
    `;
    
    const input = {
      projectPath,
      title,
      sourceBranch,
      targetBranch,
      description,
    };
    
    const result = await this.query(mutation, { input }, userConfig, true);
    // Normalize payload to { createMergeRequest: ... }
    const payload = (result as any)[fieldName];
    return { createMergeRequest: payload };
  }

  getSchema() {
    return this.schema;
  }

  getAvailableQueries(): string[] {
    if (!this.schema) return [];
    
    const queryType = this.schema.getQueryType();
    if (!queryType) return [];
    
    return Object.keys(queryType.getFields());
  }

  getAvailableMutations(): string[] {
    if (!this.schema) return [];
    
    const mutationType = this.schema.getMutationType();
    if (!mutationType) return [];
    
    return Object.keys(mutationType.getFields());
  }

  async getIssueDetail(
    projectPath: string,
    iid: string,
    userConfig?: UserConfig,
  ): Promise<any> {
    const query = gql`
      query getIssueDetail($projectPath: ID!, $iid: String!) {
        project(fullPath: $projectPath) {
          fullPath
          issue(iid: $iid) {
            id
            iid
            title
            description
            state
            confidential
            createdAt
            updatedAt
            closedAt
            webUrl
            author { username name }
            assignees { nodes { username name } }
            labels { nodes { title color } }
            milestone { title state dueDate webPath }
            userNotesCount
            upvotes
            downvotes
          }
        }
      }
    `;
    return this.query(query, { projectPath, iid }, userConfig);
  }

  async getMergeRequestDetail(
    projectPath: string,
    iid: string,
    userConfig?: UserConfig,
  ): Promise<any> {
    const query = gql`
      query getMergeRequestDetail($projectPath: ID!, $iid: String!) {
        project(fullPath: $projectPath) {
          fullPath
          mergeRequest(iid: $iid) {
            id
            iid
            title
            description
            state
            draft
            createdAt
            updatedAt
            mergedAt
            closedAt
            webUrl
            sourceBranch
            targetBranch
            author { username name }
            assignees { nodes { username name } }
            mergeUser { username name }
            labels { nodes { title color } }
            milestone { title state dueDate webPath }
            userNotesCount
            upvotes
            downvotes
            diffStatsSummary {
              additions
              deletions
              fileCount
            }
          }
        }
      }
    `;
    return this.query(query, { projectPath, iid }, userConfig);
  }

  // Helpers for updates
  async getIssueId(projectPath: string, iid: string, userConfig?: UserConfig): Promise<string> {
    const query = gql`
      query issueId($projectPath: ID!, $iid: String!) {
        project(fullPath: $projectPath) {
          issue(iid: $iid) { id }
        }
      }
    `;
    const result = await this.query(query, { projectPath, iid }, userConfig);
    const id = result?.project?.issue?.id;
    if (!id) throw new Error('Issue not found');
    return id;
  }

  /** GitLab Achievements are GraphQL-only and available when enabled on the instance. */
  async listAchievements(
    group: string,
    options: { first?: number; after?: string; fetchAll?: boolean; includeRecipients?: boolean; ids?: string[] } = {},
    userConfig?: UserConfig,
  ): Promise<any> {
    const first = options.first ?? 20;
    const query = `
      query ListAchievements($fullPath: ID!, $first: Int!, $after: String,
        $ids: [AchievementsAchievementID!], $includeRecipients: Boolean!, $recipientPageSize: Int!) {
        group(fullPath: $fullPath) {
          achievements(first: $first, after: $after, ids: $ids) {
            nodes {
              id name description avatarUrl createdAt updatedAt
              userAchievements(first: $recipientPageSize) @include(if: $includeRecipients) {
                nodes { id createdAt revokedAt user { id username } }
                pageInfo { hasNextPage endCursor }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    `;
    const variables = {
      fullPath: group.trim(),
      ids: options.ids?.map(id => this.achievementGid(id)),
      includeRecipients: options.includeRecipients ?? false,
      recipientPageSize: this.config.maxPageSize,
    };
    const nodes: any[] = [];
    let after = options.after;
    const cursors = new Set<string>();
    if (after) cursors.add(after);
    for (let page = 0; page < 100; page++) {
      const result = await this.query(query, {
        ...variables, first: Math.min(first - nodes.length, this.config.maxPageSize), after,
      }, userConfig);
      if (!result.group) throw new Error('Group not found or inaccessible');
      const connection = result.group.achievements;
      if (!connection) throw new Error('Achievements are unavailable on this GitLab instance');
      if (!options.fetchAll) return connection;
      nodes.push(...(connection.nodes ?? []));
      if (!connection.pageInfo?.hasNextPage || nodes.length >= first) {
        return { nodes, totalFetched: nodes.length, hasMore: !!connection.pageInfo?.hasNextPage, pageInfo: connection.pageInfo };
      }
      const cursor = connection.pageInfo.endCursor;
      if (!cursor || cursors.has(cursor)) throw new Error('Achievement pagination did not advance');
      cursors.add(cursor);
      after = cursor;
    }
    throw new Error('Achievement scan reached its limit; continue with cursor pagination');
  }

  async createAchievement(
    group: string, name: string, description?: string, userConfig?: UserConfig,
  ): Promise<any> {
    this.getClient(userConfig, true);
    const groupId = await this.resolveGroupGid(group.trim(), userConfig);
    if (!groupId) throw new Error('Group not found or inaccessible');
    // The create mutation expects NamespaceID, while group.id is a GroupID.
    const match = /^gid:\/\/gitlab\/(?:Group|Namespace)\/(\d+)$/.exec(groupId);
    if (!match) throw new Error('GitLab returned an invalid group ID');
    return this.mutateAchievement('Create', {
      namespaceId: `gid://gitlab/Namespace/${match[1]}`, name: name.trim(), description,
    }, userConfig);
  }

  async updateAchievement(
    achievementId: string, changes: { name?: string; description?: string }, userConfig?: UserConfig,
  ): Promise<any> {
    if (changes.name === undefined && changes.description === undefined) {
      throw new Error('Provide name or description to update an achievement');
    }
    return this.mutateAchievement('Update', {
      achievementId: this.achievementGid(achievementId),
      ...(changes.name !== undefined ? { name: changes.name.trim() } : {}),
      ...(changes.description !== undefined ? { description: changes.description } : {}),
    }, userConfig);
  }

  async deleteAchievement(achievementId: string, userConfig?: UserConfig): Promise<any> {
    return this.mutateAchievement('Delete', { achievementId: this.achievementGid(achievementId) }, userConfig);
  }

  async awardAchievement(
    achievementId: string, username: string, awardMessage?: string, userConfig?: UserConfig,
  ): Promise<any> {
    this.getClient(userConfig, true);
    const id = this.achievementGid(achievementId);
    const name = username.trim();
    const result = await this.query<{ user: { id: string } | null }>(
      'query AchievementRecipient($username: String!) { user(username: $username) { id } }',
      { username: name }, userConfig,
    );
    if (!result.user) throw new Error(`User ${name} not found or inaccessible`);
    return this.mutateAchievement('Award', { achievementId: id, userId: result.user.id, awardMessage }, userConfig);
  }

  async revokeAchievement(
    options: { userAchievementId?: string; group?: string; achievementId?: string; username?: string },
    userConfig?: UserConfig,
  ): Promise<any> {
    this.getClient(userConfig, true);
    if (options.userAchievementId) {
      if (options.group || options.achievementId || options.username) {
        throw new Error('Provide either userAchievementId or group + achievementId + username, not both');
      }
      return this.mutateAchievement('Revoke', {
        userAchievementId: this.achievementGid(options.userAchievementId, 'UserAchievement'),
      }, userConfig);
    }
    if (!options.group || !options.achievementId || !options.username) {
      throw new Error('Provide userAchievementId, or all of group, achievementId, and username');
    }
    const achievementId = this.achievementGid(options.achievementId);
    const query = `
      query AchievementRecipients($fullPath: ID!, $ids: [AchievementsAchievementID!]!, $first: Int!, $after: String) {
        group(fullPath: $fullPath) {
          achievements(ids: $ids, first: 1) {
            nodes { userAchievements(first: $first, after: $after) {
              nodes { id revokedAt user { username } }
              pageInfo { hasNextPage endCursor }
            } }
          }
        }
      }
    `;
    let after: string | undefined;
    const cursors = new Set<string>();
    let matchedId: string | undefined;
    for (let page = 0; page < 100; page++) {
      const result = await this.query(query, {
        fullPath: options.group.trim(), ids: [achievementId], first: this.config.maxPageSize, after,
      }, userConfig);
      const achievement = result.group?.achievements?.nodes?.[0];
      if (!achievement) throw new Error('Achievement not found in the group or inaccessible');
      const awards = achievement.userAchievements;
      if (!awards) throw new Error('Achievement recipients are unavailable or inaccessible');
      for (const award of awards.nodes ?? []) {
        if (!award.revokedAt && award.user?.username?.toLowerCase() === options.username.trim().toLowerCase()) {
          if (matchedId) throw new Error('Multiple active awards match this user; provide userAchievementId to select one');
          matchedId = award.id;
        }
      }
      if (!awards.pageInfo?.hasNextPage) {
        if (!matchedId) throw new Error('No active award found for this user');
        return this.mutateAchievement('Revoke', { userAchievementId: matchedId }, userConfig);
      }
      const cursor = awards.pageInfo.endCursor;
      if (!cursor || cursors.has(cursor)) throw new Error('Recipient pagination did not advance; provide userAchievementId');
      cursors.add(cursor);
      after = cursor;
    }
    throw new Error('Recipient scan reached its limit; provide userAchievementId');
  }

  private achievementGid(id: string, type: 'Achievement' | 'UserAchievement' = 'Achievement'): string {
    const value = id.trim();
    const prefix = `gid://gitlab/Achievements::${type}/`;
    const number = value.startsWith(prefix) ? value.slice(prefix.length) : value;
    if (!/^[1-9]\d*$/.test(number)) throw new Error(`Expected a numeric ${type} ID or ${prefix}<id>`);
    return prefix + number;
  }

  private async mutateAchievement(
    action: 'Create' | 'Update' | 'Delete' | 'Award' | 'Revoke', input: Record<string, unknown>, userConfig?: UserConfig,
  ): Promise<any> {
    const field = `achievements${action}`;
    const object = action === 'Award' || action === 'Revoke' ? 'userAchievement' : 'achievement';
    const selection = object === 'achievement'
      ? 'id name description avatarUrl'
      : 'id createdAt revokedAt user { id username } achievement { id name }';
    const result = await this.query(`
      mutation ${field}($input: Achievements${action}Input!) {
        ${field}(input: $input) { errors ${object} { ${selection} } }
      }
    `, { input }, userConfig, true);
    const payload = result[field];
    if (!payload) throw new Error(`${field} returned no result`);
    if (payload.errors?.length) throw new Error(`${field} failed: ${payload.errors.join('; ')}`);
    return payload;
  }

  async getUserIdsByUsernames(usernames: string[], userConfig?: UserConfig): Promise<Record<string, string>> {
    const ids: Record<string, string> = {};
    if (!usernames || usernames.length === 0) return ids;
    const query = gql`
      query users($search: String!, $first: Int!) {
        users(search: $search, first: $first) { nodes { id username } }
      }
    `;
    for (const name of usernames) {
      const res = await this.query(query, { search: name, first: 20 }, userConfig);
      const node = res?.users?.nodes?.find((u: any) => u.username === name);
      if (node?.id) ids[name] = node.id;
    }
    return ids;
  }

  async getLabelIds(projectPath: string, labelNames: string[], userConfig?: UserConfig): Promise<Record<string, string>> {
    const ids: Record<string, string> = {};
    if (!labelNames || labelNames.length === 0) return ids;
    const query = gql`
      query projLabels($projectPath: ID!, $search: String!, $first: Int!) {
        project(fullPath: $projectPath) {
          labels(search: $search, first: $first) { nodes { id title } }
        }
      }
    `;
    for (const title of labelNames) {
      const res = await this.query(query, { projectPath, search: title, first: 50 }, userConfig);
      const node = res?.project?.labels?.nodes?.find((l: any) => l.title === title);
      if (node?.id) ids[title] = node.id;
    }
    return ids;
  }

  async updateIssueComposite(
    projectPath: string,
    iid: string,
    options: {
      title?: string;
      description?: string;
      assigneeUsernames?: string[];
      labelNames?: string[];
      dueDate?: string;
    },
    userConfig?: UserConfig
  ): Promise<any> {
    await this.introspectSchema(userConfig);
    const mutationType = this.schema?.getMutationType();
    const fields = mutationType ? mutationType.getFields() : {};

    const issueId = await this.getIssueId(projectPath, iid, userConfig);
    const assigneeIdsMap = await this.getUserIdsByUsernames(options.assigneeUsernames || [], userConfig);
    const assigneeIds = Object.values(assigneeIdsMap);
    const labelIdsMap = await this.getLabelIds(projectPath, options.labelNames || [], userConfig);
    const labelIds = Object.values(labelIdsMap);

    const results: any = { iid, projectPath };

    // Title/description/dueDate via updateIssue if available
    if (fields['updateIssue']) {
      const mutation = gql`
        mutation UpdateIssue($input: UpdateIssueInput!) {
          updateIssue(input: $input) {
            issue { id iid title description dueDate webUrl updatedAt }
            errors
          }
        }
      `;
      const input: any = { projectPath, iid };
      if (options.title) input.title = options.title;
      if (options.description) input.description = options.description;
      if (options.dueDate) input.dueDate = options.dueDate;
      if (labelIds.length > 0) input.labelIds = labelIds;
      if (assigneeIds.length > 0) input.assigneeIds = assigneeIds;
      const res = await this.query(mutation, { input }, userConfig, true);
      results.updateIssue = res.updateIssue;
    } else {
      // Fallback to granular mutations if present
      if (assigneeIds.length > 0 && fields['issueSetAssignees']) {
        const mutation = gql`
          mutation SetAssignees($input: IssueSetAssigneesInput!) {
            issueSetAssignees(input: $input) { issue { id iid assignees { nodes { username } } } errors }
          }
        `;
        const res = await this.query(mutation, { input: { issueId, assigneeIds } }, userConfig, true);
        results.issueSetAssignees = res.issueSetAssignees;
      }
      if (labelIds.length > 0 && fields['issueSetLabels']) {
        const mutation = gql`
          mutation SetLabels($input: IssueSetLabelsInput!) {
            issueSetLabels(input: $input) { issue { id iid labels { nodes { title } } } errors }
          }
        `;
        const res = await this.query(mutation, { input: { issueId, labelIds } }, userConfig, true);
        results.issueSetLabels = res.issueSetLabels;
      }
      if (options.dueDate && fields['issueSetDueDate']) {
        const mutation = gql`
          mutation SetDueDate($input: IssueSetDueDateInput!) {
            issueSetDueDate(input: $input) { issue { id iid dueDate } errors }
          }
        `;
        const res = await this.query(mutation, { input: { issueId, dueDate: options.dueDate } }, userConfig, true);
        results.issueSetDueDate = res.issueSetDueDate;
      }
    }

    return results;
  }

  async getMergeRequestId(projectPath: string, iid: string, userConfig?: UserConfig): Promise<string> {
    const query = gql`
      query mrId($projectPath: ID!, $iid: String!) {
        project(fullPath: $projectPath) {
          mergeRequest(iid: $iid) { id }
        }
      }
    `;
    const result = await this.query(query, { projectPath, iid }, userConfig);
    const id = result?.project?.mergeRequest?.id;
    if (!id) throw new Error('Merge request not found');
    return id;
  }

  async updateMergeRequestComposite(
    projectPath: string,
    iid: string,
    options: {
      title?: string;
      description?: string;
      assigneeUsernames?: string[];
      reviewerUsernames?: string[];
      labelNames?: string[];
    },
    userConfig?: UserConfig
  ): Promise<any> {
    await this.introspectSchema(userConfig);
    const mutationType = this.schema?.getMutationType();
    const fields = mutationType ? mutationType.getFields() : {};

    const mrId = await this.getMergeRequestId(projectPath, iid, userConfig);
    const assigneeIdsMap = await this.getUserIdsByUsernames(options.assigneeUsernames || [], userConfig);
    const assigneeIds = Object.values(assigneeIdsMap);
    const reviewerIdsMap = await this.getUserIdsByUsernames(options.reviewerUsernames || [], userConfig);
    const reviewerIds = Object.values(reviewerIdsMap);
    const labelIdsMap = await this.getLabelIds(projectPath, options.labelNames || [], userConfig);
    const labelIds = Object.values(labelIdsMap);

    const results: any = { iid, projectPath };

    if (fields['updateMergeRequest']) {
      const mutation = gql`
        mutation UpdateMergeRequest($input: UpdateMergeRequestInput!) {
          updateMergeRequest(input: $input) {
            mergeRequest { id iid title description webUrl updatedAt labels { nodes { title } } assignees { nodes { username } } }
            errors
          }
        }
      `;
      const input: any = { projectPath, iid };
      if (options.title) input.title = options.title;
      if (options.description) input.description = options.description;
      if (labelIds.length > 0) input.labelIds = labelIds;
      if (assigneeIds.length > 0) input.assigneeIds = assigneeIds;
      const res = await this.query(mutation, { input }, userConfig, true);
      results.updateMergeRequest = res.updateMergeRequest;
    } else {
      if (assigneeIds.length > 0 && fields['mergeRequestSetAssignees']) {
        const mutation = gql`
          mutation SetMRAssignees($input: MergeRequestSetAssigneesInput!) {
            mergeRequestSetAssignees(input: $input) { mergeRequest { id iid assignees { nodes { username } } } errors }
          }
        `;
        const res = await this.query(mutation, { input: { mergeRequestId: mrId, assigneeIds } }, userConfig, true);
        results.mergeRequestSetAssignees = res.mergeRequestSetAssignees;
      }
      if (labelIds.length > 0 && fields['mergeRequestSetLabels']) {
        const mutation = gql`
          mutation SetMRLabels($input: MergeRequestSetLabelsInput!) {
            mergeRequestSetLabels(input: $input) { mergeRequest { id iid labels { nodes { title } } } errors }
          }
        `;
        const res = await this.query(mutation, { input: { mergeRequestId: mrId, labelIds } }, userConfig, true);
        results.mergeRequestSetLabels = res.mergeRequestSetLabels;
      }
      if (reviewerIds.length > 0 && fields['mergeRequestSetReviewers']) {
        const mutation = gql`
          mutation SetMRReviewers($input: MergeRequestSetReviewersInput!) {
            mergeRequestSetReviewers(input: $input) { mergeRequest { id iid reviewers { nodes { username } } } errors }
          }
        `;
        const res = await this.query(mutation, { input: { mergeRequestId: mrId, reviewerIds } }, userConfig, true);
        results.mergeRequestSetReviewers = res.mergeRequestSetReviewers;
      }
      if (options.title || options.description) {
        // Attempt legacy/update fallback if available
        const legacyName = fields['mergeRequestUpdate'] ? 'mergeRequestUpdate' : undefined;
        if (legacyName) {
          const mutation = gql`
            mutation LegacyMRUpdate($input: MergeRequestUpdateInput!) {
              mergeRequestUpdate(input: $input) { mergeRequest { id iid title description } errors }
            }
          `;
          const inputFields = this.getTypeFields('MergeRequestUpdateInput');
          const input: Record<string, string> = inputFields.includes('projectPath') && inputFields.includes('iid')
            ? { projectPath, iid }
            : { mergeRequestId: mrId };
          if (options.title) input.title = options.title;
          if (options.description) input.description = options.description;
          const res = await this.query(mutation, { input }, userConfig, true);
          results.mergeRequestUpdate = res.mergeRequestUpdate;
        }
      }
    }

    return results;
  }

  getTypeFields(typeName: string): string[] {
    if (!this.schema) return [];
    const type = this.schema.getType(typeName);
    if (!type || typeof (type as any).getFields !== 'function') return [];
    const fields = (type as any).getFields();
    return Object.keys(fields);
  }

  async globalSearch(searchTerm?: string, first: number = 20, after?: string, userConfig?: UserConfig): Promise<any> {
    const query = gql`
      query globalSearch($search: String, $first: Int!, $after: String) {
        projects(search: $search, first: $first, after: $after) {
          pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
          nodes {
            id
            name
            fullPath
            webUrl
            visibility
          }
        }
        issues(search: $search, first: $first, after: $after) {
          pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
          nodes {
            id
            iid
            title
            state
            webUrl
            createdAt
          }
        }
      }
    `;

    return this.query(query, {
      search: searchTerm || undefined,
      first: Math.min(first, this.config.maxPageSize),
      after
    }, userConfig);
  }

  async globalSearchAll(searchTerm?: string, maxItems: number = 100, userConfig?: UserConfig, after?: string): Promise<{
    projects: PaginatedResult<any>;
    issues: PaginatedResult<any>;
  }> {
    const projectsQuery = gql`
      query globalSearchProjects($search: String, $first: Int!, $after: String) {
        projects(search: $search, first: $first, after: $after) {
          pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
          nodes { id name fullPath webUrl visibility }
        }
      }
    `;
    const issuesQuery = gql`
      query globalSearchIssues($search: String, $first: Int!, $after: String) {
        issues(search: $search, first: $first, after: $after) {
          pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
          nodes { id iid title state webUrl createdAt }
        }
      }
    `;
    const [projects, issues] = await Promise.all([
      this.fetchAllPages(projectsQuery, { search: searchTerm || undefined }, 'projects', { maxItems, userConfig, after }),
      this.fetchAllPages(issuesQuery, { search: searchTerm || undefined }, 'issues', { maxItems, userConfig, after }),
    ]);
    return { projects, issues };
  }

  async searchProjects(searchTerm: string, first: number = 20, after?: string, fetchAll = false, userConfig?: UserConfig): Promise<any> {
    const query = gql`
      query searchProjects($search: String!, $first: Int!, $after: String) {
        projects(search: $search, first: $first, after: $after) {
          pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
          nodes {
            id
            name
            fullPath
            description
            webUrl
            visibility
            lastActivityAt
          }
        }
      }
    `;

    if (fetchAll) {
      return this.fetchAllPages(query, { search: searchTerm }, 'projects', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, { search: searchTerm, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
  }

  private getTypeName(t: any): string | undefined {
    if (!t) return undefined;
    return t.name || (t.ofType ? this.getTypeName(t.ofType) : undefined);
  }

  private getEnumValues(enumTypeName: string | undefined): string[] {
    if (!enumTypeName || !this.schema) return [];
    const enumType = this.schema.getType(enumTypeName);
    const values = (enumType && typeof (enumType as any).getValues === 'function') ? (enumType as any).getValues() : [];
    return Array.isArray(values) ? values.map((v: any) => v.name) : [];
  }

  async searchIssues(
    searchTerm?: string,
    projectPath?: string,
    state?: string,
    first: number = 20,
    after?: string,
    fetchAll = false,
    userConfig?: UserConfig,
    assigneeUsernames?: string[],
    authorUsername?: string,
    labelNames?: string[],
    sort?: string
  ): Promise<any> {
    await this.introspectSchema(userConfig);
    const cappedFirst = Math.min(first, this.config.maxPageSize);

    if (projectPath) {
      const projectType = this.schema.getType('Project');
      const projFields = projectType?.getFields?.() || {};
      const issuesField = projFields['issues'];
      const stateArgType = issuesField?.args?.find((a: any) => a.name === 'state')?.type;
      const stateEnum = this.getTypeName(stateArgType) || 'IssueState';
      const allowed = this.getEnumValues(stateEnum).map(v => String(v));
      const mapped = state
        ? (allowed.find(v => v.toLowerCase() === state.toLowerCase()) || undefined)
        : undefined;

      const query = gql`
        query searchIssuesProject($projectPath: ID!, $search: String, $state: ${stateEnum}, $first: Int!, $after: String, $assigneeUsernames: [String!], $authorUsername: String, $labelName: [String!], $sort: IssueSort) {
          project(fullPath: $projectPath) {
            issues(search: $search, state: $state, first: $first, after: $after, assigneeUsernames: $assigneeUsernames, authorUsername: $authorUsername, labelName: $labelName, sort: $sort) {
              pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
              nodes {
                id
                iid
                title
                state
                webUrl
                createdAt
                updatedAt
                author { username name }
                labels { nodes { title } }
              }
            }
          }
        }
      `;
      if (fetchAll) {
        return this.fetchAllPages(query, {
          projectPath,
          search: searchTerm,
          state: mapped,
          assigneeUsernames,
          authorUsername,
          labelName: labelNames,
          sort: sort || 'UPDATED_DESC'
        }, 'project.issues', {
          maxItems: first,
          pageSize: this.config.maxPageSize,
          userConfig,
          after,
        });
      }

      return this.query(query, {
        projectPath,
        search: searchTerm,
        state: mapped,
        first: cappedFirst,
        after,
        assigneeUsernames,
        authorUsername,
        labelName: labelNames,
        sort: sort || 'UPDATED_DESC'
      }, userConfig);
    } else {
      const queryType = this.schema.getQueryType();
      const qFields = queryType?.getFields?.() || {};
      const issuesField = qFields['issues'];
      const stateArgType = issuesField?.args?.find((a: any) => a.name === 'state')?.type;
      const stateEnum = this.getTypeName(stateArgType) || (this.schema.getType('IssuableState') ? 'IssuableState' : 'IssueState');
      const allowed = this.getEnumValues(stateEnum).map(v => String(v));
      const mapped = state
        ? (allowed.find(v => v.toLowerCase() === state.toLowerCase()) || undefined)
        : undefined;

      // OPTIMIZATION: Reduce query complexity for global searches to prevent timeouts
      // According to GitLab best practices, avoid fetching deeply nested collections
      // We keep description for AI context but limit nested collections (assignees/labels)
      // Note: Global Issue type doesn't have 'project' field - only project-scoped queries do
      const query = gql`
        query searchIssuesGlobal($search: String, $state: ${stateEnum}, $first: Int!, $after: String, $assigneeUsernames: [String!], $authorUsername: String, $labelName: [String!], $sort: IssueSort) {
          issues(search: $search, state: $state, first: $first, after: $after, assigneeUsernames: $assigneeUsernames, authorUsername: $authorUsername, labelName: $labelName, sort: $sort) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes {
              id
              iid
              title
              description
              state
              webUrl
              createdAt
              updatedAt
              closedAt
              author { username name }
            }
          }
        }
      `;
      // Note: Global search returns streamlined fields (no assignees/labels/project) for performance.
      // For full details and project attribution, search within a specific project using projectPath.
      if (fetchAll) {
        return this.fetchAllPages(query, {
          search: searchTerm,
          state: mapped,
          assigneeUsernames,
          authorUsername,
          labelName: labelNames,
          sort: sort || 'UPDATED_DESC'
        }, 'issues', {
          maxItems: first,
          pageSize: this.config.maxPageSize,
          userConfig,
          after,
        });
      }

      return this.query(query, {
        search: searchTerm,
        state: mapped,
        first: cappedFirst,
        after,
        assigneeUsernames,
        authorUsername,
        labelName: labelNames,
        sort: sort || 'UPDATED_DESC'
      }, userConfig);
    }
  }

  async searchMergeRequests(
    searchTerm: string,
    projectPath?: string,
    state?: string,
    first: number = 20,
    after?: string,
    fetchAll = false,
    userConfig?: UserConfig,
    sort?: string
  ): Promise<any> {
    const mappedState = state && state.toLowerCase() !== 'all' ? state.toUpperCase() : undefined;

    if (projectPath) {
      const query = gql`
        query searchMergeRequestsProject($projectPath: ID!, $search: String, $state: MergeRequestState, $first: Int!, $after: String, $sort: MergeRequestSort) {
          project(fullPath: $projectPath) {
            mergeRequests(search: $search, state: $state, first: $first, after: $after, sort: $sort) {
              pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
              nodes {
                id
                iid
                title
                state
                webUrl
                createdAt
                updatedAt
                mergedAt
                sourceBranch
                targetBranch
                author { username name }
              }
            }
          }
        }
      `;
      if (fetchAll) {
        return this.fetchAllPages(query, {
          projectPath,
          search: searchTerm,
          state: mappedState,
          sort: sort || 'UPDATED_DESC'
        }, 'project.mergeRequests', {
          maxItems: first,
          pageSize: this.config.maxPageSize,
          userConfig,
          after,
        });
      }

      return this.query(query, {
        projectPath,
        search: searchTerm,
        state: mappedState,
        first: Math.min(first, this.config.maxPageSize),
        after,
        sort: sort || 'UPDATED_DESC'
      }, userConfig);
    } else {
      // GitLab GraphQL API does NOT support global MR search at root level
      // Best approach: Try user-based search for username queries
      // Supports: "username", "author:username", "assignee:username"

      // Detect search type and extract username
      let username = searchTerm;
      let searchType: 'author' | 'assignee' = 'author'; // Default to author

      if (searchTerm.includes(':')) {
        const parts = searchTerm.split(':');
        if (parts[0] === 'author') {
          searchType = 'author';
          username = parts[1].trim();
        } else if (parts[0] === 'assignee') {
          searchType = 'assignee';
          username = parts[1].trim();
        }
      }

      const isValidUsername = /^[a-zA-Z0-9_-]+$/.test(username);
      if (isValidUsername) {
        const fieldName = searchType === 'author' ? 'authoredMergeRequests' : 'assignedMergeRequests';

        const query = gql`
          query searchUserMergeRequests($username: String!, $first: Int!, $after: String, $state: MergeRequestState) {
            user(username: $username) {
              ${fieldName}(first: $first, after: $after, state: $state) {
                pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
                nodes {
                  id
                  iid
                  title
                  state
                  webUrl
                  createdAt
                  updatedAt
                  mergedAt
                  sourceBranch
                  targetBranch
                  author { username name }
                  project { fullPath }
                }
              }
            }
          }
        `;

        try {
          if (fetchAll) {
            const connectionPath = `user.${fieldName}`;
            return this.fetchAllPages(query, {
              username,
              state: mappedState
            }, connectionPath, {
              maxItems: first,
              pageSize: this.config.maxPageSize,
              userConfig,
              after,
            });
          }

          const result = await this.query(query, {
            username,
            first: Math.min(first, this.config.maxPageSize),
            after,
            state: mappedState
          }, userConfig);

          if (result?.user?.[fieldName]) {
            return result.user[fieldName];
          }
        } catch (e) {
          if (e instanceof GitLabAPIError && !e.isRetryable) {
            throw e;
          }
        }
      }

      // If not a username search or user query failed, return helpful error
      return {
        pageInfo: { hasNextPage: false, hasPreviousPage: false, endCursor: null, startCursor: null },
        nodes: [],
        _note: `GitLab does not support global text searches for merge requests. Please either: (1) provide a projectPath for text search, or (2) search by username (e.g., "cdhanlon", "author:cdhanlon", "assignee:cdhanlon").`
      };
    }
  }

  async searchRepositoryFiles(
    projectPath: string, 
    path: string, 
    ref?: string, 
    userConfig?: UserConfig
  ): Promise<any> {
    const query = gql`
      query searchRepositoryFiles($projectPath: ID!, $path: String, $ref: String) {
        project(fullPath: $projectPath) {
          webUrl
          repository {
            tree(path: $path, ref: $ref, recursive: true) {
              blobs {
                nodes {
                  name
                  path
                  type
                  mode
                }
              }
              trees {
                nodes {
                  name
                  path
                  type
                }
              }
            }
          }
        }
      }
    `;
    
    return this.query(query, { 
      projectPath, 
      path: path || "", 
      ref: ref || "HEAD" 
    }, userConfig);
  }

  async resolvePath(fullPath: string, first: number = 20, after?: string, userConfig?: UserConfig): Promise<any> {
    const query = gql`
      query resolvePath($fullPath: ID!, $first: Int!, $after: String) {
        project: project(fullPath: $fullPath) {
          id
          name
          fullPath
          webUrl
          description
          visibility
        }
        group: group(fullPath: $fullPath) {
          id
          name
          fullPath
          webUrl
          description
          projects(first: $first, after: $after) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              name
              fullPath
              webUrl
              visibility
              lastActivityAt
            }
          }
        }
      }
    `;
    return this.query(query, { fullPath, first, after }, userConfig);
  }

  async getGroup(fullPath: string, first: number = 20, after?: string, searchTerm?: string, userConfig?: UserConfig): Promise<any> {
    const query = gql`
      query getGroup($fullPath: ID!, $first: Int!, $after: String, $search: String) {
        group(fullPath: $fullPath) {
          id
          name
          fullPath
          webUrl
          description
          projects(first: $first, after: $after, search: $search) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              id
              name
              fullPath
              webUrl
              visibility
              lastActivityAt
            }
          }
        }
      }
    `;
    return this.query(query, { fullPath, first, after, search: searchTerm }, userConfig);
  }

  async getFileContent(
    projectPath: string, 
    filePath: string, 
    ref?: string, 
    userConfig?: UserConfig
  ): Promise<any> {
    const query = gql`
      query getFileContent($projectPath: ID!, $path: String!, $ref: String) {
        project(fullPath: $projectPath) {
          webUrl
          repository {
            blobs(paths: [$path], ref: $ref) {
              nodes {
                name
                path
                rawBlob
                size
                lfsOid
              }
            }
          }
        }
      }
    `;
    
    return this.query(query, { 
      projectPath, 
      path: filePath, 
      ref: ref || "HEAD" 
    }, userConfig);
  }

  async searchUsers(searchTerm: string, first: number = 20, after?: string, fetchAll = false, userConfig?: UserConfig): Promise<any> {
    const query = gql`
      query searchUsers($search: String!, $first: Int!, $after: String) {
        users(search: $search, first: $first, after: $after) {
          pageInfo {
            hasNextPage
            hasPreviousPage
            startCursor
            endCursor
          }
          nodes {
            id
            username
            name
            avatarUrl
            webUrl
            state
          }
        }
      }
    `;

    if (fetchAll) {
      return this.fetchAllPages(query, { search: searchTerm }, 'users', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, { search: searchTerm, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
  }

  async searchGroups(searchTerm: string, first: number = 20, after?: string, fetchAll = false, userConfig?: UserConfig): Promise<any> {
    const query = gql`
      query searchGroups($search: String!, $first: Int!, $after: String) {
        groups(search: $search, first: $first, after: $after) {
          pageInfo {
            hasNextPage
            hasPreviousPage
            startCursor
            endCursor
          }
          nodes {
            id
            name
            fullName
            fullPath
            description
            webUrl
            visibility
          }
        }
      }
    `;

    if (fetchAll) {
      return this.fetchAllPages(query, { search: searchTerm }, 'groups', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, { search: searchTerm, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
  }

  // ── CI/CD Pipelines ──────────────────────────────────────────────────

  async getMergeRequestPipelines(
    projectPath: string,
    iid: string,
    first: number = 20,
    after?: string,
    fetchAll = false,
    userConfig?: UserConfig
  ): Promise<any> {
    const query = gql`
      query getMergeRequestPipelines($projectPath: ID!, $iid: String!, $first: Int!, $after: String) {
        project(fullPath: $projectPath) {
          mergeRequest(iid: $iid) {
            pipelines(first: $first, after: $after) {
              pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
              nodes {
                id
                iid
                status
                duration
                createdAt
                finishedAt
                ref
                sha
                detailedStatus {
                  text
                  label
                  icon
                  group
                  detailsPath
                }
                stages {
                  nodes {
                    name
                    status
                    detailedStatus {
                      text
                      label
                    }
                  }
                }
              }
            }
          }
        }
      }
    `;
    if (fetchAll) {
      return this.fetchAllPages(query, { projectPath, iid }, 'project.mergeRequest.pipelines', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, { projectPath, iid, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
  }

  async getPipelineJobs(
    projectPath: string,
    pipelineIid: string,
    first: number = 20,
    after?: string,
    fetchAll = false,
    userConfig?: UserConfig
  ): Promise<any> {
    const query = gql`
      query getPipelineJobs($projectPath: ID!, $pipelineIid: ID!, $first: Int!, $after: String) {
        project(fullPath: $projectPath) {
          pipeline(iid: $pipelineIid) {
            id
            iid
            status
            jobs(first: $first, after: $after) {
              pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
              nodes {
                id
                name
                status
                stage {
                  name
                }
                duration
                queuedDuration
                createdAt
                startedAt
                finishedAt
                retryable
                cancelable
                webPath
                detailedStatus {
                  text
                  label
                  icon
                  group
                  detailsPath
                }
              }
            }
          }
        }
      }
    `;
    if (fetchAll) {
      return this.fetchAllPages(query, { projectPath, pipelineIid }, 'project.pipeline.jobs', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, { projectPath, pipelineIid, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
  }

  async getPipelineId(projectPath: string, pipelineIid: string, userConfig?: UserConfig): Promise<string> {
    const query = gql`
      query pipelineId($projectPath: ID!, $pipelineIid: ID!) {
        project(fullPath: $projectPath) {
          pipeline(iid: $pipelineIid) { id }
        }
      }
    `;
    const result = await this.query(query, { projectPath, pipelineIid }, userConfig);
    const id = result?.project?.pipeline?.id;
    if (!id) throw new Error('Pipeline not found');
    return id;
  }

  async managePipeline(
    projectPath: string,
    pipelineIid: string,
    action: 'retry' | 'cancel',
    userConfig?: UserConfig
  ): Promise<any> {
    await this.introspectSchema(userConfig);
    const mutationType = this.schema?.getMutationType();
    const fields = mutationType ? mutationType.getFields() : {};

    const pipelineGlobalId = await this.getPipelineId(projectPath, pipelineIid, userConfig);

    if (action === 'retry') {
      const fieldName = fields['pipelineRetry'] ? 'pipelineRetry' : null;
      if (!fieldName) {
        throw new Error('pipelineRetry mutation is not available on this GitLab instance');
      }
      const mutation = gql`
        mutation retryPipeline($input: PipelineRetryInput!) {
          pipelineRetry(input: $input) {
            pipeline { id iid status }
            errors
          }
        }
      `;
      const result = await this.query(mutation, { input: { id: pipelineGlobalId } }, userConfig, true);
      const payload = result.pipelineRetry;
      if (payload.errors && payload.errors.length > 0) {
        throw new Error(`Failed to retry pipeline: ${payload.errors.join(', ')}`);
      }
      return payload;
    } else {
      const fieldName = fields['pipelineCancel'] ? 'pipelineCancel' : null;
      if (!fieldName) {
        throw new Error('pipelineCancel mutation is not available on this GitLab instance');
      }
      const mutation = gql`
        mutation cancelPipeline($input: PipelineCancelInput!) {
          pipelineCancel(input: $input) {
            errors
          }
        }
      `;
      const result = await this.query(mutation, { input: { id: pipelineGlobalId } }, userConfig, true);
      const payload = result.pipelineCancel;
      if (payload.errors && payload.errors.length > 0) {
        throw new Error(`Failed to cancel pipeline: ${payload.errors.join(', ')}`);
      }
      return payload;
    }
  }

  // ── MR Diffs & Commits ───────────────────────────────────────────────

  async getMergeRequestDiffs(
    projectPath: string,
    iid: string,
    userConfig?: UserConfig
  ): Promise<any> {
    const query = gql`
      query getMergeRequestDiffs($projectPath: ID!, $iid: String!) {
        project(fullPath: $projectPath) {
          mergeRequest(iid: $iid) {
            diffStatsSummary {
              additions
              deletions
              fileCount
            }
            diffStats {
              path
              additions
              deletions
            }
            diffRefs {
              baseSha
              headSha
              startSha
            }
          }
        }
      }
    `;
    return this.query(query, { projectPath, iid }, userConfig);
  }

  async getMergeRequestCommits(
    projectPath: string,
    iid: string,
    first: number = 20,
    after?: string,
    fetchAll = false,
    userConfig?: UserConfig
  ): Promise<any> {
    const query = gql`
      query getMergeRequestCommits($projectPath: ID!, $iid: String!, $first: Int!, $after: String) {
        project(fullPath: $projectPath) {
          mergeRequest(iid: $iid) {
            commitCount
            commitsWithoutMergeCommits(first: $first, after: $after) {
              pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
              nodes {
                sha
                shortId
                title
                message
                authorName
                authoredDate
                webUrl
              }
            }
          }
        }
      }
    `;
    if (fetchAll) {
      return this.fetchAllPages(query, { projectPath, iid }, 'project.mergeRequest.commitsWithoutMergeCommits', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, { projectPath, iid, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
  }

  // ── Work Item Notes ──────────────────────────────────────────────────

  async getNotes(
    projectPath: string,
    noteableType: 'issue' | 'merge_request',
    iid: string,
    first: number = 20,
    after?: string,
    fetchAll = false,
    userConfig?: UserConfig
  ): Promise<any> {
    if (noteableType === 'issue') {
      const query = gql`
        query getIssueNotes($projectPath: ID!, $iid: String!, $first: Int!, $after: String) {
          project(fullPath: $projectPath) {
            issue(iid: $iid) {
              notes(first: $first, after: $after) {
                pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
                nodes {
                  id
                  body
                  author { username name }
                  createdAt
                  updatedAt
                  system
                  internal
                  url
                }
              }
            }
          }
        }
      `;
      if (fetchAll) {
        return this.fetchAllPages(query, { projectPath, iid }, 'project.issue.notes', {
          maxItems: first,
          pageSize: this.config.maxPageSize,
          userConfig,
          after,
        });
      }

      return this.query(query, { projectPath, iid, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
    } else {
      const query = gql`
        query getMergeRequestNotes($projectPath: ID!, $iid: String!, $first: Int!, $after: String) {
          project(fullPath: $projectPath) {
            mergeRequest(iid: $iid) {
              notes(first: $first, after: $after) {
                pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
                nodes {
                  id
                  body
                  author { username name }
                  createdAt
                  updatedAt
                  system
                  internal
                  url
                  position {
                    filePath
                    newLine
                    oldLine
                  }
                }
              }
            }
          }
        }
      `;
      if (fetchAll) {
        return this.fetchAllPages(query, { projectPath, iid }, 'project.mergeRequest.notes', {
          maxItems: first,
          pageSize: this.config.maxPageSize,
          userConfig,
          after,
        });
      }

      return this.query(query, { projectPath, iid, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
    }
  }

  async createNote(
    projectPath: string,
    noteableType: 'issue' | 'merge_request',
    iid: string,
    body: string,
    internal: boolean = false,
    userConfig?: UserConfig
  ): Promise<any> {
    await this.introspectSchema(userConfig);
    const mutationType = this.schema?.getMutationType();
    const fields = mutationType ? mutationType.getFields() : {};

    const fieldName = fields['createNote'] ? 'createNote' : null;
    if (!fieldName) {
      throw new Error('createNote mutation is not available on this GitLab instance');
    }

    // Resolve the noteable IID to a global ID
    const noteableId = noteableType === 'issue'
      ? await this.getIssueId(projectPath, iid, userConfig)
      : await this.getMergeRequestId(projectPath, iid, userConfig);

    const mutation = gql`
      mutation createNote($input: CreateNoteInput!) {
        createNote(input: $input) {
          note {
            id
            body
            author { username name }
            createdAt
            url
            internal
          }
          errors
        }
      }
    `;

    const input: any = {
      noteableId,
      body,
    };
    if (internal) {
      input.internal = true;
    }

    const result = await this.query(mutation, { input }, userConfig, true);
    return result.createNote;
  }

  /**
   * Destroy an issue. Uses the REST API (DELETE /projects/:id/issues/:iid)
   * because GitLab's GraphQL schema does not expose a destroyIssue mutation.
   * Requires a user token (or GITLAB_TOKEN if configured as the env fallback).
   */
  async destroyIssue(
    projectPath: string,
    iid: string,
    userConfig?: UserConfig
  ): Promise<void> {
    const encodedPath = encodeURIComponent(projectPath);
    await this.restRequest('DELETE', `/projects/${encodedPath}/issues/${encodeURIComponent(iid)}`, {
      userConfig,
      requiresWrite: true,
    });
  }

  /**
   * Destroy a note (issue or MR comment). Maps to GraphQL `destroyNote`.
   */
  async destroyNote(
    noteId: string,
    userConfig?: UserConfig
  ): Promise<{ errors: string[] }> {
    // GraphQL note IDs are gids — accept either bare numeric or full gid form.
    const gid = noteId.startsWith('gid://') ? noteId : `gid://gitlab/Note/${noteId}`;
    const mutation = `
      mutation DestroyNote($input: DestroyNoteInput!) {
        destroyNote(input: $input) {
          errors
        }
      }
    `;
    const result = await this.query<{ destroyNote: { errors: string[] } }>(
      mutation,
      { input: { id: gid } },
      userConfig,
      true
    );
    if (result.destroyNote.errors.length > 0) {
      throw new Error(`destroyNote failed: ${result.destroyNote.errors.join('; ')}`);
    }
    return result.destroyNote;
  }

  /**
   * Update a note's body. Maps to GraphQL `updateNote`.
   */
  async updateNote(
    noteId: string,
    body: string,
    userConfig?: UserConfig
  ): Promise<{ note: { id: string; body: string; updatedAt: string }; errors: string[] }> {
    const gid = noteId.startsWith('gid://') ? noteId : `gid://gitlab/Note/${noteId}`;
    const mutation = `
      mutation UpdateNote($input: UpdateNoteInput!) {
        updateNote(input: $input) {
          note { id body updatedAt }
          errors
        }
      }
    `;
    const result = await this.query<{
      updateNote: { note: { id: string; body: string; updatedAt: string }; errors: string[] };
    }>(mutation, { input: { id: gid, body } }, userConfig, true);
    if (result.updateNote.errors.length > 0) {
      throw new Error(`updateNote failed: ${result.updateNote.errors.join('; ')}`);
    }
    return result.updateNote;
  }

  // ── Milestones ─────────────────────────────────────────────────────

  async listMilestones(
    fullPath: string,
    isProject: boolean,
    state?: string,
    search?: string,
    includeAncestors: boolean = false,
    first: number = 20,
    after?: string,
    fetchAll = false,
    userConfig?: UserConfig
  ): Promise<any> {
    const milestoneFields = `
      pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
      nodes {
        id
        iid
        title
        description
        state
        dueDate
        startDate
        expired
        upcoming
        webPath
        stats {
          totalIssuesCount
          closedIssuesCount
        }
        createdAt
        updatedAt
      }
    `;

    if (isProject) {
      const query = gql`
        query listProjectMilestones($fullPath: ID!, $state: MilestoneStateEnum, $searchTitle: String, $includeAncestors: Boolean, $first: Int!, $after: String) {
          project(fullPath: $fullPath) {
            milestones(state: $state, searchTitle: $searchTitle, includeAncestors: $includeAncestors, first: $first, after: $after) {
              ${milestoneFields}
            }
          }
        }
      `;
      if (fetchAll) {
        return this.fetchAllPages(query, {
          fullPath,
          state: state?.toLowerCase(),
          searchTitle: search,
          includeAncestors,
        }, 'project.milestones', {
          maxItems: first,
          pageSize: this.config.maxPageSize,
          userConfig,
          after,
        });
      }

      return this.query(query, {
        fullPath,
        state: state?.toLowerCase(),
        searchTitle: search,
        includeAncestors,
        first: Math.min(first, this.config.maxPageSize),
        after,
      }, userConfig);
    } else {
      const query = gql`
        query listGroupMilestones($fullPath: ID!, $state: MilestoneStateEnum, $searchTitle: String, $includeAncestors: Boolean, $first: Int!, $after: String) {
          group(fullPath: $fullPath) {
            milestones(state: $state, searchTitle: $searchTitle, includeAncestors: $includeAncestors, first: $first, after: $after) {
              ${milestoneFields}
            }
          }
        }
      `;
      if (fetchAll) {
        return this.fetchAllPages(query, {
          fullPath,
          state: state?.toLowerCase(),
          searchTitle: search,
          includeAncestors,
        }, 'group.milestones', {
          maxItems: first,
          pageSize: this.config.maxPageSize,
          userConfig,
          after,
        });
      }

      return this.query(query, {
        fullPath,
        state: state?.toLowerCase(),
        searchTitle: search,
        includeAncestors,
        first: Math.min(first, this.config.maxPageSize),
        after,
      }, userConfig);
    }
  }

  // ── Iterations ────────────────────────────────────────────────────

  async listIterations(
    groupPath: string,
    state?: string,
    first: number = 20,
    after?: string,
    fetchAll = false,
    userConfig?: UserConfig
  ): Promise<any> {
    const query = gql`
      query listIterations($groupPath: ID!, $state: IterationState, $first: Int!, $after: String) {
        group(fullPath: $groupPath) {
          iterations(state: $state, first: $first, after: $after) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes {
              id
              iid
              title
              description
              state
              startDate
              dueDate
              webUrl
              scopedPath
              iterationCadence {
                id
                title
                active
                durationInWeeks
              }
              createdAt
              updatedAt
            }
          }
        }
      }
    `;
    if (fetchAll) {
      return this.fetchAllPages(query, {
        groupPath,
        state: state?.toLowerCase(),
      }, 'group.iterations', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, {
      groupPath,
      state: state?.toLowerCase(),
      first: Math.min(first, this.config.maxPageSize),
      after,
    }, userConfig);
  }

  // ── Time Tracking ─────────────────────────────────────────────────

  async getTimeTracking(
    projectPath: string,
    resourceType: 'issue' | 'merge_request',
    iid: string,
    includeTimelogs: boolean = true,
    first: number = 20,
    after?: string,
    userConfig?: UserConfig
  ): Promise<any> {
    const timelogFields = includeTimelogs ? `
      timelogs(first: $first, after: $after) {
        pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
        nodes {
          id
          timeSpent
          summary
          spentAt
          user {
            username
            name
          }
        }
      }
    ` : '';

    if (resourceType === 'issue') {
      const query = gql`
        query getIssueTimeTracking($projectPath: ID!, $iid: String!, $first: Int!, $after: String) {
          project(fullPath: $projectPath) {
            issue(iid: $iid) {
              iid
              title
              webUrl
              timeEstimate
              totalTimeSpent
              humanTimeEstimate
              humanTotalTimeSpent
              ${timelogFields}
            }
          }
        }
      `;
      return this.query(query, { projectPath, iid, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
    } else {
      const query = gql`
        query getMergeRequestTimeTracking($projectPath: ID!, $iid: String!, $first: Int!, $after: String) {
          project(fullPath: $projectPath) {
            mergeRequest(iid: $iid) {
              iid
              title
              webUrl
              timeEstimate
              totalTimeSpent
              humanTimeEstimate
              humanTotalTimeSpent
              ${timelogFields}
            }
          }
        }
      `;
      return this.query(query, { projectPath, iid, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
    }
  }

  // ── MR Reviewers & Approvals ──────────────────────────────────────

  async getMergeRequestReviewers(
    projectPath: string,
    iid: string,
    userConfig?: UserConfig
  ): Promise<any> {
    const query = gql`
      query getMergeRequestReviewers($projectPath: ID!, $iid: String!) {
        project(fullPath: $projectPath) {
          mergeRequest(iid: $iid) {
            iid
            title
            webUrl
            state
            approved
            approvalsRequired
            approvalsLeft
            approvedBy {
              nodes {
                username
                name
                avatarUrl
                webUrl
              }
            }
            reviewers {
              nodes {
                username
                name
                avatarUrl
                webUrl
                mergeRequestInteraction {
                  reviewState
                  approved
                  reviewed
                }
              }
            }
          }
        }
      }
    `;
    return this.query(query, { projectPath, iid }, userConfig);
  }

  // ── Project Statistics ────────────────────────────────────────────

  async getProjectStatistics(
    projectPath: string,
    userConfig?: UserConfig
  ): Promise<any> {
    const query = gql`
      query getProjectStatistics($projectPath: ID!) {
        project(fullPath: $projectPath) {
          id
          name
          fullPath
          webUrl
          starCount
          forksCount
          openIssuesCount
          statistics {
            repositorySize
            lfsObjectsSize
            buildArtifactsSize
            packagesSize
            wikiSize
            snippetsSize
            uploadsSize
            containerRegistrySize
            commitCount
          }
          openMergeRequests: mergeRequests(state: opened) {
            count
          }
          lastPipeline: pipelines(first: 1) {
            nodes {
              id
              iid
              status
              createdAt
              finishedAt
              ref
              detailedStatus {
                text
                label
              }
            }
          }
          releaseCount: releases {
            count
          }
          languages {
            name
            share
            color
          }
        }
      }
    `;
    return this.query(query, { projectPath }, userConfig);
  }

  // ── Group Members ─────────────────────────────────────────────────

  async listGroupMembers(
    groupPath: string,
    search?: string,
    first: number = 20,
    after?: string,
    fetchAll = false,
    userConfig?: UserConfig
  ): Promise<any> {
    const query = gql`
      query listGroupMembers($groupPath: ID!, $search: String, $first: Int!, $after: String) {
        group(fullPath: $groupPath) {
          groupMembers(search: $search, first: $first, after: $after) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes {
              id
              accessLevel {
                stringValue
                integerValue
              }
              createdAt
              expiresAt
              user {
                username
                name
                avatarUrl
                webUrl
                state
              }
            }
          }
        }
      }
    `;
    if (fetchAll) {
      return this.fetchAllPages(query, {
        groupPath,
        search: search || undefined,
      }, 'group.groupMembers', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after,
      });
    }

    return this.query(query, {
      groupPath,
      search: search || undefined,
      first: Math.min(first, this.config.maxPageSize),
      after,
    }, userConfig);
  }

  // ── Label Search ─────────────────────────────────────────────────────

  async searchLabels(
    fullPath: string,
    isProject: boolean,
    search?: string,
    first: number = 20,
    after?: string,
    fetchAll = false,
    userConfig?: UserConfig
  ): Promise<any> {
    if (isProject) {
      const query = gql`
        query searchProjectLabels($fullPath: ID!, $search: String, $first: Int!, $after: String) {
          project(fullPath: $fullPath) {
            labels(searchTerm: $search, first: $first, after: $after) {
              pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
              nodes {
                id
                title
                description
                color
                textColor
                createdAt
                updatedAt
              }
            }
          }
        }
      `;
      if (fetchAll) {
        return this.fetchAllPages(query, { fullPath, search }, 'project.labels', {
          maxItems: first,
          pageSize: this.config.maxPageSize,
          userConfig,
          after,
        });
      }

      return this.query(query, { fullPath, search, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
    } else {
      const query = gql`
        query searchGroupLabels($fullPath: ID!, $search: String, $first: Int!, $after: String) {
          group(fullPath: $fullPath) {
            labels(searchTerm: $search, first: $first, after: $after) {
              pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
              nodes {
                id
                title
                description
                color
                textColor
                createdAt
                updatedAt
              }
            }
          }
        }
      `;
      if (fetchAll) {
        return this.fetchAllPages(query, { fullPath, search }, 'group.labels', {
          maxItems: first,
          pageSize: this.config.maxPageSize,
          userConfig,
          after,
        });
      }

      return this.query(query, { fullPath, search, first: Math.min(first, this.config.maxPageSize), after }, userConfig);
    }
  }

  /**
   * Resolve a GitLab group's full path (e.g. "group/subgroup") to its node GID.
   * Returns undefined if the group can't be found; callers can surface that as
   * a warning instead of failing the whole query.
   */
  private async resolveGroupGid(fullPath: string, userConfig?: UserConfig): Promise<string | undefined> {
    const query = gql`
      query resolveGroupGid($fullPath: ID!) {
        group(fullPath: $fullPath) { id }
      }
    `;
    const result = await this.query<{ group: { id: string } | null }>(query, { fullPath }, userConfig);
    return result.group?.id;
  }

  /**
   * Resolve a GitLab project's full path (e.g. "group/subgroup/project") to its node GID.
   */
  private async resolveProjectGid(fullPath: string, userConfig?: UserConfig): Promise<string | undefined> {
    const query = gql`
      query resolveProjectGid($fullPath: ID!) {
        project(fullPath: $fullPath) { id }
      }
    `;
    const result = await this.query<{ project: { id: string } | null }>(query, { fullPath }, userConfig);
    return result.project?.id;
  }

  /**
   * List the authenticated user's GitLab todos via `currentUser.todos`. Path
   * filters are resolved to node GIDs before being passed as `groupId` /
   * `projectId` (the schema accepts `[ID!]`, not paths). Enum filters are
   * validated against the live schema via introspection; unsupported values
   * are dropped with a `_warning` in the response.
   */
  async listMyTodos(
    params: {
      state?: string;
      action?: string;
      type?: string;
      groupPath?: string;
      projectPath?: string;
      authorIds?: string[];
      isSnoozed?: boolean;
      sort?: string;
      first?: number;
      after?: string;
      fetchAll?: boolean;
    },
    userConfig?: UserConfig
  ): Promise<any> {
    await this.introspectSchema(userConfig);

    const first = params.first ?? 20;
    const fetchAll = params.fetchAll ?? false;

    const userType = this.schema.getType('CurrentUser') || this.schema.getType('User') || this.schema.getType('UserCore');
    const todosField = userType?.getFields?.()?.['todos'];
    if (!todosField) {
      throw new Error('GitLab GraphQL schema does not expose User.todos on this instance.');
    }
    const todosArgs: any[] = todosField.args || [];
    const argNames = new Set(todosArgs.map((a: any) => a.name));

    const warnings: string[] = [];

    const stateEnumName = this.getTypeName(todosArgs.find((a: any) => a.name === 'state')?.type) || 'TodoStateEnum';
    const stateAllowed = this.getEnumValues(stateEnumName).map(v => String(v));
    let stateFilter: string[] | undefined;
    if (params.state && params.state.toLowerCase() !== 'all') {
      const match = stateAllowed.find(v => v.toLowerCase() === params.state!.toLowerCase());
      if (match) {
        stateFilter = [match];
      } else {
        warnings.push(`state=${params.state} not supported by this GitLab; returning all states`);
      }
    } else if (params.state?.toLowerCase() === 'all') {
      if (stateAllowed.length >= 2) {
        stateFilter = stateAllowed;
      } else {
        warnings.push('state=all not fully supported by this GitLab (TodoStateEnum has fewer than 2 values); results may only include pending todos');
      }
    } else {
      const match = stateAllowed.find(v => v.toLowerCase() === 'pending');
      if (match) stateFilter = [match];
    }

    const actionEnumName = this.getTypeName(todosArgs.find((a: any) => a.name === 'action')?.type) || 'TodoActionEnum';
    let actionFilter: string[] | undefined;
    if (params.action) {
      if (!argNames.has('action')) {
        warnings.push(`action filter not supported by this GitLab; ignoring`);
      } else {
        const actionAllowed = this.getEnumValues(actionEnumName).map(v => String(v));
        const match = actionAllowed.find(v => v.toLowerCase() === params.action!.toLowerCase());
        if (match) {
          actionFilter = [match];
        } else {
          warnings.push(`action=${params.action} not in this GitLab's ${actionEnumName}; ignoring`);
        }
      }
    }

    const typeEnumName = this.getTypeName(todosArgs.find((a: any) => a.name === 'type')?.type) || 'TodoTargetEnum';
    let typeFilter: string[] | undefined;
    if (params.type) {
      if (!argNames.has('type')) {
        warnings.push(`type filter not supported by this GitLab; ignoring`);
      } else {
        const typeAllowed = this.getEnumValues(typeEnumName).map(v => String(v));
        const match = typeAllowed.find(v => v.toLowerCase() === params.type!.toLowerCase());
        if (match) {
          typeFilter = [match];
        } else {
          warnings.push(`type=${params.type} not in this GitLab's ${typeEnumName}; ignoring`);
        }
      }
    }

    let groupIdFilter: string[] | undefined;
    if (params.groupPath) {
      if (!argNames.has('groupId')) {
        warnings.push('groupId filter not supported by this GitLab; ignoring groupPath');
      } else {
        const gid = await this.resolveGroupGid(params.groupPath.trim(), userConfig);
        if (gid) {
          groupIdFilter = [gid];
        } else {
          warnings.push(`group ${params.groupPath} not found; ignoring filter`);
        }
      }
    }

    let projectIdFilter: string[] | undefined;
    if (params.projectPath) {
      if (!argNames.has('projectId')) {
        warnings.push('projectId filter not supported by this GitLab; ignoring projectPath');
      } else {
        const gid = await this.resolveProjectGid(params.projectPath.trim(), userConfig);
        if (gid) {
          projectIdFilter = [gid];
        } else {
          warnings.push(`project ${params.projectPath} not found; ignoring filter`);
        }
      }
    }

    let authorIdFilter: string[] | undefined;
    if (params.authorIds && params.authorIds.length > 0) {
      if (!argNames.has('authorId')) {
        warnings.push('authorId filter not supported by this GitLab; ignoring');
      } else {
        authorIdFilter = params.authorIds.map(id =>
          id.startsWith('gid://') ? id : `gid://gitlab/User/${id}`
        );
      }
    }

    const sortEnumName = this.getTypeName(todosArgs.find((a: any) => a.name === 'sort')?.type) || 'TodoSort';
    let sortFilter: string | undefined;
    if (params.sort) {
      if (!argNames.has('sort')) {
        warnings.push('sort not supported by this GitLab; ignoring');
      } else {
        const sortAllowed = this.getEnumValues(sortEnumName).map(v => String(v));
        const match = sortAllowed.find(v => v.toLowerCase() === params.sort!.toLowerCase());
        if (match) {
          sortFilter = match;
        } else {
          warnings.push(`sort=${params.sort} not in ${sortEnumName}; ignoring`);
        }
      }
    }

    const variableDefs: string[] = ['$first: Int!', '$after: String'];
    const argParts: string[] = ['first: $first', 'after: $after'];
    const variables: Record<string, any> = { first, after: params.after };

    if (stateFilter) {
      variableDefs.push(`$state: [${stateEnumName}!]`);
      argParts.push('state: $state');
      variables.state = stateFilter;
    }
    if (actionFilter) {
      variableDefs.push(`$action: [${actionEnumName}!]`);
      argParts.push('action: $action');
      variables.action = actionFilter;
    }
    if (typeFilter) {
      variableDefs.push(`$type: [${typeEnumName}!]`);
      argParts.push('type: $type');
      variables.type = typeFilter;
    }
    if (groupIdFilter) {
      variableDefs.push('$groupId: [ID!]');
      argParts.push('groupId: $groupId');
      variables.groupId = groupIdFilter;
    }
    if (projectIdFilter) {
      variableDefs.push('$projectId: [ID!]');
      argParts.push('projectId: $projectId');
      variables.projectId = projectIdFilter;
    }
    if (authorIdFilter) {
      variableDefs.push('$authorId: [ID!]');
      argParts.push('authorId: $authorId');
      variables.authorId = authorIdFilter;
    }
    if (params.isSnoozed !== undefined && argNames.has('isSnoozed')) {
      variableDefs.push('$isSnoozed: Boolean');
      argParts.push('isSnoozed: $isSnoozed');
      variables.isSnoozed = params.isSnoozed;
    } else if (params.isSnoozed !== undefined) {
      warnings.push('isSnoozed filter not supported by this GitLab; ignoring');
    }
    if (sortFilter) {
      variableDefs.push(`$sort: ${sortEnumName}`);
      argParts.push('sort: $sort');
      variables.sort = sortFilter;
    }

    const todoFields = this.schema.getType('Todo')?.getFields?.() || {};
    const targetUrlField = todoFields['targetUrl'] ? 'targetUrl' : '';
    const noteField = todoFields['note'] ? 'note { id body }' : '';
    const snoozedUntilField = todoFields['snoozedUntil'] ? 'snoozedUntil' : '';

    const query = gql`
      query listMyTodos(${variableDefs.join(', ')}) {
        currentUser {
          todos(${argParts.join(', ')}) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes {
              id
              body
              state
              action
              targetType
              createdAt
              ${targetUrlField}
              ${snoozedUntilField}
              ${noteField}
              author { username name }
              group { fullPath name }
              project { fullPath name }
              target {
                __typename
                ... on Issue { id iid title webUrl state }
                ... on MergeRequest { id iid title webUrl state }
                ... on Epic { id iid title webUrl state }
                ... on WorkItem { id iid title webUrl }
              }
            }
          }
        }
      }
    `;

    if (fetchAll) {
      const result = await this.fetchAllPages(query, variables, 'currentUser.todos', {
        maxItems: first,
        pageSize: this.config.maxPageSize,
        userConfig,
        after: params.after,
      });
      return warnings.length > 0 ? { ...result, _warning: warnings.join('; ') } : result;
    }

    const result = await this.query<any>(query, variables, userConfig);
    const connection = result?.currentUser?.todos;
    if (!connection) {
      throw new Error('currentUser.todos returned no data — check that the configured token belongs to a real user.');
    }
    return warnings.length > 0 ? { ...connection, _warning: warnings.join('; ') } : connection;
  }

  /**
   * Mark a single todo as done. Accepts either a bare numeric ID or a full
   * gid:// URL. Requires write capability.
   */
  async markTodoDone(
    todoId: string,
    userConfig?: UserConfig
  ): Promise<{ todo: { id: string; state: string } | null; errors: string[] }> {
    const gid = todoId.startsWith('gid://') ? todoId : `gid://gitlab/Todo/${todoId}`;
    const mutation = `
      mutation TodoMarkDone($input: TodoMarkDoneInput!) {
        todoMarkDone(input: $input) {
          todo { id state }
          errors
        }
      }
    `;
    const result = await this.query<{ todoMarkDone: { todo: any; errors: string[] } }>(
      mutation,
      { input: { id: gid } },
      userConfig,
      true
    );
    if (result.todoMarkDone.errors && result.todoMarkDone.errors.length > 0) {
      throw new Error(`todoMarkDone failed: ${result.todoMarkDone.errors.join('; ')}`);
    }
    return result.todoMarkDone;
  }

  /**
   * Mark the authenticated user's pending todos as done. Defaults to "every
   * pending todo" but accepts optional scoping filters that match
   * `TodosMarkAllDoneInput`: targetId, authorIds, groupPath, projectPath,
   * action, type. Paths are resolved to node GIDs before the mutation runs.
   * Returns the actual updated todos (id + state) — the schema does not
   * expose an updatedIds field on the payload.
   */
  async markAllTodosDone(
    params: {
      targetId?: string;
      authorIds?: string[];
      groupPath?: string;
      projectPath?: string;
      action?: string;
      type?: string;
    } = {},
    userConfig?: UserConfig
  ): Promise<{ todos: Array<{ id: string; state: string }>; errors: string[] }> {
    const input: Record<string, any> = {};
    if (params.targetId) {
      input.targetId = params.targetId;
    }
    if (params.authorIds && params.authorIds.length > 0) {
      input.authorId = params.authorIds.map(id =>
        id.startsWith('gid://') ? id : `gid://gitlab/User/${id}`
      );
    }
    if (params.groupPath) {
      const gid = await this.resolveGroupGid(params.groupPath.trim(), userConfig);
      if (!gid) throw new Error(`group not found: ${params.groupPath}`);
      input.groupId = gid;
    }
    if (params.projectPath) {
      const gid = await this.resolveProjectGid(params.projectPath.trim(), userConfig);
      if (!gid) throw new Error(`project not found: ${params.projectPath}`);
      input.projectId = gid;
    }
    if (params.action) input.action = [params.action.toUpperCase()];
    if (params.type) input.type = [params.type];

    const mutation = `
      mutation TodosMarkAllDone($input: TodosMarkAllDoneInput!) {
        todosMarkAllDone(input: $input) {
          todos { id state }
          errors
        }
      }
    `;
    const result = await this.query<{ todosMarkAllDone: { todos: Array<{ id: string; state: string }>; errors: string[] } }>(
      mutation,
      { input },
      userConfig,
      true
    );
    if (result.todosMarkAllDone.errors && result.todosMarkAllDone.errors.length > 0) {
      throw new Error(`todosMarkAllDone failed: ${result.todosMarkAllDone.errors.join('; ')}`);
    }
    return result.todosMarkAllDone;
  }

  /**
   * Restore a single previously-done todo back to pending. Accepts either a
   * bare numeric ID or a full gid:// URL. Requires write capability.
   */
  async restoreTodo(
    todoId: string,
    userConfig?: UserConfig
  ): Promise<{ todo: { id: string; state: string } | null; errors: string[] }> {
    const gid = todoId.startsWith('gid://') ? todoId : `gid://gitlab/Todo/${todoId}`;
    const mutation = `
      mutation TodoRestore($input: TodoRestoreInput!) {
        todoRestore(input: $input) {
          todo { id state }
          errors
        }
      }
    `;
    const result = await this.query<{ todoRestore: { todo: any; errors: string[] } }>(
      mutation,
      { input: { id: gid } },
      userConfig,
      true
    );
    if (result.todoRestore.errors && result.todoRestore.errors.length > 0) {
      throw new Error(`todoRestore failed: ${result.todoRestore.errors.join('; ')}`);
    }
    return result.todoRestore;
  }

  /**
   * Resolve the GitLab base URL and access token for a REST call, honoring
   * per-request user credentials and falling back to the configured env token.
   */
  private resolveRestAuth(userConfig?: UserConfig, requiresWrite = false): { baseUrl: string; token: string } {
    if (userConfig) {
      return {
        baseUrl: this.effectiveBaseUrl(userConfig),
        token: userConfig.accessToken,
      };
    }
    if (requiresWrite) {
      if (this.config.token) {
        return { baseUrl: this.config.gitlabUrl, token: this.config.token };
      }
      throw new Error(
        'Write operation requires a user token. Provide one via Authorization: Bearer ' +
        '(HTTP) or userCredentials (stdio), or configure GITLAB_TOKEN.'
      );
    }
    const fallbackToken = this.config.token || this.config.readToken;
    if (fallbackToken) {
      return { baseUrl: this.config.gitlabUrl, token: fallbackToken };
    }
    throw new Error(
      'This operation requires authentication. Configure GITLAB_TOKEN, ' +
      'GITLAB_READ_TOKEN, or pass per-call user credentials.'
    );
  }

  /**
   * Perform a GitLab REST API v4 request. Used for endpoints not exposed via GraphQL
   * (e.g., broadcast messages).
   */
  private async restRequest<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options: {
      body?: any; query?: Record<string, any>; userConfig?: UserConfig; requiresWrite?: boolean;
      onHeaders?: (headers: Headers) => void;
    } = {}
  ): Promise<T> {
    const { baseUrl, token } = this.resolveRestAuth(options.userConfig, options.requiresWrite);
    const root = new URL(baseUrl);
    root.pathname = root.pathname.replace(/\/+$/, '') + '/api/v4';
    root.search = root.hash = '';
    const url = new URL(root.href + path);
    // Defense in depth: the URL constructor normalizes any ".." segments, so a
    // path that tried to traverse above /api/v4 would resolve elsewhere. Reject
    // anything that no longer sits under the API root before we issue the request.
    if (url.pathname !== root.pathname && !url.pathname.startsWith(root.pathname + '/')) {
      throw new Error(`Refusing REST request that escapes /api/v4: ${path}`);
    }
    if (options.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }

    const timeoutMs = this.config.defaultTimeout || 30000;

    return this.executeWithRetry(async () => {
      const response = await this.gatedFetch(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      }, timeoutMs);

      if (!response.ok) {
        const statusCode = response.status;
        let message = `${response.statusText}`;
        try {
          const errBody: any = await response.json();
          message = errBody?.message || errBody?.error || JSON.stringify(errBody);
        } catch {
          // non-JSON body
        }
        const retryable = RETRY_CONFIG.retryableStatusCodes.includes(statusCode);
        throw new GitLabAPIError(`GitLab REST ${method} ${path} failed (${statusCode}): ${message}`, {
          code: statusCode === 401 ? 'AUTH_FAILED' : statusCode === 403 ? 'FORBIDDEN' : statusCode === 429 ? 'RATE_LIMITED' : 'HTTP_ERROR',
          statusCode,
          isRetryable: retryable,
          isRateLimited: statusCode === 429,
          retryAfter: retryAfterSeconds(response.headers.get('retry-after')),
        });
      }

      options.onHeaders?.(response.headers);
      if (response.status === 204) return undefined as unknown as T;
      const text = await response.text();
      return (text ? JSON.parse(text) : undefined) as T;
    }, `REST ${method} ${path}`, method === 'GET');
  }

  /**
   * Validate a REST path supplied by an MCP tool caller. Must be an absolute
   * `/api/v4` sub-path; we reject schemes, query strings, and `..` segments
   * so the caller can't escape the configured GitLab base URL.
   */
  private validateRestPath(path: string): string {
    const trimmed = path.trim();
    if (!trimmed.startsWith('/')) {
      throw new Error(`REST path must start with "/" (got: ${trimmed})`);
    }
    if (trimmed.includes('://')) {
      throw new Error('REST path must be a path under /api/v4, not a full URL');
    }
    if (trimmed.includes('?')) {
      throw new Error('REST path must not include a query string — use the query parameter instead');
    }
    if (trimmed.split('/').some(seg => seg === '..')) {
      throw new Error('REST path must not contain ".." segments');
    }
    return trimmed;
  }

  /**
   * Execute an arbitrary `GET /api/v4` request. Open-ended escape hatch for
   * REST endpoints not covered by a dedicated tool. Reads only — uses the
   * standard read-or-write token resolution (per-call > GITLAB_TOKEN >
   * GITLAB_READ_TOKEN).
   */
  async executeRestRead<T = any>(
    path: string,
    query?: Record<string, any>,
    userConfig?: UserConfig,
  ): Promise<T> {
    this.assertEscapeHatchAllowed(userConfig);
    return this.restRequest<T>('GET', this.validateRestPath(path), { query, userConfig });
  }

  /**
   * Execute an arbitrary write request (`POST` / `PUT` / `PATCH` / `DELETE`)
   * against `/api/v4`. Open-ended escape hatch for write endpoints not
   * covered by a dedicated tool. Requires write capability — the four-step
   * token resolution rejects GITLAB_READ_TOKEN-only setups.
   */
  async executeRestWrite<T = any>(
    method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    options: { body?: any; query?: Record<string, any> } = {},
    userConfig?: UserConfig,
  ): Promise<T> {
    this.assertEscapeHatchAllowed(userConfig);
    return this.restRequest<T>(method, this.validateRestPath(path), {
      body: options.body,
      query: options.query,
      userConfig,
      requiresWrite: true,
    });
  }

  async listBroadcastMessages(page = 1, perPage = 20, userConfig?: UserConfig): Promise<any> {
    return this.restRequest('GET', '/broadcast_messages', {
      query: { page, per_page: Math.min(perPage, this.config.maxPageSize) },
      userConfig,
    });
  }

  async getBroadcastMessage(id: number, userConfig?: UserConfig): Promise<any> {
    return this.restRequest('GET', `/broadcast_messages/${id}`, { userConfig });
  }

  async createBroadcastMessage(input: {
    message: string;
    starts_at?: string;
    ends_at?: string;
    color?: string;
    font?: string;
    target_access_levels?: number[];
    target_path?: string;
    broadcast_type?: 'banner' | 'notification';
    dismissable?: boolean;
    theme?: string;
  }, userConfig?: UserConfig): Promise<any> {
    return this.restRequest('POST', '/broadcast_messages', { body: input, userConfig, requiresWrite: true });
  }

  async updateBroadcastMessage(id: number, input: {
    message?: string;
    starts_at?: string;
    ends_at?: string;
    color?: string;
    font?: string;
    target_access_levels?: number[];
    target_path?: string;
    broadcast_type?: 'banner' | 'notification';
    dismissable?: boolean;
    theme?: string;
  }, userConfig?: UserConfig): Promise<any> {
    return this.restRequest('PUT', `/broadcast_messages/${id}`, { body: input, userConfig, requiresWrite: true });
  }

  async deleteBroadcastMessage(id: number, userConfig?: UserConfig): Promise<any> {
    return this.restRequest('DELETE', `/broadcast_messages/${id}`, { userConfig, requiresWrite: true });
  }

  async listMyEvents(
    params: {
      action?: string;
      target_type?: string;
      before?: string;
      after?: string;
      scope?: 'all';
      sort?: 'asc' | 'desc';
      page?: number;
      per_page?: number;
    },
    userConfig?: UserConfig
  ): Promise<any> {
    return this.restRequest('GET', '/events', {
      query: {
        action: params.action,
        target_type: params.target_type,
        before: params.before,
        after: params.after,
        scope: params.scope,
        sort: params.sort,
        page: params.page ?? 1,
        per_page: Math.min(params.per_page ?? 20, this.config.maxPageSize),
      },
      userConfig,
    });
  }

  async listUserEvents(
    userIdOrUsername: string | number,
    params: {
      action?: string;
      target_type?: string;
      before?: string;
      after?: string;
      sort?: 'asc' | 'desc';
      page?: number;
      per_page?: number;
    },
    userConfig?: UserConfig
  ): Promise<any> {
    return this.restRequest('GET', `/users/${encodeURIComponent(String(userIdOrUsername))}/events`, {
      query: {
        action: params.action,
        target_type: params.target_type,
        before: params.before,
        after: params.after,
        sort: params.sort,
        page: params.page ?? 1,
        per_page: Math.min(params.per_page ?? 20, this.config.maxPageSize),
      },
      userConfig,
    });
  }

  async listProjectEvents(
    projectIdOrPath: string | number,
    params: {
      action?: string;
      target_type?: string;
      before?: string;
      after?: string;
      sort?: 'asc' | 'desc';
      page?: number;
      per_page?: number;
    },
    userConfig?: UserConfig
  ): Promise<any> {
    return this.restRequest('GET', `/projects/${encodeURIComponent(String(projectIdOrPath))}/events`, {
      query: {
        action: params.action,
        target_type: params.target_type,
        before: params.before,
        after: params.after,
        sort: params.sort,
        page: params.page ?? 1,
        per_page: Math.min(params.per_page ?? 20, this.config.maxPageSize),
      },
      userConfig,
    });
  }

  async getIssueRelatedMergeRequests(
    projectPath: string,
    iid: string,
    userConfig?: UserConfig,
  ): Promise<any[]> {
    const encodedPath = encodeURIComponent(projectPath);
    return this.restRequest('GET', `/projects/${encodedPath}/issues/${encodeURIComponent(iid)}/related_merge_requests`, {
      userConfig,
    });
  }

  async getIssueClosedBy(
    projectPath: string,
    iid: string,
    userConfig?: UserConfig,
  ): Promise<any[]> {
    const encodedPath = encodeURIComponent(projectPath);
    return this.restRequest('GET', `/projects/${encodedPath}/issues/${encodeURIComponent(iid)}/closed_by`, {
      userConfig,
    });
  }

  async getIssueLinks(
    projectPath: string,
    iid: string,
    userConfig?: UserConfig,
  ): Promise<any[]> {
    const encodedPath = encodeURIComponent(projectPath);
    return this.restRequest('GET', `/projects/${encodedPath}/issues/${encodeURIComponent(iid)}/links`, {
      userConfig,
    });
  }

  async getMergeRequestClosesIssues(
    projectPath: string,
    iid: string,
    userConfig?: UserConfig,
  ): Promise<any[]> {
    const encodedPath = encodeURIComponent(projectPath);
    return this.restRequest('GET', `/projects/${encodedPath}/merge_requests/${encodeURIComponent(iid)}/closes_issues`, {
      userConfig,
    });
  }

  private async repositoryPage(
    path: string,
    params: { page: number; perPage: number },
    query: Record<string, string | undefined>,
    userConfig?: UserConfig,
  ) {
    const page = params.page;
    const perPage = Math.min(params.perPage, this.config.maxPageSize);
    let next: string | null = null;
    const rows = await this.restRequest<unknown[]>('GET', path, {
      query: { ...query, page, per_page: perPage }, userConfig,
      onHeaders: headers => { next = headers.get('x-next-page'); },
    });
    if (!Array.isArray(rows) || rows.length > perPage) throw new Error('Unexpected GitLab repository page');
    // Some proxies strip pagination headers. A full page then warrants one more read.
    const nextPage = next === null ? (rows.length === perPage ? page + 1 : null) : (next ? Number(next) : null);
    if (nextPage !== null && nextPage !== page + 1) throw new Error('Invalid GitLab X-Next-Page header');
    return { rows, page, perPage, nextPage };
  }

  async searchCode(params: {
    projectPath: string; searchTerm: string; ref?: string; page: number; perPage: number;
  }, userConfig?: UserConfig) {
    return this.repositoryPage('/projects/' + encodeURIComponent(params.projectPath) + '/search', params,
      { scope: 'blobs', search: params.searchTerm, ref: params.ref }, userConfig);
  }

  async listRepositoryCommits(params: {
    projectPath: string; ref?: string; path?: string; page: number; perPage: number;
  }, userConfig?: UserConfig) {
    return this.repositoryPage('/projects/' + encodeURIComponent(params.projectPath) + '/repository/commits', params,
      { ref_name: params.ref, path: params.path }, userConfig);
  }

  async getRepositoryFile(projectPath: string, filePath: string, ref: string, userConfig?: UserConfig) {
    const path = '/projects/' + encodeURIComponent(projectPath) + '/repository/files/' + encodeURIComponent(filePath);
    const file = await this.restRequest<unknown>('GET', path, { query: { ref }, userConfig });
    return { file, baseUrl: this.effectiveBaseUrl(userConfig) };
  }

  async searchNotes(
    params: {
      search: string;
      scope: 'global' | 'project' | 'group';
      projectPath?: string;
      groupPath?: string;
      perPage?: number;
      page?: number;
    },
    userConfig?: UserConfig,
  ): Promise<any[]> {
    const perPage = Math.min(params.perPage ?? 20, this.config.maxPageSize);
    const query = { scope: 'notes', search: params.search, per_page: perPage, page: params.page ?? 1 };
    let path: string;
    if (params.scope === 'project') {
      if (!params.projectPath) throw new Error('searchNotes scope=project requires projectPath');
      path = `/projects/${encodeURIComponent(params.projectPath)}/search`;
    } else if (params.scope === 'group') {
      if (!params.groupPath) throw new Error('searchNotes scope=group requires groupPath');
      path = `/groups/${encodeURIComponent(params.groupPath)}/search`;
    } else {
      path = '/search';
    }
    return this.restRequest('GET', path, { query, userConfig });
  }

  async listGroupProjectsForAnalytics(
    fullPath: string,
    opts: { includeSubgroups?: boolean; maxItems?: number } = {},
    userConfig?: UserConfig,
  ): Promise<PaginatedResult<{ id: string; fullPath: string }>> {
    const query = gql`
      query groupProjectsForAnalytics($fullPath: ID!, $includeSubgroups: Boolean!, $first: Int!, $after: String) {
        group(fullPath: $fullPath) {
          projects(includeSubgroups: $includeSubgroups, first: $first, after: $after) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes { id fullPath }
          }
        }
      }
    `;
    return this.fetchAllPages(
      query,
      { fullPath, includeSubgroups: opts.includeSubgroups ?? true },
      'group.projects',
      { maxItems: opts.maxItems ?? 500, pageSize: this.config.maxPageSize, userConfig },
    );
  }

  async listOpenMergeRequestsForReviewQueue(
    scope: { type: 'group' | 'project'; fullPath: string },
    opts: { maxItems?: number } = {},
    userConfig?: UserConfig,
  ): Promise<PaginatedResult<any>> {
    const maxItems = opts.maxItems ?? 1000;
    const groupQuery = gql`
      query reviewQueueGroup($fullPath: ID!, $first: Int!, $after: String) {
        group(fullPath: $fullPath) {
          mergeRequests(state: opened, sort: UPDATED_ASC, first: $first, after: $after) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes {
              iid
              title
              webUrl
              draft
              createdAt
              updatedAt
              author { username }
              reviewers { nodes { username } }
              project { fullPath }
            }
          }
        }
      }
    `;
    const projectQuery = gql`
      query reviewQueueProject($fullPath: ID!, $first: Int!, $after: String) {
        project(fullPath: $fullPath) {
          fullPath
          mergeRequests(state: opened, sort: UPDATED_ASC, first: $first, after: $after) {
            pageInfo { hasNextPage hasPreviousPage startCursor endCursor }
            nodes {
              iid
              title
              webUrl
              draft
              createdAt
              updatedAt
              author { username }
              reviewers { nodes { username } }
            }
          }
        }
      }
    `;
    if (scope.type === 'group') {
      return this.fetchAllPages(
        groupQuery,
        { fullPath: scope.fullPath },
        'group.mergeRequests',
        { maxItems, pageSize: this.config.maxPageSize, userConfig },
      );
    }
    return this.fetchAllPages(
      projectQuery,
      { fullPath: scope.fullPath },
      'project.mergeRequests',
      { maxItems, pageSize: this.config.maxPageSize, userConfig },
    );
  }
}
