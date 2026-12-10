import type { VercelRequest, VercelResponse } from '@vercel/node';

/**
 * Vercel Serverless Proxy for JIRA Images (avatars, icons, etc.)
 *
 * Required query parameter: url (the image URL to fetch)
 * Authorization header is forwarded to authenticate with JIRA.
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const imageUrl = req.query.url as string;

  if (!imageUrl) {
    return res.status(400).json({
      error: 'Missing url parameter',
      message: 'Please provide the image URL as a query parameter'
    });
  }

  // Validate URL format (http/https only)
  let protocol: string;
  try {
    protocol = new URL(imageUrl).protocol;
  } catch {
    protocol = '';
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    return res.status(400).json({
      error: 'Invalid URL',
      message: 'The provided URL is not valid'
    });
  }

  // Set CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Accept');

  // Handle preflight
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Build headers for JIRA request
  const headers: Record<string, string> = {
    Accept: 'image/*,*/*'
  };

  // Forward Authorization header
  if (req.headers.authorization) {
    headers['Authorization'] = req.headers.authorization;
  }

  try {
    const response = await fetch(imageUrl, { headers });

    if (!response.ok) {
      return res.status(response.status).send('Image not found');
    }

    // Only pass images through; never serve other content from the app's origin
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().startsWith('image/')) {
      return res.status(415).json({ error: 'Not an image' });
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Prevents scripts in SVGs from running if the URL is opened directly
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");

    // Cache for 1 hour (in the browser only: the image was fetched with credentials)
    res.setHeader('Cache-Control', 'private, max-age=3600');

    // Send the image
    const buffer = await response.arrayBuffer();
    res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('[Image Proxy] Error:', error);
    res.status(500).json({
      error: 'Image proxy error',
      message: error instanceof Error ? error.message : 'Unknown error'
    });
  }
}
