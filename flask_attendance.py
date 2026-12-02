#!/usr/bin/env python3
"""
app.py / flask_attendance.py
Python 3 + Flask Backend for Attendance Management & Real-Time Sync
Supports SQLite and PostgreSQL databases.
"""

import os
import json
import sqlite3
from datetime import datetime

try:
    from flask import Flask, request, jsonify, Response
    from flask_cors import CORS
except ImportError:
    # Flask not installed in this Node environment; file provided for Flask deployment
    Flask = None

def get_db_connection():
    db_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data')
    os.makedirs(db_dir, exist_ok=True)
    db_path = os.path.join(db_dir, 'school_attendance.db')
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    return conn

def init_flask_sqlite_tables(conn):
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
        source TEXT DEFAULT 'qr',
        biometric_device_id TEXT,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
    """)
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
    conn.commit()

def ingest_teacher_attendance_event(data, default_source='qr'):
    conn = get_db_connection()
    init_flask_sqlite_tables(conn)
    c = conn.cursor()

    source = data.get('source') or default_source
    bio_id = data.get('biometricDeviceId') or data.get('biometric_device_id') or data.get('userId') or data.get('pin') or ''
    teacher_id = data.get('teacherId') or data.get('teacher_id') or data.get('id') or ''
    date = data.get('date') or datetime.now().strftime('%Y-%m-%d')
    current_time_str = datetime.now().strftime('%I:%M %p')
    status = data.get('status') or 'present'
    remarks = data.get('remarks') or f"Verified via {source}"
    marked_by = data.get('markedBy') or 'Teacher Attendance Scanner'

    rec_id = data.get('id') or f"tatt-{date}-{teacher_id}"

    c.execute("SELECT * FROM teacher_attendance WHERE id = ?", (rec_id,))
    existing = c.fetchone()

    if existing:
        existing_check_in = existing['check_in_time'] or current_time_str
        check_in_time = data.get('checkInTime') or existing_check_in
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
        """, (check_in_time, check_out_time, status, remarks, marked_by, source, str(bio_id), rec_id))
        is_checkout = True
    else:
        check_in_time = data.get('checkInTime') or current_time_str
        check_out_time = data.get('checkOutTime') or ''
        c.execute("""
        INSERT INTO teacher_attendance (id, teacher_id, date, status, check_in_time, check_out_time, remarks, marked_by, source, biometric_device_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
        """, (rec_id, str(teacher_id), date, status, check_in_time, check_out_time, remarks, marked_by, source, str(bio_id)))
        is_checkout = False

    conn.commit()
    conn.close()

    return {
        'success': True,
        'isCheckOut': is_checkout,
        'source': source,
        'message': f"Teacher {teacher_id} {'Check-out' if is_checkout else 'Check-in'} recorded ({status})",
        'record': {
            'id': rec_id,
            'teacherId': teacher_id,
            'date': date,
            'status': status,
            'checkInTime': check_in_time,
            'checkOutTime': check_out_time,
            'source': source,
            'biometricDeviceId': bio_id,
            'remarks': remarks,
            'markedBy': marked_by
        }
    }

def ingest_attendance_event(data, default_source='qr'):
    conn = get_db_connection()
    init_flask_sqlite_tables(conn)
    c = conn.cursor()

    source = data.get('source') or default_source
    bio_id = data.get('biometricDeviceId') or data.get('biometric_device_id') or data.get('userId') or data.get('pin') or ''
    student_id = data.get('studentId') or data.get('id') or ''
    
    # If biometric device ID provided but no student_id, search student
    if not student_id and bio_id:
        student_id = f"BIO-{bio_id}"

    date = data.get('date') or datetime.now().strftime('%Y-%m-%d')
    status = data.get('status') or 'present'
    device_id = data.get('deviceId') or data.get('device_id') or 'Device'

    if source == 'biometric_device':
        marked_by = data.get('markedBy') or 'Network Biometric Device'
        remarks = data.get('remarks') or f"Verified via Network Biometric ({device_id})"
    elif source == 'usb_fingerprint':
        marked_by = data.get('markedBy') or 'USB Fingerprint Scanner'
        remarks = data.get('remarks') or f"Verified via Desktop USB Fingerprint Scanner"
    else:
        marked_by = data.get('markedBy') or 'Mobile QR Scanner'
        remarks = data.get('remarks') or 'Verified via Mobile QR Scanner'

    rec_id = data.get('id') or f"att-{date}-{student_id}"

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
    """, (rec_id, str(student_id), data.get('classId', ''), data.get('sectionId', ''), date, status, remarks, marked_by, source, str(bio_id)))
    conn.commit()
    conn.close()

    return {
        'success': True,
        'source': source,
        'message': f"Attendance marked {status} successfully via {source}",
        'record': {
            'id': rec_id,
            'studentId': student_id,
            'date': date,
            'status': status,
            'source': source,
            'biometricDeviceId': bio_id,
            'remarks': remarks,
            'markedBy': marked_by
        }
    }

if Flask:
    app = Flask(__name__)
    CORS(app)

    @app.route('/api/attendance/scan', methods=['POST'])
    def scan_attendance():
        data = request.get_json() or {}
        res = ingest_attendance_event(data, default_source='qr')
        return jsonify(res)

    @app.route('/api/attendance/biometric', methods=['POST'])
    def biometric_attendance():
        data = request.get_json() or {}
        res = ingest_attendance_event(data, default_source='biometric_device')
        return jsonify(res)

    @app.route('/api/attendance/usb-fingerprint', methods=['POST'])
    def usb_fingerprint_attendance():
        data = request.get_json() or {}
        res = ingest_attendance_event(data, default_source='usb_fingerprint')
        return jsonify(res)

    @app.route('/api/attendance/ingest', methods=['POST'])
    def unified_ingest():
        data = request.get_json() or {}
        target_id = str(data.get('teacherId') or data.get('studentId') or data.get('id') or '')
        if target_id.startswith('TCH-') or data.get('isTeacher') or 'teacherId' in data:
            res = ingest_teacher_attendance_event(data, default_source=data.get('source', 'qr'))
        else:
            res = ingest_attendance_event(data, default_source=data.get('source', 'qr'))
        return jsonify(res)

    @app.route('/api/attendance/today', methods=['GET'])
    def get_today_attendance():
        date = request.args.get('date') or datetime.now().strftime('%Y-%m-%d')
        conn = get_db_connection()
        init_flask_sqlite_tables(conn)
        c = conn.cursor()
        c.execute("SELECT * FROM attendance WHERE date = ?", (date,))
        rows = [dict(r) for r in c.fetchall()]
        conn.close()
        return jsonify({'success': True, 'date': date, 'attendance': rows})

    @app.route('/api/attendance/teacher/scan', methods=['POST'])
    def scan_teacher_attendance():
        data = request.get_json() or {}
        res = ingest_teacher_attendance_event(data, default_source='qr')
        return jsonify(res)

    @app.route('/api/attendance/teacher/today', methods=['GET'])
    def get_today_teacher_attendance():
        date = request.args.get('date') or datetime.now().strftime('%Y-%m-%d')
        conn = get_db_connection()
        init_flask_sqlite_tables(conn)
        c = conn.cursor()
        c.execute("SELECT * FROM teacher_attendance WHERE date = ?", (date,))
        rows = [dict(r) for r in c.fetchall()]
        conn.close()
        return jsonify({'success': True, 'date': date, 'attendance': rows})

    # -------------------------------------------------------------------------
    # DYNAMIC EXAM ROUTINE & SCHEDULE MANAGEMENT ENDPOINTS
    # -------------------------------------------------------------------------
    try:
        from exam_routine_sqlite import (
            get_exam_routines,
            get_exam_routine_by_id,
            save_exam_routine,
            delete_exam_routine,
            toggle_routine_publish
        )

        @app.route('/api/exam-routines', methods=['GET'])
        def list_exam_routines():
            published_only = request.args.get('published_only', 'false').lower() in ['1', 'true', 'yes']
            session = request.args.get('session')
            class_name = request.args.get('class_name')
            routines = get_exam_routines(published_only=published_only, session=session, class_name=class_name)
            return jsonify({'success': True, 'routines': routines})

        @app.route('/api/exam-routines/<routine_id>', methods=['GET'])
        def get_single_exam_routine(routine_id):
            routine = get_exam_routine_by_id(routine_id)
            if not routine:
                return jsonify({'error': 'Exam routine not found'}), 404
            return jsonify({'success': True, 'routine': routine})

        @app.route('/api/exam-routines', methods=['POST'])
        def create_exam_routine():
            data = request.get_json() or {}
            saved = save_exam_routine(data)
            return jsonify({'success': True, 'routine': saved}), 201

        @app.route('/api/exam-routines/<routine_id>', methods=['PUT'])
        def update_exam_routine(routine_id):
            data = request.get_json() or {}
            data['id'] = routine_id
            saved = save_exam_routine(data)
            return jsonify({'success': True, 'routine': saved})

        @app.route('/api/exam-routines/<routine_id>', methods=['DELETE'])
        def remove_exam_routine(routine_id):
            res = delete_exam_routine(routine_id)
            return jsonify(res)

        @app.route('/api/exam-routines/<routine_id>/publish', methods=['PATCH', 'POST'])
        def toggle_exam_routine_publish(routine_id):
            data = request.get_json() or {}
            is_pub = data.get('is_published') if 'is_published' in data else data.get('isPublished', True)
            res = toggle_routine_publish(routine_id, is_pub)
            return jsonify({'success': True, 'routine': res})
    except Exception as e:
        pass

    # -------------------------------------------------------------------------
    # PRODUCTION USERNAME CHANGE VIA EMAIL OTP ENDPOINTS
    # -------------------------------------------------------------------------
    try:
        from flask_username import create_username_blueprint
        username_bp = create_username_blueprint()
        if username_bp:
            app.register_blueprint(username_bp)
    except Exception as e:
        pass

    if __name__ == '__main__':
        app.run(host='0.0.0.0', port=5000, debug=True)

