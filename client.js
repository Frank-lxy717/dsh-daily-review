/*
 * dsh-daily-review — browser half.
 *
 * Registers one row in `sidebar.panellist` and the matching `main` panel.
 * Every byte of data lives on disk behind the host's loopback routes; this
 * module only renders React and calls those routes with fetch.
 */
window.__ModuleLoader__.load({
  id: 'dsh-daily-review',
  factory: function dailyReviewFactory(require) {
    'use strict';

    let React = null;
    try {
      React = require('react');
    } catch {
      return { inject: [], apply() {} };
    }
    if (React === null || typeof React.createElement !== 'function') {
      return { inject: [], apply() {} };
    }

    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useMemo = React.useMemo;
    const useRef = React.useRef;
    const useCallback = React.useCallback;

    const PANEL_ID = 'daily-review';
    const API = '/api/dsh-daily-review/';
    const MAX_BODY_BYTES_HINT = 200 * 1024;
    const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const MONTH_LABEL = ['', '1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];

    /* ---------------------------------------------------------------- */
    /* panel navigation memory (survives panel switching)                */
    /* ---------------------------------------------------------------- */

    const nav = { view: { kind: 'overview' } };

    /* ---------------------------------------------------------------- */
    /* api                                                              */
    /* ---------------------------------------------------------------- */

    async function api(action, options) {
      const settings = options || {};
      const response = await fetch(API + action, {
        method: settings.method || 'GET',
        headers: settings.body === undefined ? undefined : { 'content-type': 'application/json' },
        body: settings.body === undefined ? undefined : JSON.stringify(settings.body),
      });
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        const message = payload !== null && typeof payload.error === 'string' ? payload.error : '请求失败（' + response.status + '）';
        const error = new Error(message);
        error.code = payload !== null && typeof payload.code === 'string' ? payload.code : 'http-error';
        throw error;
      }
      return payload;
    }

    const post = (action, body) => api(action, { method: 'POST', body: body || {} });
    const get = (action, params) => {
      const search = new URLSearchParams();
      for (const key of Object.keys(params || {})) {
        const value = params[key];
        if (value === undefined || value === null || value === '') continue;
        search.set(key, String(value));
      }
      const query = search.toString();
      return api(action + (query === '' ? '' : '?' + query));
    };

    /** Send one picked / dropped / pasted file as raw bytes; the host stores it under <archive>/.assets/<date>/ and returns its relative path. */
    async function uploadAsset(file, name, date) {
      const params = new URLSearchParams();
      params.set('name', name);
      params.set('date', date);
      const response = await fetch(API + 'assets/upload?' + params.toString(), {
        method: 'POST',
        headers: { 'content-type': file.type || 'application/octet-stream' },
        body: file,
      });
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok || payload === null || payload.ok !== true) {
        const message = payload !== null && typeof payload.error === 'string' ? payload.error : '导入失败（' + response.status + '）';
        const error = new Error(message);
        error.code = payload !== null && typeof payload.code === 'string' ? payload.code : 'upload-failed';
        throw error;
      }
      return payload;
    }

    /* ---------------------------------------------------------------- */
    /* local media in entries (images / audio / video, local links)     */
    /* ---------------------------------------------------------------- */

    const IMAGE_EXT = /\.(png|jpe?g|jfif|gif|webp|bmp|svg|avif|ico)$/i;
    const AUDIO_EXT = /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|weba)$/i;
    const VIDEO_EXT = /\.(mp4|m4v|webm|mov)$/i;

    /** Strip markdown's optional angle brackets around a destination. */
    function cleanDest(raw) {
      let dest = String(raw || '').trim();
      if (dest.startsWith('<') && dest.endsWith('>')) dest = dest.slice(1, -1).trim();
      return dest;
    }

    /** `local` paths go through the host (absolute, file://, or relative to the entry's folder); everything else is a normal URL. */
    function destKind(dest) {
      if (/^file:/i.test(dest)) return 'local';
      if (/^[a-zA-Z]:[\\/]/.test(dest)) return 'local';
      if (dest.startsWith('\\\\') || dest.startsWith('/')) return 'local';
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dest)) return 'external';
      return 'local';
    }

    function extOf(dest) {
      const match = /\.([a-zA-Z0-9]+)(?:[?#].*)?$/.exec(dest);
      return match === null ? '' : '.' + match[1].toLowerCase();
    }

    /** Document kinds shown as attachment cards: badge text, colour tone and the type label under the file name. */
    const ATTACHMENT_KINDS = [
      { tone: 'word', badge: 'W', label: 'Word 文档', exts: ['doc', 'docx', 'docm', 'dot', 'dotx', 'dotm', 'wps', 'rtf', 'odt'] },
      { tone: 'excel', badge: 'X', label: 'Excel 表格', exts: ['xls', 'xlsx', 'xlsm', 'xlsb', 'xlt', 'xltx', 'et', 'ett', 'ods', 'csv', 'tsv'] },
      { tone: 'ppt', badge: 'P', label: 'PPT 演示文稿', exts: ['ppt', 'pptx', 'pptm', 'pps', 'ppsx', 'dps', 'dpt', 'odp'] },
      { tone: 'pdf', badge: 'PDF', label: 'PDF 文档', exts: ['pdf'] },
      { tone: 'text', badge: 'T', label: '文本文件', exts: ['txt', 'md', 'markdown', 'log', 'json', 'xml', 'yaml', 'yml', 'ini', 'toml', 'html', 'htm'] },
      { tone: 'archive', badge: 'ZIP', label: '压缩包', exts: ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'] },
    ];

    /** Display name of a local file: its last path segment, URL-decoded when possible. */
    function fileNameOf(dest, fallback) {
      let value = String(dest || '').split(/[?#]/)[0];
      if (/^file:/i.test(value)) {
        try {
          value = decodeURIComponent(new URL(value).pathname);
        } catch {
          /* keep the raw value */
        }
      }
      const parts = value.split(/[\\/]+/).filter(part => part !== '');
      let name = parts.length > 0 ? parts[parts.length - 1] : '';
      if (name !== '') {
        try {
          const decoded = decodeURIComponent(name);
          if (decoded !== name) name = decoded;
        } catch {
          /* not percent-encoded */
        }
      }
      if (name === '' || name === '.' || name === '..') return fallback || String(dest || '').trim();
      return name;
    }

    /** Pick the badge, colour tone and type label for a local attachment. */
    function attachmentInfo(dest, label) {
      const ext = extOf(dest).replace(/^\./, '');
      const kind = ATTACHMENT_KINDS.find(item => item.exts.includes(ext));
      const name = fileNameOf(dest, label);
      if (kind !== undefined) return { name, tone: kind.tone, badge: kind.badge, label: kind.label, small: kind.badge.length > 1 };
      const badge = ext === '' ? 'FILE' : ext.slice(0, 4).toUpperCase();
      return { name, tone: 'file', badge, label: ext === '' ? '文件' : ext.toUpperCase() + ' 文件', small: badge.length > 1 };
    }

    /** Local files that are not playable media are documents → show them as attachment cards. */
    function isAttachmentDest(dest) {
      const ext = extOf(dest);
      return ext !== '' && !IMAGE_EXT.test(ext) && !AUDIO_EXT.test(ext) && !VIDEO_EXT.test(ext);
    }

    /** Loopback media URL served by the host half. */
    function mediaUrl(dest, ctx) {
      const params = new URLSearchParams();
      params.set('path', dest);
      if (ctx && ctx.folder) params.set('folder', ctx.folder);
      return API + 'media?' + params.toString();
    }

    /** Ask the host to open a local file with the system default program. */
    async function openLocal(dest, ctx) {
      try {
        await post('open', { path: dest, folder: ctx && ctx.folder ? ctx.folder : undefined });
      } catch (error) {
        const message = error && typeof error.message === 'string' ? error.message : '未知错误';
        if (typeof window.alert === 'function') window.alert('打不开这个文件：' + message);
      }
    }

    function localLink(key, label, dest, ctx) {
      return h('a', {
        key,
        href: '#',
        title: '用本机程序打开：' + dest,
        className: 'dr-link dr-localLink',
        onClick: (event) => {
          if (event && typeof event.preventDefault === 'function') event.preventDefault();
          openLocal(dest, ctx);
        },
      }, label);
    }

    /** A whole-card clickable local attachment: type badge, file name, type label and an "open" hint. */
    function attachmentCard(key, dest, label, ctx) {
      const info = attachmentInfo(dest, label);
      return h('a', {
        key,
        href: '#',
        title: '用本机程序打开：' + dest,
        className: 'dr-fileCard',
        onClick: (event) => {
          if (event && typeof event.preventDefault === 'function') event.preventDefault();
          openLocal(dest, ctx);
        },
      },
        h('span', { className: 'dr-fileIcon dr-fileIcon-' + info.tone + (info.small ? ' dr-fileIconSmall' : ''), 'aria-hidden': 'true' }, info.badge),
        h('span', { className: 'dr-fileMain' },
          h('span', { className: 'dr-fileName' }, info.name),
          h('span', { className: 'dr-fileMeta' }, info.label),
        ),
        h('span', { className: 'dr-fileAction' }, '打开 ↗'),
      );
    }

    /** m:ss (or h:mm:ss past an hour); non-finite / negative values read as 0:00. */
    function formatTime(seconds) {
      const total = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const secs = total % 60;
      if (hours > 0) return hours + ':' + String(minutes).padStart(2, '0') + ':' + String(secs).padStart(2, '0');
      return minutes + ':' + String(secs).padStart(2, '0');
    }

    /** Rounded audio card: round play button, file name, seekable progress bar and times. */
    function AudioPlayer(props) {
      const src = props.src;
      const title = props.title || '';
      const audioRef = useRef(null);
      const [playing, setPlaying] = useState(false);
      const [duration, setDuration] = useState(0);
      const [current, setCurrent] = useState(0);
      const [error, setError] = useState('');

      useEffect(() => {
        const el = audioRef.current;
        if (el === null) return undefined;
        setPlaying(false);
        setCurrent(0);
        setDuration(0);
        setError('');
        const syncDuration = () => {
          setDuration(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : 0);
        };
        const syncTime = () => {
          if (Number.isFinite(el.currentTime)) setCurrent(el.currentTime);
        };
        const onPlay = () => {
          setPlaying(true);
          setError('');
        };
        const onPause = () => setPlaying(false);
        const onEnded = () => {
          setPlaying(false);
          setCurrent(0);
        };
        const onError = () => {
          setPlaying(false);
          setError('这个音频播放不了，可能格式不支持或文件已移动。');
        };
        el.addEventListener('loadedmetadata', syncDuration);
        el.addEventListener('durationchange', syncDuration);
        el.addEventListener('timeupdate', syncTime);
        el.addEventListener('play', onPlay);
        el.addEventListener('pause', onPause);
        el.addEventListener('ended', onEnded);
        el.addEventListener('error', onError);
        if (el.readyState >= 1) syncDuration();
        return () => {
          el.removeEventListener('loadedmetadata', syncDuration);
          el.removeEventListener('durationchange', syncDuration);
          el.removeEventListener('timeupdate', syncTime);
          el.removeEventListener('play', onPlay);
          el.removeEventListener('pause', onPause);
          el.removeEventListener('ended', onEnded);
          el.removeEventListener('error', onError);
          el.pause();
        };
      }, [src]);

      const togglePlay = async () => {
        const el = audioRef.current;
        if (el === null) return;
        if (el.paused) {
          if (el.ended) {
            try {
              el.currentTime = 0;
            } catch {
              /* ignore */
            }
            setCurrent(0);
          }
          try {
            await el.play();
          } catch {
            setError('这个音频播放不了，可能格式不支持或文件已移动。');
          }
        } else {
          el.pause();
        }
      };

      const seek = (event) => {
        const el = audioRef.current;
        const next = Number(event && event.target ? event.target.value : 0);
        if (!Number.isFinite(next)) return;
        if (el !== null) {
          try {
            el.currentTime = next;
          } catch {
            /* ignore */
          }
        }
        setCurrent(next);
      };

      const safeDuration = duration > 0 ? duration : 0;
      const ratio = safeDuration > 0 ? Math.max(0, Math.min(1, current / safeDuration)) : 0;
      const progress = (ratio * 100).toFixed(2) + '%';
      return h('div', { className: 'dr-audioCard' + (playing ? ' dr-audioPlaying' : '') + (error !== '' ? ' dr-audioFailed' : '') },
        h('audio', { ref: audioRef, src: src, preload: 'metadata', className: 'dr-audioSource' }),
        h('button', {
          type: 'button',
          className: 'dr-audioBtn',
          title: playing ? '暂停' : '播放',
          'aria-label': playing ? '暂停' : '播放',
          onClick: togglePlay,
        }, playing
          ? h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true' }, h('path', { d: 'M4 2.5h3v11H4zM9 2.5h3v11H9z' }))
          : h('svg', { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': 'true' }, h('path', { d: 'M4.5 2.4v11.2L13 8 4.5 2.4z' }))),
        h('div', { className: 'dr-audioBody' },
          h('div', { className: 'dr-audioHead' },
            h('span', { className: 'dr-audioName', title: title }, title),
            h('span', { className: 'dr-audioTime' }, formatTime(current) + ' / ' + formatTime(safeDuration)),
          ),
          h('input', {
            type: 'range',
            className: 'dr-audioRange',
            min: 0,
            max: safeDuration > 0 ? safeDuration : 1,
            step: 0.01,
            value: safeDuration > 0 ? Math.min(current, safeDuration) : 0,
            disabled: safeDuration <= 0,
            'aria-label': '播放进度',
            style: { '--dr-audio-progress': progress },
            onChange: seek,
          }),
          error !== '' ? h('span', { className: 'dr-audioError' }, error) : null,
        ),
      );
    }

    /** Full-screen image viewer: Esc / backdrop closes, ← → switch when the entry has more than one image, click or 1:1 toggles actual size. */
    function ImageLightbox(props) {
      const images = Array.isArray(props.images) ? props.images : [];
      const total = images.length;
      const [index, setIndex] = useState(Math.max(0, Math.min(total - 1, props.index || 0)));
      const [actual, setActual] = useState(false);
      const current = images[index] || { src: '', alt: '' };

      const step = (delta) => {
        if (total <= 1) return;
        setActual(false);
        setIndex(previous => (previous + delta + total) % total);
      };

      useEffect(() => {
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            props.onClose();
          } else if (event.key === 'ArrowLeft') {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            step(-1);
          } else if (event.key === 'ArrowRight') {
            if (typeof event.preventDefault === 'function') event.preventDefault();
            step(1);
          }
        };
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
      }, [total, props.onClose]);

      return h('div', {
        className: 'dr-lightbox',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': '图片预览',
        onClick: props.onClose,
      },
        h('div', { className: 'dr-lightboxTop', onClick: event => event.stopPropagation() },
          h('span', { className: 'dr-lightboxCount' }, total > 0 ? (index + 1) + ' / ' + total : ''),
          h('span', { className: 'dr-lightboxSpacer' }),
          h('button', {
            type: 'button',
            className: 'dr-lightboxBtn',
            title: actual ? '适应窗口' : '原始大小（也可以直接点图片切换）',
            onClick: () => setActual(!actual),
          }, actual ? '适应窗口' : '1:1'),
          h('button', {
            type: 'button',
            className: 'dr-lightboxBtn',
            title: '关闭（Esc）',
            'aria-label': '关闭预览',
            onClick: props.onClose,
          }, '×'),
        ),
        total > 1 ? h('button', {
          type: 'button',
          className: 'dr-lightboxNav dr-lightboxPrev',
          title: '上一张（←）',
          'aria-label': '上一张',
          onClick: event => { event.stopPropagation(); step(-1); },
        }, '‹') : null,
        h('div', {
          className: 'dr-lightboxStage' + (actual ? ' dr-lightboxStageActual' : ''),
          onClick: event => event.stopPropagation(),
        },
          h('img', {
            src: current.src,
            alt: current.alt || '',
            className: 'dr-lightboxImg' + (actual ? ' dr-lightboxImgActual' : ''),
            draggable: false,
            title: actual ? '点击适应窗口' : '点击看原始大小',
            onClick: () => setActual(!actual),
          }),
        ),
        total > 1 ? h('button', {
          type: 'button',
          className: 'dr-lightboxNav dr-lightboxNext',
          title: '下一张（→）',
          'aria-label': '下一张',
          onClick: event => { event.stopPropagation(); step(1); },
        }, '›') : null,
        current.alt ? h('div', { className: 'dr-lightboxCaption', onClick: event => event.stopPropagation() }, current.alt) : null,
      );
    }

    /* ---------------------------------------------------------------- */
    /* editor helpers: asset references                                 */
    /* ---------------------------------------------------------------- */

    /** Name used for a pasted screenshot / clipboard image; the host adds -2, -3 on collisions. */
    function pastedFileName(file) {
      const now = new Date();
      const stamp = now.getFullYear() + pad2(now.getMonth() + 1) + pad2(now.getDate()) + '-' + pad2(now.getHours()) + pad2(now.getMinutes()) + pad2(now.getSeconds());
      const mime = String((file && file.type) || '').toLowerCase();
      const byMime = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp', 'image/svg+xml': 'svg', 'image/avif': 'avif' };
      let ext = byMime[mime] || '';
      if (ext === '') {
        const match = /\.([a-zA-Z0-9]{1,8})$/.exec(String((file && file.name) || ''));
        ext = match === null ? 'bin' : match[1].toLowerCase();
      }
      return '粘贴-' + stamp + '.' + ext;
    }

    /** Markdown inserted for an imported file: media embeds (![]), everything else becomes an attachment card ([]). */
    function markdownForAsset(saved) {
      const name = String(saved && saved.name ? saved.name : '文件');
      const label = name.replace(/[\[\]\r\n]/g, ' ').trim() || '文件';
      const ext = extOf(name);
      const isMedia = IMAGE_EXT.test(ext) || AUDIO_EXT.test(ext) || VIDEO_EXT.test(ext);
      return (isMedia ? '![' : '[') + label + '](<' + String(saved && saved.path ? saved.path : '') + '>)';
    }

    /** Split `![alt](dest)` / `[label](dest)` into parts. */
    function parseBracketToken(token) {
      const image = token.startsWith('!');
      const body = image ? token.slice(1) : token;
      const close = body.indexOf('](');
      if (close < 0 || !body.endsWith(')')) return null;
      return { image, label: body.slice(1, close), dest: cleanDest(body.slice(close + 2, -1)) };
    }

    /* ---------------------------------------------------------------- */
    /* formatting helpers                                               */
    /* ---------------------------------------------------------------- */

    function pad2(value) {
      return String(value).padStart(2, '0');
    }

    function todayKey() {
      const now = new Date();
      return now.getFullYear() + '-' + pad2(now.getMonth() + 1) + '-' + pad2(now.getDate());
    }

    function parseDateKey(key) {
      const parts = String(key || '').split('-').map(Number);
      if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return null;
      return new Date(parts[0], parts[1] - 1, parts[2]);
    }

    function weekdayOf(key) {
      const date = parseDateKey(key);
      return date === null ? '' : WEEKDAYS[date.getDay()];
    }

    function groupTitle(key) {
      const date = parseDateKey(key);
      if (date === null) return String(key);
      return (date.getMonth() + 1) + '月' + date.getDate() + '日 · ' + WEEKDAYS[date.getDay()];
    }

    function timeOf(stamp) {
      const text = String(stamp || '');
      const match = /T(\d{2}):(\d{2})/.exec(text);
      return match === null ? '' : match[1] + ':' + match[2];
    }
    function shiftDateKey(key, delta) {
      const date = parseDateKey(key);
      if (date === null) return key;
      date.setDate(date.getDate() + delta);
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate());
    }
    function openTasksOf(body) {
      const out = [];
      for (const line of String(body || '').replace(/\r\n/g, '\n').split('\n')) {
        const match = /^\s*[-*]\s+\[ \]\s+(.+)$/.exec(line);
        if (match !== null) out.push(match[1].trim());
      }
      return out;
    }
    function appendTasksToBody(body, tasks) {
      const lines = String(body || '').replace(/\r\n/g, '\n').split('\n');
      const existing = new Set();
      for (const line of lines) {
        const match = /^\s*[-*]\s+\[[ xX]\]\s+(.+)$/.exec(line);
        if (match !== null) existing.add(match[1].trim().replace(/\s+/g, ' '));
      }
      const fresh = [];
      for (const task of tasks) {
        const norm = task.trim().replace(/\s+/g, ' ');
        if (norm !== '' && !existing.has(norm)) { existing.add(norm); fresh.push('- [ ] ' + task.trim()); }
      }
      if (fresh.length === 0) return { body: String(body || '').replace(/\n*$/, '\n'), added: 0 };
      let heading = -1;
      for (let index = 0; index < lines.length; index += 1) if (/^##[ ]+待办[ ]*$/.test(lines[index])) { heading = index; break; }
      if (heading < 0) {
        while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
        if (lines.length > 0) lines.push('');
        lines.push('## 待办', '', ...fresh);
      } else {
        let end = lines.length;
        for (let index = heading + 1; index < lines.length; index += 1) if (/^##[ ]+/.test(lines[index])) { end = index; break; }
        const content = lines.slice(heading + 1, end);
        while (content.length > 0 && content[content.length - 1].trim() === '') content.pop();
        const replacement = content.length > 0 ? content.concat(['', ...fresh]) : ['', ...fresh];
        lines.splice(heading + 1, end - heading - 1, ...replacement);
      }
      return { body: lines.join('\n').replace(/\n*$/, '\n'), added: fresh.length };
    }

    function relativeLabel(key) {
      const today = todayKey();
      if (key === today) return '今天';
      const yesterday = parseDateKey(today);
      if (yesterday !== null) {
        yesterday.setDate(yesterday.getDate() - 1);
        if (key === yesterday.getFullYear() + '-' + pad2(yesterday.getMonth() + 1) + '-' + pad2(yesterday.getDate())) return '昨天';
      }
      return '';
    }

    function escapeRegExp(text) {
      return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function splitBody(text) {
      const source = String(text || '').replace(/\r\n/g, '\n');
      const lines = source.split('\n');
      const preface = [];
      const blocks = [];
      let current = null;
      for (const line of lines) {
        const match = /^##[ ]+(.+?)[ ]*$/.exec(line);
        if (match !== null) {
          current = { name: match[1].trim(), content: '' , buffer: [] };
          blocks.push(current);
          continue;
        }
        if (current === null) preface.push(line);
        else current.buffer.push(line);
      }
      for (const block of blocks) {
        block.content = block.buffer.join('\n');
        delete block.buffer;
      }
      return { preface: preface.join('\n'), blocks };
    }

    function joinBody(parts) {
      const chunks = [];
      const preface = String(parts.preface || '').replace(/^\n+/, '').replace(/\n+$/, '');
      if (preface.trim() !== '') chunks.push(preface);
      for (const block of parts.blocks) {
        const content = String(block.content || '').replace(/^\n+/, '').replace(/\n+$/, '');
        chunks.push('## ' + block.name + (content === '' ? '' : '\n\n' + content));
      }
      return chunks.length === 0 ? '' : chunks.join('\n\n') + '\n';
    }

    function skeletonOf(sections) {
      const names = (sections || []).map(section => (typeof section === 'string' ? section : section.name)).filter(Boolean);
      if (names.length === 0) return '';
      return names.map(name => '## ' + name + '\n\n').join('').replace(/\n+$/, '\n');
    }

    function hasRealContent(text) {
      const source = String(text || '');
      const withoutHeadings = source.replace(/^##[ ]+.*$/gm, '').replace(/\s+/g, '');
      return withoutHeadings !== '';
    }

    function caretAfterFirstSection(text) {
      const match = /^##[ ]+.*\n+/.exec(String(text || ''));
      if (match === null) return String(text || '').length;
      return match[0].length;
    }

    /** Rebuild a complete .md document (frontmatter + body) for export. */
    function buildEntryMarkdown(entry) {
      const sections = Array.isArray(entry.sections) ? entry.sections : [];
      const lines = ['---', 'date: ' + entry.date, 'title: ' + (entry.title || ''), 'folder: ' + entry.folder];
      if (sections.length === 0) lines.push('sections: []');
      else {
        lines.push('sections:');
        for (const section of sections) lines.push('  - ' + section);
      }
      if (typeof entry.summary === 'string' && entry.summary.trim() !== '') {
        lines.push('summary: ' + JSON.stringify(entry.summary.trim()), 'summary_source: ' + (entry.summarySource === 'user' ? 'user' : entry.summarySource === 'local' ? 'local' : 'ai'));
        if (typeof entry.summaryUpdated === 'string' && entry.summaryUpdated !== '') lines.push('summary_updated: ' + JSON.stringify(entry.summaryUpdated));
      }
      lines.push('created: ' + (entry.created || ''), 'updated: ' + (entry.updated || ''), '---', '');
      return lines.join('\n') + (entry.body || '');
    }

    const TAG_BOUNDARY_SOURCE = '^|[\\s，。；：、！？（）()【】「」『』《》“”‘’"\'·—>]';
    function tagsFromBody(body) {
      const source = String(body || '').replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]*`/g, ' ');
      const re = new RegExp('(' + TAG_BOUNDARY_SOURCE + ')@([\\p{L}\\p{N}_-]{1,24})', 'gu');
      const out = [];
      let match;
      while ((match = re.exec(source)) !== null) {
        const tag = match[2];
        if (tag && !out.includes(tag)) out.push(tag);
      }
      return out;
    }
    function summaryLabelOf(entry) {
      if (!entry) return 'AI 摘要';
      if (entry.summarySource === 'user') return '我的摘要';
      if (entry.summarySource === 'local') return '自动摘要';
      return 'AI 摘要';
    }
    function summaryTextOf(entry) {
      if (!entry) return '';
      if (entry.summaryPending) return 'AI 正在整理摘要…';
      if (typeof entry.summary === 'string' && entry.summary.trim() !== '') return entry.summary;
      return '';
    }

    /** Save a text file through the browser; returns false when unsupported. */
    function downloadText(fileName, text) {
      try {
        const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = fileName;
        anchor.rel = 'noopener';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        return true;
      } catch {
        return false;
      }
    }

    /* ---------------------------------------------------------------- */
    /* markdown renderer (small, dependency free)                        */
    /* ---------------------------------------------------------------- */

    /** Create an inline image and register it in the entry's image list so the reader can open a lightbox. */
    function imageNode(key, src, alt, ctx) {
      let index = -1;
      if (ctx && Array.isArray(ctx.images)) {
        index = ctx.images.length;
        ctx.images.push({ src: src, alt: alt || '' });
      }
      const zoomable = index >= 0 && typeof ctx.onImageOpen === 'function';
      const props = { key, src: src, alt: alt || '', className: 'dr-img' + (zoomable ? ' dr-imgZoomable' : ''), loading: 'lazy' };
      if (zoomable) {
        props.title = '点击看大图';
        props.onClick = () => ctx.onImageOpen(index);
      }
      return h('img', props);
    }

    function renderInline(text, keyPrefix, ctx) {
      const nodes = [];
      let plainSeq = 0;
      const pushPlain = value => {
        const source = String(value || '');
        if (source === '') return;
        if (!ctx || typeof ctx.onSearchTag !== 'function') { nodes.push(source); return; }
        const re = new RegExp('(' + TAG_BOUNDARY_SOURCE + ')@([\\p{L}\\p{N}_-]{1,24})', 'gu');
        let cursor = 0;
        let match;
        while ((match = re.exec(source)) !== null) {
          const at = match.index + match[1].length;
          if (at > cursor) nodes.push(source.slice(cursor, at));
          const tag = match[2];
          const key = keyPrefix + '-tag-' + (plainSeq++);
          nodes.push(h('button', { key, type: 'button', className: 'dr-tag', title: '按这个话题搜索', onClick: () => ctx.onSearchTag(tag) }, '@' + tag));
          cursor = at + tag.length + 1;
        }
        if (cursor < source.length) nodes.push(source.slice(cursor));
      };
      const pattern = /(!\[[^\]]*\]\(<[^>]+>\)|!\[[^\]]*\]\([^)]+\)|\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*\n]+\*|_[^_\n]+_|\[[^\]]+\]\(<[^>]+>\)|\[[^\]]+\]\([^)]+\)|https?:\/\/[^\s)]+)/g;
      let cursor = 0;
      let index = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) {
        if (match.index > cursor) pushPlain(text.slice(cursor, match.index));
        const token = match[0];
        const key = keyPrefix + '-' + index++;
        if (token.startsWith('![')) {
          const image = parseBracketToken(token);
          if (image === null) {
            nodes.push(token);
          } else if (destKind(image.dest) === 'external') {
            nodes.push(imageNode(key, image.dest, image.label, ctx));
          } else {
            const ext = extOf(image.dest);
            if (AUDIO_EXT.test(ext)) {
              nodes.push(h(AudioPlayer, { key, src: mediaUrl(image.dest, ctx), title: fileNameOf(image.dest, image.label) }));
            } else if (VIDEO_EXT.test(ext)) {
              nodes.push(h('video', { key, controls: true, preload: 'metadata', className: 'dr-video', src: mediaUrl(image.dest, ctx) }));
            } else if (IMAGE_EXT.test(ext)) {
              nodes.push(imageNode(key, mediaUrl(image.dest, ctx), image.label, ctx));
            } else {
              nodes.push(attachmentCard(key, image.dest, image.label, ctx));
            }
          }
        } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
          nodes.push(h('strong', { key }, renderInline(token.slice(2, -2), key + '-s', ctx)));
        } else if (token.startsWith('__') && token.endsWith('__') && token.length > 4) {
          nodes.push(h('strong', { key }, renderInline(token.slice(2, -2), key + '-s', ctx)));
        } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
          nodes.push(h('code', { key, className: 'dr-code' }, token.slice(1, -1)));
        } else if (token.startsWith('*') && token.endsWith('*') && token.length > 2) {
          nodes.push(h('em', { key }, renderInline(token.slice(1, -1), key + '-e', ctx)));
        } else if (token.startsWith('_') && token.endsWith('_') && token.length > 2) {
          nodes.push(h('em', { key }, renderInline(token.slice(1, -1), key + '-e', ctx)));
        } else if (token.startsWith('[')) {
          const link = parseBracketToken(token);
          if (link === null) {
            nodes.push(token);
          } else if (destKind(link.dest) === 'local') {
            nodes.push(isAttachmentDest(link.dest) ? attachmentCard(key, link.dest, link.label, ctx) : localLink(key, link.label, link.dest, ctx));
          } else {
            nodes.push(h('a', { key, href: link.dest, target: '_blank', rel: 'noreferrer noopener', className: 'dr-link' }, link.label));
          }
        } else if (token.startsWith('http')) {
          nodes.push(h('a', { key, href: token, target: '_blank', rel: 'noreferrer noopener', className: 'dr-link' }, token));
        } else pushPlain(token);
        cursor = match.index + token.length;
      }
      if (cursor < text.length) pushPlain(text.slice(cursor));
      return nodes;
    }

    function renderMarkdown(source, ctx) {
      const lines = String(source || '').replace(/\r\n/g, '\n').split('\n');
      const out = [];
      let index = 0;
      let listBuffer = [];
      let listOrdered = false;
      let listSeq = 0;

      const flushList = () => {
        if (listBuffer.length === 0) return;
        const items = listBuffer.map((item, position) =>
          h('li', { key: 'li-' + index + '-' + position }, renderInline(item, 'li-' + index + '-' + position, ctx)));
        out.push(h(listOrdered ? 'ol' : 'ul', { key: 'list-' + (listSeq++), className: 'dr-list' }, items));
        listBuffer = [];
      };

      while (index < lines.length) {
        const line = lines[index];
        const trimmed = line.trim();

        if (/^```/.test(trimmed)) {
          flushList();
          const codeLines = [];
          index += 1;
          while (index < lines.length && !/^```/.test(lines[index].trim())) {
            codeLines.push(lines[index]);
            index += 1;
          }
          if (index < lines.length) index += 1;
          out.push(h('pre', { key: 'pre-' + index, className: 'dr-pre' }, h('code', null, codeLines.join('\n'))));
          continue;
        }

        if (trimmed === '') {
          flushList();
          index += 1;
          continue;
        }

        if (/^(---|\*\*\*|___)$/.test(trimmed)) {
          flushList();
          out.push(h('hr', { key: 'hr-' + index, className: 'dr-hr' }));
          index += 1;
          continue;
        }

        const heading = /^(#{1,6})[ ]+(.*)$/.exec(trimmed);
        if (heading !== null) {
          flushList();
          const level = Math.min(6, heading[1].length);
          const size = level <= 2 ? 'dr-h2' : level === 3 ? 'dr-h3' : 'dr-h4';
          out.push(h('div', { key: 'head-' + index, className: 'dr-heading ' + size }, renderInline(heading[2], 'head-' + index, ctx)));
          index += 1;
          continue;
        }

        if (/^>[ ]?/.test(trimmed)) {
          flushList();
          const quoteLines = [];
          while (index < lines.length && /^>[ ]?/.test(lines[index].trim())) {
            quoteLines.push(lines[index].trim().replace(/^>[ ]?/, ''));
            index += 1;
          }
          out.push(h('blockquote', { key: 'quote-' + index, className: 'dr-quote' }, renderInline(quoteLines.join(' '), 'quote-' + index, ctx)));
          continue;
        }

        const task = /^[-+*][ ]+\[([ xX])\][ ]+(.*)$/.exec(trimmed);
        if (task !== null) {
          flushList();
          const done = task[1].toLowerCase() === 'x';
          const lineNumber = index;
          out.push(h('div', { key: 'task-' + lineNumber, className: 'dr-taskRow' + (done ? ' dr-taskDone' : '') },
            h('input', {
              type: 'checkbox',
              className: 'dr-taskBox',
              checked: done,
              readOnly: !(ctx && typeof ctx.onToggleTask === 'function'),
              onChange: ctx && typeof ctx.onToggleTask === 'function' ? () => ctx.onToggleTask(lineNumber) : undefined,
            }),
            h('span', { className: 'dr-taskText' }, renderInline(task[2], 'task-' + lineNumber, ctx))));
          index += 1;
          continue;
        }

        const ordered = /^\d+\.[ ]+(.*)$/.exec(trimmed);
        if (ordered !== null) {
          if (listBuffer.length > 0 && !listOrdered) flushList();
          listOrdered = true;
          listBuffer.push(ordered[1]);
          index += 1;
          continue;
        }

        const bullet = /^[-+*][ ]+(.*)$/.exec(trimmed);
        if (bullet !== null) {
          if (listBuffer.length > 0 && listOrdered) flushList();
          listOrdered = false;
          listBuffer.push(bullet[1]);
          index += 1;
          continue;
        }

        flushList();
        out.push(h('p', { key: 'p-' + index, className: 'dr-para' }, renderInline(line, 'p-' + index, ctx)));
        index += 1;
      }
      flushList();
      return out;
    }

    /* ---------------------------------------------------------------- */
    /* styles                                                           */
    /* ---------------------------------------------------------------- */

    const CSS = `
.dr-panel {
  position: relative;
  height: 100%;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 1.6;
  overflow: hidden;
}
.dr-scroll { flex: 1; min-height: 0; overflow-y: auto; overflow-x: hidden; }
.dr-page { max-width: 980px; margin: 0 auto; padding: 32px; box-sizing: border-box; }
.dr-pageWide { max-width: 1180px; }

.dr-topbar {
  display: flex; align-items: center; gap: 12px;
  padding: 20px 32px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-l1);
  flex: none;
}
.dr-topbarMain { display: flex; align-items: center; gap: 10px; min-width: 0; }
.dr-title { font-size: 17px; font-weight: 600; margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dr-sub { color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.dr-spacer { flex: 1; }

.dr-btn {
  appearance: none; box-sizing: border-box;
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  height: 34px; padding: 0 14px;
  border-radius: 12px; border: 1px solid var(--dsw-alias-border-l2);
  background: transparent; color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 13.5px; cursor: pointer;
  transition: background 150ms ease, border-color 150ms ease, color 150ms ease;
  white-space: nowrap;
}
.dr-btn:hover { background: var(--dsw-alias-bg-layer-2); }
.dr-btn:disabled { opacity: .45; cursor: not-allowed; }
.dr-btnPrimary {
  background: var(--dsw-alias-brand-primary);
  border-color: var(--dsw-alias-brand-primary);
  color: #fff;
}
.dr-btnPrimary:hover { filter: brightness(1.05); background: var(--dsw-alias-brand-primary); }
.dr-btnQuiet { border-color: transparent; padding: 0 10px; height: 30px; }
.dr-btnQuiet:hover { background: var(--dsw-alias-bg-layer-2); }
.dr-btnDanger { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.dr-btnDanger:hover { background: var(--dsw-alias-bg-layer-2); }

.dr-iconBtn {
  appearance: none; border: 1px solid transparent; background: transparent; cursor: pointer;
  width: 32px; height: 32px; border-radius: 12px; color: var(--dsw-alias-label-secondary);
  display: inline-flex; align-items: center; justify-content: center;
  transition: background 150ms ease, color 150ms ease;
}
.dr-iconBtn:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }

.dr-grid {
  display: grid; gap: 16px;
  grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
}
.dr-card {
  position: relative; box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 16px;
  background: var(--dsw-alias-bg-layer-1);
  padding: 20px;
  cursor: pointer;
  transition: border-color 150ms ease, background 150ms ease, transform 150ms ease;
  text-align: left; color: inherit; font: inherit;
  display: flex; flex-direction: column; gap: 10px; min-height: 128px;
}
.dr-card:hover { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); }
.dr-cardDragging { opacity: .5; }
.dr-cardDropTarget { border-color: var(--dsw-alias-brand-primary); }
.dr-cardHead { display: flex; align-items: center; gap: 9px; min-width: 0; }
.dr-dot { width: 9px; height: 9px; border-radius: 50%; flex: none; }
.dr-cardName { font-size: 15px; font-weight: 600; letter-spacing: .01em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dr-cardMeta { display: flex; flex-direction: column; gap: 4px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; }
.dr-cardFooter { display: flex; align-items: center; gap: 10px; color: var(--dsw-alias-label-secondary); font-size: 12px; margin-top: auto; }
.dr-cardMenu {
  position: absolute; top: 10px; right: 10px;
  opacity: .55; transition: opacity 150ms ease;
}
.dr-card:hover .dr-cardMenu, .dr-cardMenuOpen, .dr-cardMenu:focus-within { opacity: 1; }

.dr-menu {
  position: absolute; right: 0; top: 36px; z-index: 40; min-width: 148px;
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px; padding: 6px;
}
.dr-menuItem {
  appearance: none; width: 100%; text-align: left; background: transparent; border: 0;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; cursor: pointer;
  padding: 8px 10px; border-radius: 8px; transition: background 150ms ease;
}
.dr-menuItem:hover { background: var(--dsw-alias-bg-layer-2); }
.dr-menuItemDanger { color: var(--dsw-alias-state-error-primary); }

.dr-empty {
  display: flex; flex-direction: column; align-items: center; gap: 14px;
  padding: 64px 24px; color: var(--dsw-alias-label-secondary); text-align: center;
}
.dr-emptyText { font-size: 14px; }

.dr-group { margin-bottom: 24px; }
.dr-groupHead {
  display: flex; align-items: baseline; gap: 8px;
  padding: 6px 2px 10px;
}
.dr-groupTitle { font-size: 13.5px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dr-groupHint { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dr-groupFlash { animation: drFlash 1.5s ease forwards; }
@keyframes drFlash {
  0% { background: var(--dsw-alias-bg-layer-2); }
  100% { background: transparent; }
}

.dr-entry {
  display: flex; flex-direction: column; gap: 6px;
  width: 100%; text-align: left; font: inherit; color: inherit;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 12px; padding: 14px 16px; margin-bottom: 12px;
  background: var(--dsw-alias-bg-layer-1); cursor: pointer;
  transition: border-color 150ms ease, background 150ms ease;
}
.dr-entry:hover { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); }
.dr-entryTop { display: flex; align-items: center; gap: 8px; min-width: 0; }
.dr-entryTitle { font-size: 14.5px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dr-entryTime { color: var(--dsw-alias-label-secondary); font-size: 12px; flex: none; }
.dr-entryBody { color: var(--dsw-alias-label-secondary); font-size: 13px; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; }
.dr-badge {
  font-size: 11px; padding: 1px 7px; border-radius: 999px;
  border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary);
}
.dr-badgeWarn { color: var(--dsw-alias-state-warn-primary); border-color: var(--dsw-alias-state-warn-primary); }

.dr-reader { max-width: 68ch; }
.dr-readerHead { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-bottom: 6px; }
.dr-readerTitle { font-size: 20px; font-weight: 650; margin: 0; }
.dr-readerMeta { color: var(--dsw-alias-label-secondary); font-size: 12.5px; display: flex; gap: 10px; flex-wrap: wrap; }
.dr-readerBody { font-size: 15px; line-height: 1.75; margin-top: 22px; }
.dr-heading { font-weight: 600; margin: 24px 0 10px; color: var(--dsw-alias-label-primary); }
.dr-h2 { font-size: 18px; }
.dr-h3 { font-size: 15.5px; }
.dr-h4 { font-size: 14.5px; }
.dr-para { margin: 0 0 12px; }
.dr-list { margin: 0 0 14px; padding-left: 22px; }
.dr-list li { margin: 3px 0; }
.dr-quote {
  margin: 0 0 14px; padding: 2px 0 2px 14px;
  border-left: 2px solid var(--dsw-alias-border-l2);
  color: var(--dsw-alias-label-secondary);
}
.dr-hr { border: 0; border-top: 1px solid var(--dsw-alias-border-l1); margin: 20px 0; }
.dr-code {
  font-family: ui-monospace, SFMono-Regular, "Cascadia Mono", Consolas, monospace;
  font-size: 12.5px; padding: 1px 5px; border-radius: 6px;
  background: var(--dsw-alias-bg-layer-2);
}
.dr-pre {
  margin: 0 0 14px; padding: 12px 14px; border-radius: 12px;
  background: var(--dsw-alias-bg-layer-2); overflow-x: auto;
  font-family: ui-monospace, SFMono-Regular, "Cascadia Mono", Consolas, monospace;
  font-size: 12.5px; line-height: 1.6;
}
.dr-link { color: var(--dsw-alias-brand-primary); text-decoration: none; }
.dr-link:hover { text-decoration: underline; }
.dr-localLink { cursor: pointer; }
.dr-img { display: block; max-width: 100%; height: auto; margin: 6px 0 14px; border-radius: 12px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.dr-audioSource { display: none; }
.dr-audioCard {
  display: flex; align-items: center; gap: 12px;
  box-sizing: border-box; width: 100%; max-width: 520px;
  margin: 6px 0 14px; padding: 12px 16px 12px 14px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 14px;
  background: var(--dsw-alias-bg-layer-1);
  transition: border-color 150ms ease, background 150ms ease;
}
.dr-audioCard:hover { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); }
.dr-audioBtn {
  appearance: none; flex: none; width: 38px; height: 38px; padding: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: 999px; cursor: pointer;
  background: var(--dsw-alias-brand-primary); color: #fff;
  transition: transform 120ms ease, filter 150ms ease;
}
.dr-audioBtn:hover { filter: brightness(1.06); }
.dr-audioBtn:active { transform: scale(.96); }
.dr-audioBtn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dr-audioBtn svg { display: block; }
.dr-audioBody { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 6px; }
.dr-audioHead { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.dr-audioName { flex: 1 1 auto; min-width: 0; font-size: 13.5px; font-weight: 600; line-height: 1.4; color: var(--dsw-alias-label-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dr-audioTime { flex: none; font-size: 12px; line-height: 1.4; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; white-space: nowrap; }
.dr-audioRange { -webkit-appearance: none; appearance: none; display: block; width: 100%; height: 14px; margin: 0; padding: 0; border: 0; background: transparent; outline: none; cursor: pointer; }
.dr-audioRange::-webkit-slider-runnable-track { height: 4px; border-radius: 999px; background: linear-gradient(to right, var(--dsw-alias-brand-primary) 0%, var(--dsw-alias-brand-primary) var(--dr-audio-progress, 0%), var(--dsw-alias-border-l2) var(--dr-audio-progress, 0%), var(--dsw-alias-border-l2) 100%); }
.dr-audioRange::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 12px; height: 12px; margin-top: -4px; border-radius: 50%; border: 0; background: var(--dsw-alias-brand-primary); box-shadow: 0 0 0 2px var(--dsw-alias-bg-layer-1); cursor: pointer; }
.dr-audioRange:hover::-webkit-slider-thumb { transform: scale(1.12); }
.dr-audioRange::-moz-range-track { height: 4px; border-radius: 999px; background: var(--dsw-alias-border-l2); }
.dr-audioRange::-moz-range-progress { height: 4px; border-radius: 999px; background: var(--dsw-alias-brand-primary); }
.dr-audioRange::-moz-range-thumb { width: 12px; height: 12px; border-radius: 50%; border: 0; background: var(--dsw-alias-brand-primary); cursor: pointer; }
.dr-audioRange:disabled { cursor: default; opacity: .55; }
.dr-audioRange:focus-visible::-webkit-slider-thumb { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dr-audioError { font-size: 12px; line-height: 1.4; color: var(--dsw-alias-state-error-primary, #c53030); }
.dr-video { display: block; max-width: 100%; max-height: 70vh; margin: 6px 0 14px; border-radius: 12px; background: #000; }
.dr-fileCard {
  display: inline-flex; align-items: center; gap: 12px;
  box-sizing: border-box; width: 100%; max-width: 420px;
  margin: 4px 0 10px; padding: 10px 14px 10px 12px;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary);
  text-decoration: none; vertical-align: middle; cursor: pointer;
  transition: border-color 150ms ease, background 150ms ease;
}
.dr-fileCard:hover { border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); text-decoration: none; }
.dr-fileCard:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.dr-fileIcon {
  flex: none; width: 36px; height: 36px; border-radius: 9px;
  display: inline-flex; align-items: center; justify-content: center;
  color: #fff; font-family: ui-sans-serif, system-ui, "Segoe UI", sans-serif;
  font-size: 15px; font-weight: 700; letter-spacing: .02em; line-height: 1;
}
.dr-fileIconSmall { font-size: 10px; letter-spacing: .01em; }
.dr-fileIcon-word { background: #2b5ea7; }
.dr-fileIcon-excel { background: #217346; }
.dr-fileIcon-ppt { background: #c2411f; }
.dr-fileIcon-pdf { background: #b8322a; }
.dr-fileIcon-text { background: #5b6b7a; }
.dr-fileIcon-archive { background: #8a6d3b; }
.dr-fileIcon-file { background: #6b7280; }
.dr-fileMain { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.dr-fileName { font-size: 14px; font-weight: 600; line-height: 1.4; color: var(--dsw-alias-label-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dr-fileMeta { font-size: 12px; line-height: 1.35; color: var(--dsw-alias-label-secondary); }
.dr-fileAction { flex: none; margin-left: 4px; font-size: 12.5px; font-weight: 500; color: var(--dsw-alias-brand-primary); white-space: nowrap; }
.dr-fileCard:hover .dr-fileAction { text-decoration: underline; }
.dr-imgZoomable { cursor: zoom-in; transition: filter 150ms ease, box-shadow 150ms ease; }
.dr-imgZoomable:hover { filter: brightness(.97); box-shadow: 0 6px 22px rgba(0, 0, 0, .14); }

.dr-lightbox { position: fixed; inset: 0; z-index: 300; box-sizing: border-box; display: flex; flex-direction: column; padding: 16px 20px 14px; background: rgba(14, 16, 22, .9); backdrop-filter: blur(10px); color: #fff; }
.dr-lightboxTop { flex: none; display: flex; align-items: center; gap: 8px; height: 38px; }
.dr-lightboxCount { font-size: 13px; color: rgba(255, 255, 255, .82); font-variant-numeric: tabular-nums; letter-spacing: .02em; }
.dr-lightboxSpacer { flex: 1; }
.dr-lightboxBtn { appearance: none; box-sizing: border-box; height: 32px; min-width: 32px; padding: 0 12px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid rgba(255, 255, 255, .24); border-radius: 10px; background: rgba(255, 255, 255, .08); color: #fff; font: inherit; font-size: 12.5px; line-height: 1; cursor: pointer; transition: background 150ms ease; }
.dr-lightboxBtn:hover { background: rgba(255, 255, 255, .18); }
.dr-lightboxBtn:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
.dr-lightboxNav { position: absolute; top: 50%; transform: translateY(-50%); z-index: 2; width: 42px; height: 64px; padding: 0; display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: 14px; background: rgba(0, 0, 0, .38); color: #fff; font-size: 34px; line-height: 1; cursor: pointer; transition: background 150ms ease; }
.dr-lightboxNav:hover { background: rgba(0, 0, 0, .62); }
.dr-lightboxNav:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
.dr-lightboxPrev { left: 12px; }
.dr-lightboxNext { right: 12px; }
.dr-lightboxStage { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; overflow: hidden; padding: 8px 56px 4px; box-sizing: border-box; overscroll-behavior: contain; }
.dr-lightboxStageActual { overflow: auto; }
.dr-lightboxImg { flex: none; display: block; margin: auto; max-width: 100%; max-height: 100%; width: auto; height: auto; object-fit: contain; border-radius: 8px; box-shadow: 0 18px 60px rgba(0, 0, 0, .45); cursor: zoom-in; user-select: none; }
.dr-lightboxImgActual { max-width: none; max-height: none; cursor: zoom-out; }
.dr-lightboxCaption { flex: none; text-align: center; font-size: 12.5px; line-height: 1.5; color: rgba(255, 255, 255, .78); padding-top: 8px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

.dr-textareaDrag { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, transparent); }

.dr-editor { display: flex; flex-direction: column; gap: 20px; max-width: 900px; }
.dr-field { display: flex; flex-direction: column; gap: 7px; }
.dr-label { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dr-input, .dr-textarea, .dr-select {
  box-sizing: border-box; width: 100%;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 12px; color: var(--dsw-alias-label-primary);
  font: inherit; font-size: 13.5px; padding: 9px 12px;
  transition: border-color 150ms ease;
}
.dr-input:focus, .dr-textarea:focus, .dr-select:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }
.dr-textarea {
  min-height: 340px; resize: vertical; line-height: 1.7;
  font-family: ui-monospace, SFMono-Regular, "Cascadia Mono", Consolas, monospace;
  font-size: 13px;
}
.dr-row { display: flex; gap: 12px; flex-wrap: wrap; }
.dr-row > .dr-field { flex: 1 1 180px; }

.dr-chips { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.dr-chip {
  display: inline-flex; align-items: center; gap: 6px;
  border: 1px solid var(--dsw-alias-border-l2);
  border-radius: 999px; padding: 4px 6px 4px 12px;
  background: var(--dsw-alias-bg-layer-1);
  font-size: 12.5px; color: var(--dsw-alias-label-primary);
  transition: border-color 150ms ease, background 150ms ease;
  cursor: grab;
}
.dr-chip:hover { border-color: var(--dsw-alias-brand-primary); }
.dr-chipDragging { opacity: .45; }
.dr-chipDrop { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); }
.dr-chipName { max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.dr-chipX {
  appearance: none; border: 0; background: transparent; cursor: pointer;
  color: var(--dsw-alias-label-secondary); width: 20px; height: 20px; border-radius: 999px;
  display: inline-flex; align-items: center; justify-content: center; font-size: 13px;
}
.dr-chipX:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-state-error-primary); }
.dr-chipInput {
  border: 1px solid var(--dsw-alias-brand-primary); border-radius: 999px;
  background: var(--dsw-alias-bg-layer-1); color: inherit; font: inherit; font-size: 12.5px;
  padding: 3px 10px; width: 140px;
}
.dr-toolsRow { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }

.dr-modalBackdrop {
  position: fixed; inset: 0; z-index: 200;
  background: color-mix(in srgb, var(--dsw-alias-bg-base) 55%, transparent);
  display: flex; align-items: center; justify-content: center; padding: 24px;
}
.dr-modal {
  box-sizing: border-box; width: min(560px, 100%); max-height: 86vh; overflow-y: auto;
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 16px; padding: 24px;
  display: flex; flex-direction: column; gap: 18px;
}
.dr-modalWide { width: min(900px, 100%); }
.dr-modalTitle { font-size: 16px; font-weight: 650; margin: 0; }
.dr-modalActions { display: flex; justify-content: flex-end; gap: 10px; }
.dr-modalHint { color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 1.65; white-space: pre-line; }

.dr-palette { display: flex; flex-wrap: wrap; gap: 10px; }
.dr-color {
  width: 26px; height: 26px; border-radius: 999px; border: 2px solid transparent; cursor: pointer;
  transition: transform 150ms ease, border-color 150ms ease; padding: 0;
}
.dr-colorActive { border-color: var(--dsw-alias-label-primary); transform: scale(1.06); }

.dr-similarity { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; align-items: start; }
.dr-preview {
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; padding: 12px 14px;
  background: var(--dsw-alias-bg-layer-1);
  font-family: ui-monospace, SFMono-Regular, "Cascadia Mono", Consolas, monospace;
  font-size: 12px; line-height: 1.7; white-space: pre-wrap; color: var(--dsw-alias-label-secondary);
  max-height: 240px; overflow-y: auto; margin: 0;
}

.dr-calendar { position: relative; }
.dr-calPopover {
  position: absolute; right: 0; top: 40px; z-index: 60; width: 268px;
  background: var(--dsw-alias-bg-overlay);
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: 16px; padding: 14px;
}
.dr-calHead { display: flex; align-items: center; justify-content: space-between; margin-bottom: 8px; }
.dr-calTitle { font-size: 13px; font-weight: 600; }
.dr-calGrid { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; }
.dr-calCell {
  position: relative; aspect-ratio: 1 / 1; border: 0; background: transparent; cursor: pointer;
  border-radius: 8px; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px;
  display: flex; align-items: center; justify-content: center;
  transition: background 150ms ease;
}
.dr-calCell:hover { background: var(--dsw-alias-bg-layer-2); }
.dr-calMuted { color: var(--dsw-alias-label-secondary); opacity: .45; }
.dr-calToday { border: 1px solid var(--dsw-alias-brand-primary); }
.dr-calSelected { background: var(--dsw-alias-bg-layer-2); font-weight: 600; }
.dr-calDot {
  position: absolute; bottom: 3px; left: 50%; transform: translateX(-50%);
  width: 3px; height: 3px; border-radius: 50%; background: var(--dsw-alias-brand-primary);
}
.dr-calDow { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; margin-bottom: 4px; }
.dr-calDowCell { text-align: center; font-size: 11px; color: var(--dsw-alias-label-secondary); }

.dr-searchWrap { position: relative; flex: 0 1 260px; min-width: 120px; }
.dr-searchInput {
  box-sizing: border-box; width: 100%; height: 34px; padding: 0 12px;
  background: var(--dsw-alias-bg-layer-1);
  border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px;
  color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px;
}
.dr-searchInput:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }
.dr-searchScope { display: inline-flex; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; overflow: hidden; }
.dr-scopeBtn {
  appearance: none; border: 0; background: transparent; color: var(--dsw-alias-label-secondary);
  font: inherit; font-size: 12px; padding: 6px 10px; cursor: pointer;
}
.dr-scopeBtnActive { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }

.dr-hit {
  width: 100%; text-align: left; font: inherit; color: inherit; cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1); padding: 12px 14px; margin-bottom: 10px;
}
.dr-hit:hover { background: var(--dsw-alias-bg-layer-2); }
.dr-hitHead { display: flex; gap: 8px; align-items: center; font-size: 12.5px; color: var(--dsw-alias-label-secondary); margin-bottom: 5px; }
.dr-hitSnippet { font-size: 13px; line-height: 1.65; }
.dr-mark { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 22%, transparent); border-radius: 3px; padding: 0 1px; color: var(--dsw-alias-label-primary); }

.dr-notice {
  display: flex; align-items: center; gap: 10px;
  border: 1px solid var(--dsw-alias-border-l1);
  background: var(--dsw-alias-bg-layer-1);
  border-radius: 12px; padding: 10px 14px; margin-bottom: 20px;
  font-size: 12.5px; color: var(--dsw-alias-label-secondary);
}
.dr-noticeText { flex: 1; }
.dr-error {
  border: 1px solid var(--dsw-alias-state-error-primary);
  color: var(--dsw-alias-state-error-primary);
  border-radius: 12px; padding: 10px 14px; margin-bottom: 16px; font-size: 13px;
}
.dr-loading { color: var(--dsw-alias-label-secondary); font-size: 13px; padding: 32px 0; text-align: center; }
.dr-hstack { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.dr-vstack { display: flex; flex-direction: column; gap: 12px; }

/* ---------- 1.6：固定回顾卡片、摘要、话题与精简编辑器 ---------- */
.dr-builtinBadge { flex: none; display: inline-flex; align-items: center; height: 19px; padding: 0 6px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); font-size: 10.5px; font-weight: 500; line-height: 1; }
.dr-tag { appearance: none; display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; border: 1px solid transparent; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); color: var(--dsw-alias-brand-primary); font: inherit; font-size: 12px; line-height: 1.6; font-weight: 500; white-space: nowrap; cursor: pointer; vertical-align: 1px; }
.dr-tag:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 17%, transparent); }
.dr-tagStatic { cursor: default; }

.dr-summaryCard { margin-top: 16px; padding: 11px 14px 12px; border-radius: 12px; border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, var(--dsw-alias-bg-layer-1)); }
.dr-summaryCard.dr-summaryPending { border-color: var(--dsw-alias-border-l1); background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 50%, var(--dsw-alias-bg-layer-1)); }
.dr-summaryCard.dr-summaryManual { border-color: var(--dsw-alias-border-l1); background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 55%, var(--dsw-alias-bg-layer-1)); }
.dr-summaryHead { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 26px; }
.dr-summaryLabel { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 650; color: var(--dsw-alias-brand-primary); }
.dr-summaryManual .dr-summaryLabel, .dr-summaryPending .dr-summaryLabel { color: var(--dsw-alias-label-secondary); }
.dr-summaryText { margin-top: 3px; font-size: 14.5px; line-height: 1.72; overflow-wrap: anywhere; }
.dr-summaryPending .dr-summaryText { color: var(--dsw-alias-label-secondary); }
.dr-summaryEditBtn { height: 26px; padding: 0 8px; border-radius: 9px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); display: inline-flex; align-items: center; gap: 4px; font: inherit; font-size: 12px; cursor: pointer; }
.dr-summaryEditBtn:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }

.dr-entrySummary { display: flex; align-items: flex-start; gap: 8px; padding: 7px 10px 8px; border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5.5%, transparent); font-size: 13.3px; line-height: 1.68; color: var(--dsw-alias-label-primary); }
.dr-entrySummaryLabel { flex: none; display: inline-flex; align-items: center; gap: 3px; padding-top: 1px; color: var(--dsw-alias-brand-primary); font-size: 11px; font-weight: 650; white-space: nowrap; }
.dr-entrySummaryText { min-width: 0; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.dr-entrySummary.dr-entrySummaryManual { background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 62%, transparent); }
.dr-entrySummary.dr-entrySummaryManual .dr-entrySummaryLabel, .dr-entrySummary.dr-entrySummaryPending .dr-entrySummaryLabel { color: var(--dsw-alias-label-secondary); }
.dr-entrySummary.dr-entrySummaryPending { background: color-mix(in srgb, var(--dsw-alias-label-secondary) 8%, transparent); }
.dr-entrySummary.dr-entrySummaryPending .dr-entrySummaryText { color: var(--dsw-alias-label-secondary); }
.dr-entryTags { display: flex; gap: 5px; flex-wrap: wrap; margin-left: auto; justify-content: flex-end; }

.dr-taskRow { display: flex; align-items: flex-start; gap: 10px; margin: 5px 0; padding: 7px 10px; border-radius: 10px; }
.dr-taskRow:hover { background: color-mix(in srgb, var(--dsw-alias-bg-layer-2) 60%, transparent); }
.dr-taskBox { appearance: none; -webkit-appearance: none; width: 18px; height: 18px; margin: 3px 0 0; flex: none; border: 1.5px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-layer-1); position: relative; cursor: pointer; }
.dr-taskBox:checked { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.dr-taskBox:checked::after { content: ''; position: absolute; left: 5px; top: 1.5px; width: 5px; height: 9px; border: solid #fff; border-width: 0 2px 2px 0; transform: rotate(45deg); }
.dr-taskText { font-size: 15px; line-height: 1.7; }
.dr-taskDone .dr-taskText { color: var(--dsw-alias-label-secondary); text-decoration: line-through; text-decoration-color: color-mix(in srgb, var(--dsw-alias-label-secondary) 55%, transparent); }
.dr-readerTools { display: flex; align-items: center; gap: 8px; margin-top: 14px; padding: 8px 10px; border-radius: 11px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 14%, transparent); color: var(--dsw-alias-label-secondary); font-size: 12.5px; }

/* fixed bottom review card on overview */
.dr-reviewDock { flex: none; padding: 10px 32px 14px; border-top: 1px solid var(--dsw-alias-border-l1); background: color-mix(in srgb, var(--dsw-alias-bg-base) 86%, var(--dsw-alias-bg-layer-1)); }
.dr-reviewInner { max-width: 916px; margin: 0 auto; }
.dr-reviewCard { display: flex; align-items: center; gap: 18px; padding: 13px 14px 13px 18px; border-radius: 16px; border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, var(--dsw-alias-border-l1)); background: var(--dsw-alias-bg-layer-1); }
.dr-reviewMain { flex: 1; min-width: 0; }
.dr-reviewKicker { display: flex; align-items: center; gap: 7px; font-size: 11.5px; color: var(--dsw-alias-label-secondary); line-height: 1.4; }
.dr-reviewKicker .dr-reviewLabel { color: var(--dsw-alias-brand-primary); font-weight: 650; display: inline-flex; align-items: center; gap: 4px; }
.dr-reviewDivider { width: 1px; height: 10px; background: var(--dsw-alias-border-l2); }
.dr-reviewSrc { display: inline-flex; align-items: center; gap: 5px; }
.dr-reviewTitleRow { display: flex; align-items: center; gap: 7px; margin-top: 3px; min-width: 0; }
.dr-reviewTitle { font-size: 14px; font-weight: 650; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dr-reviewSummary { margin: 3px 0 0; color: var(--dsw-alias-label-secondary); font-size: 13.3px; line-height: 1.62; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
.dr-reviewActions { flex: none; display: flex; align-items: center; gap: 3px; }
.dr-reviewBtn { appearance: none; border: 0; background: transparent; display: inline-flex; align-items: center; gap: 5px; height: 30px; padding: 0 9px; border-radius: 10px; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12.5px; white-space: nowrap; cursor: pointer; }
.dr-reviewBtn:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.dr-reviewBtn:disabled { opacity: .55; cursor: default; }
.dr-reviewOpen { color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); padding: 0 11px; font-weight: 550; margin-left: 4px; }

/* folder search panel + topic line */
.dr-searchPanel { background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 16px; padding: 12px 14px 10px; margin-bottom: 18px; }
.dr-searchRowNew { display: flex; align-items: center; gap: 10px; }
.dr-searchField { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; height: 40px; padding: 0 11px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 11px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); }
.dr-searchField:focus-within { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 65%, var(--dsw-alias-border-l1)); background: var(--dsw-alias-bg-layer-1); box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); }
.dr-searchFieldInput { flex: 1; min-width: 0; height: 100%; border: 0; outline: 0; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 13.8px; }
.dr-searchFieldInput::placeholder { color: color-mix(in srgb, var(--dsw-alias-label-secondary) 75%, transparent); }
.dr-searchClear { appearance: none; border: 0; background: transparent; width: 24px; height: 24px; border-radius: 50%; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dr-searchClear:hover { background: var(--dsw-alias-bg-layer-2); }
.dr-scopeNew { display: inline-flex; flex: none; padding: 3px; gap: 1px; border-radius: 11px; background: var(--dsw-alias-bg-layer-2); }
.dr-scopeNewBtn { appearance: none; border: 0; background: transparent; height: 28px; padding: 0 11px; border-radius: 8px; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12.5px; white-space: nowrap; cursor: pointer; }
.dr-scopeNewBtn.dr-scopeOn { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-weight: 600; }
.dr-tagLine { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 9px; min-height: 26px; padding: 0 2px; }
.dr-tagLineLabel { font-size: 11.5px; color: var(--dsw-alias-label-secondary); margin-right: 2px; }
.dr-tagLine .dr-tag { height: 24px; padding: 0 8px; }
.dr-tagLineCount { opacity: .62; font-weight: 400; margin-left: 2px; }
.dr-tagLineSpacer { flex: 1; min-width: 4px; }
.dr-aiBtn { appearance: none; height: 28px; padding: 0 10px; border-radius: 9px; display: inline-flex; align-items: center; gap: 5px; font: inherit; font-size: 12.5px; font-weight: 550; color: var(--dsw-alias-brand-primary); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); border: 1px solid color-mix(in srgb, var(--dsw-alias-brand-primary) 24%, transparent); white-space: nowrap; cursor: pointer; }
.dr-aiBtn:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 17%, transparent); }
.dr-resultInfo { color: var(--dsw-alias-label-secondary); font-size: 12.5px; margin: 2px 2px 13px; }
.dr-resultInfo strong { color: var(--dsw-alias-label-primary); }
.dr-hitFolder { display: inline-flex; align-items: center; gap: 5px; }
.dr-hitTitle { font-size: 14.5px; font-weight: 650; color: var(--dsw-alias-label-primary); margin-bottom: 3px; }
.dr-hitTags { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
.dr-hit { background: var(--dsw-alias-bg-layer-1); }
.dr-hit:hover { background: var(--dsw-alias-bg-layer-2); }

/* compact editor */
.dr-editor.dr-editorCompact { max-width: 900px; gap: 0; }
.dr-editorCard { position: relative; display: flex; flex-direction: column; min-height: calc(100vh - 150px); background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l1); border-radius: 16px; }
.dr-editorMeta { display: flex; align-items: center; gap: 12px; padding: 18px 20px 12px 22px; flex: none; }
.dr-dateInput { height: 32px; width: 132px; flex: none; padding: 0 9px; border-radius: 10px; border: 1px solid transparent; background: var(--dsw-alias-bg-layer-2); font: inherit; font-size: 12.5px; color: var(--dsw-alias-label-secondary); outline: none; }
.dr-dateInput:focus { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-label-primary); }
.dr-titleInput { flex: 1; min-width: 0; height: 38px; border: 0; outline: 0; background: transparent; padding: 0; font: inherit; font-size: 21px; font-weight: 650; letter-spacing: -.015em; color: var(--dsw-alias-label-primary); }
.dr-titleInput::placeholder { color: color-mix(in srgb, var(--dsw-alias-label-secondary) 70%, transparent); }
.dr-editorToolbar { display: flex; align-items: center; gap: 2px; flex-wrap: wrap; padding: 7px 12px; min-height: 47px; border-top: 1px solid var(--dsw-alias-border-l1); border-bottom: 1px solid var(--dsw-alias-border-l1); background: color-mix(in srgb, var(--dsw-alias-bg-base) 40%, var(--dsw-alias-bg-layer-1)); flex: none; }
.dr-toolBtn { appearance: none; display: inline-flex; align-items: center; gap: 5px; height: 31px; padding: 0 9px; border-radius: 9px; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12.5px; white-space: nowrap; border: 1px solid transparent; background: transparent; cursor: pointer; }
.dr-toolBtn:hover { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-border-l1); }
.dr-toolSep { width: 1px; height: 18px; background: var(--dsw-alias-border-l1); margin: 0 6px; flex: none; }
.dr-editorCount { margin-left: auto; padding: 0 4px 0 8px; color: var(--dsw-alias-label-secondary); font-size: 12px; white-space: nowrap; }
.dr-sectionToggle { appearance: none; height: 30px; padding: 0 9px; border-radius: 9px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); display: inline-flex; align-items: center; gap: 6px; font: inherit; font-size: 12.5px; color: var(--dsw-alias-label-primary); white-space: nowrap; margin-left: 6px; cursor: pointer; }
.dr-sectionToggle:hover, .dr-sectionToggle.dr-on { border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 30%, var(--dsw-alias-border-l1)); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 8%, transparent); color: var(--dsw-alias-brand-primary); }
.dr-editorArea { flex: 1; width: 100%; min-height: 380px; border: 0; outline: 0; resize: none; background: transparent; color: var(--dsw-alias-label-primary); padding: 18px 24px 24px; font-family: ui-monospace, SFMono-Regular, "Cascadia Mono", Consolas, monospace; font-size: 13.5px; line-height: 1.85; tab-size: 2; border-radius: 0 0 16px 16px; box-sizing: border-box; }
.dr-toolPopover { position: absolute; z-index: 70; background: var(--dsw-alias-bg-overlay); border: 1px solid var(--dsw-alias-border-l1); border-radius: 14px; box-shadow: 0 18px 50px rgba(32, 36, 58, .14); padding: 14px; }
.dr-sectionPop { right: 16px; top: 100px; width: 440px; max-width: calc(100% - 32px); }
.dr-topicPop { left: 50%; top: 100px; transform: translateX(-50%); width: 336px; max-width: calc(100% - 32px); }
.dr-popTitle { font-size: 13.5px; font-weight: 650; margin-bottom: 10px; display: flex; align-items: center; gap: 6px; }
.dr-sectionList { display: flex; flex-direction: column; gap: 6px; max-height: 270px; overflow-y: auto; }
.dr-secRow { display: flex; align-items: center; gap: 7px; }
.dr-dragHandle { color: var(--dsw-alias-label-secondary); width: 18px; text-align: center; cursor: grab; flex: none; user-select: none; }
.dr-secInput, .dr-secAddInput, .dr-topicSearch { height: 32px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-layer-1); padding: 0 10px; font: inherit; font-size: 13px; color: var(--dsw-alias-label-primary); outline: 0; }
.dr-secInput { flex: 1; min-width: 0; }
.dr-secInput:focus, .dr-secAddInput:focus, .dr-topicSearch:focus { border-color: var(--dsw-alias-brand-primary); }
.dr-secRemove { appearance: none; border: 0; background: transparent; width: 28px; height: 28px; border-radius: 8px; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.dr-secRemove:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-state-error-primary); }
.dr-addSectionRow { display: flex; gap: 7px; margin-top: 9px; }
.dr-secAddInput { flex: 1; min-width: 0; }
.dr-popDivider { height: 1px; background: var(--dsw-alias-border-l1); margin: 13px 0 11px; }
.dr-popActions { display: flex; gap: 7px; flex-wrap: wrap; align-items: center; }
.dr-templateSelect { height: 32px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 9px; background: var(--dsw-alias-bg-layer-1); padding: 0 8px; font: inherit; font-size: 12.5px; outline: 0; min-width: 0; flex: 1; max-width: 190px; color: var(--dsw-alias-label-primary); }
.dr-topicSearch { width: 100%; box-sizing: border-box; height: 34px; font-size: 13px; }
.dr-topicSuggest { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 11px; max-height: 190px; overflow-y: auto; }
.dr-topicSuggest .dr-tag { height: 26px; padding: 2px 10px; }
.dr-topicEmpty { color: var(--dsw-alias-label-secondary); font-size: 12px; padding: 6px 1px 0; }

/* dialogs: summary / settings / AI topics */
.dr-modalHead { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
.dr-modalSub { color: var(--dsw-alias-label-secondary); font-size: 12.5px; line-height: 1.65; margin-top: 4px; }
.dr-textarea { width: 100%; box-sizing: border-box; min-height: 122px; resize: vertical; border: 1px solid var(--dsw-alias-border-l2); border-radius: 11px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font: inherit; font-size: 14px; line-height: 1.75; padding: 9px 11px; outline: 0; }
.dr-textarea:focus { border-color: var(--dsw-alias-brand-primary); }
.dr-toggle { width: 40px; height: 24px; border-radius: 999px; background: var(--dsw-alias-border-l2); position: relative; flex: none; border: 0; cursor: pointer; transition: background 170ms ease; }
.dr-toggle::after { content: ''; position: absolute; left: 3px; top: 3px; width: 18px; height: 18px; border-radius: 50%; background: #fff; transition: transform 170ms ease; }
.dr-toggle.dr-on { background: var(--dsw-alias-brand-primary); }
.dr-toggle.dr-on::after { transform: translateX(16px); }
.dr-settingsRow { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 0 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); margin-bottom: 14px; }
.dr-settingsTitle { font-size: 13.5px; font-weight: 600; }
.dr-settingsSub { color: var(--dsw-alias-label-secondary); font-size: 12px; margin-top: 2px; }
.dr-settingsHead { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 9px; }
.dr-linkBtn { appearance: none; border: 0; background: transparent; color: var(--dsw-alias-brand-primary); font: inherit; font-size: 12.5px; padding: 2px 5px; border-radius: 6px; cursor: pointer; }
.dr-linkBtn:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); }
.dr-folderOpts { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; }
.dr-folderOpts.dr-disabled { opacity: .48; pointer-events: none; }
.dr-folderOpt { display: flex; align-items: center; gap: 8px; width: 100%; height: 34px; padding: 0 9px; border-radius: 9px; border: 1px solid transparent; background: transparent; text-align: left; font: inherit; font-size: 13px; color: var(--dsw-alias-label-primary); cursor: pointer; }
.dr-folderOpt:hover { background: var(--dsw-alias-bg-layer-2); }
.dr-folderOpt.dr-selected { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, transparent); }
.dr-optCheck { width: 16px; height: 16px; border-radius: 5px; border: 1.5px solid var(--dsw-alias-border-l2); display: inline-flex; align-items: center; justify-content: center; color: #fff; flex: none; margin-left: auto; }
.dr-folderOpt.dr-selected .dr-optCheck { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.dr-aiProgress { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 38px 0 32px; color: var(--dsw-alias-label-secondary); font-size: 13px; }
.dr-progressBar { width: 200px; height: 4px; border-radius: 99px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
.dr-progressBar span { display: block; height: 100%; background: var(--dsw-alias-brand-primary); transition: width 120ms linear; }
.dr-aiSummaryLine { display: flex; align-items: center; gap: 7px; color: var(--dsw-alias-label-secondary); font-size: 12.5px; margin-bottom: 9px; }
.dr-aiPlan { margin-bottom: 11px; padding: 9px 11px 10px; border-radius: 10px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 5%, transparent); }
.dr-aiPlanTitle { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); margin-bottom: 6px; }
.dr-aiPlanChips { display: flex; flex-wrap: wrap; gap: 5px; }
.dr-aiPlanChips .dr-tag { font-size: 11.5px; padding: 1px 7px; }
.dr-aiList { border-top: 1px solid var(--dsw-alias-border-l1); max-height: 390px; overflow-y: auto; padding-right: 3px; }
.dr-aiItem { display: flex; align-items: flex-start; gap: 10px; padding: 12px 1px 12px 0; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.dr-aiItem.dr-off .dr-aiItemMain { opacity: .45; }
.dr-aiCheck { appearance: none; -webkit-appearance: none; width: 17px; height: 17px; margin: 3px 0 0; flex: none; border-radius: 5px; border: 1.5px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); position: relative; cursor: pointer; }
.dr-aiCheck:checked { background: var(--dsw-alias-brand-primary); border-color: var(--dsw-alias-brand-primary); }
.dr-aiCheck:checked::after { content: ''; position: absolute; left: 4.2px; top: 1px; width: 4.5px; height: 8px; border: solid #fff; border-width: 0 1.8px 1.8px 0; transform: rotate(45deg); }
.dr-aiItemMain { flex: 1; min-width: 0; }
.dr-aiMeta { display: flex; align-items: center; gap: 7px; color: var(--dsw-alias-label-secondary); font-size: 11.5px; flex-wrap: wrap; }
.dr-aiTitle { font-size: 13.8px; font-weight: 600; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dr-aiExcerpt { color: var(--dsw-alias-label-secondary); font-size: 12.2px; line-height: 1.6; margin-top: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dr-aiOldTags { margin-top: 6px; color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.dr-aiTags { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 7px; }
.dr-aiChip { display: inline-flex; align-items: center; gap: 2px; height: 24px; padding: 0 4px 0 8px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); color: var(--dsw-alias-brand-primary); font-size: 12px; }
.dr-aiChipX { appearance: none; border: 0; background: transparent; width: 18px; height: 18px; border-radius: 50%; color: inherit; cursor: pointer; opacity: .65; }
.dr-aiChipX:hover { background: color-mix(in srgb, var(--dsw-alias-brand-primary) 15%, transparent); opacity: 1; }
.dr-aiDone { display: flex; flex-direction: column; align-items: center; text-align: center; padding: 26px 12px 8px; }
.dr-doneIcon { width: 46px; height: 46px; border-radius: 14px; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 10%, transparent); color: var(--dsw-alias-brand-primary); display: flex; align-items: center; justify-content: center; margin-bottom: 13px; font-size: 24px; }
.dr-doneTitle { font-size: 15px; font-weight: 650; }
.dr-doneText { color: var(--dsw-alias-label-secondary); font-size: 12.8px; line-height: 1.65; margin-top: 5px; max-width: 420px; }
.dr-aiTopics { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin-top: 16px; max-width: 520px; }
.dr-vocabGroup { margin-bottom: 14px; }
.dr-vocabChips { display: flex; flex-wrap: wrap; gap: 6px; }
.dr-vocabAdd { display: flex; gap: 8px; align-items: center; margin-top: 16px; padding-top: 14px; border-top: 1px solid var(--dsw-alias-border-l1); }
.dr-vocabAdd .dr-input { flex: 1; min-width: 0; height: 34px; padding: 0 10px; }
.dr-vocabAdd .dr-select { width: 90px; flex: none; height: 34px; padding: 0 8px; }
@media (max-width: 1100px) {
  .dr-reviewDock { padding-left: 24px; padding-right: 24px; }
  .dr-reviewCard { flex-wrap: wrap; gap: 10px 14px; }
  .dr-reviewActions { width: 100%; justify-content: flex-end; border-top: 1px solid var(--dsw-alias-border-l1); padding-top: 8px; }
}
`;

    /* ---------------------------------------------------------------- */
    /* shared bits                                                      */
    /* ---------------------------------------------------------------- */

    function Icon(props) {
      const size = props !== null && typeof props.size === 'number' ? props.size : 16;
      return h(
        'svg',
        {
          'data-dsh-panel-entry': PANEL_ID,
          viewBox: '0 0 16 16',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: '1.3',
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
        },
        h('path', { key: 'book', d: 'M3.2 2.4h7.1a1.6 1.6 0 0 1 1.6 1.6v9.6H4.8a1.6 1.6 0 0 0-1.6 1.6z' }),
        h('path', { key: 'spine', d: 'M3.2 13.2V2.4' }),
        h('path', { key: 'l1', d: 'M5.6 5.4h4.4M5.6 8h4.4M5.6 10.6h2.6' }),
      );
    }

    function EmptyState(props) {
      return h(
        'div',
        { className: 'dr-empty' },
        h(
          'svg',
          { viewBox: '0 0 96 72', width: '88', height: '66', fill: 'none', stroke: 'currentColor', strokeWidth: '1.4', strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
          h('path', { key: 'a', d: 'M22 14h36a6 6 0 0 1 6 6v40H28a6 6 0 0 0-6 6z' }),
          h('path', { key: 'b', d: 'M22 60V14' }),
          h('path', { key: 'c', d: 'M32 26h24M32 34h24M32 42h14' }),
          h('path', { key: 'd', d: 'M70 40l4 4 8-9', strokeDasharray: '0' }),
        ),
        h('div', { className: 'dr-emptyText' }, props.text || '这里还没有记录，写第一条？'),
        props.action || null,
      );
    }

    function Modal(props) {
      useEffect(() => {
        function onKey(event) {
          if (event.key === 'Escape') props.onClose();
        }
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, [props.onClose]);
      return h(
        'div',
        {
          className: 'dr-modalBackdrop',
          onMouseDown: event => {
            if (event.target === event.currentTarget) props.onClose();
          },
        },
        h('div', { className: 'dr-modal' + (props.wide === true ? ' dr-modalWide' : ''), role: 'dialog', 'aria-modal': 'true' }, props.children),
      );
    }

    function colorDot(color) {
      return h('span', { className: 'dr-dot', style: { background: color } });
    }

    function highlightSnippet(text, query) {
      const source = String(text || '');
      const words = String(query || '').trim().split(/\s+/).filter(word => word !== '' && !word.startsWith('@'));
      if (words.length === 0) return source;
      const pattern = words.slice().sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
      const lowered = new Set(words.map(word => word.toLowerCase()));
      const parts = source.split(new RegExp('(' + pattern + ')', 'gi'));
      return parts.map((part, index) =>
        lowered.has(part.toLowerCase())
          ? h('mark', { key: 'm-' + index, className: 'dr-mark' }, part)
          : part);
    }

    /* ---------------------------------------------------------------- */
    /* template editor (folder create / folder template settings)        */
    /* ---------------------------------------------------------------- */

    const PALETTE = ['#6C8EBF', '#B8865B', '#7FA05B', '#A06B9F', '#C97B63', '#5FA3A6', '#8C8C99', '#C2A24A', '#6F8FB8', '#9B7B6B', '#6BA292', '#A8627B'];
    const DEFAULT_SECTIONS = ['今天怎么样', '今天发生了什么', '值得记住的', '明天先做什么', '待办'];

    function TemplateEditor(props) {
      const [sections, setSections] = useState(props.sections);
      const [dragIndex, setDragIndex] = useState(null);
      const [dropIndex, setDropIndex] = useState(null);

      useEffect(() => {
        props.onChange(sections.map(section => section.name).filter(name => name.trim() !== ''));
      }, [sections]);

      function rename(index, name) {
        setSections(current => current.map((section, position) => position === index ? { ...section, name } : section));
      }
      function remove(index) {
        setSections(current => current.length <= 1 ? current : current.filter((_section, position) => position !== index));
      }
      function add() {
        setSections(current => current.concat([{ id: 's' + (Date.now().toString(36)), name: '' }]));
      }
      function move(from, to) {
        if (from === null || to === null || from === to) return;
        setSections(current => {
          const next = current.slice();
          const [moved] = next.splice(from, 1);
          next.splice(to, 0, moved);
          return next;
        });
      }

      const preview = skeletonOf(sections.map(section => section.name.trim() === '' ? '（未命名板块）' : section.name));

      return h(
        'div',
        { className: 'dr-similarity' },
        h(
          'div',
          { className: 'dr-vstack' },
          sections.map((section, index) =>
            h(
              'div',
              {
                key: section.id,
                className: 'dr-hstack',
                draggable: true,
                onDragStart: () => setDragIndex(index),
                onDragOver: event => { event.preventDefault(); setDropIndex(index); },
                onDragEnd: () => { move(dragIndex, dropIndex); setDragIndex(null); setDropIndex(null); },
              },
              h('span', { className: 'dr-sub', style: { width: '18px', flex: 'none', cursor: 'grab' } }, '⋮⋮'),
              h('input', {
                className: 'dr-input',
                value: section.name,
                placeholder: '板块名，例如「今天发生了什么」',
                onChange: event => rename(index, event.target.value),
              }),
              h('button', {
                type: 'button',
                className: 'dr-iconBtn',
                title: '删除这个板块',
                disabled: sections.length <= 1,
                onClick: () => remove(index),
              }, '×'),
            )),
          h(
            'div',
            { className: 'dr-hstack' },
            h('button', { type: 'button', className: 'dr-btn', onClick: add }, '+ 添加板块'),
            h('span', { className: 'dr-sub' }, '至少保留 1 个板块'),
          ),
        ),
        h(
          'div',
          { className: 'dr-vstack' },
          h('div', { className: 'dr-label' }, '实时预览'),
          h('pre', { className: 'dr-preview' }, preview === '' ? '（还没有板块，新建的条目正文会是空的）' : preview),
        ),
      );
    }

    /* ---------------------------------------------------------------- */
    /* folder creation                                                  */
    /* ---------------------------------------------------------------- */

    function CreateFolderModal(props) {
      const [name, setName] = useState('');
      const [color, setColor] = useState(PALETTE[props.nextOrder % PALETTE.length] || PALETTE[0]);
      const [sections, setSections] = useState(DEFAULT_SECTIONS.map((section, index) => ({ id: 's' + index, name: section })));
      const [names, setNames] = useState(DEFAULT_SECTIONS);
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);

      const duplicate = props.existing.some(existing => existing === name.trim());
      const canCreate = name.trim() !== '' && names.length >= 1 && !duplicate && !busy;

      async function submit() {
        if (!canCreate) return;
        setBusy(true);
        setError('');
        try {
          const payload = await post('folders/create', {
            name: name.trim(),
            color,
            sections: names.map((sectionName, index) => ({ id: 's' + index, name: sectionName })),
          });
          props.onCreated(payload.folder);
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
        }
      }

      return h(
        Modal,
        { onClose: props.onClose, wide: true },
        h('h2', { className: 'dr-modalTitle' }, '新建文件夹'),
        h(
          'div',
          { className: 'dr-row' },
          h('div', { className: 'dr-field', style: { flex: '2 1 240px' } },
            h('label', { className: 'dr-label' }, '名称'),
            h('input', {
              className: 'dr-input',
              value: name,
              placeholder: '例如「学习」',
              autoFocus: true,
              onChange: event => setName(event.target.value),
            }),
            duplicate ? h('div', { className: 'dr-sub', style: { color: 'var(--dsw-alias-state-error-primary)' } }, '已经有同名文件夹了') : null,
          ),
          h('div', { className: 'dr-field', style: { flex: '1 1 160px' } },
            h('label', { className: 'dr-label' }, '颜色'),
            h('div', { className: 'dr-palette' },
              PALETTE.map(presetColor =>
                h('button', {
                  key: presetColor,
                  type: 'button',
                  className: 'dr-color' + (presetColor === color ? ' dr-colorActive' : ''),
                  style: { background: presetColor },
                  title: presetColor,
                  onClick: () => setColor(presetColor),
                }))),
          ),
        ),
        h('div', { className: 'dr-field' },
          h('label', { className: 'dr-label' }, '板块模板（新条目的初始骨架）'),
          h(TemplateEditor, { sections, onChange: setNames }),
        ),
        error === '' ? null : h('div', { className: 'dr-error' }, error),
        h(
          'div',
          { className: 'dr-modalActions' },
          h('button', { type: 'button', className: 'dr-btn', onClick: props.onClose }, '取消'),
          h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', disabled: !canCreate, onClick: submit }, busy ? '创建中…' : '创建'),
        ),
      );
    }

    /* ---------------------------------------------------------------- */
    /* folder overview                                                  */
    /* ---------------------------------------------------------------- */

    function FolderCard(props) {
      const [menuOpen, setMenuOpen] = useState(false);
      const [dragOver, setDragOver] = useState(false);
      const ref = useRef(null);

      useEffect(() => {
        if (!menuOpen) return undefined;
        function onDown(event) {
          if (ref.current !== null && ref.current.contains(event.target)) return;
          setMenuOpen(false);
        }
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
      }, [menuOpen]);

      const folder = props.folder;
      const recent = folder.lastDate === '' ? '还没有记录' : '最近 ' + folder.lastDate;

      return h(
        'div',
        {
          ref,
          className: 'dr-card' + (props.dragging ? ' dr-cardDragging' : '') + (dragOver ? ' dr-cardDropTarget' : ''),
          role: 'button',
          tabIndex: 0,
          draggable: true,
          onClick: () => props.onOpen(folder),
          onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') props.onOpen(folder); },
          onDragStart: event => {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', folder.id);
            props.onDragStart(folder.id);
          },
          onDragOver: event => { event.preventDefault(); setDragOver(true); },
          onDragLeave: () => setDragOver(false),
          onDrop: event => {
            event.preventDefault();
            setDragOver(false);
            props.onDrop(folder.id);
          },
          onDragEnd: () => { setDragOver(false); props.onDragEnd(); },
        },
        h(
          'div',
          { className: 'dr-cardHead' },
          colorDot(folder.color),
          h('span', { className: 'dr-cardName' }, folder.name),
          folder.builtin === true ? h('span', { className: 'dr-builtinBadge' }, '内置') : null,
        ),
        h(
          'div',
          { className: 'dr-cardMeta' },
          h('span', null, folder.count + ' 篇'),
          h('span', null, recent),
          h('span', null, '本月写了 ' + folder.monthDays + ' 天'),
        ),
        h('div', { className: 'dr-cardFooter' }, h('span', null, folder.sections.join(' · ') || '（模板没有板块）')),
        h(
          'div',
          { className: 'dr-cardMenu' + (menuOpen ? ' dr-cardMenuOpen' : '') },
          h(
            'button',
            {
              type: 'button',
              className: 'dr-iconBtn',
              title: '文件夹设置',
              onClick: event => { event.stopPropagation(); setMenuOpen(value => !value); },
            },
            '⋯',
          ),
          menuOpen
            ? h(
              'div',
              { className: 'dr-menu', onClick: event => event.stopPropagation() },
              h('button', { type: 'button', className: 'dr-menuItem', onClick: () => { setMenuOpen(false); props.onRename(folder); } }, '改名'),
              h('button', { type: 'button', className: 'dr-menuItem', onClick: () => { setMenuOpen(false); props.onColor(folder); } }, '改颜色'),
              h('button', { type: 'button', className: 'dr-menuItem', onClick: () => { setMenuOpen(false); props.onTemplate(folder); } }, '编辑模板'),
              h('button', { type: 'button', className: 'dr-menuItem', onClick: () => { setMenuOpen(false); props.onExport(folder); } }, '导出全部'),
              h('button', { type: 'button', className: 'dr-menuItem dr-menuItemDanger', onClick: () => { setMenuOpen(false); props.onDelete(folder); } }, '删除'),
            )
            : null,
        ),
      );
    }

    /** The folder's own settings menu, available from inside the folder too. */
    function FolderMenuButton(props) {
      const [open, setOpen] = useState(false);
      const ref = useRef(null);
      useEffect(() => {
        if (!open) return undefined;
        function onDown(event) {
          if (ref.current !== null && ref.current.contains(event.target)) return;
          setOpen(false);
        }
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
      }, [open]);
      const items = [
        ['rename', '改名'],
        ['color', '改颜色'],
        ['template', '编辑模板'],
        ['export', '导出全部'],
        ['delete', '删除'],
      ];
      return h(
        'div',
        {
          ref,
          className: 'dr-cardMenu' + (open ? ' dr-cardMenuOpen' : ''),
          style: { position: 'relative', top: 'auto', right: 'auto', opacity: 1 },
        },
        h('button', {
          type: 'button',
          className: 'dr-iconBtn',
          title: '文件夹设置：改名 / 改颜色 / 编辑模板 / 导出全部 / 删除',
          onClick: () => setOpen(value => !value),
        }, '⋯'),
        open
          ? h('div', { className: 'dr-menu', style: { right: 0, top: '34px' } }, items.map(([kind, label]) =>
            h('button', {
              key: kind,
              type: 'button',
              className: 'dr-menuItem' + (kind === 'delete' ? ' dr-menuItemDanger' : ''),
              onClick: () => {
                setOpen(false);
                props.onAction(kind);
              },
            }, label)))
          : null,
      );
    }

    function ReviewDock(props) {
      const entry = props.entry;
      if (!entry) return null;
      const folder = (props.folders || []).find(item => item.name === entry.folder) || { color: '#8C8C99' };
      const pending = entry.summaryPending === true;
      const text = summaryTextOf(entry) || entry.excerpt || '这篇还没有摘要。';
      const tags = (Array.isArray(entry.tags) ? entry.tags : tagsFromBody(entry.body || '')).slice(0, 2);
      return h(
        'div',
        { className: 'dr-reviewDock' },
        h(
          'div',
          { className: 'dr-reviewInner' },
          h(
            'div',
            { className: 'dr-reviewCard' },
            h(
              'div',
              { className: 'dr-reviewMain' },
              h(
                'div',
                { className: 'dr-reviewKicker' },
                h('span', { className: 'dr-reviewLabel' }, '✦ 今日回看'),
                h('span', { className: 'dr-reviewDivider' }),
                h('span', { className: 'dr-reviewSrc' }, h('span', { className: 'dr-dot', style: { background: folder.color } }), entry.folder),
                h('span', null, '·'),
                h('span', null, entry.date),
              ),
              h(
                'div',
                { className: 'dr-reviewTitleRow' },
                h('span', { className: 'dr-reviewTitle' }, entry.title || groupTitle(entry.date)),
                tags.map(tag => h('span', { key: tag, className: 'dr-tag dr-tagStatic' }, '@' + tag)),
              ),
              h('p', { className: 'dr-reviewSummary' }, text),
            ),
            h(
              'div',
              { className: 'dr-reviewActions' },
              h('button', { type: 'button', className: 'dr-reviewBtn', onClick: props.onNext, disabled: props.loading === true, title: '换一篇' }, '⇄ 换一篇'),
              h('button', { type: 'button', className: 'dr-reviewBtn', onClick: () => props.onEditSummary(entry), disabled: pending, title: '自己改摘要，或让 AI 重写' }, '✎ 修改摘要'),
              h('button', { type: 'button', className: 'dr-reviewBtn dr-reviewOpen', onClick: () => props.onOpen(entry) }, '打开原文 →'),
            ),
          ),
        ),
      );
    }

    function Overview(props) {
      const data = props.data;
      return h(
        React.Fragment,
        null,
        h(
        'div',
        { className: 'dr-scroll' },
        h(
          'div',
          { className: 'dr-page' },
          h(
            'div',
            { className: 'dr-hstack', style: { justifyContent: 'space-between', marginBottom: '24px' } },
            h(
              'div',
              null,
              h('h1', { className: 'dr-title', style: { fontSize: '20px' } }, '日精进'),
              h('div', { className: 'dr-sub', style: { marginTop: '4px' } },
                data === null
                  ? '正在读取存档…'
                  : '共 ' + data.stats.total + ' 篇 · 本月 ' + data.stats.monthEntries + ' 篇 / ' + data.stats.monthDays + ' 天' +
                    (typeof data.stats.streak === 'number' && data.stats.streak > 0 ? ' · 连续 ' + data.stats.streak + ' 天' : '')),
            ),
            h(
              'div',
              { className: 'dr-hstack' },
              h('button', { type: 'button', className: 'dr-btn dr-btnQuiet', onClick: props.onSettings, title: '回顾设置' }, '⚙ 回顾设置'),
              h('button', { type: 'button', className: 'dr-btn', onClick: props.onBackfillSummaries, title: '给还没有 AI 摘要的旧 Markdown 补摘要' }, '✦ 补全旧摘要'),
              h('button', { type: 'button', className: 'dr-btn', onClick: props.onAiTopics }, '✦ 整理话题'),
              h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', onClick: props.onCreate }, '+ 新建文件夹'),
            ),
          ),
          props.error === '' ? null : h('div', { className: 'dr-error' }, props.error),
          props.loading && data === null
            ? h('div', { className: 'dr-loading' }, '正在读取…')
            : data === null
              ? null
              : data.folders.length === 0
                ? h(EmptyState, { text: '还没有文件夹，先建一个？', action: h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', onClick: props.onCreate }, '+ 新建文件夹') })
                : h(
                  'div',
                  { className: 'dr-grid' },
                  data.folders.map(folder =>
                    h(FolderCard, {
                      key: folder.id,
                      folder,
                      dragging: props.dragId === folder.id,
                      onOpen: props.onOpen,
                      onDragStart: props.onDragStart,
                      onDrop: props.onDrop,
                      onDragEnd: props.onDragEnd,
                      onRename: props.onRename,
                      onColor: props.onColor,
                      onTemplate: props.onTemplate,
                      onExport: props.onExport,
                      onDelete: props.onDelete,
                    })),
                ),
        ),
        ),
        h(ReviewDock, {
          entry: props.reviewEntry,
          folders: data === null ? [] : data.folders,
          loading: props.reviewLoading,
          onNext: props.onNextReview,
          onEditSummary: props.onEditSummary,
          onOpen: props.onOpenReview,
        }),
      );
    }

    /* ---------------------------------------------------------------- */
    /* calendar                                                         */
    /* ---------------------------------------------------------------- */

    function monthGrid(monthKey) {
      const parts = String(monthKey || '').split('-').map(Number);
      const year = parts[0];
      const month = parts[1];
      if (!Number.isFinite(year) || !Number.isFinite(month)) return [];
      const first = new Date(year, month - 1, 1);
      const startDow = first.getDay();
      const daysInMonth = new Date(year, month, 0).getDate();
      const cells = [];
      for (let index = 0; index < startDow; index += 1) cells.push(null);
      for (let day = 1; day <= daysInMonth; day += 1) cells.push(day);
      while (cells.length % 7 !== 0) cells.push(null);
      return cells;
    }

    function shiftMonth(monthKey, delta) {
      const parts = String(monthKey || '').split('-').map(Number);
      const date = new Date(parts[0], parts[1] - 1 + delta, 1);
      return date.getFullYear() + '-' + pad2(date.getMonth() + 1);
    }

    function CalendarPopover(props) {
      const ref = useRef(null);
      useEffect(() => {
        function onDown(event) {
          if (ref.current !== null && ref.current.contains(event.target)) return;
          const anchor = ref.current !== null ? ref.current.parentElement : null;
          if (anchor !== null && anchor.contains(event.target)) return;
          props.onClose();
        }
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
      }, [props.onClose]);

      const cells = monthGrid(props.month);
      const parts = props.month.split('-').map(Number);
      const today = todayKey();

      return h(
        'div',
        { className: 'dr-calPopover', ref },
        h(
          'div',
          { className: 'dr-calHead' },
          h('button', { type: 'button', className: 'dr-iconBtn', onClick: () => props.onMonthChange(shiftMonth(props.month, -1)) }, '‹'),
          h('span', { className: 'dr-calTitle' }, parts[0] + ' 年 ' + (MONTH_LABEL[parts[1]] || parts[1] + '月')),
          h('button', { type: 'button', className: 'dr-iconBtn', onClick: () => props.onMonthChange(shiftMonth(props.month, 1)) }, '›'),
        ),
        h('div', { className: 'dr-calDow' }, ['日', '一', '二', '三', '四', '五', '六'].map(label => h('div', { key: label, className: 'dr-calDowCell' }, label))),
        h(
          'div',
          { className: 'dr-calGrid' },
          cells.map((day, index) => {
            if (day === null) return h('div', { key: 'blank-' + index });
            const key = parts[0] + '-' + pad2(parts[1]) + '-' + pad2(day);
            const count = props.days[key] || 0;
            return h(
              'button',
              {
                key: key,
                type: 'button',
                className: 'dr-calCell' + (key === today ? ' dr-calToday' : ''),
                title: count > 0 ? key + ' · ' + count + ' 篇' : key,
                onClick: () => props.onPick(key, count),
              },
              String(day),
              count > 0 ? h('span', { className: 'dr-calDot' }) : null,
            );
          }),
        ),
        h('div', { className: 'dr-sub', style: { marginTop: '10px' } }, '有记录的日期带小圆点'),
      );
    }

    /* ---------------------------------------------------------------- */
    /* folder view: grouped list, search, calendar                      */
    /* ---------------------------------------------------------------- */

    function groupEntries(entries) {
      const groups = [];
      const index = new Map();
      for (const entry of entries) {
        if (!index.has(entry.date)) {
          index.set(entry.date, groups.length);
          groups.push({ date: entry.date, entries: [] });
        }
        groups[index.get(entry.date)].entries.push(entry);
      }
      return groups;
    }

    function EntryCard(props) {
      const entry = props.entry;
      const label = relativeLabel(entry.date);
      const summary = summaryTextOf(entry);
      const tags = Array.isArray(entry.tags) ? entry.tags : tagsFromBody(entry.body || '');
      return h(
        'button',
        { type: 'button', className: 'dr-entry', onClick: () => props.onOpen(entry) },
        h(
          'div',
          { className: 'dr-entryTop' },
          entry.title !== '' ? h('span', { className: 'dr-entryTitle' }, entry.title) : h('span', { className: 'dr-entryTitle', style: { color: 'var(--dsw-alias-label-secondary)', fontWeight: 400 } }, entry.firstLine || '（无标题）'),
          label !== '' ? h('span', { className: 'dr-badge' }, label) : null,
          entry.broken ? h('span', { className: 'dr-badge dr-badgeWarn' }, '格式异常') : null,
          h('span', { className: 'dr-spacer' }),
          h('span', { className: 'dr-entryTime' }, timeOf(entry.created) || timeOf(entry.updated)),
        ),
        summary === '' ? null : h(
          'div',
          { className: 'dr-entrySummary' + (entry.summarySource === 'user' ? ' dr-entrySummaryManual' : '') + (entry.summaryPending ? ' dr-entrySummaryPending' : '') },
          h('span', { className: 'dr-entrySummaryLabel' }, (entry.summarySource === 'user' ? '✎ ' : '✦ ') + summaryLabelOf(entry)),
          h('span', { className: 'dr-entrySummaryText' }, summary),
        ),
        h('div', { className: 'dr-entryBody' }, entry.excerpt || '（空）'),
        h(
          'div',
          { className: 'dr-hstack', style: { gap: '8px' } },
          h('span', { className: 'dr-entryTime' }, entry.words + ' 字 · ' + entry.sections.length + ' 个板块'),
          tags.length > 0 ? h('span', { className: 'dr-entryTags' }, tags.slice(0, 4).map(tag => h('span', { key: tag, className: 'dr-tag dr-tagStatic' }, '@' + tag))) : null,
        ),
      );
    }

    function FolderViewLegacy(props) {
      const folder = props.folder;
      const [entries, setEntries] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [query, setQuery] = useState(typeof props.initialQuery === 'string' ? props.initialQuery : '');
      const [scope, setScope] = useState(props.initialScope === 'all' ? 'all' : 'folder');
      const [hits, setHits] = useState(null);
      const [searching, setSearching] = useState(false);
      const [topicsExpanded, setTopicsExpanded] = useState(false);
      const [calendarOpen, setCalendarOpen] = useState(false);
      const [calendarMonth, setCalendarMonth] = useState(() => todayKey().slice(0, 7));
      const [calendarDays, setCalendarDays] = useState({});
      const [flashDate, setFlashDate] = useState(null);
      const [noticeVisible, setNoticeVisible] = useState(() => {
        try {
          return window.localStorage.getItem('dsh-daily-review:template-notice') !== '1';
        } catch {
          return true;
        }
      });
      const groupRefs = useRef({});

      function dismissNotice() {
        setNoticeVisible(false);
        try {
          window.localStorage.setItem('dsh-daily-review:template-notice', '1');
        } catch {
          /* private mode: the notice simply shows again next time */
        }
      }

      const load = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
          const payload = await get('entries', { folder: folder.name });
          setEntries(payload.entries);
        } catch (failure) {
          setError(failure.message);
        } finally {
          setLoading(false);
        }
      }, [folder.name]);

      useEffect(() => { void load(); }, [load]);

      useEffect(() => {
        const needle = query.trim();
        if (needle === '') {
          setHits(null);
          setSearching(false);
          return undefined;
        }
        setSearching(true);
        const timer = setTimeout(async () => {
          try {
            const payload = await get('search', {
              q: needle,
              folder: folder.name,
              scope: scope === 'all' ? 'all' : 'folder',
            });
            setHits(payload.hits);
          } catch (failure) {
            setError(failure.message);
            setHits([]);
          } finally {
            setSearching(false);
          }
        }, 250);
        return () => clearTimeout(timer);
      }, [query, scope, folder.name]);

      useEffect(() => {
        if (!calendarOpen) return;
        let live = true;
        get('calendar', { folder: folder.name, month: calendarMonth })
          .then(payload => { if (live) setCalendarDays(payload.days || {}); })
          .catch(() => { if (live) setCalendarDays({}); });
        return () => { live = false; };
      }, [calendarOpen, calendarMonth, folder.name]);

      useEffect(() => {
        if (flashDate === null) return undefined;
        const target = groupRefs.current[flashDate];
        if (target !== undefined && target !== null && typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
        const timer = setTimeout(() => setFlashDate(null), 1600);
        return () => clearTimeout(timer);
      }, [flashDate, entries]);

      const groups = entries === null ? [] : groupEntries(entries);
      const todayHasEntry = entries !== null && entries.some(entry => entry.date === todayKey());

      function jumpToToday() {
        if (todayHasEntry) {
          setFlashDate(todayKey());
          return;
        }
        props.onNew(todayKey());
      }

      function pickDay(day, count) {
        setCalendarOpen(false);
        if (count > 0) setFlashDate(day);
        else props.onNew(day);
      }

      return h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'dr-topbar' },
          h('button', { type: 'button', className: 'dr-iconBtn', title: '返回文件夹总览', onClick: props.onBack }, '←'),
          h('div', { className: 'dr-topbarMain' },
            colorDot(folder.color),
            h('h1', { className: 'dr-title' }, folder.name),
            h('span', { className: 'dr-sub' }, (entries === null ? '' : entries.length + ' 篇')),
          ),
          h('span', { className: 'dr-spacer' }),
          h(
            'div',
            { className: 'dr-searchWrap' },
            h('input', {
              className: 'dr-searchInput',
              value: query,
              placeholder: '搜索这篇文件夹的正文…',
              onChange: event => setQuery(event.target.value),
            }),
          ),
          query.trim() === ''
            ? null
            : h(
              'div',
              { className: 'dr-searchScope' },
              h('button', { type: 'button', className: 'dr-scopeBtn' + (scope === 'folder' ? ' dr-scopeBtnActive' : ''), onClick: () => setScope('folder') }, '当前'),
              h('button', { type: 'button', className: 'dr-scopeBtn' + (scope === 'all' ? ' dr-scopeBtnActive' : ''), onClick: () => setScope('all') }, '全部'),
            ),
          h('button', { type: 'button', className: 'dr-btn', onClick: jumpToToday }, '今天'),
          h(
            'div',
            { className: 'dr-calendar' },
            h('button', { type: 'button', className: 'dr-iconBtn', title: '按日期跳转', onClick: () => setCalendarOpen(value => !value) }, '🗓'),
            calendarOpen
              ? h(CalendarPopover, {
                month: calendarMonth,
                days: calendarDays,
                onMonthChange: setCalendarMonth,
                onPick: pickDay,
                onClose: () => setCalendarOpen(false),
              })
              : null,
          ),
          h(FolderMenuButton, {
            onAction: kind => {
              if (kind === 'export') {
                props.onExport(folder);
                return;
              }
              props.onFolderAction(kind);
            },
          }),
          h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', onClick: () => props.onNew(todayKey()) }, '+ 新建'),
        ),
        h(
          'div',
          { className: 'dr-scroll' },
          h(
            'div',
            { className: 'dr-page' },
            error === '' ? null : h('div', { className: 'dr-error' }, error),
            noticeVisible
              ? h(
                'div',
                { className: 'dr-notice' },
                h('span', { className: 'dr-noticeText' }, '这个文件夹的模板可以在右上角的「⋯ → 编辑模板」里改；只影响之后新建的条目。'),
                h('button', { type: 'button', className: 'dr-iconBtn', title: '知道了', onClick: dismissNotice }, '×'),
              )
              : null,
            hits !== null
              ? h(
                'div',
                null,
                h('div', { className: 'dr-label', style: { marginBottom: '12px' } },
                  searching ? '搜索中…' : hits.length + ' 条命中' + (scope === 'all' ? '（全部文件夹）' : '')),
                hits.length === 0
                  ? h(EmptyState, { text: '没有搜到匹配的内容。' })
                  : hits.map(hit =>
                    h(
                      'button',
                      {
                        key: hit.id,
                        type: 'button',
                        className: 'dr-hit',
                        onClick: async () => {
                          setQuery('');
                          try {
                            await props.onOpenById(hit.id);
                          } catch (failure) {
                            setError(failure.message);
                          }
                        },
                      },
                      h('div', { className: 'dr-hitHead' },
                        h('span', null, hit.date),
                        h('span', null, hit.folder),
                        hit.title !== '' ? h('span', null, hit.title) : null,
                        h('span', null, hit.field === 'title' ? '标题命中' : '正文命中'),
                      ),
                      h('div', { className: 'dr-hitSnippet' }, highlightSnippet(hit.snippet, query)),
                    )),
              )
              : loading && entries === null
                ? h('div', { className: 'dr-loading' }, '正在读取…')
                : entries !== null && entries.length === 0
                  ? h(EmptyState, {
                    text: '这里还没有记录，写第一条？',
                    action: h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', onClick: () => props.onNew(todayKey()) }, '+ 新建'),
                  })
                  : groups.map(group =>
                    h(
                      'div',
                      {
                        key: group.date,
                        className: 'dr-group' + (flashDate === group.date ? ' dr-groupFlash' : ''),
                        ref: node => { groupRefs.current[group.date] = node; },
                      },
                      h('div', { className: 'dr-groupHead' },
                        h('span', { className: 'dr-groupTitle' }, groupTitle(group.date)),
                        h('span', { className: 'dr-groupHint' }, group.entries.length + ' 篇'),
                        h('span', { className: 'dr-spacer' }),
                        h('span', { className: 'dr-groupHint' }, group.date),
                      ),
                      group.entries.map(entry =>
                        h(EntryCard, { key: entry.id, entry, onOpen: props.onOpen })),
                    )),
          ),
        ),
      );
    }

    function FolderView(props) {
      const folder = props.folder;
      const builtin = folder.builtin === true;
      const [entries, setEntries] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [query, setQuery] = useState(typeof props.initialQuery === 'string' ? props.initialQuery : '');
      const [scope, setScope] = useState(props.initialScope === 'all' ? 'all' : 'folder');
      const [hits, setHits] = useState(null);
      const [searching, setSearching] = useState(false);
      const [topicsExpanded, setTopicsExpanded] = useState(false);
      const [calendarOpen, setCalendarOpen] = useState(false);
      const [calendarMonth, setCalendarMonth] = useState(() => todayKey().slice(0, 7));
      const [calendarDays, setCalendarDays] = useState({});
      const [flashDate, setFlashDate] = useState(null);
      const [noticeVisible, setNoticeVisible] = useState(() => {
        try {
          return !builtin && window.localStorage.getItem('dsh-daily-review:template-notice') !== '1';
        } catch {
          return !builtin;
        }
      });
      const groupRefs = useRef({});
      const searchRef = useRef(null);

      function dismissNotice() {
        setNoticeVisible(false);
        try {
          window.localStorage.setItem('dsh-daily-review:template-notice', '1');
        } catch {
          /* private mode */
        }
      }

      const load = useCallback(async (silent) => {
        if (silent !== true) setLoading(true);
        setError('');
        try {
          const payload = await get('entries', { folder: folder.name });
          setEntries(payload.entries);
        } catch (failure) {
          setError(failure.message);
        } finally {
          if (silent !== true) setLoading(false);
        }
      }, [folder.name]);

      useEffect(() => { void load(); }, [load]);

      useEffect(() => {
        if (entries !== null && entries.some(entry => entry.summaryPending === true)) {
          const timer = setTimeout(() => { void load(true); }, 1300);
          return () => clearTimeout(timer);
        }
        return undefined;
      }, [entries, load]);

      useEffect(() => {
        const needle = query.trim();
        if (needle === '') {
          setHits(null);
          setSearching(false);
          return undefined;
        }
        setSearching(true);
        const timer = setTimeout(async () => {
          try {
            const payload = await get('search', {
              q: needle,
              folder: folder.name,
              scope: scope === 'all' ? 'all' : 'folder',
            });
            setHits(payload.hits);
          } catch (failure) {
            setError(failure.message);
            setHits([]);
          } finally {
            setSearching(false);
          }
        }, 220);
        return () => clearTimeout(timer);
      }, [query, scope, folder.name]);

      useEffect(() => {
        if (!calendarOpen) return undefined;
        let live = true;
        get('calendar', { folder: folder.name, month: calendarMonth })
          .then(payload => { if (live) setCalendarDays(payload.days || {}); })
          .catch(() => { if (live) setCalendarDays({}); });
        return () => { live = false; };
      }, [calendarOpen, calendarMonth, folder.name]);

      useEffect(() => {
        if (flashDate === null) return undefined;
        const target = groupRefs.current[flashDate];
        if (target !== undefined && target !== null && typeof target.scrollIntoView === 'function') {
          target.scrollIntoView({ block: 'center', behavior: 'smooth' });
        }
        const timer = setTimeout(() => setFlashDate(null), 1600);
        return () => clearTimeout(timer);
      }, [flashDate, entries]);

      useEffect(() => {
        function onKey(event) {
          if (event.key === '/' && searchRef.current !== null && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement)) {
            event.preventDefault();
            searchRef.current.focus();
          }
          if (event.key === 'Escape' && searchRef.current !== null && document.activeElement === searchRef.current) {
            setQuery('');
            searchRef.current.blur();
          }
        }
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
      }, []);

      const tagCounts = new Map();
      for (const entry of entries || []) for (const tag of (Array.isArray(entry.tags) ? entry.tags : tagsFromBody(entry.body || ''))) tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
      const tagList = Array.from(tagCounts.entries()).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh'));
      const visibleTags = topicsExpanded ? tagList : tagList.slice(0, 8);
      const groups = entries === null ? [] : groupEntries(entries);
      const todayHasEntry = entries !== null && entries.some(entry => entry.date === todayKey());
      const scopeText = scope === 'all' ? '全部文件夹' : '「' + folder.name + '」';

      function jumpToToday() {
        if (todayHasEntry) { setFlashDate(todayKey()); return; }
        props.onNew(todayKey());
      }
      function pickDay(day, count) {
        setCalendarOpen(false);
        if (count > 0) setFlashDate(day);
        else props.onNew(day);
      }
      function searchForTag(tag) {
        setQuery('@' + tag);
        setScope('all');
        if (searchRef.current !== null) searchRef.current.focus();
      }

      return h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'dr-topbar' },
          h('button', { type: 'button', className: 'dr-iconBtn', title: '返回文件夹总览', onClick: props.onBack }, '←'),
          h('div', { className: 'dr-topbarMain' },
            colorDot(folder.color),
            h('h1', { className: 'dr-title' }, folder.name),
            builtin ? h('span', { className: 'dr-builtinBadge' }, '内置') : null,
            h('span', { className: 'dr-sub' }, entries === null ? '' : entries.length + ' 篇'),
          ),
          h('span', { className: 'dr-spacer' }),
          builtin ? null : h('button', { type: 'button', className: 'dr-btn', onClick: jumpToToday }, '今天'),
          builtin ? null : h(
            'div',
            { className: 'dr-calendar' },
            h('button', { type: 'button', className: 'dr-iconBtn', title: '按日期跳转', onClick: () => setCalendarOpen(value => !value) }, '🗓'),
            calendarOpen ? h(CalendarPopover, { month: calendarMonth, days: calendarDays, onMonthChange: setCalendarMonth, onPick: pickDay, onClose: () => setCalendarOpen(false) }) : null,
          ),
          builtin ? null : h(FolderMenuButton, {
            onAction: kind => {
              if (kind === 'export') { props.onExport(folder); return; }
              props.onFolderAction(kind);
            },
          }),
          builtin ? null : h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', onClick: () => props.onNew(todayKey()) }, '+ 新建'),
        ),
        h(
          'div',
          { className: 'dr-scroll' },
          h(
            'div',
            { className: 'dr-page' },
            error === '' ? null : h('div', { className: 'dr-error' }, error),
            h(
              'div',
              { className: 'dr-searchPanel' },
              h(
                'div',
                { className: 'dr-searchRowNew' },
                h('div', { className: 'dr-searchField' },
                  h('span', null, '⌕'),
                  h('input', {
                    ref: searchRef,
                    className: 'dr-searchFieldInput',
                    value: query,
                    placeholder: '搜索本文件夹，或输入 @话题',
                    onChange: event => setQuery(event.target.value),
                  }),
                  query !== '' ? h('button', { type: 'button', className: 'dr-searchClear', title: '清空搜索', onClick: () => { setQuery(''); if (searchRef.current !== null) searchRef.current.focus(); } }, '×') : null,
                ),
                h('div', { className: 'dr-scopeNew', role: 'group', 'aria-label': '搜索范围' },
                  h('button', { type: 'button', className: 'dr-scopeNewBtn' + (scope === 'folder' ? ' dr-scopeOn' : ''), onClick: () => setScope('folder') }, '本文件夹'),
                  h('button', { type: 'button', className: 'dr-scopeNewBtn' + (scope === 'all' ? ' dr-scopeOn' : ''), onClick: () => setScope('all') }, '全部文件夹'),
                ),
              ),
              builtin ? null : h(
                'div',
                { className: 'dr-tagLine' },
                h('span', { className: 'dr-tagLineLabel' }, '话题'),
                tagList.length === 0 ? h('span', { className: 'dr-tagLineLabel', style: { opacity: .7 } }, '还没有话题') : null,
                visibleTags.map(item => h('button', { key: item.name, type: 'button', className: 'dr-tag', onClick: () => searchForTag(item.name) }, '@' + item.name, h('span', { className: 'dr-tagLineCount' }, String(item.count)))),
                tagList.length > 8 ? h('button', { type: 'button', className: 'dr-linkBtn', onClick: () => setTopicsExpanded(value => !value) }, topicsExpanded ? '收起' : '全部 ' + tagList.length + ' 个 ▾') : null,
                h('span', { className: 'dr-tagLineSpacer' }),
                h('button', { type: 'button', className: 'dr-linkBtn', onClick: props.onTopicSettings, title: '管理允许 AI 使用的话题' }, '话题库'),
                h('button', { type: 'button', className: 'dr-aiBtn', onClick: () => props.onAiTopics(folder.name) }, '✦ 整理话题'),
              ),
            ),
            noticeVisible
              ? h('div', { className: 'dr-notice' },
                h('span', { className: 'dr-noticeText' }, '这个文件夹的模板可以在右上角的「⋯ → 编辑模板」里改；只影响之后新建的条目。'),
                h('button', { type: 'button', className: 'dr-iconBtn', title: '知道了', onClick: dismissNotice }, '×'))
              : null,
            hits !== null
              ? h(
                'div',
                null,
                h('div', { className: 'dr-resultInfo' }, searching ? '搜索中…' : '在' + scopeText + '里找到 ', searching ? null : h('strong', null, String(hits.length)), searching ? null : ' 条'),
                hits.length === 0 && !searching
                  ? h('div', null,
                    h(EmptyState, { text: '没有找到匹配的内容。换个关键词，或者搜全部文件夹。' }),
                    h('div', { className: 'dr-hstack', style: { justifyContent: 'center' } },
                      scope === 'folder' ? h('button', { type: 'button', className: 'dr-btn', onClick: () => setScope('all') }, '搜全部文件夹') : null,
                      h('button', { type: 'button', className: 'dr-btn', onClick: () => setQuery('') }, '清空搜索')))
                  : hits.map(hit =>
                    h('button', {
                      key: hit.id,
                      type: 'button',
                      className: 'dr-hit',
                      onClick: async () => {
                        setQuery('');
                        try { await props.onOpenById(hit.id); } catch (failure) { setError(failure.message); }
                      },
                    },
                    h('div', { className: 'dr-hitHead' },
                      h('span', { className: 'dr-hitFolder' }, hit.folder),
                      h('span', null, hit.date),
                      hit.title !== '' ? h('span', null, hit.title) : null,
                    ),
                    hit.title === '' ? null : h('div', { className: 'dr-hitTitle' }, hit.title),
                    h('div', { className: 'dr-hitSnippet' }, highlightSnippet(hit.snippet, query)),
                    Array.isArray(hit.tags) && hit.tags.length > 0 ? h('div', { className: 'dr-hitTags' }, hit.tags.map(tag => h('span', { key: tag, className: 'dr-tag dr-tagStatic' }, '@' + tag))) : null)),
              )
              : loading && entries === null
                ? h('div', { className: 'dr-loading' }, '正在读取…')
                : entries !== null && entries.length === 0
                  ? h(EmptyState, {
                    text: '这里还没有记录，写第一条？',
                    action: builtin ? null : h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', onClick: () => props.onNew(todayKey()) }, '+ 新建'),
                  })
                  : groups.map(group =>
                    h('div', {
                      key: group.date,
                      className: 'dr-group' + (flashDate === group.date ? ' dr-groupFlash' : ''),
                      ref: node => { groupRefs.current[group.date] = node; },
                    },
                    h('div', { className: 'dr-groupHead' },
                      h('span', { className: 'dr-groupTitle' }, groupTitle(group.date)),
                      h('span', { className: 'dr-groupHint' }, group.entries.length + ' 篇'),
                      h('span', { className: 'dr-spacer' }),
                      h('span', { className: 'dr-groupHint' }, group.date)),
                    group.entries.map(entry => h(EntryCard, { key: entry.id, entry, onOpen: props.onOpen })))),
          ),
        ),
      );
    }

    /* ---------------------------------------------------------------- */
    /* reading                                                          */
    /* ---------------------------------------------------------------- */

    function Reader(props) {
      const entry = props.entry;
      const [lightbox, setLightbox] = useState(null);
      const images = [];
      const mediaCtx = {
        folder: entry.folder,
        images,
        onImageOpen: index => setLightbox(index),
        onToggleTask: props.onToggleTask,
        onSearchTag: props.onSearchTag,
      };
      const pending = entry.summaryPending === true;
      const summary = summaryTextOf(entry);
      const openTasks = (String(entry.body || '').match(/^\s*[-*]\s+\[ \]\s+/gm) || []).length;
      return h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'dr-topbar' },
          h('button', { type: 'button', className: 'dr-iconBtn', title: '返回列表', onClick: props.onBack }, '←'),
          h('div', { className: 'dr-topbarMain' },
            h('h1', { className: 'dr-title' }, entry.title === '' ? entry.date : entry.title),
            h('span', { className: 'dr-sub' }, entry.folder + ' · ' + entry.date),
          ),
          h('span', { className: 'dr-spacer' }),
          h('button', {
            type: 'button',
            className: 'dr-btn',
            onClick: () => {
              const ok = downloadText(entry.file, buildEntryMarkdown(entry));
              if (!ok && typeof window.alert === 'function') window.alert('导出失败：当前环境不支持下载。');
            },
          }, '导出'),
          h('button', { type: 'button', className: 'dr-btn', onClick: props.onCopy }, props.copied ? '已复制' : '复制全文'),
          h('button', { type: 'button', className: 'dr-btn', onClick: props.onDelete }, '删除'),
          h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', onClick: props.onEdit }, '编辑'),
        ),
        h(
          'div',
          { className: 'dr-scroll' },
          h(
            'div',
            { className: 'dr-page' },
            h(
              'div',
              { className: 'dr-reader' },
              h('div', { className: 'dr-readerHead' },
                h('h2', { className: 'dr-readerTitle' }, entry.title === '' ? groupTitle(entry.date) : entry.title),
                entry.broken ? h('span', { className: 'dr-badge dr-badgeWarn' }, '格式异常：frontmatter 可能被手改坏了，内容按文件名日期读出') : null,
              ),
              h('div', { className: 'dr-readerMeta' },
                h('span', null, entry.date + ' ' + weekdayOf(entry.date)),
                h('span', null, entry.words + ' 字'),
                h('span', null, '更新于 ' + (timeOf(entry.updated) || '—')),
              ),
              (summary === '' && !pending && entry.summarySource !== 'user') ? null : h(
                'div',
                { className: 'dr-summaryCard' + (pending ? ' dr-summaryPending' : '') + (entry.summarySource === 'user' ? ' dr-summaryManual' : '') },
                h('div', { className: 'dr-summaryHead' },
                  h('span', { className: 'dr-summaryLabel' }, (entry.summarySource === 'user' ? '✎ ' : '✦ ') + summaryLabelOf(entry)),
                  pending ? null : h('button', { type: 'button', className: 'dr-summaryEditBtn', onClick: () => props.onEditSummary(entry) }, '✎ 修改'),
                ),
                h('div', { className: 'dr-summaryText' }, summary || '这篇还没有摘要。'),
              ),
              openTasks > 0 ? h('div', { className: 'dr-readerTools' },
                h('span', null, '□ ', h('strong', null, String(openTasks)), ' 项待办未完成'),
                h('span', { className: 'dr-spacer' }),
                h('button', { type: 'button', className: 'dr-btn dr-btnQuiet', onClick: () => props.onCarry(entry) }, '未完成顺延到明天 →'),
              ) : null,
              h('div', { className: 'dr-readerBody' }, renderMarkdown(entry.body, mediaCtx)),
            ),
          ),
        ),
        lightbox === null ? null : h(ImageLightbox, {
          images,
          index: lightbox,
          onClose: () => setLightbox(null),
        }),
      );
    }

    /* ---------------------------------------------------------------- */
    /* editing                                                          */
    /* ---------------------------------------------------------------- */

    function ConfirmDialog(props) {
      return h(
        Modal,
        { onClose: props.onClose },
        h('h2', { className: 'dr-modalTitle' }, props.title),
        h('div', { className: 'dr-modalHint' }, props.message),
        h(
          'div',
          { className: 'dr-modalActions' },
          (props.actions || []).map((action, index) =>
            h('button', {
              key: 'action-' + index,
              type: 'button',
              className: 'dr-btn' + (action.primary ? ' dr-btnPrimary' : '') + (action.danger ? ' dr-btnDanger' : ''),
              onClick: action.onClick,
            }, action.label)),
          h('button', { type: 'button', className: 'dr-btn', onClick: props.onClose }, '取消'),
        ),
      );
    }

    function EditorLegacy(props) {
      const folder = props.folder;
      const draft = props.draft;
      const [date, setDate] = useState(draft.date);
      const [title, setTitle] = useState(draft.title);
      const [text, setText] = useState(draft.text);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [openConfirm, setOpenConfirm] = useState(null);
      const [renaming, setRenaming] = useState(-1);
      const [renameValue, setRenameValue] = useState('');
      const [adding, setAdding] = useState(false);
      const [addValue, setAddValue] = useState('');
      const [dragIndex, setDragIndex] = useState(null);
      const [dropIndex, setDropIndex] = useState(null);
      const [hint, setHint] = useState('');
      const [loadSource, setLoadSource] = useState('');
      const [dragActive, setDragActive] = useState(false);
      const textareaRef = useRef(null);
      const pendingSelectionRef = useRef(null);
      const textRef = useRef(text);
      textRef.current = text;

      const parts = splitBody(text);
      const blocks = parts.blocks;

      useEffect(() => {
        const node = textareaRef.current;
        if (node === null) return;
        if (draft.caret !== null && draft.caret !== undefined) {
          node.focus();
          try {
            node.setSelectionRange(draft.caret, draft.caret);
          } catch {
            /* older engines */
          }
        }
      }, [draft.caret]);

      useEffect(() => {
        if (hint === '') return undefined;
        const timer = setTimeout(() => setHint(''), 3200);
        return () => clearTimeout(timer);
      }, [hint]);

      useEffect(() => {
        const node = textareaRef.current;
        const selection = pendingSelectionRef.current;
        if (node === null || selection === null) return;
        pendingSelectionRef.current = null;
        node.focus();
        try {
          node.setSelectionRange(selection.start, selection.end);
        } catch {
          /* older engines */
        }
      }, [text]);

      function commit(nextParts) {
        setText(joinBody(nextParts));
      }

      function renameSection(index, name) {
        const clean = name.trim();
        if (clean === '') return;
        const next = blocks.map((block, position) => position === index ? { name: clean, content: block.content } : block);
        commit({ preface: parts.preface, blocks: next });
      }

      function removeSection(index, keepBody) {
        const next = blocks.slice();
        const removed = next.splice(index, 1)[0];
        let preface = parts.preface;
        if (keepBody !== false) {
          const body = String(removed.content || '').trim();
          if (body !== '') {
            if (index > 0) {
              const previous = next[index - 1];
              previous.content = previous.content.trim() === '' ? body : previous.content.replace(/\s+$/, '') + '\n\n' + body;
            } else {
              preface = (preface.trim() === '' ? '' : preface.replace(/\s+$/, '') + '\n\n') + body;
            }
          }
        }
        commit({ preface, blocks: next });
      }

      function requestRemove(index) {
        const block = blocks[index];
        const hasContent = String(block.content || '').replace(/\s+/g, '') !== '';
        if (!hasContent) {
          removeSection(index, false);
          return;
        }
        setOpenConfirm({
          title: '删除板块「' + block.name + '」',
          message: '这个板块下面还有正文。默认只删标题、正文并入上一段；取消则什么都不改。',
          actions: [
            { label: '只删标题，保留正文', onClick: () => { setOpenConfirm(null); removeSection(index, true); } },
            { label: '连正文一起删', danger: true, onClick: () => { setOpenConfirm(null); removeSection(index, false); } },
          ],
        });
      }

      function moveSection(from, to) {
        if (from === null || to === null || from === to) return;
        const next = blocks.slice();
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        if (String(moved.content || '').replace(/\s+/g, '') !== '') {
          setHint('已按新顺序移动板块，它下面的正文跟着一起走了');
        }
        commit({ preface: parts.preface, blocks: next });
      }

      function addSection(name) {
        const clean = name.trim();
        if (clean === '') return;
        const next = blocks.concat([{ name: clean, content: '' }]);
        commit({ preface: parts.preface, blocks: next });
        setAdding(false);
        setAddValue('');
      }

      function applyEdit(result) {
        if (result === null) return;
        pendingSelectionRef.current = { start: result.start, end: result.end };
        textRef.current = result.text;
        setText(result.text);
      }

      function insertAtCursor(block) {
        const source = textRef.current;
        const node = textareaRef.current;
        const start = node !== null && typeof node.selectionStart === 'number' ? node.selectionStart : source.length;
        const end = node !== null && typeof node.selectionEnd === 'number' ? node.selectionEnd : start;
        const before = source.slice(0, start);
        const after = source.slice(end);
        const prefix = before === '' || before.endsWith('\n') ? '' : '\n';
        const suffix = after === '' || after.startsWith('\n') ? '' : '\n';
        const insertion = prefix + block + suffix;
        const next = before + insertion + after;
        const caret = before.length + insertion.length;
        applyEdit({ text: next, start: caret, end: caret });
      }

      function dragHasFiles(event) {
        const dt = event && event.dataTransfer;
        if (!dt) return false;
        if (dt.files && dt.files.length > 0) return true;
        if (dt.types) {
          for (let i = 0; i < dt.types.length; i += 1) {
            if (dt.types[i] === 'Files') return true;
          }
        }
        return false;
      }

      async function handleFiles(fileList, pasted) {
        const files = Array.prototype.slice.call(fileList || []);
        if (files.length === 0) return;
        setError('');
        const snippets = [];
        const failures = [];
        for (let i = 0; i < files.length; i += 1) {
          const file = files[i];
          const displayName = file.name || '文件';
          setHint('正在导入 ' + (i + 1) + '/' + files.length + '：' + displayName);
          try {
            const suggestion = pasted ? pastedFileName(file) : (file.name || 'file');
            const saved = await uploadAsset(file, suggestion, date);
            snippets.push(markdownForAsset(saved));
          } catch (failure) {
            failures.push(displayName + '：' + (failure && failure.message ? failure.message : '导入失败'));
          }
        }
        if (snippets.length > 0) {
          insertAtCursor(snippets.join('\n'));
          setHint('已把 ' + snippets.length + ' 个文件存进日精进，引用已经插到正文里');
        }
        if (failures.length > 0) setError('有 ' + failures.length + ' 个文件没有导入：' + failures.join('；'));
      }

      async function save() {
        if (!hasRealContent(text)) {
          setError('正文是空的，先写点内容再保存。');
          return;
        }
        setBusy(true);
        setError('');
        try {
          const sections = blocks.map(block => block.name);
          const payload = await post('entry/save', {
            id: draft.entryId === null || draft.entryId === undefined ? undefined : draft.entryId,
            folder: folder.name,
            date,
            title,
            body: text,
            sections,
          });
          props.onSaved(payload.entry);
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
        }
      }

      const length = text.length;
      const long = length > MAX_BODY_BYTES_HINT;

      return h(
        React.Fragment,
        null,
        h(
          'div',
          { className: 'dr-topbar' },
          h('button', { type: 'button', className: 'dr-iconBtn', title: '取消并返回', onClick: props.onCancel }, '←'),
          h('div', { className: 'dr-topbarMain' },
            h('h1', { className: 'dr-title' }, draft.entryId === null || draft.entryId === undefined ? '新建日精进' : '编辑日精进'),
            h('span', { className: 'dr-sub' }, folder.name),
          ),
          h('span', { className: 'dr-spacer' }),
          h('button', { type: 'button', className: 'dr-btn', onClick: props.onCancel }, '取消'),
          h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', disabled: busy, onClick: save }, busy ? '保存中…' : '保存'),
        ),
        h(
          'div',
          { className: 'dr-scroll' },
          h(
            'div',
            { className: 'dr-page' },
            h(
              'div',
              { className: 'dr-editor' },
              error === '' ? null : h('div', { className: 'dr-error' }, error),
              hint === '' ? null : h('div', { className: 'dr-notice' }, h('span', { className: 'dr-noticeText' }, hint)),
              h(
                'div',
                { className: 'dr-row' },
                h('div', { className: 'dr-field' },
                  h('label', { className: 'dr-label' }, '日期'),
                  h('input', { className: 'dr-input', type: 'date', value: date, onChange: event => setDate(event.target.value) }),
                ),
                h('div', { className: 'dr-field', style: { flex: '2 1 260px' } },
                  h('label', { className: 'dr-label' }, '标题（可空）'),
                  h('input', { className: 'dr-input', value: title, placeholder: '例如「阶段汇报」', onChange: event => setTitle(event.target.value) }),
                ),
              ),
              h(
                'div',
                { className: 'dr-field' },
                h('div', { className: 'dr-hstack' },
                  h('span', { className: 'dr-label' }, '本篇板块'),
                  h('span', { className: 'dr-sub' }, '双击改名 · 拖动排序 · 只影响这一篇'),
                ),
                h(
                  'div',
                  { className: 'dr-chips' },
                  blocks.map((block, index) =>
                    h(
                      'div',
                      {
                        key: block.name + '-' + index,
                        className: 'dr-chip' + (dragIndex === index ? ' dr-chipDragging' : '') + (dropIndex === index && dragIndex !== index ? ' dr-chipDrop' : ''),
                        draggable: renaming !== index,
                        onDragStart: event => { event.dataTransfer.effectAllowed = 'move'; setDragIndex(index); },
                        onDragOver: event => { event.preventDefault(); setDropIndex(index); },
                        onDrop: event => { event.preventDefault(); moveSection(dragIndex, index); setDragIndex(null); setDropIndex(null); },
                        onDragEnd: () => { setDragIndex(null); setDropIndex(null); },
                        onDoubleClick: () => { setRenaming(index); setRenameValue(block.name); },
                        title: block.name,
                      },
                      renaming === index
                        ? h('input', {
                          className: 'dr-chipInput',
                          value: renameValue,
                          autoFocus: true,
                          onChange: event => setRenameValue(event.target.value),
                          onBlur: () => { renameSection(index, renameValue); setRenaming(-1); },
                          onKeyDown: event => {
                            if (event.key === 'Enter') { renameSection(index, renameValue); setRenaming(-1); }
                            if (event.key === 'Escape') setRenaming(-1);
                          },
                        })
                        : h('span', { className: 'dr-chipName' }, block.name),
                      h('button', {
                        type: 'button',
                        className: 'dr-chipX',
                        title: '删除这个板块',
                        onClick: event => { event.stopPropagation(); requestRemove(index); },
                      }, '×'),
                    )),
                  adding
                    ? h('input', {
                      className: 'dr-chipInput',
                      value: addValue,
                      autoFocus: true,
                      placeholder: '板块名',
                      onChange: event => setAddValue(event.target.value),
                      onBlur: () => { if (addValue.trim() !== '') addSection(addValue); else setAdding(false); },
                      onKeyDown: event => {
                        if (event.key === 'Enter') addSection(addValue);
                        if (event.key === 'Escape') { setAdding(false); setAddValue(''); }
                      },
                    })
                    : h('button', { type: 'button', className: 'dr-btn dr-btnQuiet', onClick: () => setAdding(true) }, '+ 添加板块'),
                ),
                h(
                  'div',
                  { className: 'dr-toolsRow' },
                  h('select', {
                    className: 'dr-select',
                    style: { width: 'auto', minWidth: '190px' },
                    value: loadSource,
                    onChange: event => {
                      const value = event.target.value;
                      setLoadSource(value);
                      if (value !== '') applyTemplateWithConfirm(value);
                    },
                  },
                    h('option', { value: '' }, '从其他文件夹模板载入…'),
                    props.folders.filter(candidate => candidate.name !== folder.name).map(candidate =>
                      h('option', { key: candidate.id, value: candidate.name }, candidate.name)),
                  ),
                  h('span', { className: 'dr-sub' }, '只改这一篇，不会写回文件夹模板，也不影响其他条目'),
                  h('span', { className: 'dr-spacer' }),
                  h('button', {
                    type: 'button',
                    className: 'dr-btn dr-btnQuiet',
                    title: '把本篇的板块结构存成这个文件夹的默认模板',
                    onClick: async () => {
                      setError('');
                      try {
                        await post('folders/update', {
                          id: folder.id,
                          sections: blocks.map((block, index) => ({ id: 's' + (index + 1), name: block.name })),
                        });
                        setHint('已存为该文件夹的默认模板：只影响之后新建的条目，已有条目一个都不改');
                      } catch (failure) {
                        setError(failure.message);
                      }
                    },
                  }, '存为该文件夹模板'),
                ),
              ),
              h(
                'div',
                { className: 'dr-field' },
                h('label', { className: 'dr-label' }, '正文（Markdown，等宽字体）'),
                h('textarea', {
                  ref: textareaRef,
                  className: 'dr-textarea' + (dragActive ? ' dr-textareaDrag' : ''),
                  value: text,
                  spellCheck: false,
                  onChange: event => {
                    textRef.current = event.target.value;
                    setText(event.target.value);
                  },
                  onPaste: event => {
                    const data = event.clipboardData;
                    if (!data || !data.items) return;
                    const files = [];
                    for (let i = 0; i < data.items.length; i += 1) {
                      const item = data.items[i];
                      if (item.kind === 'file') {
                        const file = item.getAsFile();
                        if (file !== null) files.push(file);
                      }
                    }
                    if (files.length === 0) return;
                    const plain = typeof data.getData === 'function' ? data.getData('text/plain') : '';
                    if (plain && plain.trim() !== '') return;
                    event.preventDefault();
                    void handleFiles(files, true);
                  },
                  onDragEnter: event => {
                    if (!dragHasFiles(event)) return;
                    event.preventDefault();
                    setDragActive(true);
                  },
                  onDragOver: event => {
                    if (!dragHasFiles(event)) return;
                    event.preventDefault();
                    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
                    setDragActive(true);
                  },
                  onDragLeave: () => setDragActive(false),
                  onDrop: event => {
                    if (!dragHasFiles(event)) return;
                    event.preventDefault();
                    setDragActive(false);
                    const files = event.dataTransfer && event.dataTransfer.files ? Array.from(event.dataTransfer.files) : [];
                    if (files.length > 0) void handleFiles(files, false);
                  },
                }),
                h('div', { className: 'dr-sub' },
                  length + ' 字符' + (long ? ' · 超过 200KB，列表摘要只会取前 200 字' : '') + ' · 每个板块用「## 板块名」开头'),
              ),
            ),
          ),
        ),
        openConfirm === null ? null : h(ConfirmDialog, {
          title: openConfirm.title,
          message: openConfirm.message,
          actions: openConfirm.actions,
          onClose: () => setOpenConfirm(null),
        }),
      );

      /* `loadSource` needs the (possibly confirming) template apply body with
         the selected name; declared below to keep the JSX-equivalent compact. */
      function applyTemplateWithConfirm(folderName) {
        const source = props.folders.find(candidate => candidate.name === folderName);
        if (source === undefined) return;
        const names = source.template.sections.map(section => section.name);
        if (names.length === 0) {
          setHint('这个文件夹的模板没有板块，载入后不会改变本篇');
          setLoadSource('');
          return;
        }
        const run = () => {
          const byName = new Map(blocks.map(block => [block.name, block.content]));
          const next = names.map(name => ({ name, content: byName.get(name) || '' }));
          for (const block of blocks) {
            if (!names.includes(block.name)) next.push({ name: block.name, content: block.content });
          }
          commit({ preface: parts.preface, blocks: next });
          setLoadSource('');
        };
        if (hasRealContent(text)) {
          setOpenConfirm({
            title: '从「' + source.name + '」载入板块',
            message: '会按这个模板重排本篇的板块（同名板块的正文保留，模板里没有的板块留在末尾）。确定载入？',
            actions: [{ label: '确定载入', primary: true, onClick: () => { setOpenConfirm(null); run(); } }],
          });
          return;
        }
        run();
      }
    }

    function Editor(props) {
      const folder = props.folder;
      const draft = props.draft;
      const [date, setDate] = useState(draft.date);
      const [title, setTitle] = useState(draft.title);
      const [text, setText] = useState(draft.text);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [hint, setHint] = useState('');
      const [dragActive, setDragActive] = useState(false);
      const [sectionsOpen, setSectionsOpen] = useState(false);
      const [topicOpen, setTopicOpen] = useState(false);
      const [topicQuery, setTopicQuery] = useState('');
      const [knownTags, setKnownTags] = useState([]);
      const [newSection, setNewSection] = useState('');
      const [templateSource, setTemplateSource] = useState('');
      const [dragIndex, setDragIndex] = useState(null);
      const [dropIndex, setDropIndex] = useState(null);
      const textareaRef = useRef(null);
      const fileInputRef = useRef(null);
      const pendingSelectionRef = useRef(null);
      const topicSelectionRef = useRef(null);
      const fileSelectionRef = useRef(null);
      const textRef = useRef(text);
      textRef.current = text;

      const parts = splitBody(text);
      const blocks = parts.blocks;

      useEffect(() => {
        const node = textareaRef.current;
        if (node === null) return;
        if (draft.caret !== null && draft.caret !== undefined) {
          node.focus();
          try { node.setSelectionRange(draft.caret, draft.caret); } catch { /* older engines */ }
        }
      }, [draft.caret]);

      useEffect(() => {
        if (hint === '') return undefined;
        const timer = setTimeout(() => setHint(''), 3600);
        return () => clearTimeout(timer);
      }, [hint]);

      useEffect(() => {
        const node = textareaRef.current;
        const selection = pendingSelectionRef.current;
        if (node === null || selection === null) return;
        pendingSelectionRef.current = null;
        node.focus();
        try { node.setSelectionRange(selection.start, selection.end); } catch { /* older engines */ }
      }, [text]);

      useEffect(() => {
        let live = true;
        get('entries').then(payload => {
          if (!live) return;
          const tags = [];
          for (const entry of payload.entries || []) {
            for (const tag of Array.isArray(entry.tags) ? entry.tags : tagsFromBody(entry.body || '')) if (!tags.includes(tag)) tags.push(tag);
          }
          setKnownTags(tags);
        }).catch(() => {});
        return () => { live = false; };
      }, []);

      function commit(nextParts) { setText(joinBody(nextParts)); }

      function applyEdit(result) {
        if (result === null) return;
        pendingSelectionRef.current = { start: result.start, end: result.end };
        textRef.current = result.text;
        setText(result.text);
      }

      function selectionNow() {
        const node = textareaRef.current;
        const value = textRef.current;
        return {
          start: node !== null && typeof node.selectionStart === 'number' ? node.selectionStart : value.length,
          end: node !== null && typeof node.selectionEnd === 'number' ? node.selectionEnd : value.length,
        };
      }

      function wrapBold() {
        const value = textRef.current;
        const { start, end } = selectionNow();
        let next;
        let nextStart;
        let nextEnd;
        if (start !== end) {
          const selected = value.slice(start, end);
          if (value.slice(start - 2, start) === '**' && value.slice(end, end + 2) === '**') {
            next = value.slice(0, start - 2) + selected + value.slice(end + 2);
            nextStart = start - 2; nextEnd = end - 2;
          } else {
            next = value.slice(0, start) + '**' + selected + '**' + value.slice(end);
            nextStart = start + 2; nextEnd = end + 2;
          }
        } else {
          next = value.slice(0, start) + '**加粗文字**' + value.slice(end);
          nextStart = start + 2; nextEnd = start + 6;
        }
        applyEdit({ text: next, start: nextStart, end: nextEnd });
      }

      function toggleLinePrefix(prefix, altPrefix) {
        const value = textRef.current;
        const { start, end } = selectionNow();
        const lineStart = value.lastIndexOf('\n', start - 1) + 1;
        const foundEnd = value.indexOf('\n', end);
        const lineEnd = foundEnd < 0 ? value.length : foundEnd;
        const lines = value.slice(lineStart, lineEnd).split('\n');
        const originalFirst = lines[0];
        const allHave = lines.every(line => line.startsWith(prefix) || (altPrefix && line.startsWith(altPrefix)));
        const nextLines = allHave
          ? lines.map(line => line.startsWith(prefix) ? line.slice(prefix.length) : altPrefix && line.startsWith(altPrefix) ? line.slice(altPrefix.length) : line)
          : lines.map(line => (line.startsWith(prefix) || (altPrefix && line.startsWith(altPrefix))) ? line : ((line === '' && lines.length === 1) ? prefix : prefix + line));
        const block = nextLines.join('\n');
        const next = value.slice(0, lineStart) + block + value.slice(lineEnd);
        let nextStart;
        let nextEnd;
        if (start === end) {
          const offset = Math.min(start - lineStart, originalFirst.length);
          nextStart = lineStart + Math.min(offset, nextLines[0].length);
          nextEnd = nextStart;
          if (start === lineStart && originalFirst === '' && !allHave) nextStart = nextEnd = lineStart + nextLines[0].length;
        } else {
          nextStart = lineStart; nextEnd = lineStart + block.length;
        }
        applyEdit({ text: next, start: nextStart, end: nextEnd });
      }

      function insertMarkdown(block, selection) {
        const source = textRef.current;
        const node = textareaRef.current;
        const start = selection ? selection.start : (node !== null ? node.selectionStart : source.length);
        const end = selection ? selection.end : (node !== null ? node.selectionEnd : start);
        const before = source.slice(0, start);
        const after = source.slice(end);
        const prefix = before === '' || before.endsWith('\n') ? '' : '\n';
        const suffix = after === '' || after.startsWith('\n') ? '' : '\n';
        const insertion = prefix + block + suffix;
        const next = before + insertion + after;
        const caret = before.length + insertion.length;
        applyEdit({ text: next, start: caret, end: caret });
      }

      function openTopicPicker() {
        topicSelectionRef.current = selectionNow();
        setTopicQuery('');
        setTopicOpen(true);
        setSectionsOpen(false);
      }

      function pickTopic(rawTag) {
        const tag = String(rawTag || '').replace(/^@+/, '').trim();
        if (!/^[\p{L}\p{N}_-]{1,24}$/u.test(tag)) {
          setError('话题只能包含文字、数字、下划线或连字符。');
          return;
        }
        const selection = topicSelectionRef.current || selectionNow();
        const source = textRef.current;
        const before = source.slice(0, selection.start);
        const needSpace = before.length > 0 && !/[\s（(【「『《，。；：、！？>"']$/.test(before);
        const insertion = (needSpace ? ' ' : '') + '@' + tag + ' ';
        const next = before + insertion + source.slice(selection.end);
        const caret = before.length + insertion.length;
        setTopicOpen(false);
        setTopicQuery('');
        applyEdit({ text: next, start: caret, end: caret });
      }

      function renameSection(index, name) {
        const next = blocks.map((block, position) => position === index ? { name, content: block.content } : block);
        commit({ preface: parts.preface, blocks: next });
      }

      function removeSection(index) {
        if (blocks.length <= 1) { setHint('至少要留一个板块'); return; }
        const next = blocks.slice();
        const removed = next.splice(index, 1)[0];
        let preface = parts.preface;
        const body = String(removed.content || '').trim();
        if (body !== '') {
          if (index > 0) {
            const previous = next[index - 1];
            previous.content = previous.content.trim() === '' ? body : previous.content.replace(/\s+$/, '') + '\n\n' + body;
          } else {
            preface = (preface.trim() === '' ? '' : preface.replace(/\s+$/, '') + '\n\n') + body;
          }
          setHint('已删除板块，正文并入上一段。');
        }
        commit({ preface, blocks: next });
      }

      function moveSection(from, to) {
        if (from === null || to === null || from === to) return;
        const next = blocks.slice();
        const moved = next.splice(from, 1)[0];
        next.splice(to, 0, moved);
        commit({ preface: parts.preface, blocks: next });
      }

      function addSection() {
        const clean = newSection.trim();
        if (clean === '') return;
        commit({ preface: parts.preface, blocks: blocks.concat([{ name: clean, content: '' }]) });
        setNewSection('');
      }

      function applyFolderTemplate(folderId) {
        const source = props.folders.find(candidate => candidate.id === folderId);
        if (source === undefined) return;
        const names = source.template.sections.map(section => section.name);
        if (names.length === 0) { setHint('这个文件夹的模板没有板块。'); setTemplateSource(''); return; }
        const byName = new Map(blocks.map(block => [block.name, block.content]));
        const next = names.map(name => ({ name, content: byName.get(name) || '' }));
        for (const block of blocks) if (!names.includes(block.name)) next.push(block);
        commit({ preface: parts.preface, blocks: next });
        setTemplateSource('');
        setHint('已载入「' + source.name + '」的板块，同名板块的正文保留了下来。');
      }

      async function saveAsTemplate() {
        setError('');
        try {
          await post('folders/update', {
            id: folder.id,
            sections: blocks.map((block, index) => ({ id: 's' + (index + 1), name: block.name })),
          });
          setHint('已存为该文件夹的默认模板：只影响之后新建的条目。');
        } catch (failure) {
          setError(failure.message);
        }
      }

      function dragHasFiles(event) {
        const dt = event && event.dataTransfer;
        if (!dt) return false;
        if (dt.files && dt.files.length > 0) return true;
        if (dt.types) for (let i = 0; i < dt.types.length; i += 1) if (dt.types[i] === 'Files') return true;
        return false;
      }

      async function handleFiles(fileList, pasted, savedSelection) {
        const files = Array.prototype.slice.call(fileList || []);
        if (files.length === 0) return;
        setError('');
        const snippets = [];
        const failures = [];
        for (let i = 0; i < files.length; i += 1) {
          const file = files[i];
          const displayName = file.name || '文件';
          setHint('正在导入 ' + (i + 1) + '/' + files.length + '：' + displayName);
          try {
            const suggestion = pasted ? pastedFileName(file) : (file.name || 'file');
            const saved = await uploadAsset(file, suggestion, date);
            snippets.push(markdownForAsset(saved));
          } catch (failure) {
            failures.push(displayName + '：' + (failure && failure.message ? failure.message : '导入失败'));
          }
        }
        if (snippets.length > 0) {
          insertMarkdown(snippets.join('\n'), savedSelection);
          setHint('已把 ' + snippets.length + ' 个文件存进日精进，引用已经插到正文里。');
        }
        if (failures.length > 0) setError('有 ' + failures.length + ' 个文件没有导入：' + failures.join('；'));
      }

      async function save() {
        if (!hasRealContent(text)) { setError('正文是空的，先写点内容再保存。'); return; }
        setBusy(true);
        setError('');
        try {
          const sections = blocks.map(block => block.name);
          const payload = await post('entry/save', {
            id: draft.entryId === null || draft.entryId === undefined ? undefined : draft.entryId,
            folder: folder.name,
            date,
            title,
            body: text,
            sections,
          });
          props.onSaved(payload.entry);
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
        }
      }

      const filteredTags = knownTags.filter(tag => topicQuery.trim() === '' || tag.toLowerCase().includes(topicQuery.trim().toLowerCase())).slice(0, 30);
      const exactTag = filteredTags.some(tag => tag.toLowerCase() === topicQuery.trim().toLowerCase());

      return h(
        React.Fragment,
        null,
        h('div', { className: 'dr-topbar' },
          h('button', { type: 'button', className: 'dr-iconBtn', title: '取消并返回', onClick: props.onCancel }, '←'),
          h('div', { className: 'dr-topbarMain' },
            h('h1', { className: 'dr-title' }, draft.entryId === null ? '新建日精进' : '编辑日精进'),
            h('span', { className: 'dr-sub' }, folder.name)),
          h('span', { className: 'dr-spacer' }),
          h('button', { type: 'button', className: 'dr-btn', onClick: props.onCancel }, '取消'),
          h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', disabled: busy, onClick: save }, busy ? '保存中…' : '保存')),
        h('div', { className: 'dr-scroll' },
          h('div', { className: 'dr-page' },
            h('div', { className: 'dr-editor dr-editorCompact' },
              error === '' ? null : h('div', { className: 'dr-error' }, error),
              hint === '' ? null : h('div', { className: 'dr-notice' }, h('span', { className: 'dr-noticeText' }, hint)),
              h('div', { className: 'dr-editorCard' },
                h('div', { className: 'dr-editorMeta' },
                  h('input', { className: 'dr-dateInput', type: 'date', value: date, 'aria-label': '日期', onChange: event => setDate(event.target.value) }),
                  h('input', { className: 'dr-titleInput', value: title, placeholder: '标题（可空）', 'aria-label': '标题', onChange: event => setTitle(event.target.value) })),
                h('div', { className: 'dr-editorToolbar' },
                  h('button', { type: 'button', className: 'dr-toolBtn', title: '加粗（Ctrl+B）', onClick: wrapBold }, 'B 加粗'),
                  h('button', { type: 'button', className: 'dr-toolBtn', title: '标题：把当前行变成小标题', onClick: () => toggleLinePrefix('## ') }, 'H 标题'),
                  h('button', { type: 'button', className: 'dr-toolBtn', title: '引用块：给当前行加上 >', onClick: () => toggleLinePrefix('> ') }, '❝ 引用'),
                  h('span', { className: 'dr-toolSep' }),
                  h('button', { type: 'button', className: 'dr-toolBtn' + (topicOpen ? ' dr-on' : ''), title: '插入话题', onClick: openTopicPicker }, '@ 话题'),
                  h('button', { type: 'button', className: 'dr-toolBtn', title: '待办：把当前行变成可勾选的待办', onClick: () => toggleLinePrefix('- [ ] ', '- [x] ') }, '☑ 待办'),
                  h('button', {
                    type: 'button', className: 'dr-toolBtn', title: '插入本地文件',
                    onClick: () => { fileSelectionRef.current = selectionNow(); if (fileInputRef.current !== null) fileInputRef.current.click(); },
                  }, '📎 文件'),
                  h('span', { className: 'dr-editorCount' }, text.length + ' 字符'),
                  h('button', { type: 'button', className: 'dr-sectionToggle' + (sectionsOpen ? ' dr-on' : ''), onClick: () => { setSectionsOpen(value => !value); setTopicOpen(false); } }, '▤ 板块 ' + blocks.length + ' ▾')),
                h('textarea', {
                  ref: textareaRef,
                  className: 'dr-editorArea' + (dragActive ? ' dr-textareaDrag' : ''),
                  value: text,
                  spellCheck: false,
                  'aria-label': '正文',
                  onChange: event => { textRef.current = event.target.value; setText(event.target.value); },
                  onKeyDown: event => {
                    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'b') { event.preventDefault(); wrapBold(); }
                  },
                  onPaste: event => {
                    const data = event.clipboardData;
                    if (!data || !data.items) return;
                    const files = [];
                    for (let i = 0; i < data.items.length; i += 1) {
                      const item = data.items[i];
                      if (item.kind === 'file') { const file = item.getAsFile(); if (file !== null) files.push(file); }
                    }
                    if (files.length === 0) return;
                    const plain = typeof data.getData === 'function' ? data.getData('text/plain') : '';
                    if (plain && plain.trim() !== '') return;
                    event.preventDefault();
                    const selection = selectionNow();
                    void handleFiles(files, true, selection);
                  },
                  onDragEnter: event => { if (!dragHasFiles(event)) return; event.preventDefault(); setDragActive(true); },
                  onDragOver: event => { if (!dragHasFiles(event)) return; event.preventDefault(); if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'; setDragActive(true); },
                  onDragLeave: () => setDragActive(false),
                  onDrop: event => {
                    if (!dragHasFiles(event)) return;
                    event.preventDefault(); setDragActive(false);
                    const files = event.dataTransfer && event.dataTransfer.files ? Array.from(event.dataTransfer.files) : [];
                    if (files.length > 0) { const selection = selectionNow(); void handleFiles(files, false, selection); }
                  },
                }),
                h('input', {
                  ref: fileInputRef, type: 'file', multiple: true, hidden: true,
                  onChange: event => {
                    const files = event.target.files ? Array.from(event.target.files) : [];
                    event.target.value = '';
                    void handleFiles(files, false, fileSelectionRef.current);
                  },
                }),
                topicOpen ? h('div', { className: 'dr-toolPopover dr-topicPop' },
                  h('div', { className: 'dr-popTitle' }, '@ 插入话题'),
                  h('input', {
                    className: 'dr-topicSearch', value: topicQuery, autoFocus: true, placeholder: '搜索或新建话题…',
                    onChange: event => setTopicQuery(event.target.value),
                    onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); if (topicQuery.trim() !== '') pickTopic(topicQuery); } if (event.key === 'Escape') setTopicOpen(false); },
                  }),
                  h('div', { className: 'dr-topicSuggest' },
                    topicQuery.trim() !== '' && !exactTag ? h('button', { type: 'button', className: 'dr-tag', onClick: () => pickTopic(topicQuery) }, '+ @' + topicQuery.trim()) : null,
                    filteredTags.map(tag => h('button', { key: tag, type: 'button', className: 'dr-tag', onClick: () => pickTopic(tag) }, '@' + tag)),
                    filteredTags.length === 0 && topicQuery.trim() === '' ? h('div', { className: 'dr-topicEmpty' }, '还没有话题，输入一个再回车。') : null),
                ) : null,
                sectionsOpen ? h('div', { className: 'dr-toolPopover dr-sectionPop' },
                  h('div', { className: 'dr-popTitle' }, '▤ 本篇板块'),
                  h('div', { className: 'dr-sectionList' },
                    blocks.map((block, index) => h('div', {
                      key: 'section-' + index,
                      className: 'dr-secRow',
                      draggable: true,
                      onDragStart: event => { event.dataTransfer.effectAllowed = 'move'; setDragIndex(index); },
                      onDragOver: event => { event.preventDefault(); setDropIndex(index); },
                      onDrop: event => { event.preventDefault(); moveSection(dragIndex, index); setDragIndex(null); setDropIndex(null); },
                      onDragEnd: () => { setDragIndex(null); setDropIndex(null); },
                    },
                    h('span', { className: 'dr-dragHandle', title: '拖动排序' }, '⋮⋮'),
                    h('input', { className: 'dr-secInput', value: block.name, 'aria-label': '板块名称', onChange: event => renameSection(index, event.target.value) }),
                    h('button', { type: 'button', className: 'dr-secRemove', title: '删除这个板块', onClick: () => removeSection(index) }, '×'))),
                  ),
                  h('div', { className: 'dr-addSectionRow' },
                    h('input', {
                      className: 'dr-secAddInput', value: newSection, placeholder: '添加板块…',
                      onChange: event => setNewSection(event.target.value),
                      onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); addSection(); } },
                    }),
                    h('button', { type: 'button', className: 'dr-btn', onClick: addSection }, '添加')),
                  h('div', { className: 'dr-popDivider' }),
                  h('div', { className: 'dr-popActions' },
                    h('select', { className: 'dr-templateSelect', value: templateSource, 'aria-label': '载入其他文件夹模板', onChange: event => { const value = event.target.value; setTemplateSource(value); if (value !== '') applyFolderTemplate(value); } },
                      h('option', { value: '' }, '载入其他文件夹模板…'),
                      props.folders.filter(candidate => candidate.id !== folder.id && candidate.builtin !== true).map(candidate => h('option', { key: candidate.id, value: candidate.id }, candidate.name))),
                    h('button', { type: 'button', className: 'dr-btn dr-btnQuiet', onClick: saveAsTemplate }, '存为默认模板')),
                ) : null,
              ),
            ),
          ),
        ),
      );
    }

    /* ---------------------------------------------------------------- */
    /* folder dialogs                                                   */
    /* ---------------------------------------------------------------- */

    function FolderDialog(props) {
      const folder = props.folder;
      const [name, setName] = useState(folder.name);
      const [color, setColor] = useState(folder.color);
      const [names, setNames] = useState(folder.template.sections.map(section => section.name));
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');

      const duplicate = props.folders.some(candidate => candidate.id !== folder.id && candidate.name === name.trim());
      const canSave = name.trim() !== '' && !duplicate && !busy;
      const templateEmpty = names.length < 1;

      async function submit(patch) {
        setBusy(true);
        setError('');
        try {
          await post('folders/update', Object.assign({ id: folder.id }, patch));
          props.onDone();
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
        }
      }

      if (props.kind === 'delete') {
        return h(
          Modal,
          { onClose: props.onClose },
          h('h2', { className: 'dr-modalTitle' }, '删除文件夹「' + folder.name + '」'),
          h('div', { className: 'dr-modalHint' },
            '只删除记录和索引，你的 .md 文件会进回收站（.daily-review/trash），不会消失。',
            h('br'),
            '这个文件夹下共有 ' + folder.count + ' 篇记录，会一起移入回收站，保留 7 天。'),
          error === '' ? null : h('div', { className: 'dr-error' }, error),
          h('div', { className: 'dr-modalActions' },
            h('button', { type: 'button', className: 'dr-btn', onClick: props.onClose }, '取消'),
            h('button', {
              type: 'button',
              className: 'dr-btn dr-btnDanger',
              disabled: busy,
              onClick: async () => {
                setBusy(true);
                setError('');
                try {
                  await post('folders/delete', { id: folder.id });
                  props.onDone();
                } catch (failure) {
                  setError(failure.message);
                } finally {
                  setBusy(false);
                }
              },
            }, busy ? '处理中…' : '删除'),
          ),
        );
      }

      if (props.kind === 'template') {
        return h(
          Modal,
          { onClose: props.onClose, wide: true },
          h('h2', { className: 'dr-modalTitle' }, '编辑「' + folder.name + '」的模板'),
          h('div', { className: 'dr-modalHint' }, '模板只决定新建时的初始骨架，不会改你已经写好的内容。'),
          h(TemplateEditor, { sections: folder.template.sections, onChange: setNames }),
          error === '' ? null : h('div', { className: 'dr-error' }, error),
          h('div', { className: 'dr-modalActions' },
            h('button', { type: 'button', className: 'dr-btn', onClick: props.onClose }, '取消'),
            h('button', {
              type: 'button',
              className: 'dr-btn dr-btnPrimary',
              disabled: templateEmpty || busy,
              onClick: () => submit({ sections: names.map((sectionName, index) => ({ id: 's' + index, name: sectionName })) }),
            }, busy ? '保存中…' : '保存模板'),
          ),
        );
      }

      return h(
        Modal,
        { onClose: props.onClose },
        h('h2', { className: 'dr-modalTitle' }, props.kind === 'color' ? '改颜色' : '改文件名'),
        h('div', { className: 'dr-field' },
          h('label', { className: 'dr-label' }, '名称'),
          h('input', { className: 'dr-input', value: name, autoFocus: true, onChange: event => setName(event.target.value) }),
          duplicate ? h('div', { className: 'dr-sub', style: { color: 'var(--dsw-alias-state-error-primary)' } }, '已经有同名文件夹了') : null,
          h('div', { className: 'dr-sub' }, '改名会移动目录；已有 .md 里的 folder 字段不追改，以目录为准。'),
        ),
        h('div', { className: 'dr-field' },
          h('label', { className: 'dr-label' }, '颜色'),
          h('div', { className: 'dr-palette' }, PALETTE.map(presetColor =>
            h('button', {
              key: presetColor,
              type: 'button',
              className: 'dr-color' + (presetColor === color ? ' dr-colorActive' : ''),
              style: { background: presetColor },
              onClick: () => setColor(presetColor),
            }))),
        ),
        error === '' ? null : h('div', { className: 'dr-error' }, error),
        h('div', { className: 'dr-modalActions' },
          h('button', { type: 'button', className: 'dr-btn', onClick: props.onClose }, '取消'),
          h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', disabled: !canSave, onClick: () => submit({ name: name.trim(), color }) }, busy ? '保存中…' : '保存'),
        ),
      );
    }

    /* ---------------------------------------------------------------- */
    /* root                                                             */
    /* ---------------------------------------------------------------- */

    function SummaryDialog(props) {
      const entry = props.entry;
      const initial = summaryTextOf(entry) === 'AI 正在整理摘要…' ? '' : (entry.summary || '');
      const [draft, setDraft] = useState(initial);
      const [generatedByAI, setGeneratedByAI] = useState(entry.summarySource !== 'user' && entry.summaryPending !== true);
      const [aiBusy, setAiBusy] = useState(false);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState('');
      const [note, setNote] = useState('');

      async function rewrite() {
        if (aiBusy) return;
        setAiBusy(true);
        setError('');
        setNote('');
        try {
          const payload = await post('entry/summary/rewrite', { id: entry.id, avoid: draft });
          const result = payload.result || {};
          if (typeof result.summary === 'string' && result.summary.trim() !== '') {
            setDraft(result.summary);
            setGeneratedByAI(true);
            if (result.degraded === true) setNote('DSH 模型暂时没响应，先用本地摘要兜底。');
          }
        } catch (failure) {
          setError(failure.message);
        } finally {
          setAiBusy(false);
        }
      }

      async function save() {
        const clean = draft.trim();
        if (clean === '') { setError('摘要不能为空。'); return; }
        if (clean === initial && generatedByAI === (entry.summarySource !== 'user')) { props.onClose(); return; }
        setBusy(true);
        setError('');
        try {
          const payload = await post('entry/summary/update', { id: entry.id, summary: clean, source: generatedByAI ? 'ai' : 'user' });
          props.onSaved(payload.entry);
          props.onClose();
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
        }
      }

      return h(
        Modal,
        { onClose: props.onClose },
        h('div', { className: 'dr-modalHead' },
          h('div', null,
            h('h2', { className: 'dr-modalTitle' }, '修改摘要'),
            h('div', { className: 'dr-modalSub' }, '文件夹列表和今日回看都会用这段摘要。可以自己改，也可以让 AI 重写。')),
          h('button', { type: 'button', className: 'dr-iconBtn', onClick: props.onClose, title: '关闭' }, '×')),
        h('textarea', {
          className: 'dr-textarea', rows: 4, maxLength: 500, value: draft, disabled: aiBusy, spellCheck: false,
          placeholder: '写一两句以后能帮你想起这篇内容的话…',
          onChange: event => { setDraft(event.target.value); setGeneratedByAI(false); },
        }),
        error === '' ? null : h('div', { className: 'dr-error', style: { marginTop: '12px', marginBottom: 0 } }, error),
        note === '' ? null : h('div', { className: 'dr-sub', style: { marginTop: '10px' } }, note),
        h('div', { className: 'dr-modalActions' },
          h('button', { type: 'button', className: 'dr-btn dr-btnQuiet', disabled: aiBusy, onClick: rewrite }, aiBusy ? '✦ AI 正在重写…' : '✦ AI 重写'),
          h('span', { className: 'dr-spacer' }),
          h('button', { type: 'button', className: 'dr-btn', disabled: busy || aiBusy, onClick: props.onClose }, '取消'),
          h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', disabled: busy || aiBusy, onClick: save }, busy ? '保存中…' : '保存')),
      );
    }

    function ReviewSettingsDialog(props) {
      const selectable = props.folders.filter(folder => folder.builtin !== true && folder.missing !== true);
      const allIds = selectable.map(folder => folder.id);
      const [enabled, setEnabled] = useState(props.preferences.reviewEnabled !== false);
      const [selected, setSelected] = useState(() => Array.isArray(props.preferences.allowedFolders) ? props.preferences.allowedFolders.filter(id => allIds.includes(id)) : allIds.slice());
      const [busy, setBusy] = useState(false);
      async function update(nextEnabled, nextSelected) {
        setBusy(true);
        try {
          const allowedFolders = allIds.every(id => nextSelected.includes(id)) && nextSelected.length === allIds.length ? null : nextSelected;
          props.onChange({ reviewEnabled: nextEnabled, allowedFolders });
        } finally {
          setBusy(false);
        }
      }
      function toggleEnabled() {
        const next = !enabled;
        setEnabled(next);
        void update(next, selected);
      }
      function toggleFolder(id) {
        const next = selected.includes(id) ? selected.filter(item => item !== id) : selected.concat([id]);
        setSelected(next);
        void update(enabled, next);
      }
      return h(
        Modal,
        { onClose: props.onClose },
        h('div', { className: 'dr-modalHead' },
          h('div', null,
            h('h2', { className: 'dr-modalTitle' }, '回顾设置'),
            h('div', { className: 'dr-modalSub' }, '总览底部每天挑一篇旧记录，帮你重新看见。')),
          h('button', { type: 'button', className: 'dr-iconBtn', onClick: props.onClose, title: '关闭' }, '×')),
        h('div', { className: 'dr-settingsRow' },
          h('div', null,
            h('div', { className: 'dr-settingsTitle' }, '显示回顾卡片'),
            h('div', { className: 'dr-settingsSub' }, '关掉后总览不再显示，也不占位置。')),
          h('button', { type: 'button', className: 'dr-toggle' + (enabled ? ' dr-on' : ''), role: 'switch', 'aria-checked': enabled, 'aria-label': '显示回顾卡片', disabled: busy, onClick: toggleEnabled })),
        h('div', { className: 'dr-settingsHead' },
          h('div', { className: 'dr-settingsTitle' }, '允许出现的文件夹 ', h('span', { className: 'dr-settingsSub' }, '已选 ' + selected.length + ' / ' + allIds.length)),
          h('div', null,
            h('button', { type: 'button', className: 'dr-linkBtn', disabled: busy, onClick: () => { setSelected(allIds.slice()); void update(enabled, allIds.slice()); } }, '全选'),
            h('button', { type: 'button', className: 'dr-linkBtn', disabled: busy, onClick: () => { setSelected([]); void update(enabled, []); } }, '清空'))),
        h('div', { className: 'dr-folderOpts' + (enabled ? '' : ' dr-disabled') },
          selectable.map(folder => {
            const on = selected.includes(folder.id);
            return h('button', { key: folder.id, type: 'button', className: 'dr-folderOpt' + (on ? ' dr-selected' : ''), role: 'checkbox', 'aria-checked': on, onClick: () => toggleFolder(folder.id) },
              colorDot(folder.color), h('span', { style: { flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } }, folder.name),
              h('span', { className: 'dr-optCheck' }, on ? '✓' : ''));
          })),
        h('div', { className: 'dr-modalActions' },
          h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', onClick: props.onClose }, '完成')),
      );
    }

    function AiTopicsDialog(props) {
      const [stage, setStage] = useState('analyzing');
      const [items, setItems] = useState([]);
      const [excluded, setExcluded] = useState(() => new Set());
      const [removed, setRemoved] = useState(() => new Set());
      const [result, setResult] = useState(null);
      const [error, setError] = useState('');
      const [attempt, setAttempt] = useState(0);
      const [vocabulary, setVocabulary] = useState([]);
      const [planDegraded, setPlanDegraded] = useState(false);

      useEffect(() => {
        let live = true;
        setStage('analyzing');
        setError('');
        post('topics/suggest', { scope: props.scope === 'all' ? 'all' : 'folder', folder: props.folderName }).then(payload => {
          if (!live) return;
          const list = (payload.items || []).map(item => ({ ...item, included: true }));
          setItems(list);
          setVocabulary(Array.isArray(payload.vocabulary) ? payload.vocabulary : []);
          setPlanDegraded(payload.planDegraded === true);
          setExcluded(new Set());
          setRemoved(new Set());
          setStage(list.length === 0 ? 'empty' : 'review');
        }).catch(failure => {
          if (!live) return;
          setError(failure.message);
          setStage('error');
        });
        return () => { live = false; };
      }, [props.scope, props.folderName, attempt]);

      const activeRows = items.map(item => {
        const tags = (item.tags || []).filter(tag => !removed.has(item.id + '|' + tag));
        const standalone = Array.isArray(item.standaloneTags) ? item.standaloneTags : [];
        const sameAsOld = standalone.length > 0 && standalone.length === tags.length && standalone.every(tag => tags.includes(tag));
        return { ...item, activeTags: tags, standalone, sameAsOld, active: item.included && !excluded.has(item.id) && (tags.length > 0 || (standalone.length > 0 && !sameAsOld)) && (!sameAsOld || tags.length > 0) };
      });
      const selectedRows = activeRows.filter(row => row.active);
      const totalTags = selectedRows.reduce((sum, row) => sum + row.activeTags.length, 0);
      const totalRemoved = selectedRows.reduce((sum, row) => sum + (row.sameAsOld ? 0 : row.standalone.length), 0);

      async function apply() {
        if (selectedRows.length === 0) return;
        setStage('applying');
        setError('');
        try {
          const payload = await post('topics/apply', { items: selectedRows.map(row => ({ id: row.id, tags: row.activeTags })), vocabulary });
          setResult(payload.result || { entries: 0, tags: 0, removed: 0 });
          setStage('done');
          props.onApplied();
        } catch (failure) {
          setError(failure.message);
          setStage('review');
        }
      }

      let body = null;
      if (stage === 'analyzing') {
        body = h('div', { className: 'dr-aiProgress' }, h('div', null, '✦'), h('div', null, '先通读全部笔记，定下全局话题表，再逐篇归类…'), h('div', { className: 'dr-progressBar' }, h('span', { style: { width: '48%' } })));
      } else if (stage === 'error') {
        body = h('div', { className: 'dr-aiProgress' }, h('div', null, error || '分析没有成功。'), h('button', { type: 'button', className: 'dr-btn', onClick: () => setAttempt(value => value + 1) }, '重试'));
      } else if (stage === 'empty') {
        body = h('div', { className: 'dr-aiDone' }, h('div', { className: 'dr-doneIcon' }, '✓'), h('div', { className: 'dr-doneTitle' }, '没有需要整理的条目'), h('div', { className: 'dr-doneText' }, '当前范围内没有条目。'));
      } else if (stage === 'done') {
        const changed = result ? result.entries : 0;
        const added = result ? result.tags : 0;
        const removedCount = result && Number.isFinite(result.removed) ? result.removed : 0;
        body = h('div', { className: 'dr-aiDone' },
          h('div', { className: 'dr-doneIcon' }, '✓'),
          h('div', { className: 'dr-doneTitle' }, '已整理 ' + changed + ' 篇，写入 ' + added + ' 个话题'),
          h('div', { className: 'dr-doneText' }, '本次通读后把话题库定为 ' + (vocabulary.length || 0) + ' 个受控话题。' + (removedCount > 0 ? '同时清掉了 ' + removedCount + ' 个零散旧标签。' : '') + '现在可以直接按 @话题 搜索。'));
      } else if (stage === 'applying') {
        body = h('div', { className: 'dr-aiProgress' }, h('div', null, '✦'), h('div', null, '正在把话题写回旧条目…'));
      } else {
        body = h(React.Fragment, null,
          h('div', { className: 'dr-aiPlan' },
            h('div', { className: 'dr-aiPlanTitle' }, '本次通读全部 ' + items.length + ' 篇后定下的话题表（' + vocabulary.length + ' 个）' + (planDegraded ? ' · 模型未返回，暂用当前话题库' : '')),
            h('div', { className: 'dr-aiPlanChips' }, vocabulary.map(topic => h('span', { key: topic.name, className: 'dr-tag dr-tagStatic' }, '@' + topic.name)))),
          h('div', { className: 'dr-aiSummaryLine' }, '✦ 已选 ', h('strong', null, String(selectedRows.length)), ' 篇 · 保留 ', h('strong', null, String(totalTags)), ' 个受控话题', totalRemoved > 0 ? ' · 清掉 ' + totalRemoved + ' 个零散旧标签' : ''),
          error === '' ? null : h('div', { className: 'dr-error' }, error),
          h('div', { className: 'dr-aiList' }, activeRows.map(row => {
            const tags = row.activeTags;
            const checked = row.active;
            return h('div', { key: row.id, className: 'dr-aiItem' + (checked ? '' : ' dr-off') },
              h('input', {
                type: 'checkbox', className: 'dr-aiCheck', checked, 'aria-label': '为这篇添加话题',
                onChange: event => {
                  const on = event.target.checked;
                  setExcluded(prev => { const next = new Set(prev); if (on) next.delete(row.id); else next.add(row.id); return next; });
                },
              }),
              h('div', { className: 'dr-aiItemMain' },
                h('div', { className: 'dr-aiMeta' }, h('span', null, row.folder), h('span', null, '·'), h('span', null, row.date)),
                h('div', { className: 'dr-aiTitle' }, row.title || '（无标题）'),
                h('div', { className: 'dr-aiExcerpt' }, row.excerpt || ''),
                row.standalone.length > 0 ? h('div', { className: 'dr-aiOldTags' }, row.sameAsOld ? '已有话题：' : '原话题：', row.standalone.slice(0, 8).map(tag => ' @' + tag).join(' '), row.standalone.length > 8 ? ' …一共 ' + row.standalone.length + ' 个' : '') : null,
                h('div', { className: 'dr-aiTags' }, tags.length === 0 ? h('span', { className: 'dr-sub', style: { fontSize: '12px' } }, '已移走全部话题') : tags.map(tag => h('span', { key: tag, className: 'dr-aiChip' }, '@' + tag, h('button', {
                  type: 'button', className: 'dr-aiChipX', title: '不要这个话题',
                  onClick: () => setRemoved(prev => { const next = new Set(prev); next.add(row.id + '|' + tag); return next; }),
                }, '×'))))));
          })));
      }

      const footer = stage === 'review'
        ? h('div', { className: 'dr-modalActions' },
          h('button', { type: 'button', className: 'dr-btn', onClick: props.onClose }, '取消'),
          h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', disabled: selectedRows.length === 0, onClick: apply }, '一键整理（' + totalTags + ' 个话题）'))
        : stage === 'done' || stage === 'empty' || stage === 'error'
          ? h('div', { className: 'dr-modalActions' }, h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', onClick: props.onClose }, '完成'))
          : h('div', { className: 'dr-modalActions' }, h('button', { type: 'button', className: 'dr-btn', onClick: props.onClose }, '取消'));

      return h(
        Modal,
        { onClose: props.onClose, wide: stage === 'review' },
        h('div', { className: 'dr-modalHead' },
          h('div', null,
            h('h2', { className: 'dr-modalTitle' }, '整理话题'),
            h('div', { className: 'dr-modalSub' }, '先通读范围内全部笔记，定下一套全局话题表（默认建议 40 个左右，不设硬上限）；再逐篇只从这张表里挑 1～2 个。看完对照再确认写入。')),
          h('button', { type: 'button', className: 'dr-iconBtn', onClick: props.onClose, title: '关闭' }, '×')),
        body,
        footer,
      );
    }

    function TopicSettingsDialog(props) {
      const [topics, setTopics] = useState([]);
      const [defaults, setDefaults] = useState([]);
      const [recommendedTopics, setRecommendedTopics] = useState(40);
      const [loading, setLoading] = useState(true);
      const [name, setName] = useState('');
      const [group, setGroup] = useState('主题');
      const [error, setError] = useState('');
      const [busy, setBusy] = useState(false);

      useEffect(() => {
        let live = true;
        get('topics/vocabulary').then(payload => {
          if (!live) return;
          setTopics(Array.isArray(payload.topics) ? payload.topics : []);
          setDefaults(Array.isArray(payload.defaults) ? payload.defaults : []);
          if (Number.isFinite(payload.recommendedTopics)) setRecommendedTopics(payload.recommendedTopics);
          setLoading(false);
        }).catch(failure => {
          if (!live) return;
          setError(failure.message);
          setLoading(false);
        });
        return () => { live = false; };
      }, []);

      function addTopic() {
        const clean = name.replace(/^[@#\s]+/, '').replace(/\s+/g, '').slice(0, 16);
        if (!/^[\p{L}\p{N}_-]{1,16}$/u.test(clean)) { setError('话题只能包含文字、数字、下划线或连字符，最多 16 个字。'); return; }
        if (topics.some(topic => topic.name === clean)) { setError('这个话题已经在话题库里了。'); return; }
        setTopics(topics.concat([{ name: clean, group }]));
        setName('');
        setError('');
      }

      async function save() {
        if (topics.length === 0) { setError('话题库至少保留一个话题。'); return; }
        setBusy(true);
        setError('');
        try {
          const payload = await post('topics/vocabulary/update', { topics });
          if (props.onSaved) props.onSaved(payload.topics || topics);
          props.onClose();
        } catch (failure) {
          setError(failure.message);
        } finally {
          setBusy(false);
        }
      }

      return h(
        Modal,
        { onClose: props.onClose },
        h('div', { className: 'dr-modalHead' },
          h('div', null,
            h('h2', { className: 'dr-modalTitle' }, '话题库'),
            h('div', { className: 'dr-modalSub' }, 'AI 只从这里挑话题，每篇最多 2 个。先定少量常用话题，以后找旧笔记才找得回来。')),
          h('button', { type: 'button', className: 'dr-iconBtn', onClick: props.onClose, title: '关闭' }, '×')),
        loading
          ? h('div', { className: 'dr-loading' }, '正在读取话题库…')
          : h(React.Fragment, null,
            ['主题', '类型'].map(kind => h('div', { key: kind, className: 'dr-vocabGroup' },
              h('div', { className: 'dr-label', style: { marginBottom: '6px' } }, kind),
              h('div', { className: 'dr-vocabChips' },
                topics.map((topic, index) => topic.group === kind ? h('span', { key: topic.name, className: 'dr-aiChip' }, '@' + topic.name, h('button', { type: 'button', className: 'dr-aiChipX', title: '从话题库移除', onClick: () => setTopics(topics.filter((_, at) => at !== index)) }, '×')) : null),
                topics.some(topic => topic.group === kind) ? null : h('span', { className: 'dr-sub', style: { fontSize: '12px' } }, '这一类还没有话题')))),
            h('div', { className: 'dr-vocabAdd' },
              h('input', { className: 'dr-input', value: name, placeholder: '新话题，例如「复盘」', onChange: event => setName(event.target.value), onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); addTopic(); } } }),
              h('select', { className: 'dr-select', value: group, 'aria-label': '话题分组', onChange: event => setGroup(event.target.value) }, ['主题', '类型'].map(kind => h('option', { key: kind, value: kind }, kind))),
              h('button', { type: 'button', className: 'dr-btn', onClick: addTopic }, '添加')),
            h('div', { className: 'dr-sub', style: { marginTop: '8px', lineHeight: 1.65 } }, '当前 ' + topics.length + ' 个话题。默认建议大约 ' + recommendedTopics + ' 个，可按实际需要增减，没有硬性上限。'),
            error === '' ? null : h('div', { className: 'dr-error', style: { marginTop: '12px', marginBottom: 0 } }, error)),
        h('div', { className: 'dr-modalActions' },
          h('button', { type: 'button', className: 'dr-btn dr-btnQuiet', onClick: () => { setTopics(defaults.map(topic => ({ ...topic }))); setError(''); } }, '恢复默认话题',
          ),
          h('span', { className: 'dr-spacer' }),
          h('button', { type: 'button', className: 'dr-btn', onClick: props.onClose }, '取消'),
          h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', disabled: busy || loading, onClick: save }, busy ? '保存中…' : '保存')),
      );
    }

    function BackfillSummaryDialog(props) {
      const [status, setStatus] = useState(null);
      const [error, setError] = useState('');
      const [cancelling, setCancelling] = useState(false);
      const onFinishedRef = useRef(props.onFinished);
      onFinishedRef.current = props.onFinished;

      useEffect(() => {
        let live = true;
        let timer = null;
        let notified = false;
        async function poll() {
          try {
            const payload = await get('summaries/backfill/status');
            if (!live) return;
            const next = payload.status;
            setStatus(next);
            if (next.running) {
              timer = setTimeout(poll, 650);
            } else if (!notified) {
              notified = true;
              if (typeof onFinishedRef.current === 'function') onFinishedRef.current(next);
            }
          } catch (failure) {
            if (live) setError(failure.message);
          }
        }
        post('summaries/backfill/start', {}).then(payload => {
          if (!live) return;
          setStatus(payload.status);
          if (payload.status.running) timer = setTimeout(poll, 450);
          else if (!notified) { notified = true; if (typeof onFinishedRef.current === 'function') onFinishedRef.current(payload.status); }
        }).catch(failure => { if (live) setError(failure.message); });
        return () => { live = false; if (timer !== null) clearTimeout(timer); };
      }, []);

      async function cancelJob() {
        setCancelling(true);
        try {
          const payload = await post('summaries/backfill/cancel', {});
          setStatus(payload.status);
        } catch (failure) {
          setError(failure.message);
        }
      }

      const running = status !== null && status.running === true;
      const total = status ? status.total : 0;
      const done = status ? status.done : 0;
      const percent = total > 0 ? Math.round(done / total * 100) : 100;
      let body = null;
      if (error !== '') {
        body = h('div', { className: 'dr-error' }, error);
      } else if (status === null) {
        body = h('div', { className: 'dr-aiProgress' }, h('div', null, '✦'), h('div', null, '正在检查哪些旧笔记还没有摘要…'));
      } else if (running) {
        body = h('div', { className: 'dr-aiProgress' },
          h('div', { className: 'dr-doneIcon', style: { marginBottom: 0 } }, '✦'),
          h('div', null, status.cancelRequested ? '正在收尾当前这一篇…' : '正在给旧笔记补 AI 摘要'),
          h('div', { className: 'dr-progressBar' }, h('span', { style: { width: Math.max(2, percent) + '%' } })),
          h('div', { className: 'dr-sub' }, '已处理 ' + done + ' / ' + total + ' 篇' + (status.currentTitle ? ' · ' + status.currentTitle : '')),
          h('div', { className: 'dr-sub', style: { fontSize: '12px' } }, '只补缺失的摘要；你手动改过的「我的摘要」会跳过。'));
      } else {
        body = h('div', { className: 'dr-aiDone' },
          h('div', { className: 'dr-doneIcon' }, '✓'),
          h('div', { className: 'dr-doneTitle' }, total === 0 ? '没有需要补摘要的旧条目' : (status.cancelRequested ? '已停止补全' : '旧摘要补全完成')),
          h('div', { className: 'dr-doneText' }, total === 0 ? '所有旧笔记都已经有 AI 摘要，或者你手动改过摘要。' : '共处理 ' + done + ' / ' + total + ' 篇：AI 摘要 ' + status.ai + ' 篇，本地兜底 ' + status.local + ' 篇' + (status.failed > 0 ? '，失败 ' + status.failed + ' 篇' : '') + '。' + (status.local > 0 ? '本地兜底说明当时 DSH 模型没有返回，可以稍后再点一次重试。' : '')));
      }

      return h(
        Modal,
        { onClose: props.onClose },
        h('div', { className: 'dr-modalHead' },
          h('div', null,
            h('h2', { className: 'dr-modalTitle' }, '补全旧摘要'),
            h('div', { className: 'dr-modalSub' }, '给还没有 AI 摘要的旧 Markdown 逐篇补上一两句摘要。只写摘要字段，不改正文。')),
          h('button', { type: 'button', className: 'dr-iconBtn', onClick: props.onClose, title: '关闭' }, '×')),
        body,
        h('div', { className: 'dr-modalActions' },
          running
            ? h(React.Fragment, null,
              h('button', { type: 'button', className: 'dr-btn dr-btnQuiet', disabled: cancelling || (status && status.cancelRequested), onClick: cancelJob }, status && status.cancelRequested ? '正在取消…' : '取消任务'),
              h('span', { className: 'dr-spacer' }),
              h('button', { type: 'button', className: 'dr-btn', onClick: props.onClose }, '先关掉，后台继续'))
            : h('button', { type: 'button', className: 'dr-btn dr-btnPrimary', onClick: props.onClose }, '完成')),
      );
    }

    function Root() {
      const [view, setView] = useState(nav.view);
      const [overview, setOverview] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [dragId, setDragId] = useState(null);
      const [createOpen, setCreateOpen] = useState(false);
      const [dialog, setDialog] = useState(null);
      const [current, setCurrent] = useState(null);
      const [draft, setDraft] = useState(null);
      const [copied, setCopied] = useState(false);
      const [preferences, setPreferences] = useState({ reviewEnabled: true, allowedFolders: null });
      const [reviewEntry, setReviewEntry] = useState(null);
      const [reviewLoading, setReviewLoading] = useState(false);
      const [refreshTick, setRefreshTick] = useState(0);

      const goto = useCallback(next => {
        nav.view = next;
        setView(next);
      }, []);

      const loadOverview = useCallback(async () => {
        setLoading(true);
        setError('');
        try {
          setOverview(await get('overview'));
        } catch (failure) {
          setError(failure.message);
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => { void loadOverview(); }, [loadOverview]);

      const ensureSummaryFor = useCallback(async entry => {
        if (entry === null || entry === undefined) return null;
        if (entry.summaryPending === true || entry.summarySource === 'user' || (typeof entry.summary === 'string' && entry.summary.trim() !== '')) return entry;
        try {
          const payload = await post('entry/summary/ensure', { id: entry.id });
          return payload.entry;
        } catch {
          return entry;
        }
      }, []);

      const loadReview = useCallback(async () => {
        setReviewLoading(true);
        try {
          const prefPayload = await get('preferences');
          const prefs = prefPayload.preferences || { reviewEnabled: true, allowedFolders: null };
          setPreferences(prefs);
          if (prefs.reviewEnabled === false) { setReviewEntry(null); return; }
          const payload = await get('review');
          setReviewEntry(await ensureSummaryFor(payload.entry || null));
        } catch (failure) {
          setError(failure.message);
          setReviewEntry(null);
        } finally {
          setReviewLoading(false);
        }
      }, [ensureSummaryFor]);

      useEffect(() => { void loadReview(); }, [loadReview]);

      useEffect(() => {
        if (current === null || current.summaryPending !== true) return undefined;
        let live = true;
        const timer = setInterval(async () => {
          try {
            const payload = await get('entry', { id: current.id });
            if (!live) return;
            setCurrent(payload.entry);
            if (payload.entry.summaryPending !== true) clearInterval(timer);
          } catch {
            /* try again on the next tick */
          }
        }, 1300);
        return () => { live = false; clearInterval(timer); };
      }, [current === null ? null : current.id, current === null ? false : current.summaryPending === true]);

      useEffect(() => {
        if (reviewEntry === null || reviewEntry.summaryPending !== true) return undefined;
        let live = true;
        const timer = setInterval(async () => {
          try {
            const payload = await get('entry', { id: reviewEntry.id });
            if (!live) return;
            setReviewEntry(payload.entry);
            if (payload.entry.summaryPending !== true) clearInterval(timer);
          } catch {
            /* retry next tick */
          }
        }, 1300);
        return () => { live = false; clearInterval(timer); };
      }, [reviewEntry === null ? null : reviewEntry.id, reviewEntry === null ? false : reviewEntry.summaryPending === true]);

      const folders = overview === null ? [] : overview.folders;
      const activeFolder = (view.kind === 'folder' || view.kind === 'read' || view.kind === 'edit')
        ? folders.find(candidate => candidate.name === view.folderName) || null
        : null;

      async function openEntry(entry) {
        setError('');
        try {
          const payload = await get('entry', { id: entry.id });
          const ready = await ensureSummaryFor(payload.entry);
          setCurrent(ready);
          goto({ kind: 'read', folderName: ready.folder, entryId: ready.id });
        } catch (failure) {
          setError(failure.message);
        }
      }

      async function openById(id) {
        const payload = await get('entry', { id });
        const ready = await ensureSummaryFor(payload.entry);
        setCurrent(ready);
        goto({ kind: 'read', folderName: ready.folder, entryId: ready.id });
      }

      function newEntry(folderName, date) {
        const target = folders.find(candidate => candidate.name === folderName);
        if (target === undefined) return;
        const text = skeletonOf(target.template.sections);
        setDraft({
          token: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
          entryId: null,
          date,
          title: '',
          text,
          caret: caretAfterFirstSection(text),
        });
        goto({ kind: 'edit', folderName, entryId: null });
      }

      function editCurrent() {
        if (current === null) return;
        setDraft({
          token: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
          entryId: current.id,
          date: current.date,
          title: current.title,
          text: current.body,
          caret: null,
        });
        goto({ kind: 'edit', folderName: current.folder, entryId: current.id });
      }

      async function handleSaved(entry) {
        setCurrent(entry);
        setError('');
        await loadOverview();
        goto({ kind: 'read', folderName: entry.folder, entryId: entry.id });
      }

      async function nextReview() {
        if (reviewLoading) return;
        setReviewLoading(true);
        try {
          const payload = await post('review/next', {});
          setReviewEntry(await ensureSummaryFor(payload.entry || null));
        } catch (failure) {
          setError(failure.message);
        } finally {
          setReviewLoading(false);
        }
      }

      async function openReviewEntry(entry) {
        try {
          await post('review/seen', { id: entry.id });
          await openById(entry.id);
        } catch (failure) {
          setError(failure.message);
        }
      }

      async function updatePreferences(patch) {
        try {
          const payload = await post('preferences/update', patch);
          const prefs = payload.preferences;
          setPreferences(prefs);
          if (prefs.reviewEnabled === false) setReviewEntry(null);
          else {
            const currentPrefs = await get('preferences');
            setPreferences(currentPrefs.preferences || prefs);
            const review = await get('review');
            setReviewEntry(await ensureSummaryFor(review.entry || null));
          }
        } catch (failure) {
          setError(failure.message);
        }
      }

      function handleSummarySaved(entry) {
        setCurrent(previous => previous !== null && previous.id === entry.id ? entry : previous);
        setReviewEntry(previous => previous !== null && previous.id === entry.id ? entry : previous);
      }

      async function toggleTask(lineNumber) {
        if (current === null) return;
        const snapshot = current;
        const lines = snapshot.body.replace(/\r\n/g, '\n').split('\n');
        const line = lines[lineNumber];
        if (line === undefined) return;
        if (/^(\s*[-*]\s+)\[ \](\s+.*)$/.test(line)) lines[lineNumber] = line.replace(/^(\s*[-*]\s+)\[ \](\s+.*)$/, '$1[x]$2');
        else if (/^(\s*[-*]\s+)\[[xX]\](\s+.*)$/.test(line)) lines[lineNumber] = line.replace(/^(\s*[-*]\s+)\[[xX]\](\s+.*)$/, '$1[ ]$2');
        else return;
        const body = lines.join('\n');
        setCurrent({ ...snapshot, body });
        try {
          const payload = await post('entry/save', { id: snapshot.id, folder: snapshot.folder, date: snapshot.date, title: snapshot.title, body, sections: snapshot.sections });
          setCurrent(payload.entry);
        } catch (failure) {
          setCurrent(snapshot);
          setError(failure.message);
        }
      }

      async function carryTodos(entry) {
        if (entry === null) return;
        const tasks = openTasksOf(entry.body);
        if (tasks.length === 0) { setError('这篇没有未完成的待办。'); return; }
        const targetDate = shiftDateKey(entry.date, 1);
        setError('');
        try {
          const list = await get('entries', { folder: entry.folder, from: targetDate, to: targetDate });
          let target = null;
          const sameDay = (list.entries || []).find(item => item.date === targetDate);
          if (sameDay !== undefined) {
            const payload = await get('entry', { id: sameDay.id });
            target = payload.entry;
          }
          const folder = activeFolder || folders.find(item => item.name === entry.folder);
          let baseBody = target === null ? skeletonOf(folder === null ? [] : folder.template.sections.map(section => section.name)) : target.body;
          if (target === null && folder !== null && !folder.template.sections.some(section => section.name === '待办')) baseBody = (baseBody.trim() === '' ? '' : baseBody.replace(/\n*$/, '\n\n')) + '\n## 待办\n\n';
          const merged = appendTasksToBody(baseBody, tasks);
          const payload = await post('entry/save', {
            id: target === null ? undefined : target.id,
            folder: entry.folder,
            date: targetDate,
            title: target === null ? '' : target.title,
            body: merged.added > 0 ? merged.body : baseBody,
            sections: target === null ? undefined : target.sections,
          });
          const saved = payload.entry;
          setCurrent(saved);
          setDialog(null);
          await loadOverview();
          goto({ kind: 'read', folderName: saved.folder, entryId: saved.id });
        } catch (failure) {
          setError(failure.message);
          setDialog(null);
        }
      }

      async function copyCurrent() {
        if (current === null) return;
        try {
          await navigator.clipboard.writeText(current.body);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          setError('复制失败：浏览器拒绝了剪贴板权限。');
        }
      }

      /** Export every entry of one folder into a single Markdown file. */
      async function exportFolder(folder) {
        setError('');
        try {
          const list = await get('entries', { folder: folder.name });
          const full = await Promise.all(list.entries.map(entry => get('entry', { id: entry.id })));
          const markdown = full.map(item => buildEntryMarkdown(item.entry)).join('\n\n---\n\n');
          const name = folder.name + '-日精进-' + todayKey() + '.md';
          const ok = downloadText(name, '# ' + folder.name + ' · 日精进导出\n\n' + markdown);
          if (!ok) setError('导出失败：当前环境不支持下载。');
        } catch (failure) {
          setError(failure.message);
        }
      }

      function handleDrop(targetId) {
        if (dragId === null || overview === null) return;
        const ids = overview.folders.map(folder => folder.id);
        const from = ids.indexOf(dragId);
        const to = ids.indexOf(targetId);
        setDragId(null);
        if (from < 0 || to < 0 || from === to) return;
        const nextIds = ids.slice();
        nextIds.splice(from, 1);
        nextIds.splice(to, 0, dragId);
        const byId = new Map(overview.folders.map(folder => [folder.id, folder]));
        setOverview({
          ...overview,
          folders: nextIds.map((id, index) => ({ ...byId.get(id), order: index })),
        });
        post('folders/reorder', { ids: nextIds })
          .then(() => loadOverview())
          .catch(failure => setError(failure.message));
      }

      let body = null;
      if (view.kind === 'read' && current !== null) {
        body = h(Reader, {
          entry: current,
          copied,
          onBack: () => goto({ kind: 'folder', folderName: current.folder }),
          onEdit: editCurrent,
          onCopy: copyCurrent,
          onDelete: () => setDialog({ kind: 'entry-delete' }),
          onEditSummary: target => setDialog({ kind: 'summary', entry: target }),
          onToggleTask: toggleTask,
          onCarry: target => {
            const tasks = openTasksOf(target.body);
            if (tasks.length === 0) return;
            const targetDate = shiftDateKey(target.date, 1);
            setDialog({ kind: 'carry', entry: target, tasks, targetDate });
          },
          onSearchTag: tag => goto({ kind: 'folder', folderName: current.folder, searchQuery: '@' + tag, searchScope: 'all' }),
        });
      } else if (view.kind === 'edit' && draft !== null && activeFolder !== null) {
        body = h(Editor, {
          key: draft.token,
          folder: activeFolder,
          folders,
          draft,
          onCancel: () => {
            if (current !== null && current.id === draft.entryId) goto({ kind: 'read', folderName: current.folder, entryId: current.id });
            else goto({ kind: 'folder', folderName: activeFolder.name });
          },
          onSaved: handleSaved,
        });
      } else if (view.kind === 'folder' && activeFolder !== null) {
        body = h(FolderView, {
          key: activeFolder.name + ':' + refreshTick + ':' + (view.searchQuery || '') + ':' + (view.searchScope || 'folder'),
          folder: activeFolder,
          initialQuery: view.searchQuery || '',
          initialScope: view.searchScope || 'folder',
          onBack: () => { void loadOverview(); goto({ kind: 'overview' }); },
          onOpen: openEntry,
          onOpenById: openById,
          onNew: date => newEntry(activeFolder.name, date),
          onExport: exportFolder,
          onFolderAction: kind => setDialog({ kind, folder: activeFolder }),
          onAiTopics: folderName => setDialog({ kind: 'aiTopics', scope: 'folder', folderName }),
          onTopicSettings: () => setDialog({ kind: 'topicSettings' }),
        });
      } else {
        body = h(Overview, {
          data: overview,
          loading,
          error,
          dragId,
          onCreate: () => setCreateOpen(true),
          onOpen: folder => goto({ kind: 'folder', folderName: folder.name }),
          onDragStart: setDragId,
          onDrop: handleDrop,
          onDragEnd: () => setDragId(null),
          onRename: folder => setDialog({ kind: 'rename', folder }),
          onColor: folder => setDialog({ kind: 'color', folder }),
          onTemplate: folder => setDialog({ kind: 'template', folder }),
          onExport: exportFolder,
          onDelete: folder => setDialog({ kind: 'delete', folder }),
          onSettings: () => setDialog({ kind: 'reviewSettings' }),
          onAiTopics: () => setDialog({ kind: 'aiTopics', scope: 'all', folderName: null }),
          onBackfillSummaries: () => setDialog({ kind: 'backfillSummary' }),
          reviewEntry,
          reviewLoading,
          onNextReview: nextReview,
          onEditSummary: entry => setDialog({ kind: 'summary', entry }),
          onOpenReview: openReviewEntry,
        });
      }

      return h(
        'div',
        { className: 'dr-panel' },
        body,
        createOpen
          ? h(CreateFolderModal, {
            existing: folders.map(folder => folder.name),
            nextOrder: folders.length,
            onClose: () => setCreateOpen(false),
            onCreated: async () => {
              setCreateOpen(false);
              await loadOverview();
            },
          })
          : null,
        dialog === null
          ? null
          : dialog.kind === 'summary'
            ? h(SummaryDialog, {
              entry: dialog.entry,
              onClose: () => setDialog(null),
              onSaved: handleSummarySaved,
            })
            : dialog.kind === 'reviewSettings'
              ? h(ReviewSettingsDialog, {
                preferences,
                folders,
                onChange: updatePreferences,
                onClose: () => setDialog(null),
              })
              : dialog.kind === 'aiTopics'
                ? h(AiTopicsDialog, {
                  scope: dialog.scope,
                  folderName: dialog.folderName,
                  onClose: () => setDialog(null),
                  onApplied: async () => {
                    await loadOverview();
                    setRefreshTick(value => value + 1);
                  },
                })
                : dialog.kind === 'topicSettings'
                  ? h(TopicSettingsDialog, {
                    onClose: () => setDialog(null),
                    onSaved: () => setRefreshTick(value => value + 1),
                  })
                  : dialog.kind === 'backfillSummary'
                    ? h(BackfillSummaryDialog, {
                      onClose: () => { setDialog(null); setRefreshTick(value => value + 1); },
                      onFinished: async () => {
                        await loadOverview();
                        void loadReview();
                        if (view.kind === 'read' && current !== null) {
                          try { const payload = await get('entry', { id: current.id }); setCurrent(payload.entry); } catch { /* ignore */ }
                        }
                        setRefreshTick(value => value + 1);
                      },
                    })
                    : dialog.kind === 'carry'
                  ? h(ConfirmDialog, {
                    title: '顺延到明天',
                    message: '把下面 ' + dialog.tasks.length + ' 项未完成待办复制到 ' + dialog.targetDate + ' 的「待办」板块，今天这篇保持不变：\n' + dialog.tasks.map(task => '· ' + task).join('\n'),
                    actions: [{ label: '顺延 ' + dialog.tasks.length + ' 项', primary: true, onClick: () => { void carryTodos(dialog.entry); } }],
                    onClose: () => setDialog(null),
                  })
                  : dialog.kind === 'entry-delete'
            ? h(ConfirmDialog, {
              title: '删除这条记录',
              message: '文件会移入 .daily-review/trash（保留 7 天），不会立刻消失。确定删除？',
              actions: [{
                label: '删除',
                danger: true,
                onClick: async () => {
                  try {
                    await post('entry/delete', { id: current.id });
                    setDialog(null);
                    setCurrent(null);
                    await loadOverview();
                    goto({ kind: 'folder', folderName: current.folder });
                  } catch (failure) {
                    setError(failure.message);
                    setDialog(null);
                  }
                },
              }],
              onClose: () => setDialog(null),
            })
            : h(FolderDialog, {
              kind: dialog.kind,
              folder: dialog.folder,
              folders,
              onClose: () => setDialog(null),
              onDone: async () => {
                const kind = dialog.kind;
                const previousName = dialog.folder.name;
                setDialog(null);
                await loadOverview();
                if ((kind === 'delete' || kind === 'rename') && view.folderName === previousName) {
                  goto({ kind: 'overview' });
                }
              },
            }),
      );
    }

    function Panel() {
      return h('div', { className: 'dr-panel' }, h(Root, null));
    }

    /* ---------------------------------------------------------------- */
    /* plugin                                                           */
    /* ---------------------------------------------------------------- */

    function apply(ctx) {
      ctx.effect(() => {
        const style = document.createElement('style');
        style.setAttribute('data-dsh-daily-review', '1');
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => { style.remove(); };
      }, 'daily-review: styles');

      const disposers = [];
      disposers.push(ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: PANEL_ID,
        order: 30,
        label: () => '日精进',
      }, Icon)));
      disposers.push(ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: PANEL_ID,
        inject: () => ({}),
      }, Panel)));
      return () => {
        for (const dispose of disposers.splice(0)) dispose();
      };
    }

    return { name: 'daily-review-client', inject: ['slots'], apply };
  },
});
