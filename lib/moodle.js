import { ZipBuilder, sanitizeSegment, sanitizePath } from './zip.js';

export const LMS_ORIGIN = 'https://lms.fas.sjp.ac.lk';

export class NotLoggedInError extends Error {
  /**
   * @param {string} [message]
   */
  constructor(message = 'Not logged in to FAS LMS. Please sign in and try again.') {
    super(message);
    this.name = 'NotLoggedInError';
  }
}

const SKIP_MOD_TYPES = new Set([
  'quiz',
  'forum',
  'attendance',
  'feedback',
  'chat',
  'choice',
  'survey',
  'bigbluebuttonbn',
  'questionnaire',
  'h5pactivity',
  'scorm',
  'lesson',
  'workshop',
  'wiki',
  'glossary',
  'data'
]);

const EXTERNAL_DOMAINS_REGEX =
  /(?:drive\.google\.com|docs\.google\.com|onedrive\.live\.com|1drv\.ms|sharepoint\.com|youtube\.com|youtu\.be|zoom\.us|teams\.microsoft\.com|dropbox\.com|github\.com|mega\.nz|mediafire\.com|kaggle\.com|colab\.research\.google\.com)/i;

/**
 * Strip HTML tags and normalize whitespace.
 * @param {string} text
 * @returns {string}
 */
function normalizeText(text) {
  return String(text ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extract M.cfg.sesskey from Moodle HTML.
 * @param {string} html
 * @returns {string|null}
 */
export function extractSesskeyFromHtml(html) {
  const patterns = [
    /"sesskey"\s*:\s*"([^"]+)"/,
    /sesskey=([a-zA-Z0-9_-]+)/,
    /name="sesskey"\s+value="([^"]+)"/
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1]) return m[1];
  }
  return null;
}

/**
 * Extract Moodle userid from HTML.
 * @param {string} html
 * @returns {string|null}
 */
export function extractUserIdFromHtml(html) {
  const patterns = [
    /"userid"\s*:\s*"?(\d+)"?/,
    /data-userid="(\d+)"/,
    /user\/profile\.php\?id=(\d+)/
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m && m[1] && m[1] !== '0') return m[1];
  }
  return null;
}

/**
 * Detect whether an HTTP response or HTML string indicates a Moodle login redirect/page.
 * @param {string} url
 * @param {string} html
 * @returns {boolean}
 */
export function isLoginResponse(url, html = '') {
  if (/\/login\/index\.php/i.test(url || '')) return true;
  if (
    /id="login"[\s\S]{0,600}name="username"/i.test(html) ||
    /action="[^"]*\/login\/index\.php"/i.test(html) ||
    /<body[^>]+id="page-login-index"/i.test(html)
  ) {
    return true;
  }
  return false;
}

/**
 * Extract the logged-in user's display name from Moodle HTML if available.
 * @param {string} html
 * @returns {string|null}
 */
function extractUserNameFromHtml(html) {
  if (typeof DOMParser === 'undefined') return null;
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const candidates = [
      doc.querySelector('.usertext'),
      doc.querySelector('[data-region="usermenu"] .userbutton .usertext'),
      doc.querySelector('#user-menu-toggle .usertext'),
      doc.querySelector('.usermenu .logininfo a')
    ];
    for (const el of candidates) {
      const txt = normalizeText(el?.textContent);
      if (txt && !/log\s*in/i.test(txt)) return txt;
    }
  } catch {
    // Ignore parse errors
  }
  return null;
}

/**
 * Extract course code prefix & number from shortname/fullname (e.g. "PHY 201", "MAT 20xx", "EES 2104").
 * @param {string} text
 * @returns {string}
 */
export function extractCourseCode(text) {
  const m = String(text ?? '').match(/\b([A-Z]{2,5})\s*[-_]?\s*(\d{3,4}(?:xx)?(?:\s*\d\.\d)?)\b/i);
  if (!m) return '';
  return `${m[1].toUpperCase()} ${m[2]}`.replace(/\s+/g, ' ').trim();
}

/**
 * Classify a USJP FAS Moodle course into Subject, Year/Semester, and filter flags.
 * @param {{ id?: number|string, shortname?: string, fullname?: string, coursecategory?: string }} course
 * @returns {{
 *   subject: string,
 *   yearSemester: string,
 *   year: number|null,
 *   semester: number|null,
 *   is2026: boolean,
 *   isArchive: boolean,
 *   courseCode: string
 * }}
 */
export function classifyCourse(course) {
  const shortname = normalizeText(course?.shortname);
  const fullname = normalizeText(course?.fullname);
  const category = normalizeText(course?.coursecategory);
  const combined = `${shortname} ${fullname} ${category}`;
  const courseCode = extractCourseCode(shortname) || extractCourseCode(fullname);

  // 1. Subject classification (explicit course code prefixes take precedence)
  let subject = 'General & Timetables';
  const codePrefixMatch = (courseCode || combined).match(/\b(EES|ELE|EET|EMT|PHY|PHS|ASP|MAT|AMT|PMM|MTH|STA|ENG|ELU|DELT|ESL)\b/i);
  const prefix = codePrefixMatch ? codePrefixMatch[1].toUpperCase() : '';

  if (['EES', 'ELE', 'EET', 'EMT'].includes(prefix)) {
    subject = 'Electronics & Embedded Systems';
  } else if (['PHY', 'PHS', 'ASP'].includes(prefix)) {
    subject = 'Physics';
  } else if (['MAT', 'AMT', 'PMM', 'MTH', 'STA'].includes(prefix)) {
    subject = 'Mathematics';
  } else if (['ENG', 'ELU', 'DELT', 'ESL'].includes(prefix)) {
    subject = 'English';
  } else if (/electronics|embedded|microcontroller|microprocessor|fpga|vlsi|instrumentation|robotics|pcb|proteus/i.test(combined)) {
    subject = 'Electronics & Embedded Systems';
  } else if (/physics|mechanics|optics|thermodynamics|quantum|electromagnetism|nuclear|astrophysics/i.test(combined)) {
    subject = 'Physics';
  } else if (/mathematics|\bmath\b|calculus|algebra|differential|analysis|statistics|probability|numerical|topology/i.test(combined)) {
    subject = 'Mathematics';
  } else if (/english|communication\s+skill|academic\s+writing|\beltu\b/i.test(combined)) {
    subject = 'English';
  }

  // Strip course code numbers before detecting calendar years (avoids mistaking "PHY 2023" for calendar year 2023)
  const textWithoutCourseCodes = combined.replace(
    /\b[A-Z]{2,5}\s*[-_]?\s*\d{3,4}(?:xx)?(?:\s*\d\.\d)?\b/gi,
    ' '
  );

  // 2. Calendar year / archive detection
  const archiveYearMatch = textWithoutCourseCodes.match(/\b(201[7-9]|202[0-3])\b/);
  const archiveKeyword = /\b(archive|archived|old\s*syllabus|previous\s*batch)\b/i.test(combined);
  const is2026 = /\b2026\b/.test(textWithoutCourseCodes);
  const isArchive = !is2026 && (Boolean(archiveYearMatch) || archiveKeyword);

  // 3. Year level detection (1..4)
  let year = null;
  if (/\b(?:2nd|second)\s*year\b|\byear\s*2\b|\blevel\s*2\b/i.test(combined)) {
    year = 2;
  } else if (/\b(?:1st|first)\s*year\b|\byear\s*1\b|\blevel\s*1\b/i.test(combined)) {
    year = 1;
  } else if (/\b(?:3rd|third)\s*year\b|\byear\s*3\b|\blevel\s*3\b/i.test(combined)) {
    year = 3;
  } else if (/\b(?:4th|fourth)\s*year\b|\byear\s*4\b|\blevel\s*4\b|\bhonours\b|\bspecial\b/i.test(combined)) {
    year = 4;
  } else {
    const codeDigitMatch = (courseCode || combined).match(/\b[A-Z]{2,5}\s*[-_]?\s*([1-4])(?:\d{2,3}|0xx)\b/i);
    if (codeDigitMatch) {
      year = Number(codeDigitMatch[1]);
    }
  }

  // 4. Semester detection (1 or 2)
  let semester = null;
  if (/\bsem(?:ester)?\s*(?:ii|2)\b|\bsecond\s*sem(?:ester)?\b|\bs2\b|\(ii\)/i.test(combined)) {
    semester = 2;
  } else if (/\bsem(?:ester)?\s*(?:i|1)\b|\bfirst\s*sem(?:ester)?\b|\bs1\b|\(i\)/i.test(combined)) {
    semester = 1;
  } else {
    // 4-digit USJP course code pattern like EES 2104 / PHY 2203 (second digit 1 or 2)
    const fourDigitMatch = (courseCode || combined).match(/\b[A-Z]{2,5}\s*[-_]?\s*[1-4]([12])\d{2}\b/i);
    if (fourDigitMatch) {
      semester = Number(fourDigitMatch[1]);
    }
  }

  // 5. Primary Year / Semester label
  let yearSemester = 'General & Timetables';
  if (isArchive) {
    yearSemester = 'Past / Archives';
  } else if (year === 3 || year === 4) {
    yearSemester = '3rd / 4th Year';
  } else if (year === 2) {
    if (semester === 2) {
      yearSemester = '2nd Year Sem II';
    } else if (semester === 1) {
      yearSemester = '2nd Year Sem I';
    } else if (is2026) {
      yearSemester = '2nd Year / 2026 Current';
    } else {
      yearSemester = '2nd Year';
    }
  } else if (year === 1) {
    if (semester === 2) {
      yearSemester = '1st Year Sem II';
    } else if (semester === 1) {
      yearSemester = '1st Year Sem I';
    } else if (is2026) {
      yearSemester = '1st Year / 2026 Current';
    } else {
      yearSemester = '1st Year';
    }
  } else if (is2026) {
    yearSemester = '2026 Current';
  }

  return {
    subject,
    yearSemester,
    year,
    semester,
    is2026,
    isArchive,
    courseCode
  };
}

/**
 * Determine if a Moodle section title is generic (Topic 1, General, Week 2, etc.).
 * @param {string} title
 * @returns {boolean}
 */
export function isGenericSectionTitle(title) {
  const clean = normalizeText(title);
  if (!clean) return true;
  return /^(?:general|announcements?|topic\s*\d+|section\s*\d+|week\s*\d+|unit\s*\d+|module\s*\d+)$/i.test(
    clean
  );
}

/**
 * Categorize a resource into a clean subfolder when the Moodle section is generic.
 * @param {string} sectionTitle
 * @param {string} itemTitle
 * @param {string} [filename]
 * @returns {string}
 */
export function categorizeSubfolder(sectionTitle, itemTitle, filename = '') {
  const cleanSection = normalizeText(sectionTitle);
  if (cleanSection && !isGenericSectionTitle(cleanSection)) {
    return sanitizeSegment(cleanSection, 'Resources');
  }

  const haystack = `${cleanSection} ${normalizeText(itemTitle)} ${normalizeText(filename)}`;

  if (/\b(past\s*paper|exam|mid\s*term|end\s*sem|final\s*paper|model\s*paper|marking\s*scheme|\bpp\b)\b/i.test(haystack)) {
    return 'Past Papers';
  }
  if (/\b(lab|practical|experiment|proteus|arduino|pcb|datasheet|circuit|simulation|workshop)\b/i.test(haystack)) {
    return 'Labs & Practicals';
  }
  if (/\b(assign(?:ment)?|mini\s*project|project\s*brief|coursework|homework|\bhw\b|report)\b/i.test(haystack)) {
    return 'Assignments';
  }
  if (/\b(tutorial|tute|problem\s*set|exercise|worksheet|question|q&a|mcq|practice\s*sheet|solution)\b/i.test(haystack)) {
    return 'Tutorials & Questions';
  }
  if (/\b(lecture|lec\b|note|slide|handout|chapter|syllabus|outline|reading|textbook|book|summary|part\s*\d+)\b/i.test(haystack) || /\.pptx?$/i.test(haystack)) {
    return 'Lecture Notes';
  }

  return 'Other Resources';
}

/**
 * Build the organized relative ZIP path for a downloaded course file.
 * @param {{
 *   course: { fullname?: string, shortname?: string, classification?: { subject?: string } },
 *   sectionTitle: string,
 *   itemTitle: string,
 *   folderPath?: string[],
 *   filename: string,
 *   sortMode?: 'subject'|'course'
 * }} params
 * @returns {string}
 */
export function buildZipPath({
  course,
  sectionTitle,
  itemTitle,
  folderPath = [],
  filename,
  sortMode = 'subject'
}) {
  const subject = sanitizeSegment(course?.classification?.subject || 'General & Timetables', 'General & Timetables');
  const courseTitle = sanitizeSegment(course?.fullname || course?.shortname || `Course ${course?.id || ''}`, 'Course');
  const subfolder = categorizeSubfolder(sectionTitle, itemTitle, filename);
  const safeFolderParts = folderPath
    .map((seg) => sanitizeSegment(seg, 'Folder'))
    .filter(Boolean);
  const safeFile = sanitizeSegment(filename, 'download');

  const segments =
    sortMode === 'subject'
      ? [subject, courseTitle, subfolder, ...safeFolderParts, safeFile]
      : [courseTitle, subfolder, ...safeFolderParts, safeFile];

  return sanitizePath(segments.join('/'));
}

/**
 * Parse Content-Disposition filename header cleanly (RFC 5987 & quoted-string).
 * @param {string|null} header
 * @returns {string|null}
 */
export function parseContentDispositionFilename(header) {
  if (!header) return null;
  const utf8Match = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;\r\n]+)/i);
  if (utf8Match && utf8Match[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
    } catch {
      return utf8Match[1].trim();
    }
  }
  const quotedMatch = header.match(/filename\s*=\s*"([^"]+)"/i);
  if (quotedMatch && quotedMatch[1]) return quotedMatch[1].trim();

  const plainMatch = header.match(/filename\s*=\s*([^;\r\n]+)/i);
  if (plainMatch && plainMatch[1]) return plainMatch[1].trim().replace(/^["']|["']$/g, '');

  return null;
}

/**
 * Derive a clean filename from a pluginfile URL, Content-Disposition, or fallback title.
 * @param {string} url
 * @param {string|null} contentDisposition
 * @param {string} [fallbackTitle]
 * @returns {string}
 */
export function deriveFilename(url, contentDisposition = null, fallbackTitle = 'resource') {
  const cdName = parseContentDispositionFilename(contentDisposition);
  if (cdName) return sanitizeSegment(cdName, 'resource');

  try {
    const parsed = new URL(url, LMS_ORIGIN);
    const segments = parsed.pathname.split('/').filter(Boolean);
    const last = segments[segments.length - 1];
    if (last && !/^(view\.php|pluginfile\.php)$/i.test(last)) {
      const decoded = decodeURIComponent(last);
      if (decoded) return sanitizeSegment(decoded, 'resource');
    }
  } catch {
    // Ignore malformed URL
  }

  return sanitizeSegment(fallbackTitle || 'resource', 'resource');
}

/**
 * Append ?forcedownload=1 (or &forcedownload=1) to pluginfile.php URLs.
 * @param {string} url
 * @returns {string}
 */
export function withForceDownload(url) {
  try {
    const parsed = new URL(url, LMS_ORIGIN);
    if (/pluginfile\.php/i.test(parsed.pathname) && !parsed.searchParams.has('forcedownload')) {
      parsed.searchParams.set('forcedownload', '1');
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * Parse enrolled courses from Moodle HTML (/my/ or /user/profile.php?id=...&showallcourses=1).
 * @param {string} html
 * @returns {Array<object>}
 */
export function parseCoursesFromHtml(html) {
  if (typeof DOMParser === 'undefined') return [];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const found = new Map();

  const anchors = doc.querySelectorAll('a[href*="course/view.php?id="]');
  for (const a of anchors) {
    const href = a.getAttribute('href') || '';
    const idMatch = href.match(/[?&]id=(\d+)/);
    if (!idMatch) continue;
    const id = Number(idMatch[1]);
    if (!id || id <= 1) continue; // id=1 is site home

    const card = a.closest('.course-listitem, .coursebox, [data-courseid], .card, li');
    const titleEl = card?.querySelector('.coursename, .multiline, h3, h4') || a;
    const fullname = normalizeText(titleEl?.textContent) || normalizeText(a.textContent);
    if (!fullname || /^(home|dashboard|my courses|site home)$/i.test(fullname)) continue;

    const categoryEl = card?.querySelector('.categoryname, .text-muted');
    const coursecategory = normalizeText(categoryEl?.textContent);
    const shortname = extractCourseCode(fullname);

    if (!found.has(id)) {
      found.set(id, {
        id,
        fullname,
        shortname: shortname || fullname,
        coursecategory,
        viewurl: `${LMS_ORIGIN}/course/view.php?id=${id}`
      });
    }
  }

  return Array.from(found.values());
}

/**
 * Fetch all enrolled courses for the signed-in user from FAS LMS.
 * @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<{ courses: Array<object>, sesskey: string|null, userid: string|null, userName: string|null }>}
 */
export async function fetchEnrolledCourses({ signal } = {}) {
  const myUrl = `${LMS_ORIGIN}/my/`;
  const myRes = await fetch(myUrl, { credentials: 'include', signal });
  const myHtml = await myRes.text();

  if (isLoginResponse(myRes.url, myHtml)) {
    throw new NotLoggedInError();
  }

  const sesskey = extractSesskeyFromHtml(myHtml);
  const userid = extractUserIdFromHtml(myHtml);
  const userName = extractUserNameFromHtml(myHtml);

  let rawCourses = [];

  if (sesskey) {
    try {
      const ajaxUrl = `${LMS_ORIGIN}/lib/ajax/service.php?sesskey=${encodeURIComponent(
        sesskey
      )}&info=core_course_get_enrolled_courses_by_timeline_classification`;

      const ajaxRes = await fetch(ajaxUrl, {
        method: 'POST',
        credentials: 'include',
        signal,
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify([
          {
            index: 0,
            methodname: 'core_course_get_enrolled_courses_by_timeline_classification',
            args: {
              offset: 0,
              limit: 0,
              classification: 'all',
              sort: 'fullname'
            }
          }
        ])
      });

      if (ajaxRes.ok) {
        const json = await ajaxRes.json();
        if (Array.isArray(json) && !json[0]?.error && Array.isArray(json[0]?.data?.courses)) {
          rawCourses = json[0].data.courses;
        }
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      // Fall through to HTML scraping fallback
    }
  }

  // Fallback: scrape /my/ and /user/profile.php?id=<userid>&showallcourses=1
  if (rawCourses.length === 0) {
    const byId = new Map();
    for (const c of parseCoursesFromHtml(myHtml)) {
      byId.set(c.id, c);
    }

    if (userid) {
      try {
        const profileUrl = `${LMS_ORIGIN}/user/profile.php?id=${encodeURIComponent(userid)}&showallcourses=1`;
        const profRes = await fetch(profileUrl, { credentials: 'include', signal });
        if (profRes.ok) {
          const profHtml = await profRes.text();
          if (!isLoginResponse(profRes.url, profHtml)) {
            for (const c of parseCoursesFromHtml(profHtml)) {
              if (!byId.has(c.id)) byId.set(c.id, c);
            }
          }
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
      }
    }

    rawCourses = Array.from(byId.values());
  }

  const deduped = new Map();
  for (const c of rawCourses) {
    const id = Number(c.id);
    if (!id || deduped.has(id)) continue;
    const normalized = {
      id,
      shortname: normalizeText(c.shortname),
      fullname: normalizeText(c.fullname || c.displayname || c.shortname || `Course ${id}`),
      coursecategory: normalizeText(c.coursecategory),
      viewurl: c.viewurl || `${LMS_ORIGIN}/course/view.php?id=${id}`
    };
    normalized.classification = classifyCourse(normalized);
    deduped.set(id, normalized);
  }

  const courses = Array.from(deduped.values()).sort((a, b) =>
    a.fullname.localeCompare(b.fullname, undefined, { numeric: true, sensitivity: 'base' })
  );

  return { courses, sesskey, userid, userName };
}

/**
 * Extract clean activity title without Moodle's screen-reader "File" / "Folder" suffixes.
 * @param {Element} el
 * @returns {string}
 */
function getCleanActivityTitle(el) {
  const nameEl =
    el.querySelector('.instancename') ||
    el.querySelector('.activityname a') ||
    el.querySelector('a.aalink') ||
    el;

  const clone = nameEl.cloneNode(true);
  if (clone.querySelectorAll) {
    for (const hidden of clone.querySelectorAll('.accesshide, .sr-only, .badge')) {
      hidden.remove();
    }
  }
  return normalizeText(clone.textContent);
}

/**
 * Extract module type from activity element classes or href.
 * @param {Element} actEl
 * @param {string} href
 * @returns {string}
 */
function detectModType(actEl, href) {
  for (const cls of actEl.classList || []) {
    if (cls.startsWith('modtype_')) {
      return cls.slice('modtype_'.length).toLowerCase();
    }
  }
  const m = String(href || '').match(/\/mod\/([a-z0-9_]+)\//i);
  return m ? m[1].toLowerCase() : '';
}

/**
 * Check if a section or activity element is hidden or restricted/unavailable.
 * @param {Element} el
 * @returns {boolean}
 */
function isElementUnavailable(el) {
  if (!el) return true;
  const cls = el.classList;
  if (
    cls.contains('hidden') ||
    cls.contains('dimmed') ||
    cls.contains('dimmed_text') ||
    cls.contains('conditionalhidden') ||
    cls.contains('stealth')
  ) {
    return true;
  }
  if (el.getAttribute('data-hidden') === 'true') return true;
  return false;
}

/**
 * Extract pluginfile.php URLs from a Moodle resource HTML wrapper page.
 * @param {string} html
 * @param {string} baseUrl
 * @returns {string[]}
 */
export function extractPluginFileUrlsFromHtml(html, baseUrl = LMS_ORIGIN) {
  if (typeof DOMParser === 'undefined') return [];
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const selectors = [
    '.resourceworkaround a[href*="pluginfile.php"]',
    '#resourceobject[src*="pluginfile.php"]',
    '#resourceobject[data*="pluginfile.php"]',
    'iframe[src*="pluginfile.php"]',
    'object[data*="pluginfile.php"]',
    'embed[src*="pluginfile.php"]',
    '#region-main a[href*="pluginfile.php"]',
    '[role="main"] a[href*="pluginfile.php"]'
  ];

  const urls = new Set();
  for (const sel of selectors) {
    for (const node of doc.querySelectorAll(sel)) {
      const raw = node.getAttribute('href') || node.getAttribute('src') || node.getAttribute('data');
      if (!raw) continue;
      try {
        urls.add(new URL(raw, baseUrl).toString());
      } catch {
        // Ignore invalid URL
      }
    }
  }
  return Array.from(urls);
}

/**
 * Resolve a mod/resource/view.php URL into downloadable file descriptor(s).
 * Cancels binary response bodies during scan so large files are not buffered prematurely.
 * @param {string} resourceUrl
 * @param {string} title
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array<{ url: string, filename: string, knownSize: number }>>}
 */
async function resolveResourceFile(resourceUrl, title, signal) {
  const urlObj = new URL(resourceUrl, LMS_ORIGIN);
  if (!urlObj.searchParams.has('redirect')) {
    urlObj.searchParams.set('redirect', '1');
  }

  const res = await fetch(urlObj.toString(), { credentials: 'include', signal });
  if (isLoginResponse(res.url)) {
    await res.body?.cancel().catch(() => {});
    throw new NotLoggedInError();
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`HTTP ${res.status} on ${resourceUrl}`);
  }

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  if (contentType.includes('text/html')) {
    const html = await res.text();
    if (isLoginResponse(res.url, html)) {
      throw new NotLoggedInError();
    }
    const found = extractPluginFileUrlsFromHtml(html, res.url);
    return found.map((u) => ({
      url: u,
      filename: deriveFilename(u, null, title),
      knownSize: 0
    }));
  }

  // Direct file stream — read headers and cancel body immediately during scan
  const cd = res.headers.get('content-disposition');
  const len = Number(res.headers.get('content-length')) || 0;
  const finalUrl = res.url;
  await res.body?.cancel().catch(() => {});

  return [
    {
      url: finalUrl,
      filename: deriveFilename(finalUrl, cd, title),
      knownSize: len
    }
  ];
}

/**
 * Extract all files inside a Moodle Folder (mod/folder/view.php).
 * @param {string} folderUrl
 * @param {string} folderTitle
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array<{ url: string, filename: string, folderPath: string[], knownSize: number }>>}
 */
async function resolveFolderFiles(folderUrl, folderTitle, signal) {
  const res = await fetch(folderUrl, { credentials: 'include', signal });
  const html = await res.text();
  if (isLoginResponse(res.url, html)) throw new NotLoggedInError();
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${folderUrl}`);

  const doc = new DOMParser().parseFromString(html, 'text/html');
  const root = doc.querySelector('.foldertree, #region-main, [role="main"]') || doc;
  const results = [];
  const seen = new Set();

  // Walk nested tree if present to preserve subfolder hierarchy inside the Moodle folder
  const walkList = (ulEl, trail) => {
    for (const li of ulEl.children) {
      if (li.tagName !== 'LI') continue;
      const directFolderLabel = li.querySelector(':scope > span > .fp-filename, :scope > .fp-filename-icon > .fp-filename');
      const childUl = li.querySelector(':scope > ul');

      if (childUl) {
        const subName = normalizeText(directFolderLabel?.textContent);
        const nextTrail = subName ? [...trail, subName] : trail;
        walkList(childUl, nextTrail);
      }

      for (const a of li.querySelectorAll(':scope > a[href*="pluginfile.php"], :scope > span a[href*="pluginfile.php"], :scope > div a[href*="pluginfile.php"]')) {
        const rawHref = a.getAttribute('href');
        if (!rawHref) continue;
        const abs = new URL(rawHref, res.url).toString();
        if (seen.has(abs)) continue;
        seen.add(abs);
        const linkText = normalizeText(a.textContent);
        results.push({
          url: abs,
          filename: deriveFilename(abs, null, linkText || 'file'),
          folderPath: trail,
          knownSize: 0
        });
      }
    }
  };

  const treeUl = root.querySelector('.foldertree ul, ul');
  if (treeUl) {
    walkList(treeUl, [folderTitle]);
  }

  // Fallback sweep inside main content for any missed pluginfile links
  for (const a of root.querySelectorAll('a[href*="pluginfile.php"]')) {
    const rawHref = a.getAttribute('href');
    if (!rawHref) continue;
    const abs = new URL(rawHref, res.url).toString();
    if (seen.has(abs)) continue;
    seen.add(abs);
    const linkText = normalizeText(a.textContent);
    results.push({
      url: abs,
      filename: deriveFilename(abs, null, linkText || 'file'),
      folderPath: [folderTitle],
      knownSize: 0
    });
  }

  return results;
}

/**
 * Extract attached brief/data files from a Moodle Assignment (excluding student submission areas).
 * @param {string} assignUrl
 * @param {string} assignTitle
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array<{ url: string, filename: string, knownSize: number }>>}
 */
async function resolveAssignmentFiles(assignUrl, assignTitle, signal) {
  const res = await fetch(assignUrl, { credentials: 'include', signal });
  const html = await res.text();
  if (isLoginResponse(res.url, html)) throw new NotLoggedInError();
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${assignUrl}`);

  const doc = new DOMParser().parseFromString(html, 'text/html');
  const main = doc.querySelector('#region-main, [role="main"]') || doc;

  // Remove student submission & grading tables so we only capture teacher-provided briefs/attachments
  for (const excluded of main.querySelectorAll(
    '.submissionstatustable, .assignsubmission_file, .gradingtable, .feedback, [class*="submission"], .comment-list'
  )) {
    excluded.remove();
  }

  const introContainers = main.querySelectorAll(
    '#intro, .assignintro, [data-region="activity-description"], .box.intro, .fileuploadsubmission'
  );
  const scopes = introContainers.length > 0 ? Array.from(introContainers) : [main];

  const results = [];
  const seen = new Set();
  for (const scope of scopes) {
    for (const a of scope.querySelectorAll('a[href*="pluginfile.php"]')) {
      const raw = a.getAttribute('href');
      if (!raw) continue;
      const abs = new URL(raw, res.url).toString();
      if (seen.has(abs)) continue;
      seen.add(abs);
      results.push({
        url: abs,
        filename: deriveFilename(abs, null, normalizeText(a.textContent) || assignTitle),
        knownSize: 0
      });
    }
  }
  return results;
}

/**
 * Extract embedded files & external links from a Moodle Page or Book.
 * @param {string} pageUrl
 * @param {string} pageTitle
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ files: Array<object>, externalLinks: Array<object> }>}
 */
async function resolvePageOrBook(pageUrl, pageTitle, signal) {
  const res = await fetch(pageUrl, { credentials: 'include', signal });
  const html = await res.text();
  if (isLoginResponse(res.url, html)) throw new NotLoggedInError();
  if (!res.ok) throw new Error(`HTTP ${res.status} on ${pageUrl}`);

  const doc = new DOMParser().parseFromString(html, 'text/html');
  const main = doc.querySelector('#region-main, [role="main"]') || doc;
  const files = [];
  const externalLinks = [];
  const seenFiles = new Set();
  const seenLinks = new Set();

  for (const el of main.querySelectorAll(
    'a[href*="pluginfile.php"], source[src*="pluginfile.php"], video[src*="pluginfile.php"], audio[src*="pluginfile.php"], iframe[src*="pluginfile.php"], object[data*="pluginfile.php"]'
  )) {
    const raw = el.getAttribute('href') || el.getAttribute('src') || el.getAttribute('data');
    if (!raw) continue;
    const abs = new URL(raw, res.url).toString();
    if (seenFiles.has(abs)) continue;
    seenFiles.add(abs);
    files.push({
      url: abs,
      filename: deriveFilename(abs, null, normalizeText(el.textContent) || pageTitle),
      knownSize: 0
    });
  }

  for (const a of main.querySelectorAll('a[href^="http"]')) {
    const href = a.getAttribute('href') || '';
    if (!href || href.startsWith(LMS_ORIGIN)) continue;
    if (EXTERNAL_DOMAINS_REGEX.test(href) && !seenLinks.has(href)) {
      seenLinks.add(href);
      externalLinks.push({
        title: normalizeText(a.textContent) || pageTitle,
        url: href
      });
    }
  }

  return { files, externalLinks };
}

/**
 * Resolve a Moodle mod/url/view.php external link safely without failing on cross-origin redirects.
 * @param {string} urlModHref
 * @param {string} title
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ title: string, url: string }>}
 */
async function resolveUrlActivity(urlModHref, title, signal) {
  try {
    const res = await fetch(urlModHref, { credentials: 'include', redirect: 'follow', signal });
    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    if (res.url && !res.url.startsWith(LMS_ORIGIN)) {
      await res.body?.cancel().catch(() => {});
      return { title, url: res.url };
    }
    if (contentType.includes('text/html')) {
      const html = await res.text();
      if (isLoginResponse(res.url, html)) throw new NotLoggedInError();
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const target =
        doc.querySelector('.urlworkaround a[href^="http"]') ||
        doc.querySelector('#region-main a[href^="http"]:not([href*="lms.fas.sjp.ac.lk"])') ||
        doc.querySelector('[role="main"] a[href^="http"]:not([href*="lms.fas.sjp.ac.lk"])');
      if (target) {
        return { title, url: target.getAttribute('href') };
      }
    } else {
      await res.body?.cancel().catch(() => {});
    }
  } catch (err) {
    if (err instanceof NotLoggedInError || err?.name === 'AbortError') throw err;
    // Cross-origin redirect blocked by host_permissions CORS: preserve the Moodle URL wrapper link
  }
  return { title, url: urlModHref };
}

/**
 * Scan a course page for all downloadable files and external links.
 * @param {object} course
 * @param {{ signal?: AbortSignal, onLog?: (msg: string, level?: string) => void }} [opts]
 * @returns {Promise<{ files: Array<object>, externalLinks: Array<object> }>}
 */
export async function scanCourseResources(course, { signal, onLog } = {}) {
  const courseUrl = `${LMS_ORIGIN}/course/view.php?id=${course.id}`;
  const res = await fetch(courseUrl, { credentials: 'include', signal });
  const html = await res.text();

  if (isLoginResponse(res.url, html)) {
    throw new NotLoggedInError();
  }
  if (!res.ok) {
    throw new Error(`Failed to load course ${course.fullname} (HTTP ${res.status})`);
  }

  const doc = new DOMParser().parseFromString(html, 'text/html');
  let sectionNodes = Array.from(
    doc.querySelectorAll('ul.topics > li.section, ul.weeks > li.section, li.section.main, [data-for="section"]')
  );
  if (sectionNodes.length === 0) {
    sectionNodes = Array.from(doc.querySelectorAll('#region-main, [role="main"]'));
  }

  const files = [];
  const externalLinks = [];
  const seenFileUrls = new Set();
  const seenExternalUrls = new Set();

  const pushFile = (item) => {
    if (!item.url || seenFileUrls.has(item.url)) return;
    seenFileUrls.add(item.url);
    files.push(item);
  };

  const pushExternal = (sectionTitle, link) => {
    if (!link.url || seenExternalUrls.has(link.url)) return;
    seenExternalUrls.add(link.url);
    externalLinks.push({
      course,
      sectionTitle,
      title: link.title,
      url: link.url
    });
  };

  for (const secEl of sectionNodes) {
    if (isElementUnavailable(secEl)) continue;

    // Extract section title cleanly
    const secTitleEl = secEl.querySelector('.sectionname, h3.sectionname, .section-title, [data-for="section_title"]');
    let sectionTitle = '';
    if (secTitleEl) {
      const clone = secTitleEl.cloneNode(true);
      for (const rm of clone.querySelectorAll('.accesshide, .badge')) rm.remove();
      sectionTitle = normalizeText(clone.textContent);
    }

    // Scan direct pluginfile.php & external links embedded inside section summary/labels
    for (const summaryArea of secEl.querySelectorAll(':scope > .content > .summary, .modtype_label, .contentwithoutlink')) {
      if (isElementUnavailable(summaryArea.closest('.activity'))) continue;

      for (const a of summaryArea.querySelectorAll('a[href*="pluginfile.php"]')) {
        const rawHref = a.getAttribute('href');
        if (!rawHref) continue;
        const abs = new URL(rawHref, courseUrl).toString();
        const linkTitle = normalizeText(a.textContent) || 'Attachment';
        pushFile({
          course,
          sectionTitle,
          itemTitle: linkTitle,
          folderPath: [],
          url: abs,
          filename: deriveFilename(abs, null, linkTitle),
          knownSize: 0
        });
      }

      for (const a of summaryArea.querySelectorAll('a[href^="http"]')) {
        const href = a.getAttribute('href') || '';
        if (href && !href.startsWith(LMS_ORIGIN) && EXTERNAL_DOMAINS_REGEX.test(href)) {
          pushExternal(sectionTitle, {
            title: normalizeText(a.textContent) || 'External Link',
            url: href
          });
        }
      }
    }

    // Scan activity modules in section
    const activities = secEl.querySelectorAll('li.activity, .activity-item');
    for (const actEl of activities) {
      if (isElementUnavailable(actEl)) continue;

      const linkEl =
        actEl.querySelector('a.aalink[href]') ||
        actEl.querySelector('.activityinstance a[href]') ||
        actEl.querySelector('.activity-instance a[href]') ||
        actEl.querySelector('a[href*="/mod/"]');

      if (!linkEl) continue; // Restricted/unavailable activities lack an active anchor
      if (isElementUnavailable(linkEl)) continue;

      const rawHref = linkEl.getAttribute('href') || '';
      if (!rawHref) continue;

      const absHref = new URL(rawHref, courseUrl).toString();
      const modType = detectModType(actEl, absHref);
      if (SKIP_MOD_TYPES.has(modType)) continue;

      const title = getCleanActivityTitle(actEl) || 'Resource';
      if (/^(announcements?|news\s*forum)$/i.test(title)) continue;

      try {
        if (modType === 'resource' || /\/mod\/resource\/view\.php/i.test(absHref)) {
          const resolved = await resolveResourceFile(absHref, title, signal);
          for (const f of resolved) {
            pushFile({
              course,
              sectionTitle,
              itemTitle: title,
              folderPath: [],
              ...f
            });
          }
        } else if (modType === 'folder' || /\/mod\/folder\/view\.php/i.test(absHref)) {
          const folderFiles = await resolveFolderFiles(absHref, title, signal);
          for (const f of folderFiles) {
            pushFile({
              course,
              sectionTitle,
              itemTitle: title,
              ...f
            });
          }
        } else if (modType === 'assign' || /\/mod\/assign\/view\.php/i.test(absHref)) {
          const assignFiles = await resolveAssignmentFiles(absHref, title, signal);
          for (const f of assignFiles) {
            pushFile({
              course,
              sectionTitle,
              itemTitle: title,
              folderPath: [],
              ...f
            });
          }
        } else if (modType === 'page' || modType === 'book' || /\/mod\/(?:page|book)\/view\.php/i.test(absHref)) {
          const pageData = await resolvePageOrBook(absHref, title, signal);
          for (const f of pageData.files) {
            pushFile({
              course,
              sectionTitle,
              itemTitle: title,
              folderPath: [],
              ...f
            });
          }
          for (const ext of pageData.externalLinks) {
            pushExternal(sectionTitle, ext);
          }
        } else if (modType === 'url' || /\/mod\/url\/view\.php/i.test(absHref)) {
          const ext = await resolveUrlActivity(absHref, title, signal);
          pushExternal(sectionTitle, ext);
        } else if (/pluginfile\.php/i.test(absHref)) {
          pushFile({
            course,
            sectionTitle,
            itemTitle: title,
            folderPath: [],
            url: absHref,
            filename: deriveFilename(absHref, null, title),
            knownSize: 0
          });
        }
      } catch (err) {
        if (err instanceof NotLoggedInError || err?.name === 'AbortError') throw err;
        onLog?.(`Skipped "${title}" in ${course.fullname}: ${err.message}`, 'warn');
      }
    }
  }

  return { files, externalLinks };
}

/**
 * Format external links into a clean UTF-8 text summary for external_links.txt.
 * @param {Array<{ course: object, sectionTitle: string, title: string, url: string }>} links
 * @returns {string}
 */
export function formatExternalLinksText(links) {
  const byCourse = new Map();
  for (const item of links) {
    const key = `${item.course?.classification?.subject || 'General'} | ${item.course?.fullname || 'Course'}`;
    if (!byCourse.has(key)) byCourse.set(key, []);
    byCourse.get(key).push(item);
  }

  const lines = [
    'FAS LMS Coursework Downloader — External Links',
    `Generated: ${new Date().toISOString()}`,
    `Total links: ${links.length}`,
    '='.repeat(60),
    ''
  ];

  for (const [header, items] of byCourse.entries()) {
    lines.push(header);
    lines.push('-'.repeat(header.length));
    for (const item of items) {
      const sec = item.sectionTitle ? `[${item.sectionTitle}] ` : '';
      lines.push(`- ${sec}${item.title}: ${item.url}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Scan selected courses, download all resources concurrently, and build a ZIP Blob.
 * @param {{
 *   courses: Array<object>,
 *   sortMode?: 'subject'|'course',
 *   includeExternalLinks?: boolean,
 *   maxFileSizeMB?: number|null,
 *   concurrency?: number,
 *   signal?: AbortSignal,
 *   onProgress?: (progress: object) => void,
 *   onLog?: (msg: string, level?: 'info'|'warn'|'error'|'success') => void
 * }} options
 */
export async function downloadCoursesAsZip({
  courses,
  sortMode = 'subject',
  includeExternalLinks = true,
  maxFileSizeMB = null,
  concurrency = 4,
  signal,
  onProgress,
  onLog
}) {
  const workerCount = Math.max(1, Math.min(8, Number(concurrency) || 4));
  const maxBytes = maxFileSizeMB && maxFileSizeMB > 0 ? maxFileSizeMB * 1024 * 1024 : 0;

  const allFiles = [];
  const allExternalLinks = [];
  const skipped = [];
  const errors = [];

  // Phase 1: Scan courses concurrently
  let scannedCourses = 0;
  let scanIdx = 0;

  const emitProgress = (patch) => {
    onProgress?.({
      phase: 'scanning',
      course: '',
      file: '',
      completedFiles: 0,
      totalFiles: allFiles.length,
      bytesDownloaded: 0,
      scannedCourses,
      totalCourses: courses.length,
      ...patch
    });
  };

  emitProgress({ phase: 'scanning' });

  const scanWorker = async () => {
    while (true) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const idx = scanIdx++;
      if (idx >= courses.length) return;
      const course = courses[idx];

      emitProgress({ phase: 'scanning', course: course.fullname });
      try {
        const res = await scanCourseResources(course, { signal, onLog });
        for (const f of res.files) {
          allFiles.push(f);
        }
        for (const l of res.externalLinks) {
          allExternalLinks.push(l);
        }
        onLog?.(
          `Scanned ${course.fullname}: ${res.files.length} file(s), ${res.externalLinks.length} link(s)`,
          'info'
        );
      } catch (err) {
        if (err instanceof NotLoggedInError || err?.name === 'AbortError') throw err;
        errors.push(`${course.fullname}: ${err.message}`);
        onLog?.(`Failed scanning ${course.fullname}: ${err.message}`, 'error');
      } finally {
        scannedCourses++;
        emitProgress({ phase: 'scanning', course: course.fullname });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(workerCount, Math.max(1, courses.length)) }, scanWorker));

  // Phase 2: Concurrent download worker pool
  const zip = new ZipBuilder();
  let fileIdx = 0;
  let completedFiles = 0;
  let downloadedFiles = 0;
  let bytesDownloaded = 0;

  emitProgress({
    phase: 'downloading',
    completedFiles: 0,
    totalFiles: allFiles.length,
    bytesDownloaded: 0
  });

  const downloadWorker = async () => {
    while (true) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const idx = fileIdx++;
      if (idx >= allFiles.length) return;

      const task = allFiles[idx];
      const courseName = task.course?.fullname || '';

      try {
        if (maxBytes > 0 && task.knownSize > maxBytes) {
          const mb = (task.knownSize / (1024 * 1024)).toFixed(1);
          const msg = `Skipped oversized (${mb} MB): ${task.filename}`;
          skipped.push(msg);
          onLog?.(msg, 'warn');
          continue;
        }

        const downloadUrl = withForceDownload(task.url);
        const res = await fetch(downloadUrl, { credentials: 'include', signal });
        if (isLoginResponse(res.url)) {
          await res.body?.cancel().catch(() => {});
          throw new NotLoggedInError();
        }
        if (!res.ok) {
          await res.body?.cancel().catch(() => {});
          throw new Error(`HTTP ${res.status}`);
        }

        const contentType = (res.headers.get('content-type') || '').toLowerCase();
        if (contentType.includes('text/html') && /pluginfile\.php/i.test(res.url)) {
          const preview = await res.text();
          if (isLoginResponse(res.url, preview)) throw new NotLoggedInError();
          throw new Error('Server returned HTML error page instead of file');
        }

        const cd = res.headers.get('content-disposition');
        const resolvedName = deriveFilename(res.url, cd, task.filename);
        const headerLen = Number(res.headers.get('content-length')) || 0;

        if (maxBytes > 0 && headerLen > maxBytes) {
          await res.body?.cancel().catch(() => {});
          const mb = (headerLen / (1024 * 1024)).toFixed(1);
          const msg = `Skipped oversized (${mb} MB): ${resolvedName}`;
          skipped.push(msg);
          onLog?.(msg, 'warn');
          continue;
        }

        emitProgress({
          phase: 'downloading',
          course: courseName,
          file: resolvedName,
          completedFiles,
          totalFiles: allFiles.length,
          bytesDownloaded
        });

        let blob;
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const chunks = [];
          let fileBytes = 0;
          let oversized = false;

          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                fileBytes += value.byteLength;
                if (maxBytes > 0 && fileBytes > maxBytes) {
                  oversized = true;
                  await reader.cancel();
                  break;
                }
                chunks.push(value);
                bytesDownloaded += value.byteLength;
                emitProgress({
                  phase: 'downloading',
                  course: courseName,
                  file: resolvedName,
                  completedFiles,
                  totalFiles: allFiles.length,
                  bytesDownloaded
                });
              }
            }
          } finally {
            reader.releaseLock();
          }

          if (oversized) {
            const msg = `Skipped oversized (>${maxFileSizeMB} MB): ${resolvedName}`;
            skipped.push(msg);
            onLog?.(msg, 'warn');
            continue;
          }
          blob = new Blob(chunks, { type: contentType || 'application/octet-stream' });
        } else {
          blob = await res.blob();
          if (maxBytes > 0 && blob.size > maxBytes) {
            const mb = (blob.size / (1024 * 1024)).toFixed(1);
            const msg = `Skipped oversized (${mb} MB): ${resolvedName}`;
            skipped.push(msg);
            onLog?.(msg, 'warn');
            continue;
          }
          bytesDownloaded += blob.size;
        }

        const zipPath = buildZipPath({
          course: task.course,
          sectionTitle: task.sectionTitle,
          itemTitle: task.itemTitle,
          folderPath: task.folderPath,
          filename: resolvedName,
          sortMode
        });

        await zip.addFile(zipPath, blob);
        downloadedFiles++;
      } catch (err) {
        if (err instanceof NotLoggedInError || err?.name === 'AbortError') throw err;
        const msg = `${courseName} -> ${task.filename}: ${err.message}`;
        errors.push(msg);
        onLog?.(`Failed: ${msg}`, 'error');
      } finally {
        completedFiles++;
        emitProgress({
          phase: 'downloading',
          course: courseName,
          file: task.filename,
          completedFiles,
          totalFiles: allFiles.length,
          bytesDownloaded
        });
      }
    }
  };

  if (allFiles.length > 0) {
    await Promise.all(
      Array.from({ length: Math.min(workerCount, allFiles.length) }, downloadWorker)
    );
  }

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  if (includeExternalLinks && allExternalLinks.length > 0) {
    await zip.addFile('external_links.txt', formatExternalLinksText(allExternalLinks));
  }

  emitProgress({
    phase: 'building',
    course: '',
    file: 'Finalizing ZIP archive...',
    completedFiles,
    totalFiles: allFiles.length,
    bytesDownloaded
  });

  const zipBlob = zip.build();
  const stamp = new Date()
    .toISOString()
    .replace(/[:.]/g, '-')
    .replace('T', '_')
    .slice(0, 19);

  return {
    zipBlob,
    filename: `FAS_LMS_Coursework_${stamp}.zip`,
    stats: {
      totalCourses: courses.length,
      totalFiles: allFiles.length,
      downloadedFiles,
      skippedCount: skipped.length,
      errorCount: errors.length,
      externalLinksCount: allExternalLinks.length,
      bytesDownloaded,
      zipSize: zipBlob.size
    },
    externalLinks: allExternalLinks,
    skipped,
    errors
  };
}
