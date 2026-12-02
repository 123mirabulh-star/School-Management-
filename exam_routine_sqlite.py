#!/usr/bin/env python3
"""
exam_routine_sqlite.py
Python 3 SQLite Database Module for Exam Routine & Schedule Management
Strictly isolated from existing marks, admission, attendance, and student tables.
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
    conn.execute("PRAGMA foreign_keys = ON")
    conn.row_factory = sqlite3.Row
    return conn

def init_exam_routine_db():
    conn = get_connection()
    c = conn.cursor()

    # 1. Exam Routines Table
    c.execute("""
    CREATE TABLE IF NOT EXISTS exam_routines (
        id TEXT PRIMARY KEY,
        exam_name TEXT NOT NULL,
        class_name TEXT NOT NULL,
        section TEXT,
        session TEXT DEFAULT '2026',
        is_published INTEGER DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
    """)

    # 2. Exam Routine Items Table with Foreign Key
    c.execute("""
    CREATE TABLE IF NOT EXISTS exam_routine_items (
        id TEXT PRIMARY KEY,
        routine_id TEXT NOT NULL,
        subject_name TEXT NOT NULL,
        exam_date TEXT NOT NULL,
        exam_day TEXT NOT NULL,
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        room_number TEXT,
        sort_order INTEGER DEFAULT 0,
        FOREIGN KEY (routine_id) REFERENCES exam_routines(id) ON DELETE CASCADE
    )
    """)

    # Indexes
    c.execute("CREATE INDEX IF NOT EXISTS idx_exam_routines_session ON exam_routines(session)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_exam_routines_class ON exam_routines(class_name)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_exam_routines_pub ON exam_routines(is_published)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_routine_items_routine_id ON exam_routine_items(routine_id)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_routine_items_date ON exam_routine_items(exam_date)")

    # Seed initial demo routine if completely empty
    c.execute("SELECT COUNT(*) as count FROM exam_routines")
    count = c.fetchone()['count']
    if count == 0:
        seed_initial_demo_routines(c)

    conn.commit()
    conn.close()

def seed_initial_demo_routines(cursor):
    """Seed sample 2026 Exam Routine so users have immediate previewable data."""
    now_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S')

    routines_data = [
        {
            "id": "routine-2026-c10-hy",
            "exam_name": "Half Yearly Examination",
            "class_name": "Class Ten",
            "section": "All Sections",
            "session": "2026",
            "is_published": 1,
            "created_at": now_str,
            "updated_at": now_str,
            "items": [
                {"id": "item-c10-1", "subject_name": "Bangla 1st Paper", "exam_date": "2026-06-15", "exam_day": "Monday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 201", "sort_order": 1},
                {"id": "item-c10-2", "subject_name": "Bangla 2nd Paper", "exam_date": "2026-06-17", "exam_day": "Wednesday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 201", "sort_order": 2},
                {"id": "item-c10-3", "subject_name": "English 1st Paper", "exam_date": "2026-06-20", "exam_day": "Saturday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 202", "sort_order": 3},
                {"id": "item-c10-4", "subject_name": "English 2nd Paper", "exam_date": "2026-06-22", "exam_day": "Monday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 202", "sort_order": 4},
                {"id": "item-c10-5", "subject_name": "General Mathematics", "exam_date": "2026-06-24", "exam_day": "Wednesday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 203", "sort_order": 5},
                {"id": "item-c10-6", "subject_name": "Higher Mathematics / Biology", "exam_date": "2026-06-27", "exam_day": "Saturday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Auditorium", "sort_order": 6},
                {"id": "item-c10-7", "subject_name": "Physics / Accounting", "exam_date": "2026-06-29", "exam_day": "Monday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 204", "sort_order": 7},
                {"id": "item-c10-8", "subject_name": "Chemistry / Business Org.", "exam_date": "2026-07-02", "exam_day": "Thursday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 204", "sort_order": 8},
                {"id": "item-c10-9", "subject_name": "ICT (Information & Comm. Tech)", "exam_date": "2026-07-05", "exam_day": "Sunday", "start_time": "10:00 AM", "end_time": "12:00 PM", "room_number": "Computer Lab", "sort_order": 9}
            ]
        },
        {
            "id": "routine-2026-c9-hy",
            "exam_name": "Half Yearly Examination",
            "class_name": "Class Nine",
            "section": "All Sections",
            "session": "2026",
            "is_published": 1,
            "created_at": now_str,
            "updated_at": now_str,
            "items": [
                {"id": "item-c9-1", "subject_name": "Bangla 1st Paper", "exam_date": "2026-06-15", "exam_day": "Monday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 101", "sort_order": 1},
                {"id": "item-c9-2", "subject_name": "Bangla 2nd Paper", "exam_date": "2026-06-17", "exam_day": "Wednesday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 101", "sort_order": 2},
                {"id": "item-c9-3", "subject_name": "English 1st Paper", "exam_date": "2026-06-20", "exam_day": "Saturday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 102", "sort_order": 3},
                {"id": "item-c9-4", "subject_name": "English 2nd Paper", "exam_date": "2026-06-22", "exam_day": "Monday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 102", "sort_order": 4},
                {"id": "item-c9-5", "subject_name": "General Mathematics", "exam_date": "2026-06-24", "exam_day": "Wednesday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 103", "sort_order": 5},
                {"id": "item-c9-6", "subject_name": "Bangladesh & Global Studies", "exam_date": "2026-06-28", "exam_day": "Sunday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 104", "sort_order": 6},
                {"id": "item-c9-7", "subject_name": "General Science", "exam_date": "2026-06-30", "exam_day": "Tuesday", "start_time": "10:00 AM", "end_time": "01:00 PM", "room_number": "Room 104", "sort_order": 7}
            ]
        }
    ]

    for r in routines_data:
        cursor.execute("""
        INSERT OR IGNORE INTO exam_routines (id, exam_name, class_name, section, session, is_published, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """, (r["id"], r["exam_name"], r["class_name"], r["section"], r["session"], r["is_published"], r["created_at"], r["updated_at"]))

        for item in r["items"]:
            cursor.execute("""
            INSERT OR IGNORE INTO exam_routine_items (id, routine_id, subject_name, exam_date, exam_day, start_time, end_time, room_number, sort_order)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (item["id"], r["id"], item["subject_name"], item["exam_date"], item["exam_day"], item["start_time"], item["end_time"], item["room_number"], item["sort_order"]))

def get_exam_routines(published_only=False, session=None, class_name=None):
    init_exam_routine_db()
    conn = get_connection()
    c = conn.cursor()

    query = "SELECT * FROM exam_routines WHERE 1=1"
    params = []

    if published_only:
        query += " AND is_published = 1"
    if session:
        query += " AND session = ?"
        params.append(str(session))
    if class_name and class_name.lower() != 'all':
        query += " AND class_name = ?"
        params.append(str(class_name))

    query += " ORDER BY updated_at DESC, created_at DESC"
    c.execute(query, params)
    routines = [dict(row) for row in c.fetchall()]

    for r in routines:
        r["is_published"] = bool(r["is_published"])
        c.execute("""
        SELECT * FROM exam_routine_items
        WHERE routine_id = ?
        ORDER BY sort_order ASC, exam_date ASC, start_time ASC
        """, (r["id"],))
        r["items"] = [dict(item) for item in c.fetchall()]

    conn.close()
    return routines

def get_exam_routine_by_id(routine_id):
    init_exam_routine_db()
    conn = get_connection()
    c = conn.cursor()

    c.execute("SELECT * FROM exam_routines WHERE id = ?", (routine_id,))
    row = c.fetchone()
    if not row:
        conn.close()
        return None

    routine = dict(row)
    routine["is_published"] = bool(routine["is_published"])

    c.execute("""
    SELECT * FROM exam_routine_items
    WHERE routine_id = ?
    ORDER BY sort_order ASC, exam_date ASC, start_time ASC
    """, (routine_id,))
    routine["items"] = [dict(item) for item in c.fetchall()]

    conn.close()
    return routine

def save_exam_routine(data):
    init_exam_routine_db()
    conn = get_connection()
    c = conn.cursor()

    routine_id = data.get("id") or f"routine-{int(datetime.now().timestamp()*1000)}"
    exam_name = data.get("exam_name") or data.get("examName") or "Term Examination"
    class_name = data.get("class_name") or data.get("className") or "General"
    section = data.get("section") or "All Sections"
    session = data.get("session") or "2026"
    is_published = 1 if (data.get("is_published") or data.get("isPublished", True)) in [True, 1, '1', 'true', 'True'] else 0
    now_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S')

    # Upsert exam_routines
    c.execute("SELECT id FROM exam_routines WHERE id = ?", (routine_id,))
    existing = c.fetchone()

    if existing:
        c.execute("""
        UPDATE exam_routines
        SET exam_name = ?, class_name = ?, section = ?, session = ?, is_published = ?, updated_at = ?
        WHERE id = ?
        """, (exam_name, class_name, section, session, is_published, now_str, routine_id))
    else:
        c.execute("""
        INSERT INTO exam_routines (id, exam_name, class_name, section, session, is_published, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        """, (routine_id, exam_name, class_name, section, session, is_published, now_str, now_str))

    # Replace items
    c.execute("DELETE FROM exam_routine_items WHERE routine_id = ?", (routine_id,))

    items = data.get("items") or []
    for idx, item in enumerate(items):
        item_id = item.get("id") or f"item-{routine_id}-{idx+1}-{int(datetime.now().timestamp()*1000)%10000}"
        subject_name = item.get("subject_name") or item.get("subjectName") or "Subject"
        exam_date = item.get("exam_date") or item.get("examDate") or ""
        exam_day = item.get("exam_day") or item.get("examDay") or ""
        start_time = item.get("start_time") or item.get("startTime") or "10:00 AM"
        end_time = item.get("end_time") or item.get("endTime") or "01:00 PM"
        room_number = item.get("room_number") or item.get("roomNumber") or ""
        sort_order = item.get("sort_order") if item.get("sort_order") is not None else (idx + 1)

        c.execute("""
        INSERT INTO exam_routine_items (id, routine_id, subject_name, exam_date, exam_day, start_time, end_time, room_number, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (item_id, routine_id, subject_name, exam_date, exam_day, start_time, end_time, room_number, sort_order))

    conn.commit()
    conn.close()

    return get_exam_routine_by_id(routine_id)

def delete_exam_routine(routine_id):
    init_exam_routine_db()
    conn = get_connection()
    c = conn.cursor()

    c.execute("DELETE FROM exam_routine_items WHERE routine_id = ?", (routine_id,))
    c.execute("DELETE FROM exam_routines WHERE id = ?", (routine_id,))
    affected = c.rowcount

    conn.commit()
    conn.close()
    return {"success": True, "deleted_id": routine_id, "affected": affected}

def toggle_routine_publish(routine_id, is_published):
    init_exam_routine_db()
    conn = get_connection()
    c = conn.cursor()

    pub_val = 1 if is_published in [True, 1, '1', 'true', 'True'] else 0
    now_str = datetime.now().strftime('%Y-%m-%d %H:%M:%S')

    c.execute("""
    UPDATE exam_routines
    SET is_published = ?, updated_at = ?
    WHERE id = ?
    """, (pub_val, now_str, routine_id))

    conn.commit()
    conn.close()

    return get_exam_routine_by_id(routine_id)

if __name__ == '__main__':
    init_exam_routine_db()
    if len(sys.argv) > 1:
        cmd = sys.argv[1]
        try:
            if cmd == 'get_all':
                pub_only = len(sys.argv) > 2 and sys.argv[2].lower() in ['1', 'true', 'yes']
                session = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] not in ['', 'all', 'None'] else None
                class_name = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] not in ['', 'all', 'None'] else None
                res = get_exam_routines(published_only=pub_only, session=session, class_name=class_name)
                print(json.dumps({"success": True, "routines": res}))
            elif cmd == 'get_one' and len(sys.argv) > 2:
                res = get_exam_routine_by_id(sys.argv[2])
                print(json.dumps({"success": True, "routine": res}))
            elif cmd == 'save' and len(sys.argv) > 2:
                payload = json.loads(sys.argv[2])
                res = save_exam_routine(payload)
                print(json.dumps({"success": True, "routine": res}))
            elif cmd == 'delete' and len(sys.argv) > 2:
                res = delete_exam_routine(sys.argv[2])
                print(json.dumps(res))
            elif cmd == 'toggle_publish' and len(sys.argv) > 3:
                res = toggle_routine_publish(sys.argv[2], sys.argv[3])
                print(json.dumps({"success": True, "routine": res}))
            else:
                print(json.dumps({"status": "ready", "module": "exam_routine_sqlite"}))
        except Exception as e:
            print(json.dumps({"error": str(e)}), file=sys.stderr)
            sys.exit(1)
    else:
        print(json.dumps({"status": "ready", "module": "exam_routine_sqlite"}))
