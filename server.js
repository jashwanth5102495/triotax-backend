const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const app = express();
app.set('trust proxy', 1);
const port = process.env.PORT || 3001;

// Full CORS preflight support for cross-origin requests from Vercel
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});

app.use(cors());
// Large limit so base64 images and PDFs can be sent to the media upload routes.
app.use(express.json({ limit: '25mb' }));

// ─────────────────────────────────────────────────────────────
// DATABASE SETUP
// If DATABASE_URL is set (Railway PostgreSQL), use pg (postgres)
// Otherwise use in-memory store
// ─────────────────────────────────────────────────────────────

let db = null; // postgres client when available

if (process.env.DATABASE_URL) {
  try {
    const { Pool } = require('pg');
    db = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    
    // Create users table if it doesn't exist
    db.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        username VARCHAR(100) UNIQUE NOT NULL,
        password VARCHAR(255) NOT NULL,
        company_name VARCHAR(255),
        owner_name VARCHAR(255),
        email VARCHAR(255),
        contact VARCHAR(50),
        alt_contact VARCHAR(50),
        address TEXT,
        description TEXT,
        role VARCHAR(20) DEFAULT 'USER',
        data TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      )
    `).then(() => {
      console.log('✅ Connected to PostgreSQL database');
      db.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS data TEXT;').catch(() => {});
      
      // Create marketing tables
      db.query(`
        CREATE TABLE IF NOT EXISTS marketing_store (
          key VARCHAR(100) PRIMARY KEY,
          data TEXT NOT NULL,
          updated_at TIMESTAMP DEFAULT NOW()
        )
      `).then(() => {
        console.log('✅ Marketing tables initialized in PostgreSQL');
      }).catch(err => {
        console.error('❌ Marketing table creation error:', err.message);
      });
    }).catch(err => {
      console.error('❌ DB table creation error:', err.message);
    });
  } catch (e) {
    console.log('⚠️  pg not installed, falling back to in-memory store');
    db = null;
  }
} else {
  console.log('ℹ️  No DATABASE_URL found, using in-memory store');
}

// ─────────────────────────────────────────────────────────────
// In-Memory fallback store
// ─────────────────────────────────────────────────────────────
let memUsers = [];
let memStaff = [];
let nextId = 1;

// Staff accounts created by the business owner in the mobile app.
// Only staff with status = 'approved' can log in to the web platform.
if (db) {
  db.query(`
    CREATE TABLE IF NOT EXISTS staff_accounts (
      id SERIAL PRIMARY KEY,
      owner_username VARCHAR(100) NOT NULL,
      full_name VARCHAR(255),
      employee_id VARCHAR(100),
      username VARCHAR(100) UNIQUE NOT NULL,
      password VARCHAR(255) NOT NULL,
      role VARCHAR(40) NOT NULL DEFAULT 'Accounting',
      status VARCHAR(20) NOT NULL DEFAULT 'pending',
      permissions TEXT,
      created_at TIMESTAMP DEFAULT NOW(),
      approved_at TIMESTAMP,
      updated_at TIMESTAMP DEFAULT NOW()
    )
  `).then(() => {
    console.log('✅ Staff accounts table initialized in PostgreSQL');
    db.query('ALTER TABLE staff_accounts ADD COLUMN IF NOT EXISTS permissions TEXT;').catch(() => {});
  }).catch(err => {
    console.error('❌ Staff table creation error:', err.message);
  });
}
let memMarketing = {
  campaigns: [],
  leads: [],
  staff: [],
  targets: [],
  notices: []
};

// ─────────────────────────────────────────────────────────────
// MEDIA STORAGE (MinIO / S3-compatible bucket)
// Uses the S3 HTTP API with AWS Signature V4, so no extra npm package is needed.
// Env vars (set on the Railway triotax-backend service):
//   MINIO_ENDPOINT   e.g. bucket.railway.internal  (or the public https domain)
//   MINIO_PORT       e.g. 9000  (default 9000; 443 when MINIO_USE_SSL=true)
//   MINIO_USE_SSL    true / false (default false)
//   MINIO_ACCESS_KEY / MINIO_SECRET_KEY  (or MINIO_ROOT_USER / MINIO_ROOT_PASSWORD)
//   MINIO_BUCKET     bucket name (default triotax-media, created automatically)
//   MINIO_PUBLIC_URL optional public bucket base URL; when empty, files are served through /api/media/file/...
// ─────────────────────────────────────────────────────────────
const minioConfig = (() => {
  let raw = String(process.env.MINIO_ENDPOINT || process.env.MINIO_HOST || process.env.MINIO_URL || '').trim();
  if (!raw) return null;
  let useSsl = /^(true|1|yes)$/i.test(String(process.env.MINIO_USE_SSL || process.env.MINIO_SSL || '').trim());
  if (/^https?:\/\//i.test(raw)) {
    useSsl = raw.toLowerCase().startsWith('https://');
    raw = raw.replace(/^https?:\/\//i, '');
  }
  raw = raw.split('/')[0];
  let host = raw;
  let portFromEndpoint = '';
  const colonIdx = raw.lastIndexOf(':');
  if (colonIdx > 0 && raw.indexOf(':') === colonIdx) {
    host = raw.slice(0, colonIdx);
    portFromEndpoint = raw.slice(colonIdx + 1);
  }
  const port = String(process.env.MINIO_PORT || portFromEndpoint || (useSsl ? '443' : '9000')).trim();
  const accessKey = String(process.env.MINIO_ACCESS_KEY || process.env.MINIO_ROOT_USER || process.env.MINIO_USERNAME || process.env.MINIO_USER || process.env.S3_ACCESS_KEY || '').trim();
  const secretKey = String(process.env.MINIO_SECRET_KEY || process.env.MINIO_ROOT_PASSWORD || process.env.MINIO_PASSWORD || process.env.MINIO_SECRET || process.env.S3_SECRET_KEY || '').trim();
  const bucket = String(process.env.MINIO_BUCKET || process.env.MINIO_BUCKET_NAME || process.env.MINIO_BUCKET_ID || 'triotax-media').trim();
  const region = String(process.env.MINIO_REGION || 'us-east-1').trim();
  const publicBase = String(process.env.MINIO_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (!host || !accessKey || !secretKey) {
    console.warn('⚠️  MinIO env found but endpoint / access key / secret key is incomplete. Media upload is disabled.');
    return null;
  }
  return { host, port, useSsl, accessKey, secretKey, bucket, region, publicBase };
})();

let minioBucketReady = false;
const memMedia = [];

if (db) {
  db.query(`
    CREATE TABLE IF NOT EXISTS media_files (
      id SERIAL PRIMARY KEY,
      username VARCHAR(100),
      folder VARCHAR(60),
      object_key TEXT UNIQUE NOT NULL,
      url TEXT,
      original_name VARCHAR(255),
      mime_type VARCHAR(100),
      size_bytes INTEGER,
      created_at TIMESTAMP DEFAULT NOW()
    )
  `).then(() => {
    console.log('✅ Media files table initialized in PostgreSQL');
  }).catch(err => {
    console.error('❌ Media table creation error:', err.message);
  });
}

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const hmacSha256 = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const uriEncode = (str) => encodeURIComponent(str).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

async function minioRequest(method, objectKey, body, contentType) {
  const { host, port, useSsl, region, bucket, accessKey, secretKey } = minioConfig;
  const defaultPort = useSsl ? '443' : '80';
  const hostHeader = port && port !== defaultPort ? `${host}:${port}` : host;
  const path = '/' + uriEncode(bucket) + (objectKey ? '/' + objectKey.split('/').map(uriEncode).join('/') : '');
  const payload = body === undefined || body === null ? Buffer.alloc(0) : (Buffer.isBuffer(body) ? body : Buffer.from(body));
  const payloadHash = sha256Hex(payload);
  const amzDate = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const dateStamp = amzDate.slice(0, 8);
  const signedHeaderMap = { host: hostHeader, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const signedHeaderKeys = Object.keys(signedHeaderMap).sort();
  const canonicalHeaders = signedHeaderKeys.map(k => `${k}:${signedHeaderMap[k]}\n`).join('');
  const signedHeaders = signedHeaderKeys.join(';');
  const canonicalRequest = [method, path, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = hmacSha256(hmacSha256(hmacSha256(hmacSha256(Buffer.from('AWS4' + secretKey), dateStamp), region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const headers = { ...signedHeaderMap, Authorization: authorization };
  delete headers.host; // fetch fills the Host header itself
  if (contentType) headers['Content-Type'] = contentType;
  const url = `${useSsl ? 'https' : 'http'}://${hostHeader}${path}`;
  const options = { method, headers };
  if (method !== 'GET' && method !== 'HEAD' && method !== 'DELETE') options.body = payload;
  return fetch(url, options);
}

async function ensureMinioBucket() {
  if (!minioConfig) return false;
  if (minioBucketReady) return true;
  const res = await minioRequest('PUT', '');
  if (res.ok || res.status === 409) {
    minioBucketReady = true;
    return true;
  }
  const text = await res.text().catch(() => '');
  throw new Error(`Could not create or reach bucket "${minioConfig.bucket}" (${res.status}): ${text.slice(0, 200)}`);
}

async function putMinioObject(key, buffer, contentType) {
  let res = await minioRequest('PUT', key, buffer, contentType);
  if (res.status === 404) {
    minioBucketReady = false;
    await ensureMinioBucket();
    res = await minioRequest('PUT', key, buffer, contentType);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`MinIO upload failed (${res.status}): ${text.slice(0, 200)}`);
  }
}

async function getMinioObject(key) {
  const res = await minioRequest('GET', key);
  if (res.status === 404) return null;
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`MinIO download failed (${res.status}): ${text.slice(0, 200)}`);
  }
  const body = Buffer.from(await res.arrayBuffer());
  return { body, contentType: res.headers.get('content-type') || '' };
}

async function deleteMinioObject(key) {
  const res = await minioRequest('DELETE', key);
  return res.ok || res.status === 404;
}

const MEDIA_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf'
};
const MEDIA_EXT_TO_TYPE = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml', pdf: 'application/pdf' };
const MEDIA_MAX_BYTES = 15 * 1024 * 1024;

async function saveMediaRecord(record) {
  memMedia.push(record);
  if (db) {
    try {
      await db.query(
        'INSERT INTO media_files (username, folder, object_key, url, original_name, mime_type, size_bytes) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [record.username, record.folder, record.key, record.url, record.originalName, record.mimeType, record.size]
      );
    } catch (e) {
      console.warn('Media metadata save warning:', e.message);
    }
  }
}

async function listMediaRecords(username) {
  if (db) {
    try {
      const result = username
        ? await db.query('SELECT username, folder, object_key, url, original_name, mime_type, size_bytes, created_at FROM media_files WHERE username=$1 ORDER BY created_at DESC LIMIT 200', [username])
        : await db.query('SELECT username, folder, object_key, url, original_name, mime_type, size_bytes, created_at FROM media_files ORDER BY created_at DESC LIMIT 200');
      return result.rows.map(r => ({ username: r.username, folder: r.folder, key: r.object_key, url: r.url, originalName: r.original_name, mimeType: r.mime_type, size: r.size_bytes, createdAt: r.created_at }));
    } catch (e) {
      console.warn('Media list warning:', e.message);
    }
  }
  return memMedia.filter(m => !username || m.username === username).slice(-200).reverse();
}

async function removeMediaRecord(key) {
  const idx = memMedia.findIndex(m => m.key === key);
  if (idx !== -1) memMedia.splice(idx, 1);
  if (db) {
    try {
      await db.query('DELETE FROM media_files WHERE object_key=$1', [key]);
    } catch (e) {
      console.warn('Media metadata delete warning:', e.message);
    }
  }
}

if (minioConfig) {
  ensureMinioBucket()
    .then(() => console.log(`✅ MinIO storage ready (bucket: ${minioConfig.bucket}, endpoint: ${minioConfig.host}:${minioConfig.port})`))
    .catch(err => console.error('❌ MinIO bucket check failed:', err.message));
} else {
  console.log('ℹ️  MinIO storage not configured (set MINIO_ENDPOINT, MINIO_ACCESS_KEY, MINIO_SECRET_KEY, MINIO_BUCKET)');
}

// ─────────────────────────────────────────────────────────────
// ROUTES (Supporting route aliases to handle /api/users, /users, /api/api/users)
// ─────────────────────────────────────────────────────────────

// Health check (Lightweight ping endpoint for connection monitoring)
app.get(['/api/health', '/health', '/api/api/health'], async (req, res) => {
  if (req.query.full === 'true' && db) {
    try {
      const result = await db.query('SELECT COUNT(*) FROM users WHERE role=$1', ['USER']);
      return res.json({ status: 'ok', mode: 'postgresql', totalUsers: parseInt(result.rows[0].count), timestamp: new Date().toISOString() });
    } catch (e) {
      return res.json({ status: 'ok', mode: 'postgresql-error', error: e.message, timestamp: new Date().toISOString() });
    }
  }
  res.json({ status: 'ok', mode: db ? 'postgresql' : 'in-memory', storage: minioConfig ? 'minio' : 'not-configured', timestamp: new Date().toISOString() });
});

async function findStaffForLogin(identifier, password) {
  const clean = String(identifier || '').trim().toLowerCase();
  if (db) {
    try {
      const result = await db.query(
        "SELECT * FROM staff_accounts WHERE (LOWER(username)=LOWER($1) OR LOWER(COALESCE(employee_id,''))=LOWER($1) OR LOWER(COALESCE(full_name,''))=LOWER($1)) AND password=$2 LIMIT 1",
        [clean, password]
      );
      if (result.rows.length > 0) {
        const s = result.rows[0];
        return {
          id: s.id,
          ownerUsername: s.owner_username,
          fullName: s.full_name,
          employeeId: s.employee_id,
          username: s.username,
          role: s.role,
          status: s.status,
          permissions: normalizePermissions(s.permissions, s.role)
        };
      }
    } catch (e) {
      if (!/does not exist/i.test(e.message || '')) throw e;
    }
  }
  const mem = memStaff.find(s => (s.username === clean || (s.employeeId || '').toLowerCase() === clean || (s.fullName || '').toLowerCase() === clean) && s.password === password);
  return mem ? { ...mem, ownerUsername: mem.ownerUsername, permissions: normalizePermissions(mem.permissions, mem.role) } : null;
}

// POST /api/login
app.post(['/api/login', '/login', '/api/api/login'], async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ success: false, message: 'Username and password required' });
  const cleanId = String(username).trim().toLowerCase().replace(/\s+/g, '');

  if (db) {
    try {
      const result = await db.query('SELECT * FROM users WHERE LOWER(username)=LOWER($1) AND password=$2', [cleanId, password]);
      if (result.rows.length > 0) {
        const user = result.rows[0];
        return res.json({ success: true, username: user.username, role: user.role || 'USER', accountType: 'owner' });
      }
      const staff = await findStaffForLogin(cleanId, password);
      if (staff) {
        if (staff.status !== 'approved') {
          const msg = staff.status === 'pending'
            ? 'Access is pending. Ask the business owner to approve you in the TrioTax mobile app.'
            : 'Access to the web platform was not granted by the business owner.';
          return res.status(403).json({ success: false, code: 'STAFF_NOT_APPROVED', status: staff.status, message: msg });
        }
        return res.json({
          success: true,
          username: staff.username,
          role: staff.role,
          accountType: 'staff',
          ownerUsername: staff.ownerUsername,
          fullName: staff.fullName,
          employeeId: staff.employeeId,
          permissions: normalizePermissions(staff.permissions, staff.role)
        });
      }
      return res.status(401).json({ success: false, message: 'Invalid username or password' });
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
    }
  }

  // In-memory fallback
  const user = memUsers.find(u => u.username === cleanId && u.password === password);
  if (user) return res.json({ success: true, username: user.username, role: user.role, accountType: 'owner' });
  const staff = memStaff.find(s => (s.username === cleanId || (s.employeeId || '').toLowerCase() === cleanId || (s.fullName || '').toLowerCase() === cleanId) && s.password === password);
  if (staff) {
    if (staff.status !== 'approved') {
      const msg = staff.status === 'pending'
        ? 'Access is pending. Ask the business owner to approve you in the TrioTax mobile app.'
        : 'Access to the web platform was not granted by the business owner.';
      return res.status(403).json({ success: false, code: 'STAFF_NOT_APPROVED', status: staff.status, message: msg });
    }
    return res.json({
      success: true,
      username: staff.username,
      role: staff.role,
      accountType: 'staff',
      ownerUsername: staff.ownerUsername,
      fullName: staff.fullName,
      employeeId: staff.employeeId,
      permissions: normalizePermissions(staff.permissions, staff.role)
    });
  }
  return res.status(401).json({ success: false, message: 'Invalid username or password' });
});

// POST /api/users — Admin creates a user
app.post(['/api/users', '/users', '/api/api/users'], async (req, res) => {
  const { username, password, companyName, ownerName, email, contact, altContact, address, description } = req.body;
  if (!username || !password) return res.status(400).json({ success: false, message: 'Username and password are required' });
  const clean = username.toLowerCase().replace(/\s+/g, '');

  if (db) {
    try {
      const exists = await db.query('SELECT id FROM users WHERE username=$1', [clean]);
      if (exists.rows.length > 0) return res.status(409).json({ success: false, message: `Username "${clean}" already exists` });
      await db.query(
        'INSERT INTO users (username, password, company_name, owner_name, email, contact, alt_contact, address, description, role) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
        [clean, password, companyName, ownerName, email, contact, altContact, address, description, 'USER']
      );
      console.log(`New user created: ${clean}`);
      return res.status(201).json({ success: true, message: `User "${clean}" created!`, username: clean, loginUrl: `/${clean}-user/dashboard` });
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
    }
  }

  // In-memory fallback
  if (memUsers.find(u => u.username === clean)) return res.status(409).json({ success: false, message: `Username "${clean}" already exists` });
  memUsers.push({ id: nextId++, username: clean, password, companyName, ownerName, email, contact, altContact, address, description, role: 'USER', createdAt: new Date().toISOString() });
  console.log(`New user created: ${clean}`);
  return res.status(201).json({ success: true, message: `User "${clean}" created!`, username: clean, loginUrl: `/${clean}-user/dashboard` });
});

// GET /api/users
app.get(['/api/users', '/users', '/api/api/users'], async (req, res) => {
  if (db) {
    try {
      const result = await db.query('SELECT id, username, company_name, owner_name, email, contact, created_at FROM users WHERE role=$1', ['USER']);
      return res.json({ success: true, users: result.rows });
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
    }
  }
  const safe = memUsers.filter(u => u.role === 'USER').map(({ password, ...rest }) => rest);
  return res.json({ success: true, users: safe });
});

// DELETE /api/users/:username
app.delete(['/api/users/:username', '/users/:username', '/api/api/users/:username'], async (req, res) => {
  const { username } = req.params;
  if (db) {
    try {
      await db.query('DELETE FROM users WHERE username=$1', [username]);
      return res.json({ success: true, message: `User deleted` });
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
    }
  }
  const idx = memUsers.findIndex(u => u.username === username);
  if (idx === -1) return res.status(404).json({ success: false, message: 'User not found' });
  memUsers.splice(idx, 1);
  return res.json({ success: true });
});

// ─────────────────────────────────────────────────────────────
// DATA BACKUP & RESTORE ENDPOINTS
// ─────────────────────────────────────────────────────────────

// GET /api/admin/sales-gst — Aggregated outward sales GST across all business users (Credit Notes subtracted)
app.get(['/api/admin/sales-gst', '/admin/sales-gst', '/api/api/admin/sales-gst'], async (_req, res) => {
  const round2 = (n) => {
    const safe = Number(n);
    return Number.isFinite(safe) ? Number(safe.toFixed(2)) : 0;
  };
  const computeGstSplit = (taxableAmount, gstRate, isInterState) => {
    const taxable = round2(Math.max(0, Number(taxableAmount) || 0));
    const rate = Math.max(0, Number(gstRate) || 0);
    const gstAmount = round2((taxable * rate) / 100);
    let cgst = 0;
    let sgst = 0;
    let igst = 0;
    if (rate > 0) {
      if (isInterState) {
        igst = gstAmount;
      } else {
        cgst = round2(gstAmount / 2);
        sgst = round2(gstAmount - cgst); // prevents 1-paisa mismatch
      }
    }
    const tax = round2(cgst + sgst + igst);
    return { taxable, rate, cgst, sgst, igst, tax, total: round2(taxable + tax) };
  };

  try {
    let usersList = [];
    if (db) {
      const r = await db.query('SELECT username, company_name, data FROM users ORDER BY username ASC');
      usersList = r.rows || [];
    } else {
      usersList = memUsers || [];
    }

    const rows = [];
    let totalTaxable = 0;
    let totalCGST = 0;
    let totalSGST = 0;
    let totalIGST = 0;
    let totalTax = 0;
    let totalSales = 0;
    let invoiceCount = 0;
    let returnCount = 0;

    for (const u of usersList) {
      let data = {};
      try {
        data = typeof u.data === 'string' ? JSON.parse(u.data || '{}') : (u.data || {});
      } catch {
        data = {};
      }
      const profile = data.companyProfile || {};
      const companyName = String(profile.companyName || u.company_name || u.username);
      const sellerGstin = String(profile.gstin || profile.gstNumber || '');
      const sellerState = String(profile.state || '');
      const invoices = Array.isArray(data.billingHistory) ? data.billingHistory : [];
      const notes = Array.isArray(data.creditDebitNotes) ? data.creditDebitNotes : [];

      for (let i = 0; i < invoices.length; i++) {
        const inv = invoices[i] || {};
        const items = Array.isArray(inv.items) ? inv.items : [];
        const isInter = typeof inv.isInterState === 'boolean'
          ? inv.isInterState
          : /inter/i.test(String(inv.supplyType || ''))
            ? true
            : /intra/i.test(String(inv.supplyType || ''))
              ? false
              : Number(inv.igstTotal || 0) > 0;
        const subtotal = Number(inv.subtotal) || 0;
        const discount = Number(inv.totalDiscount || inv.discount || 0);
        const taxableVal = round2(
          Number.isFinite(inv.taxableTotal) ? Number(inv.taxableTotal) : Math.max(0, subtotal - discount)
        );
        const rate = Number.isFinite(inv.gstRate) && Number(inv.gstRate) >= 0
          ? Number(inv.gstRate)
          : items.length > 0 && Number(items[0].gstRate) > 0
            ? Number(items[0].gstRate)
            : taxableVal > 0 && Number(inv.taxTotal) > 0
              ? round2((Number(inv.taxTotal) / taxableVal) * 100)
              : 0;
        const split = computeGstSplit(taxableVal, rate, isInter);
        const grandTotal = round2(Number(inv.amount) > 0 ? Number(inv.amount) : split.total);

        totalTaxable = round2(totalTaxable + split.taxable);
        totalCGST = round2(totalCGST + split.cgst);
        totalSGST = round2(totalSGST + split.sgst);
        totalIGST = round2(totalIGST + split.igst);
        totalTax = round2(totalTax + split.tax);
        totalSales = round2(totalSales + grandTotal);
        invoiceCount += 1;

        rows.push({
          key: `inv-${u.username}-${inv.id || i}`,
          username: u.username,
          companyName,
          sellerGstin,
          sellerState,
          date: String(inv.invoiceDate || inv.date || ''),
          refNumber: String(inv.invoiceNumber || `INV-${i + 1}`),
          docType: 'Invoice',
          isReturn: false,
          customerName: String(inv.customer || 'Customer'),
          customerGstin: String(inv.clientGstin || 'URP'),
          placeOfSupply: String(inv.placeOfSupply || (isInter ? 'Other State' : sellerState || '-')),
          isInterState: isInter,
          supplyType: isInter ? 'INTER_STATE' : 'INTRA_STATE',
          supplyLabel: isInter ? 'Different State' : 'Same State',
          taxableValue: split.taxable,
          gstRate: split.rate,
          cgst: split.cgst,
          sgst: split.sgst,
          igst: split.igst,
          totalTax: split.tax,
          grandTotal,
          status: String(inv.status || 'Unpaid'),
          items,
        });
      }

      for (let i = 0; i < notes.length; i++) {
        const note = notes[i] || {};
        const isCredit = String(note.type || '').toLowerCase().includes('credit');
        const matched = invoices.find((x) => x.invoiceNumber === note.originalInvoiceNumber);
        const isInter = typeof note.isInterState === 'boolean'
          ? note.isInterState
          : typeof matched?.isInterState === 'boolean'
            ? matched.isInterState
            : /inter/i.test(String(matched?.supplyType || ''));
        const base = round2(Math.max(0, Number(note.taxableValue ?? note.amount ?? 0)));
        const rate = Number.isFinite(note.gstRate) && Number(note.gstRate) >= 0 ? Number(note.gstRate) : 18;
        const split = computeGstSplit(base, rate, isInter);
        const sign = isCredit ? -1 : 1;
        const grand = round2(Number(note.grandTotal) > 0 ? Number(note.grandTotal) : split.total);

        totalTaxable = round2(totalTaxable + sign * split.taxable);
        totalCGST = round2(totalCGST + sign * split.cgst);
        totalSGST = round2(totalSGST + sign * split.sgst);
        totalIGST = round2(totalIGST + sign * split.igst);
        totalTax = round2(totalTax + sign * split.tax);
        totalSales = round2(totalSales + sign * grand);
        if (isCredit) returnCount += 1;

        rows.push({
          key: `note-${u.username}-${note.id || i}`,
          username: u.username,
          companyName,
          sellerGstin,
          sellerState,
          date: String(note.date || ''),
          refNumber: String(note.noteNumber || `NOTE-${i + 1}`),
          docType: isCredit ? 'Credit Note' : 'Debit Note',
          isReturn: isCredit,
          customerName: String(note.clientName || matched?.customer || 'Customer'),
          customerGstin: String(note.customerGstin || matched?.clientGstin || 'URP'),
          placeOfSupply: String(note.placeOfSupply || matched?.placeOfSupply || (isInter ? 'Other State' : sellerState || '-')),
          isInterState: isInter,
          supplyType: isInter ? 'INTER_STATE' : 'INTRA_STATE',
          supplyLabel: isInter ? 'Different State' : 'Same State',
          taxableValue: round2(sign * split.taxable),
          gstRate: split.rate,
          cgst: round2(sign * split.cgst),
          sgst: round2(sign * split.sgst),
          igst: round2(sign * split.igst),
          totalTax: round2(sign * split.tax),
          grandTotal: round2(sign * grand),
          status: String(note.status || 'Issued'),
        });
      }
    }

    rows.sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());

    return res.json({
      success: true,
      summary: { totalTaxable, totalCGST, totalSGST, totalIGST, totalTax, totalSales, invoiceCount, returnCount },
      rows,
    });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Sales GST aggregation error: ' + e.message });
  }
});

// GET /api/users/:username/data
app.get(['/api/users/:username/data', '/users/:username/data', '/api/api/users/:username/data', '/api/backup/:username', '/backup/:username'], async (req, res) => {
  const { username } = req.params;
  if (db) {
    try {
      const result = await db.query('SELECT username, company_name, owner_name, email, contact, address, description, data FROM users WHERE username=$1', [username]);
      if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
      const user = result.rows[0];
      const parsedData = user.data ? (typeof user.data === 'string' ? JSON.parse(user.data) : user.data) : {};
      try {
        const synced = await reconcileEmployeesAndStaff(username, Array.isArray(parsedData.employees) ? parsedData.employees : [], null);
        if (synced.employeesChanged) {
          parsedData.employees = synced.employees;
          await saveOwnerParsedData(username, parsedData).catch(() => {});
        }
      } catch {}
      return res.json({
        success: true,
        companyProfile: {
          username: user.username,
          companyName: user.company_name,
          ownerName: user.owner_name,
          email: user.email,
          contact: user.contact,
          address: user.address,
          description: user.description,
          ...(parsedData.companyProfile || {})
        },
        billingHistory: parsedData.billingHistory || [],
        clientMaster: parsedData.clientMaster || [],
        customers: parsedData.customers || [],
        itemMaster: parsedData.itemMaster || [],
        quotations: parsedData.quotations || [],
        creditDebitNotes: parsedData.creditDebitNotes || [],
        purchases: parsedData.purchases || [],
        expenses: parsedData.expenses || [],
        payments: parsedData.payments || [],
        documents: parsedData.documents || [],
        employees: parsedData.employees || [],
        complianceRecords: parsedData.complianceRecords || [],
        complianceTasks: parsedData.complianceTasks || [],
        data: parsedData,
        exportedAt: new Date().toISOString(),
        version: "2.0"
      });
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
    }
  }

  const u = memUsers.find(x => x.username === username);
  if (!u) return res.status(404).json({ success: false, message: 'User not found' });
  const parsedData = u.data ? (typeof u.data === 'string' ? JSON.parse(u.data) : u.data) : {};
  try {
    const synced = await reconcileEmployeesAndStaff(username, Array.isArray(parsedData.employees) ? parsedData.employees : [], null);
    if (synced.employeesChanged) {
      parsedData.employees = synced.employees;
      await saveOwnerParsedData(username, parsedData).catch(() => {});
    }
  } catch {}
  return res.json({
    success: true,
    companyProfile: {
      username: u.username,
      companyName: u.companyName,
      ownerName: u.ownerName,
      email: u.email,
      contact: u.contact,
      address: u.address,
      description: u.description,
      ...(parsedData.companyProfile || {})
    },
    billingHistory: parsedData.billingHistory || [],
    clientMaster: parsedData.clientMaster || [],
    customers: parsedData.customers || [],
    itemMaster: parsedData.itemMaster || [],
    quotations: parsedData.quotations || [],
    creditDebitNotes: parsedData.creditDebitNotes || [],
    purchases: parsedData.purchases || [],
    expenses: parsedData.expenses || [],
    payments: parsedData.payments || [],
    documents: parsedData.documents || [],
    employees: parsedData.employees || [],
    complianceRecords: parsedData.complianceRecords || [],
    complianceTasks: parsedData.complianceTasks || [],
    data: parsedData,
    exportedAt: new Date().toISOString(),
    version: "2.0"
  });
});

// POST /api/users/:username/data (Save full live user data + sync payroll employees with staff accounts)
app.post(['/api/users/:username/data', '/users/:username/data', '/api/api/users/:username/data'], async (req, res) => {
  const { username } = req.params;
  const payload = req.body.data || req.body;

  try {
    let previousEmployees = null;
    if (Array.isArray(payload.employees)) {
      const existingData = await getOwnerParsedData(username);
      if (existingData === null) return res.status(404).json({ success: false, message: 'User not found' });
      previousEmployees = Array.isArray(existingData.employees) ? existingData.employees : [];
      const synced = await reconcileEmployeesAndStaff(username, payload.employees, previousEmployees);
      payload.employees = synced.employees;
    }

    const dataToSave = JSON.stringify(payload);
    if (db) {
      await db.query('UPDATE users SET data=$1 WHERE username=$2', [dataToSave, username]);
      return res.json({ success: true, message: 'User data saved to PostgreSQL', employees: payload.employees });
    }

    const u = memUsers.find(x => x.username === username);
    if (u) {
      u.data = dataToSave;
      return res.json({ success: true, message: 'User data saved in memory', employees: payload.employees });
    }
    return res.status(404).json({ success: false, message: 'User not found' });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
  }
});

// POST /api/users/:username/restore (Append restored JSON data without overriding)
app.post(['/api/users/:username/restore', '/users/:username/restore', '/api/api/users/:username/restore', '/api/backup/:username/restore', '/backup/:username/restore'], async (req, res) => {
  const { username } = req.params;
  const restoredPayload = req.body; // JSON backup file object

  let existingData = {
    billingHistory: [],
    clientMaster: [],
    customers: [],
    itemMaster: [],
    quotations: [],
    creditDebitNotes: [],
    purchases: [],
    expenses: [],
    payments: [],
    documents: [],
    employees: [],
    complianceRecords: [],
    complianceTasks: [],
    companyProfile: {}
  };

  if (db) {
    try {
      const result = await db.query('SELECT data FROM users WHERE username=$1', [username]);
      if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
      if (result.rows[0].data) {
        try {
          existingData = JSON.parse(result.rows[0].data);
        } catch (e) {}
      }

      const appendItems = (existing = [], incoming = []) => [
        ...(existing || []),
        ...(incoming || []).map((item, idx) => ({
          ...item,
          id: item.id ? (typeof item.id === 'string' ? item.id + '-restored-' + (idx + 1) : Date.now() + idx + Math.floor(Math.random() * 10000)) : (Date.now() + idx + Math.floor(Math.random() * 10000))
        }))
      ];

      const merged = {
        ...existingData,
        companyProfile: {
          ...(existingData.companyProfile || {}),
          ...(restoredPayload.companyProfile || {})
        },
        billingHistory: appendItems(existingData.billingHistory, restoredPayload.billingHistory),
        clientMaster: appendItems(existingData.clientMaster, restoredPayload.clientMaster),
        customers: appendItems(existingData.customers, restoredPayload.customers),
        itemMaster: appendItems(existingData.itemMaster, restoredPayload.itemMaster),
        quotations: appendItems(existingData.quotations, restoredPayload.quotations),
        creditDebitNotes: appendItems(existingData.creditDebitNotes, restoredPayload.creditDebitNotes),
        purchases: appendItems(existingData.purchases, restoredPayload.purchases),
        expenses: appendItems(existingData.expenses, restoredPayload.expenses),
        payments: appendItems(existingData.payments, restoredPayload.payments),
        documents: appendItems(existingData.documents, restoredPayload.documents),
        employees: appendItems(existingData.employees, restoredPayload.employees),
        complianceRecords: appendItems(existingData.complianceRecords, restoredPayload.complianceRecords),
        complianceTasks: restoredPayload.complianceTasks && restoredPayload.complianceTasks.length > 0 ? restoredPayload.complianceTasks : (existingData.complianceTasks || []),
        lastRestoredAt: new Date().toISOString()
      };

      await db.query('UPDATE users SET data=$1 WHERE username=$2', [JSON.stringify(merged), username]);
      return res.json({
        success: true,
        message: `Data appended successfully to PostgreSQL for company ${username}!`,
        mergedData: merged
      });
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
    }
  }

  // Memory fallback
  const u = memUsers.find(x => x.username === username);
  if (!u) return res.status(404).json({ success: false, message: 'User not found' });
  if (u.data) {
    try {
      existingData = typeof u.data === 'string' ? JSON.parse(u.data) : u.data;
    } catch (e) {}
  }

  const appendItems = (existing = [], incoming = []) => [
    ...(existing || []),
    ...(incoming || []).map((item, idx) => ({
      ...item,
      id: item.id ? (typeof item.id === 'string' ? item.id + '-restored-' + (idx + 1) : Date.now() + idx + Math.floor(Math.random() * 10000)) : (Date.now() + idx + Math.floor(Math.random() * 10000))
    }))
  ];

  const merged = {
    ...existingData,
    companyProfile: {
      ...(existingData.companyProfile || {}),
      ...(restoredPayload.companyProfile || {})
    },
    billingHistory: appendItems(existingData.billingHistory, restoredPayload.billingHistory),
    clientMaster: appendItems(existingData.clientMaster, restoredPayload.clientMaster),
    itemMaster: appendItems(existingData.itemMaster, restoredPayload.itemMaster),
    quotations: appendItems(existingData.quotations, restoredPayload.quotations),
    creditDebitNotes: appendItems(existingData.creditDebitNotes, restoredPayload.creditDebitNotes),
    purchases: appendItems(existingData.purchases, restoredPayload.purchases),
    expenses: appendItems(existingData.expenses, restoredPayload.expenses),
    payments: appendItems(existingData.payments, restoredPayload.payments),
    documents: appendItems(existingData.documents, restoredPayload.documents),
    employees: appendItems(existingData.employees, restoredPayload.employees),
    complianceRecords: appendItems(existingData.complianceRecords, restoredPayload.complianceRecords),
    complianceTasks: restoredPayload.complianceTasks && restoredPayload.complianceTasks.length > 0 ? restoredPayload.complianceTasks : (existingData.complianceTasks || []),
    lastRestoredAt: new Date().toISOString()
  };

  u.data = JSON.stringify(merged);
  return res.json({
    success: true,
    message: `Data appended successfully in memory for ${username}!`,
    mergedData: merged
  });
});

// ─────────────────────────────────────────────────────────────
// MARKETING DATA & STAFF CALLING ENDPOINTS (POSTGRESQL & MEMORY)
// ─────────────────────────────────────────────────────────────

// GET /api/marketing/data
app.get(['/api/marketing/data', '/marketing/data', '/api/api/marketing/data'], async (req, res) => {
  if (db) {
    try {
      const result = await db.query('SELECT data FROM marketing_store WHERE key=$1', ['marketing_master_data']);
      if (result.rows.length > 0 && result.rows[0].data) {
        const parsed = JSON.parse(result.rows[0].data);
        return res.json({ success: true, mode: 'postgresql', ...parsed });
      }
    } catch (e) {
      console.warn('DB marketing fetch error:', e.message);
    }
  }
  return res.json({ success: true, mode: db ? 'postgresql-empty' : 'in-memory', ...memMarketing });
});

// POST /api/marketing/data
app.post(['/api/marketing/data', '/marketing/data', '/api/api/marketing/data'], async (req, res) => {
  const { campaigns, leads, staff, targets, notices } = req.body;
  const payload = {
    campaigns: campaigns || [],
    leads: leads || [],
    staff: staff || [],
    targets: targets || [],
    notices: notices || [],
    updatedAt: new Date().toISOString()
  };
  const jsonStr = JSON.stringify(payload);

  if (db) {
    try {
      await db.query(`
        INSERT INTO marketing_store (key, data, updated_at)
        VALUES ('marketing_master_data', $1, NOW())
        ON CONFLICT (key) DO UPDATE SET data = $1, updated_at = NOW()
      `, [jsonStr]);
      return res.json({ success: true, message: 'Marketing data successfully saved to PostgreSQL database', mode: 'postgresql' });
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
    }
  }

  memMarketing = payload;
  return res.json({ success: true, message: 'Marketing data saved in-memory', mode: 'in-memory' });
});

// ─────────────────────────────────────────────────────────────
// STAFF ACCESS ACCOUNTS (OWNER CREATES AND APPROVES FROM THE MOBILE APP)
// ─────────────────────────────────────────────────────────────
const DASHBOARD_TABS = [
  'home',
  'customers',
  'sales',
  'purchases',
  'payments-tracker',
  'credit-ledger',
  'compliance-tracker',
  'payroll',
  'documents',
  'reports',
  'company-profile',
  'settings'
];
const STAFF_ROLES = ['Administrator', 'Accounting', 'Sales', 'Financial'];
const STAFF_STATUSES = ['pending', 'approved', 'denied', 'revoked'];
const DEFAULT_ROLE_PERMISSIONS = {
  Administrator: ['payroll', 'customers'],
  Accounting: DASHBOARD_TABS.filter(t => t !== 'company-profile' && t !== 'settings'),
  Sales: ['sales', 'credit-ledger', 'documents', 'customers', 'purchases'],
  Financial: ['home', 'sales', 'purchases', 'payments-tracker', 'credit-ledger', 'compliance-tracker', 'reports', 'documents']
};

function defaultPermissionsForRole(role) {
  const match = STAFF_ROLES.find(r => r.toLowerCase() === String(role || '').toLowerCase());
  return [...(DEFAULT_ROLE_PERMISSIONS[match || 'Accounting'] || DEFAULT_ROLE_PERMISSIONS.Accounting)];
}

function normalizePermissions(raw, role) {
  if (raw === null || raw === undefined || raw === '') return defaultPermissionsForRole(role);
  let list = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return defaultPermissionsForRole(role);
    }
  }
  if (!Array.isArray(list)) return defaultPermissionsForRole(role);
  const valid = new Set(DASHBOARD_TABS);
  return Array.from(new Set(list.map(t => String(t).trim()).filter(t => valid.has(t))));
}

function normalizeStaffRow(row) {
  const role = row.role;
  return {
    id: row.id,
    ownerUsername: row.owner_username !== undefined ? row.owner_username : row.ownerUsername,
    fullName: row.full_name !== undefined ? row.full_name : row.fullName,
    employeeId: row.employee_id !== undefined ? row.employee_id : row.employeeId,
    username: row.username,
    password: row.password,
    role,
    status: row.status,
    permissions: normalizePermissions(row.permissions, role),
    createdAt: row.created_at !== undefined ? row.created_at : row.createdAt,
    approvedAt: row.approved_at !== undefined ? row.approved_at : row.approvedAt
  };
}

// GET /api/staff/roles — roles, tab keys, and default tab access
app.get(['/api/staff/roles', '/api/api/staff/roles'], (_req, res) => {
  return res.json({
    success: true,
    roles: STAFF_ROLES,
    tabs: DASHBOARD_TABS,
    defaults: DEFAULT_ROLE_PERMISSIONS
  });
});

async function getOwnerParsedData(ownerUsername) {
  const cleanOwner = String(ownerUsername || '').trim().toLowerCase();
  if (db) {
    const r = await db.query('SELECT data FROM users WHERE LOWER(username)=LOWER($1) LIMIT 1', [cleanOwner]);
    if (r.rows.length === 0) return null;
    try {
      return r.rows[0].data ? (typeof r.rows[0].data === 'string' ? JSON.parse(r.rows[0].data) : r.rows[0].data) : {};
    } catch {
      return {};
    }
  }
  const u = memUsers.find(x => x.username.toLowerCase() === cleanOwner);
  if (!u) return null;
  try {
    return u.data ? (typeof u.data === 'string' ? JSON.parse(u.data) : u.data) : {};
  } catch {
    return {};
  }
}

async function saveOwnerParsedData(ownerUsername, parsedData) {
  const cleanOwner = String(ownerUsername || '').trim().toLowerCase();
  const str = JSON.stringify(parsedData || {});
  if (db) {
    await db.query('UPDATE users SET data=$1 WHERE LOWER(username)=LOWER($2)', [str, cleanOwner]);
    return;
  }
  const u = memUsers.find(x => x.username.toLowerCase() === cleanOwner);
  if (u) u.data = str;
}

function mapToStaffRole(rawRole) {
  const r = String(rawRole || '').trim().toLowerCase();
  if (!r) return 'Accounting';
  if (r.includes('admin') || r.includes('director') || r.includes('hr') || r.includes('manager')) return 'Administrator';
  if (r.includes('sale') || r.includes('marketing') || r.includes('bd')) return 'Sales';
  if (r.includes('finan') || r.includes('cfo') || r.includes('treas')) return 'Financial';
  if (r.includes('account') || r.includes('audit') || r.includes('tax') || r.includes('book')) return 'Accounting';
  const exact = STAFF_ROLES.find(s => s.toLowerCase() === r);
  return exact || 'Accounting';
}

function generateTempStaffPassword(len = 8) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += chars[crypto.randomInt(0, chars.length)];
  return out;
}

function matchesStaffAndEmployee(staff, emp) {
  if (!staff || !emp) return false;
  if (emp.staffId && String(emp.staffId) === String(staff.id)) return true;
  const sEmpId = String(staff.employeeId || '').trim().toLowerCase();
  const eEmpId = String(emp.employeeId || '').trim().toLowerCase();
  if (sEmpId && eEmpId && sEmpId === eEmpId) return true;
  const sName = String(staff.fullName || '').trim().toLowerCase();
  const eName = String(emp.name || '').trim().toLowerCase();
  if (sName && eName && sName === eName) return true;
  return false;
}

async function listOwnerStaffRaw(ownerUsername) {
  const cleanOwner = String(ownerUsername || '').trim().toLowerCase();
  if (db) {
    const result = await db.query(
      'SELECT * FROM staff_accounts WHERE LOWER(owner_username)=LOWER($1) ORDER BY created_at DESC',
      [cleanOwner]
    );
    return result.rows.map(normalizeStaffRow);
  }
  return memStaff.filter(s => String(s.ownerUsername || '').toLowerCase() === cleanOwner).slice().reverse().map(normalizeStaffRow);
}

async function uniqueStaffUsername(fullName, employeeId) {
  const base = (String(fullName || employeeId || 'staff').toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '').slice(0, 32)) || 'staff';
  let candidate = base;
  let suffix = 1;
  while (await staffCredentialsExist(candidate)) {
    suffix += 1;
    candidate = `${base}${suffix}`;
  }
  return candidate;
}

async function upsertEmployeeInOwnerData(ownerUsername, staffRecord) {
  const data = await getOwnerParsedData(ownerUsername);
  if (!data) return;
  const employees = Array.isArray(data.employees) ? [...data.employees] : [];
  const idx = employees.findIndex(e => matchesStaffAndEmployee(staffRecord, e));
  const today = new Date().toISOString().split('T')[0];
  if (idx >= 0) {
    employees[idx] = {
      ...employees[idx],
      staffId: String(staffRecord.id),
      employeeId: employees[idx].employeeId || staffRecord.employeeId || '',
      name: employees[idx].name || staffRecord.fullName || staffRecord.username,
      role: employees[idx].role || staffRecord.role || 'Staff',
      staffStatus: staffRecord.status,
      staffUsername: staffRecord.username
    };
  } else {
    employees.unshift({
      id: Date.now() + crypto.randomInt(0, 999),
      staffId: String(staffRecord.id),
      employeeId: staffRecord.employeeId || '',
      name: staffRecord.fullName || staffRecord.username,
      role: staffRecord.role || 'Staff',
      department: '',
      joiningDate: today,
      basic: 0,
      hra: 0,
      deductions: 0,
      netSalary: 0,
      pfEsi: false,
      pfUan: '',
      esiIp: '',
      status: 'Pending',
      paymentDate: today,
      staffStatus: staffRecord.status,
      staffUsername: staffRecord.username,
      source: 'mobile'
    });
  }
  data.employees = employees;
  await saveOwnerParsedData(ownerUsername, data);
}

async function removeEmployeeFromOwnerData(ownerUsername, staffRecord) {
  const data = await getOwnerParsedData(ownerUsername);
  if (!data || !Array.isArray(data.employees)) return;
  const next = data.employees.filter(e => !matchesStaffAndEmployee(staffRecord, e));
  if (next.length !== data.employees.length) {
    data.employees = next;
    await saveOwnerParsedData(ownerUsername, data);
  }
}

async function reconcileEmployeesAndStaff(ownerUsername, incomingEmployees = null, previousEmployees = null) {
  const cleanOwner = String(ownerUsername || '').trim().toLowerCase();
  let staffList = await listOwnerStaffRaw(cleanOwner);
  let employees = Array.isArray(incomingEmployees)
    ? incomingEmployees.map(e => ({ ...e }))
    : null;
  let employeesChanged = false;

  // 1) If web saved an explicit employees list, delete staff rows linked to removed employees
  if (Array.isArray(incomingEmployees) && Array.isArray(previousEmployees)) {
    const removed = previousEmployees.filter(
      prev => prev && !incomingEmployees.some(curr =>
        (curr.staffId && prev.staffId && String(curr.staffId) === String(prev.staffId)) ||
        String(curr.id) === String(prev.id)
      )
    );
    for (const rem of removed) {
      const linked = staffList.find(s => matchesStaffAndEmployee(s, rem));
      if (linked) {
        if (db) {
          await db.query('DELETE FROM staff_accounts WHERE id=$1', [linked.id]).catch(() => {});
        } else {
          memStaff = memStaff.filter(s => String(s.id) !== String(linked.id));
        }
        staffList = staffList.filter(s => String(s.id) !== String(linked.id));
      }
    }
  }

  // 2) Ensure every employee has a linked staff account (starts pending approval)
  if (Array.isArray(employees)) {
    for (let i = 0; i < employees.length; i++) {
      const emp = employees[i];
      if (!emp || (!emp.name && !emp.employeeId)) continue;
      let match = staffList.find(s => matchesStaffAndEmployee(s, emp));
      if (!match) {
        const fullName = String(emp.name || emp.employeeId || 'Employee').trim();
        const employeeId = String(emp.employeeId || '').trim();
        const role = mapToStaffRole(emp.role);
        const username = await uniqueStaffUsername(fullName, employeeId);
        const password = generateTempStaffPassword(8);
        const permissions = defaultPermissionsForRole(role);
        const now = new Date().toISOString();
        if (db) {
          try {
            const ins = await db.query(
              'INSERT INTO staff_accounts (owner_username, full_name, employee_id, username, password, role, status, permissions, approved_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
              [cleanOwner, fullName, employeeId, username, password, role, 'pending', JSON.stringify(permissions), null]
            );
            match = normalizeStaffRow(ins.rows[0]);
            staffList.unshift(match);
          } catch {}
        } else {
          match = { id: nextId++, ownerUsername: cleanOwner, fullName, employeeId, username, password, role, status: 'pending', permissions, createdAt: now, approvedAt: null };
          memStaff.push(match);
          staffList.unshift(match);
        }
      }
      if (match) {
        if (String(emp.staffId || '') !== String(match.id) || emp.staffStatus !== match.status || emp.staffUsername !== match.username) {
          employees[i] = { ...emp, staffId: String(match.id), staffStatus: match.status, staffUsername: match.username };
          employeesChanged = true;
        }
      }
    }

    // 3) On read reconciliation (previousEmployees === null), also add any staff missing from employees
    if (previousEmployees === null) {
      const today = new Date().toISOString().split('T')[0];
      for (const s of staffList) {
        if (!employees.some(e => matchesStaffAndEmployee(s, e))) {
          employees.unshift({
            id: Date.now() + crypto.randomInt(0, 9999),
            staffId: String(s.id),
            employeeId: s.employeeId || '',
            name: s.fullName || s.username,
            role: s.role || 'Staff',
            department: '',
            joiningDate: today,
            basic: 0,
            hra: 0,
            deductions: 0,
            netSalary: 0,
            pfEsi: false,
            pfUan: '',
            esiIp: '',
            status: 'Pending',
            paymentDate: today,
            staffStatus: s.status,
            staffUsername: s.username,
            source: 'mobile'
          });
          employeesChanged = true;
        }
      }
    }
  }

  return { staff: staffList, employees, employeesChanged };
}

async function staffCredentialsExist(username) {
  const uname = String(username).toLowerCase();
  if (db) {
    const u = await db.query('SELECT id FROM users WHERE LOWER(username)=LOWER($1)', [uname]);
    if (u.rows.length > 0) return true;
    const s = await db.query('SELECT id FROM staff_accounts WHERE LOWER(username)=LOWER($1)', [uname]);
    return s.rows.length > 0;
  }
  return memUsers.some(u => u.username === uname) || memStaff.some(s => s.username === uname);
}

// GET /api/staff?owner=username — list all staff accounts of a business owner (auto-synced with Payroll employees)
app.get(['/api/staff', '/api/api/staff'], async (req, res) => {
  const owner = String(req.query.owner || req.query.ownerUsername || '').trim().toLowerCase();
  if (!owner) return res.status(400).json({ success: false, message: 'owner query parameter is required' });
  try {
    const ownerData = await getOwnerParsedData(owner);
    const currentEmployees = ownerData && Array.isArray(ownerData.employees) ? ownerData.employees : [];
    const synced = await reconcileEmployeesAndStaff(owner, currentEmployees, null);
    if (ownerData && synced.employeesChanged) {
      ownerData.employees = synced.employees;
      await saveOwnerParsedData(owner, ownerData).catch(() => {});
    }
    return res.json({ success: true, staff: synced.staff });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
  }
});

// POST /api/staff — owner adds an employee account with a web role (starts pending approval)
app.post(['/api/staff', '/api/api/staff'], async (req, res) => {
  const body = req.body || {};
  const owner = String(body.ownerUsername || body.owner || '').trim().toLowerCase();
  const fullName = String(body.fullName || body.name || '').trim();
  const employeeId = String(body.employeeId || '').trim();
  const password = String(body.password || '').trim();
  const roleInput = String(body.role || 'Accounting').trim();
  const role = STAFF_ROLES.find(r => r.toLowerCase() === roleInput.toLowerCase()) || 'Accounting';
  const status = STAFF_STATUSES.includes(String(body.status || '').toLowerCase()) ? String(body.status).toLowerCase() : 'pending';
  const permissions = normalizePermissions(body.permissions, role);
  if (!owner || !fullName) return res.status(400).json({ success: false, message: 'ownerUsername and fullName are required' });
  if (!password) return res.status(400).json({ success: false, message: 'A login password is required' });

  try {
    let username = String(body.username || '').trim().toLowerCase().replace(/\s+/g, '');
    if (!username) {
      const base = (fullName || employeeId || 'staff').toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.+|\.+$/g, '').slice(0, 40) || 'staff';
      username = base;
      let suffix = 1;
      while (await staffCredentialsExist(username)) {
        suffix += 1;
        username = `${base}${suffix}`;
      }
    } else if (await staffCredentialsExist(username)) {
      return res.status(409).json({ success: false, message: `Login ID "${username}" is already in use` });
    }

    const now = new Date().toISOString();
    let createdStaff = null;
    if (db) {
      const inserted = await db.query(
        'INSERT INTO staff_accounts (owner_username, full_name, employee_id, username, password, role, status, permissions, approved_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *',
        [owner, fullName, employeeId, username, password, role, status, JSON.stringify(permissions), status === 'approved' ? now : null]
      );
      createdStaff = normalizeStaffRow(inserted.rows[0]);
    } else {
      const record = { id: nextId++, ownerUsername: owner, fullName, employeeId, username, password, role, status, permissions, createdAt: now, approvedAt: status === 'approved' ? now : null };
      memStaff.push(record);
      createdStaff = normalizeStaffRow(record);
    }
    await upsertEmployeeInOwnerData(owner, createdStaff).catch(() => {});
    return res.status(201).json({ success: true, staff: createdStaff });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
  }
});

// POST /api/staff/:id/permissions — update allowed web tabs (and optionally role) for a staff account
app.post(['/api/staff/:id/permissions', '/api/api/staff/:id/permissions'], async (req, res) => {
  const id = req.params.id;
  const body = req.body || {};
  const requestedRole = body.role ? STAFF_ROLES.find(r => r.toLowerCase() === String(body.role).trim().toLowerCase()) : null;
  if (!Array.isArray(body.permissions) && !requestedRole) {
    return res.status(400).json({ success: false, message: 'Provide permissions array or role to update' });
  }
  try {
    if (db) {
      const existing = await db.query('SELECT * FROM staff_accounts WHERE id=$1', [id]);
      if (existing.rows.length === 0) return res.status(404).json({ success: false, message: 'Staff account not found' });
      const nextRole = requestedRole || existing.rows[0].role;
      const nextPermissions = Array.isArray(body.permissions)
        ? normalizePermissions(body.permissions, nextRole)
        : defaultPermissionsForRole(nextRole);
      const updated = await db.query(
        'UPDATE staff_accounts SET role=$1, permissions=$2, updated_at=NOW() WHERE id=$3 RETURNING *',
        [nextRole, JSON.stringify(nextPermissions), id]
      );
      return res.json({ success: true, staff: normalizeStaffRow(updated.rows[0]) });
    }
    const record = memStaff.find(s => String(s.id) === String(id));
    if (!record) return res.status(404).json({ success: false, message: 'Staff account not found' });
    if (requestedRole) record.role = requestedRole;
    record.permissions = Array.isArray(body.permissions)
      ? normalizePermissions(body.permissions, record.role)
      : defaultPermissionsForRole(record.role);
    return res.json({ success: true, staff: normalizeStaffRow(record) });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
  }
});

// GET /api/staff/me?username=...&owner=... — fetch live status/role/permissions for a logged-in staff member
app.get(['/api/staff/me', '/api/api/staff/me'], async (req, res) => {
  const uname = String(req.query.username || '').trim().toLowerCase();
  const owner = String(req.query.owner || '').trim().toLowerCase();
  if (!uname || !owner) return res.status(400).json({ success: false, message: 'username and owner are required' });
  try {
    if (db) {
      const result = await db.query(
        'SELECT id, owner_username, full_name, employee_id, username, role, status, permissions FROM staff_accounts WHERE LOWER(username)=LOWER($1) AND LOWER(owner_username)=LOWER($2) LIMIT 1',
        [uname, owner]
      );
      if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'Staff account not found' });
      const s = result.rows[0];
      return res.json({
        success: true,
        staff: {
          id: s.id,
          ownerUsername: s.owner_username,
          fullName: s.full_name,
          employeeId: s.employee_id,
          username: s.username,
          role: s.role,
          status: s.status,
          permissions: normalizePermissions(s.permissions, s.role)
        }
      });
    }
    const s = memStaff.find(m => m.username === uname && m.ownerUsername === owner);
    if (!s) return res.status(404).json({ success: false, message: 'Staff account not found' });
    return res.json({
      success: true,
      staff: {
        id: s.id,
        ownerUsername: s.ownerUsername,
        fullName: s.fullName,
        employeeId: s.employeeId,
        username: s.username,
        role: s.role,
        status: s.status,
        permissions: normalizePermissions(s.permissions, s.role)
      }
    });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
  }
});

// POST /api/staff/:id/credentials — set or update a staff member's web login ID and/or password
app.post(['/api/staff/:id/credentials', '/api/api/staff/:id/credentials'], async (req, res) => {
  const id = req.params.id;
  const body = req.body || {};
  const hasUsername = body.username !== undefined && body.username !== null;
  const hasPassword = body.password !== undefined && body.password !== null;
  const nextUsername = hasUsername ? String(body.username).trim().toLowerCase().replace(/\s+/g, '') : null;
  const nextPassword = hasPassword ? String(body.password).trim() : null;

  if (!hasUsername && !hasPassword) {
    return res.status(400).json({ success: false, message: 'Provide username and/or password to update' });
  }
  if (hasUsername && !nextUsername) {
    return res.status(400).json({ success: false, message: 'Web login ID cannot be empty' });
  }
  if (hasPassword && nextPassword.length < 4) {
    return res.status(400).json({ success: false, message: 'Password must have at least 4 characters' });
  }

  try {
    if (db) {
      const existing = await db.query('SELECT * FROM staff_accounts WHERE id=$1', [id]);
      if (existing.rows.length === 0) return res.status(404).json({ success: false, message: 'Staff account not found' });
      const curr = existing.rows[0];
      const finalUsername = hasUsername ? nextUsername : curr.username;
      const finalPassword = hasPassword ? nextPassword : curr.password;

      if (hasUsername && finalUsername.toLowerCase() !== String(curr.username || '').toLowerCase()) {
        const ownerClash = await db.query('SELECT id FROM users WHERE LOWER(username)=LOWER($1)', [finalUsername]);
        if (ownerClash.rows.length > 0) {
          return res.status(409).json({ success: false, message: `Login ID "${finalUsername}" is already in use` });
        }
        const staffClash = await db.query('SELECT id FROM staff_accounts WHERE LOWER(username)=LOWER($1) AND id<>$2', [finalUsername, id]);
        if (staffClash.rows.length > 0) {
          return res.status(409).json({ success: false, message: `Login ID "${finalUsername}" is already in use` });
        }
      }

      const updated = await db.query(
        'UPDATE staff_accounts SET username=$1, password=$2, updated_at=NOW() WHERE id=$3 RETURNING *',
        [finalUsername, finalPassword, id]
      );
      const staff = normalizeStaffRow(updated.rows[0]);
      await upsertEmployeeInOwnerData(staff.ownerUsername, staff).catch(() => {});
      return res.json({ success: true, staff });
    }

    const record = memStaff.find(s => String(s.id) === String(id));
    if (!record) return res.status(404).json({ success: false, message: 'Staff account not found' });
    const finalUsername = hasUsername ? nextUsername : record.username;
    const finalPassword = hasPassword ? nextPassword : record.password;

    if (hasUsername && finalUsername.toLowerCase() !== String(record.username || '').toLowerCase()) {
      const ownerClash = memUsers.some(u => u.username.toLowerCase() === finalUsername);
      const staffClash = memStaff.some(s => String(s.id) !== String(id) && s.username.toLowerCase() === finalUsername);
      if (ownerClash || staffClash) {
        return res.status(409).json({ success: false, message: `Login ID "${finalUsername}" is already in use` });
      }
    }

    record.username = finalUsername;
    record.password = finalPassword;
    const staff = normalizeStaffRow(record);
    await upsertEmployeeInOwnerData(staff.ownerUsername, staff).catch(() => {});
    return res.json({ success: true, staff });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
  }
});

// POST /api/staff/:id/status — approve, deny, revoke or reset a staff account
app.post(['/api/staff/:id/status', '/api/api/staff/:id/status'], async (req, res) => {
  const id = req.params.id;
  const status = String(req.body?.status || '').trim().toLowerCase();
  if (!STAFF_STATUSES.includes(status)) return res.status(400).json({ success: false, message: `status must be one of: ${STAFF_STATUSES.join(', ')}` });
  try {
    if (db) {
      const updated = await db.query(
        'UPDATE staff_accounts SET status=$1, approved_at=$2, updated_at=NOW() WHERE id=$3 RETURNING *',
        [status, status === 'approved' ? new Date().toISOString() : null, id]
      );
      if (updated.rows.length === 0) return res.status(404).json({ success: false, message: 'Staff account not found' });
      return res.json({ success: true, staff: normalizeStaffRow(updated.rows[0]) });
    }
    const record = memStaff.find(s => String(s.id) === String(id));
    if (!record) return res.status(404).json({ success: false, message: 'Staff account not found' });
    record.status = status;
    record.approvedAt = status === 'approved' ? new Date().toISOString() : null;
    return res.json({ success: true, staff: normalizeStaffRow(record) });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
  }
});

// DELETE /api/staff/:id — remove a staff account (and linked Payroll employee)
app.delete(['/api/staff/:id', '/api/api/staff/:id'], async (req, res) => {
  const id = req.params.id;
  try {
    let removedStaff = null;
    if (db) {
      const deleted = await db.query('DELETE FROM staff_accounts WHERE id=$1 RETURNING *', [id]);
      if (deleted.rows.length === 0) return res.status(404).json({ success: false, message: 'Staff account not found' });
      removedStaff = normalizeStaffRow(deleted.rows[0]);
    } else {
      removedStaff = memStaff.find(s => String(s.id) === String(id)) || null;
      if (!removedStaff) return res.status(404).json({ success: false, message: 'Staff account not found' });
      memStaff = memStaff.filter(s => String(s.id) !== String(id));
    }
    if (removedStaff && removedStaff.ownerUsername) {
      await removeEmployeeFromOwnerData(removedStaff.ownerUsername, removedStaff).catch(() => {});
    }
    return res.json({ success: true });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
  }
});

// ─────────────────────────────────────────────────────────────
// MOBILE APP OTA UPDATE ENDPOINTS
// Put the newest triotax-owner.apk and version.json inside triotax-backend/mobile.
// ─────────────────────────────────────────────────────────────
const mobileDir = path.join(__dirname, 'mobile');
app.use('/api/app/files', express.static(mobileDir));

app.get(['/api/app/version', '/api/api/app/version'], (req, res) => {
  let info = { version: '1.0.0', notes: '', mandatory: false, apkFile: 'triotax-owner.apk', publishedAt: null };
  try {
    const versionFile = path.join(mobileDir, 'version.json');
    if (fs.existsSync(versionFile)) {
      info = { ...info, ...JSON.parse(fs.readFileSync(versionFile, 'utf8')) };
    }
  } catch (e) {
    console.warn('Could not read mobile version.json:', e.message);
  }
  let downloadUrl = null;
  let apkSize = 0;
  if (info.apkFile) {
    const apkPath = path.join(mobileDir, info.apkFile);
    if (fs.existsSync(apkPath)) {
      apkSize = fs.statSync(apkPath).size;
      const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
      const host = req.get('x-forwarded-host') || req.get('host');
      downloadUrl = `${proto}://${host}/api/app/files/${encodeURIComponent(info.apkFile)}`;
    }
  }
  return res.json({
    success: true,
    version: info.version,
    notes: info.notes || '',
    mandatory: !!info.mandatory,
    apkFile: info.apkFile || null,
    apkSize,
    downloadUrl,
    publishedAt: info.publishedAt || null
  });
});

// ─────────────────────────────────────────────────────────────
// MEDIA / FILE STORAGE ENDPOINTS (MinIO)
// ─────────────────────────────────────────────────────────────

// GET /api/media/health — check the MinIO bucket connection
app.get(['/api/media/health', '/media/health', '/api/api/media/health'], async (req, res) => {
  if (!minioConfig) {
    return res.status(503).json({ success: false, configured: false, connected: false, message: 'MinIO is not configured on this server' });
  }
  try {
    await ensureMinioBucket();
    return res.json({ success: true, configured: true, connected: true, bucket: minioConfig.bucket, endpoint: `${minioConfig.host}:${minioConfig.port}`, region: minioConfig.region });
  } catch (e) {
    return res.status(502).json({ success: false, configured: true, connected: false, bucket: minioConfig.bucket, endpoint: `${minioConfig.host}:${minioConfig.port}`, message: e.message });
  }
});

// POST /api/media/upload — upload an image or PDF as a base64 data URL to MinIO
// Body: { username, folder, filename, dataUrl }
app.post(['/api/media/upload', '/api/media', '/media/upload', '/api/api/media/upload'], async (req, res) => {
  if (!minioConfig) {
    return res.status(503).json({ success: false, message: 'File storage (MinIO) is not configured on the server. Set MINIO_ENDPOINT, MINIO_ACCESS_KEY, MINIO_SECRET_KEY and MINIO_BUCKET on the backend.' });
  }
  const { username, folder, filename, dataUrl } = req.body || {};
  const match = /^data:([a-z0-9.+/-]+);base64,([\s\S]+)$/i.exec(String(dataUrl || '').trim());
  if (!match) return res.status(400).json({ success: false, message: 'dataUrl must be a base64 data URL' });
  let mimeType = match[1].toLowerCase();
  if (mimeType === 'image/jpg' || mimeType === 'image/pjpeg') mimeType = 'image/jpeg';
  const ext = MEDIA_TYPES[mimeType];
  if (!ext) return res.status(400).json({ success: false, message: `Unsupported file type "${mimeType}". Allowed: PNG, JPG, WEBP, GIF, SVG, PDF` });
  let buffer;
  try {
    buffer = Buffer.from(match[2].replace(/\s/g, ''), 'base64');
  } catch (e) {
    return res.status(400).json({ success: false, message: 'Invalid base64 file data' });
  }
  if (!buffer.length) return res.status(400).json({ success: false, message: 'File is empty' });
  if (buffer.length > MEDIA_MAX_BYTES) return res.status(413).json({ success: false, message: 'File is too large (max 15 MB)' });

  const safeUser = String(username || 'common').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 60) || 'common';
  const safeFolder = String(folder || 'misc').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40) || 'misc';
  const baseName = String(filename || 'file').replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'file';
  const key = `${safeFolder}/${safeUser}/${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${baseName}.${ext}`;

  try {
    await putMinioObject(key, buffer, mimeType);
  } catch (e) {
    console.error('❌ Media upload failed:', e.message);
    return res.status(502).json({ success: false, message: 'Storage error: ' + e.message });
  }

  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'https').split(',')[0].trim();
  const host = req.get('x-forwarded-host') || req.get('host');
  const url = minioConfig.publicBase
    ? `${minioConfig.publicBase}/${minioConfig.bucket}/${key}`
    : `${proto}://${host}/api/media/file/${key}`;
  const record = {
    username: safeUser,
    folder: safeFolder,
    key,
    url,
    originalName: String(filename || `${baseName}.${ext}`).slice(0, 255),
    mimeType,
    size: buffer.length,
    createdAt: new Date().toISOString()
  };
  await saveMediaRecord(record);
  console.log(`📤 Media saved to MinIO: ${key} (${mimeType}, ${buffer.length} bytes)`);
  return res.status(201).json({ success: true, ...record, bucket: minioConfig.bucket });
});

// GET /api/media/file/:folder/:user/:name — stream a stored file back from MinIO
app.get(['/api/media/file/:folder/:user/:name', '/media/file/:folder/:user/:name', '/api/api/media/file/:folder/:user/:name'], async (req, res) => {
  if (!minioConfig) {
    return res.status(503).json({ success: false, message: 'File storage (MinIO) is not configured on the server' });
  }
  const { folder, user, name } = req.params;
  const key = `${folder}/${user}/${name}`;
  try {
    const obj = await getMinioObject(key);
    if (!obj) return res.status(404).json({ success: false, message: 'File not found' });
    const ext = (name.split('.').pop() || '').toLowerCase();
    const contentType = obj.contentType && obj.contentType !== 'application/octet-stream'
      ? obj.contentType
      : (MEDIA_EXT_TO_TYPE[ext] || 'application/octet-stream');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', obj.body.length);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    if (req.query.download) res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/["\\]/g, '')}"`);
    return res.send(obj.body);
  } catch (e) {
    console.error('❌ Media download failed:', e.message);
    return res.status(502).json({ success: false, message: 'Storage error: ' + e.message });
  }
});

// DELETE /api/media/file/:folder/:user/:name — remove a stored file
app.delete(['/api/media/file/:folder/:user/:name', '/media/file/:folder/:user/:name', '/api/api/media/file/:folder/:user/:name'], async (req, res) => {
  if (!minioConfig) {
    return res.status(503).json({ success: false, message: 'File storage (MinIO) is not configured on the server' });
  }
  const { folder, user, name } = req.params;
  const key = `${folder}/${user}/${name}`;
  try {
    const ok = await deleteMinioObject(key);
    await removeMediaRecord(key);
    if (!ok) return res.status(502).json({ success: false, message: 'Could not delete the file from storage' });
    return res.json({ success: true, message: 'File deleted' });
  } catch (e) {
    return res.status(502).json({ success: false, message: 'Storage error: ' + e.message });
  }
});

// GET /api/media/list?username=... — list stored media records
app.get(['/api/media/list', '/media/list', '/api/api/media/list'], async (req, res) => {
  const username = String(req.query.username || '').toLowerCase().replace(/[^a-z0-9_-]/g, '') || undefined;
  const files = await listMediaRecords(username);
  return res.json({ success: true, configured: !!minioConfig, bucket: minioConfig ? minioConfig.bucket : null, files });
});

// ─────────────────────────────────────────────────────────────
app.listen(port, () => {
  console.log(`\n🚀 TrioTax Backend running on port ${port}`);
  console.log(`   Mode: ${process.env.DATABASE_URL ? 'PostgreSQL' : 'In-Memory'}`);
  console.log(`   Storage: ${minioConfig ? 'MinIO (' + minioConfig.bucket + ')' : 'Not configured'}`);
  console.log(`   Health: http://localhost:${port}/api/health\n`);
});
