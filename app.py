#!/usr/bin/env python3
"""
app.py
WSGI / Vercel Serverless entrypoint for the Python/Flask backend.
Exposes the Flask application instance 'app' with Attendance, Exam Routine,
and Change Username via Email OTP endpoints.
"""

from flask_attendance import app

if __name__ == '__main__':
    app.run(host='0.0.0.0', port=5000, debug=True)
