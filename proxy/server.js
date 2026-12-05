/**
 * CORS Proxy Server for JIRA API
 *
 * Usage:
 *   1. Install dependencies: npm install express cors node-fetch@2
 *   2. Set environment variable: export JIRA_BASE_URL=https://your-domain.atlassian.net
 *   3. Run: node server.js
 *   4. Configure app to use http://localhost:3001/jira as proxy URL
 *
 * Optional environment variables:
 *   PORT             Port to listen on (default: 3001)
 *   HOST             Interface to bind to (default: 127.0.0.1, i.e. this machine only)
 *   ALLOWED_ORIGINS  Comma-separated list of web origins that may use the proxy
 *                    (default: local Vite dev/preview servers and the hosted app)
 */

import express from 'express';
import cors from 'cors';

const app = express();
const PORT = process.env.PORT || 3001;
const HOST = process.env.HOST || '127.0.0.1';
const JIRA_BASE_URL = process.env.JIRA_BASE_URL || null;

const DEFAULT_ALLOWED_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'https://jira-canopy.vercel.app'
];
const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((origin) => origin.trim()).filter(Boolean)
  : DEFAULT_ALLOWED_ORIGINS;

function isHttpUrl(value) {
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Resolve the target Jira base URL:
 * 1. JIRA_BASE_URL env var (fixed mode) always wins
 * 2. Otherwise the X-Jira-Base-Url header (dynamic mode, multi-instance)
 */
function resolveBaseUrl(req) {
  return JIRA_BASE_URL || req.headers['x-jira-base-url'] || null;
}

// The proxy forwards requests to arbitrary hosts, so only the app itself may use it.
// Requests from other web origins are rejected before anything is fetched.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  const allowed = origin
    ? ALLOWED_ORIGINS.includes(origin)
    : req.headers['sec-fetch-site'] !== 'cross-site';

  if (!allowed) {
    console.log(`[Proxy] Rejected request from origin: ${origin || '(cross-site, no origin)'}`);
    return res.status(403).json({
      error: 'Origin not allowed',
      message: 'Add the origin to the ALLOWED_ORIGINS environment variable of the proxy'
    });
  }
  next();
});

// Parse JSON body
app.use(express.json({ limit: '10mb' }));

// Enable CORS
app.use(cors({
  origin: ALLOWED_ORIGINS,
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'X-Atlassian-Token', 'X-Jira-Base-Url']
}));

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    mode: JIRA_BASE_URL ? 'fixed' : 'dynamic',
    target: JIRA_BASE_URL || '(from X-Jira-Base-Url header)'
  });
});

// Info page for browser access
app.get('/jira', (req, res, next) => {
  if (req.headers.accept?.includes('application/json')) {
    return next();
  }
  res.send(`
    <!DOCTYPE html>
    <html>
    <head><title>JIRA CORS Proxy</title></head>
    <body style="font-family: sans-serif; max-width: 600px; margin: 50px auto; padding: 20px;">
      <h1 style="color: #0052CC;">JIRA CORS Proxy</h1>
      <p style="color: #00875A;">✓ Proxy is running</p>
      <p><strong>Mode:</strong> ${JIRA_BASE_URL ? `Fixed target: <code>${JIRA_BASE_URL}</code>` : 'Dynamic (from <code>X-Jira-Base-Url</code> header)'}</p>
      <hr>
      <p>Configure JIRA Tree to use: <code>http://localhost:${PORT}/jira</code></p>
    </body>
    </html>
  `);
});

// Proxy images (avatars, icons, etc.) with authentication
app.get('/jira-image', async (req, res) => {
  const imageUrl = req.query.url;

  if (!imageUrl) {
    return res.status(400).json({ error: 'Missing url parameter' });
  }

  if (typeof imageUrl !== 'string' || !isHttpUrl(imageUrl)) {
    return res.status(400).json({ error: 'Invalid url parameter' });
  }

  console.log(`[Proxy] IMAGE ${imageUrl}`);

  // Build headers for JIRA request
  const headers = {
    'Accept': 'image/*,*/*'
  };

  // Forward Authorization header
  if (req.headers.authorization) {
    headers['Authorization'] = req.headers.authorization;
  } else {
    console.log('[Proxy] WARNING: No Authorization header for image!');
  }

  try {
    const response = await fetch(imageUrl, { headers });

    if (!response.ok) {
      console.log(`[Proxy] Image error: ${response.status}`);
      return res.status(response.status).send('Image not found');
    }

    // Only pass images through; never serve other content from the proxy's origin
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().startsWith('image/')) {
      console.log(`[Proxy] Image rejected, content type: ${contentType || '(none)'}`);
      return res.status(415).json({ error: 'Not an image' });
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // Prevents scripts in SVGs from running if the URL is opened directly
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");

    // Cache for 1 hour (in the browser only: the image was fetched with credentials)
    res.setHeader('Cache-Control', 'private, max-age=3600');

    // Stream the image
    const buffer = await response.arrayBuffer();
    res.send(Buffer.from(buffer));
  } catch (error) {
    console.error('[Proxy] Image fetch error:', error.message);
    res.status(500).json({ error: 'Image proxy error', message: error.message });
  }
});

// Proxy all /jira/* requests
app.all('/jira/*', async (req, res) => {
  const baseUrl = resolveBaseUrl(req);
  if (!baseUrl) {
    return res.status(400).json({
      error: 'No target URL',
      message: 'Set JIRA_BASE_URL env var or send X-Jira-Base-Url header'
    });
  }

  if (!isHttpUrl(baseUrl)) {
    return res.status(400).json({ error: 'Invalid target URL' });
  }

  const path = req.path.replace('/jira', '');
  // Include query parameters in the target URL
  const queryString = req.originalUrl.includes('?') ? req.originalUrl.substring(req.originalUrl.indexOf('?')) : '';
  const targetUrl = `${baseUrl.replace(/\/$/, '')}${path}${queryString}`;

  console.log(`\n[Proxy] ${req.method} ${path}`);
  console.log(`[Proxy] → ${targetUrl}`);

  // Build headers for JIRA request
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'X-Atlassian-Token': 'no-check'
  };

  // Forward Authorization header
  if (req.headers.authorization) {
    headers['Authorization'] = req.headers.authorization;
    console.log('[Proxy] Auth: Basic ***');
  } else {
    console.log('[Proxy] WARNING: No Authorization header!');
  }

  try {
    const fetchOptions = {
      method: req.method,
      headers
    };

    // Add body for POST/PUT requests
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.body) {
      fetchOptions.body = JSON.stringify(req.body);
      console.log(`[Proxy] Body: ${fetchOptions.body.substring(0, 100)}...`);
    }

    const response = await fetch(targetUrl, fetchOptions);
    const responseText = await response.text();

    console.log(`[Proxy] Response: ${response.status} ${response.statusText}`);

    if (!response.ok) {
      console.log(`[Proxy] Error: ${responseText.substring(0, 200)}`);
    }

    // Forward response headers
    res.status(response.status);
    response.headers.forEach((value, key) => {
      // Skip headers that cause issues
      if (!['content-encoding', 'transfer-encoding', 'connection'].includes(key.toLowerCase())) {
        res.setHeader(key, value);
      }
    });

    res.send(responseText);
  } catch (error) {
    console.error('[Proxy] Fetch error:', error.message);
    res.status(500).json({ error: 'Proxy error', message: error.message });
  }
});

app.listen(PORT, HOST, () => {
  const target = JIRA_BASE_URL || '(dynamic via X-Jira-Base-Url header)';
  console.log(`
╔══════════════════════════════════════════════════════════════╗
║  JIRA CORS Proxy Server                                      ║
╠══════════════════════════════════════════════════════════════╣
║  Listening on: http://localhost:${PORT}                         ║
║  Target:       ${target.padEnd(43)}║
║                                                              ║
║  Configure your app to use:                                  ║
║    Proxy URL: http://localhost:${PORT}/jira                     ║
╚══════════════════════════════════════════════════════════════╝
  `);
});
