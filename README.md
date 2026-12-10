# School Facility Report System (Card MRI Development Inc.)

Rule-based campus facility reporting, technician dispatch, user approval/counter-checking, and repair history portal powered by Node.js, Express, and Neon PostgreSQL.

## 3 Separated Portal Links
1. **User Portal (Student / Faculty):**
   - Local file: `public/index.html`
   - Local Node Server: `http://localhost:3000/` (or `/user`)
   - Live Render URL: `https://school-facility-report.onrender.com/`
2. **Admin Portal:**
   - Local file: `public/admin.html`
   - Local Node Server: `http://localhost:3000/admin`
   - Live Render URL: `https://school-facility-report.onrender.com/admin`
3. **Maintenance Portal:**
   - Local file: `public/maintenance.html`
   - Local Node Server: `http://localhost:3000/maintenance`
   - Live Render URL: `https://school-facility-report.onrender.com/maintenance`

## Security Passcode
- **Admin & Maintenance Registration Passcode:** `ADMIN2026` (from `.env` and `render.yaml`)

## Features Implemented
- **No Machine Learning — Live Rule-Based Priority & Target Deadline:**
  - **1 Classroom Affected (`May Klase`):** Urgent (`High`) with a **4-hour (Same Day)** target window.
  - **No Class (`Walang Klase`):** Not Urgent (`Low`) with a **3-day (72-hour)** target window.
  - **Target Completion (`Hanggang Kailan Magagawa`):** Displays exact deadline date/time (PHT) and days/hours remaining; editable by Reporter (while Pending), Admin, and Maintenance.
- **Maintenance Completion & User Approval / Counter-Checking:**
  - Maintenance clicks **Start Work** (`In Progress`) — the **Mark as Done** button remains visible.
  - Maintenance approves completion by clicking **Mark as Done**, notifying **both Reporter and Admin**.
  - Reporter reviews the finished repair and clicks **Approve: Nagawa** or **Hindi Nagawa (Needs Rework)** with feedback.
- **Philippine Standard Time (`Asia/Manila` / PHT):** All timestamps, deadlines, notifications, and logs render in PHT.
- **History / Repair History:** Available in User, Admin, and Maintenance portals with completed reports (including attached photos, Maintenance completion approval, and User approval + feedback) and chronological action logs.
