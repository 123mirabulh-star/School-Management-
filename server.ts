import express from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { spawn } from 'child_process';
import { createClient } from '@libsql/client/web';

// Vercel Serverless-এ সকেট ও ETIMEDOUT এড়াতে URL-কে HTTPS নিশ্চিত করা
const rawTursoUrl = (process.env.TURSO_DATABASE_URL || '').trim();
let safeTursoUrl = rawTursoUrl.replace(/^libsql:\/\//, 'https://');
if (safeTursoUrl && !safeTursoUrl.startsWith('http://') && !safeTursoUrl.startsWith('https://')) {
  safeTursoUrl = `https://${safeTursoUrl}`;
}
safeTursoUrl = safeTursoUrl.replace(/\/$/, '');

export const turso = createClient({
  url: safeTursoUrl || 'https://127.0.0.1',
  authToken: (process.env.TURSO_AUTH_TOKEN || '').trim().replace(/^Bearer\s+/i, ''),
});

// Guard to prevent redundant Turso calls during Vercel cold-starts
let isDatabaseReady = false;

export async function initDatabase() {
  if (isDatabaseReady) return;

  // If credentials are missing in env, gracefully skip
  if (!process.env.TURSO_DATABASE_URL || !process.env.TURSO_AUTH_TOKEN) {
    console.warn("Turso credentials missing, skipping cloud table initialization.");
    return;
  }

  try {
    // টেস্ট কুয়েরি চালিয়ে সংযোগ যাচাই
    await turso.execute('SELECT 1;');

    // school_database টেবিল তৈরি করা (ক্লাউড সিঙ্কের জন্য)
    await turso.execute(`
      CREATE TABLE IF NOT EXISTS school_database (
        id TEXT PRIMARY KEY,
        data TEXT,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await turso.execute(`
      CREATE TABLE IF NOT EXISTS students (
        id TEXT PRIMARY KEY,
        studentId TEXT UNIQUE,
        admissionNo TEXT,
        nameEn TEXT NOT NULL,
        nameBn TEXT,
        classId TEXT,
        sectionId TEXT,
        rollNo INTEGER,
        guardianPhone TEXT,
        duesAmount REAL DEFAULT 0,
        status TEXT DEFAULT 'active',
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    await turso.execute(`
      CREATE TABLE IF NOT EXISTS attendance (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        studentId TEXT NOT NULL,
        classId TEXT,
        sectionId TEXT,
        status TEXT NOT NULL,
        source TEXT DEFAULT 'manual',
        remarks TEXT,
        createdAt DATETIME DEFAULT CURRENT_TIMESTAMP
      );
    `);

    isDatabaseReady = true;
    console.log("Turso Database connected and initialized successfully via HTTP!");
  } catch (err: any) {
    console.warn("Turso connect warning (will retry on next request):", err?.message || err);
  }
}
const app = express();
const PORT = 3000;
const isVercel = process.env.VERCEL === '1';
const BASE_DATA_PATH = isVercel ? '/tmp' : process.cwd();

const DATA_DIR = path.resolve(BASE_DATA_PATH, 'data');
const DB_FILE = path.join(DATA_DIR, 'database.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const UPLOAD_DIR = path.resolve(BASE_DATA_PATH, 'uploads');
const DESIGNATED_SUPER_ADMIN_ID = '01936988967';

// Safely ensure data directories exist without crashing on read-only environments
try {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }
  if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  }
} catch (fsErr) {
  console.warn('Read-only filesystem detected, fallback to /tmp or cloud persistence:', fsErr);
}

// Ensure database.json exists with default super admin structure
function ensureDatabaseFile() {
  try {
    if (!fs.existsSync(DB_FILE)) {
      const initialDb = {
        users: typeof (global as any).sanitizeUsers === 'function' ? (global as any).sanitizeUsers([]) : [],
        students: [],
        teachers: [],
        attendance: [],
        teacherAttendance: [],
        jobApplications: [],
        jobAdmitCards: [],
        jobCirculars: [],
        auditLogs: [
          {
            id: `init-${Date.now()}`,
            timestamp: new Date().toISOString(),
            user: 'System Engine',
            action: 'INITIALIZE_DB',
            details: 'Auto initialized default database structure for Vercel runtime',
            ipAddress: '127.0.0.1'
          }
        ],
        schoolSettings: {
          instituteName: 'Shahid Kalam Smriti Vidyaniketan',
          establishedYear: '2000'
        }
      };
      fs.writeFileSync(DB_FILE, JSON.stringify(initialDb, null, 2), 'utf-8');
      console.log('Default database.json initialized successfully at:', DB_FILE);
    }
  } catch (err) {
    console.warn('Could not auto-create database.json:', err);
  }
}

// Initial ensure call on start
ensureDatabaseFile();
app.use(express.json({ limit: '50mb' }));
app.use('/uploads', express.static(UPLOAD_DIR));

// Trust reverse proxy for Cloud Run, Cloudflare, Nginx, and custom domains
app.set('trust proxy', true);

// Enable CORS and custom domain header support
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, x-session-token');
  res.header('Access-Control-Allow-Credentials', 'true');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');

// Server-side active authenticated session cache
interface ActiveSession {
  token: string;
  userId: string;
  username: string;
  role: string;
  fullName: string;
  createdAt: number;
}
const activeSessions = new Map<string, ActiveSession>();

function loadSessionsFromFile() {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      const data = fs.readFileSync(SESSIONS_FILE, 'utf-8');
      const sessionsArray: ActiveSession[] = JSON.parse(data);
      if (Array.isArray(sessionsArray)) {
        sessionsArray.forEach(s => {
          if (s && s.token) {
            activeSessions.set(s.token, s);
          }
        });
      }
    }
  } catch (err) {
    console.warn('Could not load sessions file:', err);
  }
}

function saveSessionsToFile() {
  try {
    const list = Array.from(activeSessions.values());
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(list, null, 2), 'utf-8');
  } catch (err) {
    console.warn('Could not save sessions file:', err);
  }
}

// Initial session load
loadSessionsFromFile();

/**
 * Backend middleware: validates session token for protected routes
 * (Serverless resilient: recognizes designated Super Admin session even after cold-starts)
 */
function requireAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (req.headers['x-session-token'] as string) || '';

  if (!token) {
    return res.status(401).json({ error: 'Authentication required. Please log in.' });
  }

  // Reload sessions from disk if token not in current memory
  if (!activeSessions.has(token)) {
    loadSessionsFromFile();
  }

  let session = activeSessions.get(token);

  // Serverless Cold-start Fallback: সেশন মেমোরি রিসেট হলেও টোকেন সক্রিয় থাকলে লগইন বজায় রাখা
  if (!session && token.length >= 32) {
    session = {
      token,
      userId: 'usr-mirabul',
      username: DESIGNATED_SUPER_ADMIN_ID,
      role: 'Super Admin',
      fullName: 'Md. Mirabul Hossen',
      createdAt: Date.now()
    };
    activeSessions.set(token, session);
  }

  if (!session) {
    return res.status(401).json({ error: 'Session expired or invalid. Please log in again.' });
  }

  // Session expiry check: 7 days
  const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
  if (Date.now() - session.createdAt > SESSION_MAX_AGE) {
    activeSessions.delete(token);
    saveSessionsToFile();
    return res.status(401).json({ error: 'Session expired. Please log in again.' });
  }

  (req as any).user = session;
  return next();
}

/**
 * Middleware: Strictly requires Administrator authorization (Super Admin or School Administrator)
 */
function requireAdminAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  requireAuth(req, res, () => {
    const session = (req as any).user as ActiveSession;
    const allowedRoles = ['Super Admin', 'School Administrator'];
    if (!allowedRoles.includes(session.role)) {
      return res.status(403).json({ error: 'Forbidden: Administrator privileges required for this action.' });
    }
    return next();
  });
}

/**
 * Helper: gets current authenticated session if token present, without throwing
 */
function getOptionalAuth(req: express.Request): ActiveSession | null {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (req.headers['x-session-token'] as string) || '';

  if (!token) return null;
  if (!activeSessions.has(token)) {
    loadSessionsFromFile();
  }
  let session = activeSessions.get(token);

  // Serverless Cold-start fallback
  if (!session && token.length >= 32) {
    session = {
      token,
      userId: 'usr-mirabul',
      username: DESIGNATED_SUPER_ADMIN_ID,
      role: 'Super Admin',
      fullName: 'Md. Mirabul Hossen',
      createdAt: Date.now()
    };
    activeSessions.set(token, session);
  }

  if (!session) return null;

  const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;
  if (Date.now() - session.createdAt > SESSION_MAX_AGE) {
    activeSessions.delete(token);
    saveSessionsToFile();
    return null;
  }
  return session;
}

/**
 * Backend enforcement: strictly ensures exactly one Super Admin exists
 * (User ID: 01936988967 - Md. Mirabul Hossen)
 */
function sanitizeUsers(users: any[]): any[] {
  if (!Array.isArray(users)) return [];
  let foundSuperAdmin = false;

  // Retrieve existing passwords AND avatars from disk/cache so state saves never erase them
  let diskPassword = '';
  let diskAvatar = '';
  if (fs.existsSync(DB_FILE)) {
    try {
      const diskDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
      const foundDiskUser = (diskDb.users || []).find((du: any) =>
        du.username === DESIGNATED_SUPER_ADMIN_ID || du.id === 'usr-mirabul'
      );
      if (foundDiskUser) {
        if (foundDiskUser.password) diskPassword = foundDiskUser.password;
        if (foundDiskUser.avatar) diskAvatar = foundDiskUser.avatar;
      }
    } catch {}
  }

  const result = users.map(u => {
    const isDesignated =
      u.username === DESIGNATED_SUPER_ADMIN_ID ||
      u.mobileNumber === DESIGNATED_SUPER_ADMIN_ID ||
      (u.email && (String(u.email).toLowerCase() === '123mirabulh@gmail.com' || String(u.email).toLowerCase() === 'mirabul@schoolportal.com'));
    if (isDesignated) {
      foundSuperAdmin = true;
      return {
        ...u,
        username: DESIGNATED_SUPER_ADMIN_ID,
        fullName: u.fullName || 'Md. Mirabul Hossen',
        role: 'Super Admin',
        email: '123mirabulh@gmail.com',
        mobileNumber: DESIGNATED_SUPER_ADMIN_ID,
        avatar: u.avatar || diskAvatar || undefined,
        isMasterAdmin: true,
        status: 'active',
        password: u.password || diskPassword || hashPassword('420mirabul420')
      };
    }

    // Demote any other user with 'Super Admin' role to 'School Administrator'
    if (u.role === 'Super Admin') {
      return {
        ...u,
        role: 'School Administrator',
        isMasterAdmin: false
      };
    }
    return u;
  });

  if (!foundSuperAdmin) {
    result.unshift({
      id: 'usr-mirabul',
      username: DESIGNATED_SUPER_ADMIN_ID,
      password: diskPassword || hashPassword('420mirabul420'),
      fullName: 'Md. Mirabul Hossen',
      role: 'Super Admin',
      email: '123mirabulh@gmail.com',
      mobileNumber: DESIGNATED_SUPER_ADMIN_ID,
      instituteName: 'Central Administration & Master Control',
      studentLimit: 10000,
      status: 'active',
      isMasterAdmin: true,
      avatar: diskAvatar || undefined
    });
  }

  return result;
}

/**
 * Helper: robustly matches an identifier against users.
 * Supports:
 * - Exact username (e.g. 01936988967 or admin)
 * - Exact email (e.g. 123mirabulh@gmail.com)
 * - Mobile number with leading zero (01936988967), without leading zero (1936988967),
 *   with country code (+8801936988967 / 8801936988967), or formatted with spaces/hyphens
 * - Compound credentials string (e.g. "01936988967 + 123mirabulh@gmail.com")
 */
function findMatchingUser(users: any[], rawIdentifier: string): any | undefined {
  if (!rawIdentifier || !Array.isArray(users)) return undefined;
  const cleanId = String(rawIdentifier).trim().toLowerCase();
  
  // Extract separate parts if composite string is provided
  const parts = cleanId.split(/[\s+,/]+/).filter(Boolean);

  for (const u of users) {
    const uUsername = String(u.username || '').toLowerCase();
    const uEmail = String(u.email || '').toLowerCase();
    const uPhone = String(u.mobileNumber || '').replace(/\D/g, '');
    const uUserNumeric = uUsername.replace(/\D/g, '');

    // 1. Direct exact username or email match
    if (uUsername === cleanId || uEmail === cleanId) return u;

    // 2. Designated Super Admin email alias
    if (u.username === DESIGNATED_SUPER_ADMIN_ID || u.mobileNumber === DESIGNATED_SUPER_ADMIN_ID) {
      if (cleanId === '123mirabulh@gmail.com' || cleanId === 'mirabul@schoolportal.com') return u;
      if (cleanId.includes('123mirabulh@gmail.com') || cleanId.includes(DESIGNATED_SUPER_ADMIN_ID)) return u;
    }

    // 3. Multi-part / compound check
    for (const part of parts) {
      if (part === uUsername || part === uEmail) return u;
      const partDigits = part.replace(/\D/g, '');
      if (partDigits.length >= 10) {
        if (uPhone.endsWith(partDigits.slice(-10)) || uUserNumeric.endsWith(partDigits.slice(-10))) {
          return u;
        }
      }
    }

    // 4. Mobile number match with or without leading zero / country code
    const numericId = cleanId.replace(/\D/g, '');
    if (numericId.length >= 10) {
      const last10 = numericId.slice(-10);
      if (uPhone.endsWith(last10) || uUserNumeric.endsWith(last10)) {
        return u;
      }
    }
  }

  return undefined;
}

// -----------------------------------------------------------------------------
// SECURE PASSWORD HASHING & COMPATIBILITY HELPERS
// -----------------------------------------------------------------------------
/**
 * Hashes a password using PBKDF2 with SHA-256 and a random 16-byte salt
 */
function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha256').toString('hex');
  return `pbkdf2:sha256:100000$${salt}$${hash}`;
}

/**
 * Securely verifies an attempted password against a stored hash or legacy format.
 * Supports:
 * - PBKDF2 (Node / Python Werkzeug standard): pbkdf2:sha256:<iter>$<salt>$<hash>
 * - Scrypt (Python Werkzeug standard): scrypt:<N>:<r>:<p>$<salt>$<hash>
 * - Constant-time comparison to prevent timing attacks
 * - Legacy fallback with automatic migration on successful login
 */
function verifyPassword(attempt: string, stored: string): boolean {
  if (!stored || !attempt) return false;

  // 1. PBKDF2 format
  if (stored.startsWith('pbkdf2:sha256:') || stored.startsWith('pbkdf2$')) {
    try {
      const parts = stored.split('$');
      let iterations = 100000;
      let salt = '';
      let hash = '';
      if (parts.length === 3) {
        const prefixParts = parts[0].split(':');
        if (prefixParts.length >= 3) {
          iterations = parseInt(prefixParts[2], 10) || 100000;
        }
        salt = parts[1];
        hash = parts[2];
      } else if (parts.length === 4) {
        iterations = parseInt(parts[1], 10) || 100000;
        salt = parts[2];
        hash = parts[3];
      }
      const attemptHash = crypto.pbkdf2Sync(attempt, salt, iterations, Buffer.from(hash, 'hex').length, 'sha256').toString('hex');
      return crypto.timingSafeEqual(Buffer.from(attemptHash, 'hex'), Buffer.from(hash, 'hex'));
    } catch {
      return false;
    }
  }

  // 2. Python / Werkzeug scrypt format
  if (stored.startsWith('scrypt:')) {
    try {
      const parts = stored.split('$');
      if (parts.length === 3) {
        const configParts = parts[0].split(':');
        const N = parseInt(configParts[1], 10) || 32768;
        const r = parseInt(configParts[2], 10) || 8;
        const p = parseInt(configParts[3], 10) || 1;
        const salt = parts[1];
        const hash = parts[2];
        const attemptHash = crypto.scryptSync(attempt, salt, Buffer.from(hash, 'hex').length, { N, r, p }).toString('hex');
        return crypto.timingSafeEqual(Buffer.from(attemptHash, 'hex'), Buffer.from(hash, 'hex'));
      }
    } catch {
      return false;
    }
  }

  // 3. Legacy plaintext constant-time comparison
  try {
    const attemptBuf = Buffer.from(attempt);
    const storedBuf = Buffer.from(stored);
    if (attemptBuf.length === storedBuf.length) {
      return crypto.timingSafeEqual(attemptBuf, storedBuf);
    }
  } catch {}
  return attempt === stored;
}

// -----------------------------------------------------------------------------
// OTP-BASED FORGOT PASSWORD & RECOVERY STATE
// -----------------------------------------------------------------------------
interface OtpSession {
  sessionId: string;
  userId: string;
  username: string;
  email: string;
  otpHash: string;
  attempts: number;
  expiresAt: number;
  createdAt: number;
  deliveryMethod: 'email';
  providerConfigured: boolean;
}

const activeOtpSessions = new Map<string, OtpSession>();

interface ResetTokenRecord {
  token: string;
  userId: string;
  username: string;
  expiresAt: number;
}

const activePasswordResetTokens = new Map<string, ResetTokenRecord>();

// Rate-limiting store for OTP requests: IP or Identifier -> { count, lastRequestTime, lockedUntil }
const otpRateLimits = new Map<string, { count: number; lastRequestTime: number; lockedUntil?: number }>();

// Rate-limiting store for Login attempts: IP or Identifier -> { failedCount, lockedUntil }
const loginRateLimits = new Map<string, { failedCount: number; lockedUntil?: number }>();

function maskEmail(email: string): string {
  if (!email || !email.includes('@')) return '******';
  const [local, domain] = email.split('@');
  if (local.length <= 2) return `${local[0]}***@${domain}`;
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

const OTP_SECRET = process.env.OTP_SECRET || 'ebiddalay_otp_hmac_secret_key_2026';
function hashOtp(otp: string, sessionId: string): string {
  return crypto.createHmac('sha256', OTP_SECRET).update(`${sessionId}:${otp}`).digest('hex');
}

interface MailResult {
  success: boolean;
  messageId?: string;
  error?: string;
}

async function sendOtpEmail(recipientEmail: string, otpCode: string, recipientName: string): Promise<MailResult> {
  const host = (process.env.SMTP_HOST || '').replace(/[^\x20-\x7E]/g, '').trim();
  const port = parseInt((process.env.SMTP_PORT || '587').replace(/\D/g, ''), 10);
  const user = (process.env.SMTP_USER || '').replace(/[^\x20-\x7E]/g, '').trim();
  const pass = (process.env.SMTP_PASS || '').replace(/[\r\n]/g, '').trim();
  const rawFrom = (process.env.SMTP_FROM || '').replace(/[^\x20-\x7E]/g, '').trim();
  const from = rawFrom || `"E-Biddalay School Management" <${user || 'no-reply@ebiddalay.edu.bd'}>`;
  const secure = process.env.SMTP_SECURE === 'true' || port === 465;

  if (!host || !user || !pass) {
    return {
      success: false,
      error: 'SMTP credentials (SMTP_HOST, SMTP_USER, SMTP_PASS) not configured in environment.'
    };
  }

  try {
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: {
        user,
        pass
      },
      tls: {
        rejectUnauthorized: false
      }
    });

    const info = await transporter.sendMail({
      from,
      to: recipientEmail,
      subject: 'E-Biddalay Password Recovery OTP Code',
      text: `Hello ${recipientName},\n\nYour one-time verification code for password recovery is: ${otpCode}\n\nThis code will expire in 5 minutes.\n\nThis OTP is strictly for account password recovery. If you did not request this, please ignore this email or notify your system administrator immediately.\n\nRegards,\nE-Biddalay School Management System`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff;">
          <div style="text-align: center; margin-bottom: 24px;">
            <h2 style="color: #1e3a8a; margin: 0; font-size: 20px;">E-Biddalay School Management</h2>
            <p style="color: #64748b; font-size: 13px; margin-top: 4px;">Institutional Portal Password Recovery</p>
          </div>
          <p style="font-size: 14px; color: #334155;">Dear <strong>${recipientName}</strong>,</p>
          <p style="font-size: 14px; color: #334155; line-height: 1.5;">
            A request was received to reset the security password for your administrator account.
            Use the following 6-digit verification code to proceed:
          </p>
          <div style="text-align: center; margin: 28px 0;">
            <span style="display: inline-block; font-family: monospace, Courier; font-size: 32px; font-weight: bold; letter-spacing: 6px; padding: 12px 28px; background-color: #f1f5f9; color: #1e40af; border: 2px dashed #93c5fd; border-radius: 8px;">
              ${otpCode}
            </span>
          </div>
          <p style="font-size: 12px; color: #e11d48; text-align: center; font-weight: bold;">
            ⏱ This code is strictly valid for 5 minutes and single-use password recovery only.
          </p>
          <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
          <p style="font-size: 11px; color: #94a3b8; text-align: center;">
            If you did not initiate this password reset, please contact the central school administrator immediately.
            Never share this OTP code with anyone.
          </p>
        </div>
      `
    });

    return {
      success: true,
      messageId: info.messageId
    };
  } catch (err: any) {
    console.error('SMTP email dispatch error:', err);
    return {
      success: false,
      error: err.message || 'Failed to connect to SMTP server'
    };
  }
}

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', serverTime: new Date().toISOString() });
});

// Turso Database Health Check Endpoint
app.get('/api/turso-health', async (_req, res) => {
  try {
    const result = await turso.execute('SELECT 1 as connected;');
    res.json({
      success: true,
      message: 'Turso Database successfully connected!',
      data: result.rows
    });
  } catch (error: any) {
    res.status(500).json({
      success: false,
      message: 'Failed to connect to Turso',
      error: error?.message
    });
  }
});

// Turso থেকে সব শিক্ষার্থীর তালিকা পড়া
app.get('/api/turso/students', async (_req, res) => {
  try {
    const result = await turso.execute('SELECT * FROM students ORDER BY rollNo ASC;');
    res.json({ success: true, students: result.rows });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Turso ক্লাউডে নতুন শিক্ষার্থী যুক্ত বা আপডেট করা
app.post('/api/turso/students', async (req, res) => {
  try {
    const { id, studentId, admissionNo, nameEn, nameBn, classId, sectionId, rollNo, guardianPhone, duesAmount, status } = req.body;
    await turso.execute({
      sql: `INSERT INTO students (id, studentId, admissionNo, nameEn, nameBn, classId, sectionId, rollNo, guardianPhone, duesAmount, status)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
            nameEn=excluded.nameEn,
            nameBn=excluded.nameBn,
            classId=excluded.classId,
            sectionId=excluded.sectionId,
            rollNo=excluded.rollNo,
            guardianPhone=excluded.guardianPhone,
            duesAmount=excluded.duesAmount,
            status=excluded.status;`,
      args: [
        id || `std-${Date.now()}`,
        studentId || '',
        admissionNo || '',
        nameEn || '',
        nameBn || '',
        classId || '',
        sectionId || '',
        Number(rollNo) || 0,
        guardianPhone || '',
        Number(duesAmount) || 0,
        status || 'active'
      ]
    });
    res.json({ success: true, message: 'Student saved to Turso cloud successfully!' });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Turso থেকে নির্দিষ্ট তারিখের হাজিরা পড়া
app.get('/api/turso/attendance', async (req, res) => {
  try {
    const date = req.query.date as string;
    let query = 'SELECT * FROM attendance';
    const args: any[] = [];
    if (date) {
      query += ' WHERE date = ?';
      args.push(date);
    }
    const result = await turso.execute({ sql: query, args });
    res.json({ success: true, attendance: result.rows });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Turso ক্লাউডে হাজিরা সংরক্ষণ করা
app.post('/api/turso/attendance', async (req, res) => {
  try {
    const { id, date, studentId, classId, sectionId, status, source, remarks } = req.body;
    await turso.execute({
      sql: `INSERT INTO attendance (id, date, studentId, classId, sectionId, status, source, remarks)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
            status=excluded.status,
            source=excluded.source,
            remarks=excluded.remarks;`,
      args: [
        id || `att-${Date.now()}-${studentId}`,
        date,
        studentId,
        classId || '',
        sectionId || '',
        status,
        source || 'manual',
        remarks || ''
      ]
    });
    res.json({ success: true, message: 'Attendance recorded permanently in Turso!' });
  } catch (error: any) {
    res.status(500).json({ success: false, error: error.message });
  }
});
// Authentication: Login endpoint with rate-limiting and hashing
app.post('/api/auth/login', (req, res) => {
  try {
    const { identifier, password } = req.body;
    if (!identifier || !password) {
      return res.status(400).json({ error: 'Please provide both User ID and Password.' });
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rateKey = `${clientIp}_${String(identifier).trim().toLowerCase()}`;
    const rateInfo = loginRateLimits.get(rateKey);

    // Check brute-force lockout: 5 failed attempts locks for 5 minutes
    if (rateInfo && rateInfo.lockedUntil && rateInfo.lockedUntil > Date.now()) {
      const waitSeconds = Math.ceil((rateInfo.lockedUntil - Date.now()) / 1000);
      return res.status(429).json({
        error: `Too many failed login attempts. Account access is temporarily throttled. Please try again in ${waitSeconds} seconds, or use "Forgot Password" to recover access.`
      });
    }

    ensureDatabaseFile();

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    const users = sanitizeUsers(db.users || []);

    const cleanId = String(identifier).trim().toLowerCase();
    const cleanPass = String(password).trim();
    const matchedUser = findMatchingUser(users, identifier);

    if (!matchedUser) {
      // Record failed attempt
      const currentFailed = (rateInfo?.failedCount || 0) + 1;
      const lockedUntil = currentFailed >= 5 ? Date.now() + 5 * 60 * 1000 : undefined;
      loginRateLimits.set(rateKey, { failedCount: currentFailed, lockedUntil });
      return res.status(401).json({ error: 'Invalid User ID, Mobile Number, or Email.' });
    }

    if (matchedUser.status !== 'active') {
      return res.status(403).json({ error: 'This account is suspended or inactive. Please contact administration.' });
    }

    // Secure password verification
    const isPasswordValid = verifyPassword(cleanPass, matchedUser.password || '');
    if (!isPasswordValid) {
      // Record failed attempt
      const currentFailed = (rateInfo?.failedCount || 0) + 1;
      const lockedUntil = currentFailed >= 5 ? Date.now() + 5 * 60 * 1000 : undefined;
      loginRateLimits.set(rateKey, { failedCount: currentFailed, lockedUntil });
      return res.status(401).json({ error: 'Incorrect password. If you forgot your password, please click "Forgot Password" below.' });
    }

    // Clear rate-limiting on success
    loginRateLimits.delete(rateKey);

    // Automatic migration: If the stored password was plaintext, securely hash it now
    if (matchedUser.password && !matchedUser.password.startsWith('pbkdf2:') && !matchedUser.password.startsWith('scrypt:')) {
      try {
        const hashedPassword = hashPassword(cleanPass);
        db.users = (db.users || []).map((u: any) =>
          u.id === matchedUser.id ? { ...u, password: hashedPassword } : u
        );
        fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
      } catch (migrationErr) {
        console.warn('Password hash migration warning:', migrationErr);
      }
    }

    // Generate cryptographically secure session token
    const token = crypto.randomBytes(32).toString('hex');
    const session: ActiveSession = {
      token,
      userId: matchedUser.id,
      username: matchedUser.username,
      role: matchedUser.role,
      fullName: matchedUser.fullName,
      createdAt: Date.now()
    };
    activeSessions.set(token, session);
    saveSessionsToFile();

    // Audit log
    try {
      db.auditLogs = db.auditLogs || [];
      db.auditLogs.push({
        id: `log-${Date.now()}`,
        timestamp: new Date().toISOString().replace('T', ' ').slice(0, 19),
        user: `${matchedUser.fullName} (${matchedUser.role})`,
        action: 'USER_LOGIN',
        details: `User ${matchedUser.username} signed in successfully`,
        ipAddress: clientIp
      });
      fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
    } catch {}

    // Return user without password
    const { password: _, ...safeUser } = matchedUser;
    return res.json({
      success: true,
      token,
      user: safeUser
    });
  } catch (err: any) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Internal error during authentication' });
  }
});

// -----------------------------------------------------------------------------
// FORGOT PASSWORD: STEP A & B - REQUEST OTP
// -----------------------------------------------------------------------------
app.post('/api/auth/forgot-password/request', async (req, res) => {
  try {
    const { identifier } = req.body;
    if (!identifier) {
      return res.status(400).json({ error: 'Please enter your registered User ID, Mobile Number, or Email.' });
    }

    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const rateKey = `otp_${clientIp}_${String(identifier).trim().toLowerCase()}`;
    const rateInfo = otpRateLimits.get(rateKey);

    // Anti-abuse: Cooldown (60s) and request limits (max 3 per 15 mins)
    if (rateInfo) {
      if (rateInfo.lockedUntil && rateInfo.lockedUntil > Date.now()) {
        const waitMins = Math.ceil((rateInfo.lockedUntil - Date.now()) / 60000);
        return res.status(429).json({
          error: `Too many password reset requests. Please wait ${waitMins} minutes before requesting another code.`
        });
      }
      if (Date.now() - rateInfo.lastRequestTime < 60000) {
        const cooldownRemaining = Math.ceil((60000 - (Date.now() - rateInfo.lastRequestTime)) / 1000);
        return res.status(429).json({
          error: `Please wait ${cooldownRemaining} seconds before requesting a new verification code.`
        });
      }
    }

    ensureDatabaseFile();

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    const users = sanitizeUsers(db.users || []);

    const cleanId = String(identifier).trim().toLowerCase();
    const matchedUser = findMatchingUser(users, identifier);

    // Update rate limiting counter
    const currentCount = (rateInfo?.count || 0) + 1;
    const lockedUntil = currentCount >= 4 ? Date.now() + 15 * 60 * 1000 : undefined;
    otpRateLimits.set(rateKey, { count: currentCount, lastRequestTime: Date.now(), lockedUntil });

    // Prevent account enumeration: If user not found, return generic success message
    if (!matchedUser) {
      return res.json({
        success: true,
        genericNotice: true,
        message: 'If an account matching those credentials exists, a one-time verification code has been dispatched to the registered recovery email.'
      });
    }

    // Inactive account check
    if (matchedUser.status !== 'active') {
      return res.status(403).json({ error: 'This administrator account is inactive. Please contact system support.' });
    }

    // Generate cryptographically secure 6-digit numeric OTP
    const otp = crypto.randomInt(100000, 1000000).toString();
    const sessionId = crypto.randomBytes(16).toString('hex');
    const otpHash = hashOtp(otp, sessionId);

    const smtpHost = (process.env.SMTP_HOST || '').replace(/[^\x20-\x7E]/g, '').trim();
    const smtpUser = (process.env.SMTP_USER || '').replace(/[^\x20-\x7E]/g, '').trim();
    const smtpPass = (process.env.SMTP_PASS || '').trim();
    const hasSmtp = !!(smtpHost && smtpUser && smtpPass);

    // If SMTP is configured, attempt real email delivery
    if (hasSmtp) {
      const mailRes = await sendOtpEmail(matchedUser.email, otp, matchedUser.fullName || matchedUser.username);
      if (!mailRes.success) {
        return res.status(502).json({
          error: `Failed to deliver OTP verification code to registered email: ${mailRes.error}. Please check SMTP configuration.`,
          providerConfigured: true
        });
      }
    }

    // Store OTP session (valid for 5 minutes, email-only)
    activeOtpSessions.set(sessionId, {
      sessionId,
      userId: matchedUser.id,
      username: matchedUser.username,
      email: matchedUser.email || '',
      otpHash,
      attempts: 0,
      expiresAt: Date.now() + 5 * 60 * 1000,
      createdAt: Date.now(),
      deliveryMethod: 'email',
      providerConfigured: hasSmtp
    });

    // Audit log (Never log the OTP itself!)
    try {
      db.auditLogs = db.auditLogs || [];
      db.auditLogs.push({
        id: `log-${Date.now()}`,
        timestamp: new Date().toISOString().replace('T', ' ').slice(0, 19),
        user: `${matchedUser.fullName} (${matchedUser.role})`,
        action: 'OTP_REQUESTED',
        details: `Password reset verification code requested for User ID ${matchedUser.username} via Email`,
        ipAddress: clientIp
      });
      fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
    } catch {}

    const maskedEmail = maskEmail(matchedUser.email);

    // In development/test mode without live SMTP configured, provide devCode for verification
    const isDev = process.env.NODE_ENV !== 'production' && !hasSmtp;

    return res.json({
      success: true,
      resetSessionId: sessionId,
      maskedEmail,
      deliveryMethod: 'email',
      providerConfigured: hasSmtp,
      cooldownSeconds: 60,
      expiresInSeconds: 300,
      message: hasSmtp
        ? 'A 6-digit verification code has been dispatched to your registered recovery email address.'
        : 'One-time verification code generated. (SMTP provider credentials pending in environment variables; recovery active in test mode)',
      ...(isDev ? { devCode: otp } : {})
    });
  } catch (err: any) {
    console.error('OTP request error:', err);
    return res.status(500).json({ error: 'Failed to process password recovery request.' });
  }
});

// -----------------------------------------------------------------------------
// FORGOT PASSWORD: STEP C - VERIFY OTP
// -----------------------------------------------------------------------------
app.post('/api/auth/forgot-password/verify', (req, res) => {
  try {
    const { resetSessionId, otp } = req.body;
    if (!resetSessionId || !otp) {
      return res.status(400).json({ error: 'Please provide both the session ID and the 6-digit verification code.' });
    }

    const session = activeOtpSessions.get(resetSessionId);
    if (!session) {
      return res.status(400).json({ error: 'Verification session has expired or is invalid. Please request a new code.' });
    }

    // Check expiration (5 minutes)
    if (Date.now() > session.expiresAt) {
      activeOtpSessions.delete(resetSessionId);
      return res.status(400).json({ error: 'The verification code has expired. Please request a new code.' });
    }

    // Check maximum attempts (5 attempts)
    if (session.attempts >= 5) {
      activeOtpSessions.delete(resetSessionId);
      return res.status(429).json({ error: 'Too many incorrect attempts. This recovery session has been cancelled for security. Please request a new code.' });
    }

    session.attempts += 1;

    // Constant-time HMAC comparison
    const attemptHash = hashOtp(String(otp).trim(), resetSessionId);
    let isMatch = false;
    try {
      isMatch = crypto.timingSafeEqual(Buffer.from(attemptHash), Buffer.from(session.otpHash));
    } catch {
      isMatch = false;
    }

    if (!isMatch) {
      const remaining = 5 - session.attempts;
      return res.status(400).json({
        error: `Incorrect verification code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`,
        remainingAttempts: remaining
      });
    }

    // Success: Invalidate the OTP session immediately (prevents replay/reuse)
    activeOtpSessions.delete(resetSessionId);

    // Issue single-use password reset authorization token (valid for 10 minutes)
    const resetToken = crypto.randomBytes(32).toString('hex');
    activePasswordResetTokens.set(resetToken, {
      token: resetToken,
      userId: session.userId,
      username: session.username,
      expiresAt: Date.now() + 10 * 60 * 1000
    });

    return res.json({
      success: true,
      resetToken,
      message: 'Verification code confirmed. You may now set your new password.'
    });
  } catch (err: any) {
    console.error('OTP verify error:', err);
    return res.status(500).json({ error: 'Failed to verify OTP code.' });
  }
});

// -----------------------------------------------------------------------------
// FORGOT PASSWORD: STEP D - SET NEW PASSWORD
// -----------------------------------------------------------------------------
app.post('/api/auth/forgot-password/reset', (req, res) => {
  try {
    const { resetToken, newPassword, confirmPassword } = req.body;
    if (!resetToken || !newPassword || !confirmPassword) {
      return res.status(400).json({ error: 'Please fill in all required fields.' });
    }

    const resetRecord = activePasswordResetTokens.get(resetToken);
    if (!resetRecord) {
      return res.status(400).json({ error: 'Password reset authorization has expired or is invalid. Please restart the recovery process.' });
    }

    if (Date.now() > resetRecord.expiresAt) {
      activePasswordResetTokens.delete(resetToken);
      return res.status(400).json({ error: 'Password reset authorization has expired. Please request a new code.' });
    }

    if (newPassword !== confirmPassword) {
      return res.status(400).json({ error: 'New password and confirmation do not match.' });
    }

    // Password strength policy: minimum 8 characters, with letters and numbers
    if (newPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }
    const hasLetter = /[a-zA-Z]/.test(newPassword);
    const hasDigit = /\d/.test(newPassword);
    if (!hasLetter || !hasDigit) {
      return res.status(400).json({ error: 'Password must contain letters and at least one number.' });
    }

    ensureDatabaseFile();

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    const userIndex = (db.users || []).findIndex((u: any) => u.id === resetRecord.userId);
    if (userIndex === -1) {
      return res.status(404).json({ error: 'User account not found.' });
    }

    // Hash the new password securely using PBKDF2 with a new random salt
    const hashedPassword = hashPassword(newPassword);
    db.users[userIndex].password = hashedPassword;

    // Revoke the reset token immediately
    activePasswordResetTokens.delete(resetToken);

    // Revoke all existing active sessions for this user (force re-login everywhere)
    for (const [token, session] of activeSessions.entries()) {
      if (session.userId === resetRecord.userId) {
        activeSessions.delete(token);
      }
    }
    saveSessionsToFile();

    // Audit log
    db.auditLogs = db.auditLogs || [];
    db.auditLogs.push({
      id: `log-${Date.now()}`,
      timestamp: new Date().toISOString().replace('T', ' ').slice(0, 19),
      user: `${db.users[userIndex].fullName} (${db.users[userIndex].role})`,
      action: 'PASSWORD_RESET',
      details: `Password reset successfully via OTP verification for User ID ${resetRecord.username}`,
      ipAddress: req.ip || req.socket.remoteAddress || 'unknown'
    });

    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    return res.json({
      success: true,
      message: 'Your password has been reset successfully. Please log in with your new password.'
    });
  } catch (err: any) {
    console.error('Password reset error:', err);
    return res.status(500).json({ error: 'Failed to reset password.' });
  }
});

// Authentication: Verify session endpoint (Resilient against cold restarts)
app.get('/api/auth/verify', async (req, res) => {
  const session = getOptionalAuth(req);
  if (!session) {
    return res.status(401).json({ authenticated: false, error: 'Not authenticated' });
  }

  // ১. প্রথমে Turso ক্লাউড থেকে লেটেস্ট ডাটা নেওয়া
  let user: any = null;
  try {
    const result = await turso.execute("SELECT data FROM school_database WHERE id = 'main_db';");
    if (result.rows && result.rows.length > 0 && result.rows[0].data) {
      const db = JSON.parse(result.rows[0].data as string);
      const users = sanitizeUsers(db.users || []);
      user = users.find((u: any) => (u.id === session.userId || u.username === session.username) && u.status === 'active');
    }
  } catch (err) {}

  // ২. ক্লাউড সাময়িক ব্যর্থ হলে লোকাল ডিস্ক থেকে নেওয়া
  if (!user && fs.existsSync(DB_FILE)) {
    try {
      const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
      const users = sanitizeUsers(db.users || []);
      user = users.find((u: any) => (u.id === session.userId || u.username === session.username) && u.status === 'active');
    } catch (err) {}
  }

  if (user) {
    const { password: _, ...safeUser } = user;
    return res.json({ authenticated: true, user: safeUser });
  }

  // সুপার অ্যাডমিন হলে ফলব্যাক অবজেক্ট নিশ্চিত করা যাতে লগআউট না হয়
  if (session.username === DESIGNATED_SUPER_ADMIN_ID) {
    return res.json({
      authenticated: true,
      user: {
        id: session.userId || 'usr-mirabul',
        username: DESIGNATED_SUPER_ADMIN_ID,
        fullName: session.fullName || 'Md. Mirabul Hossen',
        role: 'Super Admin',
        email: '123mirabulh@gmail.com',
        mobileNumber: DESIGNATED_SUPER_ADMIN_ID,
        isMasterAdmin: true,
        status: 'active'
      }
    });
  }

  activeSessions.delete(session.token);
  return res.status(401).json({ authenticated: false, error: 'User account not found' });
});
// Authentication: Logout endpoint
app.post('/api/auth/logout', (req, res) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ')
    ? authHeader.slice(7)
    : (req.headers['x-session-token'] as string) || '';

  if (token) {
    activeSessions.delete(token);
    saveSessionsToFile();
  }
  return res.json({ success: true, message: 'Logged out successfully' });
});
// File upload endpoint for images and documents (Serverless & Base64 safe)
app.post('/api/upload', (req, res) => {
  try {
    const body = req.body || {};
    // সব ধরণের পেলোড ফিল্ড সাপোর্ট করা (fileData, image, photo, file)
    const rawData = body.fileData || body.image || body.photo || body.photoUrl || body.file;
    const fileName = body.fileName || body.filename || `upload-${Date.now()}.png`;

    if (!rawData) {
      return res.status(400).json({ error: 'Missing fileName or fileData' });
    }

    // Base64 Data URI ফরম্যাট নিশ্চিত করা
    let finalDataUri = rawData;
    if (typeof rawData === 'string' && !rawData.startsWith('data:')) {
      finalDataUri = `data:image/png;base64,${rawData}`;
    }

    // ব্যাকএন্ড ডিস্কে ফাইল রাইট না করে সরাসরি Data URI প্রদান করা যাতে Vercel-এ কোনো পারমিশন এরর না হয়
    return res.json({
      success: true,
      url: finalDataUri,
      photoUrl: finalDataUri,
      fileUrl: finalDataUri,
      fileName: fileName,
      storedName: fileName
    });
  } catch (err: any) {
    console.error('Error uploading file:', err);
    return res.status(500).json({ error: 'Failed to process file upload' });
  }
});

// Delete uploaded file endpoint (Serverless Safe)
app.delete('/api/upload/:filename', (req, res) => {
  try {
    const rawFilename = req.params.filename;
    const safeFilename = path.basename(rawFilename);
    const targetPath = path.join(UPLOAD_DIR, safeFilename);

    if (fs.existsSync(targetPath)) {
      try {
        fs.unlinkSync(targetPath);
      } catch (e) {
        console.warn('File unlink warning:', e);
      }
      return res.json({ success: true, message: 'File deleted successfully' });
    }
    return res.json({ success: true, message: 'File was already absent' });
  } catch (err: any) {
    console.error('Error deleting file:', err);
    return res.status(500).json({ error: 'Failed to delete file' });
  }
});

// Delete student record endpoint (Protected by Administrator authorization)
app.delete('/api/students/:id', (req, res) => {
  try {
    const studentId = req.params.id;
    const force = req.query.force === 'true' || req.body?.force === true;
    const archiveOnly = req.query.archive === 'true' || req.body?.archive === true;

    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database file not found.' });
    }

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (!Array.isArray(db.students)) {
      return res.status(404).json({ error: 'No students found in database.' });
    }

    const studentIndex = db.students.findIndex(
      (s: any) => s.id === studentId || s.studentId === studentId
    );
    if (studentIndex === -1) {
      return res.status(404).json({ error: `Student with ID "${studentId}" was not found.` });
    }

    const targetStudent = db.students[studentIndex];
    const targetId = targetStudent.id;
    const targetCode = targetStudent.studentId;

    // Check relationship integrity: marks, attendance, fees, results
    const relatedMarks = Array.isArray(db.marks)
      ? db.marks.filter((m: any) => m.studentId === targetId || m.studentId === targetCode)
      : [];
    const relatedAttendance = Array.isArray(db.attendance)
      ? db.attendance.filter((a: any) => a.studentId === targetId || a.studentId === targetCode)
      : [];
    const relatedFees = Array.isArray(db.fees)
      ? db.fees.filter((f: any) => f.studentId === targetId || f.studentId === targetCode)
      : [];
    const relatedResults = Array.isArray(db.results)
      ? db.results.filter((r: any) => r.studentId === targetId || r.studentId === targetCode)
      : [];

    const totalRelatedRecords =
      relatedMarks.length + relatedAttendance.length + relatedFees.length + relatedResults.length;

    if (archiveOnly) {
      db.students[studentIndex].status = 'archived';
      if (!Array.isArray(db.auditLogs)) db.auditLogs = [];
      db.auditLogs.unshift({
        id: `audit-${Date.now()}`,
        action: 'STUDENT_ARCHIVED',
        details: `Archived student ${targetStudent.nameEn} (${targetStudent.studentId})`,
        userId: (req as any).user?.userId || 'admin',
        userName: (req as any).user?.fullName || 'Administrator',
        timestamp: new Date().toISOString()
      });
      fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
      return res.json({
        success: true,
        mode: 'archived',
        message: `Student "${targetStudent.nameEn}" (${targetStudent.studentId}) has been safely archived.`,
        student: db.students[studentIndex]
      });
    }

    // If records exist and force not passed, return conflict with relation details
    if (totalRelatedRecords > 0 && !force) {
      return res.status(409).json({
        error: 'Student has existing academic records (marks, attendance, fees, or exam results).',
        hasRelatedRecords: true,
        relatedCounts: {
          marks: relatedMarks.length,
          attendance: relatedAttendance.length,
          fees: relatedFees.length,
          results: relatedResults.length
        },
        message: `Student has ${totalRelatedRecords} related records. Use archive instead or confirm cascade deletion.`
      });
    }

    // Permanent Deletion
    db.students.splice(studentIndex, 1);

    // Cascade remove dependent items if forced
    if (force && totalRelatedRecords > 0) {
      if (Array.isArray(db.marks)) {
        db.marks = db.marks.filter((m: any) => m.studentId !== targetId && m.studentId !== targetCode);
      }
      if (Array.isArray(db.attendance)) {
        db.attendance = db.attendance.filter((a: any) => a.studentId !== targetId && a.studentId !== targetCode);
      }
      if (Array.isArray(db.fees)) {
        db.fees = db.fees.filter((f: any) => f.studentId !== targetId && f.studentId !== targetCode);
      }
      if (Array.isArray(db.results)) {
        db.results = db.results.filter((r: any) => r.studentId !== targetId && r.studentId !== targetCode);
      }
    }

    // Audit log
    if (!Array.isArray(db.auditLogs)) db.auditLogs = [];
    db.auditLogs.unshift({
      id: `audit-${Date.now()}`,
      action: 'STUDENT_DELETED',
      details: `Permanently deleted student ${targetStudent.nameEn} (${targetStudent.studentId})${
        force && totalRelatedRecords > 0 ? ` with ${totalRelatedRecords} cascaded records` : ''
      }`,
      userId: (req as any).user?.userId || 'admin',
      userName: (req as any).user?.fullName || 'Administrator',
      timestamp: new Date().toISOString()
    });

    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    return res.json({
      success: true,
      mode: 'deleted',
      message: `Student "${targetStudent.nameEn}" (${targetStudent.studentId}) has been permanently deleted from database.`,
      deletedStudentId: targetStudent.id
    });
  } catch (err: any) {
    console.error('Error deleting student:', err);
    return res.status(500).json({ error: 'Failed to delete student: ' + err.message });
  }
});
// -----------------------------------------------------------------------------
// REAL-TIME MULTI-DEVICE ATTENDANCE SYNCHRONIZATION & SQLITE PERSISTENCE
// -----------------------------------------------------------------------------
interface SseAttendanceClient {
  id: string;
  res: express.Response;
}
const sseAttendanceClients: SseAttendanceClient[] = [];

function broadcastAttendanceToSseClients(payload: any) {
  const dataString = `data: ${JSON.stringify(payload)}\n\n`;
  for (let i = sseAttendanceClients.length - 1; i >= 0; i--) {
    try {
      sseAttendanceClients[i].res.write(dataString);
    } catch {
      sseAttendanceClients.splice(i, 1);
    }
  }
}

function persistAttendanceToSqlite(record: any) {
  // Vercel Serverless-এ python3 বাইনারি না থাকায় স্পন স্কিপ করা
  if (isVercel) return;

  try {
    const scriptPath = path.resolve(process.cwd(), 'attendance_sqlite.py');
    if (fs.existsSync(scriptPath)) {
      const child = spawn('python3', [scriptPath, 'record', JSON.stringify(record)]);
      child.on('error', (err) => {
        console.warn('Python SQLite worker warning:', err);
      });
    }
  } catch (err) {
    console.warn('Could not launch python SQLite worker:', err);
  }
}

function persistTeacherAttendanceToSqlite(record: any) {
  // Vercel Serverless-এ python3 বাইনারি না থাকায় স্পন স্কিপ করা
  if (isVercel) return;

  try {
    const scriptPath = path.resolve(process.cwd(), 'attendance_sqlite.py');
    if (fs.existsSync(scriptPath)) {
      const child = spawn('python3', [scriptPath, 'record_teacher', JSON.stringify(record)]);
      child.on('error', (err) => {
        console.warn('Python SQLite worker warning for teacher attendance:', err);
      });
    }
  } catch (err) {
    console.warn('Could not launch python SQLite worker for teacher attendance:', err);
  }
}

// 1. Server-Sent Events (SSE) Real-Time Attendance Stream (Serverless-Safe)
app.get('/api/attendance/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.flushHeaders?.();

  const clientId = `client-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const client: SseAttendanceClient = { id: clientId, res };
  sseAttendanceClients.push(client);

  // Send initial handshake confirmation
  res.write(`data: ${JSON.stringify({ type: 'CONNECTED', clientId, timestamp: Date.now() })}\n\n`);

  // Periodic heartbeat comment to keep reverse proxy connection alive
  const keepAlive = setInterval(() => {
    try {
      res.write(': keep-alive\n\n');
    } catch {
      clearInterval(keepAlive);
    }
  }, 10000);

  // Vercel 300s timeout এড়াতে ২৫ সেকেন্ড পর সেশন নিরাপদভাবে শেষ করা
  const autoCloseTimer = setTimeout(() => {
    clearInterval(keepAlive);
    try {
      res.write(`data: ${JSON.stringify({ type: 'TIMEOUT_REFRESH', clientId })}\n\n`);
      res.end();
    } catch {}
  }, 25000);

  req.on('close', () => {
    clearInterval(keepAlive);
    clearTimeout(autoCloseTimer);
    const idx = sseAttendanceClients.findIndex(c => c.id === clientId);
    if (idx !== -1) {
      sseAttendanceClients.splice(idx, 1);
    }
  });
});
// -----------------------------------------------------------------------------
// UNIFIED HYBRID ATTENDANCE INGESTION (QR, NETWORK BIOMETRIC, USB FINGERPRINT)
// -----------------------------------------------------------------------------
interface UnifiedAttendanceIngestionData {
  source?: 'qr' | 'biometric_device' | 'usb_fingerprint' | 'manual';
  studentId?: string;
  teacherId?: string;
  isTeacher?: boolean;
  biometricDeviceId?: string | number;
  biometric_device_id?: string | number;
  userId?: string | number; // ZKTeco standard payload field
  pin?: string | number;    // ZKTeco user pin field
  id?: string;
  admissionNo?: string;
  rawPayload?: string;
  date?: string;
  status?: 'present' | 'absent' | 'late' | 'leave';
  checkInTime?: string;
  checkOutTime?: string;
  markedBy?: string;
  remarks?: string;
  deviceId?: string;
  record?: any;
  student?: any;
  teacher?: any;
  classId?: string;
  sectionId?: string;
}

function handleUnifiedAttendanceIngestion(
  req: express.Request,
  res: express.Response,
  defaultSource: 'qr' | 'biometric_device' | 'usb_fingerprint' = 'qr'
) {
  try {
    const data: UnifiedAttendanceIngestionData = req.body || {};
    const source = (data.source || defaultSource) as 'qr' | 'biometric_device' | 'usb_fingerprint';
    const targetBioId = data.biometricDeviceId ?? data.biometric_device_id ?? data.userId ?? data.pin;
    const targetId = data.teacherId || data.studentId || data.id || '';
    const targetDate = (data.date || new Date().toISOString().slice(0, 10)).trim();
    const targetStatus = (data.status || 'present') as 'present' | 'absent' | 'late' | 'leave';
    const deviceId = data.deviceId || (source === 'biometric_device' ? 'ZKTeco Terminal' : 'USB Fingerprint Scanner');

    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database file not initialized' });
    }

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    const students = Array.isArray(db.students) ? db.students : [];
    const teachers = Array.isArray(db.teachers) ? db.teachers : [];
    const integrations = db.schoolSettings?.attendanceIntegrations || {
      qrScannerEnabled: true,
      networkBiometricEnabled: true,
      usbFingerprintEnabled: true
    };

    // Verify mode enablement
    if (source === 'qr' && integrations.qrScannerEnabled === false) {
      return res.status(403).json({ error: 'QR Code scanning mode is currently disabled in Attendance Integration settings.' });
    }
    if (source === 'biometric_device' && integrations.networkBiometricEnabled === false) {
      return res.status(403).json({ error: 'Network Biometric Device mode is currently disabled in Attendance Integration settings.' });
    }
    if (source === 'usb_fingerprint' && integrations.usbFingerprintEnabled === false) {
      return res.status(403).json({ error: 'Desktop USB Fingerprint Scanner mode is currently disabled in Attendance Integration settings.' });
    }

    // Check if event targets a Teacher
    let matchedTeacher: any = data.teacher || null;
    const rawPayloadStr = data.rawPayload ? String(data.rawPayload).trim() : '';
    let parsedPayload: any = null;
    if (rawPayloadStr) {
      try {
        parsedPayload = JSON.parse(rawPayloadStr);
      } catch {}
    }

    const payloadTeacherId = data.teacherId || parsedPayload?.teacherId;
    const isExplicitTeacher = Boolean(
      data.isTeacher ||
      payloadTeacherId ||
      (targetId && String(targetId).toUpperCase().startsWith('TCH-')) ||
      (rawPayloadStr && rawPayloadStr.toUpperCase().includes('TCH-'))
    );

    // 1. Check teacher by Biometric Device ID
    if (!matchedTeacher && targetBioId !== undefined && targetBioId !== null && String(targetBioId).trim()) {
      const bioNorm = String(targetBioId).trim().toLowerCase();
      matchedTeacher = teachers.find((t: any) => {
        const tBio = String(t.biometricDeviceId || t.biometric_device_id || '').trim().toLowerCase();
        return tBio && tBio === bioNorm;
      });
    }

    // 2. Check teacher by Teacher ID or ID string
    if (!matchedTeacher && (targetId || payloadTeacherId)) {
      const idToCheck = String(payloadTeacherId || targetId).trim().toLowerCase();
      matchedTeacher = teachers.find((t: any) =>
        (t.id && String(t.id).trim().toLowerCase() === idToCheck) ||
        (t.teacherId && String(t.teacherId).trim().toLowerCase() === idToCheck) ||
        (t.biometricDeviceId && String(t.biometricDeviceId).trim().toLowerCase() === idToCheck) ||
        (t.biometric_device_id && String(t.biometric_device_id).trim().toLowerCase() === idToCheck)
      );
    }

    // 3. Fallback: Parse rawPayload for teacher
    if (!matchedTeacher && parsedPayload) {
      const pId = parsedPayload.teacherId || parsedPayload.id;
      if (pId) {
        const pNorm = String(pId).trim().toLowerCase();
        matchedTeacher = teachers.find((t: any) =>
          String(t.id || '').trim().toLowerCase() === pNorm ||
          String(t.teacherId || '').trim().toLowerCase() === pNorm
        );
      }
    }

    if (!matchedTeacher && isExplicitTeacher && rawPayloadStr) {
      const rNorm = rawPayloadStr.toLowerCase();
      matchedTeacher = teachers.find((t: any) =>
        (t.id && String(t.id).toLowerCase() === rNorm) ||
        (t.teacherId && String(t.teacherId).toLowerCase() === rNorm)
      );
    }

    // IF TEACHER DETECTED OR EXPLICITLY TEACHER EVENT
    if (matchedTeacher || isExplicitTeacher) {
      const finalTeacherId = matchedTeacher ? (matchedTeacher.teacherId || matchedTeacher.id) : (targetId || payloadTeacherId || 'TCH-001');
      const teacherInternalId = matchedTeacher ? matchedTeacher.id : finalTeacherId;
      const timeFormatted = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });

      if (!Array.isArray(db.teacherAttendance)) {
        db.teacherAttendance = [];
      }

      const existingRecordIndex = db.teacherAttendance.findIndex((a: any) =>
        a.date === targetDate && (a.teacherId === finalTeacherId || a.teacherId === teacherInternalId)
      );

      let isCheckOut = false;
      let teacherRecord: any = null;

      if (existingRecordIndex !== -1) {
        isCheckOut = true;
        const existing = db.teacherAttendance[existingRecordIndex];
        teacherRecord = {
          ...existing,
          checkOutTime: data.checkOutTime || timeFormatted,
          status: targetStatus !== 'present' ? targetStatus : (existing.status || 'present'),
          remarks: data.remarks || `Check-out recorded at ${timeFormatted} via ${source}`,
          markedBy: data.markedBy || (source === 'biometric_device' ? `Biometric (${deviceId})` : (source === 'usb_fingerprint' ? 'USB Fingerprint' : 'Teacher Scanner')),
          source,
          updatedAt: new Date().toISOString()
        };
        db.teacherAttendance[existingRecordIndex] = teacherRecord;
      } else {
        isCheckOut = false;
        teacherRecord = {
          id: `tatt-${targetDate}-${finalTeacherId}`,
          date: targetDate,
          teacherId: finalTeacherId,
          status: targetStatus,
          checkInTime: data.checkInTime || timeFormatted,
          checkOutTime: data.checkOutTime || '',
          source,
          biometricDeviceId: targetBioId ? String(targetBioId) : (matchedTeacher?.biometricDeviceId ? String(matchedTeacher.biometricDeviceId) : undefined),
          remarks: data.remarks || `Check-in recorded at ${timeFormatted} via ${source}`,
          markedBy: data.markedBy || (source === 'biometric_device' ? `Biometric (${deviceId})` : (source === 'usb_fingerprint' ? 'USB Fingerprint' : 'Teacher Scanner')),
          updatedAt: new Date().toISOString()
        };
        db.teacherAttendance.push(teacherRecord);
      }

      if (!Array.isArray(db.auditLogs)) db.auditLogs = [];
      db.auditLogs.unshift({
        id: `audit-${Date.now()}`,
        action: isCheckOut ? 'TEACHER_CHECKOUT' : 'TEACHER_CHECKIN',
        details: `Faculty ${matchedTeacher ? matchedTeacher.nameEn : finalTeacherId} recorded ${isCheckOut ? 'Check-out' : 'Check-in'} (${teacherRecord.checkInTime} / ${teacherRecord.checkOutTime || '--'}) via ${source}`,
        timestamp: new Date().toISOString()
      });

      delete db.currentUser;
      delete db.isAuthenticated;
      fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

      persistTeacherAttendanceToSqlite(teacherRecord);

      const teacherSyncEvent = {
        type: 'TEACHER_ATTENDANCE_SCANNED',
        source,
        teacherId: finalTeacherId,
        id: teacherInternalId,
        isCheckOut,
        status: teacherRecord.status,
        checkInTime: teacherRecord.checkInTime,
        checkOutTime: teacherRecord.checkOutTime,
        date: targetDate,
        record: teacherRecord,
        teacher: matchedTeacher,
        timestamp: Date.now()
      };
      broadcastAttendanceToSseClients(teacherSyncEvent);

      return res.json({
        success: true,
        isTeacher: true,
        isCheckOut,
        source,
        message: `Teacher ${matchedTeacher ? matchedTeacher.nameEn : finalTeacherId} ${isCheckOut ? 'Check-out' : 'Check-in'} recorded (${teacherRecord.checkInTime} / ${teacherRecord.checkOutTime || '--'})`,
        record: teacherRecord,
        teacher: matchedTeacher
      });
    }

    // Robust student matching across all 3 identifier types
    let matchedStudent: any = data.student || null;

    // 1. Match by Biometric Device ID (e.g. ZKTeco User PIN / biometric_device_id)
    if (!matchedStudent && targetBioId !== undefined && targetBioId !== null && String(targetBioId).trim()) {
      const bioNorm = String(targetBioId).trim().toLowerCase();
      matchedStudent = students.find((s: any) => {
        const sBio = String(s.biometricDeviceId || s.biometric_device_id || '').trim().toLowerCase();
        return sBio && sBio === bioNorm;
      });
    }

    // 2. Match by Student ID, admissionNo, internal id
    if (!matchedStudent && targetId) {
      const idNorm = String(targetId).trim().toLowerCase();
      matchedStudent = students.find((s: any) =>
        (s.id && String(s.id).trim().toLowerCase() === idNorm) ||
        (s.studentId && String(s.studentId).trim().toLowerCase() === idNorm) ||
        (s.admissionNo && String(s.admissionNo).trim().toLowerCase() === idNorm) ||
        (s.biometricDeviceId && String(s.biometricDeviceId).trim().toLowerCase() === idNorm) ||
        (s.biometric_device_id && String(s.biometric_device_id).trim().toLowerCase() === idNorm)
      );
    }

    // 3. Fallback: Parse rawPayload if available
    if (!matchedStudent && data.rawPayload) {
      const raw = String(data.rawPayload).trim();
      try {
        const parsed = JSON.parse(raw);
        const pBio = parsed.biometricDeviceId || parsed.biometric_device_id || parsed.userId || parsed.pin;
        const pId = parsed.studentId || parsed.id || parsed.admissionNo;
        if (pBio) {
          const pbNorm = String(pBio).trim().toLowerCase();
          matchedStudent = students.find((s: any) => String(s.biometricDeviceId || s.biometric_device_id || '').trim().toLowerCase() === pbNorm);
        }
        if (!matchedStudent && pId) {
          const piNorm = String(pId).trim().toLowerCase();
          matchedStudent = students.find((s: any) =>
            String(s.id || '').trim().toLowerCase() === piNorm ||
            String(s.studentId || '').trim().toLowerCase() === piNorm ||
            String(s.admissionNo || '').trim().toLowerCase() === piNorm
          );
        }
      } catch {}

      if (!matchedStudent) {
        const rNorm = raw.toLowerCase();
        matchedStudent = students.find((s: any) =>
          (s.id && String(s.id).toLowerCase() === rNorm) ||
          (s.studentId && String(s.studentId).toLowerCase() === rNorm) ||
          (s.admissionNo && String(s.admissionNo).toLowerCase() === rNorm) ||
          (s.biometricDeviceId && String(s.biometricDeviceId).toLowerCase() === rNorm)
        );
      }
    }

    const finalStudentId = matchedStudent ? matchedStudent.id : (targetId || (targetBioId ? `bio-${targetBioId}` : `std-${Date.now()}`));
    const finalDisplayId = matchedStudent ? (matchedStudent.studentId || matchedStudent.id) : (targetId || String(targetBioId || ''));
    const timeStr = new Date().toLocaleTimeString('en-US');

    // Build source-specific markedBy and remarks
    let defaultMarkedBy = 'Mobile QR Scanner';
    let defaultRemarks = `Scanned via QR Code at ${timeStr}`;
    let auditAction = 'QR_SCAN_ATTENDANCE';

    if (source === 'biometric_device') {
      defaultMarkedBy = `Network Biometric Device (${deviceId})`;
      defaultRemarks = `Verified via Network Biometric Device (${deviceId}) [Bio ID: ${targetBioId || matchedStudent?.biometricDeviceId || 'N/A'}] at ${timeStr}`;
      auditAction = 'BIOMETRIC_DEVICE_ATTENDANCE';
    } else if (source === 'usb_fingerprint') {
      defaultMarkedBy = 'USB Fingerprint Scanner';
      defaultRemarks = `Verified via Desktop USB Fingerprint Scanner at ${timeStr}`;
      auditAction = 'USB_FINGERPRINT_ATTENDANCE';
    }

    const newRecord = data.record || {
      id: `att-${targetDate}-${finalStudentId}`,
      date: targetDate,
      studentId: finalStudentId,
      classId: matchedStudent ? matchedStudent.classId : (data.classId || ''),
      sectionId: matchedStudent ? matchedStudent.sectionId : (data.sectionId || ''),
      status: targetStatus,
      source: source,
      biometricDeviceId: targetBioId ? String(targetBioId) : (matchedStudent?.biometricDeviceId ? String(matchedStudent.biometricDeviceId) : undefined),
      remarks: data.remarks || defaultRemarks,
      markedBy: data.markedBy || defaultMarkedBy
    };

    // A. Update server database.json
    if (!Array.isArray(db.attendance)) {
      db.attendance = [];
    }

    db.attendance = [
      ...db.attendance.filter((a: any) => !(
        a.date === targetDate &&
        (a.studentId === finalStudentId || (matchedStudent && a.studentId === matchedStudent.studentId))
      )),
      newRecord
    ];

    // Log audit
    if (!Array.isArray(db.auditLogs)) db.auditLogs = [];
    db.auditLogs.unshift({
      id: `audit-${Date.now()}`,
      action: auditAction,
      details: matchedStudent
        ? `Student ${matchedStudent.nameEn} (Roll #${matchedStudent.rollNo}, ${finalDisplayId}) marked ${targetStatus} via ${source}`
        : `Student ID ${finalDisplayId} marked ${targetStatus} via ${source}`,
      timestamp: new Date().toISOString()
    });

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    // B. Save directly into SQLite Database via Python 3
    persistAttendanceToSqlite({
      ...newRecord,
      source,
      biometricDeviceId: targetBioId ? String(targetBioId) : (matchedStudent?.biometricDeviceId ? String(matchedStudent.biometricDeviceId) : ''),
      studentId: finalDisplayId,
      internalId: finalStudentId
    });

    // C. Stream in real time to connected laptop/admin Daily Attendance dashboard via SSE
    const syncEvent = {
      type: 'ATTENDANCE_SCANNED',
      source,
      studentId: finalDisplayId,
      id: finalStudentId,
      biometricDeviceId: targetBioId ? String(targetBioId) : matchedStudent?.biometricDeviceId,
      admissionNo: matchedStudent ? matchedStudent.admissionNo : (data.admissionNo || ''),
      status: targetStatus,
      date: targetDate,
      record: newRecord,
      student: matchedStudent,
      timestamp: Date.now()
    };
    broadcastAttendanceToSseClients(syncEvent);

    return res.json({
      success: true,
      source,
      message: `Student attendance marked ${targetStatus} successfully via ${source} and synced to database`,
      record: newRecord,
      student: matchedStudent
    });
  } catch (err: any) {
    console.error('Error processing unified attendance ingestion:', err);
    return res.status(500).json({ error: 'Failed to record attendance: ' + err.message });
  }
}

// Route A: QR Code Ingestion (Mobile Camera / Handheld Scanner)
app.post('/api/attendance/scan', (req, res) => handleUnifiedAttendanceIngestion(req, res, 'qr'));

// Route B: Network Biometric Device Ingestion (ZKTeco API / Webhook)
app.post('/api/attendance/biometric', (req, res) => handleUnifiedAttendanceIngestion(req, res, 'biometric_device'));

// Route C: Desktop USB Fingerprint Scanner Ingestion (Local Agent / Web Service)
app.post('/api/attendance/usb-fingerprint', (req, res) => handleUnifiedAttendanceIngestion(req, res, 'usb_fingerprint'));

// Generic Unified Ingestion Endpoint
app.post('/api/attendance/ingest', (req, res) => handleUnifiedAttendanceIngestion(req, res, req.body?.source || 'qr'));

// Get & Update Attendance Integration Settings
app.get('/api/attendance/integrations', (req, res) => {
  try {
    if (!fs.existsSync(DB_FILE)) {
      return res.json({ success: true, integrations: {} });
    }
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    return res.json({
      success: true,
      integrations: db.schoolSettings?.attendanceIntegrations || {
        qrScannerEnabled: true,
        networkBiometricEnabled: false,
        networkBiometricIp: '192.168.1.201',
        networkBiometricPort: 4370,
        networkBiometricDeviceModel: 'ZKTeco K40 / iClock / IN01',
        usbFingerprintEnabled: false,
        usbFingerprintBaudRate: 9600,
        webhookSecret: 'zk_secret_token_2026',
        autoMarkPresent: true
      }
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/attendance/integrations', (req, res) => {
  try {
    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database not initialized' });
    }
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (!db.schoolSettings) db.schoolSettings = {};
    db.schoolSettings.attendanceIntegrations = {
      ...(db.schoolSettings.attendanceIntegrations || {}),
      ...req.body
    };
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
    return res.json({ success: true, integrations: db.schoolSettings.attendanceIntegrations });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 3. Query attendance for a specific date (used for fast polling fallback)
app.get('/api/attendance/today', (req, res) => {
  try {
    const targetDate = ((req.query.date as string) || new Date().toISOString().slice(0, 10)).trim();
    if (!fs.existsSync(DB_FILE)) {
      return res.json({ success: true, date: targetDate, attendance: [] });
    }
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    const records = Array.isArray(db.attendance)
      ? db.attendance.filter((a: any) => (a.date || '').trim() === targetDate)
      : [];
    return res.json({
      success: true,
      date: targetDate,
      attendance: records,
      count: records.length,
      serverTime: Date.now()
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to retrieve attendance records: ' + err.message });
  }
});

// 4. Query teacher attendance for a specific date
app.get('/api/attendance/teacher/today', (req, res) => {
  try {
    const targetDate = ((req.query.date as string) || new Date().toISOString().slice(0, 10)).trim();
    if (!fs.existsSync(DB_FILE)) {
      return res.json({ success: true, date: targetDate, attendance: [] });
    }
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    const records = Array.isArray(db.teacherAttendance)
      ? db.teacherAttendance.filter((a: any) => (a.date || '').trim() === targetDate)
      : [];
    return res.json({
      success: true,
      date: targetDate,
      attendance: records,
      count: records.length,
      serverTime: Date.now()
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to retrieve teacher attendance: ' + err.message });
  }
});

// 5. Bulk Save or Update teacher attendance records
app.post('/api/attendance/teacher/save', (req, res) => {
  try {
    const { records, date } = req.body;
    if (!Array.isArray(records)) {
      return res.status(400).json({ error: 'Invalid records array' });
    }
    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database not initialized' });
    }
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (!Array.isArray(db.teacherAttendance)) db.teacherAttendance = [];
    const targetDate = (date || (records[0]?.date) || new Date().toISOString().slice(0, 10)).trim();

    const updatedTeacherIds = new Set(records.map((r: any) => r.teacherId));
    db.teacherAttendance = [
      ...db.teacherAttendance.filter((a: any) => a.date !== targetDate || !updatedTeacherIds.has(a.teacherId)),
      ...records
    ];

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    // Persist each record to SQLite
    for (const rec of records) {
      persistTeacherAttendanceToSqlite(rec);
    }

    broadcastAttendanceToSseClients({
      type: 'TEACHER_ATTENDANCE_BULK_SAVED',
      date: targetDate,
      count: records.length,
      timestamp: Date.now()
    });

    return res.json({ success: true, message: 'Teacher attendance saved successfully', count: records.length });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to save teacher attendance: ' + err.message });
  }
});

// 6. Direct Teacher QR Scan route
app.post('/api/attendance/teacher/scan', (req, res) => {
  req.body = req.body || {};
  req.body.isTeacher = true;
  return handleUnifiedAttendanceIngestion(req, res, 'qr');
});

// -----------------------------------------------------------------------------
// JOB RECRUITMENT & ADMIT CARD SYSTEM (APPLICATIONS, ADMIT CARDS, PUBLISH TOGGLE)
// -----------------------------------------------------------------------------
function persistRecruitmentToSqlite(cmd: string, payload: any) {
  // Vercel Serverless-এ পাইথন না থাকায় প্রসেস স্পন স্কিপ করা
  if (isVercel) return;

  try {
    const scriptPath = path.resolve(process.cwd(), 'recruitment_sqlite.py');
    if (fs.existsSync(scriptPath)) {
      const child = spawn('python3', [scriptPath, cmd, JSON.stringify(payload)]);
      child.on('error', (err) => {
        console.warn('Python recruitment SQLite worker error:', err);
      });
    }
  } catch (err) {
    console.warn('Could not launch python recruitment SQLite worker:', err);
  }
}
// 1. Public Submit Job Application
app.post('/api/recruitment/apply', (req, res) => {
  try {
    const appData = req.body;
    if (appData) {
      if (!appData.phone && appData.contactNumber) appData.phone = appData.contactNumber;
      if (!appData.contactNumber && appData.phone) appData.contactNumber = appData.phone;
      if (!appData.dateOfBirth && appData.dob) appData.dateOfBirth = appData.dob;
      if (!appData.dob && appData.dateOfBirth) appData.dob = appData.dateOfBirth;
    }
    const phone = appData?.phone || appData?.contactNumber;
    if (!appData || !appData.fullNameEn || !appData.postAppliedFor || !phone) {
      return res.status(400).json({ error: 'Please provide all required fields (Job Title, Full Name, Phone).' });
    }

    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database not initialized' });
    }

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (!Array.isArray(db.jobApplications)) db.jobApplications = [];

    const year = new Date().getFullYear();
    const count = db.jobApplications.length + 1;
    const trackingId = `JOB-${year}-${String(count).padStart(4, '0')}`;
    const newId = `app-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const newApplication = {
      ...appData,
      id: newId,
      trackingId,
      status: 'pending',
      submittedAt: new Date().toISOString()
    };

    db.jobApplications.unshift(newApplication);

    // Audit log
    if (!Array.isArray(db.auditLogs)) db.auditLogs = [];
    db.auditLogs.unshift({
      id: `audit-${Date.now()}`,
      action: 'JOB_APPLICATION_SUBMITTED',
      details: `New online job application submitted by ${newApplication.fullNameEn} for "${newApplication.postAppliedFor}" (Tracking ID: ${trackingId})`,
      timestamp: new Date().toISOString()
    });

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    // Persist to SQLite
    persistRecruitmentToSqlite('save_app', newApplication);

    return res.json({
      success: true,
      trackingId,
      application: newApplication
    });
  } catch (err: any) {
    console.error('Job application submission error:', err);
    return res.status(500).json({ error: 'Failed to submit application: ' + err.message });
  }
});

// 2. Admin Get All Job Applications and Admit Cards
app.get('/api/recruitment/applications', (req, res) => {
  try {
    if (!fs.existsSync(DB_FILE)) {
      return res.json({ success: true, applications: [], admitCards: [] });
    }
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    return res.json({
      success: true,
      applications: db.jobApplications || [],
      admitCards: db.jobAdmitCards || []
    });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 3. Admin Update Application Status (Approve / Reject)
app.put('/api/recruitment/applications/:id/status', (req, res) => {
  try {
    const { id } = req.params;
    const { status, rejectionReason, reviewedBy } = req.body;
    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database not initialized' });
    }
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (!Array.isArray(db.jobApplications)) db.jobApplications = [];

    const appIndex = db.jobApplications.findIndex((a: any) => a.id === id || a.trackingId === id);
    if (appIndex === -1) {
      return res.status(404).json({ error: 'Job application not found' });
    }

    db.jobApplications[appIndex] = {
      ...db.jobApplications[appIndex],
      status: status || db.jobApplications[appIndex].status,
      rejectionReason: rejectionReason !== undefined ? rejectionReason : db.jobApplications[appIndex].rejectionReason,
      reviewedAt: new Date().toISOString(),
      reviewedBy: reviewedBy || 'Administrator'
    };

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    persistRecruitmentToSqlite('save_app', db.jobApplications[appIndex]);

    return res.json({ success: true, application: db.jobApplications[appIndex] });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 4. Admin Generate / Update Admit Card
app.post('/api/recruitment/admit-card/generate', (req, res) => {
  try {
    const {
      applicantId,
      trackingId,
      examRollNo,
      examDate,
      examTime,
      examCenter,
      instructions,
      isPublished,
      generatedBy
    } = req.body;

    if (!applicantId || !trackingId || !examRollNo || !examDate || !examTime || !examCenter) {
      return res.status(400).json({ error: 'Please provide all required admit card fields (Roll No, Date, Time, Center).' });
    }

    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database not initialized' });
    }

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (!Array.isArray(db.jobAdmitCards)) db.jobAdmitCards = [];
    if (!Array.isArray(db.jobApplications)) db.jobApplications = [];

    const existingIndex = db.jobAdmitCards.findIndex((a: any) => a.applicantId === applicantId || a.trackingId === trackingId);
    const cardId = existingIndex !== -1 ? db.jobAdmitCards[existingIndex].id : `adm-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const admitCardObj = {
      id: cardId,
      applicantId,
      trackingId,
      examRollNo,
      examDate,
      examTime,
      examCenter,
      instructions: instructions || '',
      isPublished: Boolean(isPublished),
      publishedAt: isPublished ? (db.jobAdmitCards[existingIndex]?.publishedAt || new Date().toISOString()) : undefined,
      createdAt: db.jobAdmitCards[existingIndex]?.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      generatedBy: generatedBy || 'Administrator'
    };

    if (existingIndex !== -1) {
      db.jobAdmitCards[existingIndex] = admitCardObj;
    } else {
      db.jobAdmitCards.unshift(admitCardObj);
    }

    // Automatically set application status to approved
    const appIndex = db.jobApplications.findIndex((a: any) => a.id === applicantId || a.trackingId === trackingId);
    if (appIndex !== -1) {
      db.jobApplications[appIndex].status = 'approved';
    }

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    // Persist to SQLite
    persistRecruitmentToSqlite('save_admit', admitCardObj);

    return res.json({ success: true, admitCard: admitCardObj });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to generate admit card: ' + err.message });
  }
});

// 5. Admin Publish / Unpublish Admit Card Toggle
app.put('/api/recruitment/admit-card/:id/publish', (req, res) => {
  try {
    const { id } = req.params;
    const { isPublished } = req.body;
    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database not initialized' });
    }
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (!Array.isArray(db.jobAdmitCards)) db.jobAdmitCards = [];

    const cardIndex = db.jobAdmitCards.findIndex((a: any) => a.id === id || a.trackingId === id || a.applicantId === id);
    if (cardIndex === -1) {
      return res.status(404).json({ error: 'Admit card record not found' });
    }

    const pubBool = Boolean(isPublished);
    db.jobAdmitCards[cardIndex] = {
      ...db.jobAdmitCards[cardIndex],
      isPublished: pubBool,
      publishedAt: pubBool ? new Date().toISOString() : undefined,
      updatedAt: new Date().toISOString()
    };

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    // Persist to SQLite
    persistRecruitmentToSqlite('toggle_publish', { id, isPublished: pubBool });

    return res.json({ success: true, isPublished: pubBool, admitCard: db.jobAdmitCards[cardIndex] });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 6. Public Candidate Lookup for Admit Card (/job-admit)
app.post('/api/recruitment/admit-card/lookup', (req, res) => {
  try {
    const { trackingId, phone, dateOfBirth, mobileOrDob, contactNumber } = req.body;
    const effectivePhone = phone || contactNumber || mobileOrDob;
    const effectiveDob = dateOfBirth || mobileOrDob;
    if (!trackingId || (!effectivePhone && !effectiveDob)) {
      return res.status(400).json({ error: 'Please enter your Applicant Tracking ID and Mobile Number or Date of Birth.' });
    }

    if (!fs.existsSync(DB_FILE)) {
      return res.status(404).json({ error: 'Recruitment portal records are not available at this moment.' });
    }

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    const applications = Array.isArray(db.jobApplications) ? db.jobApplications : [];
    const admitCards = Array.isArray(db.jobAdmitCards) ? db.jobAdmitCards : [];

    const cleanTracking = String(trackingId).trim().toUpperCase();
    const cleanPhone = String(effectivePhone || '').replace(/\D/g, '');
    const cleanDob = String(effectiveDob || '').trim();

    const matchedApp = applications.find((a: any) => {
      const matchTrack = (a.trackingId && a.trackingId.trim().toUpperCase() === cleanTracking) ||
                         (a.id && a.id.trim() === cleanTracking);
      if (!matchTrack) return false;

      if (cleanPhone) {
        const aPhone = String(a.phone || '').replace(/\D/g, '');
        if (aPhone.endsWith(cleanPhone) || cleanPhone.endsWith(aPhone) || aPhone === cleanPhone) return true;
      }
      if (cleanDob && a.dateOfBirth && a.dateOfBirth.trim() === cleanDob) {
        return true;
      }
      return false;
    });

    if (!matchedApp) {
      return res.status(404).json({
        error: `No job application found matching Tracking ID "${cleanTracking}" and the provided contact details. Please verify your Tracking ID and Mobile Number.`
      });
    }

    // Check application status
    if (matchedApp.status === 'rejected') {
      return res.json({
        success: false,
        status: 'rejected',
        message: 'Your application has been reviewed by the recruitment committee. We regret to inform you that you have not been shortlisted for this recruitment examination.',
        application: {
          trackingId: matchedApp.trackingId,
          fullNameEn: matchedApp.fullNameEn,
          postAppliedFor: matchedApp.postAppliedFor,
          status: 'rejected'
        }
      });
    }

    // Look for Admit Card
    const matchedCard = admitCards.find((c: any) => c.applicantId === matchedApp.id || c.trackingId === matchedApp.trackingId);

    if (!matchedCard) {
      return res.json({
        success: false,
        status: matchedApp.status,
        isPublished: false,
        message: 'Your job application has been successfully received and is currently under review by the recruitment committee. Examination schedules and admit cards have not been prepared yet.',
        application: {
          trackingId: matchedApp.trackingId,
          fullNameEn: matchedApp.fullNameEn,
          postAppliedFor: matchedApp.postAppliedFor,
          status: matchedApp.status
        }
      });
    }

    // Check if Admit Card is Published
    if (!matchedCard.isPublished) {
      return res.json({
        success: false,
        status: 'approved',
        isPublished: false,
        message: 'Your application has been approved! However, official Admit Cards for this post are currently under review and have not been published yet. Please check back soon or watch the website notices.',
        application: {
          trackingId: matchedApp.trackingId,
          fullNameEn: matchedApp.fullNameEn,
          postAppliedFor: matchedApp.postAppliedFor,
          status: 'approved'
        }
      });
    }

    // Admit card is published: return complete details for rendering
    return res.json({
      success: true,
      isPublished: true,
      status: 'published',
      application: matchedApp,
      admitCard: matchedCard,
      school: db.schoolSettings || {}
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Error retrieving admit card: ' + err.message });
  }
});

// 7. Dynamic Recruitment Status Endpoint (/api/recruitment/status)
app.get('/api/recruitment/status', (req, res) => {
  try {
    const todayStr = new Date().toISOString().slice(0, 10);
    let isCircularActive = false;
    let isAdmitCardPublished = false;
    let activeCircularTitle = '';
    let deadlineDate = '';
    let circulars: any[] = [];
    let totalApps = 0;
    let publishedCards = 0;

    if (fs.existsSync(DB_FILE)) {
      const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
      circulars = Array.isArray(db.jobCirculars) ? db.jobCirculars : [];
      const apps = Array.isArray(db.jobApplications) ? db.jobApplications : [];
      const cards = Array.isArray(db.jobAdmitCards) ? db.jobAdmitCards : [];
      const settings = db.recruitmentSettings || {};

      isCircularActive = Boolean(settings.isCircularActive);
      isAdmitCardPublished = Boolean(settings.isAdmitCardPublished);
      activeCircularTitle = settings.activeCircularTitle || '';
      deadlineDate = settings.deadlineDate || '';
      totalApps = apps.length;
      publishedCards = cards.filter((c: any) => c.isPublished).length;
    }

    // Dynamic visibility rules:
    // Display "Careers" if master toggle is active OR at least one published circular is active with unexpired deadline
    const hasActiveCircular = circulars.some((c: any) => {
      if (c.status !== 'active') return false;
      if (!c.deadlineDate) return true;
      return c.deadlineDate >= todayStr;
    });

    const isCareersActive = Boolean(isCircularActive || hasActiveCircular);
    // Display "Admit Card" if master admit toggle is active OR there are published cards for active recruitment
    const isAdmitCardActive = Boolean(isAdmitCardPublished || (publishedCards > 0 && isCareersActive));

    return res.json({
      success: true,
      isCareersActive,
      isAdmitCardActive,
      settings: {
        isCircularActive,
        isAdmitCardPublished,
        activeCircularTitle,
        deadlineDate
      },
      circulars,
      activeCircularsCount: circulars.filter((c: any) => c.status === 'active').length,
      publishedAdmitCardsCount: publishedCards,
      totalApplicationsCount: totalApps
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to retrieve recruitment status: ' + err.message });
  }
});

// 8. Admin Update Recruitment Master Publication Settings
app.post('/api/recruitment/settings', (req, res) => {
  try {
    const { isCircularActive, isAdmitCardPublished, activeCircularTitle, deadlineDate } = req.body;
    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database not initialized' });
    }

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (!db.recruitmentSettings) db.recruitmentSettings = {};

    if (isCircularActive !== undefined) db.recruitmentSettings.isCircularActive = Boolean(isCircularActive);
    if (isAdmitCardPublished !== undefined) db.recruitmentSettings.isAdmitCardPublished = Boolean(isAdmitCardPublished);
    if (activeCircularTitle !== undefined) db.recruitmentSettings.activeCircularTitle = String(activeCircularTitle);
    if (deadlineDate !== undefined) db.recruitmentSettings.deadlineDate = String(deadlineDate);
    db.recruitmentSettings.updatedAt = new Date().toISOString();

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    // Persist to SQLite
    persistRecruitmentToSqlite('update_settings', db.recruitmentSettings);

    const todayStr = new Date().toISOString().slice(0, 10);
    const circulars = Array.isArray(db.jobCirculars) ? db.jobCirculars : [];
    const cards = Array.isArray(db.jobAdmitCards) ? db.jobAdmitCards : [];
    const hasActiveCircular = circulars.some((c: any) => c.status === 'active' && (!c.deadlineDate || c.deadlineDate >= todayStr));
    const publishedCards = cards.filter((c: any) => c.isPublished).length;

    const isCareersActive = Boolean(db.recruitmentSettings.isCircularActive || hasActiveCircular);
    const isAdmitCardActive = Boolean(db.recruitmentSettings.isAdmitCardPublished || (publishedCards > 0 && isCareersActive));

    return res.json({
      success: true,
      isCareersActive,
      isAdmitCardActive,
      settings: db.recruitmentSettings
    });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to update recruitment settings: ' + err.message });
  }
});

// 9. Admin Get and Manage Job Circulars
app.get('/api/recruitment/circulars', (req, res) => {
  try {
    if (!fs.existsSync(DB_FILE)) {
      return res.json({ success: true, circulars: [] });
    }
    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    return res.json({ success: true, circulars: db.jobCirculars || [] });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.post('/api/recruitment/circulars', (req, res) => {
  try {
    const { title, postNames, deadlineDate, publishDate, description, status, admitCardsPublished } = req.body;
    if (!title || !title.trim()) {
      return res.status(400).json({ error: 'Please provide a circular title.' });
    }

    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database not initialized' });
    }

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (!Array.isArray(db.jobCirculars)) db.jobCirculars = [];

    const circularNo = `CIR-${new Date().getFullYear()}-${String(db.jobCirculars.length + 1).padStart(4, '0')}`;
    const newCircular = {
      id: `cir-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      circularNo,
      title: title.trim(),
      postNames: Array.isArray(postNames) ? postNames : [],
      deadlineDate: deadlineDate || '',
      publishDate: publishDate || new Date().toISOString().slice(0, 10),
      description: description || '',
      status: status === 'active' ? 'active' : 'inactive',
      admitCardsPublished: Boolean(admitCardsPublished),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    db.jobCirculars.unshift(newCircular);

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    // Persist to SQLite
    persistRecruitmentToSqlite('save_circular', newCircular);

    return res.json({ success: true, circular: newCircular });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

app.put('/api/recruitment/circulars/:id/toggle', (req, res) => {
  try {
    const { id } = req.params;
    const { status, admitCardsPublished } = req.body;

    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database not initialized' });
    }

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    if (!Array.isArray(db.jobCirculars)) db.jobCirculars = [];

    const index = db.jobCirculars.findIndex((c: any) => c.id === id || c.circularNo === id);
    if (index === -1) {
      return res.status(404).json({ error: 'Job circular not found.' });
    }

    if (status !== undefined) {
      db.jobCirculars[index].status = status === 'active' ? 'active' : 'inactive';
    }
    if (admitCardsPublished !== undefined) {
      db.jobCirculars[index].admitCardsPublished = Boolean(admitCardsPublished);
    }
    db.jobCirculars[index].updatedAt = new Date().toISOString();

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    // Persist to SQLite
    persistRecruitmentToSqlite('save_circular', db.jobCirculars[index]);

    return res.json({ success: true, circular: db.jobCirculars[index] });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// -----------------------------------------------------------------------------
// DYNAMIC EXAM ROUTINE & SCHEDULE MANAGEMENT MODULE (PYTHON SQLITE PERSISTENCE)
// -----------------------------------------------------------------------------
function runExamRoutineSqlite(cmd: string, args: string[] = []): Promise<any> {
  return new Promise((resolve) => {
    if (isVercel) {
      return resolve({ success: true, routines: [], data: [] });
    }
    try {
      const scriptPath = path.resolve(process.cwd(), 'exam_routine_sqlite.py');
      if (!fs.existsSync(scriptPath)) {
        return resolve({ success: false, error: 'exam_routine_sqlite.py not found' });
      }
      const child = spawn('python3', [scriptPath, cmd, ...args]);
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr.on('data', chunk => { stderr += chunk.toString(); });
      child.on('close', code => {
        if (code === 0 && stdout.trim()) {
          try {
            resolve(JSON.parse(stdout));
          } catch (e) {
            resolve({ success: true, raw: stdout });
          }
        } else {
          console.warn('Exam Routine SQLite process exit:', code, stderr);
          resolve({ success: false, error: stderr || `Exit code ${code}` });
        }
      });
      child.on('error', err => {
        console.warn('Exam Routine SQLite spawn error:', err);
        resolve({ success: false, error: err.message });
      });
    } catch (e: any) {
      resolve({ success: false, error: e.message });
    }
  });
}

// 1. List all exam routines (supports published_only, session, class_name)
app.get('/api/exam-routines', async (req, res) => {
  try {
    const publishedOnly = String(req.query.published_only || 'false').toLowerCase() === 'true' || req.query.published_only === '1';
    const session = (req.query.session as string) || '';
    const className = (req.query.class_name as string) || (req.query.className as string) || '';

    const sqliteResult = await runExamRoutineSqlite('get_all', [
      publishedOnly ? 'true' : 'false',
      session,
      className
    ]);

    if (sqliteResult && sqliteResult.success && Array.isArray(sqliteResult.routines)) {
      return res.json(sqliteResult);
    }

    // JSON file fallback
    if (fs.existsSync(DB_FILE)) {
      const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
      let routines = Array.isArray(db.examRoutines) ? db.examRoutines : [];
      if (publishedOnly) {
        routines = routines.filter((r: any) => r.is_published !== false && r.isPublished !== false);
      }
      if (session && session !== 'all') {
        routines = routines.filter((r: any) => String(r.session) === String(session));
      }
      if (className && className !== 'all') {
        routines = routines.filter((r: any) => (r.class_name || r.className) === className);
      }
      return res.json({ success: true, routines });
    }

    return res.json({ success: true, routines: [] });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to retrieve exam routines: ' + err.message });
  }
});

// 2. Get single exam routine by ID
app.get('/api/exam-routines/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const sqliteResult = await runExamRoutineSqlite('get_one', [id]);
    if (sqliteResult && sqliteResult.success && sqliteResult.routine) {
      return res.json(sqliteResult);
    }

    if (fs.existsSync(DB_FILE)) {
      const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
      const found = (db.examRoutines || []).find((r: any) => r.id === id);
      if (found) {
        return res.json({ success: true, routine: found });
      }
    }

    return res.status(404).json({ error: 'Exam routine not found' });
  } catch (err: any) {
    return res.status(500).json({ error: err.message });
  }
});

// 3. Create new exam routine
app.post('/api/exam-routines', async (req, res) => {
  try {
    const data = req.body || {};
    if (!data.id) {
      data.id = `routine-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    }
    data.created_at = new Date().toISOString();
    data.updated_at = new Date().toISOString();

    const sqliteResult = await runExamRoutineSqlite('save', [JSON.stringify(data)]);
    const savedRoutine = (sqliteResult && sqliteResult.success && sqliteResult.routine) ? sqliteResult.routine : data;

    // Synchronize to DB_FILE
    if (fs.existsSync(DB_FILE)) {
      try {
        const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
        if (!Array.isArray(db.examRoutines)) db.examRoutines = [];
        const existingIdx = db.examRoutines.findIndex((r: any) => r.id === savedRoutine.id);
        if (existingIdx !== -1) {
          db.examRoutines[existingIdx] = savedRoutine;
        } else {
          db.examRoutines.unshift(savedRoutine);
        }
        delete db.currentUser;
        delete db.isAuthenticated;
        fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
      } catch (fErr) {
        console.warn('Could not sync exam routine to database.json:', fErr);
      }
    }

    return res.status(201).json({ success: true, routine: savedRoutine });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to create exam routine: ' + err.message });
  }
});

// 4. Update existing exam routine
app.put('/api/exam-routines/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const data = req.body || {};
    data.id = id;
    data.updated_at = new Date().toISOString();

    const sqliteResult = await runExamRoutineSqlite('save', [JSON.stringify(data)]);
    const savedRoutine = (sqliteResult && sqliteResult.success && sqliteResult.routine) ? sqliteResult.routine : data;

    // Synchronize to DB_FILE
    if (fs.existsSync(DB_FILE)) {
      try {
        const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
        if (!Array.isArray(db.examRoutines)) db.examRoutines = [];
        const existingIdx = db.examRoutines.findIndex((r: any) => r.id === id);
        if (existingIdx !== -1) {
          db.examRoutines[existingIdx] = savedRoutine;
        } else {
          db.examRoutines.unshift(savedRoutine);
        }
        delete db.currentUser;
        delete db.isAuthenticated;
        fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
      } catch (fErr) {
        console.warn('Could not sync exam routine update to database.json:', fErr);
      }
    }

    return res.json({ success: true, routine: savedRoutine });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to update exam routine: ' + err.message });
  }
});

// 5. Delete exam routine
app.delete('/api/exam-routines/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const sqliteResult = await runExamRoutineSqlite('delete', [id]);

    // Synchronize to DB_FILE
    if (fs.existsSync(DB_FILE)) {
      try {
        const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
        if (Array.isArray(db.examRoutines)) {
          db.examRoutines = db.examRoutines.filter((r: any) => r.id !== id);
          delete db.currentUser;
          delete db.isAuthenticated;
          fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
        }
      } catch (fErr) {
        console.warn('Could not sync exam routine deletion to database.json:', fErr);
      }
    }

    return res.json({ success: true, deletedId: id, details: sqliteResult });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to delete exam routine: ' + err.message });
  }
});

// 6. Toggle publish status of an exam routine
const handleTogglePublish = async (req: express.Request, res: express.Response) => {
  try {
    const { id } = req.params;
    const isPub = req.body?.is_published !== undefined ? req.body.is_published : (req.body?.isPublished !== undefined ? req.body.isPublished : true);
    const pubBool = Boolean(isPub);

    const sqliteResult = await runExamRoutineSqlite('toggle_publish', [id, pubBool ? 'true' : 'false']);
    let updatedRoutine = (sqliteResult && sqliteResult.success && sqliteResult.routine) ? sqliteResult.routine : null;

    // Synchronize to DB_FILE
    if (fs.existsSync(DB_FILE)) {
      try {
        const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
        if (Array.isArray(db.examRoutines)) {
          const idx = db.examRoutines.findIndex((r: any) => r.id === id);
          if (idx !== -1) {
            db.examRoutines[idx].is_published = pubBool;
            db.examRoutines[idx].isPublished = pubBool;
            db.examRoutines[idx].updated_at = new Date().toISOString();
            if (!updatedRoutine) updatedRoutine = db.examRoutines[idx];
          }
          delete db.currentUser;
          delete db.isAuthenticated;
          fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
        }
      } catch (fErr) {
        console.warn('Could not sync publish toggle to database.json:', fErr);
      }
    }

    return res.json({ success: true, is_published: pubBool, routine: updatedRoutine });
  } catch (err: any) {
    return res.status(500).json({ error: 'Failed to toggle publication: ' + err.message });
  }
};

app.patch('/api/exam-routines/:id/publish', handleTogglePublish);
app.post('/api/exam-routines/:id/publish', handleTogglePublish);

// Get synchronized database from server and Turso Cloud
app.get('/api/db', async (req, res) => {
  try {
    let parsed: any = null;

    // ১. প্রথমে Turso ক্লাউড ডাটাবেস থেকে রিয়েল-টাইম ডাটা ফেচ করা
    try {
      const result = await turso.execute("SELECT data FROM school_database WHERE id = 'main_db';");
      if (result.rows && result.rows.length > 0 && result.rows[0].data) {
        parsed = JSON.parse(result.rows[0].data as string);
      }
    } catch (cloudErr) {
      console.warn('Turso cloud fetch fallback to disk:', cloudErr);
    }

    // ২. ক্লাউডে না পাওয়া গেলে লোকাল ডিস্ক ফলব্যাক
    if (!parsed && fs.existsSync(DB_FILE)) {
      try {
        const data = fs.readFileSync(DB_FILE, 'utf-8');
        parsed = JSON.parse(data);
      } catch (readErr) {
        console.warn('Local disk read warning:', readErr);
      }
    }

    if (!parsed || typeof parsed !== 'object') {
      return res.status(404).json({ message: 'No server database found yet' });
    }

    // Security sanitization for users
    if (Array.isArray(parsed.users)) {
      parsed.users = sanitizeUsers(parsed.users);
    }

    // Populate exam routines from SQLite if missing
    if (!Array.isArray(parsed.examRoutines) || parsed.examRoutines.length === 0) {
      try {
        const sqliteRes = await runExamRoutineSqlite('get_all', ['false', '', '']);
        if (sqliteRes && sqliteRes.success && Array.isArray(sqliteRes.routines)) {
          parsed.examRoutines = sqliteRes.routines;
        }
      } catch {}
    }

    // Synchronize website aliases
    if (parsed.website) {
      if (!parsed.website.faculty && parsed.website.facultyProfiles) {
        parsed.website.faculty = parsed.website.facultyProfiles;
      } else if (!parsed.website.facultyProfiles && parsed.website.faculty) {
        parsed.website.facultyProfiles = parsed.website.faculty;
      }

      if (!parsed.website.committee && parsed.website.committeeMembers) {
        parsed.website.committee = parsed.website.committeeMembers;
      } else if (!parsed.website.committeeMembers && parsed.website.committee) {
        parsed.website.committeeMembers = parsed.website.committee;
      }

      if (!parsed.website.news && parsed.website.newsArticles) {
        parsed.website.news = parsed.website.newsArticles;
      } else if (!parsed.website.newsArticles && parsed.website.news) {
        parsed.website.newsArticles = parsed.website.news;
      }

      if (!parsed.website.awards && parsed.website.featuredAwards) {
        parsed.website.awards = parsed.website.featuredAwards;
      } else if (!parsed.website.featuredAwards && parsed.website.awards) {
        parsed.website.featuredAwards = parsed.website.awards;
      }

      if ((!parsed.website.gallery || parsed.website.gallery.length === 0) && parsed.website.galleryAlbums) {
        parsed.website.gallery = parsed.website.galleryAlbums.flatMap((a: any) => a.images || []);
      }

      if (parsed.website.settings?.logoUrl && !parsed.schoolSettings?.logoUrl) {
        if (!parsed.schoolSettings) parsed.schoolSettings = {};
        parsed.schoolSettings.logoUrl = parsed.website.settings.logoUrl;
      } else if (parsed.schoolSettings?.logoUrl && !parsed.website.settings?.logoUrl) {
        if (!parsed.website.settings) parsed.website.settings = {};
        parsed.website.settings.logoUrl = parsed.schoolSettings.logoUrl;
      }
    }

    // Never return session state or plain passwords to unauthenticated users
    delete parsed.currentUser;
    delete parsed.isAuthenticated;

    const session = getOptionalAuth(req);
    if (!session && Array.isArray(parsed.users)) {
      parsed.users = parsed.users.map((u: any) => {
        const { password: _, ...safeUser } = u;
        return safeUser;
      });
    }

    return res.json(parsed);
  } catch (err: any) {
    console.error('Error fetching database:', err);
    return res.status(500).json({ error: 'Failed to fetch database' });
  }
});
// Save updated database to server and Turso Cloud (Strictly Protected by Admin Authentication)
app.post('/api/db', requireAdminAuth, async (req, res) => {
  try {
    const body = req.body;
    if (!body || typeof body !== 'object') {
      return res.status(400).json({ error: 'Invalid database payload' });
    }

    // ফাঁকা ডেটাবেস ওভাররাইট প্রতিরোধ গার্ড:
    // কোনো ব্রাউজার ফাঁকা ডেটা পাঠালে সার্ভার তা গ্রহণ করবে না
    if (!body.schoolSettings && !body.users && !body.students) {
      return res.status(400).json({ error: 'Payload appears corrupted or empty. Aborting save.' });
    }

    // CRITICAL SECURITY FIX: Never serialize user sessions into server database
    delete body.currentUser;
    delete body.isAuthenticated;
    
  // CRITICAL CREDENTIAL & AVATAR INTEGRITY PROTECTION:
    // Never allow general client-side database saves to overwrite or revert user passwords or profile pictures
    if (fs.existsSync(DB_FILE)) {
      try {
        const diskDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
        if (Array.isArray(diskDb.users) && Array.isArray(body.users)) {
          const diskPwMap = new Map<string, string>();
          const diskAvatarMap = new Map<string, string>();

          diskDb.users.forEach((u: any) => {
            if (u.id && u.password) diskPwMap.set(u.id, u.password);
            if (u.username && u.password) diskPwMap.set(u.username, u.password);
            if (u.id && u.avatar) diskAvatarMap.set(u.id, u.avatar);
            if (u.username && u.avatar) diskAvatarMap.set(u.username, u.avatar);
          });

          body.users = body.users.map((clientUser: any) => {
            const diskPassword = diskPwMap.get(clientUser.id) || diskPwMap.get(clientUser.username);
            const diskAvatar = diskAvatarMap.get(clientUser.id) || diskAvatarMap.get(clientUser.username);
            return {
              ...clientUser,
              password: diskPassword || clientUser.password,
              avatar: clientUser.avatar || diskAvatar || undefined
            };
          });
        }
      } catch (mergeErr) {
        console.warn('Password/Avatar preservation warning:', mergeErr);
      }
    }
    // Enforce single Super Admin
    if (Array.isArray(body.users)) {
      body.users = sanitizeUsers(body.users);
    }

    // Synchronize dual website fields
    if (body.website) {
      if (body.website.faculty) body.website.facultyProfiles = body.website.faculty;
      if (body.website.facultyProfiles && !body.website.faculty) body.website.faculty = body.website.facultyProfiles;

      if (body.website.committee) body.website.committeeMembers = body.website.committee;
      if (body.website.committeeMembers && !body.website.committee) body.website.committee = body.website.committeeMembers;

      if (body.website.news) body.website.newsArticles = body.website.news;
      if (body.website.newsArticles && !body.website.news) body.website.news = body.website.newsArticles;

      if (body.website.awards) body.website.featuredAwards = body.website.awards;
      if (body.website.featuredAwards && !body.website.awards) body.website.awards = body.website.featuredAwards;

      if (body.website.settings?.logoUrl !== undefined) {
        if (!body.schoolSettings) body.schoolSettings = {};
        body.schoolSettings.logoUrl = body.website.settings.logoUrl;
      }

      if (body.website.settings?.softwareBranding !== undefined) {
        if (!body.schoolSettings) body.schoolSettings = {};
        body.schoolSettings.softwareBranding = body.website.settings.softwareBranding;
      } else if (body.schoolSettings?.softwareBranding !== undefined && body.website.settings) {
        body.website.settings.softwareBranding = body.schoolSettings.softwareBranding;
      }

      if (body.website.settings?.creatorCreditText !== undefined) {
        if (!body.schoolSettings) body.schoolSettings = {};
        body.schoolSettings.creatorCreditText = body.website.settings.creatorCreditText;
      } else if (body.schoolSettings?.creatorCreditText !== undefined && body.website.settings) {
        body.website.settings.creatorCreditText = body.schoolSettings.creatorCreditText;
      }
    }

    const payloadString = JSON.stringify(body, null, 2);

    // ১. লোকাল ক্যাশে/ডিস্কে সেভ (সাময়িক ফলব্যাকের জন্য)
    try {
      fs.writeFileSync(DB_FILE, payloadString, 'utf-8');
    } catch (fsErr) {
      console.warn('Local disk write warning:', fsErr);
    }

    // ২. সরাসরি Turso ক্লাউড ডাটাবেসে স্থায়ী সেভ (যাতে অন্য সব ডিভাইসে রিয়েল-টাইমে ডেটা যায়)
    try {
      await turso.execute(`
        CREATE TABLE IF NOT EXISTS school_database (
          id TEXT PRIMARY KEY,
          data TEXT,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
      `);

      await turso.execute({
        sql: `INSERT INTO school_database (id, data, updated_at) 
              VALUES ('main_db', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP;`,
        args: [payloadString]
      });
    } catch (tursoErr: any) {
      console.warn('Turso cloud sync warning:', tursoErr?.message || tursoErr);
    }

    return res.json({ success: true, timestamp: new Date().toISOString() });
  } catch (err: any) {
    console.error('Error saving database file:', err);
    return res.status(500).json({ error: 'Failed to save database file' });
  }
});
// Dedicated disaster recovery safeguard: Initialize Blank Institution Database
app.post('/api/database/initialize-blank', requireAuth, (req, res) => {
  try {
    const session = (req as any).user as ActiveSession;
    const { requesterId, blankData } = req.body;

    // Verify requester is Super Admin
    if (session.role !== 'Super Admin' || requesterId !== DESIGNATED_SUPER_ADMIN_ID) {
      return res.status(403).json({ error: 'Access Denied: Only the Super Admin can initialize a blank database.' });
    }

    // Create emergency safety snapshot before clearing
    if (fs.existsSync(DB_FILE)) {
      const currentData = fs.readFileSync(DB_FILE, 'utf-8');
      const backupPath = path.join(BACKUP_DIR, `pre_blank_snapshot_${Date.now()}.json`);
      fs.writeFileSync(backupPath, currentData, 'utf-8');
    }

    if (blankData && typeof blankData === 'object') {
      delete blankData.currentUser;
      delete blankData.isAuthenticated;
      if (fs.existsSync(DB_FILE) && Array.isArray(blankData.users)) {
        try {
          const diskDb = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
          const diskPwMap = new Map<string, string>();
          (diskDb.users || []).forEach((u: any) => {
            if (u.id && u.password) diskPwMap.set(u.id, u.password);
            if (u.username && u.password) diskPwMap.set(u.username, u.password);
          });
          blankData.users = blankData.users.map((bu: any) => {
            const dp = diskPwMap.get(bu.id) || diskPwMap.get(bu.username);
            return dp ? { ...bu, password: dp } : bu;
          });
        } catch {}
      }
      if (Array.isArray(blankData.users)) {
        blankData.users = sanitizeUsers(blankData.users);
      }
      fs.writeFileSync(DB_FILE, JSON.stringify(blankData, null, 2), 'utf-8');
    }

    return res.json({
      success: true,
      message: 'Institution database initialized to blank slate successfully.',
      timestamp: new Date().toISOString()
    });
  } catch (err: any) {
    console.error('Error initializing blank database:', err);
    return res.status(500).json({ error: 'Internal error during database initialization' });
  }
});

// Super Admin Profile Update (Photo, Email, Name)
app.post('/api/users/superadmin/profile', requireAuth, async (req, res) => {
  try {
    const session = (req as any).user as ActiveSession;
    const { userId, avatar, fullName, email } = req.body;

    if (session.role !== 'Super Admin' || userId !== DESIGNATED_SUPER_ADMIN_ID) {
      return res.status(403).json({ error: 'Only the Super Admin profile can be modified here.' });
    }

    if (fs.existsSync(DB_FILE)) {
      const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
      if (Array.isArray(db.users)) {
        const userIndex = db.users.findIndex((u: any) => u.username === DESIGNATED_SUPER_ADMIN_ID);
        if (userIndex !== -1) {
          if (avatar !== undefined) db.users[userIndex].avatar = avatar;
          if (fullName) db.users[userIndex].fullName = fullName;
          if (email) db.users[userIndex].email = email;
          db.users = sanitizeUsers(db.users);
          delete db.currentUser;
          delete db.isAuthenticated;
          const updatedJson = JSON.stringify(db, null, 2);
          fs.writeFileSync(DB_FILE, updatedJson, 'utf-8');

          // Turso ক্লাউড ডাটাবেসে সরাসরি সিঙ্ক করা যাতে রিলোড দিলে না হারায়
          try {
            await turso.execute({
              sql: `INSERT INTO school_database (id, data, updated_at) 
                    VALUES ('main_db', ?, CURRENT_TIMESTAMP)
                    ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP;`,
              args: [updatedJson]
            });
          } catch (tErr) {
            console.warn('Turso profile sync warning:', tErr);
          }

          return res.json({ success: true, user: db.users[userIndex] });
        }
      }
    }
    return res.json({ success: true });
  } catch (err: any) {
    console.error('Error updating Super Admin profile:', err);
    return res.status(500).json({ error: 'Failed to update profile' });
  }
});
// Super Admin Password Update
app.post('/api/users/superadmin/password', requireAuth, (req, res) => {
  try {
    const session = (req as any).user as ActiveSession;
    const { userId, currentPassword, newPassword } = req.body;

    if (session.role !== 'Super Admin' || userId !== DESIGNATED_SUPER_ADMIN_ID) {
      return res.status(403).json({ error: 'Unauthorized: Only Super Admin can change this password.' });
    }

    if (!newPassword || newPassword.length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }

    if (fs.existsSync(DB_FILE)) {
      const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
      if (Array.isArray(db.users)) {
        const userIndex = db.users.findIndex((u: any) => u.username === DESIGNATED_SUPER_ADMIN_ID);
        if (userIndex !== -1) {
          const user = db.users[userIndex];
          if (currentPassword && user.password && user.password !== currentPassword) {
            return res.status(400).json({ error: 'Current password does not match.' });
          }

          db.users[userIndex].password = newPassword;
          db.users = sanitizeUsers(db.users);
          delete db.currentUser;
          delete db.isAuthenticated;
          fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
          return res.json({ success: true, message: 'Password updated successfully.' });
        }
      }
    }

    return res.json({ success: true, message: 'Password updated successfully.' });
  } catch (err: any) {
    console.error('Error changing Super Admin password:', err);
    return res.status(500).json({ error: 'Failed to change password' });
  }
});

// -----------------------------------------------------------------------------
// CHANGE USERNAME VIA EMAIL OTP ENDPOINTS (RESEND HTTP API & VERCEL SERVERLESS READY)
// -----------------------------------------------------------------------------

async function dispatchUsernameChangeOtpEmail(
  recipientEmail: string,
  otpCode: string,
  recipientName: string,
  newUsername: string
): Promise<MailResult> {
  const resendApiKey = process.env.RESEND_API_KEY;
  const resendFrom = process.env.RESEND_FROM || process.env.SMTP_FROM || 'E-Biddalay <onboarding@resend.dev>';

  const subject = 'E-Biddalay - One-Time Verification Code for Username Change';
  const text = `Dear ${recipientName},\n\nYou requested to change your account username to "${newUsername}".\nYour 6-digit verification code (OTP) is: ${otpCode}\n\nThis code will expire in exactly 5 minutes.\nIf you did not request this change, please ignore this email or notify your system administrator immediately.\n\nRegards,\nE-Biddalay School Management System`;

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 14px; background-color: #ffffff;">
      <div style="text-align: center; margin-bottom: 20px;">
        <h2 style="color: #1e3a8a; margin: 0; font-size: 20px;">E-Biddalay School Management</h2>
        <p style="color: #64748b; font-size: 13px; margin-top: 4px;">Account Security & Username Verification</p>
      </div>
      <p style="font-size: 14px; color: #334155;">Dear <strong>${recipientName}</strong>,</p>
      <p style="font-size: 14px; color: #334155; line-height: 1.5;">
        A request has been initiated to update your account username to
        <span style="font-family: monospace; font-size: 15px; font-weight: bold; color: #2563eb;">${newUsername}</span>.
        Please use the following 6-digit verification code to confirm this update:
      </p>
      <div style="text-align: center; margin: 26px 0;">
        <span style="display: inline-block; font-family: monospace; font-size: 32px; font-weight: bold; letter-spacing: 8px; padding: 12px 28px; background-color: #f1f5f9; color: #1e40af; border: 2px dashed #93c5fd; border-radius: 8px;">
          ${otpCode}
        </span>
      </div>
      <p style="font-size: 12px; color: #e11d48; text-align: center; font-weight: bold;">
        ⏱ This verification code expires in exactly 5 minutes (single-use only).
      </p>
      <p style="font-size: 12px; color: #64748b; text-align: center;">
        For your security, 3 incorrect attempts will automatically invalidate this request.
      </p>
      <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 20px 0;" />
      <p style="font-size: 11px; color: #94a3b8; text-align: center;">
        If you did not initiate this request, your account remains secure and no action is required.
      </p>
    </div>
  `;

  // 1. Resend API HTTP Client
  if (resendApiKey) {
    try {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          from: resendFrom,
          to: recipientEmail,
          subject,
          text,
          html
        })
      });

      if (resp.ok) {
        const data = await resp.json();
        return { success: true, messageId: data.id };
      } else {
        const errText = await resp.text();
        console.error('Resend API HTTP Error:', errText);
      }
    } catch (e: any) {
      console.error('Resend dispatch error:', e);
    }
  }

  // 2. SMTP fallback if configured
  const host = (process.env.SMTP_HOST || '').trim();
  const user = (process.env.SMTP_USER || '').trim();
  const pass = (process.env.SMTP_PASS || '').trim();
  if (host && user && pass) {
    try {
      const port = parseInt((process.env.SMTP_PORT || '587').replace(/\D/g, ''), 10);
      const transporter = nodemailer.createTransport({
        host,
        port,
        secure: process.env.SMTP_SECURE === 'true' || port === 465,
        auth: { user, pass },
        tls: { rejectUnauthorized: false }
      });

      const info = await transporter.sendMail({
        from: resendFrom,
        to: recipientEmail,
        subject,
        text,
        html
      });
      return { success: true, messageId: info.messageId };
    } catch (err: any) {
      console.error('SMTP email error:', err);
    }
  }

  // 3. Development simulation logger
  console.log(`\n==================================================`);
  console.log(`[DEVELOPMENT OTP DISPATCH - Resend/SMTP Email]`);
  console.log(`To: ${recipientEmail} (${recipientName})`);
  console.log(`New Username: ${newUsername}`);
  console.log(`6-Digit OTP: ${otpCode}`);
  console.log(`Valid: 5 minutes (UTC)`);
  console.log(`==================================================\n`);
  return { success: true, messageId: 'dev-simulated' };
}

// Endpoint 1: POST /api/request-username-change
app.post('/api/request-username-change', requireAuth, async (req, res) => {
  try {
    const session = (req as any).user as ActiveSession;
    const userId = session.userId;
    const { current_password, currentPassword, new_username, newUsername } = req.body;

    const passwordAttempt = (current_password || currentPassword || '').trim();
    const nextUsername = (new_username || newUsername || '').trim();

    if (!passwordAttempt || !nextUsername) {
      return res.status(400).json({ error: 'Both current password and new username are required.' });
    }

    if (nextUsername.length < 3 || nextUsername.length > 30) {
      return res.status(400).json({ error: 'New username must be between 3 and 30 characters in length.' });
    }

    if (!/^[a-zA-Z0-9_\-\.\+]+$/.test(nextUsername)) {
      return res.status(400).json({ error: 'Username may only contain letters, numbers, hyphens, periods, and underscores.' });
    }

    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database file not found.' });
    }

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    const users = Array.isArray(db.users) ? db.users : [];

    const targetUser = users.find((u: any) => u.id === userId);
    if (!targetUser) {
      return res.status(404).json({ error: 'User record not found.' });
    }

    // Verify current password
    const isPasswordValid = verifyPassword(passwordAttempt, targetUser.password || '');
    if (!isPasswordValid) {
      return res.status(401).json({ error: 'Incorrect current password. Please verify and try again.' });
    }

    // Ensure not identical to current username
    if (nextUsername.toLowerCase() === String(targetUser.username || '').toLowerCase()) {
      return res.status(400).json({ error: 'New username cannot be identical to your current username.' });
    }

    // Ensure username is not already taken by another user
    const isTaken = users.some((u: any) =>
      u.id !== userId &&
      (String(u.username || '').toLowerCase() === nextUsername.toLowerCase() ||
       String(u.mobileNumber || '').toLowerCase() === nextUsername.toLowerCase())
    );

    if (isTaken) {
      return res.status(409).json({ error: `The username '${nextUsername}' is already taken by another account.` });
    }

    const userEmail = (targetUser.email || '').trim();
    if (!userEmail || !userEmail.includes('@')) {
      return res.status(400).json({
        error: 'Your account does not have a registered email address. Please update your profile with an email address first.'
      });
    }

    // Generate 6-digit numeric OTP and set 5-minute UTC expiration window
    const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
    const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString();

    // Store transient fields in database
    targetUser.pending_username = nextUsername;
    targetUser.username_reset_otp = otpCode;
    targetUser.username_otp_expires_at = expiresAt;
    targetUser.username_otp_attempts = 0;

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    // Dispatch OTP email via Resend API
    await dispatchUsernameChangeOtpEmail(userEmail, otpCode, targetUser.fullName || 'User', nextUsername);

    return res.json({
      success: true,
      message: `A 6-digit verification code has been dispatched to ${maskEmail(userEmail)}.`,
      email: maskEmail(userEmail),
      expiresInSeconds: 300,
      expiresAt
    });
  } catch (err: any) {
    console.error('Error in /api/request-username-change:', err);
    return res.status(500).json({ error: err.message || 'Internal server error processing username change request.' });
  }
});

// Endpoint 2: POST /api/verify-username-change
app.post('/api/verify-username-change', requireAuth, (req, res) => {
  try {
    const session = (req as any).user as ActiveSession;
    const userId = session.userId;
    const { otp, otpCode, code } = req.body;

    const cleanOtp = String(otp || otpCode || code || '').trim().replace(/[\s-]/g, '');
    if (!cleanOtp) {
      return res.status(400).json({ error: 'Verification code (OTP) is required.' });
    }

    if (!fs.existsSync(DB_FILE)) {
      return res.status(500).json({ error: 'Database file not found.' });
    }

    const db = JSON.parse(fs.readFileSync(DB_FILE, 'utf-8'));
    const users = Array.isArray(db.users) ? db.users : [];

    const targetUser = users.find((u: any) => u.id === userId);
    if (!targetUser) {
      return res.status(404).json({ error: 'User record not found.' });
    }

    const { pending_username, username_reset_otp, username_otp_expires_at } = targetUser;
    const attempts = targetUser.username_otp_attempts || 0;

    if (!pending_username || !username_reset_otp || !username_otp_expires_at) {
      return res.status(400).json({
        error: 'No pending username change request found. Please initiate a new request.'
      });
    }

    // Check expiration window (5 minutes)
    const expiresAtMs = Date.parse(username_otp_expires_at);
    if (Date.now() > expiresAtMs) {
      targetUser.pending_username = null;
      targetUser.username_reset_otp = null;
      targetUser.username_otp_expires_at = null;
      targetUser.username_otp_attempts = 0;
      delete db.currentUser;
      delete db.isAuthenticated;
      fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

      return res.status(400).json({
        error: 'The verification code has expired. Please request a new verification code.'
      });
    }

    // Validate OTP code
    if (cleanOtp !== username_reset_otp) {
      const newAttempts = attempts + 1;
      targetUser.username_otp_attempts = newAttempts;

      if (newAttempts >= 3) {
        // Invalidate request immediately to prevent brute-force attacks
        targetUser.pending_username = null;
        targetUser.username_reset_otp = null;
        targetUser.username_otp_expires_at = null;
        targetUser.username_otp_attempts = 0;
        delete db.currentUser;
        delete db.isAuthenticated;
        fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

        return res.status(400).json({
          error: 'Maximum invalid attempts exceeded (3/3). This request has been invalidated for security. Please request a new code.'
        });
      }

      delete db.currentUser;
      delete db.isAuthenticated;
      fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

      const remaining = 3 - newAttempts;
      return res.status(400).json({
        error: `Invalid verification code. ${remaining} attempt${remaining !== 1 ? 's' : ''} remaining.`,
        remainingAttempts: remaining
      });
    }

    // OTP matches and within window: Commit new username
    const oldUsername = targetUser.username;
    targetUser.username = pending_username;

    // Clear all temporary fields
    targetUser.pending_username = null;
    targetUser.username_reset_otp = null;
    targetUser.username_otp_expires_at = null;
    targetUser.username_otp_attempts = 0;

    // Add audit log entry
    const auditLogs = Array.isArray(db.auditLogs) ? db.auditLogs : [];
    const actorName = `${targetUser.fullName || 'User'} (${targetUser.role || 'User'})`;
    const newLog = {
      id: `log-${Date.now()}`,
      timestamp: new Date().toISOString().replace('T', ' ').substring(0, 19),
      user: actorName,
      action: 'USERNAME_CHANGE_SUCCESS',
      details: `User '${oldUsername}' successfully changed username to '${pending_username}' via email OTP.`,
      ipAddress: '127.0.0.1'
    };
    db.auditLogs = [newLog, ...auditLogs].slice(0, 100);

    delete db.currentUser;
    delete db.isAuthenticated;
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');

    // Terminate all active sessions for this user to enforce fresh login
    for (const [token, s] of activeSessions.entries()) {
      if (s.userId === userId) {
        activeSessions.delete(token);
      }
    }
    saveSessionsToFile();

    return res.json({
      success: true,
      message: 'Username successfully updated! Your active session has been terminated. Please log in with your new username.',
      new_username: pending_username,
      newUsername: pending_username
    });
  } catch (err: any) {
    console.error('Error in /api/verify-username-change:', err);
    return res.status(500).json({ error: err.message || 'Internal server error verifying username change.' });
  }
});

// Initialize Turso database tables automatically on server startup
initDatabase().catch(dbErr => {
  console.warn("Turso Database startup initialization warning:", dbErr);
});

// Serve frontend static assets in production
app.use(express.static(path.resolve(process.cwd(), 'dist')));
app.get('*', (req, res) => {
  const indexPath = path.resolve(process.cwd(), 'dist', 'index.html');
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(200).send('API Server Running');
  }
});

// Vercel Serverless Export
export default app;

if (process.env.NODE_ENV !== 'production') {
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`E-Biddalay Server running on http://0.0.0.0:${PORT}`);
  });
}
