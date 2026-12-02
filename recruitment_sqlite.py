#!/usr/bin/env python3
"""
recruitment_sqlite.py
Python 3 SQLite Database Module for Job Recruitment & Admit Card System
Strictly isolated from student, teacher, and attendance tables.
"""

import os
import sys
import json
import sqlite3
from datetime import datetime

DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data')
DB_PATH = os.path.join(DATA_DIR, 'school_attendance.db')

def get_connection():
    os.makedirs(DATA_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn

def init_recruitment_db():
    conn = get_connection()
    c = conn.cursor()

    # 1. Job Applications Table
    c.execute("""
    CREATE TABLE IF NOT EXISTS job_applications (
        id TEXT PRIMARY KEY,
        tracking_id TEXT UNIQUE NOT NULL,
        post_applied_for TEXT NOT NULL,
        full_name_en TEXT NOT NULL,
        full_name_bn TEXT,
        father_name TEXT,
        mother_name TEXT,
        date_of_birth TEXT,
        gender TEXT,
        blood_group TEXT,
        religion TEXT,
        marital_status TEXT,
        nid_or_birth_reg TEXT,
        phone TEXT NOT NULL,
        email TEXT,
        present_address TEXT,
        permanent_address TEXT,
        qualifications_json TEXT,
        experience_years TEXT,
        experience_details TEXT,
        special_skills TEXT,
        photo_url TEXT,
        signature_url TEXT,
        submitted_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        status TEXT DEFAULT 'pending',
        rejection_reason TEXT,
        reviewed_at DATETIME,
        reviewed_by TEXT
    )
    """)
    c.execute("CREATE INDEX IF NOT EXISTS idx_job_app_tracking ON job_applications(tracking_id)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_job_app_phone ON job_applications(phone)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_job_app_status ON job_applications(status)")

    # 2. Job Admit Cards Table
    c.execute("""
    CREATE TABLE IF NOT EXISTS job_admit_cards (
        id TEXT PRIMARY KEY,
        applicant_id TEXT NOT NULL,
        tracking_id TEXT NOT NULL,
        exam_roll_no TEXT NOT NULL,
        exam_date TEXT NOT NULL,
        exam_time TEXT NOT NULL,
        exam_center TEXT NOT NULL,
        instructions TEXT,
        is_published INTEGER DEFAULT 0,
        published_at DATETIME,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        generated_by TEXT
    )
    """)
    c.execute("CREATE INDEX IF NOT EXISTS idx_admit_card_tracking ON job_admit_cards(tracking_id)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_admit_card_roll ON job_admit_cards(exam_roll_no)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_admit_card_published ON job_admit_cards(is_published)")

    # 3. Job Circulars Table
    c.execute("""
    CREATE TABLE IF NOT EXISTS job_circulars (
        id TEXT PRIMARY KEY,
        circular_no TEXT UNIQUE NOT NULL,
        title TEXT NOT NULL,
        post_names_json TEXT,
        description TEXT,
        publish_date TEXT,
        deadline_date TEXT,
        status TEXT DEFAULT 'inactive',
        admit_cards_published INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
    """)
    c.execute("CREATE INDEX IF NOT EXISTS idx_circular_status ON job_circulars(status)")

    # 4. Recruitment Master Settings Table
    c.execute("""
    CREATE TABLE IF NOT EXISTS recruitment_settings (
        id TEXT PRIMARY KEY,
        is_circular_active INTEGER DEFAULT 0,
        is_admit_card_published INTEGER DEFAULT 0,
        active_circular_title TEXT,
        deadline_date TEXT,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
    """)
    c.execute("""
    INSERT OR IGNORE INTO recruitment_settings (id, is_circular_active, is_admit_card_published, active_circular_title, deadline_date)
    VALUES ('global', 0, 0, '', '')
    """)

    conn.commit()
    conn.close()

def save_job_application(data):
    init_recruitment_db()
    conn = get_connection()
    c = conn.cursor()

    app_id = data.get('id') or f"app-{int(datetime.now().timestamp()*1000)}"
    tracking_id = data.get('trackingId') or data.get('tracking_id')

    if not tracking_id:
        # Generate next tracking ID
        year = datetime.now().year
        c.execute("SELECT COUNT(*) as count FROM job_applications")
        count = c.fetchone()['count'] + 1
        tracking_id = f"JOB-{year}-{str(count).padStart(4, '0') if hasattr(str(count), 'padStart') else str(count).zfill(4)}"

    post_applied_for = data.get('postAppliedFor') or data.get('post_applied_for') or ''
    full_name_en = data.get('fullNameEn') or data.get('full_name_en') or ''
    full_name_bn = data.get('fullNameBn') or data.get('full_name_bn') or ''
    father_name = data.get('fatherName') or data.get('father_name') or ''
    mother_name = data.get('motherName') or data.get('mother_name') or ''
    date_of_birth = data.get('dateOfBirth') or data.get('date_of_birth') or ''
    gender = data.get('gender') or 'Male'
    blood_group = data.get('bloodGroup') or data.get('blood_group') or ''
    religion = data.get('religion') or ''
    marital_status = data.get('maritalStatus') or data.get('marital_status') or ''
    nid_or_birth_reg = data.get('nidOrBirthReg') or data.get('nid_or_birth_reg') or ''
    phone = data.get('phone') or ''
    email = data.get('email') or ''
    present_address = data.get('presentAddress') or data.get('present_address') or ''
    permanent_address = data.get('permanentAddress') or data.get('permanent_address') or ''
    qualifications_json = json.dumps(data.get('qualifications') or [])
    experience_years = data.get('experienceYears') or data.get('experience_years') or ''
    experience_details = data.get('experienceDetails') or data.get('experience_details') or ''
    special_skills = data.get('specialSkills') or data.get('special_skills') or ''
    photo_url = data.get('photoUrl') or data.get('photo_url') or ''
    signature_url = data.get('signatureUrl') or data.get('signature_url') or ''
    status = data.get('status') or 'pending'

    c.execute("""
    INSERT INTO job_applications (
        id, tracking_id, post_applied_for, full_name_en, full_name_bn,
        father_name, mother_name, date_of_birth, gender, blood_group,
        religion, marital_status, nid_or_birth_reg, phone, email,
        present_address, permanent_address, qualifications_json,
        experience_years, experience_details, special_skills,
        photo_url, signature_url, submitted_at, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)
    ON CONFLICT(id) DO UPDATE SET
        post_applied_for = excluded.post_applied_for,
        full_name_en = excluded.full_name_en,
        full_name_bn = excluded.full_name_bn,
        phone = excluded.phone,
        email = excluded.email,
        status = excluded.status
    """, (
        app_id, tracking_id, post_applied_for, full_name_en, full_name_bn,
        father_name, mother_name, date_of_birth, gender, blood_group,
        religion, marital_status, nid_or_birth_reg, phone, email,
        present_address, permanent_address, qualifications_json,
        experience_years, experience_details, special_skills,
        photo_url, signature_url, status
    ))

    conn.commit()
    conn.close()

    return {
        "success": True,
        "id": app_id,
        "trackingId": tracking_id,
        "postAppliedFor": post_applied_for,
        "fullNameEn": full_name_en,
        "status": status
    }

def save_job_admit_card(data):
    init_recruitment_db()
    conn = get_connection()
    c = conn.cursor()

    card_id = data.get('id') or f"adm-{int(datetime.now().timestamp()*1000)}"
    applicant_id = data.get('applicantId') or data.get('applicant_id') or ''
    tracking_id = data.get('trackingId') or data.get('tracking_id') or ''
    exam_roll_no = data.get('examRollNo') or data.get('exam_roll_no') or ''
    exam_date = data.get('examDate') or data.get('exam_date') or ''
    exam_time = data.get('examTime') or data.get('exam_time') or ''
    exam_center = data.get('examCenter') or data.get('exam_center') or ''
    instructions = data.get('instructions') or ''
    is_published = 1 if data.get('isPublished') else 0
    generated_by = data.get('generatedBy') or 'Admin'

    published_at = datetime.now().strftime('%Y-%m-%d %H:%M:%S') if is_published else None

    # Check existing by applicant_id or tracking_id
    c.execute("SELECT id FROM job_admit_cards WHERE applicant_id = ? OR tracking_id = ?", (applicant_id, tracking_id))
    existing = c.fetchone()
    if existing:
        card_id = existing['id']
        c.execute("""
        UPDATE job_admit_cards
        SET exam_roll_no = ?,
            exam_date = ?,
            exam_time = ?,
            exam_center = ?,
            instructions = ?,
            is_published = ?,
            published_at = COALESCE(?, published_at),
            updated_at = datetime('now')
        WHERE id = ?
        """, (exam_roll_no, exam_date, exam_time, exam_center, instructions, is_published, published_at, card_id))
    else:
        c.execute("""
        INSERT INTO job_admit_cards (
            id, applicant_id, tracking_id, exam_roll_no, exam_date, exam_time,
            exam_center, instructions, is_published, published_at, created_at, updated_at, generated_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), ?)
        """, (
            card_id, applicant_id, tracking_id, exam_roll_no, exam_date, exam_time,
            exam_center, instructions, is_published, published_at, generated_by
        ))

    # Also ensure applicant status is approved
    c.execute("UPDATE job_applications SET status = 'approved' WHERE id = ? OR tracking_id = ?", (applicant_id, tracking_id))

    conn.commit()
    conn.close()

    return {
        "success": True,
        "id": card_id,
        "applicantId": applicant_id,
        "trackingId": tracking_id,
        "examRollNo": exam_roll_no,
        "isPublished": bool(is_published)
    }

def toggle_admit_card_publish(card_id, is_published):
    init_recruitment_db()
    conn = get_connection()
    c = conn.cursor()

    pub_val = 1 if is_published else 0
    pub_at = datetime.now().strftime('%Y-%m-%d %H:%M:%S') if pub_val else None

    c.execute("""
    UPDATE job_admit_cards
    SET is_published = ?,
        published_at = ?,
        updated_at = datetime('now')
    WHERE id = ? OR tracking_id = ?
    """, (pub_val, pub_at, card_id, card_id))

    conn.commit()
    conn.close()

    return {"success": True, "cardId": card_id, "isPublished": bool(pub_val)}

def get_recruitment_status():
    init_recruitment_db()
    conn = get_connection()
    c = conn.cursor()

    c.execute("SELECT * FROM recruitment_settings WHERE id = 'global'")
    row_settings = c.fetchone()
    is_circular_active = bool(row_settings['is_circular_active']) if row_settings else False
    is_admit_card_published = bool(row_settings['is_admit_card_published']) if row_settings else False
    active_title = row_settings['active_circular_title'] if row_settings else ''
    deadline_date = row_settings['deadline_date'] if row_settings else ''

    today_str = datetime.now().strftime('%Y-%m-%d')

    c.execute("SELECT * FROM job_circulars ORDER BY created_at DESC")
    circular_rows = c.fetchall()
    circulars = []
    has_active_circular = False
    for r in circular_rows:
        circ_status = r['status']
        circ_deadline = r['deadline_date'] or ''
        is_valid = (circ_status == 'active') and (not circ_deadline or circ_deadline >= today_str)
        if is_valid:
            has_active_circular = True
        post_names = []
        try:
            post_names = json.loads(r['post_names_json']) if r['post_names_json'] else []
        except:
            post_names = []
        circulars.append({
            "id": r['id'],
            "circularNo": r['circular_no'],
            "title": r['title'],
            "postNames": post_names,
            "description": r['description'] or '',
            "publishDate": r['publish_date'] or '',
            "deadlineDate": circ_deadline,
            "status": circ_status,
            "admitCardsPublished": bool(r['admit_cards_published']),
            "createdAt": r['created_at'],
            "updatedAt": r['updated_at']
        })

    c.execute("SELECT COUNT(*) as count FROM job_admit_cards WHERE is_published = 1")
    published_cards_count = c.fetchone()['count']

    c.execute("SELECT COUNT(*) as count FROM job_applications")
    total_apps_count = c.fetchone()['count']

    is_careers_active = bool(is_circular_active or has_active_circular)
    is_admit_card_active = bool(is_admit_card_published or (published_cards_count > 0 and is_careers_active))

    conn.close()

    return {
        "success": True,
        "isCareersActive": is_careers_active,
        "isAdmitCardActive": is_admit_card_active,
        "settings": {
            "isCircularActive": is_circular_active,
            "isAdmitCardPublished": is_admit_card_published,
            "activeCircularTitle": active_title,
            "deadlineDate": deadline_date
        },
        "circulars": circulars,
        "activeCircularsCount": len([c for c in circulars if c['status'] == 'active']),
        "publishedAdmitCardsCount": published_cards_count,
        "totalApplicationsCount": total_apps_count
    }

def update_recruitment_settings(data):
    init_recruitment_db()
    conn = get_connection()
    c = conn.cursor()

    is_circular_active = 1 if data.get('isCircularActive') else 0
    is_admit_card_published = 1 if data.get('isAdmitCardPublished') else 0
    active_title = data.get('activeCircularTitle') or ''
    deadline_date = data.get('deadlineDate') or ''

    c.execute("""
    INSERT INTO recruitment_settings (id, is_circular_active, is_admit_card_published, active_circular_title, deadline_date, updated_at)
    VALUES ('global', ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
        is_circular_active = excluded.is_circular_active,
        is_admit_card_published = excluded.is_admit_card_published,
        active_circular_title = excluded.active_circular_title,
        deadline_date = excluded.deadline_date,
        updated_at = datetime('now')
    """, (is_circular_active, is_admit_card_published, active_title, deadline_date))

    conn.commit()
    conn.close()

    return get_recruitment_status()

def save_job_circular(data):
    init_recruitment_db()
    conn = get_connection()
    c = conn.cursor()

    circ_id = data.get('id') or f"cir-{int(datetime.now().timestamp()*1000)}"
    circular_no = data.get('circularNo') or f"CIR-{datetime.now().year}-{str(int(datetime.now().timestamp()) % 10000).zfill(4)}"
    title = data.get('title') or 'Staff Recruitment Circular'
    posts_json = json.dumps(data.get('postNames') or [])
    description = data.get('description') or ''
    publish_date = data.get('publishDate') or datetime.now().strftime('%Y-%m-%d')
    deadline_date = data.get('deadlineDate') or ''
    status = data.get('status') or 'inactive'
    admit_published = 1 if data.get('admitCardsPublished') else 0

    c.execute("""
    INSERT INTO job_circulars (
        id, circular_no, title, post_names_json, description,
        publish_date, deadline_date, status, admit_cards_published,
        created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
        circular_no = excluded.circular_no,
        title = excluded.title,
        post_names_json = excluded.post_names_json,
        description = excluded.description,
        publish_date = excluded.publish_date,
        deadline_date = excluded.deadline_date,
        status = excluded.status,
        admit_cards_published = excluded.admit_cards_published,
        updated_at = datetime('now')
    """, (circ_id, circular_no, title, posts_json, description, publish_date, deadline_date, status, admit_published))

    conn.commit()
    conn.close()

    return get_recruitment_status()

def toggle_circular_status(circular_id, status):
    init_recruitment_db()
    conn = get_connection()
    c = conn.cursor()

    c.execute("""
    UPDATE job_circulars
    SET status = ?,
        updated_at = datetime('now')
    WHERE id = ? OR circular_no = ?
    """, (status, circular_id, circular_id))

    conn.commit()
    conn.close()

    return get_recruitment_status()

if __name__ == '__main__':
    if len(sys.argv) > 1:
        cmd = sys.argv[1]
        if cmd == 'init':
            init_recruitment_db()
            print(json.dumps({"status": "initialized", "db": DB_PATH}))
        elif cmd == 'status':
            try:
                res = get_recruitment_status()
                print(json.dumps(res))
            except Exception as e:
                print(json.dumps({"error": str(e)}), file=sys.stderr)
                sys.exit(1)
        elif cmd == 'save_app' and len(sys.argv) > 2:
            try:
                payload = json.loads(sys.argv[2])
                res = save_job_application(payload)
                print(json.dumps(res))
            except Exception as e:
                print(json.dumps({"error": str(e)}), file=sys.stderr)
                sys.exit(1)
        elif cmd == 'save_admit' and len(sys.argv) > 2:
            try:
                payload = json.loads(sys.argv[2])
                res = save_job_admit_card(payload)
                print(json.dumps(res))
            except Exception as e:
                print(json.dumps({"error": str(e)}), file=sys.stderr)
                sys.exit(1)
        elif cmd == 'toggle_publish' and len(sys.argv) > 3:
            try:
                card_id = sys.argv[2]
                is_pub = sys.argv[3].lower() in ['true', '1', 'yes']
                res = toggle_admit_card_publish(card_id, is_pub)
                print(json.dumps(res))
            except Exception as e:
                print(json.dumps({"error": str(e)}), file=sys.stderr)
                sys.exit(1)
        elif cmd == 'update_settings' and len(sys.argv) > 2:
            try:
                payload = json.loads(sys.argv[2])
                res = update_recruitment_settings(payload)
                print(json.dumps(res))
            except Exception as e:
                print(json.dumps({"error": str(e)}), file=sys.stderr)
                sys.exit(1)
        elif cmd == 'save_circular' and len(sys.argv) > 2:
            try:
                payload = json.loads(sys.argv[2])
                res = save_job_circular(payload)
                print(json.dumps(res))
            except Exception as e:
                print(json.dumps({"error": str(e)}), file=sys.stderr)
                sys.exit(1)
        elif cmd == 'toggle_circular' and len(sys.argv) > 3:
            try:
                circ_id = sys.argv[2]
                status = sys.argv[3]
                res = toggle_circular_status(circ_id, status)
                print(json.dumps(res))
            except Exception as e:
                print(json.dumps({"error": str(e)}), file=sys.stderr)
                sys.exit(1)
        else:
            init_recruitment_db()
            print(json.dumps({"status": "ready"}))
    else:
        init_recruitment_db()
        print(json.dumps({"status": "ready"}))

