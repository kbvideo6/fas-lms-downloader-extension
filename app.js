import {
  LMS_ORIGIN,
  NotLoggedInError,
  fetchEnrolledCourses,
  downloadCoursesAsZip
} from './lib/moodle.js';

const STORAGE_KEY = 'fasLmsDownloaderPrefs';

const state = {
  courses: [],
  selectedIds: new Set(),
  search: '',
  activeFilter: 'all',
  hideArchives: false,
  groupBy: 'subject', // 'subject' | 'year'
  sortMode: 'subject', // 'subject' | 'course'
  includeExternalLinks: true,
  maxSizeEnabled: false,
  maxSizeMB: 100,
  concurrency: 4,
  isDownloading: false,
  abortController: null,
  logs: []
};

// DOM references
const el = {
  totalCount: document.getElementById('totalCount'),
  selectedCount: document.getElementById('selectedCount'),
  authBadge: document.getElementById('authBadge'),
  authBadgeText: document.getElementById('authBadgeText'),
  loginBtn: document.getElementById('loginBtn'),
  refreshBtn: document.getElementById('refreshBtn'),
  searchInput: document.getElementById('searchInput'),
  groupSubjectBtn: document.getElementById('groupSubjectBtn'),
  groupYearBtn: document.getElementById('groupYearBtn'),
  selectVisibleBtn: document.getElementById('selectVisibleBtn'),
  clearSelectionBtn: document.getElementById('clearSelectionBtn'),
  hideArchivesChip: document.getElementById('hideArchivesChip'),
  filterChips: Array.from(document.querySelectorAll('.chip[data-filter]')),
  stateBanner: document.getElementById('stateBanner'),
  stateSpinner: document.getElementById('stateSpinner'),
  stateTitle: document.getElementById('stateTitle'),
  stateMessage: document.getElementById('stateMessage'),
  stateLoginBtn: document.getElementById('stateLoginBtn'),
  groupsRoot: document.getElementById('groupsRoot'),
  sortModeSelect: document.getElementById('sortModeSelect'),
  includeExternalChk: document.getElementById('includeExternalChk'),
  maxSizeToggle: document.getElementById('maxSizeToggle'),
  maxSizeInput: document.getElementById('maxSizeInput'),
  concurrencySelect: document.getElementById('concurrencySelect'),
  downloadBtn: document.getElementById('downloadBtn'),
  cancelBtn: document.getElementById('cancelBtn'),
  progressPanel: document.getElementById('progressPanel'),
  progressPhase: document.getElementById('progressPhase'),
  progressStats: document.getElementById('progressStats'),
  progressFill: document.getElementById('progressFill'),
  progressTrack: document.querySelector('.progress-track'),
  progressDetail: document.getElementById('progressDetail'),
  toggleLogBtn: document.getElementById('toggleLogBtn'),
  logBadge: document.getElementById('logBadge'),
  logDrawer: document.getElementById('logDrawer'),
  logList: document.getElementById('logList'),
  clearLogBtn: document.getElementById('clearLogBtn'),
  closeLogBtn: document.getElementById('closeLogBtn')
};

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val < 10 && idx > 0 ? val.toFixed(1) : Math.round(val)} ${units[idx]}`;
}

function appendLog(message, level = 'info') {
  const time = new Date().toLocaleTimeString([], { hour12: false });
  state.logs.push({ time, message, level });
  if (state.logs.length > 400) state.logs.shift();

  const row = document.createElement('div');
  row.className = `log-item ${level}`;
  row.textContent = `[${time}] ${message}`;
  el.logList.appendChild(row);
  el.logList.scrollTop = el.logList.scrollHeight;

  el.logBadge.textContent = String(state.logs.length);
  el.logBadge.classList.remove('hidden');
}

function clearLogs() {
  state.logs = [];
  el.logList.textContent = '';
  el.logBadge.textContent = '0';
  el.logBadge.classList.add('hidden');
}

async function loadPrefs() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  try {
    const saved = await chrome.storage.local.get(STORAGE_KEY);
    const p = saved?.[STORAGE_KEY];
    if (!p) return;
    if (p.groupBy === 'subject' || p.groupBy === 'year') state.groupBy = p.groupBy;
    if (p.sortMode === 'subject' || p.sortMode === 'course') state.sortMode = p.sortMode;
    if (typeof p.hideArchives === 'boolean') state.hideArchives = p.hideArchives;
    if (typeof p.includeExternalLinks === 'boolean') state.includeExternalLinks = p.includeExternalLinks;
    if (typeof p.maxSizeEnabled === 'boolean') state.maxSizeEnabled = p.maxSizeEnabled;
    if (typeof p.maxSizeMB === 'number' && p.maxSizeMB > 0) state.maxSizeMB = p.maxSizeMB;
    if (typeof p.concurrency === 'number') state.concurrency = p.concurrency;
  } catch {
    // Ignore storage read issues
  }
}

async function savePrefs() {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) return;
  try {
    await chrome.storage.local.set({
      [STORAGE_KEY]: {
        groupBy: state.groupBy,
        sortMode: state.sortMode,
        hideArchives: state.hideArchives,
        includeExternalLinks: state.includeExternalLinks,
        maxSizeEnabled: state.maxSizeEnabled,
        maxSizeMB: state.maxSizeMB,
        concurrency: state.concurrency
      }
    });
  } catch {
    // Ignore storage write issues
  }
}

function syncPrefsToDom() {
  el.groupSubjectBtn.classList.toggle('active', state.groupBy === 'subject');
  el.groupYearBtn.classList.toggle('active', state.groupBy === 'year');

  el.hideArchivesChip.classList.toggle('active', state.hideArchives);
  el.hideArchivesChip.setAttribute('aria-pressed', String(state.hideArchives));

  el.sortModeSelect.value = state.sortMode;
  el.includeExternalChk.checked = state.includeExternalLinks;
  el.maxSizeToggle.checked = state.maxSizeEnabled;
  el.maxSizeInput.value = String(state.maxSizeMB);
  el.maxSizeInput.disabled = !state.maxSizeEnabled;
  el.concurrencySelect.value = String(state.concurrency);
}

function setAuthStatus(status, text) {
  el.authBadge.className = `status-badge ${status}`;
  el.authBadgeText.textContent = text;
  const showLogin = status === 'status-err';
  el.loginBtn.classList.toggle('hidden', !showLogin);
}

function showBanner({ spinner = false, title, message, showLogin = false }) {
  el.groupsRoot.classList.add('hidden');
  el.stateBanner.classList.remove('hidden');
  el.stateSpinner.classList.toggle('hidden', !spinner);
  el.stateTitle.textContent = title;
  el.stateMessage.textContent = message;
  el.stateLoginBtn.classList.toggle('hidden', !showLogin);
}

function showCoursesView() {
  el.stateBanner.classList.add('hidden');
  el.groupsRoot.classList.remove('hidden');
}

function openLmsLogin() {
  const loginUrl = `${LMS_ORIGIN}/login/index.php`;
  if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
    chrome.tabs.create({ url: loginUrl });
  } else {
    window.open(loginUrl, '_blank', 'noopener');
  }
}

function matchesFilter(course) {
  const cls = course.classification || {};
  if (state.hideArchives && cls.isArchive) return false;

  switch (state.activeFilter) {
    case 'y2s2':
      if (cls.yearSemester !== '2nd Year Sem II') return false;
      break;
    case '2026':
      if (!cls.is2026 && !String(cls.yearSemester).includes('2026')) return false;
      break;
    case 'physics':
      if (cls.subject !== 'Physics') return false;
      break;
    case 'ees':
      if (cls.subject !== 'Electronics & Embedded Systems') return false;
      break;
    case 'mathematics':
      if (cls.subject !== 'Mathematics') return false;
      break;
    case 'all':
    default:
      break;
  }

  if (state.search.trim()) {
    const q = state.search.trim().toLowerCase();
    const hay = [
      course.fullname,
      course.shortname,
      course.coursecategory,
      cls.subject,
      cls.yearSemester,
      cls.courseCode
    ]
      .join(' ')
      .toLowerCase();
    if (!hay.includes(q)) return false;
  }

  return true;
}

const SUBJECT_ORDER = [
  'Physics',
  'Electronics & Embedded Systems',
  'Mathematics',
  'English',
  'General & Timetables'
];

const YEAR_ORDER = [
  '2nd Year Sem II',
  '2nd Year / 2026 Current',
  '2nd Year Sem I',
  '2nd Year',
  '2026 Current',
  '1st Year Sem II',
  '1st Year / 2026 Current',
  '1st Year Sem I',
  '1st Year',
  '3rd / 4th Year',
  'General & Timetables',
  'Past / Archives'
];

function sortGroupKeys(keys, orderList) {
  return keys.sort((a, b) => {
    const ia = orderList.indexOf(a);
    const ib = orderList.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

function updateCounters() {
  el.totalCount.textContent = String(state.courses.length);
  el.selectedCount.textContent = String(state.selectedIds.size);
  el.downloadBtn.disabled = state.isDownloading || state.selectedIds.size === 0;
}

function createExternalIconSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('fill', 'currentColor');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    'M4.25 5.5a.75.75 0 0 0-.75.75v8.5c0 .414.336.75.75.75h8.5a.75.75 0 0 0 .75-.75v-4a.75.75 0 0 1 1.5 0v4A2.25 2.25 0 0 1 12.75 17h-8.5A2.25 2.25 0 0 1 2 14.75v-8.5A2.25 2.25 0 0 1 4.25 4h5a.75.75 0 0 1 0 1.5h-5Zm7.25-2.25a.75.75 0 0 1 .75-.75h4.5a.75.75 0 0 1 .75.75v4.5a.75.75 0 0 1-1.5 0V5.06l-5.72 5.72a.75.75 0 1 1-1.06-1.06l5.72-5.72h-2.69a.75.75 0 0 1-.75-.75Z'
  );
  svg.appendChild(path);
  return svg;
}

function renderCourses() {
  updateCounters();

  if (state.courses.length === 0) return;

  const filtered = state.courses.filter(matchesFilter);
  if (filtered.length === 0) {
    showBanner({
      spinner: false,
      title: 'No matching courses',
      message: 'Try clearing your search or switching filter chips.',
      showLogin: false
    });
    return;
  }

  showCoursesView();
  const grouped = new Map();

  for (const course of filtered) {
    const key =
      state.groupBy === 'subject'
        ? course.classification?.subject || 'General & Timetables'
        : course.classification?.yearSemester || 'General & Timetables';
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(course);
  }

  const orderedKeys = sortGroupKeys(
    Array.from(grouped.keys()),
    state.groupBy === 'subject' ? SUBJECT_ORDER : YEAR_ORDER
  );

  const frag = document.createDocumentFragment();

  for (const groupName of orderedKeys) {
    const list = grouped.get(groupName);
    const selectedInGroup = list.filter((c) => state.selectedIds.has(c.id)).length;

    const section = document.createElement('section');
    section.className = 'group-section';

    // Header
    const header = document.createElement('div');
    header.className = 'group-header';

    const left = document.createElement('div');
    left.className = 'group-left';

    const label = document.createElement('label');
    label.className = 'group-select-label';

    const groupChk = document.createElement('input');
    groupChk.type = 'checkbox';
    groupChk.checked = selectedInGroup === list.length && list.length > 0;
    groupChk.indeterminate = selectedInGroup > 0 && selectedInGroup < list.length;
    groupChk.addEventListener('change', () => {
      for (const c of list) {
        if (groupChk.checked) state.selectedIds.add(c.id);
        else state.selectedIds.delete(c.id);
      }
      renderCourses();
    });

    const titleSpan = document.createElement('span');
    titleSpan.className = 'group-title';
    titleSpan.textContent = groupName;

    label.appendChild(groupChk);
    label.appendChild(titleSpan);
    left.appendChild(label);

    const countSpan = document.createElement('span');
    countSpan.className = 'group-count';
    countSpan.textContent = `${selectedInGroup}/${list.length} selected`;

    header.appendChild(left);
    header.appendChild(countSpan);
    section.appendChild(header);

    // Course grid
    const grid = document.createElement('div');
    grid.className = 'course-grid';

    for (const course of list) {
      const cls = course.classification || {};
      const isSelected = state.selectedIds.has(course.id);

      const card = document.createElement('div');
      card.className = `course-card${isSelected ? ' selected' : ''}`;

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = isSelected;
      chk.setAttribute('aria-label', `Select ${course.fullname}`);

      const toggleCourse = () => {
        if (state.selectedIds.has(course.id)) state.selectedIds.delete(course.id);
        else state.selectedIds.add(course.id);
        renderCourses();
      };

      chk.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleCourse();
      });

      card.addEventListener('click', (e) => {
        if (e.target.closest('a')) return;
        toggleCourse();
      });

      const body = document.createElement('div');
      body.className = 'course-body';

      const titleRow = document.createElement('div');
      titleRow.className = 'course-title-row';

      const nameEl = document.createElement('div');
      nameEl.className = 'course-name';
      nameEl.textContent = course.fullname;

      const extLink = document.createElement('a');
      extLink.className = 'course-ext-link';
      extLink.href = course.viewurl;
      extLink.target = '_blank';
      extLink.rel = 'noopener noreferrer';
      extLink.title = 'Open course on FAS LMS';
      extLink.appendChild(createExternalIconSvg());

      titleRow.appendChild(nameEl);
      titleRow.appendChild(extLink);

      const badges = document.createElement('div');
      badges.className = 'course-badges';

      if (cls.courseCode) {
        const bCode = document.createElement('span');
        bCode.className = 'badge badge-code';
        bCode.textContent = cls.courseCode;
        badges.appendChild(bCode);
      }

      const bSecondary = document.createElement('span');
      bSecondary.className = 'badge';
      bSecondary.textContent = state.groupBy === 'subject' ? cls.yearSemester : cls.subject;
      badges.appendChild(bSecondary);

      if (cls.is2026) {
        const b2026 = document.createElement('span');
        b2026.className = 'badge badge-2026';
        b2026.textContent = '2026';
        badges.appendChild(b2026);
      } else if (cls.isArchive) {
        const bArch = document.createElement('span');
        bArch.className = 'badge badge-archive';
        bArch.textContent = 'Archive';
        badges.appendChild(bArch);
      }

      body.appendChild(titleRow);
      body.appendChild(badges);

      card.appendChild(chk);
      card.appendChild(body);
      grid.appendChild(card);
    }

    section.appendChild(grid);
    frag.appendChild(section);
  }

  el.groupsRoot.replaceChildren(frag);
}

async function loadCourses() {
  el.refreshBtn.disabled = true;
  setAuthStatus('status-loading', 'Checking session…');
  showBanner({
    spinner: true,
    title: 'Connecting to FAS LMS…',
    message: 'Fetching your enrolled courses from lms.fas.sjp.ac.lk.'
  });

  try {
    const { courses, userName } = await fetchEnrolledCourses();
    state.courses = courses;

    // Keep only still-existing course IDs selected
    const validIds = new Set(courses.map((c) => c.id));
    for (const id of Array.from(state.selectedIds)) {
      if (!validIds.has(id)) state.selectedIds.delete(id);
    }

    setAuthStatus('status-ok', userName ? `Connected: ${userName}` : 'Connected to LMS');
    appendLog(`Loaded ${courses.length} enrolled course(s).`, 'success');

    if (courses.length === 0) {
      showBanner({
        spinner: false,
        title: 'No enrolled courses found',
        message: 'Your LMS session is active, but no enrolled courses were returned.'
      });
    } else {
      renderCourses();
    }
  } catch (err) {
    state.courses = [];
    if (err instanceof NotLoggedInError) {
      setAuthStatus('status-err', 'Not logged in');
      showBanner({
        spinner: false,
        title: 'Sign in to FAS LMS required',
        message: 'Open FAS LMS in Chrome, log into your account, then click Refresh Courses.',
        showLogin: true
      });
      appendLog('Not logged in to FAS LMS.', 'warn');
    } else {
      setAuthStatus('status-err', 'Connection error');
      showBanner({
        spinner: false,
        title: 'Could not reach FAS LMS',
        message: err?.message || 'Check your internet connection or LMS availability and try again.',
        showLogin: true
      });
      appendLog(`Error loading courses: ${err?.message || err}`, 'error');
    }
  } finally {
    el.refreshBtn.disabled = false;
    updateCounters();
  }
}

function triggerZipDownload(zipBlob, filename) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(zipBlob);
    let settled = false;
    let fallbackTimer = null;

    const cleanup = () => {
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (typeof chrome !== 'undefined' && chrome.downloads?.onChanged) {
        chrome.downloads.onChanged.removeListener(onChanged);
      }
      URL.revokeObjectURL(objectUrl);
    };

    let targetDownloadId = null;
    const onChanged = (delta) => {
      if (delta.id !== targetDownloadId || !delta.state) return;
      if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
        cleanup();
      }
    };

    if (typeof chrome !== 'undefined' && chrome.downloads?.download) {
      if (chrome.downloads.onChanged) {
        chrome.downloads.onChanged.addListener(onChanged);
      }
      fallbackTimer = setTimeout(cleanup, 5 * 60 * 1000);

      chrome.downloads.download(
        {
          url: objectUrl,
          filename,
          saveAs: false
        },
        (downloadId) => {
          if (settled) return;
          settled = true;
          if (chrome.runtime?.lastError || typeof downloadId !== 'number') {
            const msg = chrome.runtime?.lastError?.message || 'Chrome download failed';
            cleanup();
            reject(new Error(msg));
            return;
          }
          targetDownloadId = downloadId;
          resolve(downloadId);
        }
      );
    } else {
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
      resolve(null);
    }
  });
}

function updateProgressUI(p) {
  el.progressPanel.classList.remove('hidden');
  let pct = 0;
  if (p.phase === 'scanning') {
    el.progressPhase.textContent = `Scanning courses (${p.scannedCourses}/${p.totalCourses})`;
    pct = p.totalCourses > 0 ? Math.round((p.scannedCourses / p.totalCourses) * 20) : 5;
    el.progressStats.textContent = `${p.totalFiles} file(s) queued`;
    el.progressDetail.textContent = p.course ? `Course: ${p.course}` : 'Reading course pages…';
  } else if (p.phase === 'downloading') {
    el.progressPhase.textContent = 'Downloading coursework';
    pct = p.totalFiles > 0 ? 20 + Math.round((p.completedFiles / p.totalFiles) * 75) : 95;
    el.progressStats.textContent = `${p.completedFiles} / ${p.totalFiles} files · ${formatBytes(p.bytesDownloaded)}`;
    el.progressDetail.textContent = p.file ? `${p.course ? `${p.course} — ` : ''}${p.file}` : 'Downloading…';
  } else if (p.phase === 'building') {
    el.progressPhase.textContent = 'Packaging ZIP archive';
    pct = 98;
    el.progressStats.textContent = `${p.completedFiles} / ${p.totalFiles} files · ${formatBytes(p.bytesDownloaded)}`;
    el.progressDetail.textContent = p.file || 'Writing ZIP Central Directory…';
  } else if (p.phase === 'done') {
    el.progressPhase.textContent = 'Completed';
    pct = 100;
  }

  el.progressFill.style.width = `${pct}%`;
  el.progressTrack.setAttribute('aria-valuenow', String(pct));
}

async function startDownload() {
  if (state.isDownloading || state.selectedIds.size === 0) return;

  const selectedCourses = state.courses.filter((c) => state.selectedIds.has(c.id));
  const controller = new AbortController();
  state.abortController = controller;
  state.isDownloading = true;

  el.downloadBtn.disabled = true;
  el.refreshBtn.disabled = true;
  el.cancelBtn.classList.remove('hidden');
  el.cancelBtn.disabled = false;
  el.logDrawer.classList.remove('hidden');

  appendLog(`Starting scan & download for ${selectedCourses.length} course(s)…`, 'info');

  try {
    const result = await downloadCoursesAsZip({
      courses: selectedCourses,
      sortMode: state.sortMode,
      includeExternalLinks: state.includeExternalLinks,
      maxFileSizeMB: state.maxSizeEnabled ? Math.max(1, Number(state.maxSizeInput.value) || 100) : null,
      concurrency: state.concurrency,
      signal: controller.signal,
      onProgress: updateProgressUI,
      onLog: appendLog
    });

    if (result.stats.downloadedFiles === 0 && result.stats.externalLinksCount === 0) {
      updateProgressUI({ phase: 'done' });
      el.progressDetail.textContent = 'No downloadable files found in selected courses.';
      appendLog('No downloadable files or external links were found in the selected courses.', 'warn');
      return;
    }

    await triggerZipDownload(result.zipBlob, result.filename);

    updateProgressUI({ phase: 'done' });
    el.progressStats.textContent = `${result.stats.downloadedFiles} files · ${formatBytes(result.stats.zipSize)} ZIP`;
    el.progressDetail.textContent = `Saved ${result.filename}`;

    appendLog(
      `Done! ${result.stats.downloadedFiles}/${result.stats.totalFiles} files packaged (${formatBytes(
        result.stats.zipSize
      )}), ${result.stats.externalLinksCount} external link(s), ${result.stats.skippedCount} skipped, ${
        result.stats.errorCount
      } error(s).`,
      'success'
    );
  } catch (err) {
    if (err?.name === 'AbortError') {
      el.progressPhase.textContent = 'Cancelled';
      el.progressDetail.textContent = 'Download cancelled by user.';
      appendLog('Download cancelled by user.', 'warn');
    } else if (err instanceof NotLoggedInError) {
      setAuthStatus('status-err', 'Session expired');
      el.progressPhase.textContent = 'Authentication required';
      el.progressDetail.textContent = 'Your LMS session expired. Please sign in again.';
      appendLog('LMS session expired during download. Please sign in and retry.', 'error');
    } else {
      el.progressPhase.textContent = 'Failed';
      el.progressDetail.textContent = err?.message || 'Unexpected error';
      appendLog(`Download failed: ${err?.message || err}`, 'error');
    }
  } finally {
    state.isDownloading = false;
    state.abortController = null;
    el.cancelBtn.classList.add('hidden');
    el.refreshBtn.disabled = false;
    updateCounters();
  }
}

function bindEvents() {
  el.loginBtn.addEventListener('click', openLmsLogin);
  el.stateLoginBtn.addEventListener('click', openLmsLogin);
  el.refreshBtn.addEventListener('click', loadCourses);

  el.searchInput.addEventListener('input', () => {
    state.search = el.searchInput.value;
    renderCourses();
  });

  for (const chip of el.filterChips) {
    chip.addEventListener('click', () => {
      for (const c of el.filterChips) c.classList.remove('active');
      chip.classList.add('active');
      state.activeFilter = chip.dataset.filter || 'all';
      renderCourses();
    });
  }

  el.hideArchivesChip.addEventListener('click', () => {
    state.hideArchives = !state.hideArchives;
    syncPrefsToDom();
    savePrefs();
    renderCourses();
  });

  el.groupSubjectBtn.addEventListener('click', () => {
    state.groupBy = 'subject';
    syncPrefsToDom();
    savePrefs();
    renderCourses();
  });

  el.groupYearBtn.addEventListener('click', () => {
    state.groupBy = 'year';
    syncPrefsToDom();
    savePrefs();
    renderCourses();
  });

  el.selectVisibleBtn.addEventListener('click', () => {
    for (const c of state.courses) {
      if (matchesFilter(c)) state.selectedIds.add(c.id);
    }
    renderCourses();
  });

  el.clearSelectionBtn.addEventListener('click', () => {
    state.selectedIds.clear();
    renderCourses();
  });

  el.sortModeSelect.addEventListener('change', () => {
    state.sortMode = el.sortModeSelect.value;
    savePrefs();
  });

  el.includeExternalChk.addEventListener('change', () => {
    state.includeExternalLinks = el.includeExternalChk.checked;
    savePrefs();
  });

  el.maxSizeToggle.addEventListener('change', () => {
    state.maxSizeEnabled = el.maxSizeToggle.checked;
    el.maxSizeInput.disabled = !state.maxSizeEnabled;
    savePrefs();
  });

  el.maxSizeInput.addEventListener('change', () => {
    const val = Math.max(1, Math.min(4096, Number(el.maxSizeInput.value) || 100));
    state.maxSizeMB = val;
    el.maxSizeInput.value = String(val);
    savePrefs();
  });

  el.concurrencySelect.addEventListener('change', () => {
    state.concurrency = Number(el.concurrencySelect.value) || 4;
    savePrefs();
  });

  el.downloadBtn.addEventListener('click', startDownload);
  el.cancelBtn.addEventListener('click', () => {
    if (state.abortController) {
      el.cancelBtn.disabled = true;
      state.abortController.abort();
    }
  });

  el.toggleLogBtn.addEventListener('click', () => {
    el.logDrawer.classList.toggle('hidden');
  });
  el.closeLogBtn.addEventListener('click', () => {
    el.logDrawer.classList.add('hidden');
  });
  el.clearLogBtn.addEventListener('click', clearLogs);
}

async function init() {
  await loadPrefs();
  syncPrefsToDom();
  bindEvents();
  await loadCourses();
}

init();
