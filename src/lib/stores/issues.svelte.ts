/**
 * Issues Store
 * Manages loaded issues and tree structure
 */

import type { JiraIssue, TreeNode } from '../types';
import { getClient, getEpicLinkFieldId, getConnection } from './connection.svelte';
import {
  buildHierarchy,
  toggleNode as toggleNodeInTree,
  expandAll as expandAllNodes,
  collapseAll as collapseAllNodes,
  expandToDepth,
  getExpandedKeys,
  getTreeStats
} from '../utils/hierarchy-builder';
import { applyQuickFilters, setOrderBy, hasOrderByClause } from '../utils/jql-helpers';
import { getStorageItemAsync, saveStorage, STORAGE_KEYS } from '../utils/storage';
import { logger } from '../utils/logger';
import {
  getActiveFilterConditions,
  setFiltersChangeCallback,
  setLocalFiltersChangeCallback,
  updateDynamicFilters,
  filterIssuesBySearchText,
  filterIssuesByRecency,
  filterIssuesByFlag,
  filtersState
} from './filters.svelte';
import { flagsState } from './flags.svelte';
import { getSortConfig, setSortConfigChangeCallback } from './sortConfig.svelte';
import { invalidateFlatTreeCache } from './keyboardNavigation.svelte';
import { routerState } from './router.svelte';
import { updateQueryIssueCount, getQueryById } from './jql.svelte';
import {
  detectChanges,
  filterOwnChanges,
  getUserIdentifier,
  changeTrackingState
} from './changeTracking.svelte';
import { getAutoExpandDepth } from './autoExpandDepth.svelte';

// Configuration constants for large result handling
export const LARGE_RESULT_THRESHOLD = 1000; // Show warning above this count
export const BATCH_SIZE = 500; // Issues per batch

// State container.
// rawIssues and treeNodes use $state.raw: they hold thousands of API objects that are
// never mutated in place (the tree helpers return new objects and the store reassigns),
// so deep reactivity would only add proxy and signal overhead per issue field.
class IssuesState {
  rawIssues = $state.raw<JiraIssue[]>([]);
  treeNodes = $state.raw<TreeNode[]>([]);
  isLoading = $state(false);
  error = $state<string | null>(null);
  currentJql = $state('');
  currentConnectionId = $state<string | null>(null);
  isInitialLoad = $state(true);
  lastUpdated = $state<Date | null>(null);

  // Pagination state for large result sets
  totalCount = $state(0); // Total issues matching JQL (from count check)
  loadedCount = $state(0); // Number of issues currently loaded
  isPartialLoad = $state(false); // Whether current view is partial (more available)
  isLoadingMore = $state(false); // Loading more issues (distinct from initial load)
  nextPageToken = $state<string | null>(null); // Cloud pagination
  nextStartAt = $state(0); // Server pagination
}

export const issuesState = new IssuesState();

// Unfiltered issues as returned by the API for the current JQL.
// issuesState.rawIssues holds the subset that passes the client-side filters.
let unfilteredIssues: JiraIssue[] = [];

// Track if a reload is pending (triggered while loading)
let pendingReload = false;

// Sequence number of the most recent loadIssues() call.
// A response is only applied if no newer load has been started in the meantime;
// otherwise switching queries quickly could show (and attribute) the wrong result.
let loadSeq = 0;

// Set up filter change callback
setFiltersChangeCallback(() => {
  if (issuesState.currentJql && issuesState.currentConnectionId) {
    if (issuesState.isLoading) {
      // Schedule reload after current load completes
      pendingReload = true;
    } else {
      issuesState.isInitialLoad = false;
      // Clear change tracking summary - filter changes are internal, not external changes
      changeTrackingState.currentChanges = null;
      loadIssues(issuesState.currentJql, issuesState.currentConnectionId);
    }
  }
});

// Client-side filters (search text, flag) do not change the JQL:
// re-filter the already loaded issues instead of hitting the API again.
setLocalFiltersChangeCallback(() => {
  // While a load is running, its completion applies the current local filters anyway
  if (!issuesState.currentJql || issuesState.isLoading) return;
  // Clear change tracking summary - filter changes are internal, not external changes
  changeTrackingState.currentChanges = null;
  void applyLocalFiltersAndBuildTree(unfilteredIssues);
});

// Set up sort config change callback (reloads issues with new ORDER BY)
setSortConfigChangeCallback(() => {
  if (issuesState.currentJql && issuesState.currentConnectionId && !issuesState.isLoading) {
    // Only reload if the base JQL doesn't have its own ORDER BY
    if (!hasOrderByClause(issuesState.currentJql)) {
      issuesState.isInitialLoad = false;
      // Clear change tracking summary - sort changes are internal, not external changes
      changeTrackingState.currentChanges = null;
      loadIssues(issuesState.currentJql, issuesState.currentConnectionId);
    }
  }
});

// --- Helper functions (DRY) ---

/**
 * Build effective JQL with filters and sorting applied
 */
function getEffectiveJql(baseJql: string): { jql: string; filterConditions: string[] } {
  const filterConditions = getActiveFilterConditions();
  let jql = applyQuickFilters(baseJql, filterConditions);
  if (!hasOrderByClause(baseJql)) {
    const sortConfig = getSortConfig();
    // 'dependency' is a client-side sort — don't send it as JQL ORDER BY
    if (sortConfig.field !== 'dependency') {
      jql = setOrderBy(jql, sortConfig.field, sortConfig.direction);
    }
  }
  return { jql, filterConditions };
}

/**
 * Apply local filters and rebuild tree hierarchy
 */
async function applyLocalFiltersAndBuildTree(issues: JiraIssue[]): Promise<void> {
  let filteredIssues = filterIssuesBySearchText(issues);
  filteredIssues = filterIssuesByRecency(filteredIssues);
  filteredIssues = filterIssuesByFlag(filteredIssues, flagsState.flags);
  issuesState.rawIssues = filteredIssues;

  const savedExpandedKeys = await getStorageItemAsync<string[]>(STORAGE_KEYS.EXPANDED_NODES);
  const hasSavedExpansion = savedExpandedKeys && savedExpandedKeys.length > 0;
  const expandedKeys = hasSavedExpansion ? new Set(savedExpandedKeys) : new Set<string>();

  issuesState.treeNodes = buildHierarchy(issuesState.rawIssues, {
    epicLinkFieldId: getEpicLinkFieldId(issuesState.currentConnectionId ?? undefined) || undefined,
    expandedKeys,
    sortConfig: getSortConfig()
  });

  // Apply auto-expand when no saved expansion state exists
  if (!hasSavedExpansion) {
    const depth = getAutoExpandDepth();
    if (depth !== 0) {
      issuesState.treeNodes = expandToDepth(issuesState.treeNodes, depth);
      persistExpandedKeys();
    }
  }
}

// --- Public API ---

/**
 * Pre-check issue count before loading
 * Returns { total, needsWarning } to determine if warning modal should be shown
 */
export async function preCheckIssueCount(
  jql: string,
  connectionId?: string
): Promise<{ total: number; needsWarning: boolean }> {
  const client = getClient(connectionId ?? issuesState.currentConnectionId ?? undefined);
  if (!client) {
    throw new Error('Not connected to Jira');
  }

  // Apply quick filters to get accurate count
  const filterConditions = getActiveFilterConditions();
  const effectiveJql = applyQuickFilters(jql, filterConditions);

  const total = await client.getIssueCount(effectiveJql);

  return {
    total,
    needsWarning: total > LARGE_RESULT_THRESHOLD
  };
}

export interface LoadIssuesOptions {
  loadAll?: boolean; // If true, loads all issues (ignores threshold)
  maxResults?: number; // Maximum issues to load per batch
}

/**
 * Load issues for a JQL query
 */
export async function loadIssues(
  jql: string,
  connectionId?: string,
  options: LoadIssuesOptions = {}
): Promise<boolean> {
  const { loadAll = false, maxResults = BATCH_SIZE } = options;
  const resolvedConnectionId = connectionId ?? issuesState.currentConnectionId ?? undefined;
  const client = getClient(resolvedConnectionId);

  if (!client) {
    issuesState.error = 'Not connected to Jira';
    return false;
  }

  // Track which connection this load belongs to
  issuesState.currentConnectionId = resolvedConnectionId ?? null;

  // If the JQL changed, this is a new initial load - reset pagination state
  if (issuesState.currentJql !== jql) {
    issuesState.isInitialLoad = true;
    issuesState.nextPageToken = null;
    issuesState.nextStartAt = 0;
  }

  issuesState.isLoading = true;
  issuesState.error = null;
  issuesState.currentJql = jql;

  // Capture sequence and query ID at load start. Both are local on purpose:
  // a newer load must not change which query this response belongs to.
  const seq = ++loadSeq;
  const isStale = (): boolean => seq !== loadSeq;
  const loadingQueryId = routerState.activeQueryId;

  try {
    const { jql: effectiveJql, filterConditions } = getEffectiveJql(jql);
    logger.info('Loading issues', { jql: effectiveJql, filters: filterConditions, loadAll });

    let fetchedIssues: JiraIssue[];

    if (loadAll) {
      // Load all issues (existing behavior)
      fetchedIssues = await client.fetchAllIssues(effectiveJql);
      if (isStale()) return false;
      issuesState.totalCount = fetchedIssues.length;
      issuesState.loadedCount = fetchedIssues.length;
      issuesState.isPartialLoad = false;
      issuesState.nextPageToken = null;
      issuesState.nextStartAt = 0;
    } else {
      // Load limited batch
      const result = await client.fetchIssuesBatch(effectiveJql, { maxResults });
      if (isStale()) return false;
      fetchedIssues = result.issues;
      // Cloud's search endpoint returns no total: ask the count endpoint if there are more pages
      issuesState.totalCount =
        result.total ??
        (result.hasMore ? await client.getIssueCount(effectiveJql) : result.issues.length);
      issuesState.loadedCount = result.issues.length;
      issuesState.isPartialLoad = result.hasMore;
      issuesState.nextPageToken = result.nextPageToken ?? null;
      issuesState.nextStartAt = result.nextStartAt ?? 0;
    }

    unfilteredIssues = fetchedIssues;

    // Update dynamic filters
    // On initial load: replace all filters with fresh data
    // On subsequent loads (with filters active): merge to preserve existing filter options
    updateDynamicFilters(fetchedIssues, { replace: issuesState.isInitialLoad });

    // Apply local filters and build tree
    await applyLocalFiltersAndBuildTree(fetchedIssues);
    if (isStale()) return false;

    const stats = getTreeStats(issuesState.treeNodes);
    logger.info('Issues loaded', stats);

    // Update last updated timestamp
    issuesState.lastUpdated = new Date();

    // Update cached issue count for the query that started this load
    // Use totalCount (not loadedCount) for the badge to show actual query size
    if (loadingQueryId) {
      updateQueryIssueCount(loadingQueryId, issuesState.totalCount);

      // Detect changes from checkpoint (only on initial load, full load, and when no filters are active)
      // Partial loads can't reliably detect changes since we don't have all issues
      const hasNoActiveFilters =
        filterConditions.length === 0 && !filtersState.searchText && !filtersState.recencyFilter;

      // Check if query is excluded from change tracking
      const query = getQueryById(loadingQueryId);
      const isExcludedFromTracking = query?.excludeFromChangeTracking === true;

      if (
        issuesState.isInitialLoad &&
        !issuesState.isPartialLoad &&
        hasNoActiveFilters &&
        !isExcludedFromTracking
      ) {
        const changes = detectChanges(loadingQueryId, fetchedIssues);

        // Beta: Filter out own changes if enabled
        const connInstance = resolvedConnectionId ? getConnection(resolvedConnectionId) : undefined;
        if (
          changeTrackingState.excludeOwnChanges &&
          changes.hasChanges &&
          connInstance?.currentUser
        ) {
          const currentUserId = getUserIdentifier(connInstance.currentUser);
          if (currentUserId) {
            const connClient = getClient(resolvedConnectionId);
            if (connClient) {
              // filterOwnChanges is async but we don't need to await it
              // The UI will update reactively when state changes
              void filterOwnChanges(changes, currentUserId, fetchedIssues, connClient, isStale);
            }
          }
        }
      } else if (issuesState.isInitialLoad && !hasNoActiveFilters) {
        // Clear any stale change detection when filters are active
        changeTrackingState.currentChanges = null;
      }
    }

    issuesState.isLoading = false;

    // Check if a reload was requested while loading (e.g., filters were activated)
    if (pendingReload) {
      pendingReload = false;
      issuesState.isInitialLoad = false;
      // Clear change tracking summary - pending reload is from internal changes (filters)
      changeTrackingState.currentChanges = null;
      // Use setTimeout to avoid potential recursion issues
      setTimeout(
        () => loadIssues(issuesState.currentJql, issuesState.currentConnectionId ?? undefined),
        0
      );
    }

    return true;
  } catch (err) {
    // A newer load is in charge of the state; its outcome decides what is shown
    if (isStale()) return false;
    const message = err instanceof Error ? err.message : 'Failed to load issues';
    issuesState.error = message;
    issuesState.isLoading = false;
    pendingReload = false; // Clear pending reload on error
    logger.error('Failed to load issues', err);
    return false;
  }
}

/**
 * Refresh current issues
 */
export async function refreshIssues(): Promise<boolean> {
  if (!issuesState.currentJql) {
    return false;
  }
  return loadIssues(issuesState.currentJql, issuesState.currentConnectionId ?? undefined);
}

/**
 * Load additional issues (append to existing)
 * Called when user clicks "Load more" button
 */
export async function loadMoreIssues(batchSize: number = BATCH_SIZE): Promise<boolean> {
  const client = getClient(issuesState.currentConnectionId ?? undefined);

  if (!client || !issuesState.isPartialLoad) {
    return false;
  }

  issuesState.isLoadingMore = true;
  // "Load more" belongs to the result of the current load; drop it if a new load starts
  const seq = loadSeq;

  try {
    const { jql: effectiveJql } = getEffectiveJql(issuesState.currentJql);

    const result = await client.fetchIssuesBatch(effectiveJql, {
      maxResults: batchSize,
      startAt: issuesState.nextStartAt,
      nextPageToken: issuesState.nextPageToken ?? undefined
    });

    if (seq !== loadSeq) {
      issuesState.isLoadingMore = false;
      return false;
    }

    // Update pagination state
    issuesState.loadedCount = issuesState.loadedCount + result.issues.length;
    issuesState.isPartialLoad = result.hasMore;
    issuesState.nextPageToken = result.nextPageToken ?? null;
    issuesState.nextStartAt = result.nextStartAt ?? issuesState.loadedCount;

    // Append new issues and rebuild tree
    unfilteredIssues = [...unfilteredIssues, ...result.issues];
    await applyLocalFiltersAndBuildTree(unfilteredIssues);

    logger.info(`Loaded ${result.issues.length} more issues, total: ${issuesState.loadedCount}`);

    issuesState.isLoadingMore = false;
    return true;
  } catch (err) {
    if (seq !== loadSeq) {
      issuesState.isLoadingMore = false;
      return false;
    }
    issuesState.error = err instanceof Error ? err.message : 'Failed to load more issues';
    issuesState.isLoadingMore = false;
    logger.error('Failed to load more issues', err);
    return false;
  }
}

/**
 * Load all remaining issues
 */
export async function loadAllRemainingIssues(): Promise<boolean> {
  while (issuesState.isPartialLoad) {
    const success = await loadMoreIssues();
    if (!success) return false;
  }
  return true;
}

/**
 * Toggle node expansion
 */
export function toggleNode(key: string): void {
  issuesState.treeNodes = toggleNodeInTree(issuesState.treeNodes, key);
  invalidateFlatTreeCache(); // Invalidate keyboard navigation cache
  persistExpandedKeys();
}

/**
 * Expand all nodes
 */
export function expandAll(): void {
  issuesState.treeNodes = expandAllNodes(issuesState.treeNodes);
  invalidateFlatTreeCache(); // Invalidate keyboard navigation cache
  persistExpandedKeys();
}

/**
 * Collapse all nodes
 */
export function collapseAll(): void {
  issuesState.treeNodes = collapseAllNodes(issuesState.treeNodes);
  invalidateFlatTreeCache(); // Invalidate keyboard navigation cache
  persistExpandedKeys();
}

/**
 * Reload issues with current filters
 * Called when filters change
 */
export function reloadWithFilters(): void {
  if (issuesState.currentJql && !issuesState.isLoading) {
    loadIssues(issuesState.currentJql, issuesState.currentConnectionId ?? undefined);
  }
}

/**
 * Rebuild tree with current sort config (without refetching from API)
 */
export async function rebuildTree(): Promise<void> {
  if (issuesState.rawIssues.length === 0) return;

  const savedExpandedKeys = await getStorageItemAsync<string[]>(STORAGE_KEYS.EXPANDED_NODES);
  const expandedKeys = savedExpandedKeys ? new Set(savedExpandedKeys) : new Set<string>();

  issuesState.treeNodes = buildHierarchy(issuesState.rawIssues, {
    epicLinkFieldId: getEpicLinkFieldId(issuesState.currentConnectionId ?? undefined) || undefined,
    expandedKeys,
    sortConfig: getSortConfig()
  });

  logger.info('Tree rebuilt with updated sort config');
}

/**
 * Check if current JQL has an ORDER BY clause
 */
export function hasJqlOrderBy(): boolean {
  if (!issuesState.currentJql) return false;
  return /\bORDER\s+BY\b/i.test(issuesState.currentJql);
}

/**
 * Clear all data
 */
export function clearIssues(): void {
  // Invalidate any in-flight load so its response cannot repopulate the cleared state
  loadSeq++;
  issuesState.isLoading = false;
  pendingReload = false;
  unfilteredIssues = [];
  issuesState.rawIssues = [];
  issuesState.treeNodes = [];
  issuesState.currentJql = '';
  issuesState.currentConnectionId = null;
  issuesState.error = null;
  issuesState.lastUpdated = null;
  invalidateFlatTreeCache(); // Invalidate keyboard navigation cache
}

/**
 * Get issue URL
 */
export function getIssueUrl(issueKey: string): string | null {
  const client = getClient(issuesState.currentConnectionId ?? undefined);
  return client?.getIssueUrl(issueKey) || null;
}

/**
 * Persist expanded keys to storage
 */
function persistExpandedKeys(): void {
  const keys = getExpandedKeys(issuesState.treeNodes);
  saveStorage(STORAGE_KEYS.EXPANDED_NODES, Array.from(keys));
}
