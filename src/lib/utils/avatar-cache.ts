/**
 * Global cache for resolved avatar URLs (blob URLs for Jira-hosted images)
 * Prevents re-fetching the same avatar multiple times
 */

import { fetchImageWithAuth } from '../stores/connection.svelte';

// Global cache: original URL -> displayable URL
const avatarCache = new Map<string, string>();

// Pending requests to avoid duplicate fetches
const pendingRequests = new Map<string, Promise<string | null>>();

/**
 * Get a displayable avatar URL from cache, fetching with auth where required
 */
export async function getAvatarUrl(originalUrl: string): Promise<string | null> {
  // Check cache first
  const cached = avatarCache.get(originalUrl);
  if (cached) {
    return cached;
  }

  // Check if there's already a pending request for this URL
  const pending = pendingRequests.get(originalUrl);
  if (pending) {
    return pending;
  }

  // Create new request
  const request = fetchImageWithAuth(originalUrl).then((blobUrl) => {
    pendingRequests.delete(originalUrl);
    if (blobUrl) {
      avatarCache.set(originalUrl, blobUrl);
    }
    return blobUrl;
  });

  pendingRequests.set(originalUrl, request);
  return request;
}

/**
 * Clear the avatar cache (e.g., on disconnect)
 */
export function clearAvatarCache(): void {
  // Revoke all blob URLs to free memory (third-party images are cached as plain URLs)
  for (const url of avatarCache.values()) {
    if (url.startsWith('blob:')) {
      URL.revokeObjectURL(url);
    }
  }
  avatarCache.clear();
  pendingRequests.clear();
}

/**
 * Check if URL is cached
 */
export function isAvatarCached(originalUrl: string): boolean {
  return avatarCache.has(originalUrl);
}

/**
 * Get cached URL synchronously (returns null if not cached)
 */
export function getCachedAvatarUrl(originalUrl: string): string | null {
  return avatarCache.get(originalUrl) ?? null;
}
