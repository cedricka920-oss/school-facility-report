'use strict';

const TOKEN_STORAGE_KEY = 'sfr_auth_token';
const RENDER_API_URL = 'https://school-facility-report.onrender.com';
const IS_SAME_ORIGIN_SERVER =
  window.location.protocol !== 'file:' &&
  (
    window.location.hostname.endsWith('.onrender.com') ||
    ((window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1') && window.location.port === '3000')
  );
const API_BASE = IS_SAME_ORIGIN_SERVER ? '' : RENDER_API_URL;
const PORTAL_MODE = document.body?.dataset?.portalMode || 'user'; // 'user' | 'staff'

const ASSIGNABLE_STAFF = [
  { name: 'Maintenance 1', role: 'Electrical & HVAC Tech' },
  { name: 'Maintenance 2', role: 'Plumbing & Sanitation Tech' },
  { name: 'Maintenance 3', role: 'Structural, IT & Library Tech' }
];

const COMPLETED_STATUSES = ['Completed', 'Resolved'];

// APP STATE
let currentUser = null;
let tickets = [];
let historyTickets = [];
let auditLogs = [];
let indicatorsData = [];
let indicatorsMeta = { totalCount: 0, passedCount: 0, urgentCount: 0, noClassCount: 0, filteredCount: 0, page: 1, totalPages: 1, limit: 50 };
let indSearchDebounceTimer = null;
let notifications = [];
let knownNotificationIds = new Set();
let hasLoadedNotificationsOnce = false;
let isLoadingTickets = false;
let ticketToDeleteId = null;
let currentAttachedImageBase64 = null;
let autoRefreshTimer = null;
let phtClockTimer = null;
let notifStream = null;
let sharedAudioCtx = null;
let activeHistorySubTab = 'completed'; // 'completed' | 'logs' | 'indicators'
const liveSyncChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('sfr_live_sync') : null;

function getStaffRole(name) {
  const match = ASSIGNABLE_STAFF.find(s => s.name === name);
  return match ? match.role : '';
}

function formatAssignedStaff(name) {
  if (!name || name === 'Unassigned') return 'Unassigned';
  const role = getStaffRole(name);
  return role ? `${name} (${role})` : name;
}

function getAuthToken() {
  return sessionStorage.getItem(TOKEN_STORAGE_KEY);
}

function setAuthToken(token) {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  if (token) {
    sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
  } else {
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  }
}

async function apiRequest(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const token = getAuthToken();
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    });
  } catch {
    throw new Error('Could not reach the server. If Render was asleep, wait ~30 seconds and try again.');
  }

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (response.status === 401 && currentUser) {
      handleLogout(false);
    }
    const err = new Error(data.error || `Request failed (${response.status})`);
    err.status = response.status;
    throw err;
  }

  return data;
}

function escapeHTML(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[ch]);
}

function isSafeDataImageUrl(value) {
  return typeof value === 'string' && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value);
}

// Always format timestamps in Philippine Standard Time (Asia/Manila, UTC+8)
function formatTimestamp(isoString) {
  if (!isoString) return '—';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return String(isoString);
  return (
    date.toLocaleString('en-PH', {
      timeZone: 'Asia/Manila',
      year: 'numeric',
      month: 'short',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    }) + ' PHT'
  );
}

function toManilaDatetimeLocalValue(isoString) {
  if (!isoString) return '';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Manila',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const hr = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day}T${hr}:${map.minute}`;
}

function parseManilaDatetimeLocal(localVal) {
  if (!localVal) return null;
  // Interpret datetime-local input explicitly as Philippine Time (+08:00)
  const parsed = new Date(`${localVal}:00+08:00`);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed.toISOString();
}

function formatRemainingDeadline(targetIso, status) {
  if (!targetIso) return '<span class="text-slate-400">Not set</span>';
  if (COMPLETED_STATUSES.includes(status)) {
    return `<span class="text-emerald-300 font-semibold">${escapeHTML(formatTimestamp(targetIso))}</span>`;
  }
  const targetMs = new Date(targetIso).getTime();
  if (Number.isNaN(targetMs)) return escapeHTML(String(targetIso));
  const diffMs = targetMs - Date.now();
  const absHours = Math.round(Math.abs(diffMs) / 3600000);
  const absDays = Math.floor(absHours / 24);
  const remHours = absHours % 24;
  const spanLabel = absDays > 0 ? `${absDays}d ${remHours}h` : `${Math.max(1, absHours)}h`;
  if (diffMs < 0) {
    return `<span class="text-red-300 font-bold">Overdue by ${spanLabel}</span>`;
  }
  return `<span class="text-emerald-300 font-semibold">${spanLabel} left</span>`;
}

function startPhilippineClock() {
  const clockEls = document.querySelectorAll('[data-pht-clock]');
  const update = () => {
    const nowText =
      new Date().toLocaleString('en-PH', {
        timeZone: 'Asia/Manila',
        month: 'short',
        day: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: true
      }) + ' PHT';
    clockEls.forEach(el => {
      el.innerText = nowText;
    });
  };
  update();
  if (phtClockTimer) clearInterval(phtClockTimer);
  phtClockTimer = setInterval(update, 1000);
}

function getInitials(name) {
  const parts = String(name || 'U').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'U';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function createPasswordToggles() {
  ['login-password', 'reg-password', 'reg-confirm-password', 'reg-admin-code'].forEach(id => {
    const input = document.getElementById(id);
    if (!input || input.dataset.toggleReady) return;
    input.dataset.toggleReady = 'true';
    const wrapper = document.createElement('div');
    wrapper.className = 'relative';
    input.parentNode.insertBefore(wrapper, input);
    wrapper.appendChild(input);
    input.classList.add('pr-16');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className =
      'absolute right-2.5 top-1/2 -translate-y-1/2 px-2 py-1 rounded-md text-xs font-semibold text-emerald-400 hover:bg-emerald-950/50 hover:text-emerald-300 min-h-0 transition';
    toggle.textContent = 'Show';
    toggle.setAttribute('aria-label', 'Show password');
    toggle.addEventListener('click', () => {
      const visible = input.type === 'password';
      input.type = visible ? 'text' : 'password';
      toggle.textContent = visible ? 'Hide' : 'Show';
      toggle.setAttribute('aria-label', visible ? 'Hide password' : 'Show password');
    });
    wrapper.appendChild(toggle);
  });
}

// =============================================================================
// TRANSPARENT RULE-BASED ENGINE (NO MACHINE LEARNING)
// =============================================================================
function evaluateFacilityRulesClient({
  category = '',
  location = '',
  description = '',
  classStatus = 'May Klase',
  estimatedDays = '',
  estimatedHours = '',
  targetCompletionAt = '',
  baseDate = new Date()
}) {
  const combinedText = `${category} ${location} ${description}`.toLowerCase();
  const hasSafetyHazard = /(spark|fire|smoke|burn|shock|electrocut|short.?circuit|exposed.?wire|flood|collapse|broken.?glass|gas|hazard|danger|live.?wire)/i.test(
    combinedText
  );
  const isNoClass =
    classStatus === 'Walang Klase' ||
    /\b(walang klase|no class|vacant|bakante|no ongoing class)\b/i.test(combinedText);
  const resolvedClassStatus = isNoClass ? 'Walang Klase' : 'May Klase';
  const isClassroom =
    /\b(room|classroom|silid|rm\.?|lab|lecture|class)\b/i.test(`${location} ${description}`) ||
    /main academic building|computer & it lab wing/i.test(location);

  let recommendedUrgency = 'Medium';
  let defaultHours = 24;
  let defaultDays = 1;
  let ruleExplanation =
    'Standard Area Rule: Shared area issue set to Normal (Medium) priority with 1-day (24h) target.';

  if (hasSafetyHazard) {
    recommendedUrgency = 'High';
    defaultHours = 2;
    defaultDays = 1;
    ruleExplanation =
      'Safety Hazard Rule: Active electrical/fire/flood hazard detected — Urgent (High) within 2 hours.';
  } else if (isNoClass) {
    recommendedUrgency = 'Low';
    defaultHours = 72;
    defaultDays = 3;
    ruleExplanation =
      'No Class Rule (Walang Klase): No active class in room — Not Urgent (Low) within 3 days (72h).';
  } else if (isClassroom) {
    recommendedUrgency = 'High';
    defaultHours = 4;
    defaultDays = 1;
    ruleExplanation =
      'Classroom Rule (1 Classroom Affected, May Klase): Ongoing class affected — Urgent (High) within 4 hours.';
  }

  let recommendedStaff = 'Maintenance 3';
  let routingReason = 'Structural / IT / Library -> Maintenance 3';
  if (category === 'Air Conditioning / HVAC' || category === 'Electrical / Lighting') {
    recommendedStaff = 'Maintenance 1';
    routingReason = 'HVAC / Electrical -> Maintenance 1';
  } else if (category === 'Plumbing / Water' || category === 'Sanitation / Cleaning') {
    recommendedStaff = 'Maintenance 2';
    routingReason = 'Plumbing / Sanitation -> Maintenance 2';
  }

  let finalHours = defaultHours;
  let finalDays = defaultDays;
  if (Number.isFinite(Number(estimatedDays)) && Number(estimatedDays) >= 1) {
    finalDays = Math.min(60, Math.round(Number(estimatedDays)));
    finalHours =
      Number.isFinite(Number(estimatedHours)) && Number(estimatedHours) >= 1
        ? Math.min(1440, Math.round(Number(estimatedHours)))
        : finalDays * 24;
  } else if (Number.isFinite(Number(estimatedHours)) && Number(estimatedHours) >= 1) {
    finalHours = Math.min(1440, Math.round(Number(estimatedHours)));
    finalDays = Math.max(1, Math.ceil(finalHours / 24));
  }

  let computedTarget = new Date(baseDate.getTime() + finalHours * 3600 * 1000);
  if (targetCompletionAt) {
    const parsedIso = targetCompletionAt.includes('T') && !targetCompletionAt.endsWith('Z') && !targetCompletionAt.includes('+')
      ? parseManilaDatetimeLocal(targetCompletionAt)
      : targetCompletionAt;
    if (parsedIso) {
      const d = new Date(parsedIso);
      if (!Number.isNaN(d.getTime())) {
        computedTarget = d;
        finalHours = Math.max(1, Math.round((d.getTime() - baseDate.getTime()) / 3600000));
        finalDays = Math.max(1, Math.ceil(finalHours / 24));
      }
    }
  }

  return {
    classStatus: resolvedClassStatus,
    hasClass: !isNoClass,
    hasSafetyHazard,
    isClassroom,
    recommendedUrgency,
    estimatedHours: finalHours,
    estimatedDays: finalDays,
    targetCompletionAt: computedTarget.toISOString(),
    targetCompletionPHT: formatTimestamp(computedTarget.toISOString()),
    recommendedStaff,
    recommendedStaffLabel: formatAssignedStaff(recommendedStaff),
    routingReason,
    ruleExplanation
  };
}

function getTicketRuleAnalysis(ticket) {
  if (ticket.rule_analysis) {
    return {
      ...ticket.rule_analysis,
      recommendedStaffLabel: formatAssignedStaff(ticket.rule_analysis.recommendedStaff)
    };
  }
  return evaluateFacilityRulesClient({
    category: ticket.category,
    location: ticket.location,
    description: ticket.description,
    classStatus: ticket.class_status || 'May Klase',
    estimatedDays: ticket.estimated_days,
    estimatedHours: ticket.estimated_hours,
    targetCompletionAt: ticket.target_completion_at,
    baseDate: ticket.created_at ? new Date(ticket.created_at) : new Date()
  });
}

// =============================================================================
// IMAGE LIGHTBOX & MODALS
// =============================================================================
function openTicketLightbox(id, source = 'reporter') {
  const ticket = tickets.find(t => t.id === id) || historyTickets.find(t => t.id === id);
  if (!ticket) return;
  const imgSrc = source === 'maintenance' ? ticket.maintenance_image_data : ticket.image_data;
  if (!isSafeDataImageUrl(imgSrc)) return;
  const label = source === 'maintenance' ? 'Maintenance Repair Photo Evidence' : 'Reporter Defect Photo Evidence';
  openImageLightbox(imgSrc, `${ticket.id} · ${ticket.location} (${label})`);
}

function openImageLightbox(src, caption) {
  if (!isSafeDataImageUrl(src)) return;
  document.getElementById('lightbox-img').src = src;
  document.getElementById('lightbox-caption').innerText = caption || 'Defect Photo Evidence';
  document.getElementById('image-lightbox-modal').classList.remove('hidden');
}

function closeImageLightbox() {
  document.getElementById('image-lightbox-modal').classList.add('hidden');
  document.getElementById('lightbox-img').src = '';
}

// =============================================================================
// AUTHENTICATION & SESSION
// =============================================================================
function isRoleAllowedInPortal(role) {
  if (PORTAL_MODE === 'admin') return isDispatchRole(role);
  if (PORTAL_MODE === 'maintenance') return isMaintenanceRole(role);
  if (PORTAL_MODE === 'user') return !isDispatchRole(role) && !isMaintenanceRole(role);
  return true;
}

function getWrongPortalMessage(role) {
  if (isDispatchRole(role)) {
    return 'Admin account ito. Pakibuksan ang Admin Portal link (admin.html o /admin).';
  }
  if (isMaintenanceRole(role)) {
    return 'Maintenance account ito. Pakibuksan ang Maintenance Portal link (maintenance.html o /maintenance).';
  }
  return 'User account ito. Pakibuksan ang User Portal link (index.html o /).';
}

function switchAuthTab(tab) {
  const loginForm = document.getElementById('form-login');
  const registerForm = document.getElementById('form-register');
  const loginBtn = document.getElementById('tab-login-btn');
  const userBtn = document.getElementById('tab-user-register-btn');
  const adminBtn = document.getElementById('tab-admin-register-btn');
  const maintBtn = document.getElementById('tab-maint-register-btn');
  const staffBtn = document.getElementById('tab-staff-register-btn');
  const roleWrapper = document.getElementById('reg-role-wrapper');
  const heading = document.getElementById('register-heading');
  const subheading = document.getElementById('register-subheading');
  const submitBtn = document.getElementById('register-submit-btn');

  document.getElementById('login-error-msg')?.classList.add('hidden');
  document.getElementById('register-error-msg')?.classList.add('hidden');
  const active = 'flex-1 py-2 text-center text-xs sm:text-sm font-semibold text-emerald-400 bg-slate-800 rounded-lg shadow-sm transition';
  const inactive = 'flex-1 py-2 text-center text-xs sm:text-sm font-semibold text-slate-400 hover:text-slate-100 rounded-lg transition';
  [loginBtn, userBtn, adminBtn, maintBtn, staffBtn].filter(Boolean).forEach(btn => {
    btn.className = inactive;
  });

  if (tab === 'login') {
    loginForm.classList.remove('hidden');
    registerForm.classList.add('hidden');
    if (loginBtn) loginBtn.className = active;
    return;
  }

  loginForm.classList.add('hidden');
  registerForm.classList.remove('hidden');
  const roleEl = document.getElementById('reg-role');

  if (tab === 'admin-register') {
    if (adminBtn) adminBtn.className = active;
    roleWrapper?.classList.add('hidden');
    if (roleEl) roleEl.value = 'Admin';
    if (heading) heading.innerText = 'Admin Registration';
    if (subheading) subheading.innerText = 'Create the Facility Administrator account (Passcode required).';
    if (submitBtn) submitBtn.innerText = 'Register Admin Account';
  } else if (tab === 'maint-register') {
    if (maintBtn) maintBtn.className = active;
    roleWrapper?.classList.remove('hidden');
    if (roleEl && !isMaintenanceRole(roleEl.value)) roleEl.value = 'Maintenance 1';
    if (heading) heading.innerText = 'Maintenance Technician Registration';
    if (subheading) subheading.innerText = 'Create a Maintenance 1, 2, or 3 account (Passcode required).';
    if (submitBtn) submitBtn.innerText = 'Register Maintenance Account';
  } else if (tab === 'staff-register') {
    if (staffBtn) staffBtn.className = active;
    roleWrapper?.classList.remove('hidden');
    if (roleEl) roleEl.value = 'Admin';
    if (heading) heading.innerText = 'Admin & Maintenance Registration';
    if (subheading) subheading.innerText = 'Create an account for the facility administrator or maintenance staff.';
    if (submitBtn) submitBtn.innerText = 'Register Staff Account';
  } else {
    if (userBtn) userBtn.className = active;
    roleWrapper?.classList.add('hidden');
    if (roleEl) roleEl.value = 'Student';
    if (heading) heading.innerText = 'User Registration';
    if (subheading) subheading.innerText = 'Create a Student / Faculty user account.';
    if (submitBtn) submitBtn.innerText = 'Register User Account';
  }
  toggleAdminPasscodeField();
}

function isDispatchRole(role) {
  return role === 'Admin';
}

function isMaintenanceRole(role) {
  return role === 'Maintenance 1' || role === 'Maintenance 2' || role === 'Maintenance 3';
}

function toggleAdminPasscodeField() {
  const role = document.getElementById('reg-role')?.value || 'Student';
  const codeWrapper = document.getElementById('admin-code-wrapper');
  const codeInput = document.getElementById('reg-admin-code');
  if (!codeWrapper || !codeInput) return;

  if (isDispatchRole(role) || isMaintenanceRole(role)) {
    codeWrapper.classList.remove('hidden');
    codeInput.required = true;
  } else {
    codeWrapper.classList.add('hidden');
    codeInput.required = false;
    codeInput.value = '';
  }
}

function startAutoRefresh() {
  stopAutoRefresh();
  autoRefreshTimer = setInterval(() => {
    if (currentUser) {
      refreshTickets(false);
      refreshNotifications(true);
    }
  }, 5000);
}

function stopAutoRefresh() {
  if (autoRefreshTimer) {
    clearInterval(autoRefreshTimer);
    autoRefreshTimer = null;
  }
}

function updateDesktopNotificationButton() {
  const buttons = document.querySelectorAll('[data-desktop-notif-btn]');
  const supported = 'Notification' in window;
  buttons.forEach(btn => {
    if (supported && Notification.permission === 'default') {
      btn.classList.remove('hidden');
    } else {
      btn.classList.add('hidden');
    }
  });
}

async function requestDesktopNotificationPermission() {
  if (!('Notification' in window)) return;
  unlockNotificationAudio();
  try {
    const perm = await Notification.requestPermission();
    updateDesktopNotificationButton();
    if (perm === 'granted') {
      showToast('Pop-up alerts enabled!', 'success');
      playNotificationChime();
    }
  } catch {
    // Ignore
  }
}

function triggerDesktopNotification(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  try {
    new Notification(title, { body });
  } catch {
    // Ignore
  }
}

function unlockNotificationAudio() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
    if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume().catch(() => {});
  } catch {
    // Ignore
  }
}

function playNotificationChime() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx) sharedAudioCtx = new AudioCtx();
    if (sharedAudioCtx.state === 'suspended') sharedAudioCtx.resume().catch(() => {});
    const osc = sharedAudioCtx.createOscillator();
    const gain = sharedAudioCtx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, sharedAudioCtx.currentTime);
    gain.gain.setValueAtTime(0.08, sharedAudioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, sharedAudioCtx.currentTime + 0.25);
    osc.connect(gain);
    gain.connect(sharedAudioCtx.destination);
    osc.start();
    osc.stop(sharedAudioCtx.currentTime + 0.26);
  } catch {
    // Ignore
  }
}

function announceNewNotifications(newlyArrived) {
  if (!newlyArrived || newlyArrived.length === 0) return;
  playNotificationChime();
  newlyArrived.slice(0, 2).forEach(n => {
    showToast(`${n.title}: ${n.message}`, 'info', 6500);
    triggerDesktopNotification(n.title, n.message);
  });
}

function disconnectNotificationStream() {
  if (notifStream) {
    notifStream.close();
    notifStream = null;
  }
}

function connectNotificationStream() {
  disconnectNotificationStream();
  const token = getAuthToken();
  if (!currentUser || !token || typeof EventSource === 'undefined') return;

  try {
    const streamUrl = `${API_BASE}/api/notifications/stream?token=${encodeURIComponent(token)}`;
    notifStream = new EventSource(streamUrl);

    notifStream.addEventListener('notification', event => {
      try {
        const payload = JSON.parse(event.data || '{}');
        const incoming = payload.notification;
        if (!incoming || !incoming.id) return;

        const isNew = !knownNotificationIds.has(incoming.id);
        knownNotificationIds.add(incoming.id);
        hasLoadedNotificationsOnce = true;
        notifications = [incoming, ...notifications.filter(n => n.id !== incoming.id)].slice(0, 40);
        renderNotifications();

        if (isNew && !incoming.is_read) {
          announceNewNotifications([incoming]);
        }
      } catch {
        refreshNotifications(true);
      }
    });

    notifStream.addEventListener('tickets_changed', () => {
      refreshTickets(false);
    });
  } catch {
    // Polling continues
  }
}

function notifyCrossTabSync() {
  try {
    liveSyncChannel?.postMessage({ ts: Date.now() });
  } catch {
    // Ignore
  }
}

function toggleNotificationsPanel() {
  const panel = document.getElementById('notif-panel');
  if (!panel) return;
  panel.classList.toggle('hidden');
  updateDesktopNotificationButton();
}

async function refreshNotifications(announceNew = true) {
  if (!currentUser) return;
  try {
    const data = await apiRequest('/api/notifications');
    const list = data.notifications || [];

    if (hasLoadedNotificationsOnce && announceNew) {
      const newlyArrived = list.filter(n => !n.is_read && !knownNotificationIds.has(n.id));
      announceNewNotifications(newlyArrived);
    }

    list.forEach(n => knownNotificationIds.add(n.id));
    hasLoadedNotificationsOnce = true;
    notifications = list;
    renderNotifications();
  } catch {
    // Non-fatal
  }
}

function renderNotifications() {
  const bellBtn = document.getElementById('notif-bell-btn');
  const badge = document.getElementById('notif-badge');
  const countEl = document.getElementById('notif-panel-count');
  const listEl = document.getElementById('notif-list');
  const userBanner = document.getElementById('user-notif-banner');
  const adminBanner = document.getElementById('admin-notif-banner');
  const maintBanner = document.getElementById('maint-notif-banner');
  if (!badge || !countEl || !listEl) return;

  const unread = notifications.filter(n => !n.is_read);
  const unreadCount = unread.length;
  countEl.innerText = `${unreadCount} unread`;
  if (unreadCount > 0) {
    badge.innerText = unreadCount > 99 ? '99+' : String(unreadCount);
    badge.classList.remove('hidden');
    bellBtn?.classList.add('ring-2', 'ring-red-400/70', 'animate-pulse');
  } else {
    badge.classList.add('hidden');
    bellBtn?.classList.remove('ring-2', 'ring-red-400/70', 'animate-pulse');
  }

  if (unreadCount > 0 && currentUser) {
    const latest = unread[0];
    const summaryTitle = unreadCount > 1 ? `${latest.title} (+${unreadCount - 1} more)` : latest.title;
    if (isDispatchRole(currentUser.role) && adminBanner) {
      document.getElementById('admin-notif-banner-title').innerText = summaryTitle;
      document.getElementById('admin-notif-banner-msg').innerText = latest.message;
      adminBanner.classList.remove('hidden');
      userBanner?.classList.add('hidden');
      maintBanner?.classList.add('hidden');
    } else if (isMaintenanceRole(currentUser.role) && maintBanner) {
      document.getElementById('maint-notif-banner-title').innerText = summaryTitle;
      document.getElementById('maint-notif-banner-msg').innerText = latest.message;
      maintBanner.classList.remove('hidden');
      userBanner?.classList.add('hidden');
      adminBanner?.classList.add('hidden');
    } else if (userBanner) {
      document.getElementById('user-notif-banner-title').innerText = summaryTitle;
      document.getElementById('user-notif-banner-msg').innerText = latest.message;
      userBanner.classList.remove('hidden');
      adminBanner?.classList.add('hidden');
      maintBanner?.classList.add('hidden');
    }
  } else {
    userBanner?.classList.add('hidden');
    adminBanner?.classList.add('hidden');
    maintBanner?.classList.add('hidden');
  }

  if (notifications.length === 0) {
    listEl.innerHTML = `<div class="p-6 text-center text-xs text-slate-400">No notifications yet.</div>`;
    return;
  }

  listEl.innerHTML = notifications
    .map(
      n => `
      <button type="button" onclick="markNotificationRead(${Number(n.id)})" class="w-full text-left px-4 py-3 hover:bg-slate-800/90 transition flex items-start gap-2.5 min-h-0 ${n.is_read ? 'opacity-70' : 'bg-emerald-950/45'}">
        <span class="w-2 h-2 rounded-full mt-1.5 shrink-0 ${n.is_read ? 'bg-slate-300' : 'bg-emerald-500'}"></span>
        <div class="flex-1 min-w-0">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-bold text-slate-100 truncate">${escapeHTML(n.title)}</span>
            <span class="text-[10px] text-slate-400 shrink-0">${escapeHTML(n.created_at_pht || formatTimestamp(n.created_at))}</span>
          </div>
          <p class="text-[11px] text-slate-300 mt-0.5 leading-snug">${escapeHTML(n.message)}</p>
        </div>
      </button>
    `
    )
    .join('');
}

async function markNotificationRead(id) {
  try {
    await apiRequest(`/api/notifications/${encodeURIComponent(id)}/read`, { method: 'PATCH' });
    notifications = notifications.map(n => (n.id === id ? { ...n, is_read: true } : n));
    renderNotifications();
  } catch {
    // Ignore
  }
}

async function markAllNotificationsRead() {
  try {
    await apiRequest('/api/notifications/read-all', { method: 'PATCH' });
    notifications = notifications.map(n => ({ ...n, is_read: true }));
    renderNotifications();
  } catch (err) {
    showToast(err.message || 'Could not mark notifications as read.', 'error');
  }
}

async function enterPortal(user) {
  currentUser = user;
  notifications = [];
  knownNotificationIds.clear();
  hasLoadedNotificationsOnce = false;
  document.getElementById('auth-modal')?.classList.add('hidden');
  setupPortalForUser();
  startAutoRefresh();
  connectNotificationStream();
  await Promise.all([refreshTickets(false), refreshNotifications(false)]);
  const unread = notifications.filter(n => !n.is_read);
  if (unread.length > 0) {
    showToast(`${unread[0].title}: ${unread[0].message}`, 'info', 6000);
    playNotificationChime();
  }
  updateDesktopNotificationButton();
}

async function restoreSession() {
  // Never auto-login on User, Admin, or Maintenance portals; always require explicit sign-in
  setAuthToken(null);
  currentUser = null;
  if (API_BASE) {
    document.getElementById('server-warning')?.classList.remove('hidden');
  }
  const loginEmail = document.getElementById('login-email');
  const loginPw = document.getElementById('login-password');
  if (loginEmail) loginEmail.value = '';
  if (loginPw) loginPw.value = '';
  document.getElementById('auth-modal')?.classList.remove('hidden');
}

async function handleLogin(e) {
  e.preventDefault();
  const email = document.getElementById('login-email').value.trim();
  const password = document.getElementById('login-password').value;
  const errorEl = document.getElementById('login-error-msg');
  const errorText = document.getElementById('login-error-text');
  const submitBtn = document.getElementById('login-submit-btn');

  errorEl.classList.add('hidden');
  submitBtn.disabled = true;
  submitBtn.innerText = 'Signing in...';

  try {
    const data = await apiRequest('/api/auth/login', {
      method: 'POST',
      body: { email, password }
    });
    if (!isRoleAllowedInPortal(data.user?.role)) {
      setAuthToken(null);
      throw new Error(getWrongPortalMessage(data.user?.role));
    }
    setAuthToken(data.token);
    await enterPortal(data.user);
    showToast(`Welcome back, ${data.user.name}!`, 'success');
  } catch (err) {
    errorText.innerText = err.message || 'Invalid email or password.';
    errorEl.classList.remove('hidden');
  } finally {
    submitBtn.disabled = false;
    submitBtn.innerText = 'Sign In to Portal';
  }
}

async function handleRegister(e) {
  e.preventDefault();
  const fullname = document.getElementById('reg-fullname').value.trim();
  const role = document.getElementById('reg-role')?.value || 'Student';
  const email = document.getElementById('reg-email').value.trim();
  const password = document.getElementById('reg-password').value;
  const confirmPassword = document.getElementById('reg-confirm-password').value;
  const adminCode = document.getElementById('reg-admin-code')?.value.trim() || '';

  const errorEl = document.getElementById('register-error-msg');
  const errorText = document.getElementById('register-error-text');
  const submitBtn = document.getElementById('register-submit-btn');

  errorEl.classList.add('hidden');
  if (fullname.length < 2) {
    errorText.innerText = 'Please enter your full name (at least 2 characters).';
    errorEl.classList.remove('hidden');
    return;
  }
  const pwdCheck = evaluateStrongAlphanumericPassword(password);
  if (!pwdCheck.isValid) {
    errorText.innerText =
      'Password must be a strong alphanumeric password (8+ chars, uppercase A-Z, lowercase a-z, number 0-9, no spaces).';
    errorEl.classList.remove('hidden');
    document.getElementById('reg-password')?.focus();
    return;
  }
  if (password !== confirmPassword) {
    errorText.innerText = 'Your passwords do not match. Please check and try again.';
    errorEl.classList.remove('hidden');
    document.getElementById('reg-confirm-password').focus();
    return;
  }

  submitBtn.disabled = true;
  submitBtn.innerText = 'Creating account...';

  try {
    await apiRequest('/api/auth/register', {
      method: 'POST',
      body: { fullName: fullname, role, email, password, adminCode }
    });
    document.getElementById('form-register').reset();
    updateRegPasswordChecklist();
    switchAuthTab('login');
    document.getElementById('login-email').value = email;
    showToast('Account created successfully! Please sign in.', 'success');
  } catch (err) {
    errorText.innerText = err.message || 'Could not create account.';
    errorEl.classList.remove('hidden');
  } finally {
    submitBtn.disabled = false;
    submitBtn.innerText =
      PORTAL_MODE === 'admin'
        ? 'Register Admin Account'
        : PORTAL_MODE === 'maintenance'
        ? 'Register Maintenance Account'
        : 'Register User Account';
  }
}

function handleLogout(showMessage = true) {
  stopAutoRefresh();
  disconnectNotificationStream();
  setAuthToken(null);
  currentUser = null;
  tickets = [];
  historyTickets = [];
  auditLogs = [];
  notifications = [];
  knownNotificationIds.clear();
  hasLoadedNotificationsOnce = false;
  document.getElementById('notif-panel')?.classList.add('hidden');
  document.getElementById('notif-badge')?.classList.add('hidden');
  document.getElementById('notif-bell-btn')?.classList.remove('ring-2', 'ring-red-400/70', 'animate-pulse');
  document.getElementById('auth-modal')?.classList.remove('hidden');
  const loginEmail = document.getElementById('login-email');
  const loginPw = document.getElementById('login-password');
  if (loginEmail) loginEmail.value = '';
  if (loginPw) loginPw.value = '';
  switchAuthTab('login');
  if (showMessage) showToast('You have logged out.', 'info');
}

// =============================================================================
// DATA FETCHING (TICKETS, HISTORY, 1000 INDICATORS)
// =============================================================================
async function refreshTickets(showFeedback = false) {
  if (!currentUser) return;
  isLoadingTickets = true;
  renderActiveList();

  try {
    const data = await apiRequest('/api/tickets');
    tickets = data.tickets || [];
    isLoadingTickets = false;
    renderActiveList();
    if (!document.getElementById('screen-history')?.classList.contains('hidden')) {
      await loadHistoryViewData(false);
    }
    if (showFeedback) {
      refreshNotifications(true);
      showToast('Reports synced with Neon PostgreSQL.', 'info');
    }
  } catch (err) {
    isLoadingTickets = false;
    renderActiveList();
    if (showFeedback) {
      showToast(err.message || 'Failed to load reports.', 'error');
    }
  }
}

function renderActiveList() {
  if (!currentUser) return;
  if (isDispatchRole(currentUser.role)) {
    renderAdminTickets();
  } else if (isMaintenanceRole(currentUser.role)) {
    renderMaintTickets();
  } else {
    renderUserTickets();
  }
}

async function loadHistoryViewData(showFeedback = false) {
  if (!currentUser) return;
  try {
    const histRes = await apiRequest('/api/history');
    historyTickets = histRes.historyTickets || [];
    auditLogs = histRes.auditLogs || [];
  } catch {
    historyTickets = tickets.filter(t => ['Completed', 'Resolved', 'Marked as Done'].includes(t.status));
    auditLogs = [];
  }
  renderHistorySection();
  if (PORTAL_MODE === 'admin' && isDispatchRole(currentUser.role)) {
    await loadAdminIndicators(indicatorsMeta.page || 1, false);
  }
  if (showFeedback) {
    showToast('History synced.', 'info');
  }
}

function debounceLoadAdminIndicators() {
  clearTimeout(indSearchDebounceTimer);
  indSearchDebounceTimer = setTimeout(() => {
    loadAdminIndicators(1, false);
  }, 260);
}

async function loadAdminIndicators(page = 1, showToastMsg = false) {
  if (!currentUser || !isDispatchRole(currentUser.role)) return;
  const search = encodeURIComponent((document.getElementById('ind-search')?.value || '').trim());
  const classStatus = encodeURIComponent(document.getElementById('ind-filter-class')?.value || 'ALL');
  const urgency = encodeURIComponent(document.getElementById('ind-filter-urgency')?.value || 'ALL');
  const unit = encodeURIComponent(document.getElementById('ind-filter-unit')?.value || 'ALL');
  try {
    const res = await apiRequest(
      `/api/indicators?page=${page}&limit=50&search=${search}&classStatus=${classStatus}&urgency=${urgency}&unit=${unit}`
    );
    indicatorsData = res.indicators || [];
    indicatorsMeta = {
      totalCount: res.totalCount || 0,
      passedCount: res.passedCount || 0,
      urgentCount: res.urgentCount || 0,
      noClassCount: res.noClassCount || 0,
      filteredCount: res.filteredCount || 0,
      page: res.page || 1,
      totalPages: res.totalPages || 1,
      limit: res.limit || 50
    };
    renderAdminIndicators();
    if (showToastMsg) showToast(`Loaded page ${indicatorsMeta.page} (${indicatorsMeta.totalCount} total indicators).`, 'info');
  } catch (err) {
    showToast(err.message || 'Failed to load 1,000 indicators.', 'error');
  }
}

async function verifyAllIndicatorsInDb() {
  const btn = document.getElementById('ind-verify-btn');
  if (btn) {
    btn.disabled = true;
    btn.innerText = 'Verifying 1,000...';
  }
  try {
    const res = await apiRequest('/api/indicators/verify', { method: 'POST' });
    showToast(`Verified ${res.passed}/${res.total} indicators in Neon DB (${res.verifiedAtPHT}).`, 'success');
    await loadAdminIndicators(indicatorsMeta.page || 1, false);
  } catch (err) {
    showToast(err.message || 'Verification failed.', 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerText = 'Verify All 1,000 Rules';
    }
  }
}

// =============================================================================
// PORTAL SETUP & NAVIGATION
// =============================================================================
function setupPortalForUser() {
  document.getElementById('header-user-name').innerText = currentUser.name;
  document.getElementById('header-user-role').innerText = currentUser.role;
  document.getElementById('header-user-avatar').innerText = getInitials(currentUser.name);

  const userNavGroup = document.getElementById('nav-user-group');
  const adminNavGroup = document.getElementById('nav-admin-group');
  const maintNavGroup = document.getElementById('nav-maint-group');
  const portalBadge = document.getElementById('portal-badge');
  const roleBadge = document.getElementById('header-user-role');

  if (isDispatchRole(currentUser.role)) {
    userNavGroup?.classList.add('hidden');
    maintNavGroup?.classList.add('hidden');
    adminNavGroup?.classList.remove('hidden');
    portalBadge.innerText = 'Admin Portal';
    portalBadge.className = 'text-[10px] text-emerald-400 font-semibold tracking-wider uppercase';
    roleBadge.className =
      'inline-block text-[10px] font-semibold text-emerald-300 bg-emerald-950/90 px-2 py-0.5 rounded-md border border-emerald-800/80 mt-0.5';
    switchAppTab('admin-dispatch');
  } else if (isMaintenanceRole(currentUser.role)) {
    userNavGroup?.classList.add('hidden');
    adminNavGroup?.classList.add('hidden');
    maintNavGroup?.classList.remove('hidden');
    portalBadge.innerText = 'Technician Portal';
    portalBadge.className = 'text-[10px] text-emerald-400 font-semibold tracking-wider uppercase';
    roleBadge.className =
      'inline-block text-[10px] font-semibold text-emerald-300 bg-emerald-950/90 px-2 py-0.5 rounded-md border border-emerald-800/80 mt-0.5';
    const titleEl = document.getElementById('maint-portal-title');
    if (titleEl) titleEl.innerText = `${formatAssignedStaff(currentUser.role)} — Assigned Queue`;
    switchAppTab('maint-tasks');
  } else {
    adminNavGroup?.classList.add('hidden');
    maintNavGroup?.classList.add('hidden');
    userNavGroup?.classList.remove('hidden');
    portalBadge.innerText = 'User Portal';
    portalBadge.className = 'text-[10px] text-emerald-400 font-semibold tracking-wider uppercase';
    roleBadge.className =
      'inline-block text-[10px] font-semibold text-emerald-300 bg-emerald-950/90 px-2 py-0.5 rounded-md border border-emerald-800/80 mt-0.5';
    switchAppTab('user-reports');
  }
}

function handleLogoClick() {
  if (!currentUser) return;
  if (isDispatchRole(currentUser.role)) switchAppTab('admin-dispatch');
  else if (isMaintenanceRole(currentUser.role)) switchAppTab('maint-tasks');
  else switchAppTab('user-reports');
}

function switchAppTab(tab) {
  ['screen-user-reports', 'screen-user-submit', 'screen-admin-dispatch', 'screen-maint-tasks', 'screen-history'].forEach(id => {
    document.getElementById(id)?.classList.add('hidden');
  });

  const inactiveClass =
    'flex-1 sm:flex-none px-3.5 py-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800/70 transition';
  const activeClass =
    'flex-1 sm:flex-none px-3.5 py-1.5 rounded-lg text-white bg-emerald-500 transition shadow-sm';

  [
    'nav-user-reports',
    'nav-user-submit',
    'nav-user-history',
    'nav-admin-dispatch',
    'nav-admin-history',
    'nav-maint-tasks',
    'nav-maint-history'
  ].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.className = inactiveClass;
  });

  if (tab === 'user-reports') {
    document.getElementById('screen-user-reports')?.classList.remove('hidden');
    const btn = document.getElementById('nav-user-reports');
    if (btn) btn.className = activeClass;
    renderUserTickets();
  } else if (tab === 'user-submit') {
    document.getElementById('screen-user-submit')?.classList.remove('hidden');
    const btn = document.getElementById('nav-user-submit');
    if (btn) btn.className = activeClass;
    updateSubmitRulePreview();
  } else if (tab === 'admin-dispatch') {
    document.getElementById('screen-admin-dispatch')?.classList.remove('hidden');
    const btn = document.getElementById('nav-admin-dispatch');
    if (btn) btn.className = activeClass;
    renderAdminTickets();
  } else if (tab === 'maint-tasks') {
    document.getElementById('screen-maint-tasks')?.classList.remove('hidden');
    const btn = document.getElementById('nav-maint-tasks');
    if (btn) btn.className = activeClass;
    renderMaintTickets();
  } else if (tab === 'history') {
    document.getElementById('screen-history')?.classList.remove('hidden');
    ['nav-user-history', 'nav-admin-history', 'nav-maint-history'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.className = activeClass;
    });
    loadHistoryViewData(false);
  }
}

function switchHistorySubTab(subTab) {
  activeHistorySubTab = subTab;
  const completedWrap = document.getElementById('history-completed-wrap');
  const indicatorsWrap = document.getElementById('history-indicators-wrap');

  const activeBtn = 'px-3.5 py-2 rounded-xl text-xs font-bold bg-emerald-500 text-white shadow-sm transition';
  const inactiveBtn = 'px-3.5 py-2 rounded-xl text-xs font-semibold bg-slate-800 text-slate-300 hover:text-white transition';

  const bComp = document.getElementById('hist-tab-completed');
  const bInd = document.getElementById('hist-tab-indicators');
  if (bComp) bComp.className = subTab === 'completed' ? activeBtn : inactiveBtn;
  if (bInd) bInd.className = subTab === 'indicators' ? activeBtn : inactiveBtn;

  completedWrap?.classList.toggle('hidden', subTab !== 'completed');
  indicatorsWrap?.classList.toggle('hidden', subTab !== 'indicators');
  if (subTab === 'indicators' && indicatorsData.length === 0) {
    loadAdminIndicators(1, false);
  }
}

// =============================================================================
// SUBMIT FORM & RULE PREVIEW (NO ML)
// =============================================================================
function previewImageAttachment(e) {
  const file = e.target.files[0];
  if (!file) return;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    e.target.value = '';
    showToast('Please choose a JPG, PNG, or WebP image.', 'error');
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    e.target.value = '';
    showToast('Image is too large. Please choose a file under 2 MB.', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = event => {
    currentAttachedImageBase64 = event.target.result;
    document.getElementById('image-preview').src = currentAttachedImageBase64;
    const sizeKb = Math.max(1, Math.round(file.size / 1024));
    document.getElementById('image-preview-meta').innerText = `${file.name} (${sizeKb} KB)`;
    document.getElementById('image-preview-container').classList.remove('hidden');
  };
  reader.readAsDataURL(file);
}

function removeImageAttachment() {
  currentAttachedImageBase64 = null;
  const inp = document.getElementById('input-image');
  if (inp) inp.value = '';
  const prev = document.getElementById('image-preview');
  if (prev) prev.src = '';
  document.getElementById('image-preview-container')?.classList.add('hidden');
}

function getSubmitFormCombinedInputs() {
  const building = (document.getElementById('input-building')?.value || '').trim();
  const room = (document.getElementById('input-location')?.value || '').trim();
  const category = document.getElementById('input-category')?.value || 'Air Conditioning / HVAC';
  const classStatus = document.getElementById('input-class-status')?.value || 'May Klase';
  const urgency = document.getElementById('input-urgency')?.value || 'Medium';
  const targetDays = document.getElementById('input-target-days')?.value || '';
  const targetDatetime = document.getElementById('input-target-datetime')?.value || '';
  const asset = (document.getElementById('input-asset')?.value || '').trim();
  const baseDesc = (document.getElementById('input-description')?.value || '').trim();

  const combinedLocation = building && room ? `${building} — ${room}` : room || building;
  const combinedDescription = asset ? `${baseDesc}\n[Equipment: ${asset}]` : baseDesc;

  return {
    location: combinedLocation.slice(0, 120),
    category,
    classStatus,
    urgency,
    estimatedDays: targetDays,
    targetCompletionAt: targetDatetime,
    description: combinedDescription.slice(0, 1000),
    rawDescLength: baseDesc.length
  };
}

function handleClassStatusChange() {
  const classStatus = document.getElementById('input-class-status')?.value || 'May Klase';
  const urgencyEl = document.getElementById('input-urgency');
  const daysEl = document.getElementById('input-target-days');
  if (urgencyEl) {
    urgencyEl.value = classStatus === 'Walang Klase' ? 'Low' : 'High';
  }
  if (daysEl) {
    daysEl.value = classStatus === 'Walang Klase' ? '3' : '1';
  }
  updateSubmitRulePreview();
}

function updateSubmitRulePreview() {
  const inputs = getSubmitFormCombinedInputs();
  const countEl = document.getElementById('input-desc-count');
  if (countEl) countEl.innerText = `${inputs.rawDescLength} / 850`;

  const rules = evaluateFacilityRulesClient(inputs);
  const urgEl = document.getElementById('rule-preview-urgency');
  const timeframeEl = document.getElementById('rule-preview-timeframe');
  const staffEl = document.getElementById('rule-preview-staff');
  const estTargetEl = document.getElementById('rule-preview-est-target');
  const traceEl = document.getElementById('rule-preview-trace');
  if (!urgEl || !timeframeEl || !staffEl) return;

  urgEl.innerText =
    rules.recommendedUrgency === 'High'
      ? 'High (Urgent)'
      : rules.recommendedUrgency === 'Low'
      ? 'Low (Not Urgent)'
      : 'Medium (Normal)';
  urgEl.className = `text-sm font-bold mt-0.5 ${
    rules.recommendedUrgency === 'High'
      ? 'text-red-300'
      : rules.recommendedUrgency === 'Low'
      ? 'text-emerald-300'
      : 'text-amber-300'
  }`;

  timeframeEl.innerText =
    rules.estimatedHours <= 4
      ? `${rules.estimatedHours} Hours (Same Day)`
      : `${rules.estimatedDays} Day${rules.estimatedDays > 1 ? 's' : ''} (${rules.estimatedHours} hrs)`;
  staffEl.innerText = rules.recommendedStaff;
  if (estTargetEl) estTargetEl.innerText = `Est. Target: ${rules.targetCompletionPHT}`;
  if (traceEl) {
    traceEl.innerText = `Rule Trace: Safety Hazard = ${rules.hasSafetyHazard ? 'YES' : 'NO'} · Ongoing Class = ${rules.hasClass ? 'YES' : 'NO'} · ${rules.recommendedUrgency.toUpperCase()}`;
  }
}

async function handleTicketSubmit(e) {
  e.preventDefault();
  if (!currentUser) return;

  const submitBtn = document.getElementById('submit-report-btn');
  submitBtn.disabled = true;
  submitBtn.innerText = 'Submitting...';

  const payload = getSubmitFormCombinedInputs();
  const targetIso = payload.targetCompletionAt ? parseManilaDatetimeLocal(payload.targetCompletionAt) : undefined;

  try {
    const data = await apiRequest('/api/tickets', {
      method: 'POST',
      body: {
        location: payload.location,
        category: payload.category,
        classStatus: payload.classStatus,
        hasClass: payload.classStatus === 'May Klase',
        urgency: payload.urgency,
        estimatedDays: payload.estimatedDays ? Number(payload.estimatedDays) : undefined,
        targetCompletionAt: targetIso,
        description: payload.description,
        imageData: currentAttachedImageBase64
      }
    });

    tickets.unshift(data.ticket);
    document.getElementById('report-form').reset();
    removeImageAttachment();
    handleClassStatusChange();

    showToast(`Report ${data.ticket.id} submitted (${data.ticket.created_at_pht || formatTimestamp(data.ticket.created_at)})!`, 'success');
    notifyCrossTabSync();
    switchAppTab('user-reports');
  } catch (err) {
    showToast(err.message || 'Could not submit report.', 'error');
  } finally {
    submitBtn.disabled = false;
    submitBtn.innerText = 'Submit Detailed Report';
  }
}

// =============================================================================
// DETAILS & EDIT MODALS
// =============================================================================
function openDetailsModal(id) {
  const all = [...tickets, ...historyTickets];
  const t = all.find(item => item.id === id);
  if (!t) return;
  const rules = getTicketRuleAnalysis(t);
  const safeImg = isSafeDataImageUrl(t.image_data) ? t.image_data : '';
  const safeMaintImg = isSafeDataImageUrl(t.maintenance_image_data) ? t.maintenance_image_data : '';
  document.getElementById('detail-id').innerText = t.id;
  document.getElementById('ticket-details-body').innerHTML = `
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div class="bg-slate-800/90 p-3 rounded-xl border border-slate-700">
        <div class="text-[10px] font-bold uppercase text-slate-400">Location, Class Status &amp; Category</div>
        <div class="font-bold text-slate-100 text-sm mt-0.5">${escapeHTML(t.location)}</div>
        <div class="text-emerald-300 font-semibold mt-0.5">${escapeHTML(t.category)} · ${getClassStatusBadge(t.class_status || 'May Klase')}</div>
      </div>
      <div class="bg-slate-800/90 p-3 rounded-xl border border-slate-700">
        <div class="text-[10px] font-bold uppercase text-slate-400">Reporter &amp; Philippine Time (PHT)</div>
        <div class="font-bold text-slate-100 mt-0.5">${escapeHTML(t.reporter_name)} <span class="font-normal text-slate-400">(${escapeHTML(t.reporter_email)})</span></div>
        <div class="text-[11px] text-slate-300 mt-0.5">Reported: ${escapeHTML(t.created_at_pht || formatTimestamp(t.created_at))}</div>
        <div class="text-[11px] text-emerald-300 font-semibold mt-0.5">Hanggang Kailan (Target): ${escapeHTML(t.target_completion_pht || formatTimestamp(t.target_completion_at))} (${t.estimated_days || rules.estimatedDays} day/s)</div>
      </div>
    </div>
    <div class="bg-slate-800/90 p-3 rounded-xl border border-slate-700 space-y-1.5">
      <div class="text-[10px] font-bold uppercase text-slate-400">Detailed Description</div>
      <p class="text-slate-100 whitespace-pre-wrap leading-relaxed">${escapeHTML(t.description)}</p>
    </div>
    <div class="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
      <div class="bg-slate-800/90 p-3 rounded-xl border border-slate-700 space-y-1.5">
        <div class="text-[10px] font-bold uppercase text-slate-400">Status, Technician &amp; Completion Approval</div>
        <div class="flex flex-wrap items-center gap-1.5">${getUrgencyBadge(t.urgency)} ${getStatusBadge(t.status)} ${getAssignmentStatusBadge(t)}</div>
        <div class="font-semibold text-slate-100 pt-0.5">Assigned: ${escapeHTML(formatAssignedStaff(t.assigned_to || 'Unassigned'))}</div>
        ${t.marked_done_by ? `<div class="text-[11px] text-emerald-300">Approved Done By: ${escapeHTML(t.marked_done_by)} (${escapeHTML(t.marked_done_pht || formatTimestamp(t.marked_done_at))})</div>` : ''}
        ${t.completion_notes ? `<div class="text-[11px] text-slate-300">Tech Note: "${escapeHTML(t.completion_notes)}"</div>` : ''}
      </div>
      <div class="bg-slate-950 text-white p-3 rounded-xl border border-slate-700 space-y-1">
        <div class="text-[10px] font-bold uppercase text-emerald-300">Rule-Based Priority &amp; Counter-Check</div>
        <div class="text-[11px] text-slate-200 leading-snug">${escapeHTML(rules.ruleExplanation)}</div>
        <div class="text-[11px] text-amber-200 pt-1">Counter-Check: <strong>${escapeHTML(t.reporter_confirmation || 'Pending')}</strong></div>
        ${t.reporter_feedback ? `<div class="text-[11px] text-emerald-200">Reporter Feedback: "${escapeHTML(t.reporter_feedback)}"</div>` : ''}
      </div>
    </div>
    ${
      safeImg || safeMaintImg
        ? `
          <div class="grid grid-cols-1 ${safeImg && safeMaintImg ? 'sm:grid-cols-2' : ''} gap-2.5">
            ${
              safeImg
                ? `
                  <div class="bg-slate-800/90 p-3 rounded-xl border border-slate-700">
                    <div class="text-[10px] font-bold uppercase text-slate-400 mb-1.5">Reporter Defect Photo Evidence</div>
                    <img src="${safeImg}" onclick="openTicketLightbox('${escapeHTML(t.id)}', 'reporter')" alt="Attached defect photo" class="max-h-56 w-auto rounded-xl border border-slate-700 object-contain cursor-pointer hover:border-emerald-400 transition">
                  </div>
                `
                : ''
            }
            ${
              safeMaintImg
                ? `
                  <div class="bg-emerald-950/35 p-3 rounded-xl border border-emerald-700/70">
                    <div class="text-[10px] font-bold uppercase text-emerald-300 mb-1.5">Maintenance Repair Photo Evidence</div>
                    <img src="${safeMaintImg}" onclick="openTicketLightbox('${escapeHTML(t.id)}', 'maintenance')" alt="Maintenance repair proof photo" class="max-h-56 w-auto rounded-xl border border-emerald-700 object-contain cursor-pointer hover:border-emerald-400 transition">
                  </div>
                `
                : ''
            }
          </div>
        `
        : '<div class="text-[11px] text-slate-400 italic">No photo evidence attached to this report yet.</div>'
    }
  `;
  document.getElementById('ticket-details-modal').classList.remove('hidden');
}

function closeDetailsModal() {
  document.getElementById('ticket-details-modal').classList.add('hidden');
}

let editImageState = undefined;

function openEditModal(id) {
  const ticket = tickets.find(t => t.id === id);
  if (!ticket) return;
  editImageState = undefined;
  document.getElementById('edit-ticket-id').value = ticket.id;
  document.getElementById('edit-ticket-badge').innerText = ticket.id;
  document.getElementById('edit-location').value = ticket.location || '';
  document.getElementById('edit-category').value = ticket.category || 'Air Conditioning / HVAC';
  const classEl = document.getElementById('edit-class-status');
  if (classEl) classEl.value = ticket.class_status || 'May Klase';
  document.getElementById('edit-urgency').value = ticket.urgency || 'Medium';
  const dtEl = document.getElementById('edit-target-datetime');
  if (dtEl) dtEl.value = toManilaDatetimeLocalValue(ticket.target_completion_at);
  document.getElementById('edit-description').value = ticket.description || '';
  document.getElementById('edit-image').value = '';

  const wrap = document.getElementById('edit-image-preview-wrap');
  const img = document.getElementById('edit-image-preview');
  const removeBtn = document.getElementById('edit-remove-img-btn');
  if (isSafeDataImageUrl(ticket.image_data)) {
    img.src = ticket.image_data;
    wrap.classList.remove('hidden');
    removeBtn.classList.remove('hidden');
  } else {
    img.src = '';
    wrap.classList.add('hidden');
    removeBtn.classList.add('hidden');
  }
  document.getElementById('edit-ticket-modal').classList.remove('hidden');
}

function closeEditModal() {
  editImageState = undefined;
  document.getElementById('edit-ticket-modal').classList.add('hidden');
}

function previewEditImage(e) {
  const file = e.target.files[0];
  if (!file) return;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    e.target.value = '';
    showToast('Please choose a JPG, PNG, or WebP image.', 'error');
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    e.target.value = '';
    showToast('Image must be under 2 MB.', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = ev => {
    editImageState = ev.target.result;
    document.getElementById('edit-image-preview').src = editImageState;
    document.getElementById('edit-image-preview-wrap').classList.remove('hidden');
    document.getElementById('edit-remove-img-btn').classList.remove('hidden');
  };
  reader.readAsDataURL(file);
}

function removeEditImage() {
  editImageState = null;
  document.getElementById('edit-image').value = '';
  document.getElementById('edit-image-preview').src = '';
  document.getElementById('edit-image-preview-wrap').classList.add('hidden');
  document.getElementById('edit-remove-img-btn').classList.add('hidden');
}

async function handleEditTicketSubmit(e) {
  e.preventDefault();
  const id = document.getElementById('edit-ticket-id').value;
  const saveBtn = document.getElementById('edit-save-btn');
  saveBtn.disabled = true;
  saveBtn.innerText = 'Saving...';

  const dtVal = document.getElementById('edit-target-datetime')?.value || '';
  const body = {
    location: document.getElementById('edit-location').value.trim(),
    category: document.getElementById('edit-category').value,
    classStatus: document.getElementById('edit-class-status')?.value || 'May Klase',
    urgency: document.getElementById('edit-urgency').value,
    targetCompletionAt: dtVal ? parseManilaDatetimeLocal(dtVal) : undefined,
    description: document.getElementById('edit-description').value.trim()
  };
  if (editImageState !== undefined) {
    body.imageData = editImageState;
  }

  try {
    const data = await apiRequest(`/api/tickets/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body
    });
    tickets = tickets.map(t => (t.id === id ? data.ticket : t));
    closeEditModal();
    renderActiveList();
    notifyCrossTabSync();
    showToast(`Report ${id} updated successfully!`, 'success');
  } catch (err) {
    showToast(err.message || 'Could not save changes.', 'error');
  } finally {
    saveBtn.disabled = false;
    saveBtn.innerText = 'Save Changes';
  }
}

// =============================================================================
// FILTER HELPERS
// =============================================================================
function resetAdminFilters() {
  document.getElementById('admin-search').value = '';
  document.getElementById('admin-filter-status').value = 'ALL';
  document.getElementById('admin-filter-urgency').value = 'ALL';
  document.getElementById('admin-filter-tech').value = 'ALL';
  renderAdminTickets();
}

function filterUserByCard(status) {
  document.getElementById('user-filter-status').value = status;
  renderUserTickets();
  document.getElementById('user-tickets-list')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function filterAdminByCard(mode) {
  const statusEl = document.getElementById('admin-filter-status');
  const urgencyEl = document.getElementById('admin-filter-urgency');
  const techEl = document.getElementById('admin-filter-tech');

  if (mode === 'ALL') {
    statusEl.value = 'ALL';
    urgencyEl.value = 'ALL';
    techEl.value = 'ALL';
  } else if (mode === 'High') {
    statusEl.value = 'ALL';
    urgencyEl.value = 'High';
  } else {
    statusEl.value = mode;
    urgencyEl.value = 'ALL';
  }
  renderAdminTickets();
  document.getElementById('admin-tickets-list')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function updateStatCardHighlights() {
  const uStatus = document.getElementById('user-filter-status')?.value || 'ALL';
  const userMap = {
    'u-card-total': uStatus === 'ALL',
    'u-card-pending': uStatus === 'Pending',
    'u-card-progress': uStatus === 'In Progress',
    'u-card-done': uStatus === 'Marked as Done'
  };
  Object.entries(userMap).forEach(([id, active]) => {
    const el = document.getElementById(id);
    if (el) {
      el.classList.toggle('ring-2', active);
      el.classList.toggle('ring-emerald-500/60', active);
    }
  });

  const aStatus = document.getElementById('admin-filter-status')?.value || 'ALL';
  const aUrgency = document.getElementById('admin-filter-urgency')?.value || 'ALL';
  const aTech = document.getElementById('admin-filter-tech')?.value || 'ALL';
  const adminMap = {
    'a-card-total': aStatus === 'ALL' && aUrgency === 'ALL' && aTech === 'ALL',
    'a-card-pending': aStatus === 'Pending' && aUrgency === 'ALL',
    'a-card-progress': aStatus === 'In Progress' && aUrgency === 'ALL',
    'a-card-done': aStatus === 'Marked as Done' && aUrgency === 'ALL',
    'a-card-high': aUrgency === 'High' && aStatus === 'ALL'
  };
  Object.entries(adminMap).forEach(([id, active]) => {
    const el = document.getElementById(id);
    if (el) {
      el.classList.toggle('ring-2', active);
      el.classList.toggle('ring-emerald-500/60', active);
    }
  });
}

function renderSkeletonTable(columnsCount) {
  const skeletonRows = Array.from({ length: 4 })
    .map(
      () => `
      <tr class="border-b border-slate-700 animate-pulse odd:bg-slate-900 even:bg-slate-800/55">
        ${Array.from({ length: columnsCount })
          .map(
            () => `<td class="px-3 py-3 align-middle"><div class="space-y-1.5"><div class="h-3 bg-slate-600/80 rounded w-3/4"></div><div class="h-2.5 bg-slate-800 rounded w-1/2"></div></div></td>`
          )
          .join('')}
      </tr>
    `
    )
    .join('');

  return `
    <div class="overflow-x-auto">
      <table class="w-full text-left border-collapse min-w-[820px]">
        <tbody>${skeletonRows}</tbody>
      </table>
    </div>
  `;
}

// =============================================================================
// RENDER USER PORTAL (Active Reports + Counter-Checking)
// =============================================================================
function renderUserTickets() {
  const myTickets = tickets.filter(t => t.reporter_id === currentUser?.id);
  const activeTickets = myTickets.filter(t => !COMPLETED_STATUSES.includes(t.status));
  const counterCheckPending = activeTickets.filter(t => t.status === 'Marked as Done');

  const setTxt = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.innerText = String(val);
  };
  setTxt('u-stat-total', activeTickets.length);
  setTxt('u-stat-pending', activeTickets.filter(t => t.status === 'Pending' || t.status === 'Needs Rework').length);
  setTxt('u-stat-progress', activeTickets.filter(t => t.status === 'In Progress').length);
  setTxt('u-stat-done', counterCheckPending.length);
  updateStatCardHighlights();

  // Render Counter-Check Banner if any ticket was Marked as Done by Maintenance
  const ccBanner = document.getElementById('user-countercheck-banner');
  if (ccBanner) {
    if (counterCheckPending.length > 0) {
      ccBanner.classList.remove('hidden');
      document.getElementById('user-cc-count').innerText = String(counterCheckPending.length);
    } else {
      ccBanner.classList.add('hidden');
    }
  }

  const container = document.getElementById('user-tickets-list');
  if (!container) return;
  if (isLoadingTickets && tickets.length === 0) {
    container.innerHTML = renderSkeletonTable(7);
    return;
  }

  const search = (document.getElementById('user-search')?.value || '').toLowerCase();
  const statusFilter = document.getElementById('user-filter-status')?.value || 'ALL';

  const filtered = activeTickets.filter(t => {
    const assignedText = formatAssignedStaff(t.assigned_to || 'Unassigned').toLowerCase();
    const matchesSearch =
      t.location.toLowerCase().includes(search) ||
      t.description.toLowerCase().includes(search) ||
      t.id.toLowerCase().includes(search) ||
      assignedText.includes(search);
    const matchesStatus = statusFilter === 'ALL' || t.status === statusFilter;
    return matchesSearch && matchesStatus;
  });

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="p-6 text-center space-y-2.5">
        <div class="text-sm font-semibold text-slate-200">No active reports right now</div>
        <p class="text-xs text-slate-400 max-w-md mx-auto">Completed and approved reports can be viewed in the <strong>Repair History</strong> tab.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="overflow-x-auto">
      <table class="w-full text-left border-collapse min-w-[960px]">
        <thead>
          <tr class="bg-slate-900 text-emerald-100 text-[10px] font-bold uppercase tracking-wider">
            <th class="px-3 py-2.5">Request # &amp; PHT Time</th>
            <th class="px-3 py-2.5">Location &amp; Class Status</th>
            <th class="px-3 py-2.5">Description &amp; Rule Applied</th>
            <th class="px-3 py-2.5">Target Deadline (Hanggang Kailan)</th>
            <th class="px-3 py-2.5">Assigned Technician</th>
            <th class="px-3 py-2.5">Status &amp; Counter-Check</th>
            <th class="px-3 py-2.5 text-right">Action</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-800 text-xs">
          ${filtered
            .map((t, idx) => {
              const rules = getTicketRuleAnalysis(t);
              const canEdit = t.status === 'Pending' || t.status === 'Needs Rework';
              const isMarkedDone = t.status === 'Marked as Done';
              return `
                <tr class="odd:bg-slate-900 even:bg-slate-800/55 hover:bg-emerald-950/40 transition align-top">
                  <td class="px-3 py-2.5 whitespace-nowrap">
                    <div class="flex items-center gap-1.5">
                      <span class="px-1.5 py-0.5 rounded bg-emerald-600/90 text-white text-[10px] font-extrabold">#${idx + 1}</span>
                      <span class="px-2 py-0.5 rounded-md bg-slate-950 border border-slate-700 text-[11px] font-mono font-bold text-slate-100">${escapeHTML(t.id)}</span>
                    </div>
                    <div class="text-[10px] text-slate-400 mt-1">${escapeHTML(t.created_at_pht || formatTimestamp(t.created_at))}</div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[175px]">
                    <div class="font-bold text-slate-100">${escapeHTML(t.location)}</div>
                    <div class="text-[11px] text-emerald-300 font-semibold mt-0.5">${escapeHTML(t.category)}</div>
                    <div class="flex flex-wrap gap-1 mt-1">${getClassStatusBadge(t.class_status || 'May Klase')} ${getUrgencyBadge(t.urgency)}</div>
                  </td>
                  <td class="px-3 py-2.5 max-w-[240px]">
                    <p class="text-slate-200 leading-snug whitespace-normal break-words">${escapeHTML(t.description)}</p>
                    <div class="mt-1.5 p-1.5 rounded-lg bg-slate-950/80 border border-slate-700/80 text-[10px] text-slate-300">
                      ${escapeHTML(rules.ruleExplanation)}
                    </div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[165px]">
                    <div class="text-[11px] font-semibold text-slate-100">${escapeHTML(t.target_completion_pht || formatTimestamp(t.target_completion_at))}</div>
                    <div class="text-[10px] text-slate-400 mt-0.5">Window: ${t.estimated_days || rules.estimatedDays} day/s (~${t.estimated_hours || rules.estimatedHours}h)</div>
                    <div class="text-[10px] mt-0.5">${formatRemainingDeadline(t.target_completion_at, t.status)}</div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[145px]">
                    <div class="font-semibold text-slate-100">${escapeHTML(formatAssignedStaff(t.assigned_to || 'Unassigned'))}</div>
                    <div class="mt-1">${getAssignmentStatusBadge(t)}</div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[240px]">
                    <div>${getStatusBadge(t.status)}</div>
                    ${
                      isMarkedDone
                        ? `
                          <div class="mt-2 p-2.5 rounded-xl bg-emerald-950/60 border border-emerald-600/80 space-y-2">
                            <div class="text-[11px] font-bold text-emerald-200">Maintenance Finished — User Approval Needed</div>
                            ${t.marked_done_by ? `<div class="text-[10px] text-emerald-300">By: ${escapeHTML(t.marked_done_by)} (${escapeHTML(t.marked_done_pht || formatTimestamp(t.marked_done_at))})</div>` : ''}
                            ${
                              isSafeDataImageUrl(t.maintenance_image_data)
                                ? `<div class="pt-0.5">
                                     <div class="text-[10px] font-semibold text-emerald-300 mb-1">Maintenance Repair Photo Evidence:</div>
                                     <button type="button" onclick="openTicketLightbox('${escapeHTML(t.id)}', 'maintenance')" class="group relative inline-block rounded-lg overflow-hidden border border-emerald-600/80 hover:border-emerald-400 transition min-h-0">
                                       <img src="${t.maintenance_image_data}" alt="Repair proof" class="h-16 w-24 object-cover">
                                       <span class="absolute bottom-0.5 right-0.5 bg-slate-900/85 text-white text-[9px] px-1 rounded">View Proof</span>
                                     </button>
                                   </div>`
                                : ''
                            }
                            ${t.completion_notes ? `<div class="text-[10px] text-slate-200 italic">"${escapeHTML(t.completion_notes)}"</div>` : ''}
                            <textarea id="cc-feedback-${escapeHTML(t.id)}" rows="2" maxlength="400" placeholder="Feedback: Nagawa ba ng maayos o may kulang pa?" class="w-full px-2.5 py-1.5 text-[11px] bg-slate-900 border border-emerald-700 rounded-lg text-slate-100 focus:outline-none focus:border-emerald-400"></textarea>
                            <div class="flex gap-1.5">
                              <button type="button" onclick="submitCounterCheck('${escapeHTML(t.id)}', 'confirm_done')" class="flex-1 px-2 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white text-[11px] font-bold transition min-h-[30px]">Approve: Nagawa</button>
                              <button type="button" onclick="submitCounterCheck('${escapeHTML(t.id)}', 'not_done')" class="flex-1 px-2 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white text-[11px] font-bold transition min-h-[30px]">Hindi Nagawa</button>
                            </div>
                          </div>
                        `
                        : t.status === 'Needs Rework' && t.reporter_feedback
                        ? `<div class="mt-1.5 text-[10px] text-amber-300">Your Feedback: "${escapeHTML(t.reporter_feedback)}"</div>`
                        : ''
                    }
                  </td>
                  <td class="px-3 py-2.5 whitespace-nowrap text-right space-y-1">
                    <div><button type="button" onclick="openDetailsModal('${escapeHTML(t.id)}')" class="w-full px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 text-[11px] font-semibold transition min-h-[30px]">Details${t.image_data || t.maintenance_image_data ? ' + Photo' : ''}</button></div>
                    ${
                      canEdit
                        ? `<div><button type="button" onclick="openEditModal('${escapeHTML(t.id)}')" class="w-full px-2.5 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white text-[11px] font-semibold transition min-h-[30px]">Edit</button></div>`
                        : `<div class="text-[10px] text-slate-400 italic text-center">In Workflow</div>`
                    }
                  </td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

async function submitCounterCheck(id, actionType) {
  const feedbackEl = document.getElementById(`cc-feedback-${id}`);
  const feedback = (feedbackEl?.value || '').trim();
  if (actionType === 'not_done' && feedback.length < 3) {
    showToast('Pakilagay ang feedback kung bakit Hindi Nagawa (at least 3 chars).', 'error');
    feedbackEl?.focus();
    return;
  }

  try {
    const data = await apiRequest(`/api/tickets/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: {
        counter_check_action: actionType,
        reporter_feedback: feedback || 'Confirmed done by reporter.'
      }
    });
    tickets = tickets.map(t => (t.id === id ? data.ticket : t));
    renderActiveList();
    notifyCrossTabSync();
    if (actionType === 'confirm_done') {
      showToast(`Confirmed DONE! Report ${id} saved to History.`, 'success');
    } else {
      showToast(`Report ${id} returned to Maintenance for rework with your feedback.`, 'info');
    }
  } catch (err) {
    showToast(err.message || 'Counter-check failed.', 'error');
  }
}

// =============================================================================
// RENDER ADMIN DISPATCH CENTER (Active Queue — Completed moves to History)
// =============================================================================
function renderAdminTickets() {
  const activeTickets = tickets.filter(t => !COMPLETED_STATUSES.includes(t.status));
  const setTxt = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.innerText = String(val);
  };
  setTxt('a-stat-total', activeTickets.length);
  setTxt('a-stat-pending', activeTickets.filter(t => t.status === 'Pending' || t.status === 'Needs Rework').length);
  setTxt('a-stat-progress', activeTickets.filter(t => t.status === 'In Progress').length);
  setTxt('a-stat-done', activeTickets.filter(t => t.status === 'Marked as Done').length);
  setTxt('a-stat-high', activeTickets.filter(t => t.urgency === 'High').length);
  updateStatCardHighlights();

  const dtSummaryEl = document.getElementById('admin-rule-summary');
  const dtPillsEl = document.getElementById('admin-rule-pills');
  if (dtSummaryEl && dtPillsEl) {
    const completedCount = tickets.filter(t => COMPLETED_STATUSES.includes(t.status)).length;
    dtSummaryEl.innerText = `Rule-Based Priority Matrix (No Machine Learning): 1 Classroom w/ Class = Urgent · Walang Klase = Not Urgent. Completed reports (${completedCount}) are archived in History.`;
    dtPillsEl.innerHTML = `
      <span class="px-2.5 py-1 rounded-lg bg-red-500/20 border border-red-400/30 text-red-200">Active High: ${activeTickets.filter(t => t.urgency === 'High').length}</span>
      <span class="px-2.5 py-1 rounded-lg bg-teal-500/20 border border-teal-400/30 text-teal-200">Marked Done (For Counter-Check): ${activeTickets.filter(t => t.status === 'Marked as Done').length}</span>
      <span class="px-2.5 py-1 rounded-lg bg-emerald-500/20 border border-emerald-400/30 text-emerald-200">Completed in History: ${completedCount}</span>
    `;
  }

  const container = document.getElementById('admin-tickets-list');
  if (!container) return;
  if (isLoadingTickets && tickets.length === 0) {
    container.innerHTML = renderSkeletonTable(7);
    return;
  }

  const search = (document.getElementById('admin-search')?.value || '').toLowerCase();
  const statusFilter = document.getElementById('admin-filter-status')?.value || 'ALL';
  const urgencyFilter = document.getElementById('admin-filter-urgency')?.value || 'ALL';
  const techFilter = document.getElementById('admin-filter-tech')?.value || 'ALL';

  const filtered = activeTickets.filter(t => {
    const assignedText = t.assigned_to || 'Unassigned';
    const assignedFull = formatAssignedStaff(assignedText).toLowerCase();
    const matchesSearch =
      t.location.toLowerCase().includes(search) ||
      t.reporter_name.toLowerCase().includes(search) ||
      t.description.toLowerCase().includes(search) ||
      t.id.toLowerCase().includes(search) ||
      assignedFull.includes(search);
    const matchesStatus = statusFilter === 'ALL' || t.status === statusFilter;
    const matchesUrgency = urgencyFilter === 'ALL' || t.urgency === urgencyFilter;
    const matchesTech = techFilter === 'ALL' || assignedText === techFilter;
    return matchesSearch && matchesStatus && matchesUrgency && matchesTech;
  });

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="p-6 text-center space-y-2.5">
        <div class="text-sm font-semibold text-slate-200">No active reports match these filters</div>
        <p class="text-xs text-slate-400">Completed reports are archived in the <strong>History</strong> tab.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="overflow-x-auto">
      <table class="w-full text-left border-collapse min-w-[1120px]">
        <thead>
          <tr class="bg-slate-900 text-emerald-100 text-[10px] font-bold uppercase tracking-wider">
            <th class="px-3 py-2.5">Request # &amp; PHT Time</th>
            <th class="px-3 py-2.5">Location, Class &amp; Reporter</th>
            <th class="px-3 py-2.5">Description &amp; Rule Matrix</th>
            <th class="px-3 py-2.5">Target Deadline (Hanggang Kailan)</th>
            <th class="px-3 py-2.5">Assign Tech (Approve / Cancel)</th>
            <th class="px-3 py-2.5">Status &amp; Urgency</th>
            <th class="px-3 py-2.5 text-right">Actions</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-800 text-xs">
          ${filtered
            .map((t, idx) => {
              const currentAssigned = t.assigned_to || 'Unassigned';
              const rules = getTicketRuleAnalysis(t);
              const staffOptions = ASSIGNABLE_STAFF.map(
                staff =>
                  `<option value="${escapeHTML(staff.name)}" ${currentAssigned === staff.name ? 'selected' : ''}>${escapeHTML(staff.name)} — ${escapeHTML(staff.role)}</option>`
              ).join('');
              const dtLocal = toManilaDatetimeLocalValue(t.target_completion_at);

              return `
                <tr class="odd:bg-slate-900 even:bg-slate-800/55 hover:bg-emerald-950/40 transition align-top">
                  <td class="px-3 py-2.5 whitespace-nowrap">
                    <div class="flex items-center gap-1.5">
                      <span class="px-1.5 py-0.5 rounded bg-emerald-600/90 text-white text-[10px] font-extrabold">#${idx + 1}</span>
                      <span class="px-2 py-0.5 rounded-md bg-slate-950 border border-slate-700 text-[11px] font-mono font-bold text-slate-100">${escapeHTML(t.id)}</span>
                    </div>
                    <div class="text-[10px] text-slate-400 mt-1">${escapeHTML(t.created_at_pht || formatTimestamp(t.created_at))}</div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[175px]">
                    <div class="font-bold text-slate-100">${escapeHTML(t.location)}</div>
                    <div class="text-[11px] text-emerald-300 font-semibold mt-0.5">${escapeHTML(t.category)}</div>
                    <div class="mt-1">${getClassStatusBadge(t.class_status || 'May Klase')}</div>
                    <div class="text-[11px] text-slate-300 mt-1">By: <strong class="text-slate-100">${escapeHTML(t.reporter_name)}</strong></div>
                  </td>
                  <td class="px-3 py-2.5 max-w-[235px]">
                    <p class="text-slate-200 bg-slate-950/75 p-2 rounded-lg border border-slate-700/80 leading-snug whitespace-normal break-words">${escapeHTML(t.description)}</p>
                    <div class="mt-1.5 p-2 rounded-lg bg-slate-950 border border-slate-700 space-y-1">
                      <div class="text-[10px] font-bold text-emerald-300">Rule: ${escapeHTML(rules.recommendedUrgency)} · Rec: ${escapeHTML(rules.recommendedStaff)}</div>
                      <div class="text-[10px] text-slate-300 leading-snug">${escapeHTML(rules.ruleExplanation)}</div>
                      <button type="button" onclick="applySuggestedTicket('${escapeHTML(t.id)}', '${escapeHTML(rules.recommendedUrgency)}', '${escapeHTML(rules.recommendedStaff)}')" class="w-full py-1 px-2 rounded-md bg-emerald-600 hover:bg-emerald-500 text-[10px] font-bold text-white transition min-h-0">Apply Rule &amp; Approve Tech</button>
                    </div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[205px] space-y-1.5">
                    <div class="text-[11px] font-semibold text-slate-100">${escapeHTML(t.target_completion_pht || formatTimestamp(t.target_completion_at))}</div>
                    <div class="text-[10px] text-slate-400">Window: ${t.estimated_days || rules.estimatedDays} day/s · ${formatRemainingDeadline(t.target_completion_at, t.status)}</div>
                    <div class="flex items-center gap-1">
                      <input type="datetime-local" id="admin-dt-${escapeHTML(t.id)}" value="${escapeHTML(dtLocal)}" class="flex-1 text-[10px] bg-slate-800 border border-slate-700 rounded-lg px-1.5 py-1 text-slate-100 min-h-[28px]">
                      <button type="button" onclick="saveTicketDeadline('admin-dt-${escapeHTML(t.id)}', '${escapeHTML(t.id)}')" class="px-2 py-1 rounded-lg bg-slate-700 hover:bg-emerald-600 text-white text-[10px] font-bold min-h-[28px]">Set</button>
                    </div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[215px]">
                    <div class="space-y-1.5">
                      <div class="flex items-center justify-between gap-2">
                        <span class="text-[11px] font-semibold text-slate-100">${escapeHTML(currentAssigned)}</span>
                        ${getAssignmentStatusBadge(t)}
                      </div>
                      <select id="assign-select-${escapeHTML(t.id)}" class="w-full text-[11px] border border-slate-700 rounded-lg px-2 py-1 font-semibold bg-slate-800/90 text-slate-100 min-h-[32px]">
                        <option value="Unassigned" ${currentAssigned === 'Unassigned' ? 'selected' : ''}>-- Select Technician --</option>
                        ${staffOptions}
                      </select>
                      <div class="flex items-center gap-1.5">
                        <button type="button" onclick="approveTicketAssignment('${escapeHTML(t.id)}')" class="flex-1 px-2 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold transition min-h-[30px]">Approve</button>
                        <button type="button" onclick="cancelTicketAssignment('${escapeHTML(t.id)}')" class="flex-1 px-2 py-1 rounded-lg bg-red-950/50 hover:bg-red-600 text-red-300 hover:text-white border border-red-700/70 text-[11px] font-bold transition min-h-[30px]">Cancel</button>
                      </div>
                    </div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[175px] space-y-1.5">
                    <div>${getStatusBadge(t.status)}</div>
                    ${
                      t.status === 'Marked as Done'
                        ? `<div class="p-1.5 rounded-lg bg-emerald-950/60 border border-emerald-700/70 text-[10px] text-emerald-200 space-y-1">
                             <div><strong>Done by ${escapeHTML(t.marked_done_by || currentAssigned)}</strong><br>Awaiting Reporter Counter-Check</div>
                             ${
                               isSafeDataImageUrl(t.maintenance_image_data)
                                 ? `<button type="button" onclick="openTicketLightbox('${escapeHTML(t.id)}', 'maintenance')" class="px-2 py-0.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-[10px] font-bold min-h-0">View Repair Photo</button>`
                                 : ''
                             }
                           </div>`
                        : ''
                    }
                    ${
                      t.status === 'Needs Rework' && t.reporter_feedback
                        ? `<div class="p-1.5 rounded-lg bg-amber-950/60 border border-amber-700/70 text-[10px] text-amber-200">
                             <strong>Reporter Feedback:</strong> "${escapeHTML(t.reporter_feedback)}"
                           </div>`
                        : ''
                    }
                    <div>
                      <label class="text-[10px] font-bold text-slate-400 uppercase block mb-0.5">Urgency</label>
                      <select onchange="updateTicketUrgency('${escapeHTML(t.id)}', this.value)" class="w-full text-[11px] border border-slate-700 rounded-lg px-2 py-1 font-medium text-slate-200 bg-slate-800/90 min-h-[30px]">
                        <option value="Low" ${t.urgency === 'Low' ? 'selected' : ''}>Low (Not Urgent)</option>
                        <option value="Medium" ${t.urgency === 'Medium' ? 'selected' : ''}>Medium</option>
                        <option value="High" ${t.urgency === 'High' ? 'selected' : ''}>High (Urgent)</option>
                      </select>
                    </div>
                  </td>
                  <td class="px-3 py-2.5 whitespace-nowrap text-right space-y-1">
                    <div><button type="button" onclick="openDetailsModal('${escapeHTML(t.id)}')" class="w-full px-3 py-1 rounded-lg bg-slate-950 hover:bg-slate-800 text-white text-[11px] font-semibold transition min-h-[30px]">Details${t.image_data || t.maintenance_image_data ? ' + Photo' : ''}</button></div>
                    <div><button type="button" onclick="promptDelete('${escapeHTML(t.id)}')" class="w-full px-3 py-1 rounded-lg bg-red-950/50 hover:bg-red-600 text-red-400 hover:text-white border border-red-700/70 text-[11px] font-semibold transition min-h-[30px]">Delete</button></div>
                  </td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

// =============================================================================
// RENDER MAINTENANCE PORTAL (Start Work NEVER hides Mark as Done!)
// =============================================================================
function renderMaintTickets() {
  const myAssigned = tickets.filter(t => t.assigned_to === currentUser?.role);
  const activeAssigned = myAssigned.filter(t => !COMPLETED_STATUSES.includes(t.status));

  const setTxt = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.innerText = String(val);
  };
  setTxt('m-stat-total', activeAssigned.length);
  setTxt('m-stat-progress', activeAssigned.filter(t => t.status === 'In Progress').length);
  setTxt('m-stat-high', activeAssigned.filter(t => t.urgency === 'High').length);

  const container = document.getElementById('maint-tickets-list');
  if (!container) return;
  if (isLoadingTickets && tickets.length === 0) {
    container.innerHTML = renderSkeletonTable(6);
    return;
  }

  const search = (document.getElementById('maint-search')?.value || '').toLowerCase();
  const filtered = activeAssigned.filter(
    t =>
      t.id.toLowerCase().includes(search) ||
      t.location.toLowerCase().includes(search) ||
      t.description.toLowerCase().includes(search)
  );

  if (filtered.length === 0) {
    container.innerHTML = `
      <div class="p-6 text-center space-y-2">
        <div class="text-sm font-semibold text-slate-200">No active assigned repair tasks</div>
        <p class="text-xs text-slate-400">Completed jobs can be viewed in the <strong>History</strong> tab.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="overflow-x-auto">
      <table class="w-full text-left border-collapse min-w-[1060px]">
        <thead>
          <tr class="bg-slate-900 text-emerald-100 text-[10px] font-bold uppercase tracking-wider">
            <th class="px-3 py-2.5">Request # &amp; PHT Time</th>
            <th class="px-3 py-2.5">Location &amp; Class Status</th>
            <th class="px-3 py-2.5">Description</th>
            <th class="px-3 py-2.5">Photo Evidence (Before &amp; After)</th>
            <th class="px-3 py-2.5">Target Deadline (Hanggang Kailan)</th>
            <th class="px-3 py-2.5">Status</th>
            <th class="px-3 py-2.5 text-right">Technician Action (Approve Done)</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-800 text-xs">
          ${filtered
            .map((t, idx) => {
              const rules = getTicketRuleAnalysis(t);
              const dtLocal = toManilaDatetimeLocalValue(t.target_completion_at);
              const alreadyMarkedDone = t.status === 'Marked as Done';
              const safeReporterImg = isSafeDataImageUrl(t.image_data) ? t.image_data : '';
              const safeMaintImg = isSafeDataImageUrl(t.maintenance_image_data) ? t.maintenance_image_data : '';

              return `
                <tr class="odd:bg-slate-900 even:bg-slate-800/55 hover:bg-emerald-950/40 transition align-top">
                  <td class="px-3 py-2.5 whitespace-nowrap">
                    <div class="flex items-center gap-1.5">
                      <span class="px-1.5 py-0.5 rounded bg-emerald-500 text-white text-[10px] font-extrabold">#${idx + 1}</span>
                      <span class="px-2 py-0.5 rounded-md bg-slate-950 border border-slate-700 text-[11px] font-mono font-bold text-slate-100">${escapeHTML(t.id)}</span>
                    </div>
                    <div class="text-[10px] text-slate-400 mt-1">${escapeHTML(t.created_at_pht || formatTimestamp(t.created_at))}</div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[165px]">
                    <div class="font-bold text-slate-100">${escapeHTML(t.location)}</div>
                    <div class="text-[11px] text-emerald-300 font-semibold">${escapeHTML(t.category)}</div>
                    <div class="text-[11px] text-slate-300 mt-0.5">Reporter: ${escapeHTML(t.reporter_name)}</div>
                    <div class="flex flex-wrap gap-1 mt-1">${getClassStatusBadge(t.class_status || 'May Klase')} ${getUrgencyBadge(t.urgency)}</div>
                  </td>
                  <td class="px-3 py-2.5 max-w-[225px]">
                    <p class="text-slate-200 bg-slate-950/75 p-2 rounded-lg border border-slate-700/80 whitespace-normal break-words">${escapeHTML(t.description)}</p>
                    ${
                      t.status === 'Needs Rework' && t.reporter_feedback
                        ? `<div class="mt-1.5 p-2 rounded-lg bg-amber-950/70 border border-amber-600 text-[10px] text-amber-200"><strong>Rework Feedback from Reporter:</strong> "${escapeHTML(t.reporter_feedback)}"</div>`
                        : ''
                    }
                  </td>
                  <td class="px-3 py-2.5 min-w-[205px] space-y-2">
                    ${
                      safeReporterImg
                        ? `<div>
                             <div class="text-[10px] font-bold uppercase text-slate-400 mb-1">Reporter Defect Photo</div>
                             <button type="button" onclick="openTicketLightbox('${escapeHTML(t.id)}', 'reporter')" class="group relative inline-block rounded-lg overflow-hidden border border-slate-700 hover:border-emerald-400 transition min-h-0">
                               <img src="${safeReporterImg}" alt="Defect photo" class="h-12 w-20 object-cover">
                               <span class="absolute bottom-0.5 right-0.5 bg-slate-900/85 text-white text-[9px] px-1 rounded">View</span>
                             </button>
                           </div>`
                        : `<div class="text-[10px] text-slate-500">No defect photo attached</div>`
                    }
                    <div class="p-2 rounded-xl bg-slate-950/75 border border-emerald-800/60 space-y-1.5">
                      <div class="text-[10px] font-bold uppercase text-emerald-300">Maintenance Photo Evidence</div>
                      ${
                        safeMaintImg
                          ? `<div class="flex items-center gap-2">
                               <button type="button" onclick="openTicketLightbox('${escapeHTML(t.id)}', 'maintenance')" class="relative inline-block rounded-lg overflow-hidden border border-emerald-600 hover:border-emerald-400 transition min-h-0">
                                 <img src="${safeMaintImg}" alt="Repair photo" class="h-12 w-20 object-cover">
                                 <span class="absolute bottom-0.5 right-0.5 bg-slate-900/85 text-white text-[9px] px-1 rounded">View</span>
                               </button>
                               <button type="button" onclick="removeMaintPhoto('${escapeHTML(t.id)}')" class="px-2 py-1 rounded-lg bg-red-950/60 hover:bg-red-600 text-red-300 hover:text-white border border-red-700/70 text-[10px] font-semibold min-h-[26px]">Remove</button>
                             </div>`
                          : ''
                      }
                      <label class="inline-flex items-center justify-center gap-1.5 w-full px-2.5 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/60 text-emerald-200 text-[10px] font-bold cursor-pointer transition">
                        <span>${safeMaintImg ? 'Change Repair Photo' : '+ Upload Photo Evidence'}</span>
                        <input type="file" accept="image/jpeg,image/png,image/webp" class="sr-only" onchange="handleMaintPhotoUpload('${escapeHTML(t.id)}', event)">
                      </label>
                    </div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[200px] space-y-1.5">
                    <div class="text-[11px] font-semibold text-emerald-300">${escapeHTML(t.target_completion_pht || formatTimestamp(t.target_completion_at))}</div>
                    <div class="text-[10px] text-slate-400">${t.estimated_days || rules.estimatedDays} day/s · ${formatRemainingDeadline(t.target_completion_at, t.status)}</div>
                    <div class="flex items-center gap-1">
                      <input type="datetime-local" id="maint-dt-${escapeHTML(t.id)}" value="${escapeHTML(dtLocal)}" class="flex-1 text-[10px] bg-slate-800 border border-slate-700 rounded-lg px-1.5 py-1 text-slate-100 min-h-[28px]">
                      <button type="button" onclick="saveTicketDeadline('maint-dt-${escapeHTML(t.id)}', '${escapeHTML(t.id)}')" class="px-2 py-1 rounded-lg bg-slate-700 hover:bg-emerald-600 text-white text-[10px] font-bold min-h-[28px]">Set</button>
                    </div>
                  </td>
                  <td class="px-3 py-2.5 whitespace-nowrap">
                    ${getStatusBadge(t.status)}
                    <div class="mt-1">${getAssignmentStatusBadge(t)}</div>
                  </td>
                  <td class="px-3 py-2.5 min-w-[225px] text-right space-y-1.5">
                    <div><button type="button" onclick="openDetailsModal('${escapeHTML(t.id)}')" class="w-full px-2.5 py-1 rounded-lg bg-slate-950 hover:bg-slate-800 text-white text-[11px] font-semibold transition min-h-[30px]">Details${t.image_data || t.maintenance_image_data ? ' + Photo' : ''}</button></div>
                    ${
                      !alreadyMarkedDone
                        ? `
                          <div class="flex gap-1.5">
                            ${
                              t.status !== 'In Progress'
                                ? `<button type="button" onclick="updateMaintStatus('${escapeHTML(t.id)}', 'In Progress')" class="flex-1 px-2.5 py-1 rounded-lg bg-slate-700 hover:bg-slate-600 text-white text-[11px] font-semibold transition min-h-[30px]">Start Work</button>`
                                : `<span class="flex-1 inline-flex items-center justify-center px-2 py-1 rounded-lg bg-emerald-950/70 border border-emerald-700 text-emerald-200 text-[10px] font-bold">Working...</span>`
                            }
                            <button type="button" onclick="markMaintDone('${escapeHTML(t.id)}')" class="flex-1 px-2.5 py-1 rounded-lg bg-emerald-500 hover:bg-emerald-600 text-white text-[11px] font-bold transition min-h-[30px]">Mark as Done</button>
                          </div>
                        `
                        : `<div class="p-2 rounded-lg bg-emerald-950/60 border border-emerald-700 text-[10px] text-emerald-200 text-center">Marked as Done · Waiting for Reporter Approval</div>`
                    }
                  </td>
                </tr>
              `;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

// =============================================================================
// RENDER HISTORY TAB (Completed Reports w/ Photos + Audit Logs + 1,000 Indicators)
// =============================================================================
function renderHistorySection() {
  const compCountEl = document.getElementById('hist-completed-count');
  if (compCountEl) compCountEl.innerText = String(historyTickets.length);

  const compList = document.getElementById('history-completed-list');
  if (compList) {
    if (historyTickets.length === 0) {
      compList.innerHTML = `<div class="p-6 text-center text-xs text-slate-400">No completed or marked-as-done reports in history yet.</div>`;
    } else {
      compList.innerHTML = `
        <div class="overflow-x-auto">
          <table class="w-full text-left border-collapse min-w-[980px]">
            <thead>
              <tr class="bg-slate-900 text-emerald-100 text-[10px] font-bold uppercase tracking-wider">
                <th class="px-3 py-2.5">Report ID &amp; Reported (PHT)</th>
                <th class="px-3 py-2.5">Photo Evidence</th>
                <th class="px-3 py-2.5">Location &amp; Class Status</th>
                <th class="px-3 py-2.5">Technician &amp; Approval</th>
                <th class="px-3 py-2.5">Reporter Counter-Check &amp; Feedback</th>
                <th class="px-3 py-2.5">Status</th>
                <th class="px-3 py-2.5 text-right">Details</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-slate-800 text-xs">
              ${historyTickets
                .map(t => {
                  const safeImg = isSafeDataImageUrl(t.image_data) ? t.image_data : '';
                  const safeMaintImg = isSafeDataImageUrl(t.maintenance_image_data) ? t.maintenance_image_data : '';
                  const reporterCell = safeImg
                    ? `<button type="button" onclick="openTicketLightbox('${escapeHTML(t.id)}', 'reporter')" class="group relative inline-block rounded-xl overflow-hidden border border-slate-700 hover:border-emerald-400 transition min-h-0"><img src="${safeImg}" alt="Report defect photo" class="h-12 w-16 object-cover"><span class="absolute bottom-0.5 right-0.5 bg-slate-900/85 text-white text-[9px] px-1 rounded">Before</span></button>`
                    : '';
                  const maintCell = safeMaintImg
                    ? `<button type="button" onclick="openTicketLightbox('${escapeHTML(t.id)}', 'maintenance')" class="group relative inline-block rounded-xl overflow-hidden border border-emerald-600 hover:border-emerald-400 transition min-h-0"><img src="${safeMaintImg}" alt="Maintenance repair photo" class="h-12 w-16 object-cover"><span class="absolute bottom-0.5 right-0.5 bg-emerald-950/90 text-emerald-200 text-[9px] px-1 rounded">Repair</span></button>`
                    : '';
                  const imgCell =
                    reporterCell || maintCell
                      ? `<div class="flex items-center gap-1.5">${reporterCell}${maintCell}</div>`
                      : `<span class="inline-flex items-center justify-center h-12 w-20 rounded-xl bg-slate-950 border border-slate-800 text-[10px] text-slate-500">No Photo</span>`;
                  return `
                    <tr class="odd:bg-slate-900 even:bg-slate-800/55 hover:bg-emerald-950/35 transition align-top">
                      <td class="px-3 py-2.5 whitespace-nowrap">
                        <span class="px-2 py-0.5 rounded-md bg-slate-950 border border-slate-700 text-[11px] font-mono font-bold text-slate-100">${escapeHTML(t.id)}</span>
                        <div class="text-[10px] text-slate-400 mt-1">Reported: ${escapeHTML(t.created_at_pht || formatTimestamp(t.created_at))}</div>
                        <div class="text-[10px] text-emerald-300 mt-0.5">Deadline: ${escapeHTML(t.target_completion_pht || formatTimestamp(t.target_completion_at))}</div>
                      </td>
                      <td class="px-3 py-2.5 whitespace-nowrap">${imgCell}</td>
                      <td class="px-3 py-2.5 min-w-[175px]">
                        <div class="font-bold text-slate-100">${escapeHTML(t.location)}</div>
                        <div class="text-[11px] text-emerald-300">${escapeHTML(t.category)}</div>
                        <div class="mt-1">${getClassStatusBadge(t.class_status || 'May Klase')} ${getUrgencyBadge(t.urgency)}</div>
                      </td>
                      <td class="px-3 py-2.5 min-w-[175px]">
                        <div class="font-semibold text-slate-100">${escapeHTML(formatAssignedStaff(t.assigned_to || 'Unassigned'))}</div>
                        ${t.marked_done_by ? `<div class="text-[10px] text-emerald-300 mt-0.5">Approved Done: ${escapeHTML(t.marked_done_by)}</div>` : ''}
                        ${t.marked_done_at ? `<div class="text-[10px] text-slate-400">${escapeHTML(t.marked_done_pht || formatTimestamp(t.marked_done_at))}</div>` : ''}
                        ${t.completion_notes ? `<div class="text-[10px] text-slate-300 italic mt-0.5">"${escapeHTML(t.completion_notes)}"</div>` : ''}
                      </td>
                      <td class="px-3 py-2.5 max-w-[230px]">
                        <div class="font-semibold text-amber-200">${escapeHTML(t.reporter_confirmation || 'Pending')}</div>
                        ${t.reporter_feedback ? `<p class="text-[11px] text-slate-200 mt-0.5">"${escapeHTML(t.reporter_feedback)}"</p>` : '<span class="text-[10px] text-slate-400">Awaiting feedback</span>'}
                        ${t.confirmed_at ? `<div class="text-[10px] text-slate-400 mt-0.5">${escapeHTML(t.confirmed_pht || formatTimestamp(t.confirmed_at))}</div>` : ''}
                      </td>
                      <td class="px-3 py-2.5 whitespace-nowrap">${getStatusBadge(t.status)}</td>
                      <td class="px-3 py-2.5 whitespace-nowrap text-right">
                        <button type="button" onclick="openDetailsModal('${escapeHTML(t.id)}')" class="px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 text-[11px] font-semibold min-h-[30px]">Details</button>
                      </td>
                    </tr>
                  `;
                })
                .join('')}
            </tbody>
          </table>
        </div>
      `;
    }
  }
}

function renderAdminIndicators() {
  const countBadge = document.getElementById('hist-indicators-count');
  if (countBadge) countBadge.innerText = String(indicatorsMeta.totalCount || 0);

  const summaryEl = document.getElementById('ind-stats-summary');
  if (summaryEl) {
    summaryEl.innerText = `Total: ${indicatorsMeta.totalCount} · Verified Passed: ${indicatorsMeta.passedCount} · Urgent (May Klase): ${indicatorsMeta.urgentCount} · Not Urgent (Walang Klase): ${indicatorsMeta.noClassCount} · Matching Filter: ${indicatorsMeta.filteredCount}`;
  }

  const listEl = document.getElementById('history-indicators-list');
  if (!listEl) return;

  if (indicatorsData.length === 0) {
    listEl.innerHTML = `<div class="p-6 text-center text-xs text-slate-400">No indicators found matching this filter.</div>`;
    return;
  }

  listEl.innerHTML = `
    <div class="overflow-x-auto">
      <table class="w-full text-left border-collapse min-w-[980px]">
        <thead>
          <tr class="bg-slate-900 text-emerald-100 text-[10px] font-bold uppercase tracking-wider">
            <th class="px-3 py-2.5">Code &amp; PHT Recorded</th>
            <th class="px-3 py-2.5">Location &amp; Class Status</th>
            <th class="px-3 py-2.5">Issue &amp; Rule Applied</th>
            <th class="px-3 py-2.5">Assigned Unit &amp; Deadline</th>
            <th class="px-3 py-2.5">Counter-Check &amp; Feedback</th>
            <th class="px-3 py-2.5 text-right">Verified</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-800 text-xs">
          ${indicatorsData
            .map(ind => `
              <tr class="odd:bg-slate-900 even:bg-slate-800/55 hover:bg-emerald-950/35 transition align-top">
                <td class="px-3 py-2 whitespace-nowrap">
                  <span class="px-2 py-0.5 rounded-md bg-slate-950 border border-slate-700 text-[11px] font-mono font-bold text-emerald-300">${escapeHTML(ind.code)}</span>
                  <div class="text-[10px] text-slate-400 mt-1">${escapeHTML(ind.recorded_at_pht || '')}</div>
                </td>
                <td class="px-3 py-2 min-w-[170px]">
                  <div class="font-bold text-slate-100">${escapeHTML(ind.location)}</div>
                  <div class="text-[11px] text-emerald-300">${escapeHTML(ind.category)}</div>
                  <div class="flex flex-wrap gap-1 mt-1">${getClassStatusBadge(ind.class_status)} ${getUrgencyBadge(ind.expected_urgency)}</div>
                </td>
                <td class="px-3 py-2 max-w-[260px]">
                  <div class="text-slate-100">${escapeHTML(ind.indicator_description)}</div>
                  <div class="text-[10px] text-slate-400 mt-1">${escapeHTML(ind.rule_applied)}</div>
                </td>
                <td class="px-3 py-2 whitespace-nowrap">
                  <div class="font-semibold text-slate-100">${escapeHTML(formatAssignedStaff(ind.assigned_unit))}</div>
                  <div class="text-[10px] text-emerald-300 mt-0.5">${escapeHTML(ind.target_deadline_label)}</div>
                  <div class="text-[10px] text-slate-400 mt-0.5">${escapeHTML(ind.workflow_stage)}</div>
                </td>
                <td class="px-3 py-2 max-w-[230px]">
                  <div class="text-[11px] font-semibold text-amber-200">${escapeHTML(ind.counter_check_status)}</div>
                  <div class="text-[10px] text-slate-300 italic mt-0.5">"${escapeHTML(ind.feedback_sample || '')}"</div>
                </td>
                <td class="px-3 py-2 whitespace-nowrap text-right">
                  ${
                    ind.verified
                      ? '<span class="px-2 py-0.5 rounded-full bg-emerald-950/70 border border-emerald-600/80 text-emerald-300 text-[10px] font-bold">Verified ✓</span>'
                      : '<span class="px-2 py-0.5 rounded-full bg-red-950/70 border border-red-600/80 text-red-300 text-[10px] font-bold">Mismatch</span>'
                  }
                </td>
              </tr>
            `)
            .join('')}
        </tbody>
      </table>
    </div>
    <div class="p-3 bg-slate-950/80 border-t border-slate-700 flex flex-col sm:flex-row items-center justify-between gap-2 text-xs">
      <div class="text-slate-300">Page <strong>${indicatorsMeta.page}</strong> of <strong>${indicatorsMeta.totalPages}</strong> (${indicatorsMeta.filteredCount} rows)</div>
      <div class="flex items-center gap-2">
        <button type="button" onclick="loadAdminIndicators(${Math.max(1, indicatorsMeta.page - 1)}, false)" ${indicatorsMeta.page <= 1 ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 disabled:opacity-40 text-slate-100 font-semibold min-h-[30px]">Previous</button>
        <button type="button" onclick="loadAdminIndicators(${Math.min(indicatorsMeta.totalPages, indicatorsMeta.page + 1)}, false)" ${indicatorsMeta.page >= indicatorsMeta.totalPages ? 'disabled' : ''} class="px-3 py-1.5 rounded-lg bg-emerald-500 hover:bg-emerald-600 disabled:opacity-40 text-white font-semibold min-h-[30px]">Next</button>
      </div>
    </div>
  `;
}

// =============================================================================
// TICKET MUTATION ACTIONS
// =============================================================================
async function updateTicketFields(id, updates, successMessage) {
  try {
    const data = await apiRequest(`/api/tickets/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: updates
    });
    tickets = tickets.map(t => (t.id === id ? data.ticket : t));
    showToast(successMessage, 'info');
    renderActiveList();
    notifyCrossTabSync();
  } catch (err) {
    showToast(err.message || 'Failed to update report.', 'error');
    renderActiveList();
  }
}

function updateTicketStatus(id, newStatus) {
  updateTicketFields(id, { status: newStatus }, `Updated ${id} status to ${newStatus}`);
}

function updateTicketUrgency(id, newUrgency) {
  updateTicketFields(id, { urgency: newUrgency }, `Updated ${id} urgency to ${newUrgency}`);
}

function saveTicketDeadline(inputId, ticketId) {
  const val = document.getElementById(inputId)?.value || '';
  const iso = parseManilaDatetimeLocal(val);
  if (!iso) {
    showToast('Please choose a valid target completion date & time (PHT).', 'error');
    return;
  }
  updateTicketFields(ticketId, { target_completion_at: iso }, `Updated target deadline for ${ticketId} (${formatTimestamp(iso)})`);
}

function approveTicketAssignment(id) {
  const sel = document.getElementById(`assign-select-${id}`);
  const selectedTech = sel ? sel.value : 'Unassigned';
  if (!selectedTech || selectedTech === 'Unassigned') {
    showToast('Please select a Maintenance technician before clicking Approve.', 'error');
    return;
  }
  updateTicketFields(
    id,
    { assigned_to: selectedTech, assignment_status: 'Approved' },
    `Approved assignment: ${id} -> ${formatAssignedStaff(selectedTech)}`
  );
}

function cancelTicketAssignment(id) {
  updateTicketFields(
    id,
    { assigned_to: 'Unassigned', assignment_status: 'Cancelled' },
    `Cancelled technician assignment for ${id}`
  );
}

function applySuggestedTicket(id, urgency, staff) {
  updateTicketFields(
    id,
    { urgency, assigned_to: staff, assignment_status: 'Approved' },
    `Applied Rule Matrix & approved ${id} -> ${staff} (${urgency})`
  );
}

function updateMaintStatus(id, status) {
  updateTicketFields(id, { status }, `Updated ${id} status to ${status}`);
}

function handleMaintPhotoUpload(id, event) {
  const file = event?.target?.files?.[0];
  if (!file) return;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    event.target.value = '';
    showToast('Please choose a JPG, PNG, or WebP photo.', 'error');
    return;
  }
  if (file.size > 2 * 1024 * 1024) {
    event.target.value = '';
    showToast('Photo evidence must be under 2 MB.', 'error');
    return;
  }
  const reader = new FileReader();
  reader.onload = ev => {
    const dataUrl = ev.target.result;
    updateTicketFields(
      id,
      { maintenance_image_data: dataUrl },
      `Uploaded repair photo evidence for ${id}!`
    );
  };
  reader.readAsDataURL(file);
}

function removeMaintPhoto(id) {
  updateTicketFields(
    id,
    { maintenance_image_data: null },
    `Removed repair photo evidence from ${id}.`
  );
}

function markMaintDone(id) {
  updateTicketFields(
    id,
    { status: 'Marked as Done' },
    `Marked ${id} as DONE! Reporter & Admin have been notified for approval.`
  );
}

// DELETE MODAL
function promptDelete(id) {
  ticketToDeleteId = id;
  document.getElementById('delete-modal')?.classList.remove('hidden');
}

function closeDeleteModal() {
  ticketToDeleteId = null;
  document.getElementById('delete-modal')?.classList.add('hidden');
}

async function executeDeleteTicket() {
  if (!ticketToDeleteId) return;
  const confirmBtn = document.getElementById('confirm-delete-btn');
  confirmBtn.disabled = true;
  confirmBtn.innerText = 'Deleting...';

  try {
    await apiRequest(`/api/tickets/${encodeURIComponent(ticketToDeleteId)}`, { method: 'DELETE' });
    tickets = tickets.filter(t => t.id !== ticketToDeleteId);
    closeDeleteModal();
    showToast('Report deleted successfully.', 'info');
    renderAdminTickets();
    notifyCrossTabSync();
  } catch (err) {
    showToast(err.message || 'Could not delete report.', 'error');
  } finally {
    confirmBtn.disabled = false;
    confirmBtn.innerText = 'Delete Report';
  }
}

// =============================================================================
// BADGES & TOASTS
// =============================================================================
function getClassStatusBadge(classStatus) {
  if (classStatus === 'Walang Klase') {
    return `<span class="inline-flex items-center px-2 py-0.5 text-[10px] font-bold bg-slate-800 text-slate-300 border border-slate-600 rounded-full">Walang Klase</span>`;
  }
  return `<span class="inline-flex items-center px-2 py-0.5 text-[10px] font-bold bg-amber-950/60 text-amber-200 border border-amber-700/70 rounded-full">May Klase</span>`;
}

function getUrgencyBadge(urgency) {
  if (urgency === 'High') {
    return `<span class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold bg-red-950/60 text-red-300 border border-red-700/70 rounded-full"><span class="w-1.5 h-1.5 rounded-full bg-red-500"></span>Urgent (High)</span>`;
  }
  if (urgency === 'Medium') {
    return `<span class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold bg-amber-950/60 text-amber-300 border border-amber-700/70 rounded-full"><span class="w-1.5 h-1.5 rounded-full bg-amber-500"></span>Normal (Medium)</span>`;
  }
  return `<span class="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold bg-emerald-950/50 text-emerald-300 border border-emerald-700/70 rounded-full"><span class="w-1.5 h-1.5 rounded-full bg-emerald-400"></span>Not Urgent (Low)</span>`;
}

function getStatusBadge(status) {
  if (status === 'Completed' || status === 'Resolved') {
    return `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-bold bg-emerald-950/60 text-emerald-200 border border-emerald-700/70 rounded-xl"><span class="w-2 h-2 rounded-full bg-emerald-500"></span>Completed (Verified)</span>`;
  }
  if (status === 'Marked as Done') {
    return `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-bold bg-emerald-950/75 text-emerald-200 border border-emerald-500/80 rounded-xl"><span class="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>Marked as Done (Counter-Check)</span>`;
  }
  if (status === 'Needs Rework') {
    return `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-bold bg-red-950/60 text-red-200 border border-red-600 rounded-xl"><span class="w-2 h-2 rounded-full bg-red-500"></span>Needs Rework</span>`;
  }
  if (status === 'In Progress') {
    return `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-bold bg-blue-950/60 text-blue-200 border border-blue-700/70 rounded-xl"><span class="w-2 h-2 rounded-full bg-blue-500"></span>In Progress</span>`;
  }
  return `<span class="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-bold bg-amber-950/60 text-amber-200 border border-amber-700/70 rounded-xl"><span class="w-2 h-2 rounded-full bg-amber-500"></span>Pending</span>`;
}

function getAssignmentStatusBadge(t) {
  const status = t.assignment_status || (t.assigned_to && t.assigned_to !== 'Unassigned' ? 'Approved' : 'None');
  if (status === 'Approved') {
    return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-950/50 text-emerald-300 border border-emerald-700/70">Approved</span>`;
  }
  if (status === 'Cancelled') {
    return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-red-950/50 text-red-300 border border-red-700/70">Cancelled</span>`;
  }
  if (status === 'Pending Approval') {
    return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-950/50 text-amber-300 border border-amber-700/70">Pending Approval</span>`;
  }
  return `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-900 text-slate-400 border border-slate-700">Unassigned</span>`;
}

function showToast(message, type = 'info', durationMs = 3800) {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const toast = document.createElement('div');
  let borderBg = 'bg-slate-900 text-white border border-slate-700';
  if (type === 'success') borderBg = 'bg-emerald-600 text-white border border-emerald-500';
  if (type === 'error') borderBg = 'bg-red-600 text-white border border-red-500';

  toast.className = `${borderBg} px-4 py-3 rounded-xl shadow-xl text-xs font-semibold flex items-center justify-between pointer-events-auto transform transition duration-300 translate-y-2 opacity-0`;
  toast.innerText = message;
  container.appendChild(toast);

  setTimeout(() => toast.classList.remove('translate-y-2', 'opacity-0'), 10);
  setTimeout(() => {
    toast.classList.add('opacity-0');
    setTimeout(() => toast.remove(), 300);
  }, durationMs);
}

// =============================================================================
// INITIALIZATION
// =============================================================================
function evaluateStrongAlphanumericPassword(password = '') {
  const hasMinLen = password.length >= 8;
  const hasUpper = /[A-Z]/.test(password);
  const hasLower = /[a-z]/.test(password);
  const hasDigit = /[0-9]/.test(password);
  const hasNoSpaces = !/\s/.test(password);
  const isValid = hasMinLen && hasUpper && hasLower && hasDigit && hasNoSpaces;
  return { hasMinLen, hasUpper, hasLower, hasDigit, hasNoSpaces, isValid };
}

function updateRegPasswordChecklist() {
  const pwdInput = document.getElementById('reg-password');
  const box = document.getElementById('reg-password-rules');
  if (!pwdInput || !box) return;
  const val = pwdInput.value || '';
  const state = evaluateStrongAlphanumericPassword(val);
  const badge = (ok, label) =>
    `<span class="px-2 py-0.5 rounded-md border text-[10px] font-semibold ${
      val.length === 0
        ? 'bg-slate-800/80 border-slate-700 text-slate-400'
        : ok
        ? 'bg-emerald-950/70 border-emerald-600/80 text-emerald-300'
        : 'bg-red-950/60 border-red-700/70 text-red-300'
    }">${ok && val.length > 0 ? '✓ ' : ''}${label}</span>`;

  const strengthLabel =
    val.length === 0
      ? '<span class="text-slate-400">Strong Alphanumeric Required</span>'
      : state.isValid
      ? '<span class="text-emerald-400 font-bold">Strong Alphanumeric Password ✓</span>'
      : '<span class="text-amber-300 font-semibold">Weak — complete all rules below</span>';

  box.innerHTML = `
    <div class="flex items-center justify-between text-[10px] mb-1.5">
      <span class="uppercase tracking-wider font-bold text-slate-300">Password Requirements</span>
      ${strengthLabel}
    </div>
    <div class="flex flex-wrap gap-1.5">
      ${badge(state.hasMinLen, '8+ Chars')}
      ${badge(state.hasUpper, 'Uppercase (A-Z)')}
      ${badge(state.hasLower, 'Lowercase (a-z)')}
      ${badge(state.hasDigit, 'Number (0-9)')}
      ${badge(state.hasNoSpaces, 'No Spaces')}
    </div>
  `;
}

function initRegistrationPasswordRules() {
  const pwdInput = document.getElementById('reg-password');
  const submitBtn = document.getElementById('register-submit-btn');
  if (!pwdInput || !submitBtn || document.getElementById('reg-password-rules')) return;

  const rulesBox = document.createElement('div');
  rulesBox.id = 'reg-password-rules';
  rulesBox.className = 'p-2.5 rounded-xl bg-slate-800/65 border border-slate-700/80';
  submitBtn.parentNode.insertBefore(rulesBox, submitBtn);

  pwdInput.addEventListener('input', updateRegPasswordChecklist);
  updateRegPasswordChecklist();
}

window.addEventListener('DOMContentLoaded', () => {
  startPhilippineClock();
  createPasswordToggles();
  initRegistrationPasswordRules();
  document.addEventListener('click', event => {
    const wrapper = document.getElementById('notif-wrapper');
    const panel = document.getElementById('notif-panel');
    if (wrapper && panel && !wrapper.contains(event.target)) {
      panel.classList.add('hidden');
    }
  });
  document.addEventListener('pointerdown', unlockNotificationAudio, { once: true });
  document.addEventListener('keydown', unlockNotificationAudio, { once: true });
  if (liveSyncChannel) {
    liveSyncChannel.onmessage = () => {
      if (currentUser) {
        refreshTickets(false);
        refreshNotifications(true);
      }
    };
  }
  const syncOnReturn = () => {
    if (currentUser && !document.hidden) {
      refreshTickets(false);
      refreshNotifications(true);
    }
  };
  document.addEventListener('visibilitychange', syncOnReturn);
  window.addEventListener('focus', syncOnReturn);
  restoreSession();
});
