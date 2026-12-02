#!/usr/bin/env python3
"""
attendance_sqlite.py
Python 3 + SQLite Attendance Persistence Engine
Directly manages SQLite attendance table for multi-device synchronization.
"""

import os
import sys
import json
import sqlite3
from datetime import datetime

DB_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data')
DB_PATH = os.path.join(DB_DIR, 'school_attendance.db')

def get_connection():
    if not os.path.exists(DB_DIR):
        os.makedirs(DB_DIR, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn

def init_db():
    conn = get_connection()
    c = conn.cursor()
    c.execute("""
    CREATE TABLE IF NOT EXISTS attendance (
        id TEXT PRIMARY KEY,
        student_id TEXT NOT NULL,
        class_id TEXT,
        section_id TEXT,
        date TEXT NOT NULL,
        status TEXT NOT NULL,
        remarks TEXT,
        marked_by TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
    """)
    # Ensure all columns exist if table was previously created without them
    c.execute("PRAGMA table_info(attendance)")
    columns = [row[1] for row in c.fetchall()]
    if 'updated_at' not in columns:
        try:
            c.execute("ALTER TABLE attendance ADD COLUMN updated_at DATETIME DEFAULT CURRENT_TIMESTAMP")
        except Exception:
            pass
    if 'source' not in columns:
        try:
            c.execute("ALTER TABLE attendance ADD COLUMN source TEXT DEFAULT 'qr'")
        except Exception:
            pass
    if 'biometric_device_id' not in columns:
        try:
            c.execute("ALTER TABLE attendance ADD COLUMN biometric_device_id TEXT")
        except Exception:
            pass
    c.execute("CREATE INDEX IF NOT EXISTS idx_attendance_date ON attendance(date)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_attendance_student ON attendance(student_id)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_attendance_biometric ON attendance(biometric_device_id)")

    # 2. Teacher Attendance Table
    c.execute("""
    CREATE TABLE IF NOT EXISTS teacher_attendance (
        id TEXT PRIMARY KEY,
        teacher_id TEXT NOT NULL,
        date TEXT NOT NULL,
        status TEXT NOT NULL,
        check_in_time TEXT,
        check_out_time TEXT,
        remarks TEXT,
        marked_by TEXT,
        source TEXT DEFAULT 'qr',
        biometric_device_id TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
    """)
    c.execute("CREATE INDEX IF NOT EXISTS idx_teacher_att_date ON teacher_attendance(date)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_teacher_att_tch ON teacher_attendance(teacher_id)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_teacher_att_bio ON teacher_attendance(biometric_device_id)")
    conn.commit()
    conn.close()

def record_attendance(data):
    init_db()
    conn = get_connection()
    c = conn.cursor()

    rec_id = data.get('id')
    student_id = data.get('studentId') or data.get('student_id') or ''
    class_id = data.get('classId') or data.get('class_id') or ''
    section_id = data.get('sectionId') or data.get('section_id') or ''
    date = data.get('date') or datetime.now().strftime('%Y-%m-%d')
    status = data.get('status') or 'present'
    remarks = data.get('remarks') or ''
    marked_by = data.get('markedBy') or data.get('marked_by') or 'Mobile QR Scanner'
    source = data.get('source') or 'qr'
    biometric_device_id = data.get('biometricDeviceId') or data.get('biometric_device_id') or ''

    if not rec_id:
        rec_id = f"att-{date}-{student_id}"

    # Upsert attendance record
    c.execute("""
    INSERT INTO attendance (id, student_id, class_id, section_id, date, status, remarks, marked_by, source, biometric_device_id, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
        status = excluded.status,
        remarks = excluded.remarks,
        marked_by = excluded.marked_by,
        source = excluded.source,
        biometric_device_id = excluded.biometric_device_id,
        updated_at = datetime('now')
    """, (rec_id, student_id, class_id, section_id, date, status, remarks, marked_by, source, biometric_device_id))

    conn.commit()
    conn.close()
    return {
        "success": True,
        "id": rec_id,
        "studentId": student_id,
        "classId": class_id,
        "sectionId": section_id,
        "date": date,
        "status": status,
        "remarks": remarks,
        "markedBy": marked_by,
        "source": source,
        "biometricDeviceId": biometric_device_id
    }

def get_records_by_date(date_str):
    init_db()
    conn = get_connection()
    c = conn.cursor()
    c.execute("SELECT * FROM attendance WHERE date = ?", (date_str,))
    rows = c.fetchall()
    results = []
    for r in rows:
        results.append({
            "id": r["id"],
            "studentId": r["student_id"],
            "classId": r["class_id"],
            "sectionId": r["section_id"],
            "date": r["date"],
            "status": r["status"],
            "remarks": r["remarks"],
            "markedBy": r["marked_by"],
            "source": r["source"] if "source" in r.keys() else "qr",
            "biometricDeviceId": r["biometric_device_id"] if "biometric_device_id" in r.keys() else "",
            "timestamp": r["timestamp"]
        })
def record_teacher_attendance(data):
    init_db()
    conn = get_connection()
    c = conn.cursor()

    rec_id = data.get('id')
    teacher_id = data.get('teacherId') or data.get('teacher_id') or ''
    date = data.get('date') or datetime.now().strftime('%Y-%m-%d')
    current_time_str = datetime.now().strftime('%I:%M %p')
    status = data.get('status') or 'present'
    remarks = data.get('remarks') or ''
    marked_by = data.get('markedBy') or data.get('marked_by') or 'Teacher QR Scanner'
    source = data.get('source') or 'qr'
    biometric_device_id = data.get('biometricDeviceId') or data.get('biometric_device_id') or ''

    if not rec_id:
        rec_id = f"tatt-{date}-{teacher_id}"

    # Check if record exists for this date and teacher
    c.execute("SELECT * FROM teacher_attendance WHERE id = ?", (rec_id,))
    existing = c.fetchone()

    if existing:
        # Existing record: update check_out_time on subsequent scans, or use provided
        existing_check_in = existing['check_in_time'] or current_time_str
        check_in_time = data.get('checkInTime') or existing_check_in
        # If checkOutTime provided in data, use it; otherwise set current time as check-out
        check_out_time = data.get('checkOutTime') or current_time_str
        status = data.get('status') or existing['status'] or 'present'

        c.execute("""
        UPDATE teacher_attendance
        SET check_in_time = ?,
            check_out_time = ?,
            status = ?,
            remarks = ?,
            marked_by = ?,
            source = ?,
            biometric_device_id = ?,
            updated_at = datetime('now')
        WHERE id = ?
        """, (check_in_time, check_out_time, status, remarks, marked_by, source, biometric_device_id, rec_id))
    else:
        # First scan of the day: record check-in time
        check_in_time = data.get('checkInTime') or current_time_str
        check_out_time = data.get('checkOutTime') or ''

        c.execute("""
        INSERT INTO teacher_attendance (id, teacher_id, date, status, check_in_time, check_out_time, remarks, marked_by, source, biometric_device_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        """, (rec_id, teacher_id, date, status, check_in_time, check_out_time, remarks, marked_by, source, biometric_device_id))

    conn.commit()
    conn.close()
    return {
        "success": True,
        "id": rec_id,
        "teacherId": teacher_id,
        "date": date,
        "status": status,
        "checkInTime": check_in_time,
        "checkOutTime": check_out_time,
        "remarks": remarks,
        "markedBy": marked_by,
        "source": source,
        "biometricDeviceId": biometric_device_id,
        "isCheckOut": bool(existing)
    }

def get_teacher_records_by_date(date_str):
    init_db()
    conn = get_connection()
    c = conn.cursor()
    c.execute("SELECT * FROM teacher_attendance WHERE date = ?", (date_str,))
    rows = c.fetchall()
    results = []
    for r in rows:
        results.append({
            "id": r["id"],
            "teacherId": r["teacher_id"],
            "date": r["date"],
            "status": r["status"],
            "checkInTime": r["check_in_time"] or "",
            "checkOutTime": r["check_out_time"] or "",
            "remarks": r["remarks"] or "",
            "markedBy": r["marked_by"] or "",
            "source": r["source"] if "source" in r.keys() else "qr",
            "biometricDeviceId": r["biometric_device_id"] if "biometric_device_id" in r.keys() else "",
            "timestamp": r["timestamp"]
        })
    conn.close()
    return results

if __name__ == '__main__':
    if len(sys.argv) > 1:
        cmd = sys.argv[1]
        if cmd == 'init':
            init_db()
            print(json.dumps({"status": "initialized", "db": DB_PATH}))
        elif cmd == 'record' and len(sys.argv) > 2:
            try:
                payload = json.loads(sys.argv[2])
                res = record_attendance(payload)
                print(json.dumps(res))
            except Exception as e:
                print(json.dumps({"error": str(e)}), file=sys.stderr)
                sys.exit(1)
        elif cmd == 'get' and len(sys.argv) > 2:
            records = get_records_by_date(sys.argv[2])
            print(json.dumps(records))
        elif cmd == 'record_teacher' and len(sys.argv) > 2:
            try:
                payload = json.loads(sys.argv[2])
                res = record_teacher_attendance(payload)
                print(json.dumps(res))
            except Exception as e:
                print(json.dumps({"error": str(e)}), file=sys.stderr)
                sys.exit(1)
        elif cmd == 'get_teacher' and len(sys.argv) > 2:
            records = get_teacher_records_by_date(sys.argv[2])
            print(json.dumps(records))
        else:
            init_db()
            print(json.dumps({"status": "ready"}))
    else:
        init_db()
        print(json.dumps({"status": "ready"}))
