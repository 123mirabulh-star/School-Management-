#!/usr/bin/env python3
"""
flask_username.py
Production-ready 'Change Username via Email OTP' module for Python/Flask backend.
Features:
- Non-breaking architecture: immutable user IDs preserved, zero schema/relationship disruptions.
- Secure password verification supporting Werkzeug PBKDF2/scrypt and standard hashlib.
- 6-digit numeric OTP with strictly enforced 5-minute UTC expiration window.
- Brute-force protection: invalid attempt tracking with immediate invalidation upon 3 failed attempts.
- HTTP-based Resend API client (standard library, zero external dependency, 100% Vercel serverless compatible).
- Session termination upon successful update to enforce fresh login with the new username.
"""

import os
import re
import json
import secrets
import hashlib
import hmac
import urllib.request
import urllib.error
from datetime import datetime, timezone, timedelta

# Try importing Flask components; graceful fallback if standalone
try:
    from flask import Blueprint, request, jsonify, session
    FLASK_AVAILABLE = True
except ImportError:
    FLASK_AVAILABLE = False
    Blueprint = None
    request = None
    jsonify = None
    session = None

try:
    from werkzeug.security import check_password_hash
    WERKZEUG_AVAILABLE = True
except ImportError:
    WERKZEUG_AVAILABLE = False
    check_password_hash = None

# Paths
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, 'data')
DB_FILE = os.path.join(DATA_DIR, 'database.json')
SESSIONS_FILE = os.path.join(DATA_DIR, 'sessions.json')


def read_database():
    """Reads and parses data/database.json safely."""
    if not os.path.exists(DB_FILE):
        return {"users": [], "auditLogs": []}
    with open(DB_FILE, 'r', encoding='utf-8') as f:
        return json.load(f)


def save_database(data):
    """Atomically writes updated state to data/database.json."""
    os.makedirs(DATA_DIR, exist_ok=True)
    temp_file = DB_FILE + '.tmp'
    with open(temp_file, 'w', encoding='utf-8') as f:
        json.dump(data, f, indent=2, ensure_ascii=False)
    os.replace(temp_file, DB_FILE)


def read_sessions():
    """Reads active sessions map from sessions.json."""
    if not os.path.exists(SESSIONS_FILE):
        return []
    try:
        with open(SESSIONS_FILE, 'r', encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return []


def save_sessions(sessions_list):
    """Persists active sessions list to sessions.json."""
    os.makedirs(DATA_DIR, exist_ok=True)
    temp_file = SESSIONS_FILE + '.tmp'
    with open(temp_file, 'w', encoding='utf-8') as f:
        json.dump(sessions_list, f, indent=2, ensure_ascii=False)
    os.replace(temp_file, SESSIONS_FILE)


def verify_user_password(stored_password, attempted_password):
    """
    Verifies attempted password against stored hash or plaintext.
    Supports:
    - Werkzeug / PBKDF2: pbkdf2:sha256:<iter>$<salt>$<hash>
    - Scrypt
    - Standard library hashlib.pbkdf2_hmac fallback
    - Plaintext constant-time comparison
    """
    if not stored_password or not attempted_password:
        return False

    attempted_str = str(attempted_password).strip()

    # 1. Try Werkzeug if available
    if WERKZEUG_AVAILABLE and (stored_password.startswith('pbkdf2:') or stored_password.startswith('scrypt:')):
        try:
            if check_password_hash(stored_password, attempted_str):
                return True
        except Exception:
            pass

    # 2. Standard hashlib PBKDF2 verification
    if stored_password.startswith('pbkdf2:sha256:') or stored_password.startswith('pbkdf2$'):
        try:
            parts = stored_password.split('$')
            if len(parts) == 3:
                prefix = parts[0].split(':')
                iterations = int(prefix[2]) if len(prefix) >= 3 else 100000
                salt = parts[1]
                target_hash = parts[2]
            elif len(parts) == 4:
                iterations = int(parts[1])
                salt = parts[2]
                target_hash = parts[3]
            else:
                return False

            dk = hashlib.pbkdf2_hmac(
                'sha256',
                attempted_str.encode('utf-8'),
                salt.encode('utf-8'),
                iterations,
                dklen=len(bytes.fromhex(target_hash))
            )
            return hmac.compare_digest(dk.hex(), target_hash)
        except Exception:
            return False

    # 3. Constant-time fallback for legacy plaintext
    return hmac.compare_digest(stored_password.encode('utf-8'), attempted_str.encode('utf-8'))


def mask_email(email):
    """Returns a masked version of an email address for privacy."""
    if not email or '@' not in email:
        return '******'
    local, domain = email.split('@', 1)
    if len(local) <= 2:
        return f"{local[0]}***@{domain}"
    return f"{local[0]}***{local[-1]}@{domain}"


def generate_six_digit_otp():
    """Generates a cryptographically secure 6-digit numeric OTP."""
    return f"{secrets.randbelow(900000) + 100000:06d}"


def dispatch_resend_email(to_email, otp_code, recipient_name, new_username):
    """
    Dispatches OTP email using Resend HTTP API.
    100% compatible with Vercel serverless execution (uses standard urllib.request).
    """
    resend_api_key = os.environ.get('RESEND_API_KEY', '').strip()
    resend_from = os.environ.get('RESEND_FROM') or 'E-Biddalay <onboarding@resend.dev>'

    subject = "E-Biddalay - One-Time Verification Code for Username Change"
    text_content = (
        f"Dear {recipient_name},\n\n"
        f"You have requested to change your account username to '{new_username}'.\n"
        f"Your 6-digit verification code (OTP) is: {otp_code}\n\n"
        f"This code will expire in exactly 5 minutes.\n"
        f"If you did not request this change, please ignore this email or notify your system administrator immediately.\n\n"
        f"Regards,\nE-Biddalay School Management System"
    )

    html_content = f"""
    <div style="font-family: Arial, sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; border: 1px solid #e2e8f0; border-radius: 14px; background-color: #ffffff;">
      <div style="text-align: center; margin-bottom: 20px;">
        <h2 style="color: #1e3a8a; margin: 0; font-size: 20px;">E-Biddalay School Management</h2>
        <p style="color: #64748b; font-size: 13px; margin-top: 4px;">Account Security & Username Verification</p>
      </div>
      <p style="font-size: 14px; color: #334155;">Dear <strong>{recipient_name}</strong>,</p>
      <p style="font-size: 14px; color: #334155; line-height: 1.5;">
        A request has been initiated to update your account username to
        <span style="font-family: monospace; font-size: 15px; font-weight: bold; color: #2563eb;">{new_username}</span>.
        Please use the following 6-digit verification code to confirm this update:
      </p>
      <div style="text-align: center; margin: 26px 0;">
        <span style="display: inline-block; font-family: monospace; font-size: 32px; font-weight: bold; letter-spacing: 8px; padding: 12px 28px; background-color: #f1f5f9; color: #1e40af; border: 2px dashed #93c5fd; border-radius: 8px;">
          {otp_code}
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
    """

    if resend_api_key:
        try:
            url = "https://api.resend.com/emails"
            headers = {
                "Authorization": f"Bearer {resend_api_key}",
                "Content-Type": "application/json",
                "User-Agent": "E-Biddalay-Flask/1.0"
            }
            payload = {
                "from": resend_from,
                "to": [to_email],
                "subject": subject,
                "text": text_content,
                "html": html_content
            }
            req = urllib.request.Request(url, data=json.dumps(payload).encode('utf-8'), headers=headers, method='POST')
            with urllib.request.urlopen(req, timeout=10) as resp:
                res_json = json.loads(resp.read().decode('utf-8'))
                return True, res_json.get('id', 'sent')
        except urllib.error.HTTPError as e:
            err_msg = e.read().decode('utf-8')
            print(f"[Resend API Error HTTP {e.code}]: {err_msg}")
            return False, err_msg
        except Exception as e:
            print(f"[Resend API Request Error]: {str(e)}")
            return False, str(e)

    # In local/development environments without RESEND_API_KEY, log code cleanly
    print(f"\n==================================================")
    print(f"[DEVELOPMENT OTP DISPATCH - Resend API Key Unset]")
    print(f"Recipient: {to_email} ({recipient_name})")
    print(f"New Username: {new_username}")
    print(f"6-Digit OTP: {otp_code}")
    print(f"Expiration: 5 minutes")
    print(f"==================================================\n")
    return True, "dev-simulated"


def authenticate_request(req):
    """
    Authenticates incoming request via Bearer token, x-session-token, or Flask session.
    Returns (user_id, error_message, status_code).
    """
    token = ''
    auth_header = req.headers.get('Authorization', '')
    if auth_header.startswith('Bearer '):
        token = auth_header[7:].strip()
    elif 'x-session-token' in req.headers:
        token = req.headers['x-session-token'].strip()
    elif session and 'token' in session:
        token = session.get('token', '')

    if not token and session and 'user_id' in session:
        return session['user_id'], None, 200

    if not token:
        return None, "Authentication required. Please log in.", 401

    # Check sessions.json
    sessions = read_sessions()
    for s in sessions:
        if s.get('token') == token:
            return s.get('userId'), None, 200

    # Also check if token matches active session in memory
    return None, "Session expired or invalid. Please log in again.", 401


# -----------------------------------------------------------------------------
# CORE SERVICE HANDLERS
# -----------------------------------------------------------------------------

def request_username_change_service(user_id, current_password, new_username):
    """
    Executes Endpoint 1 logic:
    - Validates current password against stored hash.
    - Validates and sanitizes new_username.
    - Ensures username is not already taken.
    - Generates 6-digit OTP with 5-minute UTC expiration.
    - Stores transient fields: pending_username, username_reset_otp, username_otp_expires_at, username_otp_attempts=0.
    - Dispatches OTP via Resend API.
    """
    if not current_password or not new_username:
        return {"error": "Both current password and new username are required."}, 400

    clean_new_username = str(new_username).strip()

    # Username format validation: 3-30 chars, alphanumeric + underscores + hyphens
    if len(clean_new_username) < 3 or len(clean_new_username) > 30:
        return {"error": "New username must be between 3 and 30 characters in length."}, 400

    if not re.match(r'^[a-zA-Z0-9_\-\.\+]+$', clean_new_username):
        return {"error": "Username may only contain letters, numbers, hyphens, periods, and underscores."}, 400

    db = read_database()
    users = db.get("users", [])

    # Find the current user by immutable ID
    target_user = None
    for u in users:
        if u.get('id') == user_id:
            target_user = u
            break

    if not target_user:
        return {"error": "User record not found in system."}, 404

    # Verify current password
    stored_password = target_user.get('password', '')
    if not verify_user_password(stored_password, current_password):
        return {"error": "Incorrect current password. Please verify and try again."}, 401

    # Ensure new username is not identical to current one
    current_username = target_user.get('username', '')
    if clean_new_username.lower() == current_username.lower():
        return {"error": "New username cannot be identical to your current username."}, 400

    # Check uniqueness across all users
    for u in users:
        if u.get('id') != user_id:
            existing_user = str(u.get('username', '')).lower()
            existing_mobile = str(u.get('mobileNumber', '')).lower()
            if clean_new_username.lower() in [existing_user, existing_mobile]:
                return {"error": f"The username '{clean_new_username}' is already in use by another account."}, 409

    user_email = target_user.get('email', '').strip()
    if not user_email or '@' not in user_email:
        return {"error": "Your account does not have a registered email address. Please update your profile with an email address first."}, 400

    # Generate 6-digit OTP and 5-minute UTC expiration window
    otp_code = generate_six_digit_otp()
    expires_at = datetime.now(timezone.utc) + timedelta(minutes=5)
    expires_at_iso = expires_at.isoformat()

    # Save transient state to user record
    target_user['pending_username'] = clean_new_username
    target_user['username_reset_otp'] = otp_code
    target_user['username_otp_expires_at'] = expires_at_iso
    target_user['username_otp_attempts'] = 0

    save_database(db)

    # Dispatch OTP via Resend API
    recipient_name = target_user.get('fullName', 'User')
    success, dispatch_info = dispatch_resend_email(user_email, otp_code, recipient_name, clean_new_username)

    return {
        "success": True,
        "message": f"A 6-digit verification code has been dispatched to {mask_email(user_email)}.",
        "email": mask_email(user_email),
        "expiresInSeconds": 300,
        "expiresAt": expires_at_iso
    }, 200


def verify_username_change_service(user_id, otp_attempt):
    """
    Executes Endpoint 2 logic:
    - Validates pending request exists and is within 5-minute window.
    - Enforces 3-attempt limit: increments counter on fail, invalidates upon 3rd fail.
    - If valid: commits new username, nullifies transient fields, terminates active sessions.
    """
    if not otp_attempt:
        return {"error": "Verification code (OTP) is required."}, 400

    clean_otp = str(otp_attempt).strip().replace(' ', '').replace('-', '')

    db = read_database()
    users = db.get("users", [])

    target_user = None
    for u in users:
        if u.get('id') == user_id:
            target_user = u
            break

    if not target_user:
        return {"error": "User record not found in system."}, 404

    pending_username = target_user.get('pending_username')
    stored_otp = target_user.get('username_reset_otp')
    expires_at_str = target_user.get('username_otp_expires_at')
    attempts = target_user.get('username_otp_attempts', 0)

    if not pending_username or not stored_otp or not expires_at_str:
        return {"error": "No pending username change request found. Please initiate a new request."}, 400

    # Parse expiration
    try:
        # Handle ISO strings
        if expires_at_str.endswith('Z'):
            expires_at = datetime.fromisoformat(expires_at_str.replace('Z', '+00:00'))
        else:
            expires_at = datetime.fromisoformat(expires_at_str)
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=timezone.utc)
    except Exception:
        expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)

    now_utc = datetime.now(timezone.utc)

    # Check expiration
    if now_utc > expires_at:
        # Invalidate expired request
        target_user['pending_username'] = None
        target_user['username_reset_otp'] = None
        target_user['username_otp_expires_at'] = None
        target_user['username_otp_attempts'] = 0
        save_database(db)
        return {"error": "Verification code has expired. Please request a new verification code."}, 400

    # Verify OTP match
    if clean_otp != stored_otp:
        new_attempts = attempts + 1
        target_user['username_otp_attempts'] = new_attempts

        if new_attempts >= 3:
            # Invalidate request immediately to prevent brute-force attacks
            target_user['pending_username'] = None
            target_user['username_reset_otp'] = None
            target_user['username_otp_expires_at'] = None
            target_user['username_otp_attempts'] = 0
            save_database(db)
            return {
                "error": "Maximum invalid attempts exceeded (3/3). This request has been invalidated for security. Please request a new code."
            }, 400

        save_database(db)
        remaining = 3 - new_attempts
        return {
            "error": f"Invalid verification code. {remaining} attempt{'s' if remaining != 1 else ''} remaining.",
            "remainingAttempts": remaining
        }, 400

    # OTP is valid and within the 5-minute window!
    old_username = target_user.get('username', '')
    target_user['username'] = pending_username

    # Clear all temporary fields
    target_user['pending_username'] = None
    target_user['username_reset_otp'] = None
    target_user['username_otp_expires_at'] = None
    target_user['username_otp_attempts'] = 0

    # Add audit log record
    audit_logs = db.get("auditLogs", [])
    actor_name = f"{target_user.get('fullName', 'User')} ({target_user.get('role', 'User')})"
    new_log = {
        "id": f"log-{int(now_utc.timestamp() * 1000)}",
        "timestamp": now_utc.strftime('%Y-%m-%d %H:%M:%S'),
        "user": actor_name,
        "action": "USERNAME_CHANGE_SUCCESS",
        "details": f"User '{old_username}' successfully changed their username to '{pending_username}' via email OTP.",
        "ipAddress": "127.0.0.1"
    }
    db["auditLogs"] = [new_log] + audit_logs[:99]

    save_database(db)

    # Terminate / invalidate current active sessions for this user to enforce re-login
    try:
        active_sessions = read_sessions()
        updated_sessions = [s for s in active_sessions if s.get('userId') != user_id]
        save_sessions(updated_sessions)
    except Exception as e:
        print(f"Session cleanup notice: {e}")

    return {
        "success": True,
        "message": "Username successfully updated! Your active session has been terminated. Please log in with your new username.",
        "new_username": pending_username,
        "newUsername": pending_username
    }, 200


# -----------------------------------------------------------------------------
# FLASK BLUEPRINT REGISTRATION
# -----------------------------------------------------------------------------

def create_username_blueprint():
    """Returns a Flask Blueprint exposing the two username change endpoints."""
    if not FLASK_AVAILABLE:
        return None

    bp = Blueprint('username_api', __name__)

    @bp.route('/api/request-username-change', methods=['POST'])
    def route_request_username_change():
        user_id, err, status = authenticate_request(request)
        if err:
            return jsonify({"error": err}), status

        data = request.get_json(silent=True) or {}
        current_password = data.get('current_password') or data.get('currentPassword')
        new_username = data.get('new_username') or data.get('newUsername')

        result, code = request_username_change_service(user_id, current_password, new_username)
        return jsonify(result), code

    @bp.route('/api/verify-username-change', methods=['POST'])
    def route_verify_username_change():
        user_id, err, status = authenticate_request(request)
        if err:
            return jsonify({"error": err}), status

        data = request.get_json(silent=True) or {}
        otp = data.get('otp') or data.get('otpCode') or data.get('code')

        result, code = verify_username_change_service(user_id, otp)
        return jsonify(result), code

    return bp
