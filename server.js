const express = require('express');
const cors = require('cors');
const crypto = require('crypto');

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
let nextId = 1;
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

// POST /api/login
app.post(['/api/login', '/login', '/api/api/login'], async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ success: false, message: 'Username and password required' });

  if (db) {
    try {
      const result = await db.query('SELECT * FROM users WHERE username=$1 AND password=$2', [username, password]);
      if (result.rows.length === 0) return res.status(401).json({ success: false, message: 'Invalid username or password' });
      const user = result.rows[0];
      return res.json({ success: true, username: user.username, role: user.role });
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
    }
  }

  // In-memory fallback
  const user = memUsers.find(u => u.username === username && u.password === password);
  if (!user) return res.status(401).json({ success: false, message: 'Invalid username or password' });
  return res.json({ success: true, username: user.username, role: user.role });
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

// GET /api/users/:username/data
app.get(['/api/users/:username/data', '/users/:username/data', '/api/api/users/:username/data', '/api/backup/:username', '/backup/:username'], async (req, res) => {
  const { username } = req.params;
  if (db) {
    try {
      const result = await db.query('SELECT username, company_name, owner_name, email, contact, address, description, data FROM users WHERE username=$1', [username]);
      if (result.rows.length === 0) return res.status(404).json({ success: false, message: 'User not found' });
      const user = result.rows[0];
      const parsedData = user.data ? (typeof user.data === 'string' ? JSON.parse(user.data) : user.data) : {};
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

// POST /api/users/:username/data (Save full live user data)
app.post(['/api/users/:username/data', '/users/:username/data', '/api/api/users/:username/data'], async (req, res) => {
  const { username } = req.params;
  const payload = req.body.data || req.body;
  const dataToSave = JSON.stringify(payload);

  if (db) {
    try {
      await db.query('UPDATE users SET data=$1 WHERE username=$2', [dataToSave, username]);
      return res.json({ success: true, message: 'User data saved to PostgreSQL' });
    } catch (e) {
      return res.status(500).json({ success: false, message: 'Database error: ' + e.message });
    }
  }

  const u = memUsers.find(x => x.username === username);
  if (u) {
    u.data = dataToSave;
    return res.json({ success: true, message: 'User data saved in memory' });
  }
  return res.status(404).json({ success: false, message: 'User not found' });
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
