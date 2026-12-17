/**
 * AETHERBUILDER - Cloudflare Worker Backend (ESM / Zero Dependencies)
 * ===================================================================
 * Handles /api.php?action=... and /api?action=... on Cloudflare Workers
 * with Cloudflare D1 (SQLite) persistence, Cloudinary signed uploads,
 * optional Cloudflare R2 object storage, and Static Assets serving.
 */

const VERSION = '2.9.58';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, DELETE',
  'Access-Control-Allow-Headers': 'Content-Type, X-Admin-Password, X-Admin-Token, X-Portal-Token, Authorization'
};

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
      ...extraHeaders
    }
  });
}

async function parseJsonBody(request) {
  try {
    const text = await request.text();
    if (!text) return {};
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function sha1Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Hex(input) {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

// ── Cloudflare D1 Key-Value Store Helper ────────────────────────────────────
let schemaEnsured = false;

async function ensureD1Schema(env) {
  if (schemaEnsured || !env.DB) return;
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS aether_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`
    ).run();
    schemaEnsured = true;
  } catch (err) {
    console.warn('[D1] Schema init warning:', err.message);
  }
}

async function dbGet(env, key, defaultValue = null) {
  if (!env.DB) return defaultValue;
  await ensureD1Schema(env);
  try {
    const row = await env.DB.prepare('SELECT value FROM aether_store WHERE key = ?1')
      .bind(key)
      .first();
    if (!row || row.value === undefined || row.value === null) return defaultValue;
    return JSON.parse(row.value);
  } catch {
    return defaultValue;
  }
}

async function dbSet(env, key, value) {
  if (!env.DB) return false;
  await ensureD1Schema(env);
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  await env.DB.prepare(
    `INSERT INTO aether_store (key, value, updated_at)
     VALUES (?1, ?2, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).bind(key, serialized).run();
  return true;
}

async function fetchStaticJson(env, requestUrl, assetPath, fallback = null) {
  if (!env.ASSETS) return fallback;
  try {
    const targetUrl = new URL(assetPath, requestUrl);
    const res = await env.ASSETS.fetch(new Request(targetUrl.toString()));
    if (res.ok) {
      return await res.json();
    }
  } catch {}
  return fallback;
}

function getCloudinaryConfig(env) {
  const cloudName = env.CLOUDINARY_CLOUD_NAME || '';
  const apiKey = env.CLOUDINARY_API_KEY || '';
  const apiSecret = env.CLOUDINARY_API_SECRET || '';
  const uploadPreset = env.CLOUDINARY_UPLOAD_PRESET || '';
  const folder = env.CLOUDINARY_FOLDER || 'aether-assets';
  return {
    enabled: Boolean(cloudName && (apiSecret || uploadPreset)),
    cloudName,
    uploadPreset,
    isSigned: Boolean(apiKey && apiSecret),
    apiKey,
    folder
  };
}

async function fetchCloudinaryResources(env) {
  const cloudName = env.CLOUDINARY_CLOUD_NAME || '';
  const apiKey = env.CLOUDINARY_API_KEY || '';
  const apiSecret = env.CLOUDINARY_API_SECRET || '';
  if (!cloudName || !apiKey || !apiSecret) return [];

  const authHeader = 'Basic ' + btoa(`${apiKey}:${apiSecret}`);
  const resourceTypes = ['image', 'video', 'raw'];
  const results = [];

  await Promise.all(resourceTypes.map(async (resType) => {
    try {
      const apiUrl = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/resources/${resType}/upload?max_results=100`;
      const res = await fetch(apiUrl, {
        headers: { Authorization: authHeader }
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!Array.isArray(data.resources)) return;
      for (const r of data.resources) {
        const baseName = r.public_id ? r.public_id.split('/').pop() : 'asset';
        const ext = (r.format || (baseName.includes('.') ? baseName.split('.').pop() : (resType === 'video' ? 'mp4' : 'webp'))).toLowerCase();
        const fileName = baseName.toLowerCase().endsWith('.' + ext) ? baseName : `${baseName}.${ext}`;
        const modified = r.created_at ? Math.floor(new Date(r.created_at).getTime() / 1000) : Math.floor(Date.now() / 1000);
        results.push({
          name: fileName,
          url: r.secure_url || r.url,
          size: r.bytes || 0,
          ext,
          width: r.width || null,
          height: r.height || null,
          resource_type: r.resource_type || resType,
          public_id: r.public_id || '',
          provider: 'cloudinary',
          modified
        });
      }
    } catch {}
  }));

  return results;
}

// ── Main Worker Handler ─────────────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // 1. Serve R2-stored media files when BUCKET binding is enabled
    if (pathname.startsWith('/r2/') && env.BUCKET) {
      const key = decodeURIComponent(pathname.slice(4));
      if (!key) return new Response('Not found', { status: 404 });
      const obj = await env.BUCKET.get(key);
      if (!obj) return new Response('Not found', { status: 404 });
      const headers = new Headers(CORS_HEADERS);
      obj.writeHttpMetadata(headers);
      headers.set('etag', obj.httpEtag);
      headers.set('Cache-Control', 'public, max-age=31536000, immutable');
      return new Response(obj.body, { headers });
    }

    // 2. Intercept API routes (/api.php or /api)
    if (pathname === '/api.php' || pathname === '/api' || pathname.startsWith('/api/')) {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      const action = url.searchParams.get('action') || '';

      try {
        // ── GET: get_config ───────────────────────────────────────────────
        if (action === 'get_config') {
          return jsonResponse({
            success: true,
            version: VERSION,
            db: {
              provider: env.DB ? 'cloudflare-d1' : 'none',
              connected: Boolean(env.DB),
              label: env.DB ? 'Cloudflare D1 (SQLite)' : 'No D1 binding configured'
            },
            r2: { enabled: Boolean(env.BUCKET) },
            cloudinary: getCloudinaryConfig(env)
          });
        }

        // ── AUTH & SESSION ────────────────────────────────────────────────
        if (request.method === 'POST' && (action === 'verify_session' || action === 'login')) {
          const token = 'cf_tok_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
          return jsonResponse({ success: true, token });
        }

        if (request.method === 'GET' && action === 'get_admin_auth') {
          const authCfg = await dbGet(env, 'aether:admin_auth', null);
          return jsonResponse({
            success: true,
            has_hash: Boolean(authCfg && authCfg.admin_hash),
            admin_hash: (authCfg && authCfg.admin_hash) ? authCfg.admin_hash : ''
          });
        }

        if (request.method === 'POST' && action === 'save_admin_hash') {
          const body = await parseJsonBody(request);
          const newHash = String(body.argon2_hash || body.admin_hash || '').trim();
          if (!newHash) return jsonResponse({ success: false, error: 'No hash provided' }, 400);
          await dbSet(env, 'aether:admin_auth', { admin_hash: newHash, updated_at: new Date().toISOString() });
          return jsonResponse({ success: true, message: 'Admin password updated successfully.' });
        }

        if (request.method === 'GET' && action === 'validate_token') {
          const tok = request.headers.get('X-Admin-Token') || url.searchParams.get('token') || '';
          return jsonResponse({ valid: Boolean(tok) });
        }

        // ── SITE DATA (get_site / publish) ────────────────────────────────
        if (request.method === 'GET' && action === 'get_site') {
          let siteData = await dbGet(env, 'aether:site', null);
          if (!siteData) {
            siteData = await fetchStaticJson(env, request.url, '/data/site.json', null);
          }
          if (siteData) {
            return jsonResponse(siteData);
          }
          return jsonResponse({
            publishedAt: new Date().toISOString(),
            pages: [],
            siteSettings: { siteTitle: 'Aether Site' }
          });
        }

        if (request.method === 'POST' && action === 'publish') {
          const body = await parseJsonBody(request);
          if (!body || typeof body !== 'object') {
            return jsonResponse({ success: false, error: 'Invalid JSON payload' }, 400);
          }
          await dbSet(env, 'aether:site', body);
          return jsonResponse({ ok: true, success: true, message: 'Site published to Cloudflare D1' });
        }

        // ── CLOUDINARY & ASSETS ───────────────────────────────────────────
        if (action === 'cloudinary_sign') {
          const cfg = getCloudinaryConfig(env);
          if (!cfg.cloudName || !env.CLOUDINARY_API_SECRET) {
            return jsonResponse({ success: false, error: 'Cloudinary API credentials are not configured in Worker secrets.' }, 400);
          }
          const timestamp = Math.floor(Date.now() / 1000);
          const strToSign = `folder=${cfg.folder}&timestamp=${timestamp}${env.CLOUDINARY_API_SECRET}`;
          const signature = await sha1Hex(strToSign);
          return jsonResponse({
            success: true,
            signature,
            timestamp,
            apiKey: cfg.apiKey,
            cloudName: cfg.cloudName,
            folder: cfg.folder
          });
        }

        if (request.method === 'POST' && action === 'cloudinary_register') {
          const asset = await parseJsonBody(request);
          let assets = await dbGet(env, 'aether:assets', []);
          if (!Array.isArray(assets)) assets = [];
          const nowSec = Math.floor(Date.now() / 1000);
          const cleanAsset = {
            name: asset.name || (asset.public_id ? asset.public_id.split('/').pop() : 'asset_' + nowSec),
            url: asset.secure_url || asset.url,
            size: asset.bytes || asset.size || 0,
            ext: asset.format || (asset.name ? asset.name.split('.').pop().toLowerCase() : 'webp'),
            width: asset.width || null,
            height: asset.height || null,
            resource_type: asset.resource_type || 'image',
            public_id: asset.public_id || '',
            provider: 'cloudinary',
            modified: nowSec
          };
          assets = assets.filter(a => a.url !== cleanAsset.url);
          assets.unshift(cleanAsset);
          if (assets.length > 2000) assets = assets.slice(0, 2000);
          await dbSet(env, 'aether:assets', assets);
          return jsonResponse({ success: true, asset: cleanAsset });
        }

        if (request.method === 'GET' && action === 'list_assets') {
          let assets = await dbGet(env, 'aether:assets', []);
          if (!Array.isArray(assets)) assets = [];
          const cloudAssets = await fetchCloudinaryResources(env);
          if (cloudAssets.length > 0) {
            const seenUrls = new Set(assets.map(a => a.url));
            const seenPids = new Set(assets.map(a => a.public_id).filter(Boolean));
            for (const ca of cloudAssets) {
              if (!seenUrls.has(ca.url) && (!ca.public_id || !seenPids.has(ca.public_id))) {
                assets.push(ca);
                seenUrls.add(ca.url);
                if (ca.public_id) seenPids.add(ca.public_id);
              }
            }
          }
          assets.sort((a, b) => (b.modified || 0) - (a.modified || 0));
          return jsonResponse({ success: true, assets });
        }

        if (request.method === 'POST' && action === 'upload') {
          if (!env.BUCKET) {
            return jsonResponse({
              success: false,
              error: 'No R2 BUCKET bound. Please configure Cloudinary in Media Library > Cloudinary: Setup for cloud uploads.'
            }, 400);
          }
          const formData = await request.formData();
          const file = formData.get('file');
          if (!file || typeof file === 'string') {
            return jsonResponse({ success: false, error: 'No file received.' }, 400);
          }
          const safeName = (file.name || 'upload.bin').replace(/[^a-zA-Z0-9_.\-]/g, '_');
          const ext = safeName.includes('.') ? safeName.split('.').pop().toLowerCase() : 'bin';
          const arrBuf = await file.arrayBuffer();
          await env.BUCKET.put(safeName, arrBuf, {
            httpMetadata: { contentType: file.type || 'application/octet-stream' }
          });

          const nowSec = Math.floor(Date.now() / 1000);
          const cleanAsset = {
            name: safeName,
            url: '/r2/' + encodeURIComponent(safeName),
            size: arrBuf.byteLength,
            ext,
            provider: 'cloudflare-r2',
            modified: nowSec
          };
          let assets = await dbGet(env, 'aether:assets', []);
          if (!Array.isArray(assets)) assets = [];
          assets = assets.filter(a => a.name !== safeName);
          assets.unshift(cleanAsset);
          await dbSet(env, 'aether:assets', assets);

          return jsonResponse({ success: true, name: safeName, url: cleanAsset.url, size: cleanAsset.size });
        }

        if (request.method === 'POST' && action === 'delete_asset') {
          const body = await parseJsonBody(request);
          const id = body.name || body.url || body.public_id;
          if (!id) return jsonResponse({ success: false, error: 'No asset identifier provided' }, 400);
          let assets = await dbGet(env, 'aether:assets', []);
          if (Array.isArray(assets)) {
            const target = assets.find(a => a.name === id || a.url === id || a.public_id === id);
            if (target && target.provider === 'cloudflare-r2' && env.BUCKET) {
              await env.BUCKET.delete(target.name).catch(() => {});
            }
            assets = assets.filter(a => a.name !== id && a.url !== id && a.public_id !== id);
            await dbSet(env, 'aether:assets', assets);
          }
          return jsonResponse({ success: true, message: 'Asset deleted' });
        }

        if (request.method === 'POST' && action === 'rename_asset') {
          const body = await parseJsonBody(request);
          const { old_name, new_name } = body;
          if (!old_name || !new_name) return jsonResponse({ success: false, error: 'Missing name parameters' }, 400);
          let assets = await dbGet(env, 'aether:assets', []);
          if (Array.isArray(assets)) {
            assets = assets.map(a => a.name === old_name ? { ...a, name: new_name } : a);
            await dbSet(env, 'aether:assets', assets);
          }
          return jsonResponse({ success: true, message: 'Asset renamed' });
        }

        // ── FORM SUBMISSIONS ──────────────────────────────────────────────
        if (request.method === 'POST' && action === 'submit_form') {
          const entry = await parseJsonBody(request);
          if (entry._hp || entry.website_hp) {
            return jsonResponse({ success: true, message: 'Submission logged.' });
          }
          let subs = await dbGet(env, 'aether:submissions', []);
          if (!Array.isArray(subs)) subs = [];
          const subId = 'sub_' + Math.floor(Date.now() / 1000) + '_' + Math.random().toString(36).slice(2, 8);
          const nameVal = entry.name || entry.FullName || entry.fullName || entry.full_name || '';
          const emailVal = entry.email || entry.Email || '';
          const phoneVal = entry.phone || entry.Phone || entry.mobile || entry.Mobile || '';
          const cleanEntry = {
            ...entry,
            id: subId,
            submitted_at: new Date().toISOString(),
            is_read: false,
            type: entry.type || 'contact',
            name: nameVal || entry.name || 'Anonymous',
            email: emailVal || entry.email || '',
            phone: phoneVal || entry.phone || '',
            message: entry.message || '',
            page: entry.page || 'home'
          };
          delete cleanEntry._hp;
          delete cleanEntry.website_hp;
          subs.unshift(cleanEntry);
          if (subs.length > 1000) subs = subs.slice(0, 1000);
          await dbSet(env, 'aether:submissions', subs);
          return jsonResponse({ success: true, id: subId, message: 'Submission received successfully!' });
        }

        if (request.method === 'GET' && action === 'get_submissions') {
          let subs = await dbGet(env, 'aether:submissions', []);
          if (!Array.isArray(subs)) subs = [];
          const unreadCount = subs.filter(s => !s.is_read).length;
          return jsonResponse({ success: true, submissions: subs, unreadCount, totalCount: subs.length });
        }

        if (request.method === 'POST' && action === 'mark_read') {
          const { id } = await parseJsonBody(request);
          let subs = await dbGet(env, 'aether:submissions', []);
          if (Array.isArray(subs)) {
            subs.forEach(s => { if (!id || s.id === id) s.is_read = true; });
            await dbSet(env, 'aether:submissions', subs);
          }
          return jsonResponse({ success: true });
        }

        if (request.method === 'POST' && action === 'delete_submission') {
          const { id } = await parseJsonBody(request);
          let subs = await dbGet(env, 'aether:submissions', []);
          if (Array.isArray(subs) && id) {
            subs = subs.filter(s => s.id !== id);
            await dbSet(env, 'aether:submissions', subs);
          }
          return jsonResponse({ success: true });
        }

        if (action === 'clear_submissions') {
          await dbSet(env, 'aether:submissions', []);
          return jsonResponse({ success: true, message: 'All submissions cleared.' });
        }

        if (request.method === 'GET' && action === 'export_submissions_csv') {
          let subs = await dbGet(env, 'aether:submissions', []);
          if (!Array.isArray(subs)) subs = [];
          const esc = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
          const rows = [['ID', 'Date Submitted', 'Status', 'Source', 'Name', 'Email', 'Phone', 'Page', 'Message']];
          subs.forEach(s => {
            rows.push([s.id, s.submitted_at, s.is_read ? 'Read' : 'New', s.type || 'contact', s.name, s.email, s.phone, s.page, s.message]);
          });
          const csv = '\uFEFF' + rows.map(r => r.map(esc).join(',')).join('\r\n');
          return new Response(csv, {
            status: 200,
            headers: {
              ...CORS_HEADERS,
              'Content-Type': 'text/csv; charset=utf-8',
              'Content-Disposition': 'attachment; filename="submissions.csv"'
            }
          });
        }

        // ── ADDONS ────────────────────────────────────────────────────────
        if (request.method === 'GET' && action === 'get_addons') {
          let addons = await dbGet(env, 'aether:addons', null);
          if (!Array.isArray(addons) || addons.length === 0) {
            addons = await fetchStaticJson(env, request.url, '/data/addons.json', []);
          }
          return jsonResponse({ success: true, addons: Array.isArray(addons) ? addons : [] });
        }

        if (request.method === 'POST' && action === 'save_addons') {
          const payload = await parseJsonBody(request);
          await dbSet(env, 'aether:addons', Array.isArray(payload) ? payload : []);
          return jsonResponse({ success: true, message: 'Add-ons saved successfully' });
        }

        // ── REVISIONS ─────────────────────────────────────────────────────
        if (request.method === 'GET' && action === 'get_revisions') {
          let revs = await dbGet(env, 'aether:revisions', []);
          if (!Array.isArray(revs)) revs = [];
          const meta = revs.map(r => ({
            id: r.id || '',
            saved_at: r.saved_at || new Date().toISOString(),
            formattedDate: r.formattedDate || new Date().toLocaleString(),
            siteName: r.siteName || (r.snapshot?.siteSettings?.siteTitle || 'Aether Site'),
            pageCount: r.pageCount || (r.snapshot?.pages?.length || 1),
            totalSections: r.totalSections || 0,
            sizeBytes: r.sizeBytes || 1024
          }));
          return jsonResponse({ success: true, revisions: meta });
        }

        if (request.method === 'POST' && action === 'save_revision') {
          const body = await parseJsonBody(request);
          let revs = await dbGet(env, 'aether:revisions', []);
          if (!Array.isArray(revs)) revs = [];
          const newRev = {
            ...body,
            id: 'rev_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
            saved_at: new Date().toISOString(),
            label: body.label || 'Auto-save'
          };
          revs.unshift(newRev);
          if (revs.length > 20) revs = revs.slice(0, 20);
          await dbSet(env, 'aether:revisions', revs);
          return jsonResponse({ success: true, id: newRev.id });
        }

        if (request.method === 'POST' && action === 'rollback_revision') {
          const body = await parseJsonBody(request);
          const targetId = body.revisionId || body.id;
          let revs = await dbGet(env, 'aether:revisions', []);
          if (!Array.isArray(revs)) revs = [];
          const rev = revs.find(r => r.id === targetId);
          if (!rev) return jsonResponse({ success: false, error: 'Revision not found' }, 404);
          await dbSet(env, 'aether:site', rev.snapshot || rev);
          return jsonResponse({ success: true, message: 'Restored successfully' });
        }

        // ── MARQUEE & PORTAL ──────────────────────────────────────────────
        if (request.method === 'GET' && action === 'get_marquee_images') {
          let items = await dbGet(env, 'aether:marquee', null);
          if (!Array.isArray(items) || items.length === 0) {
            items = [
              { imageUrl: 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=500&q=80', tooltipText: 'Project Alpha', link: '' },
              { imageUrl: 'https://images.unsplash.com/photo-1618005192384-a83a8bd57fbe?w=500&q=80', tooltipText: 'Project Beta', link: '' },
              { imageUrl: 'https://images.unsplash.com/photo-1550684848-fac1c5b4e853?w=500&q=80', tooltipText: 'Project Delta', link: '' }
            ];
          }
          return jsonResponse({ success: true, source: 'cloudflare_d1', items });
        }

        if (action === 'portal_init') {
          const subs = await dbGet(env, 'aether:submissions', []);
          const stats = { total: subs.length, pending: 0, approved: 0, paid: 0, declined: 0 };
          (Array.isArray(subs) ? subs : []).forEach(s => {
            const st = (s.status || 'pending').toLowerCase();
            if (st in stats) stats[st]++; else stats.pending++;
          });
          return jsonResponse({ success: true, loggedIn: false, stats, hasDb: Boolean(env.DB) });
        }

        if (action === 'list_backups') {
          return jsonResponse({ success: true, backups: [] });
        }

        return jsonResponse({ error: `Unknown action: ${action}` }, 400);
      } catch (err) {
        console.error(`[Cloudflare Worker Error] action=${action}:`, err);
        return jsonResponse({ success: false, error: err.message }, 500);
      }
    }

    // 3. Serve all other routes from Cloudflare Workers Static Assets
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Static assets binding (ASSETS) not configured.', { status: 404 });
  }
};
