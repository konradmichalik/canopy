/**
 * JIRA API Client
 * Factory pattern for Cloud and Server/Data Center clients
 *
 * Supports both Browser (via proxy) and Tauri (direct connection) modes.
 */

import type {
  JiraConnectionConfig,
  JiraSearchResponse,
  JiraUser,
  JiraIssue,
  JiraIssueWithChangelog,
  JiraFieldsResponse
} from '../types';
import { logger } from '../utils/logger';
import { isTauri } from '../utils/storage';

// Cached platform fetch - initialized once on first use
let platformFetch: typeof fetch | null = null;

async function getPlatformFetch(): Promise<typeof fetch> {
  if (!platformFetch) {
    platformFetch = isTauri() ? (await import('@tauri-apps/plugin-http')).fetch : fetch;
  }
  return platformFetch;
}

// Fields to request for issue queries
export const DEFAULT_FIELDS = [
  'summary',
  'status',
  'issuetype',
  'priority',
  'assignee',
  'reporter',
  'created',
  'updated',
  'duedate',
  'parent',
  'subtasks',
  'issuelinks',
  'project',
  'resolution',
  'resolutiondate',
  'progress',
  'aggregateprogress',
  'labels',
  'components',
  'comment',
  'sprint' // For sprint grouping (Cloud uses 'sprint', Server may need custom field discovery)
];

export interface JiraClientOptions {
  config: JiraConnectionConfig;
  epicLinkFieldId?: string; // For Server: customfield_XXXXX
  sprintFieldId?: string; // For sprint grouping: customfield_XXXXX
}

export interface SearchOptions {
  jql: string;
  startAt?: number;
  maxResults?: number;
  fields?: string[];
  nextPageToken?: string; // For Cloud pagination
}

export interface FetchBatchResult {
  issues: JiraIssue[];
  total?: number; // Undefined on Cloud (use getIssueCount() when needed)
  hasMore: boolean;
  nextPageToken?: string; // Cloud pagination
  nextStartAt?: number; // Server pagination
}

export abstract class JiraClient {
  protected config: JiraConnectionConfig;
  protected epicLinkFieldId?: string;
  protected sprintFieldId?: string;

  constructor(options: JiraClientOptions) {
    this.config = options.config;
    this.epicLinkFieldId = options.epicLinkFieldId;
    this.sprintFieldId = options.sprintFieldId;
  }

  protected get baseUrl(): string {
    // In Tauri (desktop), connect directly to Jira (no CORS restrictions)
    // In Browser, use proxy URL if configured
    if (isTauri()) {
      return this.config.baseUrl;
    }
    return this.config.proxyUrl || this.config.baseUrl;
  }

  protected abstract get apiPath(): string;
  protected abstract getAuthHeader(): string;

  protected async request<T>(method: string, endpoint: string, body?: unknown): Promise<T> {
    const url = `${this.baseUrl}${this.apiPath}${endpoint}`;
    const timer = logger.time(`${method} ${endpoint}`);

    const headers: HeadersInit = {
      Authorization: this.getAuthHeader(),
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Atlassian-Token': 'no-check' // Bypass XSRF check for API requests
    };

    // When using a proxy (browser mode only), send the actual JIRA URL as a header
    // This allows the proxy to forward requests to the correct instance
    if (this.config.proxyUrl && !isTauri()) {
      headers['X-Jira-Base-Url'] = this.config.baseUrl;
    }

    logger.apiRequest(method, endpoint, body ? { body } : undefined);
    logger.debug(`Request URL: ${url}`);

    // Create abort controller for timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000); // 30 second timeout

    try {
      // Use Tauri's fetch in desktop mode (bypasses CORS), browser fetch otherwise
      const platformFetch = await getPlatformFetch();
      const response = await platformFetch(url, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal
      });

      clearTimeout(timeoutId);

      const duration = timer();

      // Get response text first, then try to parse as JSON
      const responseText = await response.text();
      let data: unknown;

      try {
        data = JSON.parse(responseText);
      } catch {
        // Response is not JSON
        data = { rawResponse: responseText };
      }

      if (!response.ok) {
        let errorMessage = 'API request failed';

        if (typeof data === 'object' && data !== null) {
          const record = data as Record<string, unknown>;
          if (record.errorMessages) {
            errorMessage = (record.errorMessages as string[]).join(', ');
          } else if (typeof record.rawResponse === 'string') {
            // Response is not JSON (e.g. HTML error page) — use a friendly status message
            errorMessage = getHttpErrorMessage(response.status);
          }
        }

        logger.apiError(method, endpoint, { status: response.status, data });
        throw new JiraApiError(errorMessage, response.status, data);
      }

      logger.apiResponse(method, endpoint, response.status, duration, {
        dataKeys: typeof data === 'object' && data !== null ? Object.keys(data) : []
      });

      return data as T;
    } catch (error) {
      clearTimeout(timeoutId);

      if (error instanceof JiraApiError) {
        throw error;
      }

      // Handle abort/timeout
      if (error instanceof Error && error.name === 'AbortError') {
        logger.apiError(method, endpoint, 'Request timed out');
        throw new JiraApiError('Request timed out after 30 seconds', 0, error);
      }

      logger.apiError(method, endpoint, error);
      throw new JiraApiError(error instanceof Error ? error.message : 'Network error', 0, error);
    }
  }

  /**
   * Get current authenticated user
   */
  abstract getCurrentUser(): Promise<JiraUser>;

  /**
   * Search issues with JQL
   * Note: JIRA Cloud now uses /search/jql endpoint with nextPageToken pagination
   */
  async searchIssues(options: SearchOptions): Promise<JiraSearchResponse> {
    const { jql, startAt = 0, maxResults = 100, fields = DEFAULT_FIELDS, nextPageToken } = options;

    // Include discovered custom fields (Epic Link, Sprint)
    const allFields = [...fields];
    if (this.epicLinkFieldId && !allFields.includes(this.epicLinkFieldId)) {
      allFields.push(this.epicLinkFieldId);
    }
    if (this.sprintFieldId && !allFields.includes(this.sprintFieldId)) {
      allFields.push(this.sprintFieldId);
    }

    if (this.config.instanceType === 'cloud') {
      // New Cloud API format
      const body: Record<string, unknown> = {
        jql,
        maxResults,
        fields: allFields
      };

      if (nextPageToken) {
        body.nextPageToken = nextPageToken;
      }

      return this.request<JiraSearchResponse>('POST', '/search/jql', body);
    } else {
      // Server API (old format with startAt)
      return this.request<JiraSearchResponse>('POST', '/search', {
        jql,
        startAt,
        maxResults,
        fields: allFields
      });
    }
  }

  /**
   * Fetch all issues matching JQL (handles pagination)
   */
  async fetchAllIssues(jql: string, fields?: string[]): Promise<JiraIssue[]> {
    const allIssues: JiraIssue[] = [];
    const maxResults = 100;

    logger.info(`Fetching all issues for JQL: ${jql}`);

    if (this.config.instanceType === 'cloud') {
      // Cloud: Use nextPageToken pagination
      let nextPageToken: string | undefined;

      do {
        const response = await this.searchIssues({
          jql,
          maxResults,
          fields,
          nextPageToken
        });

        allIssues.push(...response.issues);
        nextPageToken = response.nextPageToken;

        logger.debug(`Fetched ${allIssues.length} issues so far...`);
      } while (nextPageToken);
    } else {
      // Server: Use startAt pagination
      let startAt = 0;
      let total = 0;

      do {
        const response = await this.searchIssues({
          jql,
          startAt,
          maxResults,
          fields
        });

        allIssues.push(...response.issues);
        total = response.total ?? 0;
        startAt += response.issues.length;

        logger.debug(`Fetched ${allIssues.length}/${total} issues`);

        // Guard against an endless loop if the server returns an empty page
        if (response.issues.length === 0) break;
      } while (allIssues.length < total);
    }

    logger.info(`Fetched ${allIssues.length} issues total`);
    return allIssues;
  }

  /**
   * Get total issue count for a JQL query (without fetching issues)
   */
  async getIssueCount(jql: string): Promise<number> {
    if (this.config.instanceType === 'cloud') {
      // Cloud's /search/jql endpoint rejects maxResults: 0 and no longer
      // returns a reliable total — use the dedicated count endpoint instead
      const response = await this.request<{ count: number }>('POST', '/search/approximate-count', {
        jql
      });
      return response.count;
    }

    // Server/DC: maxResults: 0 returns total without fetching issues
    const response = await this.searchIssues({
      jql,
      maxResults: 0,
      fields: ['key']
    });
    return response.total ?? 0;
  }

  /**
   * Fetch a batch of issues with pagination support
   * Unlike fetchAllIssues, this returns after one batch with pagination info
   */
  async fetchIssuesBatch(
    jql: string,
    options: {
      maxResults?: number;
      startAt?: number;
      nextPageToken?: string;
      fields?: string[];
    } = {}
  ): Promise<FetchBatchResult> {
    const { maxResults = 500, startAt = 0, nextPageToken, fields } = options;

    const response = await this.searchIssues({
      jql,
      maxResults,
      startAt,
      nextPageToken,
      fields
    });

    if (this.config.instanceType === 'cloud') {
      return {
        issues: response.issues,
        total: response.total,
        hasMore: !!response.nextPageToken,
        nextPageToken: response.nextPageToken
      };
    } else {
      // Server: calculate if more pages exist
      const loadedSoFar = startAt + response.issues.length;
      const total = response.total ?? loadedSoFar;
      return {
        issues: response.issues,
        total,
        hasMore: loadedSoFar < total,
        nextStartAt: loadedSoFar
      };
    }
  }

  /**
   * Get available fields (for finding Epic Link field)
   */
  async getFields(): Promise<JiraFieldsResponse[]> {
    return this.request<JiraFieldsResponse[]>('GET', '/field');
  }

  /**
   * Find the Epic Link field ID (Server/DC only)
   * Pass already fetched fields to avoid a second request.
   */
  async findEpicLinkFieldId(knownFields?: JiraFieldsResponse[]): Promise<string | null> {
    try {
      const fields = knownFields ?? (await this.getFields());
      const epicLinkField = fields.find(
        (f) =>
          f.name === 'Epic Link' || f.schema?.custom === 'com.pyxis.greenhopper.jira:gh-epic-link'
      );
      return epicLinkField?.id || null;
    } catch {
      logger.warn('Could not find Epic Link field');
      return null;
    }
  }

  /**
   * Find the Sprint field ID
   * Pass already fetched fields to avoid a second request.
   */
  async findSprintFieldId(knownFields?: JiraFieldsResponse[]): Promise<string | null> {
    try {
      const fields = knownFields ?? (await this.getFields());
      const sprintField = fields.find(
        (f) =>
          f.name === 'Sprint' ||
          f.name === 'Sprints' ||
          f.schema?.custom === 'com.pyxis.greenhopper.jira:gh-sprint'
      );
      if (sprintField) {
        logger.info(`Found Sprint field: ${sprintField.id} (${sprintField.name})`);
      }
      return sprintField?.id || null;
    } catch {
      logger.warn('Could not find Sprint field');
      return null;
    }
  }

  /**
   * Get a single issue by key
   */
  async getIssue(issueKey: string, fields?: string[]): Promise<JiraIssue> {
    const allFields = fields || DEFAULT_FIELDS;
    const fieldsParam = allFields.join(',');
    return this.request<JiraIssue>(
      'GET',
      `/issue/${encodeURIComponent(issueKey)}?fields=${fieldsParam}`
    );
  }

  /**
   * Get a single issue with changelog (for change tracking author detection)
   * Returns minimal fields plus the changelog for checking who made the last change
   */
  async getIssueWithChangelog(issueKey: string): Promise<JiraIssueWithChangelog> {
    const result = await this.request<JiraIssueWithChangelog>(
      'GET',
      `/issue/${encodeURIComponent(issueKey)}?expand=changelog&fields=key,summary`
    );

    // Debug: Log raw changelog data
    logger.debug(`Changelog for ${issueKey}:`, {
      hasChangelog: !!result.changelog,
      maxResults: result.changelog?.maxResults,
      total: result.changelog?.total,
      historiesCount: result.changelog?.histories?.length
    });

    return result;
  }

  /**
   * Test connection by fetching current user
   */
  async testConnection(): Promise<{ success: boolean; user?: JiraUser; error?: string }> {
    try {
      logger.connection(`Testing connection to ${this.config.baseUrl}`);
      const user = await this.getCurrentUser();
      logger.connectionSuccess(`Connected as ${user.displayName}`);
      return { success: true, user };
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Connection failed';
      logger.error('Connection test failed', error);
      return { success: false, error: message };
    }
  }

  /**
   * Build URL to view issue in JIRA
   */
  getIssueUrl(issueKey: string): string {
    return `${this.config.baseUrl}/browse/${issueKey}`;
  }

  /**
   * Fetch an image with authentication and return as blob URL
   * Used for avatars and other images that require auth
   */
  async fetchImageAsBlob(imageUrl: string): Promise<string | null> {
    try {
      let fetchUrl = imageUrl;

      // In Tauri (desktop), fetch directly from Jira
      // In Browser, route through the image proxy endpoint if proxy is configured
      if (!isTauri() && this.config.proxyUrl) {
        // Extract base proxy URL (remove /jira suffix if present)
        // Supports both local proxy (/jira-image) and Vercel (/api/jira-image)
        const proxyBase = this.config.proxyUrl.replace(/\/(api\/)?jira\/?$/, '');
        const imageEndpoint = this.config.proxyUrl.startsWith('/api/')
          ? '/api/jira-image'
          : '/jira-image';
        fetchUrl = `${proxyBase}${imageEndpoint}?url=${encodeURIComponent(imageUrl)}`;
      }

      const platformFetch = await getPlatformFetch();
      const response = await platformFetch(fetchUrl, {
        headers: {
          Authorization: this.getAuthHeader(),
          Accept: 'image/*'
        }
      });

      if (!response.ok) {
        logger.warn(`Failed to fetch image: ${response.status}`);
        return null;
      }

      const blob = await response.blob();
      return URL.createObjectURL(blob);
    } catch (error) {
      logger.warn('Failed to fetch image', error);
      return null;
    }
  }
}

function getHttpErrorMessage(status: number): string {
  if (status === 401 || status === 403) {
    return 'Authentication failed. Please check your credentials and VPN connection.';
  }
  if (status >= 500) {
    return 'The Jira server is currently unavailable. Please try again later.';
  }
  return `Request failed with status ${status}. Please check your connection and try again.`;
}

/**
 * JIRA API Error class
 */
export class JiraApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public data?: unknown
  ) {
    super(message);
    this.name = 'JiraApiError';
  }

  isAuthError(): boolean {
    return this.status === 401 || this.status === 403;
  }

  isRateLimitError(): boolean {
    return this.status === 429;
  }

  isNotFoundError(): boolean {
    return this.status === 404;
  }
}
