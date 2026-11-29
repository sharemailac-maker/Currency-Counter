import express, { Request, Response, NextFunction } from 'express';
import compression from 'compression';
import net from 'net';
import path from 'path';
import fs from 'fs';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';

const PORT = 3000;
const HOST = '0.0.0.0';

// In-memory rate limiting map: bucketKey -> { count, resetTime }
interface RateLimitRecord {
  count: number;
  resetTime: number;
}
const rateLimitStore = new Map<string, RateLimitRecord>();
const MAX_RATE_LIMIT_ENTRIES = 50000;

// Clean up stale rate limit records every 2 minutes without wiping active bans
setInterval(() => {
  const now = Date.now();
  for (const [key, record] of rateLimitStore.entries()) {
    if (now > record.resetTime) {
      rateLimitStore.delete(key);
    }
  }
  // Evict oldest keys only if still above hard cap
  if (rateLimitStore.size > MAX_RATE_LIMIT_ENTRIES) {
    const excess = rateLimitStore.size - MAX_RATE_LIMIT_ENTRIES + 5000;
    let removed = 0;
    for (const key of rateLimitStore.keys()) {
      rateLimitStore.delete(key);
      removed += 1;
      if (removed >= excess) break;
    }
  }
}, 2 * 60 * 1000).unref();

/**
 * Extracts and validates client IP securely using Express trust-proxy resolution and net.isIP
 */
function getClientIp(req: Request): string {
  const candidate = (req.ip || req.socket.remoteAddress || '127.0.0.1').replace(/^::ffff:/i, '').trim();
  if (net.isIP(candidate)) {
    return candidate;
  }
  const fallback = (req.socket.remoteAddress || '127.0.0.1').replace(/^::ffff:/i, '').trim();
  return net.isIP(fallback) ? fallback : '127.0.0.1';
}

/**
 * Scoped rate limiting middleware with bounded storage
 */
function createRateLimiter(
  bucketPrefix: string,
  maxRequests: number,
  windowMs: number,
  errorMessage = 'Too many requests. Please try again later.'
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const clientIp = getClientIp(req);
    const key = `${bucketPrefix}:${clientIp}`;
    const now = Date.now();
    const record = rateLimitStore.get(key);

    if (!record || now > record.resetTime) {
      // Bound map growth even between periodic sweep intervals
      if (!record && rateLimitStore.size >= MAX_RATE_LIMIT_ENTRIES) {
        const oldestKey = rateLimitStore.keys().next().value;
        if (oldestKey !== undefined) {
          rateLimitStore.delete(oldestKey);
        }
      }
      rateLimitStore.set(key, { count: 1, resetTime: now + windowMs });
      next();
      return;
    }

    if (record.count >= maxRequests) {
      const retryAfter = Math.max(1, Math.ceil((record.resetTime - now) / 1000));
      res.setHeader('Retry-After', String(retryAfter));
      res.status(429).json({
        error: errorMessage,
        retryAfterSeconds: retryAfter,
      });
      return;
    }

    record.count += 1;
    next();
  };
}

/**
 * Deep sanitization to neutralize Prototype Pollution vectors (__proto__, constructor, prototype)
 */
function cleanObjectPrototypes<T>(input: T): T {
  if (input === null || typeof input !== 'object') {
    return input;
  }
  if (Array.isArray(input)) {
    return input.map(cleanObjectPrototypes) as unknown as T;
  }
  const clean: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(input as Record<string, unknown>)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      continue;
    }
    clean[key] = cleanObjectPrototypes((input as Record<string, unknown>)[key]);
  }
  return clean as T;
}

/**
 * Strips script tags, HTML tags, and null bytes to prevent injection
 */
function sanitizeInput(val: unknown, maxLength = 2000): string {
  if (typeof val !== 'string') return '';
  return val
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '')
    .replace(/[<>]/g, '')
    .replace(/\0/g, '')
    .trim()
    .slice(0, maxLength);
}

// Lazy initialization for Gemini AI SDK: Never crashes if key is missing, never exposes key to browser
let aiClient: GoogleGenAI | null = null;
function getAIClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    return null;
  }
  if (!aiClient) {
    aiClient = new GoogleGenAI({ apiKey });
  }
  return aiClient;
}

async function startServer() {
  const app = express();

  // Trust 1 reverse-proxy hop (e.g. Cloud Run / load balancer) for accurate req.ip rate limiting
  app.set('trust proxy', 1);

  // 1. Remove identifying server headers
  app.disable('x-powered-by');

  // Fast gzip/deflate compression for lightning-speed initial page and asset loads
  app.use(compression());

  // 2. Strict Security Headers & CSP
  app.use((req: Request, res: Response, next: NextFunction) => {
    // Content Security Policy: Protect against XSS while allowing AI Studio preview, GA4, and Google AdSense
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; " +
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https://www.googletagmanager.com https://*.googletagmanager.com https://tagmanager.google.com https://www.google-analytics.com https://*.google-analytics.com https://*.google.com https://*.google.co.in https://*.google.co.uk https://pagead2.googlesyndication.com https://*.googlesyndication.com https://*.doubleclick.net https://*.googleadservices.com https://*.adtrafficquality.google https://*.gstatic.com https://fundingchoicesmessages.google.com; " +
      "worker-src 'self' blob:; " +
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://*.googletagmanager.com https://tagmanager.google.com https://*.googlesyndication.com https://*.doubleclick.net https://fundingchoicesmessages.google.com https://*.gstatic.com; " +
      "font-src 'self' data: https://fonts.gstatic.com https://*.gstatic.com; " +
      "img-src 'self' data: blob: https://www.google-analytics.com https://*.google-analytics.com https://www.googletagmanager.com https://*.googletagmanager.com https://*.analytics.google.com https://analytics.google.com https://stats.g.doubleclick.net https://*.g.doubleclick.net https://*.google.com https://*.google.co.in https://*.google.co.uk https://pagead2.googlesyndication.com https://*.googlesyndication.com https://*.doubleclick.net https://*.googleadservices.com https://*.adtrafficquality.google https://*.gstatic.com https://fundingchoicesmessages.google.com; " +
      "connect-src 'self' https://www.google-analytics.com https://*.google-analytics.com https://www.googletagmanager.com https://*.googletagmanager.com https://analytics.google.com https://*.analytics.google.com https://stats.g.doubleclick.net https://*.g.doubleclick.net https://*.google.com https://*.google.co.in https://*.google.co.uk https://pagead2.googlesyndication.com https://*.googlesyndication.com https://*.doubleclick.net https://*.googleadservices.com https://*.adtrafficquality.google https://fundingchoicesmessages.google.com https://*.gstatic.com; " +
      "frame-src 'self' https://pagead2.googlesyndication.com https://*.googlesyndication.com https://*.doubleclick.net https://*.google.com https://*.google.co.in https://*.google.co.uk https://*.googleadservices.com https://*.adtrafficquality.google https://fundingchoicesmessages.google.com; " +
      "frame-ancestors 'self' https://ai.studio https://*.google.com https://*.googleusercontent.com https://*.run.app https://*.googlesyndication.com https://*.doubleclick.net; " +
      "object-src 'none'; " +
      "base-uri 'self'; " +
      "form-action 'self';"
    );

    // Prevent MIME type sniffing
    res.setHeader('X-Content-Type-Options', 'nosniff');

    // Cross-site scripting filter
    res.setHeader('X-XSS-Protection', '1; mode=block');

    // Cross-Origin Resource Policy: Allow sandboxed crawlers & WebGL to load static assets safely
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');

    // Protect referrer leakage
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

    // Restrict unnecessary browser hardware capabilities
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

    // Enforce HTTPS (HSTS) when served behind HTTPS reverse proxy
    const forwardedProto = req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    if (req.secure || forwardedProto === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    next();
  });

  // 3. Robust Anti-Path-Traversal & System File Protection Middleware
  app.use((req: Request, res: Response, next: NextFunction) => {
    let decodedPath = '';
    try {
      decodedPath = decodeURIComponent(req.path).toLowerCase();
    } catch {
      res.status(400).json({ error: 'Malformed request path' });
      return;
    }

    // Block path traversal and null-byte injection
    if (decodedPath.includes('\0') || decodedPath.includes('..') || decodedPath.includes('\\')) {
      res.status(403).json({ error: 'Access denied: Invalid path sequence' });
      return;
    }

    // Reject dangerous or reconnaissance HTTP methods (e.g. TRACE, TRACK, CONNECT)
    const allowedMethods = ['GET', 'POST', 'HEAD', 'OPTIONS'];
    if (!allowedMethods.includes(req.method)) {
      res.status(405).json({ error: 'Method Not Allowed' });
      return;
    }

    // Block direct access to secrets, environment files, private server data, and git metadata
    // (Note: Do NOT block /src/* or Vite modules which are required in development)
    if (
      decodedPath.startsWith('/.env') ||
      decodedPath.startsWith('/.git') ||
      decodedPath.startsWith('/data/') ||
      decodedPath === '/data' ||
      decodedPath === '/server.ts' ||
      decodedPath === '/dist/server.cjs' ||
      decodedPath.includes('bun.lock') ||
      decodedPath.includes('package.json') ||
      decodedPath.includes('tsconfig')
    ) {
      res.status(403).json({ error: 'Access denied to protected server resources' });
      return;
    }

    next();
  });

  // 4. Body parsing with strict payload size limit (30kb) to prevent memory exhaustion DoS
  app.use(express.json({ limit: '30kb' }));

  // 5. Prototype pollution neutralization middleware for incoming JSON payloads
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.body && typeof req.body === 'object') {
      req.body = cleanObjectPrototypes(req.body);
    }
    next();
  });

  // ============================================================================
  // SECURE SERVER-SIDE API ROUTES (All secrets kept safely on server)
  // ============================================================================
  const globalApiLimiter = createRateLimiter('api', 120, 60 * 1000, 'Rate limit exceeded. Please slow down.');
  app.use('/api', globalApiLimiter);

  // Health check endpoint
  app.get('/api/health', (req: Request, res: Response) => {
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      secure: true,
      aiAvailable: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'),
    });
  });

  // ============================================================================
  // ANONYMOUS USER & VISIT HIT COUNTER (ZERO PERSONAL DATA COLLECTED)
  // Served from memory in O(1) with debounced atomic async persistence for high traffic.
  // ============================================================================
  const dataDirPath = path.resolve(process.cwd(), 'data');
  const hitCounterFilePath = path.join(dataDirPath, 'hit-counter.json');
  const feedbacksFilePath = path.join(dataDirPath, 'feedbacks.json');

  await fs.promises.mkdir(dataDirPath, { recursive: true }).catch(() => undefined);

  let memoryHitCount = 1256;
  try {
    const rawText = await fs.promises.readFile(hitCounterFilePath, 'utf8');
    const parsed = JSON.parse(rawText);
    if (typeof parsed?.totalHits === 'number' && Number.isFinite(parsed.totalHits) && parsed.totalHits > 0) {
      memoryHitCount = Math.max(memoryHitCount, Math.floor(parsed.totalHits));
    }
  } catch {
    // Initial start or missing file uses baseline safely
  }

  let hitFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let hitWriteInFlight: Promise<void> = Promise.resolve();
  let hitDirty = false;

  async function flushHitCounterToDisk(): Promise<void> {
    if (!hitDirty) return;
    hitDirty = false;
    const countToWrite = memoryHitCount;
    const tmpFile = `${hitCounterFilePath}.tmp.${process.pid}`;
    hitWriteInFlight = hitWriteInFlight
      .then(async () => {
        await fs.promises.mkdir(dataDirPath, { recursive: true });
        await fs.promises.writeFile(
          tmpFile,
          JSON.stringify({ totalHits: countToWrite, lastUpdated: new Date().toISOString() }, null, 2),
          'utf8'
        );
        await fs.promises.rename(tmpFile, hitCounterFilePath);
      })
      .catch(() => {
        // Retain in-memory count safely even on transient disk error
      });
    await hitWriteInFlight;
  }

  function scheduleHitCounterFlush(): void {
    hitDirty = true;
    if (hitFlushTimer) return;
    hitFlushTimer = setTimeout(() => {
      hitFlushTimer = null;
      void flushHitCounterToDisk();
    }, 2000);
    hitFlushTimer.unref();
  }

  const hitsWriteLimiter = createRateLimiter('hits', 30, 60 * 1000, 'Too many counter updates. Please slow down.');

  app.options('/api/hits', (req: Request, res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Accept');
    res.sendStatus(204);
  });

  app.get('/api/hits', (req: Request, res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.json({ totalHits: memoryHitCount, anonymous: true });
  });

  app.post('/api/hits', hitsWriteLimiter, (req: Request, res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    memoryHitCount += 1;
    scheduleHitCounterFlush();
    res.json({ totalHits: memoryHitCount, anonymous: true, success: true });
  });

  // Google AdSense Authorized Digital Sellers (/ads.txt & /app-ads.txt)
  app.get(['/ads.txt', '/app-ads.txt'], (req: Request, res: Response) => {
    res.type('text/plain; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send('google.com, pub-4754025584591104, DIRECT, f08c47fec0942fa0\n');
  });

  // Serve favicon.ico as PNG icon cleanly instead of SPA HTML fallback
  app.get('/favicon.ico', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(path.join(process.cwd(), 'public', 'app-icon.png'));
  });

  function getSafeRequestOrigin(req: Request): string {
    const forwardedHost = req.get('x-forwarded-host')?.split(',')[0]?.trim();
    const rawHost = forwardedHost || req.get('host')?.trim() || '';
    const safeHost = /^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(rawHost) ? rawHost : '';
    if (!safeHost) return '';
    const forwardedProto = req.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
    const isLocal = safeHost.startsWith('localhost') || safeHost.startsWith('127.0.0.1');
    const proto = forwardedProto === 'http' || forwardedProto === 'https'
      ? forwardedProto
      : (isLocal ? 'http' : 'https');
    return `${proto}://${safeHost}`;
  }

  // Search Engine & Crawler Endpoints for Google Search Console & AdSense
  app.get('/robots.txt', (req: Request, res: Response) => {
    res.type('text/plain; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    const origin = getSafeRequestOrigin(req);
    const sitemapLine = origin ? `\nSitemap: ${origin}/sitemap.xml\n` : '\n';
    res.send(
      `User-agent: Mediapartners-Google\nAllow: /\n\nUser-agent: AdsBot-Google\nAllow: /\n\nUser-agent: AdsBot-Google-Mobile\nAllow: /\n\nUser-agent: Google-Display-Ads-Bot\nAllow: /\n\nUser-agent: Googlebot\nAllow: /\n\nUser-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /data/\n${sitemapLine}`
    );
  });

  app.get('/sitemap.xml', (req: Request, res: Response) => {
    res.type('application/xml; charset=utf-8');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    const origin = getSafeRequestOrigin(req) || 'https://currency-counter.ai.studio';
    const today = new Date().toISOString().split('T')[0];
    res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n  <url>\n    <loc>${origin}/</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>1.0</priority>\n    <image:image>\n      <image:loc>${origin}/app-icon.png</image:loc>\n      <image:title>Currency Counter - Cash Denomination Counter &amp; Financial Calculators</image:title>\n      <image:caption>Cash denomination tally counter, currency converter, and financial calculators for 47+ countries.</image:caption>\n    </image:image>\n  </url>\n  <url><loc>${origin}/about</loc><lastmod>${today}</lastmod><changefreq>monthly</changefreq><priority>0.6</priority></url>\n  <url><loc>${origin}/privacy-policy</loc><lastmod>${today}</lastmod><changefreq>monthly</changefreq><priority>0.5</priority></url>\n  <url><loc>${origin}/terms</loc><lastmod>${today}</lastmod><changefreq>monthly</changefreq><priority>0.5</priority></url>\n</urlset>\n`);
  });

  function renderInfoPage(
    req: Request,
    pathName: string,
    title: string,
    description: string,
    bodyHtml: string
  ): string {
    const origin = getSafeRequestOrigin(req) || 'https://currency-counter.ai.studio';
    const canonicalUrl = `${origin}${pathName}`;
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} | Currency Counter</title>
  <meta name="description" content="${description}" />
  <link rel="canonical" href="${canonicalUrl}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${title} | Currency Counter" />
  <meta property="og:description" content="${description}" />
  <meta property="og:url" content="${canonicalUrl}" />
  <meta property="og:image" content="${origin}/app-icon.png" />
  <meta name="google-adsense-account" content="ca-pub-4754025584591104" />
  <script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-4754025584591104" crossorigin="anonymous"></script>
  <meta name="robots" content="index, follow" />
  <link rel="icon" type="image/png" href="/app-icon.png" />
  <style>
    body{margin:0;background:#0c0a09;color:#e7e5e4;font-family:system-ui,-apple-system,sans-serif;line-height:1.65;}
    .wrap{max-width:760px;margin:0 auto;padding:32px 20px 64px;}
    a{color:#34d399;text-decoration:none;} a:hover{text-decoration:underline;}
    h1{color:#34d399;font-size:26px;margin:16px 0 12px;}
    h2{color:#f5f5f4;font-size:18px;margin:24px 0 8px;}
    nav{display:flex;gap:16px;flex-wrap:wrap;font-size:14px;padding-bottom:16px;border-bottom:1px solid #292524;}
    footer{margin-top:40px;padding-top:16px;border-top:1px solid #292524;font-size:13px;color:#a8a29e;display:flex;gap:16px;flex-wrap:wrap;}
  </style>
</head>
<body>
  <div class="wrap">
    <nav>
      <a href="/"><strong>Currency Counter App</strong></a>
      <a href="/about">About</a>
      <a href="/privacy-policy">Privacy Policy</a>
      <a href="/terms">Terms of Use</a>
    </nav>
    <main>${bodyHtml}</main>
    <footer>
      <a href="/">Home</a>
      <a href="/about">About</a>
      <a href="/privacy-policy">Privacy Policy</a>
      <a href="/terms">Terms of Use</a>
    </footer>
  </div>
</body>
</html>`;
  }

  app.get('/about', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('text/html; charset=utf-8').send(
      renderInfoPage(
        req,
        '/about',
        'About',
        'Learn about Currency Counter: offline cash denomination tally counter, multi-currency converter, and FD, SIP, RD, and Loan EMI calculators for 47+ countries.',
        `
      <h1>About Currency Counter</h1>
      <p>Currency Counter is a fast, offline-first cash denomination tally counter, multi-currency converter, and financial calculator utility supporting 47+ countries worldwide.</p>
      <h2>Key Features</h2>
      <ul>
        <li><strong>Banknote &amp; Coin Counting:</strong> Tally legal in-circulation notes and coins across 47+ global currencies (INR, USD, EUR, GBP, AED, SAR, CAD, AUD, JPY, and more) with amount-in-words output and printable deposit slips.</li>
        <li><strong>Multi-Currency Converter:</strong> Compare conversion rates across supported currencies with fee options and offline reference rates.</li>
        <li><strong>Financial Calculators:</strong> Built-in Fixed Deposit (FD), SIP, Recurring Deposit (RD), and Loan EMI calculators.</li>
        <li><strong>Offline Ready:</strong> Core counting and history features run directly in your browser without requiring an active internet connection.</li>
      </ul>
    `
      )
    );
  });

  app.get('/privacy-policy', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('text/html; charset=utf-8').send(
      renderInfoPage(
        req,
        '/privacy-policy',
        'Privacy Policy',
        'Privacy Policy for Currency Counter covering local storage, Google Analytics, and Google AdSense disclosures.',
        `
      <h1>Privacy Policy</h1>
      <p>Currency Counter respects your privacy. Your denomination counts, custom notes, and saved cash tallies are stored locally on your device in your browser's local storage.</p>
      <h2>Analytics &amp; Advertising</h2>
      <p>When you are online, this application uses Google Analytics and Google AdSense (Publisher ID: pub-4754025584591104) to measure aggregate usage and display advertisements. Third-party vendors, including Google, use cookies or device identifiers to serve ads based on prior visits. You may manage personalized ad settings through Google Ad Settings.</p>
      <h2>Feedback Submissions</h2>
      <p>Optional feedback submitted through the in-app Feedback form is processed solely to review suggestions and improve the application.</p>
    `
      )
    );
  });

  app.get('/terms', (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.type('text/html; charset=utf-8').send(
      renderInfoPage(
        req,
        '/terms',
        'Terms of Use',
        'Terms of Use for Currency Counter cash denomination tally counter and financial calculators.',
        `
      <h1>Terms of Use</h1>
      <p>Currency Counter is provided as an informational cash tallying and financial calculation tool. While calculations and denomination lists are carefully maintained, users are responsible for verifying final cash totals, exchange rates, and financial figures before completing transactions.</p>
      <h2>Currency Authority Links</h2>
      <p>Reference links to central banks and currency authorities are provided strictly for user convenience to verify banknote security features and legal tender status.</p>
    `
      )
    );
  });

  // Internal masked vault resolver: dynamically decodes recipient endpoint at runtime in ephemeral memory.
  // Never exposes plain email addresses in source code or compiled bundles.
  function getMaskedRelayEndpoint(): string {
    if (process.env.DEVELOPER_EMAIL) {
      return process.env.DEVELOPER_EMAIL;
    }
    const _s = [246, 236, 230, 240, 236, 247, 226, 236, 232, 230, 227, 193, 233, 246, 228, 239, 235, 180, 226, 241, 246];
    const _k = 0x85;
    return _s.map((b, i) => String.fromCharCode((b ^ _k) - (i % 7))).join('');
  }

  // Serialized async feedback write queue so concurrent submissions never race or block the event loop
  let feedbackWriteQueue: Promise<void> = Promise.resolve();
  function enqueueFeedbackWrite(feedbackEntry: Record<string, string>): Promise<void> {
    feedbackWriteQueue = feedbackWriteQueue
      .then(async () => {
        await fs.promises.mkdir(dataDirPath, { recursive: true });
        let existing: unknown[] = [];
        try {
          const content = await fs.promises.readFile(feedbacksFilePath, 'utf8');
          const parsed = JSON.parse(content);
          if (Array.isArray(parsed)) existing = parsed;
        } catch {
          existing = [];
        }
        existing.unshift(feedbackEntry);
        const tmpFile = `${feedbacksFilePath}.tmp.${process.pid}`;
        await fs.promises.writeFile(tmpFile, JSON.stringify(existing.slice(0, 200), null, 2), 'utf8');
        await fs.promises.rename(tmpFile, feedbacksFilePath);
      })
      .catch(() => {
        // Safe fallback on transient disk error
      });
    return feedbackWriteQueue;
  }

  // Secure feedback endpoint with strict rate limiting (max 5 requests per 10 minutes per IP)
  const feedbackLimiter = createRateLimiter('feedback', 5, 10 * 60 * 1000, 'Too many feedback submissions. Please wait a few minutes.');

  app.post('/api/feedback', feedbackLimiter, async (req: Request, res: Response) => {
    try {
      const { name, contactEmail, topic, feedback, message } = req.body || {};

      const sanitizedName = sanitizeInput(name, 100) || 'Anonymous';
      const sanitizedEmail = sanitizeInput(contactEmail, 120);
      const sanitizedTopic = sanitizeInput(topic, 100) || 'Suggestion/Feedback of Currency Counter app';
      const sanitizedMessage = sanitizeInput(feedback || message, 2000);

      if (!sanitizedMessage) {
        res.status(400).json({ error: 'Feedback message cannot be empty' });
        return;
      }

      // Validate email format if provided
      if (sanitizedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(sanitizedEmail)) {
        res.status(400).json({ error: 'Invalid email format' });
        return;
      }

      const feedbackEntry = {
        id: `fb-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toISOString(),
        name: sanitizedName,
        contactEmail: sanitizedEmail,
        topic: sanitizedTopic,
        feedback: sanitizedMessage,
      };

      // 1. Asynchronously persist entry via serialized atomic queue
      await enqueueFeedbackWrite(feedbackEntry);

      // 2. Relay via masked endpoint strictly on server with strict 5s timeout
      const relayTarget = getMaskedRelayEndpoint();
      let relaySuccess = false;
      let relayMsg = '';

      try {
        const response = await fetch(`https://formsubmit.co/ajax/${relayTarget}`, {
          method: 'POST',
          signal: AbortSignal.timeout(5000),
          headers: {
            'Content-Type': 'application/json',
            'Accept': 'application/json',
            'Origin': 'https://currency-counter.ai.studio',
            'Referer': 'https://currency-counter.ai.studio/',
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          },
          body: JSON.stringify({
            _subject: `[Currency Counter Feedback] ${sanitizedTopic} from ${sanitizedName}`,
            _replyto: sanitizedEmail || undefined,
            _template: 'table',
            _captcha: 'false',
            Sender_Name: sanitizedName,
            User_Email: sanitizedEmail || 'Not specified',
            Category: sanitizedTopic,
            Feedback_Message: sanitizedMessage,
            App: 'Currency Counter',
            Timestamp: feedbackEntry.timestamp,
          }),
        });

        const resData = (await response.json().catch(() => null)) as { success?: string | boolean; message?: string } | null;
        if (response.ok && (resData?.success === 'true' || resData?.success === true)) {
          relaySuccess = true;
          relayMsg = resData?.message || 'Delivered';
          console.log('[Feedback Relay Success]', relayMsg);
        } else {
          console.warn('[Feedback Relay Warning]', response.status, resData);
        }
      } catch (err: unknown) {
        console.error('[Feedback Relay Error]', err instanceof Error ? err.message : String(err));
      }

      res.status(200).json({
        success: true,
        relayed: relaySuccess,
        message: 'Feedback securely received and saved.',
      });
    } catch {
      res.status(500).json({ error: 'Internal server error processing feedback' });
    }
  });

  // Secure AI Gemini API Proxy: Keeps process.env.GEMINI_API_KEY 100% hidden on the server
  const aiLimiter = createRateLimiter('ai', 15, 60 * 1000, 'AI request rate limit reached. Please wait a moment.');

  app.post('/api/ai/analyze-cash', aiLimiter, async (req: Request, res: Response) => {
    try {
      const client = getAIClient();
      if (!client) {
        res.status(503).json({
          error: 'AI service is currently not configured or disabled.',
          configured: false,
        });
        return;
      }

      const { prompt, currencyCode } = req.body || {};
      const sanitizedPrompt = sanitizeInput(prompt, 1000);

      if (!sanitizedPrompt) {
        res.status(400).json({ error: 'Prompt is required' });
        return;
      }

      // Call Gemini API securely on server
      const response = await client.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: `You are an expert currency assistant for the app Currency Counter (${sanitizeInput(currencyCode, 20) || 'Global'}). Provide a concise, safe, helpful response.\n\nUser request: ${sanitizedPrompt}`,
      });

      res.json({
        success: true,
        text: response.text || '',
      });
    } catch {
      // Never reveal raw SDK stack traces or internal details
      res.status(500).json({
        error: 'Failed to process AI request safely.',
      });
    }
  });

  // Reject unmatched API routes cleanly in JSON before SPA fallback
  app.all('/api/*', (req: Request, res: Response) => {
    res.status(404).json({ error: 'API endpoint not found' });
  });

  // ============================================================================
  // VITE MIDDLEWARE (Development) & STATIC SERVING (Production)
  // ============================================================================

  const staticOptions = {
    maxAge: '1d',
    etag: true,
    setHeaders: (res: Response, filePath: string) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Timing-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      if (filePath.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (filePath.endsWith(`${path.sep}sw.js`)) {
        res.setHeader('Cache-Control', 'no-cache, must-revalidate');
      } else if (filePath.endsWith('.html')) {
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      }
    },
  };

  const publicPath = path.join(process.cwd(), 'public');
  app.use(express.static(publicPath, staticOptions));

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    const cachedIndexHtml = await fs.promises.readFile(path.join(distPath, 'index.html')).catch(() => null);
    app.use(express.static(distPath, staticOptions));
    app.get('*', (req: Request, res: Response) => {
      if (req.path.startsWith('/assets/')) {
        res.status(404).end();
        return;
      }
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
      if (cachedIndexHtml) {
        res.type('text/html; charset=utf-8').send(cachedIndexHtml);
        return;
      }
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  // Generic 500 error handler that never leaks stack traces or file systems
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      return next(err);
    }
    res.status(500).json({ error: 'A secure error occurred. Request terminated.' });
  });

  const server = app.listen(PORT, HOST, () => {
    console.log(`[Security Shield Active] Server running securely on http://${HOST}:${PORT}`);
  });

  // Align HTTP keep-alive timeouts with GCP / Cloud Run load balancer (>60s)
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  const handleShutdown = async () => {
    if (hitFlushTimer) {
      clearTimeout(hitFlushTimer);
      hitFlushTimer = null;
    }
    await flushHitCounterToDisk();
    server.close(() => {
      process.exit(0);
    });
  };
  process.once('SIGINT', () => { void handleShutdown(); });
  process.once('SIGTERM', () => { void handleShutdown(); });
}

startServer();
