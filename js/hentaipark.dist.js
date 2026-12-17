// HentaiPark 自包含源（XPTV js 源 / 无本地服务）
// 生成时间 2026-12-17T01:09:48.962Z
// 内含：Park 运行时 + 13 个站源 + XPTV 契约适配层


/* ==== Park runtime ==== */

/*
 * HentaiPark source runtime.
 *
 * Shared by the app (loaded into a headless WebView) and the Node test runner.
 * The host injects `Park.__native` before any source script is evaluated:
 *
 *   request(opts)            -> Promise<{status, headers, body, url}>
 *   crypto(op, args)         -> Promise<any>
 *   cookies(op, args)        -> Promise<any>
 *   persist(sourceKey, data, flush) -> Promise<void> (flush waits for durable storage)
 *   log(sourceKey, level, message)
 *
 * Source scripts call `Park.register(definition)`; see docs/SOURCE_API.md.
 */
(function (global) {
  'use strict';

  const API_VERSION = 2;

  class ParkError extends Error {
    constructor(code, message, extra) {
      super(message || code);
      this.name = 'ParkError';
      this.code = code;
      if (extra) Object.assign(this, extra);
    }
  }

  const ErrorCode = Object.freeze({
    NOT_FOUND: 'NOT_FOUND',
    LOGIN_REQUIRED: 'LOGIN_REQUIRED',
    BLOCKED: 'BLOCKED',
    CLOUDFLARE: 'CLOUDFLARE',
    CONFIRM_REQUIRED: 'CONFIRM_REQUIRED',
    NETWORK: 'NETWORK',
    HTTP: 'HTTP',
    UNSUPPORTED: 'UNSUPPORTED',
    PARSE: 'PARSE',
    CONFIG: 'CONFIG',
  });

  function isPublicChatHost(host) {
    return /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(host) &&
      !host.split('.').some(label => !label || label.startsWith('-') || label.endsWith('-')) &&
      !/(?:^|\.)(?:localhost|local)$/.test(host);
  }

  function parseChatEndpoint(value) {
    if (typeof value !== 'string' || !value || /[\x00-\x20\x7f\\/?#@]/.test(value)) return null;
    const wildcard = value.startsWith('*.');
    const authority = wildcard ? value.slice(2) : value;
    try {
      const endpoint = new URL('https://' + authority);
      if (endpoint.username || endpoint.password || endpoint.pathname !== '/' || endpoint.search || endpoint.hash ||
          !isPublicChatHost(endpoint.hostname)) return null;
      const port = Number(endpoint.port || 443);
      if (port !== 443 && (port < 1024 || port > 65535)) return null;
      return {host: endpoint.hostname, port, wildcard};
    } catch (_) {
      return null;
    }
  }

  function parseChatUrl(value, domains) {
    if (value == null || !String(value).trim() || /[\x00-\x20\x7f\\]/.test(String(value))) return null;
    try {
      const target = new URL(String(value));
      if (target.protocol !== 'https:' || target.username || target.password || target.hash ||
          !isPublicChatHost(target.hostname) || !Array.isArray(domains)) return null;
      const port = Number(target.port || 443);
      const allowed = domains.some(value => {
        const endpoint = parseChatEndpoint(value);
        if (!endpoint || endpoint.port !== port) return false;
        if (!endpoint.wildcard) return target.hostname === endpoint.host;
        const suffix = '.' + endpoint.host;
        if (!target.hostname.endsWith(suffix)) return false;
        const label = target.hostname.slice(0, -suffix.length);
        return label.length > 0 && !label.includes('.');
      });
      return allowed ? target : null;
    } catch (_) {
      return null;
    }
  }

  function createChatHttp(source, invocation) {
    return {async request(opts) {
      const target = parseChatUrl(opts?.url, source.chat?.domains || []);
      if (!target) throw new ParkError(ErrorCode.CONFIG, '访问受限');
      const o = {...opts, url: target.href, invocation, source: source.key};
      if (o.json !== undefined) {
        o.body = JSON.stringify(o.json);
        o.headers = {...o.headers, 'Content-Type': 'application/json'};
        delete o.json;
      }
      let result;
      try { result = await native().chatRequest(o); } catch (_) {
        throw new ParkError(ErrorCode.NETWORK, '弹幕连接失败');
      }
      if (!result || result.status < 200 || result.status >= 300) throw new ParkError(ErrorCode.NETWORK, '弹幕连接失败');
      return {status: result.status, body: result.body, json() {
        try { return JSON.parse(result.body); } catch (_) { throw new ParkError(ErrorCode.PARSE, '直播数据无效'); }
      }};
    }};
  }

  function native() {
    if (!Park.__native) throw new ParkError(ErrorCode.CONFIG, 'Park host is not attached');
    return Park.__native;
  }

  function rethrowNative(err) {
    if (err instanceof ParkError) throw err;
    if (err && typeof err === 'object' && err.code) {
      throw new ParkError(err.code, err.message, err);
    }
    throw new ParkError(ErrorCode.NETWORK, String((err && err.message) || err));
  }

  // Only structured, non-secret transport facts are allowed in automatic logs.
  function networkDiagnostics(err) {
    const d = err && err.diagnostics;
    if (!d || typeof d !== 'object') return {};
    const safe = {};
    if (typeof d.host === 'string' && d.host.length <= 253 && /^[a-z0-9.-]+$/i.test(d.host)) safe.host = d.host;
    if (['native', 'browser'].includes(d.transport)) safe.transport = d.transport;
    if (['TLS_CERTIFICATE', 'TLS_HANDSHAKE', 'TLS_HANDSHAKE_TERMINATED', 'DNS', 'CONNECTION', 'CONNECT_TIMEOUT',
      'RECEIVE_TIMEOUT', 'SEND_TIMEOUT', 'RESPONSE_STREAM', 'NETWORK'].includes(d.reason)) safe.reason = d.reason;
    return safe;
  }

  // ── HTTP ────────────────────────────────────────────────

  function encodeForm(form) {
    return Object.keys(form)
      .filter((k) => form[k] !== undefined && form[k] !== null)
      .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(form[k])))
      .join('&');
  }

  function withQuery(url, params) {
    if (!params) return url;
    const query = encodeForm(params);
    if (!query) return url;
    const hash = url.indexOf('#');
    const base = hash < 0 ? url : url.slice(0, hash);
    const fragment = hash < 0 ? '' : url.slice(hash);
    return base + (base.includes('?') ? '&' : '?') + query + fragment;
  }

  // 所有只读页面和资源共用目的域判断；作品路径、分页身份仍由源判断。
  const url = {
    parse(value, base, domains) {
      if (value == null || !String(value).trim() || /[\x00-\x20\x7f\\]/.test(String(value))) return null;
      try {
        const u = new URL(String(value), base);
        if (u.protocol !== 'https:' || u.port || u.username || u.password ||
            !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/.test(u.hostname) ||
            u.hostname.split('.').some(label => !label || label.startsWith('-') || label.endsWith('-')) ||
            /(?:^|\.)(?:localhost|local)$/.test(u.hostname) ||
            domains != null && (!Array.isArray(domains) || !domains.some(domain => {
              const d = String(domain).toLowerCase();
              return d && (u.hostname === d || u.hostname.endsWith('.' + d));
            }))) return null;
        u.hash = '';
        return u;
      } catch (_) { return null; }
    },
    site(source, value, base = source.BASE || source.homepage) {
      return url.parse(value, base, source.domains);
    },
    response(source, response, requested) {
      const target = url.site(source, response.url || requested, requested);
      if (!target) throw new ParkError(ErrorCode.BLOCKED, '访问受限');
      return target;
    },
  };

  function createHttp(source, invocation) {
    const defaults = source.network || {};

    function canBrowserFallback(request) {
      const method = String(request.method || 'GET').toUpperCase();
      const target = url.site(source, request.url);
      const origin = request.origin || target?.origin;
      const read = ((method === 'GET' || method === 'HEAD') && request.body === undefined) ||
        (method === 'POST' && request.readOnly === true && typeof request.body === 'string' && request.body.length <= 2097152);
      return request.mode === 'auto' && request.followRedirects !== false && request.connectAddress === undefined && read &&
        request.bodyBase64 === undefined &&
        !!target && !!origin && target.origin === origin;
    }

    function shouldBrowserFallback(response) {
      const status = Number(response?.status);
      // 403/429 can be request-layer challenges or rate limits that a real
      // browser session may clear. Ordinary 5xx responses are origin-side
      // failures; opening a browser cannot repair them and only adds latency.
      return status === 403 || status === 429;
    }

    function shouldRetryInBrowser(error, request) {
      if (!canBrowserFallback(request) || !error) return false;
      if (error.code === ErrorCode.CLOUDFLARE) return true;
      if (error.code !== ErrorCode.NETWORK) return false;
      // The native transport already classifies failures. Browser fallback is
      // useful for a transient connection failure, but it cannot repair DNS,
      // TLS, timeout, or response-stream failures and would multiply latency.
      const reason = error.diagnostics?.reason;
      return reason === 'CONNECTION';
    }

    async function request(opts) {
      const o = Object.assign({ method: 'GET', headers: {} }, opts);
      o.url = withQuery(o.url, o.params);
      delete o.params;
      o.headers = Object.assign({}, defaults.headers || {}, o.headers || {});
      if (o.multipart !== undefined) {
        if (o.json !== undefined || o.form !== undefined || o.body !== undefined || o.bodyBase64 !== undefined || o.mode === 'browser' || defaults.mode === 'browser') {
          throw new ParkError(ErrorCode.CONFIG, '二进制请求参数无效');
        }
        const input = o.multipart;
        const file = input && input.file;
        const validToken = value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,100}$/.test(value);
        if (!file || !validToken(file.name) || !validToken(file.filename) || !/^image\/(png|jpeg|webp|gif)$/.test(file.mimeType) ||
          typeof file.base64 !== 'string' || file.base64.length > 2796204 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.base64) || !file.base64) {
          throw new ParkError(ErrorCode.CONFIG, '二进制请求参数无效');
        }
        const boundary = 'Park' + await crypto.uuid();
        const utf8 = text => unescape(encodeURIComponent(text));
        let body = '';
        for (const [name, value] of Object.entries(input.fields || {})) {
          if (!validToken(name) || typeof value !== 'string' || value.length > 4096) throw new ParkError(ErrorCode.CONFIG, '二进制请求参数无效');
          body += '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name + '"\r\n\r\n' + utf8(value) + '\r\n';
        }
        body += '--' + boundary + '\r\nContent-Disposition: form-data; name="' + file.name + '"; filename="' + file.filename + '"\r\nContent-Type: ' + file.mimeType + '\r\n\r\n' + atob(file.base64) + '\r\n--' + boundary + '--\r\n';
        if (body.length > 2097152) throw new ParkError(ErrorCode.CONFIG, '二进制请求过大');
        for (const key of Object.keys(o.headers)) if (key.toLowerCase() === 'content-type') delete o.headers[key];
        o.headers['Content-Type'] = 'multipart/form-data; boundary=' + boundary;
        o.bodyBase64 = btoa(body);
        delete o.multipart;
      } else if (o.json !== undefined) {
        o.body = JSON.stringify(o.json);
        if (!hasHeader(o.headers, 'content-type')) o.headers['Content-Type'] = 'application/json; charset=UTF-8';
        delete o.json;
      } else if (o.form !== undefined) {
        o.body = encodeForm(o.form);
        if (!hasHeader(o.headers, 'content-type')) o.headers['Content-Type'] = 'application/x-www-form-urlencoded';
        delete o.form;
      }
      // 统一采用原生请求优先；可判定的拦截由请求层回退到浏览器。
      // 需要浏览器验证、年龄确认或动态页面的源仍可显式声明 mode: 'browser'。
      o.mode = o.mode || defaults.mode || 'auto';
      o.origin = o.origin || ((o.mode === 'browser' || o.mode === 'auto') && url.site(source, o.url)?.origin) || defaults.origin || '';
      o.source = source.key;
      if (invocation !== undefined) o.invocation = invocation;
      let res;
      let fallbackAttempted = false;
      try {
        const nativeRequest = {...o, mode: o.mode === 'auto' ? 'native' : o.mode};
        try {
          res = await native().request(nativeRequest);
          if (shouldBrowserFallback(res) && canBrowserFallback(o)) {
            fallbackAttempted = true;
            res = await native().request({...o, mode: 'browser'});
          }
        } catch (err) {
          rethrowNative(err);
        }
      } catch (err) {
        if (fallbackAttempted) throw err;
        if (!shouldRetryInBrowser(err, o)) throw err;
        try {
          fallbackAttempted = true;
          res = await native().request({...o, mode: 'browser'});
        } catch (fallbackError) {
          rethrowNative(fallbackError);
        }
      }
      res.headers = res.headers || {};
      // 验证文档不能交给插件当作空列表解析。只有原站的只读请求可以恢复。
      const address = url.site(source, res.url || o.url);
      const responseType = String(res.headers['content-type'] || '').toLowerCase();
      const challenge = res.headers['cf-mitigated'] === 'challenge' ||
        (responseType.includes('text/html') && typeof res.body === 'string' &&
          /(?:window\.)?_cf_chl_opt\s*=|<form\b[^>]*\bid=["']challenge-form["']/i.test(res.body.slice(0, 65536)));
      if (address && challenge && ['GET', 'HEAD'].includes(String(o.method).toUpperCase()) && o.body == null && o.bodyBase64 == null) {
        throw new ParkError(ErrorCode.CONFIRM_REQUIRED, '站点验证暂未完成', {url: address.href, status: res.status});
      }
      res.ok = res.status >= 200 && res.status < 300;
      res.json = () => {
        try {
          return JSON.parse(res.body);
        } catch (e) {
          throw new ParkError(ErrorCode.PARSE, '响应不是 JSON（HTTP {status}）：{body}', { status: res.status, params: { status: res.status, body: String(res.body).slice(0, 120) } });
        }
      };
      return res;
    }

    function ensureOk(res, allow) {
      if (res.ok || (allow && allow.includes(res.status))) return res;
      if (res.status === 404) throw new ParkError(ErrorCode.NOT_FOUND, '内容不存在或已被删除', { status: 404 });
      throw new ParkError(ErrorCode.HTTP, 'HTTP {status}', { status: res.status, body: String(res.body || '').slice(0, 300), params: { status: res.status } });
    }

    return {
      invocation,
      request,
      async get(url, opts) {
        return request(Object.assign({}, opts, { url, method: 'GET' }));
      },
      async post(url, opts) {
        return request(Object.assign({}, opts, { url, method: 'POST' }));
      },
      async text(url, opts) {
        const res = ensureOk(await request(Object.assign({ url }, opts)), opts && opts.allowStatus);
        return res.body;
      },
      async json(url, opts) {
        const res = ensureOk(await request(Object.assign({ url }, opts)), opts && opts.allowStatus);
        return res.json();
      },
      ensureOk,
    };
  }

  function hasHeader(headers, name) {
    const lower = name.toLowerCase();
    return Object.keys(headers).some((k) => k.toLowerCase() === lower);
  }

  // Resolve a source's origin only from its own publication page and validate
  // candidates before storing them. Redirects must stay on the current origin.
  function createDomainResolver(config) {
    if (!config || typeof config.initialOrigin !== 'string' || typeof config.accept !== 'function' ||
        typeof config.discover !== 'function' || typeof config.verify !== 'function') {
      throw new ParkError(ErrorCode.CONFIG, '访问受限');
    }
    let initial;
    function origin(value) {
      try {
        const u = new URL(String(value || ''));
        if (u.protocol !== 'https:' || u.username || u.password || u.port ||
            u.pathname !== '/' || u.search || u.hash || !url.parse(u.href, u.href, [u.hostname])) return '';
        return u.origin;
      } catch (_) { return ''; }
    }
    function initialOrigin() {
      if (!initial) initial = origin(config.initialOrigin);
      if (!initial) throw new ParkError(ErrorCode.CONFIG, '访问受限');
      return initial;
    }
    function allowed(value) {
      const candidate = origin(value);
      return candidate && (candidate === initialOrigin() || config.accept(candidate)) ? candidate : '';
    }
    function current(source) {
      return allowed(source.store.get('resolvedOrigin')) || initialOrigin();
    }
    async function requestAt(source, base, path, options) {
      if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
        throw new ParkError(ErrorCode.CONFIG, '访问受限');
      }
      let target = new URL(path, base);
      for (let hop = 0; hop < 5; hop++) {
        if (target.origin !== base || target.username || target.password) throw new ParkError(ErrorCode.BLOCKED, '访问受限');
        const response = await source.http.request({...options, url: target.href, followRedirects: false, mode: 'native'});
        if (new URL(response.url || target.href).origin !== base) throw new ParkError(ErrorCode.BLOCKED, '访问受限');
        if (![301, 302, 303, 307, 308].includes(response.status)) return response;
        const location = response.headers?.location || response.headers?.Location;
        if (!location || !['GET', 'HEAD'].includes(String(options.method || 'GET').toUpperCase())) {
          throw new ParkError(ErrorCode.BLOCKED, '访问受限');
        }
        target = new URL(location, target);
      }
      throw new ParkError(ErrorCode.NETWORK, '访问受限');
    }
    function recoverable(error) {
      if (error?.code === 'TIMEOUT') return true;
      if (error?.code === 'CLOUDFLARE' && error.status === 403) return true;
      if (error?.code === 'BLOCKED' && error.diagnostics?.reason === 'FIREWALL_BLOCKED') return true;
      return error?.code === 'NETWORK' &&
        ['DNS', 'CONNECTION', 'CONNECT_TIMEOUT', 'RECEIVE_TIMEOUT', 'SEND_TIMEOUT', 'NETWORK'].includes(error.diagnostics?.reason);
    }
    async function refresh(source, failed) {
      return (async () => {
        const values = await config.discover(source.http);
        if (!Array.isArray(values) || values.length > 100) throw new ParkError(ErrorCode.PARSE, '加载失败');
        for (const value of [...new Set(values)]) {
          const candidate = allowed(value);
          if (!candidate || candidate === failed) continue;
          try {
            const probe = await requestAt(source, candidate, '/', {method: 'GET', timeout: 12000});
            if (!probe.ok || !config.verify(probe.body)) continue;
            source.store.set('resolvedOrigin', candidate);
            return candidate;
          } catch (error) {
            if (error?.code === 'CANCELLED') throw error;
          }
        }
        return '';
      })();
    }
    return {
      current,
      async request(source, path, options = {}) {
        const method = String(options.method || 'GET').toUpperCase();
        const safeHeaders = new Set(['accept', 'accept-language', 'cache-control', 'pragma', 'x-requested-with']);
        const headers = {...source.network?.headers, ...options.headers};
        const publicHeaders = Object.keys(headers).every(name => safeHeaders.has(name.toLowerCase()));
        const noBody = ['body', 'bodyBase64', 'multipart', 'form', 'json'].every(key => options[key] === undefined);
        const replayable = publicHeaders && ((['GET', 'HEAD'].includes(method) && noBody) ||
          (method === 'POST' && options.bodyBase64 === undefined && options.multipart === undefined &&
           options.readOnly === true && options.allowDomainRetry === true));
        const requestOptions = {...options, method};
        delete requestOptions.allowDomainRetry;
        const base = current(source);
        let response, failure;
        try { response = await requestAt(source, base, path, requestOptions); }
        catch (error) { failure = error; }
        if (failure?.code === 'NETWORK' && failure.diagnostics?.reason === 'DNS' && !failure.status) {
          failure = new ParkError(ErrorCode.NETWORK, '网络连接失败', {diagnostics: failure.diagnostics});
        }
        if (!replayable || (failure ? !recoverable(failure) : ![403, 502, 503, 504].includes(response.status))) {
          if (failure) throw failure;
          return {response, origin: base};
        }
        let next = '';
        try { next = await refresh(source, base); }
        catch (error) { if (error?.code === 'CANCELLED') throw error; }
        if (!next) {
          if (failure) throw failure;
          return {response, origin: base};
        }
        return {response: await requestAt(source, next, path, requestOptions), origin: next};
      },
    };
  }

  // ── Crypto / cookies ────────────────────────────────────

  function call(kind, op, args) {
    return native()[kind](op, args).catch(rethrowNative);
  }

  const crypto = {
    /** md5 of utf8 text; accepts a string or an array of strings (batched). */
    md5Hex: (text) => call('crypto', 'md5Hex', { text }),
    sha256Hex: (text) => call('crypto', 'sha256Hex', { text }),
    hmacSha256Hex: (key, text) => call('crypto', 'hmacSha256Hex', { key, text }),
    /** AES-ECB decrypt base64 data with an utf8 key, PKCS7 unpadding, returns utf8 text. */
    aesEcbDecrypt: (base64, key) => call('crypto', 'aesEcbDecrypt', { base64, key }),
    aesGcmEncrypt: (plaintext, key, iv, aad = '') => call('crypto', 'aesGcmEncrypt', { plaintext, key, iv, aad }),
    aesGcmDecrypt: (ciphertext, key, iv, aad = '') => call('crypto', 'aesGcmDecrypt', { ciphertext, key, iv, aad }),
    uuid: () => call('crypto', 'uuid', {}),
    digestBytes: (algorithm, bytes) => call('crypto', 'digestBytes', { algorithm, bytes: Array.from(bytes) }),
    randomBytes: (length) => call('crypto', 'randomBytes', { length }),
  };

  function createCookies(source) {
    return {
      get: (url) => call('cookies', 'get', { url, source: source.key }),
      set: (url, cookies) => call('cookies', 'set', { url, cookies, source: source.key }),
      clear: (url) => call('cookies', 'clear', { url, source: source.key }),
    };
  }

  // ── HTML ────────────────────────────────────────────────

  const html = {
    // Extract only text, preserving block and BR boundaries without running site markup.
    paragraphs(node) {
      if (!node) return [];
      const root = node.cloneNode(true);
      for (const unwanted of root.querySelectorAll('script,style,nav,form,button,iframe,aside')) unwanted.remove();
      let value = '';
      const blocks = /^(P|DIV|SECTION|ARTICLE|BLOCKQUOTE|H[1-6]|LI|PRE)$/;
      function walk(n) {
        if (n.nodeType === 3) { value += n.textContent; return; }
        if (n.nodeName === 'BR') { value += '\n'; return; }
        const block = blocks.test(n.nodeName);
        if (block) value += '\n';
        for (const child of n.childNodes || []) walk(child);
        if (block) value += '\n';
      }
      walk(root);
      return value.replace(/\r/g, '').split(/\n+/).map(p => p.replace(/[\t \u00a0]+/g, ' ').trim()).filter(Boolean);
    },
    parse(text) {
      if (typeof DOMParser === 'undefined') throw new ParkError(ErrorCode.CONFIG, 'DOMParser unavailable');
      return new DOMParser().parseFromString(String(text || ''), 'text/html');
    },
    text(node) {
      if (!node) return '';
      return String(node.textContent || '').replace(/\s+/g, ' ').trim();
    },
    attr(node, name) {
      return node ? node.getAttribute(name) || '' : '';
    },
    unescape(text) {
      const named = {amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' '};
      return String(text || '').replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#[xX][0-9a-fA-F]+);/g, (_, entity) => {
        if (entity[0] !== '#') return named[entity];
        const code = entity[1].toLowerCase() === 'x'
          ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
        return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff)
          ? String.fromCodePoint(code) : '\ufffd';
      });
    },
    strip(text) {
      return html.unescape(String(text || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    },
  };

  // ── Utils ───────────────────────────────────────────────

  const utils = {
    toInt(value, fallback) {
      const n = parseInt(String(value === undefined || value === null ? '' : value).replace(/,/g, ''), 10);
      return Number.isFinite(n) ? n : fallback === undefined ? null : fallback;
    },
    toFloat(value, fallback) {
      const n = parseFloat(String(value === undefined || value === null ? '' : value).replace(/,/g, ''));
      return Number.isFinite(n) ? n : fallback === undefined ? null : fallback;
    },
    /** Parses "7K", "1.2M", "185.8萬" style counts. */
    parseCount(text) {
      const m = /^([\d.,]+)\s*([KkMmWw萬万億亿]?)/.exec(String(text || '').trim());
      if (!m) return null;
      const units = { k: 1e3, m: 1e6, w: 1e4, 万: 1e4, 萬: 1e4, 亿: 1e8, 億: 1e8 };
      const n = parseFloat(m[1].replace(/,/g, ''));
      return Number.isFinite(n) ? Math.round(n * (units[m[2].toLowerCase()] || 1)) : null;
    },
    formatDate(value) {
      let n = Number(value);
      if (!Number.isFinite(n) || n <= 0) return String(value || '');
      if (n < 1e11) n *= 1000;
      const d = new Date(n);
      const pad = (x) => String(x).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    },
    sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    },
    /** Serialises calls so that consecutive starts are at least `interval` ms apart. */
    rateLimiter(interval) {
      let last = 0;
      let chain = Promise.resolve();
      return function wait() {
        const run = chain.then(async () => {
          const delay = last + interval - Date.now();
          if (delay > 0) await utils.sleep(delay);
          last = Date.now();
        });
        chain = run.catch(() => {});
        return run;
      };
    },
    /** Runs async `fn` over items with bounded concurrency, preserving order. */
    async mapLimit(items, limit, fn) {
      if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('Invalid concurrency limit');
      const results = new Array(items.length);
      let next = 0;
      async function worker() {
        while (next < items.length) {
          const i = next++;
          results[i] = await fn(items[i], i);
        }
      }
      await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
      return results;
    },
    lruMap(limit) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid cache capacity');
      const map = new Map();
      return {
        get(key) {
          if (!map.has(key)) return undefined;
          const value = map.get(key);
          map.delete(key);
          map.set(key, value);
          return value;
        },
        set(key, value) {
          map.delete(key);
          map.set(key, value);
          while (map.size > limit) map.delete(map.keys().next().value);
        },
        has: (key) => map.has(key),
        delete: (key) => map.delete(key),
      };
    },
  };

  // ── Registry ────────────────────────────────────────────

  const sources = {};

  function createStore(source, initial) {
    const data = Object.assign({}, initial || {});
    let pending = Promise.resolve();
    const snapshot = () => JSON.parse(JSON.stringify(data));
    return {
      get(key, fallback) {
        return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : fallback;
      },
      set(key, value) {
        if (value === undefined || value === null) delete data[key];
        else data[key] = value;
        const next = snapshot();
        pending = pending.then(() => native().persist(source.key, next, false)).catch(() => {});
      },
      /** Flush must succeed before externally creating an account whose credentials cannot be lost. */
      async flush() {
        const next = snapshot();
        pending = pending.catch(() => {}).then(() => native().persist(source.key, next, true));
        return pending;
      },
      all: () => Object.assign({}, data),
    };
  }

  function settingDefaults(def) {
    const out = {};
    for (const s of def.settings || []) out[s.key] = s.default;
    return out;
  }

  function rankingDefs(def) {
    return (def.rankings || []).map(board => ({
      ...board,
      section: board.section || (def.rankingOnly ? 'market' : 'site'),
      kind: board.kind || 'work',
      options: board.options || (def.feeds || []).find(feed => feed.key === board.feed)?.options || [],
    }));
  }

  function normalizeCommonFilters(value, declaration) {
    if (value === undefined || value === null) return {};
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new ParkError(ErrorCode.CONFIG, '通用筛选参数无效');
    }
    const allowedDimensions = ['pages', 'likes', 'duration', 'score', 'favorites'];
    const result = {};
    let sorted = false;
    for (const [key, input] of Object.entries(value)) {
      const capability = declaration && declaration[key];
      if (!allowedDimensions.includes(key) || !capability || typeof capability !== 'object' ||
          Array.isArray(capability) || !input || typeof input !== 'object' || Array.isArray(input) ||
          Object.keys(input).some(field => !['min', 'max', 'order'].includes(field))) {
        throw new ParkError(ErrorCode.CONFIG, '通用筛选参数无效');
      }
      const range = capability.range === true
        ? ['min', 'max']
        : Array.isArray(capability.range) ? capability.range : [];
      const sort = capability.sort === true
        ? ['asc', 'desc']
        : Array.isArray(capability.sort) ? capability.sort : [];
      const validRangeDeclaration = capability.range === undefined || capability.range === false || capability.range === true ||
        (Array.isArray(capability.range) && range.length > 0 &&
          range.every(field => field === 'min' || field === 'max') &&
          new Set(range).size === range.length);
      const validSortDeclaration = capability.sort === undefined || capability.sort === false || capability.sort === true ||
        (Array.isArray(capability.sort) && sort.length > 0 &&
          sort.every(order => order === 'asc' || order === 'desc') &&
          new Set(sort).size === sort.length);
      if (!validRangeDeclaration || !validSortDeclaration) {
        throw new ParkError(ErrorCode.CONFIG, '通用筛选声明无效');
      }
      const normalized = {};
      for (const field of ['min', 'max']) {
        const bound = input[field];
        if (bound === undefined || bound === null || bound === '') continue;
        const validNumber = key === 'duration'
          ? typeof bound === 'number' && Number.isFinite(bound) && bound >= 0
          : typeof bound === 'number' && Number.isSafeInteger(bound) && (key === 'score' || bound >= 0);
        if (!range.includes(field) || !validNumber) {
          throw new ParkError(ErrorCode.CONFIG, '通用筛选范围无效');
        }
        normalized[field] = bound;
      }
      const order = input.order;
      if (order !== undefined && order !== null && order !== '') {
        if (!sort.includes(order) || sorted) {
          throw new ParkError(ErrorCode.CONFIG, '通用筛选排序无效');
        }
        normalized.order = order;
        sorted = true;
      }
      if (normalized.min !== undefined && normalized.max !== undefined && normalized.min > normalized.max) {
        throw new ParkError(ErrorCode.CONFIG, '通用筛选范围无效');
      }
      if (Object.keys(normalized).length) result[key] = normalized;
    }
    return result;
  }

  function pluginSettings(settings) {
    const result = Object.assign({}, settings);
    delete result.siteUserAgent;
    delete result.siteRequestHeaders;
    delete result.siteCookieImport;
    return result;
  }

  /** Strips functions so that the manifest can cross the bridge as JSON. */
  function manifestOf(def) {
    const pick = (obj) => JSON.parse(JSON.stringify(obj === undefined ? null : obj));
    return {
      apiVersion: def.apiVersion || API_VERSION,
      minAppVersion: def.minAppVersion,
      key: def.key,
      name: def.name,
      version: def.version || '0.0.0',
      type: def.type || 'comic',
      category: def.category || 'other',
      reverseSearchCategory: def.reverseSearchCategory || 'general',
      color: def.color || '#7C4DFF',
      icon: def.icon || '',
      description: def.description || '',
      homepage: def.homepage || '',
      domains: Array.isArray(def.domains) ? def.domains.map(String) : [],
      language: def.language || '',
      linkPatterns: def.linkPatterns || [],
      idPattern: def.idPattern || '',
      idExample: def.idExample || '',
      imageHeaders: def.imageHeaders || {},
      imageNetwork: def.imageNetwork ? pick(def.imageNetwork) : null,
      imageDecrypt: pick(def.imageDecrypt || {}),
      network: pick(def.network || {}),
      media: pick(def.media || {}),
      chat: pick(def.chat || {}),
      postShortVideos: def.postShortVideos === true,
      subscription: pick(def.subscription ? {hint:def.subscription.hint || '',joinedTargets:typeof def.subscription.targets === 'function',joinedCreators:def.subscription.joinedCreators === true,communities:def.subscription.communities === true,communityHint:def.subscription.communityHint || '',communityExample:def.subscription.communityExample || ''} : null),
      updateSubscriptions: pick(def.updateSubscriptions ? {dimensions:def.updateSubscriptions.dimensions} : null),
      settings: [
        ...pick(def.settings || []).filter(setting => !['siteUserAgent', 'siteRequestHeaders', 'siteCookieImport'].includes(setting.key)),
        {key: 'siteUserAgent', type: 'text', label: '自定义 User-Agent'},
        {key: 'siteRequestHeaders', type: 'password', label: '自定义请求头（JSON 对象）', secret: true},
        {key: 'siteCookieImport', type: 'password', label: '导入本站 Cookie（name=value; …）', secret: true},
      ],
      account: def.account
        ? {
            type: def.account.type,
            title: def.account.title || '',
            hint: def.account.hint || '',
            fields: pick(def.account.fields || []),
            loginUrl: def.account.loginUrl || '',
            loginDomains: Array.isArray(def.account.loginDomains) ? def.account.loginDomains.map(String) : [],
            cookieUrl: def.account.cookieUrl || '',
            requiredCookies: def.account.requiredCookies || [],
            localStorageKeys: Array.isArray(def.account.localStorageKeys) ? def.account.localStorageKeys.map(String) : [],
            required: !!def.account.required,
            managedAccount: !!def.account.managedAccount,
          }
        : null,
      feeds: pick(def.feeds || []),
      rankingOnly: def.rankingOnly === true,
      metadataOnly: def.metadataOnly === true,
      reverseSearchOnly: typeof def.reverseSearch === 'function' &&
        !(def.feeds && def.feeds.length) && typeof def.search !== 'function',
      rankings: pick(rankingDefs(def)),
      // The plugin's own translations, keyed by its Chinese source text: {locale: {text: translation}}.
      i18n: pick(def.i18n || {}),
      browseLayout: def.browseLayout || '',
      defaultFeed: def.defaultFeed || '',
      anonymousDefaultFeed: def.anonymousDefaultFeed || '',
      searchFilters: pick(def.searchFilters || []),
      searchCommonFilters: pick(def.searchCommonFilters || {}),
      searchHint: def.searchHint || '',
      capabilities: {
        previewContent: def.previewContent === true,
        metadataSearch: typeof def.metadataSearch === 'function',
        metadataDetail: typeof def.metadataDetail === 'function',
        metadataMagnets: typeof def.metadataMagnets === 'function',
        comments: typeof def.comments === 'function',
        resolveContentLink: typeof def.resolveContentLink === 'function',
        searchLink: typeof def.searchLink === 'function',
        liveChat: typeof def.liveChat === 'function' && typeof def.liveChatEvent === 'function',
        reverseSearch: typeof def.reverseSearch === 'function',
        interaction: typeof def.interaction === 'function',
        related: typeof def.related === 'function',
        searchSuggestions: typeof def.searchSuggestions === 'function',
        filterOptions: typeof def.filterOptions === 'function',
        rankings: Array.isArray(def.rankings) && def.rankings.length > 0,
        subscription: !!(def.subscription && typeof def.subscription.normalize === 'function' && typeof def.subscription.posts === 'function'),
        album: !!(def.subscription && typeof def.subscription.media === 'function'),
        subscriptionUpdates: !!(def.updateSubscriptions && typeof def.updateSubscriptions.check === 'function'),
        search: typeof def.search === 'function',
        detail: typeof def.detail === 'function',
        tavernAsset: typeof def.tavernAsset === 'function',
        resolveLink: typeof def.resolveLink === 'function',
        random: typeof def.random === 'function',
        chapter: typeof def.chapter === 'function',
        textChapter: typeof def.textChapter === 'function',
        resolveImage: typeof def.resolveImage === 'function',
        videos: typeof def.videos === 'function',
        voiceDirectory: typeof def.voiceDirectory === 'function',
        voiceResource: typeof def.voiceResource === 'function',
        webVideo: typeof def.webVideo === 'function',
        onlineGame: typeof def.onlineGame === 'function',
        gameResources: typeof def.gameResources === 'function',
        resolveGameResource: typeof def.resolveGameResource === 'function',
        thumbnails: typeof def.thumbnails === 'function',
        status: !!(def.account && typeof def.account.status === 'function'),
      },
    };
  }

  // 评论只转换成文本、链接与图片数据，绝不把原站 HTML 交给界面执行。
  const comments = {
    url(value, base) {
      if (!value || /[\x00-\x20\x7f\\]/.test(String(value))) return null;
      try {
        const u = new URL(String(value), base);
        return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password &&
          u.hostname.includes('.') && !/(?:^|\.)(?:localhost|local)$/.test(u.hostname) ? u.href : null;
      } catch (_) { return null; }
    },
    text(value) {
      const text = String(value || '').slice(0, 65536), out = [];
      let start = 0;
      for (const m of text.matchAll(/https?:\/\/[^\s<>"\u3000]+/gi)) {
        if (out.length >= 498) break;
        const raw = m[0].replace(/[.,;!?，。；！？、）】》]+$/, '');
        const link = comments.url(raw);
        if (!link) continue;
        if (m.index > start) out.push({type:'text',text:text.slice(start,m.index)});
        out.push({type:'link',text:raw,url:link});
        start = m.index + raw.length;
      }
      if (start < text.length) out.push({type:'text',text:text.slice(start)});
      return out;
    },
    html(value, base) {
      const root = html.parse('<!doctype html><html><body>' + String(value || '').slice(0, 524288) + '</body></html>');
      for (const node of root.querySelectorAll('script,style,iframe,object,embed,form,svg,template')) node.remove();
      const out = [];
      let left = 65536;
      function push(part) {
        if (out.length >= 500 || left <= 0) return;
        if (part.text != null) { part.text = part.text.slice(0,left); left -= part.text.length; }
        if (part.text || part.type === 'image') out.push(part);
      }
      function walk(node, quoted = false) {
        if (out.length >= 500 || left <= 0) return;
        if (node.nodeType === 3) { for (const p of comments.text(node.textContent)) push(quoted && p.type === 'text' ? {...p,type:'quote'} : p); return; }
        const tag = String(node.nodeName).toUpperCase();
        if (tag === 'BR') { push({type:'text',text:'\n'}); return; }
        if (tag === 'IMG') {
          const link = comments.url(node.getAttribute('src') || node.getAttribute('data-src'),base);
          if (link) push({type:'image',url:link,text:node.getAttribute('alt') || ''});
          return;
        }
        if (tag === 'A') {
          const link = comments.url(node.getAttribute('href'),base);
          if (link && !node.querySelector('img')) { push({type:'link',text:node.textContent || link,url:link}); return; }
        }
        if (tag === 'BLOCKQUOTE') {
          for (const child of node.childNodes || []) walk(child,true);
          return;
        }
        const block = /^(P|DIV|LI|PRE|SECTION|ARTICLE|H[1-6])$/.test(tag);
        if (block && out.length) push({type:'text',text:'\n'});
        for (const child of node.childNodes || []) walk(child,quoted);
        if (block) push({type:'text',text:'\n'});
      }
      walk(root.body || root);
      return out;
    },
  };

  // AList 的通用只读文件协议；根目录、语言分类和界面文案仍由各源声明。
  function createVoiceArchive(config) {
    const base = String(config.base || '');
    const paths = config.feeds || {};
    const languageRoots = config.languageRoots || {};
    const subtitleRoots = config.subtitleRoots || {};
    const supported = new Set(['audio', 'video', 'subtitle', 'image', 'script']);
    function path(value) {
      const p = String(value || '');
      if (!p.startsWith('/') || p.length > 4096 || /[\x00-\x1f\x7f\\]/.test(p) ||
          (p !== '/' &&
          p.split('/').some((part, i) => i > 0 && (!part || part === '.' || part === '..')))) {
        throw new ParkError(ErrorCode.CONFIG, '媒体数据无效');
      }
      return p;
    }
    function child(parent, name) {
      if (typeof name !== 'string' || !name || name.includes('/') || name.includes('\\') ||
          name === '.' || name === '..' || /[\x00-\x1f\x7f]/.test(name)) {
        throw new ParkError(ErrorCode.PARSE, '媒体数据无效');
      }
      return path((parent === '/' ? '' : path(parent)) + '/' + name);
    }
    function inside(root, value) {
      root = path(root); value = path(value);
      if (/\.(?:mp3|flac|wav|m4a|aac|ogg|opus|mp4|m4v|mkv|webm|m3u8|lrc|vtt|srt|jpg|jpeg|png|webp|gif|avif|txt|pdf)$/i.test(root)) {
        const parent = root.slice(0, root.lastIndexOf('/')) || '/';
        if (value === parent || (parent === '/' ? value.startsWith('/') : value.startsWith(parent + '/'))) return value;
        throw new ParkError(ErrorCode.CONFIG, '媒体数据无效');
      }
      if (root !== '/' && value !== root && !value.startsWith(root + '/')) throw new ParkError(ErrorCode.CONFIG, '媒体数据无效');
      return value;
    }
    function kind(entry) {
      if (entry.is_dir === true) return 'directory';
      const ext = String(entry.name || '').split('.').pop().toLowerCase();
      if (['mp3', 'flac', 'wav', 'm4a', 'aac', 'ogg', 'opus'].includes(ext)) return 'audio';
      if (['mp4', 'm4v', 'mkv', 'webm', 'm3u8'].includes(ext)) return 'video';
      if (['lrc', 'vtt', 'srt'].includes(ext)) return 'subtitle';
      if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif'].includes(ext)) return 'image';
      if (ext === 'txt') return 'script';
      return 'other';
    }
    function node(parent, entry) {
      const id = child(parent, entry.name);
      const type = kind(entry);
      const subtitleLanguage = type === 'subtitle' && Object.entries(subtitleRoots)
        .find(([root]) => id === root || id.startsWith(root + '/'))?.[1];
      return {id, name: entry.name, type, ...(subtitleLanguage ? {subtitleLanguage} : {})};
    }
    async function call(source, endpoint, body) {
      const response = await source.http.post(base + '/api/fs/' + endpoint, {json: body, readOnly: true});
      if (!response.ok) throw new ParkError(ErrorCode.HTTP, 'HTTP {status}', {status: response.status, params: {status: response.status}});
      if (response.body.length > 4 * 1024 * 1024) throw new ParkError(ErrorCode.PARSE, '媒体数据无效');
      const result = response.json();
      if (result.code === 401 || result.code === 403) throw new ParkError(ErrorCode.LOGIN_REQUIRED, '目录需要登录或密码');
      if (result.code !== 200 || !result.data || typeof result.data !== 'object') throw new ParkError(ErrorCode.PARSE, '媒体数据无效');
      return result.data;
    }
    async function list(source, directory, page) {
      directory = path(directory);
      if (!Number.isSafeInteger(page) || page < 1 || page > 10000) throw new ParkError(ErrorCode.CONFIG, '分页参数无效');
      const data = await call(source, 'list', {path: directory, password: '', page, per_page: 100, refresh: false});
      if (data.content !== null && !Array.isArray(data.content)) throw new ParkError(ErrorCode.PARSE, '媒体数据无效');
      const entries = data.content || [];
      const items = entries.map(entry => node(directory, entry));
      const total = Number(data.total);
      return {items, page, ...(Number.isFinite(total) ? {total, totalPages: Math.max(1, Math.ceil(total / 100))} : {}),
        hasNext: Number.isFinite(total) ? page * 100 < total : data.has_more === true};
    }
    async function resource(source, root, id) {
      id = inside(root, id);
      const data = await call(source, 'get', {path: id, password: ''});
      const raw = String(data.raw_url || '');
      let parsed;
      try { parsed = new URL(raw); } catch (_) {}
      if (!parsed || parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port || parsed.hash ||
          !url.parse(parsed.href, base, [parsed.hostname])) throw new ParkError(ErrorCode.PARSE, '媒体数据无效');
      return parsed.href;
    }
    function item(entry) {
      const id = entry.id;
      const languageStatus = Object.entries(languageRoots).find(([root]) => id === root || id.startsWith(root + '/'))?.[1];
      return {id, title: entry.name, subtitle: id.slice(0, id.lastIndexOf('/')) || '/', cover: '', coverAspect: 1, mediaKind: 'voice', voiceNodeType: entry.type,
        ...(languageStatus ? {voiceLanguageStatus: languageStatus} : {}),
        ...(entry.type === 'audio' ? {voiceMediaForm: 'audioOnly'} : {}),
        ...(entry.type === 'video' ? {voiceMediaForm: 'videoOnly'} : {})};
    }
    return {
      async feed(key, request) {
        if (!Object.prototype.hasOwnProperty.call(paths, key)) throw new ParkError(ErrorCode.CONFIG, '未知列表');
        const page = Math.max(1, Math.floor(Number(request.page) || 1));
        const data = await list(this, paths[key], page);
        return {...data, ...(data.hasNext ? {cursor: String(page + 1)} : {}),
          items: data.items.filter(n => n.type === 'directory' || supported.has(n.type)).map(item)};
      },
      async search(request) {
        const keyword = String(request.keyword || '').trim();
        if (!keyword) return {items: [], page: 1, hasNext: false};
        const page = Math.max(1, Math.floor(Number(request.page) || 1));
        const section = String(request.filters?.section || 'all');
        const scope = String(request.filters?.scope || 'directory');
        if ((section !== 'all' && !Object.prototype.hasOwnProperty.call(paths, section)) || !['all', 'directory', 'file'].includes(scope)) {
          throw new ParkError(ErrorCode.CONFIG, '筛选参数无效');
        }
        const parent = section === 'all' ? '/' : paths[section];
        const data = await call(this, 'search', {parent, keywords: keyword,
          scope: {all: 0, directory: 1, file: 2}[scope], page, per_page: 100, password: ''});
        if (data.content !== null && !Array.isArray(data.content)) throw new ParkError(ErrorCode.PARSE, '媒体数据无效');
        const entries = data.content || [];
        const items = entries.map(entry => node(path(entry.parent), entry)).filter(n => n.type === 'directory' || supported.has(n.type));
        const hasNext = page * 100 < Number(data.total || 0);
        return {items: items.map(item), page, total: Number(data.total || 0),
          totalPages: Math.max(1, Math.ceil(Number(data.total || 0) / 100)), hasNext, ...(hasNext ? {cursor: String(page + 1)} : {})};
      },
      async detail(id, preview) {
        id = path(id);
        const data = await call(this, 'get', {path: id, password: ''});
        const entry = {id, name: String(data.name || id.split('/').pop()), type: kind(data)};
        if (preview?.id === id && ['audio', 'video', 'directory'].includes(preview.voiceNodeType)) entry.type = preview.voiceNodeType;
        return {...item(entry), url: base + '/' + id.slice(1).split('/').map(encodeURIComponent).join('/'), voiceRoot: entry};
      },
      async voiceDirectory(id, directory, options = {}) {
        return list(this, inside(id, directory), Math.max(1, Math.floor(Number(options.page) || 1)));
      },
      async voiceResource(id, nodeId) {
        const url = await resource(this, id, nodeId);
        return {url, format: String(nodeId).split('.').pop().toLowerCase()};
      },
      async videos(id, episodeId) {
        const selected = episodeId === '_' ? id : episodeId;
        const url = await resource(this, id, selected);
        const ext = String(selected).split('.').pop().toLowerCase();
        if (!['mp3', 'flac', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'mp4', 'm4v', 'mkv', 'webm', 'm3u8'].includes(ext)) {
          throw new ParkError(ErrorCode.UNSUPPORTED, '媒体格式不支持');
        }
        return [{url, format: ext === 'm3u8' ? 'hls' : ext, label: '原画', preferred: true}];
      },
    };
  }

  const Park = {
    API_VERSION,
    ErrorCode,
    ParkError,
    html,
    comments,
    crypto,
    utils,
    url,
    createDomainResolver,
    createVoiceArchive,
    __native: global.Park && global.Park.__native,
    __pending: null,

    error(code, message, extra) {
      return new ParkError(code, message, extra);
    },

    /** 源显式选择维度，框架只负责规范化协议和稳定 ID。 */
    enableUpdateSubscriptions(def, rules) {
      const dimensions = rules.dimensions.filter(d => d.key === 'posts'
        ? typeof def.subscription?.posts === 'function'
        : d.key === 'work' ? typeof def.detail === 'function'
        : typeof def.search === 'function');
      if (!dimensions.length) return def;
      const bounded = value => {
        const text = String(value || '').trim();
        if (!text || text.length > 2048 || /[\u0000-\u001f]/.test(text)) throw Park.error('CONFIG','订阅目标无效');
        return text;
      };
      const code = value => bounded(value).toUpperCase().replace(/[_\s]/g,'-');
      def.updateSubscriptions = {
        dimensions,
        query(target) {
          const dimension=target.dimension;
          if (!dimensions.some(d=>d.key===dimension) || ['posts','work'].includes(dimension)) throw Park.error('UNSUPPORTED','不支持此订阅维度');
          let keyword=bounded(target.target),filters={...(rules.searchFilters||{})};
          if(dimension==='series'){filters.category=keyword;keyword='';}
          if(dimension==='filter'){
            let data;try{data=JSON.parse(keyword);}catch{throw Park.error('CONFIG','订阅筛选无效');}
            if(!data||typeof data.keyword!=='string'||!data.filters||typeof data.filters!=='object'||Array.isArray(data.filters))throw Park.error('CONFIG','订阅筛选无效');
            keyword=data.keyword;filters={...filters,...data.filters};
          }
          return {keyword,filters};
        },
        async normalize(dimension, input) {
          if (!dimensions.some(d => d.key === dimension)) throw Park.error('UNSUPPORTED','不支持此订阅维度');
          let id = bounded(input);
          if (dimension === 'posts') return this.subscription.normalize.call(this,id);
          if (dimension === 'work') {
            for (const pattern of this.linkPatterns || []) { const m = new RegExp(pattern).exec(id); if (m) {id=m[1];break;} }
            const detail = await this.detail(id);
            if (!detail || !Array.isArray(detail.chapters) || !detail.chapters.length) throw Park.error('UNSUPPORTED','此作品没有可订阅的连载章节');
            return {id: String(detail.id || id), label: String(detail.title || id)};
          }
          if (dimension === 'code') {
            id = code(id);
            if (!/^[A-Z0-9]{2,16}-\d{2,8}$/.test(id)) throw Park.error('CONFIG','请输入完整番号，例如 ABP-123');
          }
          if(dimension==='series' && /^https:\/\//.test(id)) {
            const url=new URL(id);
            if(!(this.domains||[]).some(domain=>url.hostname===domain || url.hostname.endsWith('.'+domain)) || url.username || url.password) throw Park.error('CONFIG','请使用详情页的系列链接');
            id=url.pathname;
          }
          if (dimension === 'series' && (!rules.seriesPattern || !new RegExp(rules.seriesPattern).test(id))) throw Park.error('CONFIG','请使用详情页的系列链接');
          if (dimension === 'filter') {
            let data; try {data=JSON.parse(id);} catch (_) {throw Park.error('CONFIG','订阅筛选无效');}
            if (!data || typeof data.keyword !== 'string' || !data.filters || typeof data.filters !== 'object' || Array.isArray(data.filters)) throw Park.error('CONFIG','订阅筛选无效');
            id=JSON.stringify({keyword:data.keyword,filters:data.filters});
          }
          return {id,label:id};
        },
        async check(target, options = {}) {
          const dimension=target.dimension;
          if (!dimensions.some(d=>d.key===dimension)) throw Park.error('UNSUPPORTED','不支持此订阅维度');
          const cursor=options.cursor;
          if (dimension === 'work') {
            const detail=await this.detail(target.target);
            if (!detail || !Array.isArray(detail.chapters) || !detail.chapters.length) throw Park.error('PARSE','章节目录暂不可用');
            if(detail.chapters.some(c=>!c || c.id==null || !String(c.id).trim())) throw Park.error('PARSE','章节编号无效');
            return {items:detail.chapters.map(c=>({id:target.target+'\u001f'+String(c.id),title:String(detail.title||'')+' · '+String(c.title||c.id),workId:target.target,chapterId:String(c.id),kind:'chapter'})),hasNext:false};
          }
          if (dimension === 'posts') {
            const page=await this.subscription.posts.call(this,target.target,{cursor});
            if(!page || !Array.isArray(page.items) || page.items.some(p=>!p || p.id==null || !String(p.id).trim())) throw Park.error('PARSE','动态编号无效');
            return {...page,windowed:true,items:page.items.map(p=>({id:String(p.id),title:String(p.title||p.text||'').slice(0,512),kind:'post'}))};
          }
          const position=cursor ? JSON.parse(cursor) : {page:1};
          const pageNumber=position.page;
          if (!Number.isInteger(pageNumber) || pageNumber<1 || pageNumber>10000) throw Park.error('CONFIG','分页参数无效');
          const {keyword,filters}=this.updateSubscriptions.query.call(this,target);
          const page=await this.search({keyword,page:pageNumber,cursor:position.sourceCursor,filters});
          if (!page || !Array.isArray(page.items)) throw Park.error('PARSE','订阅列表暂不可用');
          if(page.items.some(i=>!i || i.id==null || !String(i.id).trim())) throw Park.error('PARSE','作品编号无效');
          let items=page.items;
          if (dimension==='code') items=items.filter(i=>code(i.id)===target.target || (String(i.title||'').toUpperCase().match(/[A-Z0-9]{2,16}[-_ ]\d{2,8}/g)||[]).some(c=>code(c)===target.target));
          return {windowed:true,items:items.map(i=>({id:String(i.id),title:String(i.title||''),workId:String(i.id),kind:'work'})),hasNext:page.hasNext===true,cursor:page.hasNext===true?JSON.stringify({page:pageNumber+1,sourceCursor:page.cursor}):null};
        },
      };
      return def;
    },

    /** Called by source scripts. Only the last registered definition per key is kept. */
    register(def) {
      if (!def || !def.key) throw new ParkError(ErrorCode.CONFIG, 'source definition requires a key');
      Park.__pending = def;
      sources[def.key] = { def, ready: null };
      return def;
    },

    /** Host: attach settings/store and run `init`. Returns the manifest. */
    async setup(key, state, { waitForInit = false } = {}) {
      const entry = sources[key];
      if (!entry) throw new ParkError(ErrorCode.CONFIG, '站点未加载');
      const def = entry.def;
      def.settings_ = Object.assign(settingDefaults(def), pluginSettings(state && state.settings));
      def.store = createStore(def, state && state.data);
      def.http = createHttp(def);
      def.chatHttp = createChatHttp(def);
      def.cookies = createCookies(def);
      def.log = (...args) => {
        try {
          native().log(def.key, 'info', args.length === 1 && args[0] && typeof args[0] === 'object' ? args[0] : null);
        } catch (e) {
          /* ignore */
        }
      };
      Object.defineProperty(def, 'config', { get: () => def.settings_, configurable: true });
      const initialized = Promise.resolve().then(() => typeof def.init === 'function' ? def.init() : undefined);
      entry.ready = waitForInit ? initialized : initialized.catch(() => {});
      if (waitForInit) {
        await entry.ready;
        // Installation may commit only after init and all its private-state writes succeed.
        await def.store.flush();
      }
      return manifestOf(def);
    },

    manifest(key) {
      const entry = sources[key];
      return entry ? manifestOf(entry.def) : null;
    },

    updateSettings(key, settings) {
      const entry = sources[key];
      if (!entry) return;
      entry.def.settings_ = Object.assign(settingDefaults(entry.def), pluginSettings(settings));
      if (typeof entry.def.onSettingsChanged === 'function') {
        entry.ready = Promise.resolve(entry.def.onSettingsChanged()).catch(() => {});
      }
    },

    /**
     * Host entry point. `path` is a method name, optionally namespaced ("account.login").
     * Resolves to {ok: true, value} or {ok: false, error: {code, message}} so errors survive the bridge.
     */
    async invoke(key, path, args, invocation) {
      if (invocation === null) invocation = undefined;
      const entry = sources[key];
      if (!entry) return { ok: false, error: { code: ErrorCode.CONFIG, message: '站点未加载' } };
      try {
        await entry.ready;
        // Namespaced methods ("account.login") still run with the source as `this`.
        let target = entry.def;
        for (const part of String(path).split('.')) target = target ? target[part] : undefined;
        if (path === 'subscription.media') {
          const scope = args?.[0], options = args?.[1];
          const targetScope = typeof scope?.target === 'string' && !!scope.target;
          const feedScope = typeof scope?.feed === 'string' && !!scope.feed;
          const searchScope = scope?.search && typeof scope.search === 'object' && !Array.isArray(scope.search);
          if (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
              Number(targetScope) + Number(feedScope) + Number(!!searchScope) !== 1 ||
              Object.keys(scope).some(key => !(
                targetScope ? key === 'target' : searchScope ? key === 'search' : ['feed', 'options', 'common'].includes(key)
              )) ||
              (searchScope && (typeof entry.def.search !== 'function' ||
                typeof scope.search.keyword !== 'string' || scope.search.keyword.length > 512 ||
                Object.keys(scope.search).some(key => !['keyword', 'filters', 'common'].includes(key)) ||
                !scope.search.filters || typeof scope.search.filters !== 'object' || Array.isArray(scope.search.filters))) ||
              (scope.options !== undefined && (!scope.options || typeof scope.options !== 'object' || Array.isArray(scope.options))) ||
              !options || !Number.isSafeInteger(options.page) || options.page < 1 ||
              (options.cursor != null && (typeof options.cursor !== 'string' || !options.cursor))) {
            throw new ParkError(ErrorCode.CONFIG, '相册参数无效');
          }
          if (scope.feed && !(entry.def.feeds || []).some(feed => feed.key === scope.feed)) {
            throw new ParkError(ErrorCode.CONFIG, '未知列表');
          }
          if (feedScope) {
            const feed = entry.def.feeds.find(item => item.key === scope.feed);
            args = [{...scope, common: normalizeCommonFilters(scope.common, feed.commonFilters || {})}, options];
          } else if (searchScope) {
            args = [{...scope, search: {
              ...scope.search,
              common: normalizeCommonFilters(scope.search.common, entry.def.searchCommonFilters || {}),
            }}, options];
          }
        }
        if (path === 'filterOptions') {
          const request = args?.[0];
          if (!request || !['feed', 'search'].includes(request.scope) ||
              typeof request.filter !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(request.filter) ||
              (request.scope === 'feed' && (typeof request.feed !== 'string' || !request.feed)) ||
              (request.scope === 'search' && request.feed !== undefined) ||
              (request.keyword !== undefined && (typeof request.keyword !== 'string' || request.keyword.length > 512)) ||
              !request.values || typeof request.values !== 'object' || Array.isArray(request.values)) {
            throw new ParkError(ErrorCode.CONFIG, '动态筛选请求无效');
          }
          const definitions = request.scope === 'search'
            ? (entry.def.searchFilters || [])
            : (entry.def.feeds || []).find(feed => feed.key === request.feed)?.options || [];
          const optionMap = new Map(definitions.map(item => [item.key, item]));
          const visiting = new Set(), visited = new Set();
          const visit = key => {
            if (visiting.has(key)) throw new ParkError(ErrorCode.CONFIG, '筛选项依赖存在循环');
            if (visited.has(key)) return;
            visiting.add(key);
            const item = optionMap.get(key);
            const parents = item?.dependsOn || [];
            if (!Array.isArray(parents) || new Set(parents).size !== parents.length ||
                parents.some(parent => typeof parent !== 'string' || !optionMap.has(parent))) {
              throw new ParkError(ErrorCode.CONFIG, '筛选项依赖无效');
            }
            parents.forEach(visit);
            visiting.delete(key);
            visited.add(key);
          };
          definitions.forEach(item => visit(item.key));
          const option = definitions.find(value => value.key === request.filter && value.dynamic === true);
          if (!option || typeof entry.def.filterOptions !== 'function') {
            throw new ParkError(ErrorCode.CONFIG, '未知动态筛选');
          }
          const allowedParents = new Set(option.dependsOn || []);
          for (const key of Object.keys(request.values)) {
            if (!allowedParents.has(key)) throw new ParkError(ErrorCode.CONFIG, '筛选条件无效');
            const parent = definitions.find(value => value.key === key);
            const value = request.values[key];
            if (!parent || !['string', 'number', 'boolean'].includes(typeof value) ||
                (parent.values?.length && !parent.values.some(choice => choice.value === value))) {
              throw new ParkError(ErrorCode.CONFIG, '筛选条件无效');
            }
          }
          if ([...allowedParents].some(key => request.values[key] === undefined || request.values[key] === '')) {
            throw new ParkError(ErrorCode.CONFIG, '缺少上级筛选条件');
          }
          const loadFilterOptions = target;
          target = async function (input) {
            const rows = await loadFilterOptions.call(this, input);
            if (!Array.isArray(rows) || rows.length > 500) throw new ParkError(ErrorCode.PARSE, '动态筛选选项无效');
            const seen = new Set();
            return rows.map(row => {
              if (!row || typeof row !== 'object' || Array.isArray(row) ||
                  !['string', 'number'].includes(typeof row.value) ||
                  (typeof row.value === 'number' && !Number.isFinite(row.value)) ||
                  typeof row.label !== 'string' || !row.label.trim() || row.label.length > 256 ||
                  /[\x00-\x1f\x7f]/.test(row.label) || seen.has(JSON.stringify([typeof row.value, row.value])) ||
                  (row.color !== undefined && (typeof row.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(row.color)))) {
                throw new ParkError(ErrorCode.PARSE, '动态筛选选项无效');
              }
              seen.add(JSON.stringify([typeof row.value, row.value]));
              return {value: row.value, label: row.label, ...(row.color ? {color: row.color} : {})};
            });
          };
        }
        if (path === 'ranking' || path === 'rankingOptions') {
          const board = rankingDefs(entry.def).find(b => b.key === args?.[0]);
          if (!board) throw new ParkError(ErrorCode.CONFIG, '未知列表');
          const loadOptions = async function () {
            const declared = board.options || [];
            if (!declared.some(o => o.dynamic)) return declared;
            const dynamic = typeof this.rankingOptions === 'function'
              ? await this.rankingOptions(board.key)
              : board.feed && typeof this.filterOptions === 'function'
                ? await Promise.all(declared.filter(o => o.dynamic).map(async option => ({
                  key: option.key,
                  values: await this.filterOptions({scope: 'feed', feed: board.feed, filter: option.key, values: {}}),
                })))
                : null;
            return declared.map(option => {
              if (!option.dynamic) return option;
              const resolved = dynamic?.find(o => o.key === option.key);
              if (!resolved?.values?.length) throw new ParkError(ErrorCode.PARSE, '排行榜解析失败');
              return {...option, ...resolved};
            });
          };
          const ranking = target;
          target = path === 'rankingOptions' ? loadOptions : async function (_, request = {}) {
            const options = await loadOptions.call(this);
            const selected = {...request.options};
            for (const option of options) {
              const value = selected[option.key] ?? option.default;
              if (option.type === 'multi') {
                if (!Array.isArray(value) || (option.values && value.some(v => !option.values.some(choice => choice.value === v)))) {
                  throw new ParkError(ErrorCode.CONFIG, '未知列表');
                }
              } else if (option.values && !option.values.some(choice => choice.value === value)) {
                throw new ParkError(ErrorCode.CONFIG, '未知列表');
              }
              selected[option.key] = value;
            }
            const req = {...request, options: selected};
            const fromFeed = typeof ranking !== 'function' && board.feed && typeof this.feed === 'function';
            if (!fromFeed && typeof ranking !== 'function') throw new ParkError(ErrorCode.CONFIG, '未知列表');
            const page = fromFeed ? await this.feed(board.feed, req) : await ranking.call(this, board.key, req);
            return {...page, items: (page.items || []).map((item, index) => ({
              ...item,
              kind: board.kind === 'actress' || board.kind === 'seller' ? board.kind : 'work',
              ...(fromFeed ? {rank: item.rank ?? (Number(req.offset) || 0) + index + 1, workId: item.id} : {}),
            }))};
          };
        }
        if (path === 'feed') {
          const feed = (entry.def.feeds || []).find(item => item.key === args?.[0]);
          if (!feed) throw new ParkError(ErrorCode.CONFIG, '未知列表');
          const request = args?.[1] || {};
          args = [args[0], {...request, common: normalizeCommonFilters(request.common, feed.commonFilters || {})}];
        } else if (path === 'search') {
          const request = args?.[0] || {};
          args = [{...request, common: normalizeCommonFilters(request.common, entry.def.searchCommonFilters || {})}];
        }
        if (typeof target !== 'function') {
          throw new ParkError(ErrorCode.UNSUPPORTED, '{site}不支持{action}', { params: { site: entry.def.name, action: path } });
        }
        // Keep the source state shared, but bind HTTP to this invocation even
        // across awaits and nested source methods. Never use a global active ID.
        const http = invocation === undefined ? entry.def.http : createHttp(entry.def, invocation);
        const chatHttp = invocation === undefined ? entry.def.chatHttp : createChatHttp(entry.def, invocation);
        const receiver = invocation === undefined ? entry.def : new Proxy(entry.def, {
          get: (def, property, receiver) => property === 'http' ? http : property === 'chatHttp' ? chatHttp : Reflect.get(def, property, receiver),
          set: (def, property, value) => Reflect.set(def, property, value),
        });
        const value = await target.apply(receiver, args || []);
        if (path === 'metadataDetail' && value && typeof value.description === 'string') {
          const description = html.unescape(value.description);
          if (/<(?:br|p|div|section|article|ul|li|script|style)\b/i.test(description)) {
            value.description = html.paragraphs(html.parse('<html><body>' + description + '</body></html>').body).join('\n');
          }
        }
        return { ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value)) };
      } catch (err) {
        const code = (err && err.code) || ErrorCode.PARSE;
        const message = (err && err.message) || String(err);
        // The host logs the failure with the method name and the plugin's copy.
        const diagnostics = networkDiagnostics(err);
        // Messages are templates; their values travel separately so the app can translate them.
        const params = err && err.params && typeof err.params === 'object'
          ? Object.fromEntries(Object.entries(err.params).map(([k, v]) => [k, v == null ? '' : String(v)]))
          : undefined;
        return { ok: false, error: { code, message, params, status: err && err.status, url: err && err.url, diagnostics } };
      }
    },

  };

  global.Park = Park;
})(typeof globalThis !== 'undefined' ? globalThis : this);


/* ==== register 记录器 ==== */
(function (g) {
  const P = g.Park;
  if (!P) return;
  P.__defs = P.__defs || {};
  const orig = P.register.bind(P);
  P.register = function (def) {
    if (def && def.key) P.__defs[def.key] = def;
    return orig(def);
  };
})(typeof globalThis !== 'undefined' ? globalThis : this);

/* ==== source: cam4 (CAM4) ==== */

Park.register({
  i18n: {
  "zh-Hant": {
    "直播": "直播",
    "直播间暂无可用播放地址": "直播間暫無可用播放位址",
    "公开直播间": "公開直播間",
    "直播间不存在": "直播間不存在",
    "直播请求失败": "直播請求失敗",
    "直播数据无效": "直播資料無效",
    "未知直播列表": "未知直播列表"
  },
  "en": {
    "直播": "Live",
    "直播间暂无可用播放地址": "No playable live stream is available",
    "公开直播间": "Public live rooms",
    "直播间不存在": "Live room not found",
    "直播请求失败": "Live request failed",
    "直播数据无效": "Invalid live data",
    "未知直播列表": "Unknown live feed"
  },
  "ja": {
    "直播": "ライブ",
    "直播间暂无可用播放地址": "再生可能なライブ配信がありません",
    "公开直播间": "公開ライブ配信",
    "直播间不存在": "ライブ配信が見つかりません",
    "直播请求失败": "ライブ配信の取得に失敗しました",
    "直播数据无效": "ライブデータが無効です",
    "未知直播列表": "不明なライブ一覧"
  },
  "ko": {
    "直播": "라이브",
    "直播间暂无可用播放地址": "재생 가능한 라이브 방송이 없습니다",
    "公开直播间": "공개 라이브 방송",
    "直播间不存在": "라이브 방송을 찾을 수 없습니다",
    "直播请求失败": "라이브 요청에 실패했습니다",
    "直播数据无效": "라이브 데이터가 올바르지 않습니다",
    "未知直播列表": "알 수 없는 라이브 목록"
  },
  "es": {
    "直播": "Directo",
    "直播间暂无可用播放地址": "No hay una emisión reproducible disponible",
    "公开直播间": "Salas de emisión públicas",
    "直播间不存在": "Sala de directo no encontrada",
    "直播请求失败": "Error al solicitar el directo",
    "直播数据无效": "Datos de directo no válidos",
    "未知直播列表": "Lista de directos desconocida"
  },
  "ru": {
    "直播": "Эфир",
    "直播间暂无可用播放地址": "Нет доступного потока для воспроизведения",
    "公开直播间": "Открытые эфиры",
    "直播间不存在": "Эфир не найден",
    "直播请求失败": "Ошибка запроса эфира",
    "直播数据无效": "Некорректные данные эфира",
    "未知直播列表": "Неизвестный список эфиров"
  },
  "ar": {
    "直播": "بث مباشر",
    "直播间暂无可用播放地址": "لا يوجد بث متاح للتشغيل",
    "公开直播间": "غرف بث عامة",
    "直播间不存在": "غرفة البث غير موجودة",
    "直播请求失败": "فشل طلب البث",
    "直播数据无效": "بيانات البث غير صالحة",
    "未知直播列表": "قائمة بث غير معروفة"
  }
},
  key: 'cam4', name: 'CAM4', version: '0.0.10', minAppVersion: '0.13.6', type: 'video', category: 'live', language: 'en',
  chat: {domains: ['identitytoolkit.googleapis.com', 'cam4.firebaseio.com', ...Array.from({length: 10}, (_, i) => 'cam4-' + (i + 1) + '.firebaseio.com')]},
  color: '#ff5a5f', description: '公开直播间', homepage: 'https://www.cam4.com/',
  domains: ['cam4.com'], network: {mode: 'auto', origin: 'https://www.cam4.com', vpnHint: true},
  media: {mode: 'native', scope: 'session', origin: 'https://www.cam4.com'},
  imageHeaders: {Referer: 'https://www.cam4.com/'}, idPattern: '^[A-Za-z0-9_]{1,80}$',
  defaultFeed: 'popular', feeds: [{key: 'popular', label: '热门', options: [{key: 'gender', label: '分类', default: 'female', dynamic: true, values: []}]}],
  async filterOptions(req) {
    if (req.scope !== 'feed' || req.feed !== 'popular' || req.filter !== 'gender') throw Park.error('CONFIG', '筛选参数无效');
    const r = this.http.ensureOk(await this.http.get('https://www.cam4.com/')), doc = Park.html.parse(r.body), values = new Map();
    for (const a of doc.querySelectorAll('a[href]')) {
      let u; try { u = new URL(a.getAttribute('href'), 'https://www.cam4.com'); } catch (_) { continue; }
      const m = u.origin === 'https://www.cam4.com' && /^\/(female|male|transgender|couple)$/.exec(u.pathname);
      if (m && Park.html.text(a)) values.set(m[1], Park.html.text(a));
    }
    if (values.size < 2) throw Park.error('PARSE', '分类列表解析失败');
    return [...values].map(([value,label]) => ({value,label}));
  },
  validId(value) { const id = String(value || ''); if (!/^[A-Za-z0-9_]{1,80}$/.test(id)) throw Park.error('NOT_FOUND', '直播间不存在'); return id; },
  item(row) {
    const id = String(row?.username || ''), cover = String(row?.preview?.poster || '');
    if (!/^[A-Za-z0-9_]{1,80}$/.test(id) || row.showType !== 'PUBLIC_SHOW') return null;
    return {id, title: id, cover, coverAspect: 16 / 9,
      url: 'https://www.cam4.com/' + id, mediaKind: 'video', chapters: null};
  },
  async list(page = 1, gender = 'female') {
    if (!['female', 'male', 'transgender', 'couple'].includes(gender)) throw Park.error('CONFIG', '筛选参数无效');
    const r = await this.http.post('https://www.cam4.com/graph', {readOnly: true, json: {query: 'query getTrendingCamsData($input: BroadcastsInput) { broadcasts(input: $input) {total items {id username showType viewers preview {src poster}}} }', variables: {input: {cursor: {first: 20, offset: (page - 1) * 20}, filters: [], gender, orderBy: 'trending'}}}, timeout: 10000});
    if (!r.ok) throw Park.error('HTTP', '直播请求失败', {status: r.status});
    let data; try { data = r.json(); } catch (_) { throw Park.error('PARSE', '直播数据无效'); }
    const rows = data?.data?.broadcasts?.items;
    if (!Array.isArray(rows)) throw Park.error('PARSE', '直播数据无效');
    return {items: rows.map(x => this.item(x)).filter(Boolean), page, hasNext: page * 20 < Number(data.data.broadcasts.total)};
  },
  async feed(key, req = {}) { if (key !== 'popular') throw Park.error('CONFIG', '未知直播列表'); return this.list(Math.max(1, Math.floor(Number(req.page) || 1)), String(req.options?.gender || 'female')); },
  publicUrl(value, base = this.BASE) {
    // CDN 主机会更换，只要求是公网 HTTPS 地址；作品身份仍按站点域名校验。
    try { const url = new URL(String(value).trim(), base); return Park.url.parse(url.href, base, [url.hostname]); } catch (_) { return null; }
  },
  async detail(value) {
    const id = this.validId(value), r = await this.http.get('https://www.cam4.com/rest/v1.0/profile/' + encodeURIComponent(id) + '/streamInfo', {timeout: 10000});
    if (r.status === 404) throw Park.error('NOT_FOUND', '直播间不存在'); if (!r.ok) throw Park.error('HTTP', '直播请求失败', {status: r.status});
    let d; try { d = r.json(); } catch (_) { throw Park.error('PARSE', '直播数据无效'); }
    const media = this.publicUrl(d?.cdnURL || d?.edgeURL, 'https://www.cam4.com'); if (!media) throw Park.error('UNSUPPORTED', '直播间暂无可用播放地址');
    return {id, title: id, url: 'https://www.cam4.com/' + id, cover: '', description: '', tags: [], chapters: null, mediaKind: 'video'};
  },
  async liveChat(value) {
    const id = this.validId(value).toLowerCase();
    const response = this.http.ensureOk(await this.http.get('https://api.cam4.com/webchat/requestAccess', {
      params: {r: Date.now(), roomname: id, chat_history_limit: '0'}, headers: {Referer: 'https://www.cam4.com/' + id},
    }));
    const raw = response.json(), access = raw.data || raw;
    const shard = Park.url.parse(access.shard, undefined, this.chat.domains.filter(x => x.endsWith('.firebaseio.com')));
    if (!shard || !this.chat.domains.includes(shard.hostname) || typeof access.firebase_token_v2 !== 'string' || typeof access.firebase_app_config?.apiKey !== 'string') throw Park.error('PARSE', '直播数据无效');
    const result = await this.chatHttp.request({url: 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=' + encodeURIComponent(access.firebase_app_config.apiKey), method: 'POST', json: {token: access.firebase_token_v2, returnSecureToken: true}});
    const token = result.json().idToken;
    if (typeof token !== 'string' || !token) throw Park.error('PARSE', '直播数据无效');
    const target = new URL('/c/' + id + '.json', shard.href);
    target.searchParams.set('auth', token);
    return {transport: 'sse', url: target.href, state: {initial: true, current: {}}};
  },
  liveChatEvent(state, event) {
    const out = {state: {...state}, messages: []};
    if (event.type !== 'message') return out;
    if (event.event === 'cancel' || event.event === 'auth_revoked') return {...out, error: true};
    if (!['put', 'patch'].includes(event.event)) return out;
    let value; try { value = JSON.parse(event.data); } catch (_) { throw Park.error('PARSE', '直播数据无效'); }
    const previous = state.current || {};
    let current;
    if (value.path === '/') current = event.event === 'patch' ? {...previous, ...(value.data || {})} : value.data || {};
    else if (value.path === '/m' || value.path === '/p') current = {...previous, [value.path.slice(1)]: value.data};
    else return out;
    let pending = {...state.pending};
    if (value.path === '/' && event.event === 'put') pending = {m: true, p: true};
    else if (value.path === '/') {
      if (Object.hasOwn(value.data || {}, 'm')) pending.m = true;
      if (Object.hasOwn(value.data || {}, 'p')) pending.p = true;
    } else pending[value.path.slice(1)] = true;
    out.state = {initial: false, current, pending}; out.connected = true;
    // p identifies actual light chat messages; notices and gifts have separate payloads.
    if (typeof current.m !== 'string' || !current.m.trim() || typeof current.p !== 'string' || current.gid) return out;
    if (current.m === previous.m && current.p === previous.p) return out;
    // Firebase 可分开更新正文和压缩作者；凑齐同一更新后再展示，避免套用上一条作者。
    if (!pending.m || !pending.p) return out;
    out.state.pending = {};
    const parts = current.p.split('$');
    if (parts.length < 3) return out;
    const author = parts[1], stamp = parts[2];
    out.messages.push({id: current.p + ':' + current.m, text: current.m.slice(0, 2000), author: author.slice(0, 100), isHistory: state.initial !== false, serverTime: stamp});
    return out;
  },
  async videos(value) {
    const id = this.validId(value), r = await this.http.get('https://www.cam4.com/rest/v1.0/profile/' + encodeURIComponent(id) + '/streamInfo', {timeout: 10000});
    if (!r.ok) throw Park.error(r.status === 404 ? 'NOT_FOUND' : 'HTTP', r.status === 404 ? '直播间不存在' : '直播请求失败', {status: r.status});
    let d; try { d = r.json(); } catch (_) { throw Park.error('PARSE', '直播数据无效'); }
    const url = this.publicUrl(d?.cdnURL || d?.edgeURL, 'https://www.cam4.com')?.href;
    if (!url) throw Park.error('UNSUPPORTED', '直播间暂无可用播放地址');
    return [{url, format: 'hls', label: '直播', preferred: true, headers: {Referer: 'https://www.cam4.com/'}}];
  },
});



/* ==== source: soop (SOOP) ==== */

Park.register({
  i18n: {
    "zh-Hant": {
      "直播请求失败": "直播請求失敗",
      "直播数据无效": "直播資料無效",
      "未知直播列表": "未知直播列表",
      "直播间不存在或已下线": "直播間不存在或已下線",
      "直播间需要原站认证或订阅": "直播間需要原站認證或訂閱",
      "直播间需要密码": "直播間需要密碼",
      "直播间暂无可用播放地址": "直播間暫無可用播放位址",
      "韩国性感舞蹈与比基尼直播，按原站标签筛选": "韓國性感舞蹈與比基尼直播，依原站標籤篩選",
      "性感直播": "性感直播",
      "性感舞蹈": "性感舞蹈",
      "比基尼": "比基尼",
      "直播内容不符合本站点范围": "直播內容不符合本站點範圍"
    },
    "ja": {
      "直播请求失败": "ライブ配信の取得に失敗しました",
      "直播数据无效": "ライブデータが無効です",
      "未知直播列表": "不明なライブ一覧",
      "直播间不存在或已下线": "ライブ配信が終了したか見つかりません",
      "直播间需要原站认证或订阅": "この配信には元サイトでの認証または登録が必要です",
      "直播间需要密码": "この配信にはパスワードが必要です",
      "直播间暂无可用播放地址": "再生可能なライブ配信がありません",
      "韩国性感舞蹈与比基尼直播，按原站标签筛选": "韓国のセクシーダンス・ビキニ配信。元サイトのタグで絞り込み",
      "性感直播": "セクシー配信",
      "性感舞蹈": "セクシーダンス",
      "比基尼": "ビキニ",
      "直播内容不符合本站点范围": "この配信はソースの対象外です"
    },
    "ko": {
      "直播请求失败": "라이브 요청에 실패했습니다",
      "直播数据无效": "라이브 데이터가 올바르지 않습니다",
      "未知直播列表": "알 수 없는 라이브 목록",
      "直播间不存在或已下线": "라이브 방송이 종료되었거나 없습니다",
      "直播间需要原站认证或订阅": "원본 사이트의 인증 또는 구독이 필요한 방송입니다",
      "直播间需要密码": "비밀번호가 필요한 방송입니다",
      "直播间暂无可用播放地址": "재생 가능한 라이브 방송이 없습니다",
      "韩国性感舞蹈与比基尼直播，按原站标签筛选": "원본 태그로 선별한 한국 섹시 댄스·비키니 방송",
      "性感直播": "섹시 방송",
      "性感舞蹈": "섹시 댄스",
      "比基尼": "비키니",
      "直播内容不符合本站点范围": "이 방송은 소스의 콘텐츠 범위에 맞지 않습니다"
    },
    "en": {
      "直播请求失败": "Live request failed",
      "直播数据无效": "Invalid live data",
      "未知直播列表": "Unknown live feed",
      "直播间不存在或已下线": "Live room is offline or unavailable",
      "直播间需要原站认证或订阅": "This room requires verification or a subscription on the original site",
      "直播间需要密码": "This room requires a password",
      "直播间暂无可用播放地址": "No playable live stream is available",
      "韩国性感舞蹈与比基尼直播，按原站标签筛选": "Korean sexy dance and bikini streams filtered by original tags",
      "性感直播": "Sexy streams",
      "性感舞蹈": "Sexy dance",
      "比基尼": "Bikini",
      "直播内容不符合本站点范围": "This stream is outside the source content scope"
    },
    "es": {
      "直播请求失败": "Error al solicitar el directo",
      "直播数据无效": "Datos de directo no válidos",
      "未知直播列表": "Lista de directos desconocida",
      "直播间不存在或已下线": "La sala no existe o está desconectada",
      "直播间需要原站认证或订阅": "Esta sala requiere verificación o suscripción en el sitio original",
      "直播间需要密码": "Esta sala requiere una contraseña",
      "直播间暂无可用播放地址": "No hay una emisión reproducible disponible",
      "韩国性感舞蹈与比基尼直播，按原站标签筛选": "Directos coreanos de baile sexy y bikini filtrados por etiquetas originales",
      "性感直播": "Directos sensuales",
      "性感舞蹈": "Baile sexy",
      "比基尼": "Bikini",
      "直播内容不符合本站点范围": "Este directo queda fuera del contenido de la fuente"
    },
    "ru": {
      "直播请求失败": "Ошибка запроса эфира",
      "直播数据无效": "Некорректные данные эфира",
      "未知直播列表": "Неизвестный список эфиров",
      "直播间不存在或已下线": "Эфир недоступен или завершён",
      "直播间需要原站认证或订阅": "Для эфира нужна проверка или подписка на исходном сайте",
      "直播间需要密码": "Для эфира нужен пароль",
      "直播间暂无可用播放地址": "Нет доступного потока для воспроизведения",
      "韩国性感舞蹈与比基尼直播，按原站标签筛选": "Корейские эфиры с соблазнительными танцами и бикини, отобранные по тегам",
      "性感直播": "Соблазнительные эфиры",
      "性感舞蹈": "Соблазнительные танцы",
      "比基尼": "Бикини",
      "直播内容不符合本站点范围": "Этот эфир не соответствует тематике источника"
    },
    "ar": {
      "直播请求失败": "فشل طلب البث",
      "直播数据无效": "بيانات البث غير صالحة",
      "未知直播列表": "قائمة بث غير معروفة",
      "直播间不存在或已下线": "غرفة البث غير متاحة أو غير متصلة",
      "直播间需要原站认证或订阅": "تتطلب هذه الغرفة التحقق أو الاشتراك في الموقع الأصلي",
      "直播间需要密码": "تتطلب هذه الغرفة كلمة مرور",
      "直播间暂无可用播放地址": "لا يوجد بث متاح للتشغيل",
      "韩国性感舞蹈与比基尼直播，按原站标签筛选": "بث كوري للرقص المثير والبيكيني حسب وسوم الموقع الأصلية",
      "性感直播": "بث مثير",
      "性感舞蹈": "رقص مثير",
      "比基尼": "بيكيني",
      "直播内容不符合本站点范围": "هذا البث خارج نطاق محتوى المصدر"
    }
  },
  key: 'soop', name: 'SOOP', version: '0.0.7', minAppVersion: '0.9.2', type: 'video', category: 'live', language: 'ko',
  color: '#0569FF', description: '韩国性感舞蹈与比基尼直播，按原站标签筛选',
  homepage: 'https://www.sooplive.co.kr/', domains: ['sooplive.co.kr', 'sooplive.com'],
  network: {mode: 'auto', origin: 'https://play.sooplive.co.kr', vpnHint: true},
  chat: {domains: ['*.sooplive.com:8041']},
  imageHeaders: {Referer: 'https://play.sooplive.co.kr/'},
  media: {mode: 'native', scope: 'session', origin: 'https://play.sooplive.co.kr'},
  idPattern: '^[A-Za-z0-9_]{1,64}/[1-9]\\d{0,11}$',
  linkPatterns: ['play\\.sooplive\\.(?:co\\.kr|com)/([A-Za-z0-9_]{1,64}/[1-9]\\d{0,11})(?:[/?#]|$)'],
  defaultFeed: 'sexy',
  feeds: [
    {key: 'sexy', label: '性感直播'}, {key: 'sexyDance', label: '性感舞蹈'},
    {key: 'bikini', label: '比基尼'},
  ],
  BASE: 'https://live.sooplive.co.kr', PLAY: 'https://play.sooplive.co.kr/',

  validId(value) {
    const id = String(value || '');
    if (!/^[A-Za-z0-9_]{1,64}\/[1-9]\d{0,11}$/.test(id)) throw Park.error('NOT_FOUND', '直播间不存在或已下线');
    return id;
  },
  async json(url, options = {}, post = false) {
    const request = {...options, readOnly: true, headers: {Referer: this.PLAY, ...options.headers}, timeout: 15000};
    const r = post ? await this.http.post(url, request) : await this.http.get(url, request);
    if (!r.ok) throw Park.error('HTTP', '直播请求失败', {status: r.status});
    try { return r.json(); } catch (_) { throw Park.error('PARSE', '直播数据无效'); }
  },
  cover(value) {
    // 直播截图 CDN 会更换主机，只要求是公网 HTTPS 地址。
    try { const u = new URL(String(value).trim(), this.PLAY); return Park.url.parse(u.href, this.PLAY, [u.hostname])?.href || ''; } catch (_) { return ''; }
  },
  tags(values) {
    const tags = (Array.isArray(values) ? values : []).filter(x => typeof x === 'string' && x.trim())
      .map(x => ({name: x.trim(), keyword: x.trim()}));
    return tags.length ? [{namespace: 'tag', label: '标签', tags}] : [];
  },
  matchesFocus(row) {
    // 只在真人摄像头、音乐舞蹈类中接受明确标签；年龄级别、泛舞蹈或标题蹭词均不足以入选。
    const category = Number(row?.broad_cate_no ?? row?.CATE);
    if (![130000, 30001].includes(category)) return false;
    const values = row?.hash_tags ?? row?.HASH_TAGS;
    const tags = (Array.isArray(values) ? values : []).filter(x => typeof x === 'string').map(x => x.trim());
    const has = pattern => tags.some(tag => pattern.test(tag));
    return has(/^(?:섹시댄스|섹시여캠|섹시남캠)$/) ||
      (has(/^(?:여캠|남캠|신입여캠|신입남캠)$/) &&
        (has(/^(?:비키니|란제리)$/) || (has(/^섹시$/) && has(/^댄스$/))));
  },
  item(row) {
    const id = String(row?.user_id || '') + '/' + String(row?.broad_no || '');
    const cover = this.cover(row?.broad_thumb || row?.broad_img);
    if (!/^[A-Za-z0-9_]{1,64}\/[1-9]\d{0,11}$/.test(id) || !row?.broad_title) return null;
    if (!this.anonymous(row)) return null;
    if (!this.matchesFocus(row)) return null;
    return {id, title: String(row.broad_title), cover, coverAspect: 16 / 9,
      url: this.PLAY + id, authors: row.user_nick ? [String(row.user_nick)] : [],
      views: Number(row.total_view_cnt) || 0, tags: this.tags(row.hash_tags), mediaKind: 'video', chapters: null};
  },
  page(value) { return Math.max(1, Math.floor(Number(value) || 1)); },
  anonymous(row) {
    return row.is_password !== 'Y' && !(Number(row.subscription_only) > 0) && !(Number(row.broad_grade) > 0);
  },
  list(rows, page, hasNext) {
    if (!Array.isArray(rows)) throw Park.error('PARSE', '直播数据无效');
    // 筛选后允许空页，仍按原站的 hasNext 翻页，不能把无匹配误报为解析失败。
    if (rows.some(row => !row || typeof row !== 'object' || !row.user_id || !row.broad_no || !row.broad_title)) {
      throw Park.error('PARSE', '直播数据无效');
    }
    const items = rows.map(row => this.item(row)).filter(Boolean);
    if (rows.length && !items.length && rows.some(row => this.matchesFocus(row) && this.anonymous(row))) {
      throw Park.error('PARSE', '直播数据无效');
    }
    return {items, page, hasNext};
  },
  async feed(key, req = {}) {
    const queries = {sexy: '섹시', sexyDance: '섹시댄스', bikini: '비키니'};
    if (!Object.prototype.hasOwnProperty.call(queries, key)) throw Park.error('CONFIG', '未知直播列表');
    return this.search({...req, keyword: queries[key]});
  },
  async search(req = {}) {
    const page = this.page(req.page), keyword = String(req.keyword || '').trim();
    if (!keyword) return {items: [], page, hasNext: false};
    const data = await this.json('https://sch.sooplive.co.kr/api.php', {params: {
      m: 'liveSearch', v: '2.0', szKeyword: keyword, szOrder: 'view_cnt', nPageNo: page, nListCnt: 20,
    }});
    if (String(data?.RESULT) !== '1' || typeof data.HAS_MORE_LIST !== 'boolean') throw Park.error('PARSE', '直播数据无效');
    return this.list(data.REAL_BROAD, page, data.HAS_MORE_LIST);
  },
  checkChannel(channel) {
    if (!channel || typeof channel !== 'object') throw Park.error('PARSE', '直播数据无效');
    if (Number(channel.RESULT) === 0) throw Park.error('NOT_FOUND', '直播间不存在或已下线');
    if (Number(channel.RESULT) === -6) throw Park.error('LOGIN_REQUIRED', '直播间需要原站认证或订阅');
    if (Number(channel.RESULT) < 0) throw Park.error('UNSUPPORTED', '直播间暂无可用播放地址');
    if (Number(channel.RESULT) !== 1) throw Park.error('PARSE', '直播数据无效');
    if (channel.BPWD === 'Y') throw Park.error('AUTH', '直播间需要密码');
    return channel;
  },
  async channel(value) {
    const id = this.validId(value), [bid, bno] = id.split('/');
    const data = await this.json(this.BASE + '/afreeca/player_live_api.php', {form: {bid}}, true);
    const channel = this.checkChannel(data?.CHANNEL);
    if (String(channel.BNO) !== bno || String(channel.BJID) !== bid || channel.BSTATUS !== 'BROADING') {
      throw Park.error('NOT_FOUND', '直播间不存在或已下线');
    }
    if (!this.matchesFocus(channel)) throw Park.error('UNSUPPORTED', '直播内容不符合本站点范围');
    return channel;
  },
  async detail(value) {
    const id = this.validId(value), channel = await this.channel(id);
    if (!channel.TITLE) throw Park.error('PARSE', '直播数据无效');
    return {id, title: String(channel.TITLE), cover: this.cover('https://liveimg.sooplive.com/m/' + channel.BNO),
      coverAspect: 16 / 9, url: this.PLAY + id, authors: channel.BJNICK ? [String(channel.BJNICK)] : [],
      tags: this.tags(channel.HASH_TAGS), mediaKind: 'video', chapters: null};
  },
  async chatPacket(service, body) {
    const length = unescape(encodeURIComponent(body)).length;
    return '\x1d\t' + String(service).padStart(4, '0') + String(length).padStart(6, '0') + '00' + await Park.crypto.uuid() + body;
  },
  async liveChat(value) {
    const id = this.validId(value), channel = await this.channel(id);
    if (Number(channel.GRADE) > 0) throw Park.error('LOGIN_REQUIRED', '直播间需要原站认证或订阅');
    const host = String(channel.CHDOMAIN || '').toLowerCase(), room = String(channel.CHATNO || '');
    const ticket = String(channel.FTK || '');
    // 原站按房间动态分配节点；授权只覆盖单层子域的固定端口，业务层进一步约束节点名称。
    if (!/^chat-[0-9a-f]{8}\.sooplive\.com$/.test(host) || Number(channel.CHPT) !== 8040 ||
        !/^[1-9]\d{0,14}$/.test(room) || ticket.length > 16384 || /[\x00-\x1f\x7f]/.test(ticket)) {
      throw Park.error('PARSE', '直播数据无效');
    }
    return {transport: 'websocket', url: 'wss://' + host + ':8041/Websocket/' + id.split('/')[0],
      headers: {Origin: 'https://play.sooplive.com', Referer: 'https://play.sooplive.com/'},
      protocols: ['chat'], binary: true, heartbeatIntervalMs: 60000,
      state: {id, room, ticket, stage: 'initial', seen: []}};
  },
  async liveChatEvent(state, event) {
    const out = {state: {...state, seen: [...(state.seen || [])]}, send: [], messages: []};
    if (event.type === 'open') {
      if (state.stage !== 'initial') return {...out, error: true};
      out.state.stage = 'login';
      out.send.push(await this.chatPacket(1, '\f\f\f16\f'));
      return out;
    }
    if (event.type === 'tick') {
      if (state.stage === 'connected') out.send.push(await this.chatPacket(0, '\f'));
      return out;
    }
    if (event.type !== 'message' || typeof event.data !== 'string') return out;
    const raw = event.data;
    if (raw.length < 51 || !/^\x1d\t\d{12}/.test(raw) ||
        Number(raw.slice(6, 12)) !== unescape(encodeURIComponent(raw.slice(50))).length || raw[50] !== '\f' || !raw.endsWith('\f')) {
      return {...out, error: true};
    }
    const code = Number(raw.slice(2, 6)), error = Number(raw.slice(12, 14));
    if (error || [3, 11, 88].includes(code)) return {...out, error: true};
    if (code === 1 && state.stage === 'login') {
      out.state.stage = 'joining';
      out.send.push(await this.chatPacket(2, '\f' + state.room + '\f' + state.ticket + '\f0\f\f\f'));
      delete out.state.ticket;
    } else if (code === 2 && state.stage === 'joining') {
      out.state.stage = 'connected';
      out.connected = true;
    }
    // 只接公开聊天消息；加入房间的名单、公告、私聊、礼物和历史通知均不转为弹幕。
    if (code !== 5 || state.stage !== 'connected') return out;
    const fields = raw.slice(50).split('\f').slice(1, -1), messageId = raw.slice(14, 50);
    if (fields.length < 7 || ['1', '2'].includes(fields[3]) || !fields[0].trim() ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(messageId) ||
        out.state.seen.includes(messageId)) return out;
    out.state.seen.push(messageId);
    if (out.state.seen.length > 512) out.state.seen.shift();
    out.messages.push({id: state.id + ':' + messageId, text: fields[0].replace(/\r/g, '').slice(0, 2000), author: fields[5].slice(0, 100)});
    return out;
  },
  async videos(value) {
    const channel = await this.channel(value);
    const data = await this.json(this.BASE + '/afreeca/player_live_api.php', {form: {
      bno: channel.BNO, stream_type: 'common', type: 'aid', quality: 'master',
    }}, true);
    const token = this.checkChannel(data?.CHANNEL);
    if (typeof token.AID !== 'string' || !token.AID || typeof channel.CDN !== 'string' || !channel.CDN) {
      throw Park.error('UNSUPPORTED', '直播间暂无可用播放地址');
    }
    const assigned = await this.json('https://livestream-manager.sooplive.com/broad_stream_assign.html', {params: {
      return_type: channel.CDN, broad_key: channel.BNO + '-common-master-hls',
    }});
    // 分配到的直播 CDN 由原站决定，按会话授权，只校验公网 HTTPS 与 HLS 路径。
    let url = null;
    try { const u = new URL(String(assigned?.view_url || ''), this.PLAY); url = Park.url.parse(u.href, this.PLAY, [u.hostname]); } catch (_) {}
    if (!url || !/\.m3u8$/i.test(url.pathname)) {
      throw Park.error('UNSUPPORTED', '直播间暂无可用播放地址');
    }
    url.searchParams.set('aid', token.AID);
    return [{url: url.href, format: 'hls', label: '直播', preferred: true, headers: {Referer: this.PLAY}}];
  },
});


/* ==== source: soop_recording (SOOP 录播) ==== */

Park.register({
  "i18n": {
    "zh-Hant": {
      "SOOP 录播": "SOOP 錄播",
      "韩国性感舞蹈与比基尼录播，按原站标签筛选": "韓國性感舞蹈與比基尼錄播，依原站標籤篩選",
      "性感舞蹈": "性感舞蹈",
      "比基尼": "比基尼",
      "内衣": "內衣",
      "视频不存在": "影片不存在",
      "视频请求失败": "影片請求失敗",
      "视频数据无效": "影片資料無效",
      "未知视频列表": "未知影片列表",
      "视频暂不可播放": "影片暫時無法播放",
      "视频内容不符合本站点范围": "影片內容不符合本站點範圍",
      "视频需要原站认证或订阅": "影片需要原站認證或訂閱"
    },
    "ja": {
      "SOOP 录播": "SOOP 録画",
      "韩国性感舞蹈与比基尼录播，按原站标签筛选": "元サイトのタグで絞り込んだ韓国のセクシーダンス・ビキニの録画",
      "性感舞蹈": "セクシーダンス",
      "比基尼": "ビキニ",
      "内衣": "ランジェリー",
      "视频不存在": "動画が見つかりません",
      "视频请求失败": "動画の取得に失敗しました",
      "视频数据无效": "動画データが無効です",
      "未知视频列表": "不明な動画一覧",
      "视频暂不可播放": "この動画は現在再生できません",
      "视频内容不符合本站点范围": "この動画はソースの対象外です",
      "视频需要原站认证或订阅": "元サイトでの認証または登録が必要です"
    },
    "ko": {
      "SOOP 录播": "SOOP 다시보기",
      "韩国性感舞蹈与比基尼录播，按原站标签筛选": "원본 태그로 선별한 한국 섹시 댄스·비키니 다시보기",
      "性感舞蹈": "섹시 댄스",
      "比基尼": "비키니",
      "内衣": "란제리",
      "视频不存在": "동영상을 찾을 수 없습니다",
      "视频请求失败": "동영상 요청에 실패했습니다",
      "视频数据无效": "동영상 데이터가 올바르지 않습니다",
      "未知视频列表": "알 수 없는 동영상 목록",
      "视频暂不可播放": "현재 재생할 수 없는 동영상입니다",
      "视频内容不符合本站点范围": "이 동영상은 소스의 콘텐츠 범위에 맞지 않습니다",
      "视频需要原站认证或订阅": "원본 사이트의 인증 또는 구독이 필요합니다"
    },
    "en": {
      "SOOP 录播": "SOOP Recordings",
      "韩国性感舞蹈与比基尼录播，按原站标签筛选": "Korean sexy dance and bikini recordings filtered by original tags",
      "性感舞蹈": "Sexy dance",
      "比基尼": "Bikini",
      "内衣": "Lingerie",
      "视频不存在": "Video not found",
      "视频请求失败": "Video request failed",
      "视频数据无效": "Invalid video data",
      "未知视频列表": "Unknown video feed",
      "视频暂不可播放": "This video is currently unavailable",
      "视频内容不符合本站点范围": "This video is outside the source content scope",
      "视频需要原站认证或订阅": "This video requires verification or a subscription on the original site"
    },
    "es": {
      "SOOP 录播": "SOOP Grabaciones",
      "韩国性感舞蹈与比基尼录播，按原站标签筛选": "Grabaciones coreanas de baile sexy y bikini filtradas por etiquetas originales",
      "性感舞蹈": "Baile sexy",
      "比基尼": "Bikini",
      "内衣": "Lencería",
      "视频不存在": "Vídeo no encontrado",
      "视频请求失败": "Error al solicitar el vídeo",
      "视频数据无效": "Datos de vídeo no válidos",
      "未知视频列表": "Lista de vídeos desconocida",
      "视频暂不可播放": "Este vídeo no está disponible",
      "视频内容不符合本站点范围": "Este vídeo queda fuera del contenido de la fuente",
      "视频需要原站认证或订阅": "Este vídeo requiere verificación o suscripción en el sitio original"
    },
    "ru": {
      "SOOP 录播": "SOOP Записи",
      "韩国性感舞蹈与比基尼录播，按原站标签筛选": "Корейские записи с соблазнительными танцами и бикини, отобранные по тегам",
      "性感舞蹈": "Соблазнительные танцы",
      "比基尼": "Бикини",
      "内衣": "Бельё",
      "视频不存在": "Видео не найдено",
      "视频请求失败": "Ошибка запроса видео",
      "视频数据无效": "Некорректные данные видео",
      "未知视频列表": "Неизвестный список видео",
      "视频暂不可播放": "Видео сейчас недоступно",
      "视频内容不符合本站点范围": "Это видео не соответствует тематике источника",
      "视频需要原站认证或订阅": "Для видео нужна проверка или подписка на исходном сайте"
    },
    "ar": {
      "SOOP 录播": "SOOP تسجيلات",
      "韩国性感舞蹈与比基尼录播，按原站标签筛选": "تسجيلات كورية للرقص المثير والبيكيني حسب وسوم الموقع الأصلية",
      "性感舞蹈": "رقص مثير",
      "比基尼": "بيكيني",
      "内衣": "ملابس داخلية",
      "视频不存在": "الفيديو غير موجود",
      "视频请求失败": "فشل طلب الفيديو",
      "视频数据无效": "بيانات الفيديو غير صالحة",
      "未知视频列表": "قائمة فيديو غير معروفة",
      "视频暂不可播放": "هذا الفيديو غير متاح حالياً",
      "视频内容不符合本站点范围": "هذا الفيديو خارج نطاق محتوى المصدر",
      "视频需要原站认证或订阅": "يتطلب الفيديو التحقق أو الاشتراك في الموقع الأصلي"
    }
  },
  "key": "soop_recording",
  "name": "SOOP 录播",
  "description": "韩国性感舞蹈与比基尼录播，按原站标签筛选",
  version: '0.0.8', minAppVersion: '0.13.6',
  "type": "video",
  "category": "recording",
  "FILE_TYPE": "REVIEW"
,
  color: '#0569FF', language: 'ko',
  homepage: 'https://vod.sooplive.co.kr/', domains: ['sooplive.co.kr', 'sooplive.com'],
  network: {mode: 'auto', origin: 'https://vod.sooplive.co.kr', vpnHint: true},
  imageHeaders: {Referer: 'https://vod.sooplive.co.kr/'},
  media: {mode: 'native', scope: 'session', origin: 'https://vod.sooplive.co.kr'},
  idPattern: '^[1-9]\\d{0,11}$',
  defaultFeed: 'sexyDance',
  feeds: [{key: 'sexyDance', label: '性感舞蹈'}, {key: 'bikini', label: '比基尼'}, {key: 'lingerie', label: '内衣'}],
  VOD: 'https://vod.sooplive.co.kr/player/',
  validId(value) {
    const id = String(value || '');
    if (!/^[1-9]\d{0,11}$/.test(id)) throw Park.error('NOT_FOUND', '视频不存在');
    return id;
  },
  async json(url, options = {}, post = false) {
    const request = {...options, readOnly: true, timeout: 15000, headers: {Referer: 'https://vod.sooplive.co.kr/', ...options.headers}};
    const response = post ? await this.http.post(url, request) : await this.http.get(url, request);
    if (!response.ok) throw Park.error('HTTP', '视频请求失败', {status: response.status});
    try { return response.json(); } catch (_) { throw Park.error('PARSE', '视频数据无效'); }
  },
  matchesFocus(row) {
    // 使用原站作品类型与标签，不用年龄等级或搜索标题替代内容判定。
    if (row?.file_type !== this.FILE_TYPE || String(row?.vod_category) !== '00130000') return false;
    const tags = (Array.isArray(row.hash_tags) ? row.hash_tags : []).filter(x => typeof x === 'string').map(x => x.trim());
    const has = pattern => tags.some(tag => pattern.test(tag));
    return has(/^(?:섹시댄스|섹시여캠|섹시남캠|비키니|란제리)$/) ||
      (has(/^(?:여캠|남캠|신입여캠|신입남캠)$/) && has(/^섹시$/) && has(/^댄스$/));
  },
  cover(value) {
    // 原站历史数据仍给 HTTP 图片，统一升级 HTTPS；图片 CDN 会更换主机，只要求是公网地址。
    let image;
    try { image = new URL(value); } catch (_) { return ''; }
    if (!['http:', 'https:'].includes(image.protocol)) return '';
    image.protocol = 'https:';
    return Park.url.parse(image.href, this.VOD, [image.hostname])?.href || '';
  },
  tags(values) {
    const tags = (Array.isArray(values) ? values : []).filter(x => typeof x === 'string' && x.trim()).map(x => ({name: x.trim(), keyword: x.trim()}));
    return tags.length ? [{namespace: 'tag', label: '标签', tags}] : [];
  },
  duration(row) {
    const milliseconds = Number(row.total_file_duration ?? row.vod_duration);
    if (Number.isFinite(milliseconds) && milliseconds > 0) return milliseconds / 1000;
    const parts = String(row.duration || '').split(':');
    return parts.length >= 2 && parts.every(x => /^\d+$/.test(x)) ? parts.reduce((seconds, x) => seconds * 60 + Number(x), 0) : undefined;
  },
  item(row) {
    if (!this.matchesFocus(row)) return null;
    const id = String(row.title_no || ''), title = String(row.title || '').trim();
    if (!/^[1-9]\d{0,11}$/.test(id) || !title) return null;
    if (Number(row.grade) >= 19 || row.ppv || row.ppv_yn === 'Y' || Number(row.fan_flag) > 0 || Number(row.subs_flag) > 0 || (row.auth && row.auth !== 'OPEN_ALL')) return null;
    const vertical = row.v_thumb || (row.use_vertical_thumbnail ? row.vertical_thumbnail_path : '');
    const cover = this.cover(vertical || row.thumbnail_path || row.thumbnail);
    return {id, title, cover, coverBlurred: Number(row.grade) >= 19, coverAspect: vertical ? 9 / 16 : 16 / 9,
      url: this.VOD + id, mediaKind: 'video', authors: row.user_nick ? [String(row.user_nick)] : [],
      tags: this.tags(row.hash_tags), views: Number(row.view_cnt) || 0, uploaded: row.reg_date || undefined, duration: this.duration(row), chapters: null};
  },
  async feed(key, req = {}) {
    const queries = {sexyDance: '섹시댄스', bikini: '비키니', lingerie: '란제리'};
    if (!Object.prototype.hasOwnProperty.call(queries, key)) throw Park.error('CONFIG', '未知视频列表');
    // 原站无对应主题推荐页，使用真实视频搜索按观看人数排序。
    return this.search({...req, keyword: queries[key]});
  },
  async search(req = {}) {
    const page = Math.max(1, Math.floor(Number(req.page) || 1)), keyword = String(req.keyword || '').trim();
    if (!keyword) return {items: [], page, hasNext: false};
    const data = await this.json('https://sch.sooplive.co.kr/api.php', {params: {
      l: 'DF', m: 'vodSearch', w: 'webk', isMobile: 0, szType: 'json', c: 'UTF-8', v: '5.0',
      tab: 'vod', isHashSearch: 0, szKeyword: keyword, szFileType: this.FILE_TYPE,
      szTerm: '1year', nPageNo: page, nListCnt: 30, location: 'total_search', szOrder: 'view_cnt',
    }});
    if (Number(data?.RESULT) !== 1 || !Array.isArray(data.DATA) || typeof data.HAS_MORE_LIST !== 'boolean' ||
        data.DATA.some(row => !row || !row.title_no || !row.title || typeof row.file_type !== 'string')) {
      throw Park.error('PARSE', '视频数据无效');
    }
    // 空筛选页仍保留原站分页状态，不回退到无关娱乐视频。
    return {items: data.DATA.map(row => this.item(row)).filter(Boolean), page, hasNext: data.HAS_MORE_LIST};
  },
  async metadata(value) {
    const id = this.validId(value);
    const response = await this.json('https://api.m.sooplive.co.kr/station/video/a/view', {form: {nTitleNo: id, nApiLevel: 10}, headers: {Referer: this.VOD + id}}, true);
    const data = response?.data;
    if (Number(data?.code) === -6221) throw Park.error('NOT_FOUND', '视频不存在');
    if (Number(data?.code) === -6205) throw Park.error('AUTH', '视频暂不可播放');
    if (Number(response?.result) !== 1 || !data || typeof data !== 'object') throw Park.error('PARSE', '视频数据无效');
    if (Number(data.code) < 0) throw Park.error('UNSUPPORTED', '视频暂不可播放');
    if (String(data.title_no) !== id) throw Park.error('NOT_FOUND', '视频不存在');
    if (!this.matchesFocus(data)) throw Park.error('UNSUPPORTED', '视频内容不符合本站点范围');
    if (data.adult_status === 'notLogin' || data.sub_upload_type || data.is_paid || data.is_ppv) {
      throw Park.error('LOGIN_REQUIRED', '视频需要原站认证或订阅');
    }
    if (data.flag !== 'SUCCEED' || Number(data.is_public) !== 1) throw Park.error('UNSUPPORTED', '视频暂不可播放');
    if (!data.title || !Array.isArray(data.files)) throw Park.error('PARSE', '视频数据无效');
    return data;
  },
  parts(data) {
    if (!data.files.length || data.files.some(file => file?.hide !== 'N')) throw Park.error('UNSUPPORTED', '视频暂不可播放');
    const parts = data.files.map(file => {
      const id = String(file.file_info_key || (Number.isSafeInteger(Number(file.idx)) && Number(file.idx) > 0 ? file.idx : ''));
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !Number.isInteger(Number(file.file_order)) || Number(file.file_order) < 1) throw Park.error('PARSE', '视频数据无效');
      return {id, order: Number(file.file_order), file};
    }).sort((a, b) => a.order - b.order);
    if (new Set(parts.map(x => x.id)).size !== parts.length || new Set(parts.map(x => x.order)).size !== parts.length) throw Park.error('PARSE', '视频数据无效');
    if (this.FILE_TYPE === 'CATCH' && parts.length !== 1) throw Park.error('UNSUPPORTED', '视频暂不可播放');
    return parts;
  },
  async comments(value, req = {}) {
    const id = this.validId(value), page = Math.max(1, Math.floor(Number(req.page) || 1));
    if (req.parentId || (req.sort && req.sort !== 'default')) throw Park.error('UNSUPPORTED', '评论暂不支持此操作');
    let previous = [];
    if (req.cursor) {
      let state; try { state = JSON.parse(req.cursor); } catch (_) {}
      if (!state || state.work !== id || state.page !== page || !Array.isArray(state.ids)) throw Park.error('CONFIG', '评论参数无效');
      previous = state.ids;
    }
    const result = await this.json('https://api.m.sooplive.co.kr/station/comment/a/list', {
      form: {nTitleNo: id, nPageNo: page, nOrderType: '1', nRowsPerPage: 20}, headers: {Referer: this.VOD + id},
    }, true);
    const data = result?.data;
    if (Number(result?.result) !== 1 || !Array.isArray(data?.list) || typeof data.has_more !== 'boolean') throw Park.error('PARSE', '评论数据无效');
    const seen = new Set(previous), items = [];
    for (const row of data.list) {
      const commentId = String(row.p_comment_no || '');
      if (!/^[1-9]\d*$/.test(commentId) || seen.has(commentId)) continue;
      const body = Park.comments.html(String(row.comment || ''), this.VOD + id);
      const image = Park.comments.url(row.image_url, this.VOD);
      if (image) body.push({type: 'image', url: image});
      if (!body.length) continue;
      seen.add(commentId);
      items.push({id: commentId, author: {name: String(row.user_nick || ''), avatar: Park.comments.url(row.profile_img, this.VOD)},
        body, date: row.reg_date || undefined, likes: Number(row.like_cnt) || 0, replyCount: Number(row.c_comment_cnt) || 0});
    }
    if (data.list.length && !items.length && !data.list.every(row => previous.includes(String(row.p_comment_no)))) throw Park.error('PARSE', '评论数据无效');
    const hasNext = data.has_more && items.length > 0;
    return {items, page, total: Number(data.comment_cnt) || 0, hasNext,
      cursor: hasNext ? JSON.stringify({work: id, page: page + 1, ids: [...seen]}) : null};
  },
  async detail(value) {
    const id = this.validId(value), data = await this.metadata(id), parts = this.parts(data);
    const cover = this.cover(data.thumb);
    // 详情 thumb 是横向封面，不用视频分辨率推测封面比例。
    return {id, title: String(data.title), cover, coverAspect: 16 / 9,
      url: this.VOD + id, mediaKind: 'video', authors: data.writer_nick ? [String(data.writer_nick)] : [],
      tags: this.tags(data.hash_tags), duration: this.duration(data), views: Number(data.view_cnt) || 0, uploaded: data.write_tm || undefined,
      chapters: parts.length > 1 ? parts.map(part => ({id: part.id, title: String(part.order)})) : null,
      singleChapterId: parts.length === 1 ? parts[0].id : undefined};
  },
  async videos(value, episodeId = '_') {
    // 每次播放重新获取媒体；详情和播放都校验类型及内容范围，preview 不能绕过。
    const data = await this.metadata(value), parts = this.parts(data);
    const part = episodeId === '_' && parts.length === 1 ? parts[0] : parts.find(x => x.id === episodeId);
    if (!part) throw Park.error('NOT_FOUND', '视频不存在');
    // 点播 CDN 由原站决定，按会话授权，只校验公网 HTTPS 与 HLS 路径。
    let url = null;
    try { const u = new URL(String(part.file.file || ''), this.VOD); url = Park.url.parse(u.href, this.VOD, [u.hostname]); } catch (_) {}
    if (!url || !/\.m3u8$/i.test(url.pathname)) throw Park.error('UNSUPPORTED', '视频暂不可播放');
    return [{url: url.href, format: 'hls', label: '原画', preferred: true, headers: {Referer: this.VOD + this.validId(value)}}];
  },
});


/* ==== source: soop_shortvideo (SOOP 短视频) ==== */

Park.register({
  "i18n": {
    "zh-Hant": {
      "SOOP 短视频": "SOOP 短影片",
      "韩国性感舞蹈与比基尼短视频，按原站标签筛选": "韓國性感舞蹈與比基尼短影片，依原站標籤篩選",
      "性感舞蹈": "性感舞蹈",
      "比基尼": "比基尼",
      "内衣": "內衣",
      "视频不存在": "影片不存在",
      "视频请求失败": "影片請求失敗",
      "视频数据无效": "影片資料無效",
      "未知视频列表": "未知影片列表",
      "视频暂不可播放": "影片暫時無法播放",
      "视频内容不符合本站点范围": "影片內容不符合本站點範圍",
      "视频需要原站认证或订阅": "影片需要原站認證或訂閱"
    },
    "ja": {
      "SOOP 短视频": "SOOP ショート動画",
      "韩国性感舞蹈与比基尼短视频，按原站标签筛选": "元サイトのタグで絞り込んだ韓国のセクシーダンス・ビキニのショート動画",
      "性感舞蹈": "セクシーダンス",
      "比基尼": "ビキニ",
      "内衣": "ランジェリー",
      "视频不存在": "動画が見つかりません",
      "视频请求失败": "動画の取得に失敗しました",
      "视频数据无效": "動画データが無効です",
      "未知视频列表": "不明な動画一覧",
      "视频暂不可播放": "この動画は現在再生できません",
      "视频内容不符合本站点范围": "この動画はソースの対象外です",
      "视频需要原站认证或订阅": "元サイトでの認証または登録が必要です"
    },
    "ko": {
      "SOOP 短视频": "SOOP 숏폼",
      "韩国性感舞蹈与比基尼短视频，按原站标签筛选": "원본 태그로 선별한 한국 섹시 댄스·비키니 숏폼",
      "性感舞蹈": "섹시 댄스",
      "比基尼": "비키니",
      "内衣": "란제리",
      "视频不存在": "동영상을 찾을 수 없습니다",
      "视频请求失败": "동영상 요청에 실패했습니다",
      "视频数据无效": "동영상 데이터가 올바르지 않습니다",
      "未知视频列表": "알 수 없는 동영상 목록",
      "视频暂不可播放": "현재 재생할 수 없는 동영상입니다",
      "视频内容不符合本站点范围": "이 동영상은 소스의 콘텐츠 범위에 맞지 않습니다",
      "视频需要原站认证或订阅": "원본 사이트의 인증 또는 구독이 필요합니다"
    },
    "en": {
      "SOOP 短视频": "SOOP Short Videos",
      "韩国性感舞蹈与比基尼短视频，按原站标签筛选": "Korean sexy dance and bikini shorts filtered by original tags",
      "性感舞蹈": "Sexy dance",
      "比基尼": "Bikini",
      "内衣": "Lingerie",
      "视频不存在": "Video not found",
      "视频请求失败": "Video request failed",
      "视频数据无效": "Invalid video data",
      "未知视频列表": "Unknown video feed",
      "视频暂不可播放": "This video is currently unavailable",
      "视频内容不符合本站点范围": "This video is outside the source content scope",
      "视频需要原站认证或订阅": "This video requires verification or a subscription on the original site"
    },
    "es": {
      "SOOP 短视频": "SOOP Vídeos cortos",
      "韩国性感舞蹈与比基尼短视频，按原站标签筛选": "Vídeos cortos coreanos de baile sexy y bikini filtrados por etiquetas originales",
      "性感舞蹈": "Baile sexy",
      "比基尼": "Bikini",
      "内衣": "Lencería",
      "视频不存在": "Vídeo no encontrado",
      "视频请求失败": "Error al solicitar el vídeo",
      "视频数据无效": "Datos de vídeo no válidos",
      "未知视频列表": "Lista de vídeos desconocida",
      "视频暂不可播放": "Este vídeo no está disponible",
      "视频内容不符合本站点范围": "Este vídeo queda fuera del contenido de la fuente",
      "视频需要原站认证或订阅": "Este vídeo requiere verificación o suscripción en el sitio original"
    },
    "ru": {
      "SOOP 短视频": "SOOP Короткие видео",
      "韩国性感舞蹈与比基尼短视频，按原站标签筛选": "Корейские короткие видео с соблазнительными танцами и бикини, отобранные по тегам",
      "性感舞蹈": "Соблазнительные танцы",
      "比基尼": "Бикини",
      "内衣": "Бельё",
      "视频不存在": "Видео не найдено",
      "视频请求失败": "Ошибка запроса видео",
      "视频数据无效": "Некорректные данные видео",
      "未知视频列表": "Неизвестный список видео",
      "视频暂不可播放": "Видео сейчас недоступно",
      "视频内容不符合本站点范围": "Это видео не соответствует тематике источника",
      "视频需要原站认证或订阅": "Для видео нужна проверка или подписка на исходном сайте"
    },
    "ar": {
      "SOOP 短视频": "SOOP مقاطع قصيرة",
      "韩国性感舞蹈与比基尼短视频，按原站标签筛选": "مقاطع كورية للرقص المثير والبيكيني حسب وسوم الموقع الأصلية",
      "性感舞蹈": "رقص مثير",
      "比基尼": "بيكيني",
      "内衣": "ملابس داخلية",
      "视频不存在": "الفيديو غير موجود",
      "视频请求失败": "فشل طلب الفيديو",
      "视频数据无效": "بيانات الفيديو غير صالحة",
      "未知视频列表": "قائمة فيديو غير معروفة",
      "视频暂不可播放": "هذا الفيديو غير متاح حالياً",
      "视频内容不符合本站点范围": "هذا الفيديو خارج نطاق محتوى المصدر",
      "视频需要原站认证或订阅": "يتطلب الفيديو التحقق أو الاشتراك في الموقع الأصلي"
    }
  },
  "key": "soop_shortvideo",
  "name": "SOOP 短视频",
  "description": "韩国性感舞蹈与比基尼短视频，按原站标签筛选",
  version: '0.0.8', minAppVersion: '0.13.6',
  "type": "video",
  "category": "shortvideo",
  "FILE_TYPE": "CATCH"
,
  color: '#0569FF', language: 'ko',
  homepage: 'https://vod.sooplive.co.kr/', domains: ['sooplive.co.kr', 'sooplive.com'],
  network: {mode: 'auto', origin: 'https://vod.sooplive.co.kr', vpnHint: true},
  imageHeaders: {Referer: 'https://vod.sooplive.co.kr/'},
  media: {mode: 'native', scope: 'session', origin: 'https://vod.sooplive.co.kr'},
  idPattern: '^[1-9]\\d{0,11}$',
  defaultFeed: 'sexyDance',
  feeds: [{key: 'sexyDance', label: '性感舞蹈'}, {key: 'bikini', label: '比基尼'}, {key: 'lingerie', label: '内衣'}],
  VOD: 'https://vod.sooplive.co.kr/player/',
  validId(value) {
    const id = String(value || '');
    if (!/^[1-9]\d{0,11}$/.test(id)) throw Park.error('NOT_FOUND', '视频不存在');
    return id;
  },
  async json(url, options = {}, post = false) {
    const request = {...options, readOnly: true, timeout: 15000, headers: {Referer: 'https://vod.sooplive.co.kr/', ...options.headers}};
    const response = post ? await this.http.post(url, request) : await this.http.get(url, request);
    if (!response.ok) throw Park.error('HTTP', '视频请求失败', {status: response.status});
    try { return response.json(); } catch (_) { throw Park.error('PARSE', '视频数据无效'); }
  },
  matchesFocus(row) {
    // 使用原站作品类型与标签，不用年龄等级或搜索标题替代内容判定。
    if (row?.file_type !== this.FILE_TYPE || String(row?.vod_category) !== '00130000') return false;
    const tags = (Array.isArray(row.hash_tags) ? row.hash_tags : []).filter(x => typeof x === 'string').map(x => x.trim());
    const has = pattern => tags.some(tag => pattern.test(tag));
    return has(/^(?:섹시댄스|섹시여캠|섹시남캠|비키니|란제리)$/) ||
      (has(/^(?:여캠|남캠|신입여캠|신입남캠)$/) && has(/^섹시$/) && has(/^댄스$/));
  },
  cover(value) {
    // 原站历史数据仍给 HTTP 图片，统一升级 HTTPS；图片 CDN 会更换主机，只要求是公网地址。
    let image;
    try { image = new URL(value); } catch (_) { return ''; }
    if (!['http:', 'https:'].includes(image.protocol)) return '';
    image.protocol = 'https:';
    return Park.url.parse(image.href, this.VOD, [image.hostname])?.href || '';
  },
  tags(values) {
    const tags = (Array.isArray(values) ? values : []).filter(x => typeof x === 'string' && x.trim()).map(x => ({name: x.trim(), keyword: x.trim()}));
    return tags.length ? [{namespace: 'tag', label: '标签', tags}] : [];
  },
  duration(row) {
    const milliseconds = Number(row.total_file_duration ?? row.vod_duration);
    if (Number.isFinite(milliseconds) && milliseconds > 0) return milliseconds / 1000;
    const parts = String(row.duration || '').split(':');
    return parts.length >= 2 && parts.every(x => /^\d+$/.test(x)) ? parts.reduce((seconds, x) => seconds * 60 + Number(x), 0) : undefined;
  },
  item(row) {
    if (!this.matchesFocus(row)) return null;
    const id = String(row.title_no || ''), title = String(row.title || '').trim();
    if (!/^[1-9]\d{0,11}$/.test(id) || !title) return null;
    if (Number(row.grade) >= 19 || row.ppv || row.ppv_yn === 'Y' || Number(row.fan_flag) > 0 || Number(row.subs_flag) > 0 || (row.auth && row.auth !== 'OPEN_ALL')) return null;
    const vertical = row.v_thumb || (row.use_vertical_thumbnail ? row.vertical_thumbnail_path : '');
    const cover = this.cover(vertical || row.thumbnail_path || row.thumbnail);
    return {id, title, cover, coverBlurred: Number(row.grade) >= 19, coverAspect: vertical ? 9 / 16 : 16 / 9,
      url: this.VOD + id, mediaKind: 'video', authors: row.user_nick ? [String(row.user_nick)] : [],
      tags: this.tags(row.hash_tags), views: Number(row.view_cnt) || 0, uploaded: row.reg_date || undefined, duration: this.duration(row), chapters: null};
  },
  async feed(key, req = {}) {
    const queries = {sexyDance: '섹시댄스', bikini: '비키니', lingerie: '란제리'};
    if (!Object.prototype.hasOwnProperty.call(queries, key)) throw Park.error('CONFIG', '未知视频列表');
    // 原站无对应主题推荐页，使用真实视频搜索按观看人数排序。
    return this.search({...req, keyword: queries[key]});
  },
  async search(req = {}) {
    const page = Math.max(1, Math.floor(Number(req.page) || 1)), keyword = String(req.keyword || '').trim();
    if (!keyword) return {items: [], page, hasNext: false};
    const data = await this.json('https://sch.sooplive.co.kr/api.php', {params: {
      l: 'DF', m: 'vodSearch', w: 'webk', isMobile: 0, szType: 'json', c: 'UTF-8', v: '5.0',
      tab: 'vod', isHashSearch: 0, szKeyword: keyword, szFileType: this.FILE_TYPE,
      szTerm: '1year', nPageNo: page, nListCnt: 30, location: 'total_search', szOrder: 'view_cnt',
    }});
    if (Number(data?.RESULT) !== 1 || !Array.isArray(data.DATA) || typeof data.HAS_MORE_LIST !== 'boolean' ||
        data.DATA.some(row => !row || !row.title_no || !row.title || typeof row.file_type !== 'string')) {
      throw Park.error('PARSE', '视频数据无效');
    }
    // 空筛选页仍保留原站分页状态，不回退到无关娱乐视频。
    return {items: data.DATA.map(row => this.item(row)).filter(Boolean), page, hasNext: data.HAS_MORE_LIST};
  },
  async metadata(value) {
    const id = this.validId(value);
    const response = await this.json('https://api.m.sooplive.co.kr/station/video/a/view', {form: {nTitleNo: id, nApiLevel: 10}, headers: {Referer: this.VOD + id}}, true);
    const data = response?.data;
    if (Number(data?.code) === -6221) throw Park.error('NOT_FOUND', '视频不存在');
    if (Number(data?.code) === -6205) throw Park.error('AUTH', '视频暂不可播放');
    if (Number(response?.result) !== 1 || !data || typeof data !== 'object') throw Park.error('PARSE', '视频数据无效');
    if (Number(data.code) < 0) throw Park.error('UNSUPPORTED', '视频暂不可播放');
    if (String(data.title_no) !== id) throw Park.error('NOT_FOUND', '视频不存在');
    if (!this.matchesFocus(data)) throw Park.error('UNSUPPORTED', '视频内容不符合本站点范围');
    if (data.adult_status === 'notLogin' || data.sub_upload_type || data.is_paid || data.is_ppv) {
      throw Park.error('LOGIN_REQUIRED', '视频需要原站认证或订阅');
    }
    if (data.flag !== 'SUCCEED' || Number(data.is_public) !== 1) throw Park.error('UNSUPPORTED', '视频暂不可播放');
    if (!data.title || !Array.isArray(data.files)) throw Park.error('PARSE', '视频数据无效');
    return data;
  },
  parts(data) {
    if (!data.files.length || data.files.some(file => file?.hide !== 'N')) throw Park.error('UNSUPPORTED', '视频暂不可播放');
    const parts = data.files.map(file => {
      const id = String(file.file_info_key || (Number.isSafeInteger(Number(file.idx)) && Number(file.idx) > 0 ? file.idx : ''));
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(id) || !Number.isInteger(Number(file.file_order)) || Number(file.file_order) < 1) throw Park.error('PARSE', '视频数据无效');
      return {id, order: Number(file.file_order), file};
    }).sort((a, b) => a.order - b.order);
    if (new Set(parts.map(x => x.id)).size !== parts.length || new Set(parts.map(x => x.order)).size !== parts.length) throw Park.error('PARSE', '视频数据无效');
    if (this.FILE_TYPE === 'CATCH' && parts.length !== 1) throw Park.error('UNSUPPORTED', '视频暂不可播放');
    return parts;
  },
  async comments(value, req = {}) {
    const id = this.validId(value), page = Math.max(1, Math.floor(Number(req.page) || 1));
    if (req.parentId || (req.sort && req.sort !== 'default')) throw Park.error('UNSUPPORTED', '评论暂不支持此操作');
    let previous = [];
    if (req.cursor) {
      let state; try { state = JSON.parse(req.cursor); } catch (_) {}
      if (!state || state.work !== id || state.page !== page || !Array.isArray(state.ids)) throw Park.error('CONFIG', '评论参数无效');
      previous = state.ids;
    }
    const result = await this.json('https://api.m.sooplive.co.kr/station/comment/a/list', {
      form: {nTitleNo: id, nPageNo: page, nOrderType: '1', nRowsPerPage: 20}, headers: {Referer: this.VOD + id},
    }, true);
    const data = result?.data;
    if (Number(result?.result) !== 1 || !Array.isArray(data?.list) || typeof data.has_more !== 'boolean') throw Park.error('PARSE', '评论数据无效');
    const seen = new Set(previous), items = [];
    for (const row of data.list) {
      const commentId = String(row.p_comment_no || '');
      if (!/^[1-9]\d*$/.test(commentId) || seen.has(commentId)) continue;
      const body = Park.comments.html(String(row.comment || ''), this.VOD + id);
      const image = Park.comments.url(row.image_url, this.VOD);
      if (image) body.push({type: 'image', url: image});
      if (!body.length) continue;
      seen.add(commentId);
      items.push({id: commentId, author: {name: String(row.user_nick || ''), avatar: Park.comments.url(row.profile_img, this.VOD)},
        body, date: row.reg_date || undefined, likes: Number(row.like_cnt) || 0, replyCount: Number(row.c_comment_cnt) || 0});
    }
    if (data.list.length && !items.length && !data.list.every(row => previous.includes(String(row.p_comment_no)))) throw Park.error('PARSE', '评论数据无效');
    const hasNext = data.has_more && items.length > 0;
    return {items, page, total: Number(data.comment_cnt) || 0, hasNext,
      cursor: hasNext ? JSON.stringify({work: id, page: page + 1, ids: [...seen]}) : null};
  },
  async detail(value) {
    const id = this.validId(value), data = await this.metadata(id), parts = this.parts(data);
    const cover = this.cover(data.thumb);
    // 详情 thumb 是横向封面，不用视频分辨率推测封面比例。
    return {id, title: String(data.title), cover, coverAspect: 16 / 9,
      url: this.VOD + id, mediaKind: 'video', authors: data.writer_nick ? [String(data.writer_nick)] : [],
      tags: this.tags(data.hash_tags), duration: this.duration(data), views: Number(data.view_cnt) || 0, uploaded: data.write_tm || undefined,
      chapters: parts.length > 1 ? parts.map(part => ({id: part.id, title: String(part.order)})) : null,
      singleChapterId: parts.length === 1 ? parts[0].id : undefined};
  },
  async videos(value, episodeId = '_') {
    // 每次播放重新获取媒体；详情和播放都校验类型及内容范围，preview 不能绕过。
    const data = await this.metadata(value), parts = this.parts(data);
    const part = episodeId === '_' && parts.length === 1 ? parts[0] : parts.find(x => x.id === episodeId);
    if (!part) throw Park.error('NOT_FOUND', '视频不存在');
    // 点播 CDN 由原站决定，按会话授权，只校验公网 HTTPS 与 HLS 路径。
    let url = null;
    try { const u = new URL(String(part.file.file || ''), this.VOD); url = Park.url.parse(u.href, this.VOD, [u.hostname]); } catch (_) {}
    if (!url || !/\.m3u8$/i.test(url.pathname)) throw Park.error('UNSUPPORTED', '视频暂不可播放');
    return [{url: url.href, format: 'hls', label: '原画', preferred: true, headers: {Referer: this.VOD + this.validId(value)}}];
  },
});


/* ==== source: asmrhoney (ASMRHoney) ==== */

(() => {
  const BASE = 'https://asmrhoney.com';
  const filters = [
    {key: 'region', label: '地区', default: 'zh', values: [
      {value: 'zh', label: '中文'}, {value: 'jp-kr', label: '日韩音声'},
      {value: 'western', label: '欧美'}, {value: 'all', label: '全部'},
    ]},
    {key: 'sort', label: '排序', default: 'views', values: [
      {value: 'views', label: '播放量'}, {value: 'recent', label: '最新'},
      {value: 'duration', label: '时长最长'}, {value: 'title', label: '标题'},
    ]},
    {key: 'creator', label: '创作者', default: 'all', dynamic: true, dependsOn: ['region'], values: []},
    {key: 'tag', label: '标签', default: 'all', dynamic: true, dependsOn: ['region', 'creator'], values: []},
  ];
  const copy = {
    'zh-Hant': {'中文与多语 ASMR 音视频，支持创作者和标签筛选': '中文與多語 ASMR 音視訊，支援創作者和標籤篩選', '日韩音声': '日韓音聲', '欧美': '歐美', '时长最长': '時長最長', '地区': '地區', '播放量': '播放量', '创作者': '創作者'},
    ja: {'中文与多语 ASMR 音视频，支持创作者和标签筛选': '中国語・多言語の ASMR 音声と動画。クリエイターとタグで検索', '日韩音声': '日本・韓国', '欧美': '欧米', '时长最长': '再生時間が長い順', '地区': '地域', '播放量': '再生数', '创作者': 'クリエイター'},
    ko: {'中文与多语 ASMR 音视频，支持创作者和标签筛选': '중국어 및 다국어 ASMR 음성과 영상, 창작자와 태그 필터 지원', '日韩音声': '일본·한국', '欧美': '서양', '时长最长': '재생 시간순', '地区': '지역', '播放量': '재생 수', '创作者': '창작자'},
    en: {'中文与多语 ASMR 音视频，支持创作者和标签筛选': 'Chinese and multilingual ASMR audio and video with creator and tag filters', '日韩音声': 'Japanese and Korean', '欧美': 'Western', '时长最长': 'Longest', '地区': 'Region', '播放量': 'Views', '创作者': 'Creator'},
    es: {'中文与多语 ASMR 音视频，支持创作者和标签筛选': 'Audio y vídeo ASMR chino y multilingüe con filtros de creador y etiquetas', '日韩音声': 'Japonés y coreano', '欧美': 'Occidental', '时长最长': 'Más largos', '地区': 'Región', '播放量': 'Reproducciones', '创作者': 'Creador'},
    ru: {'中文与多语 ASMR 音视频，支持创作者和标签筛选': 'Китайские и многоязычные ASMR аудио и видео с фильтрами авторов и тегов', '日韩音声': 'Японский и корейский', '欧美': 'Западные', '时长最长': 'Самые длинные', '地区': 'Регион', '播放量': 'Просмотры', '创作者': 'Автор'},
    ar: {'中文与多语 ASMR 音视频，支持创作者和标签筛选': 'صوت وفيديو ASMR صيني ومتعدد اللغات مع تصفية المبدعين والعلامات', '日韩音声': 'ياباني وكوري', '欧美': 'غربي', '时长最长': 'الأطول', '地区': 'المنطقة', '播放量': 'المشاهدات', '创作者': 'المبدع'},
  };
  const cache = new Map();

  Park.register({
    i18n: copy, key: 'asmrhoney', name: 'ASMRHoney', version: '0.0.5', minAppVersion: '0.13.6',
    type: 'voice', category: 'asmr', color: '#9A6572',
    description: '中文与多语 ASMR 音视频，支持创作者和标签筛选',
    homepage: BASE, domains: ['asmrhoney.com'], network: {mode: 'auto', vpnHint: true},
    media: {mode: 'native', scope: 'session', origin: BASE},
    imageHeaders: {Referer: BASE + '/'},
    defaultFeed: 'videos', feeds: [
      {key: 'videos', label: '视频', options: filters},
      {key: 'audio', label: '音频', options: filters.filter(option => option.key !== 'tag').map(option =>
        option.key === 'sort' ? {...option, default: 'recent', values: option.values.filter(value => value.value !== 'views')} : option)},
    ],
    searchFilters: [
      {key: 'kind', label: '类型', default: 'all', values: [
        {value: 'all', label: '全部'}, {value: 'video', label: '视频'}, {value: 'audio', label: '音频'},
      ]},
      ...filters.map(option => option.key === 'region' ? {...option, default: 'all'} : option.dynamic ? {...option, dependsOn: [...option.dependsOn, 'kind']} : option),
    ],

    slug(value) {
      const result = String(value || '');
      if (!/^[a-z0-9][a-z0-9-]{0,180}$/.test(result)) throw Park.error('NOT_FOUND', '内容不存在或已被删除');
      return result;
    },
    parseId(value) {
      const match = /^([cat]):([a-z0-9][a-z0-9-]{0,180})(?:\/t\/([a-z0-9][a-z0-9-]{0,180}))?$/.exec(String(value || ''));
      if (!match || (match[3] && match[1] !== 'a')) throw Park.error('NOT_FOUND', '内容不存在或已被删除');
      return {kind: match[1], slug: match[2], track: match[3] || ''};
    },
    safeUrl(raw) {
      let url;
      try { url = new URL(raw, BASE); } catch (_) {}
      if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) throw Park.error('PARSE', '媒体数据无效');
      return url.href;
    },
    async data(name) {
      if (!['audio', 'clips-search', 'streamers', 'triggers'].includes(name)) throw Park.error('CONFIG', '媒体数据无效');
      const saved = cache.get(name);
      if (saved && Date.now() - saved.time < 10 * 60 * 1000) return saved.value;
      const response = await this.http.get(BASE + '/data/' + name + '.json');
      if (!response.ok) throw Park.error('HTTP', 'HTTP {status}', {status: response.status, params: {status: response.status}});
      if (response.body.length > 4 * 1024 * 1024) throw Park.error('PARSE', '媒体数据无效');
      const value = response.json();
      if (!value || typeof value !== 'object') throw Park.error('PARSE', '媒体数据无效');
      cache.set(name, {time: Date.now(), value});
      return value;
    },
    async catalog() {
      const [audio, clips, streamers] = await Promise.all([this.data('audio'), this.data('clips-search'), this.data('streamers')]);
      if (!Array.isArray(audio.tracks) || !Array.isArray(audio.albums) || !Array.isArray(clips.clips) || !Array.isArray(streamers.streamers)) {
        throw Park.error('PARSE', '媒体数据无效');
      }
      return {audio, clips: clips.clips, creators: new Map(streamers.streamers.map(value => [value.slug, value]))};
    },
    language(creator) {
      const values = Array.isArray(creator?.language) ? creator.language : [];
      return values.length === 1 && ['zh', 'ja', 'ko', 'en'].includes(values[0]) ? values[0] : '';
    },
    item(entry, kind, creators) {
      const slug = this.slug(entry.slug), creator = creators.get(entry.creator);
      if (typeof entry.title !== 'string' || !entry.title.trim() || !creator) throw Park.error('PARSE', '媒体数据无效');
      const language = kind === 'clip'
        ? (['zh', 'ja', 'ko', 'en'].includes(entry.language) ? entry.language : '')
        : this.language(creator);
      const id = (kind === 'clip' ? 'c:' : kind === 'album' ? 'a:' : 't:') + slug;
      let cover = '';
      if (entry.coverWebpUrl || entry.coverUrl) cover = this.safeUrl(entry.coverWebpUrl || entry.coverUrl);
      return {id, title: entry.title, cover, coverAspect: kind === 'clip' ? 16 / 9 : 1,
        mediaKind: kind === 'clip' && entry.kind !== 'collection' ? 'video' : 'voice', authors: [creator.displayName || creator.name].filter(Boolean),
        ...(language ? {language} : {}),
        ...(language === 'zh' && kind !== 'clip' ? {voiceLanguageStatus: 'chineseSpoken'} : {}),
        ...(kind !== 'clip' ? {voiceMediaForm: 'audioOnly'} : entry.audioOnly === false ? {voiceMediaForm: 'videoOnly'} : {}),
        ...(Number(entry.duration || entry.totalDuration) > 0 ? {duration: String(entry.duration || entry.totalDuration)} : {})};
    },
    async listing(request, kind, keyword = '') {
      const selected = request.filters || request.options || {};
      const region = String(selected.region || (keyword ? 'all' : 'zh'));
      const sort = String(selected.sort || (kind === 'audio' ? 'recent' : 'views'));
      const creatorId = String(selected.creator || 'all');
      const tag = String(selected.tag || 'all');
      if (!['all', 'zh', 'jp-kr', 'western'].includes(region) || !['views', 'recent', 'duration', 'title'].includes(sort) ||
          (creatorId !== 'all' && !/^[a-z0-9][a-z0-9-]{0,180}$/.test(creatorId)) ||
      (tag !== 'all' && !/^[a-z0-9][a-z0-9_-]{0,180}$/.test(tag)) ||
          !['all', 'video', 'audio'].includes(kind)) throw Park.error('CONFIG', '筛选参数无效');
      const {audio, clips, creators} = await this.catalog();
      const rows = [
        ...(kind !== 'audio' ? clips.map(value => ({value, kind: 'clip'})) : []),
        ...(kind !== 'video' && tag === 'all' ? audio.albums.map(value => ({value, kind: 'album'})) : []),
        ...(kind !== 'video' && tag === 'all' ? audio.tracks.filter(value => !value.albumSlug).map(value => ({value, kind: 'track'})) : []),
      ];
      const query = keyword.toLocaleLowerCase();
      const filtered = rows.filter(({value, kind: rowKind}) => {
        const creator = creators.get(value.creator);
        if (!creator || value.status !== 'published') return false;
        if (region !== 'all' && creator.region !== region) return false;
        if (creatorId !== 'all' && value.creator !== creatorId) return false;
        if (tag !== 'all' && (rowKind !== 'clip' || !Array.isArray(value.tags) || !value.tags.includes(tag))) return false;
        if (!query) return true;
        return [value.title, value.title_en, value.title_ja, value.title_ko, creator.name, creator.displayName,
          ...(Array.isArray(creator.aliases) ? creator.aliases : []), ...(Array.isArray(value.tags) ? value.tags : [])]
          .some(text => typeof text === 'string' && text.toLocaleLowerCase().includes(query));
      });
      filtered.sort((a, b) => {
        const av = a.value, bv = b.value;
        const aViews = av.playCount == null ? null : Number(av.playCount);
        const bViews = bv.playCount == null ? null : Number(bv.playCount);
        const order = sort === 'views' ? (aViews == null ? (bViews == null ? 0 : 1) : bViews == null ? -1 : bViews - aViews)
          : sort === 'duration' ? Number(bv.duration || bv.totalDuration || 0) - Number(av.duration || av.totalDuration || 0)
          : sort === 'title' ? String(av.title).localeCompare(String(bv.title))
          : String(bv.publishedAt || '').localeCompare(String(av.publishedAt || ''));
        return order || String(av.slug).localeCompare(String(bv.slug));
      });
      const page = Math.max(1, Math.floor(Number(request.page) || 1)), size = 48;
      return {items: filtered.slice((page - 1) * size, page * size).map(row => this.item(row.value, row.kind, creators)),
        page, total: filtered.length, hasNext: page * size < filtered.length};
    },
    async feed(key, request) {
      if (key !== 'videos' && key !== 'audio') throw Park.error('CONFIG', '未知列表');
      return this.listing(request, key === 'videos' ? 'video' : 'audio');
    },
    async search(request) {
      const keyword = String(request.keyword || '').trim();
      if (!keyword) return {items: [], page: 1, hasNext: false};
      if (keyword.length > 200) throw Park.error('CONFIG', '筛选参数无效');
      return this.listing(request, String(request.filters?.kind || 'all'), keyword);
    },
    async filterOptions(request) {
      if (!['creator', 'tag'].includes(request.filter)) throw Park.error('CONFIG', '筛选参数无效');
      const values = request.values || {};
      const region = String(values.region || (request.scope === 'search' ? 'all' : 'zh'));
      const kind = request.scope === 'search' ? String(values.kind || 'all') : request.feed === 'audio' ? 'audio' : 'video';
      const {audio, clips, creators} = await this.catalog();
      const rows = [
        ...(kind !== 'audio' ? clips : []),
        ...(kind !== 'video' ? [...audio.albums, ...audio.tracks.filter(row => !row.albumSlug)] : []),
      ].filter(row => row.status === 'published' && creators.has(row.creator) &&
        (region === 'all' || creators.get(row.creator).region === region));
      if (request.filter === 'creator') {
        const used = new Set(rows.map(row => row.creator));
        return [{value: 'all', label: '全部'}, ...[...creators.values()].filter(row => used.has(row.slug))
          .map(row => ({value: this.slug(row.slug), label: String(row.displayName || row.name || '')}))];
      }
      const used = new Set(rows.filter(row => !values.creator || values.creator === 'all' || row.creator === values.creator)
        .flatMap(row => Array.isArray(row.tags) ? row.tags : []));
      const data = await this.data('triggers');
      if (!Array.isArray(data.triggers) || data.triggers.length > 499) throw Park.error('PARSE', '媒体数据无效');
      return [{value: 'all', label: '全部'}, ...data.triggers.filter(row => used.has(row.slug)).map(row => {
        const slug = String(row.slug || '');
        if (!/^[a-z0-9][a-z0-9_-]{0,180}$/.test(slug)) throw Park.error('PARSE', '媒体数据无效');
        return {value: slug, label: String(row.label_zh || slug)};
      })];
    },
    async resolve(value) {
      const id = this.parseId(value), {audio, clips, creators} = await this.catalog();
      let entry;
      if (id.kind === 'c') entry = clips.find(row => row.slug === id.slug);
      else if (id.kind === 'a') entry = audio.albums.find(row => row.slug === id.slug);
      else entry = audio.tracks.find(row => row.slug === id.slug && !row.albumSlug);
      if (!entry || entry.status !== 'published') throw Park.error('NOT_FOUND', '内容不存在或已被删除');
      return {id, entry, audio, creators};
    },
    async clip(slug) {
      this.slug(slug);
      const response = await this.http.get(BASE + '/data/clips/' + slug + '.json');
      if (!response.ok) throw Park.error('HTTP', 'HTTP {status}', {status: response.status, params: {status: response.status}});
      if (response.body.length > 4 * 1024 * 1024) throw Park.error('PARSE', '媒体数据无效');
      const clip = response.json()?.clip;
      if (!clip || clip.slug !== slug || clip.status !== 'published') throw Park.error('PARSE', '媒体数据无效');
      return clip;
    },
    async clipVideos(slug) {
      const clip = await this.clip(slug);
      if (!clip.videoUrl) throw Park.error('UNSUPPORTED', '此影片暂无可用播放地址');
      const url = this.safeUrl(clip.videoUrl), ext = new URL(url).pathname.split('.').pop().toLowerCase();
      if (!['mp4', 'm3u8'].includes(ext)) throw Park.error('UNSUPPORTED', '媒体格式不支持');
      return [{url, format: ext === 'm3u8' ? 'hls' : ext, label: '原画', preferred: true, headers: {Referer: BASE + '/'}}];
    },
    async collection(slug) {
      this.slug(slug);
      const key = 'collection:' + slug, saved = cache.get(key);
      if (saved && Date.now() - saved.time < 10 * 60 * 1000) return saved.value;
      const response = await this.http.get(BASE + '/collection/' + slug + '/');
      if (!response.ok) throw Park.error('HTTP', 'HTTP {status}', {status: response.status, params: {status: response.status}});
      if (response.body.length > 4 * 1024 * 1024) throw Park.error('PARSE', '媒体数据无效');
      const doc = Park.html.parse(response.body), rows = [], seen = new Set();
      for (const card of doc.querySelectorAll('main .clip-grid a.clip-card[href]')) {
        const url = new URL(card.getAttribute('href'), BASE);
        const match = /^\/(clip|collection)\/([a-z0-9][a-z0-9-]{0,180})\/$/.exec(url.pathname);
        if (url.origin !== BASE || !match || seen.has(match[2])) throw Park.error('PARSE', '媒体数据无效');
        seen.add(match[2]);
        rows.push({slug: match[2], kind: match[1] === 'collection' ? 'directory' : 'video',
          name: Park.html.text(card.querySelector('h3')) || match[2]});
      }
      const pictures = [...doc.querySelectorAll('main a.photo-gallery-item[href]')].map(card => this.safeUrl(card.getAttribute('href')));
      const hashes = pictures.length ? await Park.crypto.md5Hex(pictures) : [];
      pictures.forEach((url, index) => rows.push({slug: hashes[index], kind: 'image', url,
        name: decodeURIComponent(new URL(url).pathname.split('/').pop())}));
      if (!rows.length || rows.length > 5000) throw Park.error('PARSE', '媒体数据无效');
      cache.set(key, {time: Date.now(), value: rows});
      return rows;
    },
    async collectionFolder(value, directory, entry) {
      if (directory !== value && !String(directory).startsWith(value + '/d/')) throw Park.error('NOT_FOUND', '目录不存在');
      const path = directory === value ? [] : directory.slice(value.length + 3).split('/d/');
      if (path.length > 12) throw Park.error('PARSE', '媒体数据无效');
      let rows = await this.collection(entry.collectionSlug || this.parseId(value).slug);
      for (const slug of path) {
        if (!rows.some(row => row.kind === 'directory' && row.slug === slug)) throw Park.error('NOT_FOUND', '目录不存在');
        rows = await this.collection(slug);
      }
      return rows;
    },
    async collectionNode(value, nodeId, entry) {
      const match = /^(.*)\/(v|i)\/([a-z0-9-]+)(?:\/s\/([a-z0-9-]+))?$/.exec(String(nodeId));
      if (!match) throw Park.error('NOT_FOUND', '内容不存在或已被删除');
      const rows = await this.collectionFolder(value, match[1], entry);
      const row = rows.find(row => row.slug === match[3] && row.kind === (match[2] === 'v' ? 'video' : 'image'));
      if (!row || (row.kind === 'image' && match[4])) throw Park.error('NOT_FOUND', '内容不存在或已被删除');
      return {row, language: match[4] || ''};
    },
    clipSubtitles(id, clip) {
      if (clip.subtitleTracks == null) return [];
      if (!Array.isArray(clip.subtitleTracks) || clip.subtitleTracks.length > 50) throw Park.error('PARSE', '媒体数据无效');
      const seen = new Set();
      return clip.subtitleTracks.map(value => {
        const language = String(value?.srclang || '').toLowerCase();
        if (!/^[a-z]{2,3}(?:-[a-z0-9]{2,8})?$/.test(language) || seen.has(language)) throw Park.error('PARSE', '媒体数据无效');
        seen.add(language);
        const url = this.safeUrl(value.src);
        if (!/\.vtt$/i.test(new URL(url).pathname)) throw Park.error('UNSUPPORTED', '媒体格式不支持');
        return {id: 'c:' + id + '/s/' + language, language, url};
      }).sort((a, b) => Number(b.language === 'zh') - Number(a.language === 'zh'));
    },
    async detail(value) {
      const resolved = await this.resolve(value), {id, entry, creators} = resolved;
      if (id.track) throw Park.error('NOT_FOUND', '内容不存在或已被删除');
      const kind = id.kind === 'c' ? 'clip' : id.kind === 'a' ? 'album' : 'track';
      const item = this.item(entry, kind, creators);
      let description = '', subtitles = [];
      if (entry.kind === 'collection') {
        return {...item, url: BASE + '/collection/' + this.slug(entry.collectionSlug || id.slug) + '/',
          voiceRoot: {id: item.id, name: item.title, type: 'directory'}};
      }
      if (kind === 'clip') {
        const clip = await this.clip(id.slug);
        description = typeof clip.description === 'string' ? clip.description : '';
        subtitles = this.clipSubtitles(id.slug, clip);
      }
      return {...item, description, url: kind === 'clip' ? BASE + '/clip/' + id.slug + '/' : BASE + '/creator/' + entry.creator + '/?media=audio',
        ...(subtitles.length ? {voiceSubtitles: {'_': subtitles.map(subtitle => subtitle.id)}} : {}),
        ...(subtitles.some(subtitle => subtitle.language === 'zh') ? {voiceLanguageStatus: 'chineseSubtitled'} : {}),
        ...(kind === 'album' ? {voiceRoot: {id: item.id, name: item.title, type: 'directory'}} : {})};
    },
    async voiceDirectory(value, directory, options = {}) {
      const resolved = await this.resolve(value), {id, entry, audio} = resolved;
      if (entry.kind === 'collection') {
        const rows = await this.collectionFolder(value, directory, entry);
        const page = Math.max(1, Math.floor(Number(options.page) || 1)), nodes = [];
        const selected = rows.slice((page - 1) * 24, page * 24);
        // Resolve captions in small batches; large collections must not open
        // hundreds of detail requests before the first directory page appears.
        for (let offset = 0; offset < selected.length; offset += 4) {
          const batch = await Promise.all(selected.slice(offset, offset + 4).map(async row => {
            const nodeId = directory + '/' + (row.kind === 'directory' ? 'd' : row.kind === 'video' ? 'v' : 'i') + '/' + row.slug;
            if (row.kind !== 'video') return [{id: nodeId, name: row.name, type: row.kind}];
            const clip = await this.clip(row.slug);
            const captions = this.clipSubtitles(row.slug, clip).map(subtitle => ({...subtitle, id: nodeId + '/s/' + subtitle.language}));
            return [{id: nodeId, name: row.name + '.mp4', type: 'video', subtitleIds: captions.map(caption => caption.id)},
              ...captions.map(caption => ({id: caption.id, name: caption.language + '.vtt', type: 'subtitle', subtitleLanguage: caption.language}))];
          }));
          nodes.push(...batch.flat());
        }
        return {items: nodes, hasNext: page * 24 < rows.length};
      }
      if (id.kind !== 'a' || id.track || directory !== value) throw Park.error('NOT_FOUND', '目录不存在');
      const tracks = audio.tracks.filter(track => track.albumSlug === entry.slug && track.status === 'published');
      tracks.sort((a, b) => Number(a.trackNo || 0) - Number(b.trackNo || 0));
      const nodes = tracks.map((track, index) => {
        const extension = String(track.format || '').toLowerCase();
        if (!['mp3', 'm4a'].includes(extension)) throw Park.error('UNSUPPORTED', '媒体格式不支持');
        return {id: value + '/t/' + this.slug(track.slug), name: String(track.title || 'Track ' + (index + 1)) + '.' + extension, type: 'audio'};
      });
      const page = Math.max(1, Math.floor(Number(options.page) || 1));
      return {items: nodes.slice((page - 1) * 100, page * 100), hasNext: page * 100 < nodes.length};
    },
    async track(value, nodeId) {
      const resolved = await this.resolve(value), {id, entry, audio} = resolved;
      if (id.kind === 't' && !id.track && (nodeId === '_' || nodeId === value)) return entry;
      const node = this.parseId(nodeId);
      if (id.kind !== 'a' || node.kind !== 'a' || node.slug !== id.slug || !node.track) throw Park.error('NOT_FOUND', '内容不存在或已被删除');
      const track = audio.tracks.find(row => row.slug === node.track && row.albumSlug === entry.slug && row.status === 'published');
      if (!track) throw Park.error('NOT_FOUND', '内容不存在或已被删除');
      return track;
    },
    async voiceResource(id, nodeId) {
      const {entry} = await this.resolve(id);
      if (entry.kind === 'collection') {
        const {row, language} = await this.collectionNode(id, nodeId, entry);
        if (row.kind === 'image') return {url: row.url, format: new URL(row.url).pathname.split('.').pop().toLowerCase()};
        const subtitle = this.clipSubtitles(row.slug, await this.clip(row.slug)).find(subtitle => subtitle.language === language);
        if (!subtitle) throw Park.error('NOT_FOUND', '内容不存在或已被删除');
        return {url: subtitle.url, format: 'vtt'};
      }
      const root = this.parseId(id);
      if (root.kind === 'c' && !root.track) {
        const subtitle = this.clipSubtitles(root.slug, await this.clip(root.slug)).find(value => value.id === nodeId);
        if (!subtitle) throw Park.error('NOT_FOUND', '内容不存在或已被删除');
        return {url: subtitle.url, format: 'vtt'};
      }
      const track = await this.track(id, nodeId), format = String(track.format || '').toLowerCase();
      if (!['mp3', 'm4a'].includes(format)) throw Park.error('UNSUPPORTED', '媒体格式不支持');
      return {url: this.safeUrl(track.audioUrl), format};
    },
    async videos(value, episodeId) {
      const id = this.parseId(value);
      const {entry} = await this.resolve(value);
      if (entry.kind === 'collection') {
        const {row, language} = await this.collectionNode(value, episodeId, entry);
        if (row.kind !== 'video' || language) throw Park.error('NOT_FOUND', '内容不存在或已被删除');
        return this.clipVideos(row.slug);
      }
      if (id.kind === 'c' && !id.track) {
        return this.clipVideos(id.slug);
      }
      const track = await this.track(value, episodeId), format = String(track.format || '').toLowerCase();
      if (!['mp3', 'm4a'].includes(format)) throw Park.error('UNSUPPORTED', '媒体格式不支持');
      return [{url: this.safeUrl(track.audioUrl), format, label: '原画', preferred: true, headers: {Referer: BASE + '/'}}];
    },
  });
})();


/* ==== source: sinparty (SinParty) ==== */

Park.register({
  i18n: {
  "zh-Hant": {
    "直播": "直播",
    "直播间暂无可用播放地址": "直播間暫無可用播放位址",
    "自营公开直播间": "自營公開直播間",
    "直播间不存在": "直播間不存在",
    "直播间不存在或已下线": "直播間不存在或已下線",
    "直播请求失败": "直播請求失敗",
    "直播数据无效": "直播資料無效",
    "未知直播列表": "未知直播列表"
  },
  "en": {
    "直播": "Live",
    "直播间暂无可用播放地址": "No playable live stream is available",
    "自营公开直播间": "Public rooms hosted by this site",
    "直播间不存在": "Live room not found",
    "直播间不存在或已下线": "Live room is offline or unavailable",
    "直播请求失败": "Live request failed",
    "直播数据无效": "Invalid live data",
    "未知直播列表": "Unknown live feed"
  },
  "ja": {
    "直播": "ライブ",
    "直播间暂无可用播放地址": "再生可能なライブ配信がありません",
    "自营公开直播间": "サイト運営の公開ライブ配信",
    "直播间不存在": "ライブ配信が見つかりません",
    "直播间不存在或已下线": "ライブ配信が終了したか見つかりません",
    "直播请求失败": "ライブ配信の取得に失敗しました",
    "直播数据无效": "ライブデータが無効です",
    "未知直播列表": "不明なライブ一覧"
  },
  "ko": {
    "直播": "라이브",
    "直播间暂无可用播放地址": "재생 가능한 라이브 방송이 없습니다",
    "自营公开直播间": "사이트 자체 공개 라이브 방송",
    "直播间不存在": "라이브 방송을 찾을 수 없습니다",
    "直播间不存在或已下线": "라이브 방송이 종료되었거나 없습니다",
    "直播请求失败": "라이브 요청에 실패했습니다",
    "直播数据无效": "라이브 데이터가 올바르지 않습니다",
    "未知直播列表": "알 수 없는 라이브 목록"
  },
  "es": {
    "直播": "Directo",
    "直播间暂无可用播放地址": "No hay una emisión reproducible disponible",
    "自营公开直播间": "Salas públicas alojadas por el sitio",
    "直播间不存在": "Sala de directo no encontrada",
    "直播间不存在或已下线": "La sala no existe o está desconectada",
    "直播请求失败": "Error al solicitar el directo",
    "直播数据无效": "Datos de directo no válidos",
    "未知直播列表": "Lista de directos desconocida"
  },
  "ru": {
    "直播": "Эфир",
    "直播间暂无可用播放地址": "Нет доступного потока для воспроизведения",
    "自营公开直播间": "Собственные открытые эфиры сайта",
    "直播间不存在": "Эфир не найден",
    "直播间不存在或已下线": "Эфир недоступен или завершён",
    "直播请求失败": "Ошибка запроса эфира",
    "直播数据无效": "Некорректные данные эфира",
    "未知直播列表": "Неизвестный список эфиров"
  },
  "ar": {
    "直播": "بث مباشر",
    "直播间暂无可用播放地址": "لا يوجد بث متاح للتشغيل",
    "自营公开直播间": "غرف بث عامة يستضيفها الموقع",
    "直播间不存在": "غرفة البث غير موجودة",
    "直播间不存在或已下线": "غرفة البث غير متاحة أو غير متصلة",
    "直播请求失败": "فشل طلب البث",
    "直播数据无效": "بيانات البث غير صالحة",
    "未知直播列表": "قائمة بث غير معروفة"
  }
},
  key: 'sinparty', name: 'SinParty', version: '0.0.7', minAppVersion: '0.13.6', type: 'video', category: 'live', language: 'en',
  color: '#e83e8c', description: '自营公开直播间', homepage: 'https://sinparty.com/', domains: ['sinparty.com'],
  network: {mode: 'native', origin: 'https://sinparty.com', vpnHint: true},
  media: {mode: 'native', scope: 'session', origin: 'https://sinparty.com'},
  imageHeaders: {Referer: 'https://sinparty.com/'}, idPattern: '^user[0-9a-f]{8,64}$', defaultFeed: 'popular', feeds: [{key: 'popular', label: '热门'}],
  item(x) { if (!x?.creator_user_hash || !x?.model_hash || !x?.slug || (x.live_status !== true && x.isLive !== true) || x.type !== 'public') return null; const cover = String(x.thumbnail_url || ''); if (!cover) return null; return {id: String(x.creator_user_hash), title: String(x.title || x.slug), cover, coverAspect: 16/9, subtitle: String(x.country || ''), viewers: Number(x.viewers) || 0, url: 'https://sinparty.com' + String(x.live_url || '/' + x.slug), mediaKind: 'video', chapters: null}; },
  async api(path, options = {}) { const r = await this.http.get('https://api.sinparty.com/v2/web/live-cams/web-rtc' + path, {...options, timeout: 10000}); if (!r.ok) throw Park.error('HTTP', '直播请求失败', {status: r.status}); try { return r.json()?.data; } catch (_) { throw Park.error('PARSE', '直播数据无效'); } },
  async feed(key, req = {}) {
    if (key !== 'popular') throw Park.error('CONFIG', '未知直播列表');
    const page = Math.max(1, Number(req.page) || 1);
    if (page > 1) return {items: [], page, hasNext: false};
    const data = await this.api('', {params: {page: 1}});
    if (!Array.isArray(data?.items)) throw Park.error('PARSE', '直播数据无效');
    const candidates = data.items.map(x => this.item(x)).filter(Boolean), items = [];
    // 推荐索引可能滞后，展示前核对房间状态；限制并发并保留推荐顺序。
    for (let offset = 0; offset < candidates.length; offset += 4) {
      const batch = await Promise.all(candidates.slice(offset, offset + 4).map(async item => {
        const room = await this.api('/' + encodeURIComponent(item.id));
        if (room?.user_hash !== item.id || room.isLive !== true || room.type !== 'public' ||
            !this.publicUrl(room.playback_url, 'https://sinparty.com')) return null;
        return item;
      }));
      items.push(...batch.filter(Boolean));
    }
    return {items, page, hasNext: false};
  },
  publicUrl(value, base = this.BASE) {
    // CDN 主机会更换，只要求是公网 HTTPS 地址；作品身份仍按站点域名校验。
    try { const url = new URL(String(value).trim(), base); return Park.url.parse(url.href, base, [url.hostname]); } catch (_) { return null; }
  },
  async detail(value) { const id = String(value || ''); if (!/^user[0-9a-f]{8,64}$/.test(id)) throw Park.error('NOT_FOUND', '直播间不存在'); const d = await this.api('/' + encodeURIComponent(id)); if (d?.user_hash !== id || !d.isLive || d.type !== 'public') throw Park.error('NOT_FOUND', '直播间不存在或已下线'); const path = String(d.live_url || ''); return {id, title: path.split('/').filter(Boolean).pop() || id, cover: String(d.thumbnail_url || d.snapshot || ''), coverAspect: 16 / 9, url: Park.url.parse(path, 'https://sinparty.com', this.domains)?.href || '', mediaKind: 'video', chapters: null, description: String(d.details || ''), tags: []}; },
  async videos(value) { const id = String(value || ''); if (!/^user[0-9a-f]{8,64}$/.test(id)) throw Park.error('NOT_FOUND', '直播间不存在'); const d = await this.api('/' + encodeURIComponent(id)); const url = this.publicUrl(d?.playback_url, 'https://sinparty.com')?.href; if (!url || d?.user_hash !== id || d.isLive !== true || d.type !== 'public') throw Park.error('UNSUPPORTED', '直播间暂无可用播放地址'); return [{url, format: 'hls', label: '直播', preferred: true, headers: {Referer: 'https://sinparty.com/'}}]; },
});



/* ==== source: nudecosplay (NudeCosplay) ==== */

/* 由 tools/build_gallery_sources.mjs 生成；请修改模板与站点配置。 */
(function () {
  'use strict';
  const SITE = {
  "key": "nudecosplay",
  "name": "NudeCosplay",
  "domain": "nudecosplay.biz",
  "home": "https://nudecosplay.biz",
  "api": "https://nudecosplay.biz/wp-json/wp/v2",
  "color": "#C957CE",
  "language": "en",
  "description": "Cosplay 写真图集，支持总热门、月热门与周热门",
  "ero": 1790,
  "nude": 1794,
  "categories": [],
  "excludeCategories": [],
  "excludeTags": [],
  "aiCategories": [
    3373
  ],
  "aiTags": [],
  "popular": "/most-popular/",
  "popularSelector": ".jeg_main_content article .jeg_post_title a[href]",
  "month": "/popular-this-month/",
  "week": "/popular-this-week/",
  "titleNoise": "\\s*/nudecosplay\\.biz/\\s*$"
};
  const PAGE_SIZE = 20;
  const EXCLUDES = {categories: SITE.excludeCategories, tags: SITE.excludeTags};
  const cache = new Map();
  const popularCache = new Map();
  const option = {key: 'rating', label: '站点分级', type: 'select', default: 'all', values: [
    {value: 'all', label: '全部'}, {value: 'ero', label: '非裸露分类'}, {value: 'nude', label: '裸露分类'},
  ]};
  const filters = [...(SITE.ero ? [option] : []), {key: 'category', label: '分类', type: 'select', default: '', dynamic: true, ...(SITE.ero ? {dependsOn: ['rating']} : {}), values: []}];

  function hostAllowed(url, domain = SITE.domain) {
    try {
      const u = new URL(url);
      return u.protocol === 'https:' && !u.username && !u.password && (!u.port || u.port === '443') &&
        (u.hostname === domain || u.hostname.endsWith('.' + domain));
    } catch (_) { return false; }
  }
  // 图片可能迁到独立 CDN（如 WordPress 图片加速域名），只要求是公网 HTTPS 地址；
  // 作品与链接身份仍用 hostAllowed 按站点域名校验。
  function imageAllowed(url) {
    try { const u = new URL(String(url || '').trim()); return !!Park.url.parse(u.href, u.href, [u.hostname]); } catch (_) { return false; }
  }
  function idValue(id) {
    let value;
    try { value = decodeURIComponent(String(id)); } catch (_) { throw Park.error('NOT_FOUND', '图集编号无效'); }
    if (!/^[\p{L}\p{N}_-]{1,240}$/u.test(value)) throw Park.error('NOT_FOUND', '图集编号无效');
    return value;
  }
  function numberFilter(value) {
    if (value === undefined || value === null || value === '') return '';
    if (!/^[1-9]\d{0,9}$/.test(String(value))) throw Park.error('CONFIG', '图片筛选参数无效');
    return String(value);
  }
  function pageNumber(value) { return Math.max(1, Math.floor(Number(value) || 1)); }
  function text(value) { return Park.html.strip(String(value || '')); }
  function title(post) { return text(post.title && post.title.rendered).replace(SITE.titleNoise ? new RegExp(SITE.titleNoise, 'i') : /$^/, '').trim(); }
  function terms(post, taxonomy) {
    return (post._embedded && post._embedded['wp:term'] || []).flat()
      .filter(t => t && t.taxonomy === taxonomy && Number.isInteger(t.id));
  }
  function excludes(source) {
    return {categories: [...EXCLUDES.categories, ...(source.config.blockAI ? SITE.aiCategories : [])],
      tags: [...EXCLUDES.tags, ...(source.config.blockAI ? SITE.aiTags : [])]};
  }
  function allowed(source, post, filters = {}) {
    if (!post || !Number.isSafeInteger(post.id) || post.id < 1) return false;
    const categories = post.categories || [], tags = post.tags || [], blocked = excludes(source);
    if (categories.some(c => blocked.categories.includes(c)) || tags.some(t => blocked.tags.includes(t))) return false;
    if (SITE.categories.length && !SITE.categories.some(c => categories.includes(c))) return false;
    if (SITE.ero && !categories.includes(SITE.ero) && !categories.includes(SITE.nude)) return false;
    if (filters.rating === 'ero' && (!categories.includes(SITE.ero) || categories.includes(SITE.nude))) return false;
    if (filters.rating === 'nude' && !categories.includes(SITE.nude)) return false;
    if (filters.category && !categories.includes(Number(filters.category))) return false;
    if (filters.tag && !tags.includes(Number(filters.tag))) return false;
    return true;
  }
  function images(post) {
    const doc = Park.html.parse(post.content && post.content.rendered || ''), out = [], seen = new Set();
    for (const img of doc.querySelectorAll('img')) {
      const url = Park.html.unescape(img.getAttribute('data-src') || img.getAttribute('src') || '').trim();
      if (!imageAllowed(url) || !/\.(?:jpe?g|png|webp|gif)$/i.test(new URL(url).pathname)) continue;
      if (SITE.domain !== 'pixibb.com' && !new URL(url).pathname.includes('/wp-content/uploads/')) continue;
      const width = Number(img.getAttribute('width')) || 0, height = Number(img.getAttribute('height')) || 0;
      if (width && height && Math.max(width, height) < 500 || seen.has(url)) continue;
      seen.add(url);
      out.push({url, ...(width ? {width} : {}), ...(height ? {height} : {})});
    }
    return out;
  }
  function remember(post) {
    cache.delete(String(post.id)); cache.set(String(post.id), {post, time: Date.now()});
    while (cache.size > 40) cache.delete(cache.keys().next().value);
  }
  function item(post) {
    const pages = images(post), media = (post._embedded && post._embedded['wp:featuredmedia'] || [])[0];
    const mediaUrl = media && media.source_url;
    const cover = imageAllowed(mediaUrl) ? mediaUrl : (pages[0] && pages[0].url || '');
    if (!pages.length || !title(post)) return null;
    const size = imageAllowed(mediaUrl) ? media.media_details || {} : pages[0];
    const category = terms(post, 'category').map(t => text(t.name)).join(' · ');
    return {id: String(post.id), title: title(post), cover, pages: pages.length, uploaded: post.date || '',
      category, ...(size.width > 0 && size.height > 0 ? {coverAspect: size.width / size.height} : {}),
      tags: terms(post, 'post_tag').map(t => text(t.name))};
  }
  function headersNumber(response, name) {
    const pair = Object.entries(response.headers || {}).find(([key]) => key.toLowerCase() === name);
    return pair && /^\d+$/.test(String(pair[1])) ? Number(pair[1]) : null;
  }
  function filtersFor(source, filters = {}) {
    const blocked = excludes(source), categories = [...SITE.categories];
    const params = {};
    if (SITE.ero) {
      const rating = filters.rating || 'all';
      if (!['all', 'ero', 'nude'].includes(rating)) throw Park.error('CONFIG', '图片筛选参数无效');
      categories.push(...(rating === 'ero' ? [SITE.ero] : rating === 'nude' ? [SITE.nude] : [SITE.ero, SITE.nude]));
      if (rating === 'ero') blocked.categories.push(SITE.nude);
    }
    const category = numberFilter(filters.category), tag = numberFilter(filters.tag);
    if (category) params.categories = category;
    else if (categories.length) params.categories = categories.join(',');
    if (tag) params.tags = tag;
    if (blocked.categories.length) params.categories_exclude = blocked.categories.join(',');
    if (blocked.tags.length) params.tags_exclude = blocked.tags.join(',');
    return params;
  }
  async function posts(source, params) {
    const response = await source.http.get(SITE.api + '/posts', {params: {_embed: 'wp:term,wp:featuredmedia', ...params}});
    if (!response.ok) {
      let code;
      try { code = response.json().code; } catch (_) { /* Status remains authoritative. */ }
      if (response.status === 400 && code === 'rest_post_invalid_page_number') return {data: [], response, ended: true};
      throw Park.error('HTTP', 'HTTP ' + response.status, {status: response.status});
    }
    const data = response.json();
    if (!Array.isArray(data)) throw Park.error('PARSE', '图集数据格式无效');
    data.forEach(remember);
    return {data, response, ended: false};
  }
  async function categoryOptions(source, rating = 'all') {
    const allowedIds = SITE.ero ? (rating === 'ero' ? [SITE.ero] : rating === 'nude' ? [SITE.nude] : [SITE.ero, SITE.nude]) : SITE.categories;
    const data = [];
    let pages = 1;
    for (let page = 1; page <= pages; page++) {
      const response = source.http.ensureOk(await source.http.get(SITE.api + '/categories', {params: {
        hide_empty: true, per_page: 100, page, orderby: 'count', order: 'desc',
        ...(allowedIds.length ? {include: allowedIds.join(',')} : {}),
      }}));
      const batch = response.json();
      if (!Array.isArray(batch)) throw Park.error('PARSE', '分类数据格式无效');
      data.push(...batch);
      pages = headersNumber(response, 'x-wp-totalpages') || 1;
      if (pages > 5) throw Park.error('PARSE', '分类数据格式无效');
    }
    return [{value: '', label: '全部'}, ...data.filter(category => Number.isInteger(category.id) && category.count > 0 &&
      !SITE.excludeCategories.includes(category.id) && !(source.config.blockAI && SITE.aiCategories.includes(category.id)) &&
      (!allowedIds.length || allowedIds.includes(category.id)))
      .map(category => ({value: String(category.id), label: text(category.name)}))];
  }
  async function listing(source, req, filters = {}, extra = {}) {
    const page = pageNumber(req.page), query = filtersFor(source, filters);
    const {data, response, ended} = await posts(source, {per_page: PAGE_SIZE, page, ...query, ...extra});
    const totalPages = headersNumber(response, 'x-wp-totalpages'), total = headersNumber(response, 'x-wp-total');
    return {items: data.filter(p => allowed(source, p, filters)).map(item).filter(Boolean), page,
      ...(totalPages !== null ? {totalPages} : {}), ...(total !== null ? {total} : {}),
      hasNext: !ended && (totalPages !== null ? page < totalPages : data.length === PAGE_SIZE)};
  }
  function popularSlugs(html) {
    const doc = Park.html.parse(html), slugs = [];
    let links;
    if (SITE.key === 'cosplaytele') {
      const heading = [...doc.querySelectorAll('h3')].find(h => /Popular Cosplay/i.test(Park.html.text(h)));
      const slider = heading && heading.parentElement.nextElementSibling;
      links = slider ? slider.querySelectorAll('.post-title a[href]') : [];
    } else links = doc.querySelectorAll(SITE.popularSelector);
    for (const link of links) {
      const href = link.getAttribute('href');
      if (!hostAllowed(href)) continue;
      const match = /^\/([^/]+)\/$/.exec(new URL(href).pathname);
      if (!match) continue;
      try { const slug = idValue(match[1]); if (!slugs.includes(slug)) slugs.push(slug); } catch (_) { /* Ignore non-work links. */ }
    }
    if (!slugs.length) throw Park.error('PARSE', '未找到图片推荐或热门列表');
    return slugs.slice(0, 100);
  }
  async function popular(source, req, path) {
    const filters = req.options || {}, params = filtersFor(source, filters);
    const cacheKey = path + JSON.stringify(params), cached = popularCache.get(cacheKey);
    let ordered;
    if (cached && Date.now() - cached.time < 60 * 1000) ordered = cached.items;
    else {
      const html = await source.http.text(SITE.home + path), slugs = popularSlugs(html), data = [];
      // Bounded REST batches avoid fetching dozens of full gallery bodies in one response.
      for (let offset = 0; offset < slugs.length; offset += PAGE_SIZE) {
        const batch = await posts(source, {per_page: PAGE_SIZE, slug: slugs.slice(offset, offset + PAGE_SIZE).join(','), ...params});
        data.push(...batch.data);
      }
      ordered = slugs.map(slug => data.find(p => {
        try { return decodeURIComponent(p.slug) === slug; } catch (_) { return false; }
      })).filter(p => allowed(source, p, filters)).map(item).filter(Boolean);
      popularCache.delete(cacheKey); popularCache.set(cacheKey, {time: Date.now(), items: ordered});
      while (popularCache.size > 12) popularCache.delete(popularCache.keys().next().value);
    }
    const page = pageNumber(req.page), totalPages = Math.max(1, Math.ceil(ordered.length / PAGE_SIZE));
    return {items: ordered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE), page, total: ordered.length, totalPages, hasNext: page < totalPages};
  }
  async function getPost(source, value) {
    const id = idValue(value), cached = cache.get(id);
    if (cached && Date.now() - cached.time < 5 * 60 * 1000) {
      if (!allowed(source, cached.post)) throw Park.error('BLOCKED', '此图集已被站点的筛选规则屏蔽');
      return cached.post;
    }
    let post;
    if (/^[1-9]\d{0,14}$/.test(id)) {
      post = await source.http.json(SITE.api + '/posts/' + id, {params: {_embed: 'wp:term,wp:featuredmedia'}});
    } else {
      const {data} = await posts(source, {slug: id, per_page: 1});
      post = data[0];
    }
    if (!post || !post.id) throw Park.error('NOT_FOUND', '图集不存在');
    if (!allowed(source, post)) throw Park.error('BLOCKED', '此图集已被站点的筛选规则屏蔽');
    if (!item(post)) throw Park.error('NOT_FOUND', '此图集没有可用图片');
    remember(post);
    return post;
  }

  Park.register({
    i18n: {
  "zh-Hant": {
    "Cosplay 写真图集，支持总热门、月热门与周热门": "Cosplay 寫真圖集，支援總熱門、月熱門與週熱門",
    "NudeCosplay": "NudeCosplay"
  },
  "ja": {
    "Cosplay 写真图集，支持总热门、月热门与周热门": "コスプレ写真集。総合・月間・週間の人気作品に対応",
    "NudeCosplay": "NudeCosplay"
  },
  "ko": {
    "Cosplay 写真图集，支持总热门、月热门与周热门": "코스플레이 화보, 전체·월간·주간 인기 목록 지원",
    "NudeCosplay": "NudeCosplay"
  },
  "en": {
    "Cosplay 写真图集，支持总热门、月热门与周热门": "Cosplay galleries with all-time, monthly and weekly popular works",
    "NudeCosplay": "NudeCosplay"
  },
  "es": {
    "Cosplay 写真图集，支持总热门、月热门与周热门": "Galerías de cosplay con populares de siempre, del mes y de la semana",
    "NudeCosplay": "NudeCosplay"
  },
  "ru": {
    "Cosplay 写真图集，支持总热门、月热门与周热门": "Косплей-галереи с популярными работами за всё время, месяц и неделю",
    "NudeCosplay": "NudeCosplay"
  },
  "ar": {
    "Cosplay 写真图集，支持总热门、月热门与周热门": "معارض كوسبلاي مع أعمال شائعة إجمالاً وشهرياً وأسبوعياً",
    "NudeCosplay": "NudeCosplay"
  }
},
    key: SITE.key, name: SITE.name, version: '0.0.7', minAppVersion: '0.9.2', type: 'comic', category: 'gallery',
    color: SITE.color, description: SITE.description, homepage: SITE.home, domains: [SITE.domain], language: SITE.language,
    network: {mode: 'native', vpnHint: true}, imageHeaders: {Referer: SITE.home + '/'},
    linkPatterns: [SITE.domain.replace(/\./g, '\\.') + '/([^/?#]+)(?:/|[?#]|$)'], idPattern: '^[1-9]\\d{0,14}$',
    defaultFeed: SITE.key === 'pixibb' ? 'recommend' : 'popular',
    feeds: [
      {key: SITE.key === 'pixibb' ? 'recommend' : 'popular', label: SITE.key === 'pixibb' ? '推荐' : '热门', options: filters},
      ...(SITE.month ? [{key: 'month', label: '本月热门', options: filters},
        {key: 'week', label: '本周热门', options: filters}] : []),
      {key: 'latest', label: '最新', options: filters},
    ],
    searchFilters: filters,
    async filterOptions(request) {
      if (request.filter !== 'category') return [];
      return categoryOptions(this, request.values.rating || 'all');
    },
    searchHint: '搜索角色、作品名、模特或 Coser',
    settings: [{key: 'blockAI', label: '屏蔽 AI 图片', type: 'switch', default: true}],
    async feed(key, req) {
      if (key === 'latest') return listing(this, req, req.options || {});
      if (key === 'popular' && SITE.key !== 'pixibb' || key === 'recommend' && SITE.key === 'pixibb') return popular(this, req, SITE.popular);
      if (key === 'month' && SITE.month) return popular(this, req, SITE.month);
      if (key === 'week' && SITE.week) return popular(this, req, SITE.week);
      throw Park.error('CONFIG', '未知图片列表');
    },
    async search(req) { return listing(this, req, req.filters || {}, {search: String(req.keyword || '').trim()}); },
    async random() {
      const initial = await listing(this, {page: 1});
      if (!initial.total) {
        if (!initial.items.length) throw Park.error('NOT_FOUND', '没有可用图集');
        return initial.items[Math.floor(Math.random() * initial.items.length)].id;
      }
      const page = Math.floor(Math.random() * initial.total) + 1;
      const {data} = await posts(this, {per_page: 1, page, ...filtersFor(this)});
      const found = data.find(p => allowed(this, p) && item(p));
      if (!found) throw Park.error('NOT_FOUND', '没有可用图集');
      return String(found.id);
    },
    async comments(value, req = {}) {
      const raw = idValue(value), id = /^[1-9]\d{0,14}$/.test(raw) ? raw : String((await getPost(this, raw)).id);
      const page = pageNumber(req.page), parent = req.parentId ? numberFilter(req.parentId) : null;
      const response = await this.http.get(SITE.api + '/comments', {params: {
        post: id, page, per_page: 20, ...(parent ? {parent} : {}),
      }});
      if (!response.ok) {
        let code; try { code = response.json().code; } catch (_) {}
        if (response.status === 400 && code === 'rest_comment_invalid_page_number') return {items: [], hasNext: false};
        this.http.ensureOk(response);
      }
      const rows = response.json();
      if (!Array.isArray(rows) || rows.some(c => !c.id || String(c.post) !== id || typeof c.content?.rendered !== 'string'))
        throw Park.error('PARSE', '评论数据无效');
      const items = rows.map(c => ({id: String(c.id), author: {name: String(c.author_name || ''),
        avatar: c.author_avatar_urls?.['96'] || c.author_avatar_urls?.['48'], url: c.author_url || undefined},
        body: Park.comments.html(c.content.rendered, SITE.home), date: c.date_gmt ? c.date_gmt + 'Z' : c.date,
        parentId: c.parent ? String(c.parent) : undefined})).filter(c => c.body.length);
      const totalPages = headersNumber(response, 'x-wp-totalpages'), total = headersNumber(response, 'x-wp-total');
      return {items, hasNext: totalPages !== null && page < totalPages, ...(total !== null ? {total} : {})};
    },
    async detail(id) {
      const post = await getPost(this, id), entry = item(post);
      const groups = ['category', 'post_tag'].map(taxonomy => ({namespace: taxonomy === 'category' ? 'category' : 'tag',
        label: taxonomy === 'category' ? '分类' : '标签', tags: terms(post, taxonomy).map(term => ({name: text(term.name), keyword: '',
          filters: {[taxonomy === 'category' ? 'category' : 'tag']: String(term.id)}}))})).filter(g => g.tags.length);
      return {...entry, url: hostAllowed(post.link) ? post.link : SITE.home, chapters: null, authors: [],
        thumbnails: images(post).map(page => page.url),
        description: text(post.excerpt && post.excerpt.rendered), tags: groups};
    },
    async chapter(id) { return {pages: images(await getPost(this, id))}; },
  });
})();

// 更新订阅维度由本站插件声明，保留原有浏览入口。
Park.enableUpdateSubscriptions(Park.__pending, {"dimensions":[{"key":"search","label":"搜索关键词","hint":"输入作品、作者或话题关键词"},{"key":"filter","label":"标签或作者筛选","hint":"从详情页标签菜单添加"}]});


/* ==== source: danbooru (Danbooru) ==== */

(function () {
'use strict';
const DAN_API = 'https://danbooru.donmai.us';
const DAN_UA = 'HentaiPark (Danbooru image source)';
const danImage = (value) => {
  if (typeof value !== 'string' || !value.trim()) return '';
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443') && url.hostname === 'cdn.donmai.us' ? url.href : ''; } catch (_) { return ''; }
};
const ratingOf = rating => ({g:'safe',s:'sensitive',q:'r18',e:'r18'})[rating] || 'unknown';
const pageOf = value => Math.max(1, Math.floor(Number(value) || 1));
const ratingOption = {key: 'rating', label: '站点分级', default: '', values: [
  {value: '', label: '全部'}, {value: 'g', label: 'General'}, {value: 's', label: 'Sensitive'},
  {value: 'q', label: 'Questionable'}, {value: 'e', label: 'Explicit'},
]};
const sortOption = {key: 'sort', label: '排序', default: '', values: [
  {value: '', label: '默认'}, {value: 'date', label: '最新'}, {value: 'score', label: '评分'},
]};
function filterTags(keyword, filters = {}, common = {}) {
  const rating = String(filters.rating || ''), sort = String(filters.sort || '');
  if (!['', 'g', 's', 'q', 'e'].includes(rating) || !['', 'date', 'score'].includes(sort)) {
    throw Park.error('CONFIG', '筛选参数无效');
  }
  let words = String(keyword || '').trim().split(/\s+/).filter(Boolean);
  if (rating) words = words.filter(word => !/^-?rating:/i.test(word));
  if (sort) words = words.filter(word => !/^-?order:/i.test(word));
  if (rating) words.push('rating:' + rating);
  if (sort) words.push('order:' + (sort === 'date' ? 'id_desc' : 'score'));
  for (const [dimension, tag] of [['score', 'score'], ['favorites', 'favcount']]) {
    const range = common[dimension];
    if (!range || (range.min === undefined && range.max === undefined)) continue;
    words = words.filter(word => !new RegExp('^-?' + tag + ':', 'i').test(word));
    words.push(tag + ':' + (range.min ?? '') + '..' + (range.max ?? ''));
  }
  return words.join(' ');
}
const idOf = value => { const id=String(value); if (!/^[1-9]\d{0,11}$/.test(id)) throw Park.error('NOT_FOUND','内容不存在或已被删除'); return id; };
const tagsFrom = (post) => {
  const groups = [['artist', '画师', 'tag_string_artist'], ['copyright', '作品', 'tag_string_copyright'], ['character', '角色', 'tag_string_character'], ['general', '标签', 'tag_string_general']];
  return [{namespace:'rating',label:'原站分级',tags:[{name:'rating:'+post.rating,keyword:'rating:'+post.rating}]}, ...groups.map(([namespace, label, key]) => ({ namespace, label, tags: String(post[key] || '').split(/\s+/).filter(Boolean).map(name => ({ name: name.replace(/_/g, ' '), keyword: name })) })).filter(group => group.tags.length)];
};
const readable = post => !post.is_deleted && !post.is_banned && ['jpg','jpeg','png','gif','webp','avif'].includes(post.file_ext) && !!post.file_url;
const postItem = (post) => {
  if (!post || !post.id) throw Park.error('PARSE', 'Danbooru 返回无效数据');
  const cover = danImage(post.preview_file_url || post.large_file_url || post.file_url);
  if (!cover) throw Park.error('PARSE', 'Danbooru 返回无效数据');
  const characters = String(post.tag_string_character || '').split(/\s+/).filter(Boolean);
  const copyright = String(post.tag_string_copyright || '').split(/\s+/).filter(Boolean);
  return {
    id: idOf(post.id), title: characters.concat(copyright).map(name=>name.replace(/_/g,' ')).join('、') || 'Danbooru ' + post.id,
    cover, url: DAN_API + '/posts/' + post.id,
    subtitle: 'rating:' + post.rating, likes: Number(post.fav_count) || 0, contentRating: ratingOf(post.rating), coverRating: ratingOf(post.rating),
    coverAspect: post.image_width && post.image_height ? post.image_width/post.image_height : null,
    authors: String(post.tag_string_artist || '').split(/\s+/).filter(Boolean), uploaded: post.created_at || '',
    tags: tagsFrom(post), pages: 1,
  };
};

Park.register({
  i18n: {
    "zh-Hant": {
      "二次元图片图集，保留站内安全、擦边与 R18 分级": "二次元圖片圖集，保留站內安全、擦邊與 R18 分級",
      "支持原站标签及 rating:g/s/q/e；匿名搜索最多两个普通标签，标签内空格请用下划线": "支援原站標籤及 rating:g/s/q/e；匿名搜尋最多兩個一般標籤，標籤內空格請用底線",
      "原站分级": "原站分級",
      "画师": "繪師",
      "作品": "作品",
      "Danbooru 返回无效数据": "Danbooru 傳回無效資料",
      "未知 Danbooru 列表": "未知 Danbooru 清單",
      "Danbooru 帖子没有可用原图": "Danbooru 貼文沒有可用原圖"
    },
    "ja": {
      "二次元图片图集，保留站内安全、擦边与 R18 分级": "イラスト集。元サイトの一般・センシティブ・R18 区分を維持",
      "支持原站标签及 rating:g/s/q/e；匿名搜索最多两个普通标签，标签内空格请用下划线": "元サイトのタグと rating:g/s/q/e に対応。匿名検索は通常タグ 2 個まで。タグ内の空白は _ を使用",
      "原站分级": "元サイトの区分",
      "画师": "絵師",
      "作品": "作品",
      "Danbooru 返回无效数据": "Danbooru の応答データが無効です",
      "未知 Danbooru 列表": "不明な Danbooru リスト",
      "Danbooru 帖子没有可用原图": "Danbooru の投稿に利用可能な原寸画像がありません"
    },
    "ko": {
      "二次元图片图集，保留站内安全、擦边与 R18 分级": "애니메이션 이미지 갤러리, 원본 사이트의 일반·민감·R18 등급 유지",
      "支持原站标签及 rating:g/s/q/e；匿名搜索最多两个普通标签，标签内空格请用下划线": "원본 태그와 rating:g/s/q/e 지원. 익명 검색은 일반 태그 두 개까지, 태그의 공백은 밑줄 사용",
      "原站分级": "원본 사이트 등급",
      "画师": "일러스트레이터",
      "作品": "작품",
      "Danbooru 返回无效数据": "Danbooru가 잘못된 데이터를 반환했습니다",
      "未知 Danbooru 列表": "알 수 없는 Danbooru 목록",
      "Danbooru 帖子没有可用原图": "Danbooru 게시물에 사용 가능한 원본 이미지가 없습니다"
    },
    "en": {
      "二次元图片图集，保留站内安全、擦边与 R18 分级": "Illustration galleries preserving the original general, sensitive and R18 ratings",
      "支持原站标签及 rating:g/s/q/e；匿名搜索最多两个普通标签，标签内空格请用下划线": "Use original tags and rating:g/s/q/e. Anonymous searches allow two regular tags; use underscores within tags",
      "原站分级": "Original rating",
      "画师": "Artist",
      "作品": "Series",
      "Danbooru 返回无效数据": "Danbooru returned invalid data",
      "未知 Danbooru 列表": "Unknown Danbooru feed",
      "Danbooru 帖子没有可用原图": "This Danbooru post has no available original image"
    },
    "es": {
      "二次元图片图集，保留站内安全、擦边与 R18 分级": "Galerías de ilustraciones con las clasificaciones originales general, sensible y R18",
      "支持原站标签及 rating:g/s/q/e；匿名搜索最多两个普通标签，标签内空格请用下划线": "Usa etiquetas originales y rating:g/s/q/e. Las búsquedas anónimas admiten dos etiquetas normales; usa guiones bajos dentro de ellas",
      "原站分级": "Clasificación original",
      "画师": "Artista",
      "作品": "Obra",
      "Danbooru 返回无效数据": "Danbooru devolvió datos no válidos",
      "未知 Danbooru 列表": "Lista de Danbooru desconocida",
      "Danbooru 帖子没有可用原图": "Esta publicación de Danbooru no tiene una imagen original disponible"
    },
    "ru": {
      "二次元图片图集，保留站内安全、擦边与 R18 分级": "Галереи иллюстраций с исходными рейтингами: общие, чувствительные и R18",
      "支持原站标签及 rating:g/s/q/e；匿名搜索最多两个普通标签，标签内空格请用下划线": "Используйте теги сайта и rating:g/s/q/e. Анонимный поиск: до двух обычных тегов; пробелы внутри тега заменяйте подчёркиванием",
      "原站分级": "Рейтинг сайта",
      "画师": "Художник",
      "作品": "Произведение",
      "Danbooru 返回无效数据": "Danbooru вернул некорректные данные",
      "未知 Danbooru 列表": "Неизвестный список Danbooru",
      "Danbooru 帖子没有可用原图": "Для этой публикации Danbooru нет доступного оригинала"
    },
    "ar": {
      "二次元图片图集，保留站内安全、擦边与 R18 分级": "معارض رسوم تحافظ على تصنيفات الموقع الأصلية: عام وحساس وR18",
      "支持原站标签及 rating:g/s/q/e；匿名搜索最多两个普通标签，标签内空格请用下划线": "استخدم وسوم الموقع وrating:g/s/q/e. البحث المجهول يسمح بوسمين عاديين؛ استبدل المسافات داخل الوسم بشرطات سفلية",
      "原站分级": "تصنيف الموقع الأصلي",
      "画师": "الفنان",
      "作品": "العمل",
      "Danbooru 返回无效数据": "أعاد Danbooru بيانات غير صالحة",
      "未知 Danbooru 列表": "قائمة Danbooru غير معروفة",
      "Danbooru 帖子没有可用原图": "لا تتوفر صورة أصلية لهذا المنشور في Danbooru"
    }
  },
  key: 'danbooru', name: 'Danbooru', version: '0.0.9', minAppVersion: '0.10.5', apiVersion: 2,
  type: 'comic', category: 'illustration', color: '#3B73AF',
  homepage: DAN_API, description: '二次元图片图集，保留站内安全、擦边与 R18 分级',
  domains: ['donmai.us'], imageHeaders: {'User-Agent': DAN_UA},
  network: { vpnHint: true, headers: { 'User-Agent': DAN_UA, Accept: 'application/json' } },
  defaultFeed: 'popular', feeds: [
    { key: 'popular', label: '热门', options: [ratingOption, sortOption], commonFilters: {score: {range: true}, favorites: {range: true}} },
    { key: 'latest', label: '最新', options: [ratingOption, {...sortOption, default: 'date'}], commonFilters: {score: {range: true}, favorites: {range: true}} },
    {key: 'category', label: '分类', commonFilters: {score: {range: true}, favorites: {range: true}}, options: [ratingOption, {...sortOption, default: 'date'}]}],
  searchFilters: [ratingOption, sortOption],
  searchCommonFilters: {score: {range: true}, favorites: {range: true}},
  linkPatterns: ['danbooru\\.donmai\\.us/posts/(\\d+)'], idPattern: '^(\\d{1,12})$',
  searchHint: '支持原站标签及 rating:g/s/q/e；匿名搜索最多两个普通标签，标签内空格请用下划线',
  async listing(path, params, page) {
    const data = await this.http.json(DAN_API + path, { params: { ...params, page: pageOf(page), limit: 20 } });
    if (!Array.isArray(data)) throw Park.error('PARSE', 'Danbooru 返回无效数据');
    const items=[];
    for (const post of data) {
      if (!post || !Number.isSafeInteger(post.id) || !['g','s','q','e'].includes(post.rating)) throw Park.error('PARSE','Danbooru 返回无效数据');
      if (!readable(post)) continue;
      if (!danImage(post.file_url)) throw Park.error('PARSE','Danbooru 返回无效数据');
      items.push(postItem(post));
    }
    return {items,page:pageOf(page),hasNext:data.length>=20};
  },
  async feed(key, req) {
    if (key === 'category') return this.listing('/posts.json', {tags: filterTags('', {sort: 'date', ...req.options}, req.common)}, req.page);
    if (!['popular', 'latest'].includes(key)) throw Park.error('CONFIG', '未知 Danbooru 列表');
    return this.listing('/posts.json', {tags: filterTags(key === 'popular' ? 'order:rank' : '', req.options, req.common)}, req.page);
  },
  async search(req) {
    const keyword = filterTags(req.keyword, req.filters, req.common);
    if (!keyword) return { items: [], page: 1, hasNext: false };
    return this.listing('/posts.json', {tags:keyword}, req.page);
  },
  async searchSuggestions(keyword) {
    const match = /^(.*\s)?(-?)([^\s:]+)$/.exec(String(keyword || ''));
    if (!match) return [];
    const rows = await this.http.json(DAN_API + '/tags.json', {params: {
      'search[name_matches]': match[3] + '*', 'search[order]': 'count', limit: 10,
    }});
    if (!Array.isArray(rows)) throw Park.error('PARSE', 'Danbooru 返回无效数据');
    return rows.filter(row => typeof row.name === 'string').slice(0, 10).map(row => ({
      keyword: (match[1] || '') + match[2] + row.name, label: row.name.replace(/_/g, ' '), subtitle: '',
    }));
  },
  async post(value) {
    const id = idOf(value);
    const post = await this.http.json(DAN_API + '/posts/' + id + '.json');
    if (!post || String(post.id)!==id || !['g','s','q','e'].includes(post.rating)) throw Park.error('PARSE','Danbooru 返回无效数据');
    if (!readable(post)) throw Park.error('NOT_FOUND','Danbooru 帖子没有可用原图');
    if (!danImage(post.file_url)) throw Park.error('PARSE','Danbooru 返回无效数据');
    return post;
  },
  async comments(value, req = {}) {
    const id = idOf(value), page = pageOf(req.page);
    if (req.parentId) return {items: [], hasNext: false};
    const rows = await this.http.json(DAN_API + '/comments.json', {params: {
      group_by: 'comment', 'search[post_id]': id, limit: 20, page,
    }});
    if (!Array.isArray(rows) || rows.some(c => !c.id || String(c.post_id) !== id || typeof c.body !== 'string'))
      throw Park.error('PARSE', '评论数据无效');
    return {items: rows.filter(c => !c.is_deleted).map(c => ({id: String(c.id),
      author: {name: String(c.creator?.name || c.creator_name || c.creator_id || ''),
        url: c.creator_id ? DAN_API + '/users/' + c.creator_id : undefined},
      body: Park.comments.text(c.body), date: c.created_at, likes: Number(c.score) || 0,
    })).filter(c => c.body.length), hasNext: rows.length === 20};
  },

  async detail(id) {
    const post = await this.post(id);
    const item = postItem(post);
    return { ...item, chapters: null, description: ['rating:' + post.rating, Number.isFinite(post.score) ? 'score:' + post.score : '', String(post.source || '')].filter(Boolean).join('\n'), tags: tagsFrom(post) };
  },
  async chapter(id, chapterId) {
    if (chapterId && chapterId !== '_') throw Park.error('NOT_FOUND', '内容不存在或已被删除');
    const post = await this.post(id);
    const url = danImage(post.file_url);
    if (!url) throw Park.error('PARSE', 'Danbooru 帖子没有可用原图');
    return { pages: [{ url, width: Number(post.image_width) || undefined, height: Number(post.image_height) || undefined }] };
  },
});
})();


/* ==== source: yandere (yande.re) ==== */

/* yande.re：Moebooru JSON API，所有图片请求带站点 Referer。 */
Park.register({
  i18n: {
    "zh-Hant": {"成人插画图库，支持评分排序、搜索与原图": "成人插畫圖庫，支援評分排序、搜尋與原圖"}, ja: {"成人插画图库，支持评分排序、搜索与原图": "成人イラストギャラリー。評価順・検索・原寸画像に対応"}, ko: {"成人插画图库，支持评分排序、搜索与原图": "성인 일러스트 갤러리, 점수순 정렬·검색·원본 이미지 지원"}, en: {"成人插画图库，支持评分排序、搜索与原图": "Adult illustration gallery with score sorting, search and originals"}, es: {"成人插画图库，支持评分排序、搜索与原图": "Galería de ilustraciones para adultos con puntuación, búsqueda y originales"}, ru: {"成人插画图库，支持评分排序、搜索与原图": "Галерея иллюстраций для взрослых с рейтингом, поиском и оригиналами"}, ar: {"成人插画图库，支持评分排序、搜索与原图": "معرض رسوم للبالغين مع الترتيب والبحث والصور الأصلية"},
  },
  key: 'yandere', name: 'yande.re', version: '0.0.11', minAppVersion: '0.10.5', type: 'comic', category: 'illustration', language: 'en', color: '#6b7ea8',
  homepage: 'https://yande.re/', description: '成人插画图库，支持评分排序、搜索与原图', domains: ['yande.re'], network: {mode: 'native', vpnHint: true},
  imageHeaders: {Referer: 'https://yande.re/'},
  idPattern: '^\\d{1,12}$', defaultFeed: 'popular', feeds: [{key: 'popular', label: '热门', commonFilters: {score: {range: true}}, options: [
    {key: 'rating', label: '站点分级', default: 'safe', values: [{value: '', label: '全部'}, {value: 'safe', label: 'Safe'}, {value: 'questionable', label: 'Questionable'}, {value: 'explicit', label: 'Explicit'}]},
    {key: 'sort', label: '排序', default: 'score', values: [{value: 'score', label: '评分'}, {value: 'date', label: '最新'}]},
  ]}],
  searchCommonFilters: {score: {range: true}},
  searchFilters: [
    {key: 'rating', label: '站点分级', default: '', values: [{value: '', label: '全部'}, {value: 'safe', label: 'Safe'}, {value: 'questionable', label: 'Questionable'}, {value: 'explicit', label: 'Explicit'}]},
    {key: 'sort', label: '排序', default: '', values: [{value: '', label: '默认'}, {value: 'score', label: '评分'}, {value: 'date', label: '最新'}]},
  ],
  async searchSuggestions(keyword) {
    const match = /^(.*\s)?(-?)([^\s:]+)$/.exec(String(keyword || ''));
    if (!match) return [];
    const rows = await this.http.json('https://yande.re/tag.json', {params: {name: match[3] + '*', order: 'count', limit: 10}});
    if (!Array.isArray(rows)) throw Park.error('PARSE', '媒体数据无效');
    return rows.filter(row => typeof row.name === 'string').slice(0, 10).map(row => ({
      keyword: (match[1] || '') + match[2] + row.name, label: row.name.replace(/_/g, ' '), subtitle: '',
    }));
  },
  validId(v) { const id = String(v || ''); if (!/^\d{1,12}$/.test(id)) throw Park.error('NOT_FOUND', '图片编号无效'); return id; },
  async api(params) { const r = await this.http.get('https://yande.re/post.json', {params, headers: {Referer: 'https://yande.re/'}}); if (!r.ok) throw Park.error('HTTP', 'yande.re 请求失败', {status: r.status}); try { const d = r.json(); if (!Array.isArray(d)) throw 0; return d; } catch (_) { throw Park.error('PARSE', 'yande.re 返回的数据无效'); } },
  item(p) { const id = this.validId(p?.id), cover = String(p?.preview_url || p?.sample_url || ''), original = String(p?.file_url || p?.jpeg_url || ''); if (!cover || !original) return null; const tags = String(p.tags || '').split(/\s+/).filter(Boolean); return {id, title: tags.slice(0, 8).join(' ') || 'yande.re #' + id, cover, coverAspect: Number(p.preview_width) && Number(p.preview_height) ? Number(p.preview_width) / Number(p.preview_height) : 1, url: 'https://yande.re/post/show/' + id, pages: 1, description: 'rating:' + String(p.rating || 'unknown') + (Number.isFinite(Number(p.score)) ? '\nscore:' + p.score : ''), tags: tags.map(name => ({name, keyword: name}))}; },
  async listing(req = {}, feed = false) {
    const options = feed ? req.options : req.filters;
    const rating = String(options?.rating ?? (feed ? 'safe' : '')), sort = String(options?.sort ?? (feed ? 'score' : ''));
    if (!['', 'safe', 'questionable', 'explicit'].includes(rating) || !['', 'score', 'date'].includes(sort)) throw Park.error('CONFIG', '筛选参数无效');
    let words = String(feed ? '' : req.keyword || '').trim().split(/\s+/).filter(Boolean);
    if (rating) words = words.filter(w => !/^-?rating:/i.test(w));
    if (sort) words = words.filter(w => !/^-?order:/i.test(w));
    if (rating) words.push('rating:' + rating); if (sort) words.push('order:' + (sort === 'date' ? 'id' : 'score'));
    const score = req.common?.score;
    if (score && (score.min !== undefined || score.max !== undefined)) {
      words = words.filter(word => !/^-?score:/i.test(word));
      words.push('score:' + (score.min ?? '') + '..' + (score.max ?? ''));
    }
    const page = Math.max(1, Math.floor(Number(req.page) || 1)), rows = await this.api({limit: 20, tags: words.join(' '), page});
    return {items: rows.map(x => this.item(x)).filter(Boolean), page, hasNext: rows.length >= 20};
  },
  async feed(key, req) { if (key !== 'popular') throw Park.error('CONFIG', '未知热门列表'); return this.listing(req, true); },
  async search(req) { return this.listing(req); },
  async post(value) {
    const id = String(Number(this.validId(value)));
    const rows = await this.api({tags: 'id:' + id, limit: 1});
    const post = rows.find(row => String(row?.id) === id);
    if (!post) throw Park.error('NOT_FOUND', '图片不存在');
    return post;
  },
  async detail(value) {
    const item = this.item(await this.post(value));
    if (!item) throw Park.error('NOT_FOUND', '图片不存在');
    return {...item, chapters: [{id: '_', title: '原图', count: 1}]};
  },
  async comments(value, req = {}) {
    const id = this.validId(value);
    if (req.parentId || Number(req.page) > 1) return {items: [], hasNext: false};
    const rows = await this.http.json('https://yande.re/comment.json', {params: {post_id: id}});
    if (!Array.isArray(rows) || rows.some(c => !c.id || String(c.post_id) !== id || typeof c.body !== 'string')) throw Park.error('PARSE', '评论数据无效');
    return {items: rows.map(c => ({id: String(c.id), author: {name: String(c.creator || ''),
      url: c.creator_id ? 'https://yande.re/user/show/' + c.creator_id : undefined},
      body: Park.comments.text(c.body), date: typeof c.created_at === 'number' ? new Date(c.created_at * 1000).toISOString() : c.created_at,
    })).filter(c => c.body.length), hasNext: false};
  },
  async chapter(value) {
    const post = await this.post(value);
    const url = post.file_url || post.jpeg_url;
    if (!url) throw Park.error('NOT_FOUND', '图片不存在');
    return {pages: [{url, width: Number(post.width) || undefined, height: Number(post.height) || undefined}]};
  },
});


/* ==== source: risu_realm (RisuRealm) ==== */

(function () {
  'use strict';

  const SITE = 'https://realm.risuai.net';
  const API = SITE + '/api/v1/download';
  const CDN = 'sv.risuai.xyz';
  const idPattern = /^[A-Fa-f0-9-]{16,100}$/;

  function identity(value) {
    const match = /^(?:(character|lorebook):)?([A-Fa-f0-9-]{16,100})$/.exec(String(value || ''));
    if (!match || !idPattern.test(match[2])) throw Park.error('NOT_FOUND', '内容不存在');
    return {kind: match[1] || 'character', id: match[2].toLowerCase()};
  }

  function safeImage(value, base) {
    try {
      const url = new URL(value || '', base);
      return url.protocol === 'https:' && url.hostname === CDN &&
        !url.username && !url.password && !url.port && !url.hash ? url.href : '';
    } catch (_) {
      return '';
    }
  }

  function imageValue(image) {
    if (!image) return '';
    for (const attribute of ['src', 'data-src', 'data-original', 'data-lazy-src']) {
      const value = image.getAttribute(attribute);
      if (value) return value;
    }
    const srcset = image.getAttribute('srcset');
    if (srcset) return srcset.split(',')[0].trim().split(/\s+/)[0];
    return '';
  }

  function tagsOf(card) {
    const tags = [];
    for (const link of card.querySelectorAll('a[href]')) {
      try {
        const url = new URL(link.getAttribute('href'), SITE);
        const value = url.searchParams.get('q') || '';
        if (value.startsWith('tag:')) {
          const tag = value.slice(4).trim();
          if (tag && !tags.includes(tag)) tags.push(tag);
        }
      } catch (_) {}
    }
    return tags;
  }

  function explicit(text) {
    return /(?:\+18|🔞|\bnsfw\b)/i.test(text);
  }

  function cardItem(card, base, requestedKind) {
    let url;
    try { url = new URL(card.getAttribute('href'), base); } catch (_) { return null; }
    if (url.hostname !== 'realm.risuai.net') return null;
    const match = /^\/character\/([A-Fa-f0-9-]{16,100})\/?$/.exec(url.pathname);
    if (!match) return null;
    const title = Park.html.text(card.querySelector('h2'));
    if (!title) return null;
    const tags = tagsOf(card);
    const body = Park.html.text(card);
    const isNsfw = explicit(body) || tags.includes('nsfw');
    const kind = requestedKind === 'lorebook' ||
      (requestedKind === 'all' && tags.includes('lorebooks')) ? 'lorebook' : 'character';
    const author = [...card.querySelectorAll('a[href]')]
      .map((link) => {
        try {
          const linkUrl = new URL(link.getAttribute('href'), base);
          return linkUrl.pathname.startsWith('/creator/') ? Park.html.text(link) : '';
        } catch (_) { return ''; }
      })
      .find((value) => value) || '';
    return {
      id: kind + ':' + match[1].toLowerCase(),
      title,
      url: url.href,
      subtitle: body.slice(0, 512),
      cover: safeImage(imageValue(card.querySelector('img')), base),
      authors: author.replace(/^By\s+/i, '').trim() ? [author.replace(/^By\s+/i, '').trim()] : [],
      tags,
      mediaKind: 'tavern',
      tavernKind: kind,
      ...(isNsfw ? {isNsfw: true, contentRating: 'nsfw'} : {}),
    };
  }

  async function html(source, url) {
    const response = await source.http.get(url);
    source.http.ensureOk(response);
    if (response.body.length > 6 * 1024 * 1024) throw Park.error('PARSE', '站点返回了无效结果');
    return {doc: Park.html.parse(response.body), body: response.body};
  }

  function searchUrl(keyword, kind, includeNsfw) {
    const query = [];
    if (kind === 'lorebook') query.push('tag:lorebook');
    if (keyword) query.push(String(keyword).trim());
    const url = new URL('/', SITE);
    if (query.length) url.searchParams.set('q', query.join(' '));
    if (includeNsfw) url.searchParams.set('nsfw', 'true');
    return url;
  }

  async function list(source, keyword, kind, page, includeNsfw = source.config?.nsfw === true) {
    if (!Number.isInteger(page) || page < 1 || page > 1) {
      throw Park.error('UNSUPPORTED', '该站点只公开第一页搜索结果');
    }
    const url = searchUrl(keyword, kind, includeNsfw);
    const {doc, body} = await html(source, url.href);
    const items = [];
    const seen = new Set();
    for (const card of doc.querySelectorAll('a[href^="/character/"]')) {
      const item = cardItem(card, url.href, kind);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push(item);
    }
    if (!items.length && body.length > 10000) {
      throw Park.error('PARSE', '站点返回了无效结果');
    }
    return {items, page: 1, hasNext: false};
  }

  async function detailPage(source, id) {
    const entry = identity(id);
    const url = new URL('/character/' + entry.id, SITE);
    const {doc} = await html(source, url.href);
    const headings = [...doc.querySelectorAll('h1')];
    const titleHeading = headings.find((heading) =>
      String(heading.getAttribute('class') || '').includes('font-semibold'),
    ) || headings[1] || headings[0];
    const title = Park.html.text(titleHeading);
    if (!title || title === 'RisuRealm') throw Park.error('PARSE', '站点返回了无效结果');
    const tags = tagsOf(doc);
    const body = Park.html.text(doc);
    const coverCandidate = [...doc.querySelectorAll('img')]
      .map((image) => imageValue(image))
      .find((value) => safeImage(value, url.href));
    const isNsfw = explicit(body) || tags.includes('nsfw');
    const author = [...doc.querySelectorAll('a[href^="/creator/"]')]
      .map((link) => Park.html.text(link).replace(/^By\s+/i, '').trim())
      .find((value) => value) || '';
    const kind = entry.kind === 'lorebook' || tags.includes('lorebooks') ? 'lorebook' : 'character';
    return {
      id: kind + ':' + entry.id,
      title,
      url: url.href,
      cover: safeImage(coverCandidate, url.href),
      authors: author ? [author] : [],
      tags,
      mediaKind: 'tavern',
      tavernKind: kind,
      description: doc.querySelector('meta[property="og:description"]')?.getAttribute('content') || '',
      ...(isNsfw ? {isNsfw: true, contentRating: 'nsfw'} : {}),
    };
  }

  function downloadUrl(format, id) {
    const url = new URL(format + '/' + id, API + '/');
    url.searchParams.set('cors', 'true');
    url.searchParams.set('access_token', 'guest');
    return url.href;
  }

  async function jsonDownload(source, format, id) {
    const text = await source.http.text(downloadUrl(format, id));
    if (text.length > 12 * 1024 * 1024) throw Park.error('PARSE', '酒馆资源过大');
    try { return JSON.parse(text); } catch (_) { throw Park.error('PARSE', '酒馆资源格式无效'); }
  }

  Park.register({
    i18n: {
      'zh-Hant': {
        '匿名角色卡与世界书': '匿名角色卡與世界書',
        '支持官方搜索语法和 NSFW 筛选，保留原站成人标记': '支援官方搜尋語法和 NSFW 篩選，保留原站成人標記', '显示 NSFW 内容': '顯示 NSFW 內容',
        '角色卡': '角色卡', '世界书': '世界書', '类型': '類型', '全部': '全部', '推荐': '推薦', '最新': '最新',
      },
      ja: {
        '匿名角色卡与世界书': '匿名のキャラクターカードと世界設定集',
        '支持官方搜索语法和 NSFW 筛选，保留原站成人标记': '公式検索構文と NSFW フィルターに対応し、原サイトの成人表示を保持します', '显示 NSFW 内容': 'NSFW コンテンツを表示',
        '角色卡': 'キャラクターカード', '世界书': '世界設定集', '类型': '種類', '全部': 'すべて', '推荐': 'おすすめ', '最新': '最新',
      },
      ko: {
        '匿名角色卡与世界书': '익명 캐릭터 카드와 세계관 설정집',
        '支持官方搜索语法和 NSFW 筛选，保留原站成人标记': '공식 검색 문법과 NSFW 필터를 지원하며 원 사이트의 성인 표시를 유지합니다', '显示 NSFW 内容': 'NSFW 콘텐츠 표시',
        '角色卡': '캐릭터 카드', '世界书': '세계관 설정집', '类型': '유형', '全部': '전체', '推荐': '추천', '最新': '최신',
      },
      en: {
        '匿名角色卡与世界书': 'Anonymous character cards and lorebooks',
        '支持官方搜索语法和 NSFW 筛选，保留原站成人标记': 'Uses the documented search syntax and an NSFW filter while preserving original adult markers', '显示 NSFW 内容': 'Show NSFW content',
        '角色卡': 'Character cards', '世界书': 'Lorebooks', '类型': 'Type', '全部': 'All', '推荐': 'Recommended', '最新': 'Latest',
      },
      es: {
        '匿名角色卡与世界书': 'Tarjetas y libros de mundo anónimos',
        '支持官方搜索语法和 NSFW 筛选，保留原站成人标记': 'Usa la sintaxis de búsqueda documentada y un filtro NSFW, conservando las marcas de adultos originales', '显示 NSFW 内容': 'Mostrar contenido NSFW',
        '角色卡': 'Tarjetas', '世界书': 'Libros de mundo', '类型': 'Tipo', '全部': 'Todos', '推荐': 'Recomendado', '最新': 'Último',
      },
      ru: {
        '匿名角色卡与世界书': 'Анонимные карточки персонажей и книги мира',
        '支持官方搜索语法和 NSFW 筛选，保留原站成人标记': 'Поддерживает документированный синтаксис поиска и фильтр NSFW, сохраняя исходные отметки для взрослых', '显示 NSFW 内容': 'Показывать контент NSFW',
        '角色卡': 'Карточки персонажей', '世界书': 'Книги мира', '类型': 'Тип', '全部': 'Все', '推荐': 'Рекомендуемое', '最新': 'Новое',
      },
      ar: {
        '匿名角色卡与世界书': 'بطاقات شخصيات وكتب عالم مجهولة',
        '支持官方搜索语法和 NSFW 筛选，保留原站成人标记': 'يستخدم صيغة البحث الموثقة ومرشح NSFW مع الحفاظ على علامات المحتوى الأصلي للبالغين', '显示 NSFW 内容': 'إظهار محتوى NSFW',
        '角色卡': 'بطاقات الشخصيات', '世界书': 'كتب العالم', '类型': 'النوع', '全部': 'الكل', '推荐': 'موصى به', '最新': 'الأحدث',
      },
    },
    key: 'risu_realm',
    name: 'RisuRealm',
    version: '0.0.4',
    minAppVersion: '0.14.0',
    type: 'tavern',
    category: 'tavern',
    color: '#2F6FB0',
    homepage: SITE,
    domains: ['risuai.net'],
    imageNetwork: {mode: 'browser', origin: SITE, domains: [CDN]},
    network: {mode: 'auto', origin: SITE, vpnHint: true},
    linkPatterns: ['realm\\.risuai\\.net/character/([A-Fa-f0-9-]{16,100})'],
    idPattern: '^(?:(?:character|lorebook):)?[A-Fa-f0-9-]{16,100}$',
    description: '匿名角色卡与世界书',
    searchHint: '支持官方搜索语法和 NSFW 筛选，保留原站成人标记',
    settings: [{key: 'nsfw', label: '显示 NSFW 内容', type: 'switch', default: true}],
    defaultFeed: 'characters',
    feeds: [
      {key: 'characters', label: '角色卡'},
      {key: 'lorebooks', label: '世界书'},
    ],
    searchFilters: [
      {key: 'kind', label: '类型', default: 'character', values: [
        {value: 'character', label: '角色卡'},
        {value: 'lorebook', label: '世界书'},
        {value: 'all', label: '全部'},
      ]},
    ],
    async feed(key, {page = 1} = {}) {
      return list(this, '', key === 'lorebooks' ? 'lorebook' : 'character', page);
    },
    async search({keyword = '', page = 1, filters = {}} = {}) {
      const kind = filters.kind === 'lorebook' || filters.kind === 'all' ? filters.kind : 'character';
      if (String(keyword).length > 200) throw Park.error('CONFIG', '访问受限');
      return list(this, String(keyword).trim(), kind, page);
    },
    async detail(id) {
      return detailPage(this, id);
    },
    async tavernAsset(id) {
      const entry = identity(id);
      if (entry.kind === 'character') {
        const data = await jsonDownload(this, 'json-v3', entry.id);
        if (!data || typeof data !== 'object' || !data.data || typeof data.data.name !== 'string') {
          throw Park.error('PARSE', '酒馆资源格式无效');
        }
        return {kind: 'character', format: 'json', data};
      }
      const data = await jsonDownload(this, 'module-v1', entry.id);
      const book = data && data.data && data.data.character_book;
      if (!book || !Array.isArray(book.entries) || !book.entries.length) {
        throw Park.error('PARSE', '酒馆资源格式无效');
      }
      return {kind: 'lorebook', format: 'json', data: {...data, entries: book.entries}};
    },
  });
})();


/* ==== source: character_tavern (Character Tavern) ==== */

(function () {
  'use strict';
  const SITE = 'https://character-tavern.com';
  const CDN = 'ct-cards.storage.character-tavern.com';
  function path(id) {
    const value = String(id || '');
    if (!/^[A-Za-z0-9._~-]{1,80}\/[A-Za-z0-9._~-]{1,160}$/.test(value) ||
        value.split('/').some(x => x === '.' || x === '..')) throw Park.error('NOT_FOUND', '内容不存在');
    return value;
  }
  function detailUrl(id) { return SITE + '/character/' + path(id).split('/').map(encodeURIComponent).join('/'); }
  function safeImage(value, base) {
    try {
      const u = new URL(value, base);
      return u.protocol === 'https:' && u.hostname === CDN && !u.username && !u.password && !u.port ? u.href : '';
    } catch (_) { return ''; }
  }
  async function html(source, url) {
    const response = await source.http.get(url);
    source.http.ensureOk(response);
    if (response.body.length > 6 * 1024 * 1024) throw Park.error('PARSE', '站点返回了无效结果');
    return Park.html.parse(response.body);
  }
  function list(doc, base, number) {
    const seen = new Set(), items = [];
    for (const a of doc.querySelectorAll('a[href]')) {
      let url;
      try { url = new URL(a.getAttribute('href'), base); } catch (_) { continue; }
      if (url.hostname !== 'character-tavern.com') continue;
      const match = /^\/character\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname);
      if (!match || !a.querySelector('h3')) continue;
      let id;
      try { id = path(decodeURIComponent(match[1]) + '/' + decodeURIComponent(match[2])); } catch (_) { continue; }
      const title = Park.html.text(a.querySelector('h3'));
      if (!title || seen.has(id)) continue;
      seen.add(id);
      items.push({id, title, url: detailUrl(id), subtitle: Park.html.text(a.querySelector('p')),
        cover: safeImage(a.querySelector('img')?.getAttribute('src'), base),
        authors: [id.split('/')[0]], mediaKind: 'tavern', tavernKind: 'character'});
    }
    const hasNext = [...doc.querySelectorAll('a[href]')].some((a) => {
      try {
        const url = new URL(a.getAttribute('href'), base);
        return url.hostname === 'character-tavern.com' &&
          url.pathname === '/search/cards' &&
          Number(url.searchParams.get('page') || 1) > number;
      } catch (_) { return false; }
    });
    return {items, page: number, hasNext};
  }
  const sorts = new Set([
    'best', 'new_noteworthy', 'popular', 'most_liked',
    'hidden_gems', 'newest', 'recently_updated',
  ]);
  function filterText(value) {
    return String(value || '').trim().slice(0, 200);
  }
  function filterNumber(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0 ? number : 0;
  }
  function applyFilters(url, filters) {
    const sort = sorts.has(filters.sort) ? filters.sort : '';
    if (sort && sort !== 'best') url.searchParams.set('sort', sort);
    for (const key of ['tags', 'exclude_tags']) {
      const value = filterText(filters[key]);
      if (value) url.searchParams.set(key, value.split(/[\s,]+/).filter(Boolean).join(','));
    }
    for (const key of ['minimum_tokens', 'maximum_tokens']) {
      const value = filterNumber(filters[key]);
      if (value) url.searchParams.set(key, String(value));
    }
    if (filters.hasLorebook === true) url.searchParams.set('hasLorebook', 'true');
    if (filters.isOC === true) url.searchParams.set('isOC', 'true');
  }
  Park.register({
    i18n: {
      'zh-Hant': {
        '角色卡': '角色卡', '热门': '熱門', '最佳': '最佳', '最新推荐': '最新推薦', '最高评价': '最高評價', '隐藏佳作': '隱藏佳作', '最近更新': '最近更新', '最新': '最新', '排序': '排序', '标签': '標籤',
        '排除标签': '排除標籤', '最少令牌': '最少令牌', '最多令牌': '最多令牌',
        '包含世界书': '包含世界書', '原创内容': '原創內容',
      },
      ja: {
        '角色卡': 'キャラクターカード', '热门': '人気', '最佳': 'ベスト', '最新推荐': '新着おすすめ', '最高评价': '高評価', '隐藏佳作': '隠れた名作', '最近更新': '最近更新', '最新': '最新', '排序': '並べ替え', '标签': 'タグ',
        '排除标签': '除外タグ', '最少令牌': '最小トークン数', '最多令牌': '最大トークン数',
        '包含世界书': 'ワールドブックを含む', '原创内容': 'オリジナルコンテンツ',
      },
      ko: {
        '角色卡': '캐릭터 카드', '热门': '인기', '最佳': '최고', '最新推荐': '최신 추천', '最高评价': '최고 평점', '隐藏佳作': '숨은 명작', '最近更新': '최근 업데이트', '最新': '최신', '排序': '정렬', '标签': '태그',
        '排除标签': '제외 태그', '最少令牌': '최소 토큰', '最多令牌': '최대 토큰',
        '包含世界书': '세계관 책 포함', '原创内容': '오리지널 콘텐츠',
      },
      en: {
        '角色卡': 'Character cards', '热门': 'Popular', '最佳': 'Best', '最新推荐': 'New & noteworthy', '最高评价': 'Top rated', '隐藏佳作': 'Hidden gems', '最近更新': 'Recently updated', '最新': 'Newest', '排序': 'Sort', '标签': 'Tags',
        '排除标签': 'Exclude tags', '最少令牌': 'Minimum tokens', '最多令牌': 'Maximum tokens',
        '包含世界书': 'Has lorebook', '原创内容': 'Original content',
      },
      es: {
        '角色卡': 'Tarjetas de personajes', '热门': 'Popular', '最佳': 'Mejor', '最新推荐': 'Novedades recomendadas', '最高评价': 'Mejor valorado', '隐藏佳作': 'Joyas ocultas', '最近更新': 'Actualizado recientemente', '最新': 'Más recientes', '排序': 'Ordenar', '标签': 'Etiquetas',
        '排除标签': 'Excluir etiquetas', '最少令牌': 'Tokens mínimos', '最多令牌': 'Tokens máximos',
        '包含世界书': 'Tiene libro de mundo', '原创内容': 'Contenido original',
      },
      ru: {
        '角色卡': 'Карточки персонажей', '热门': 'Популярное', '最佳': 'Лучшее', '最新推荐': 'Новое и рекомендуемое', '最高评价': 'Лучшие оценки', '隐藏佳作': 'Скрытые жемчужины', '最近更新': 'Недавно обновлённые', '最新': 'Новое', '排序': 'Сортировка', '标签': 'Теги',
        '排除标签': 'Исключить теги', '最少令牌': 'Минимум токенов', '最多令牌': 'Максимум токенов',
        '包含世界书': 'Есть книга мира', '原创内容': 'Оригинальный контент',
      },
      ar: {
        '角色卡': 'بطاقات الشخصيات', '热门': 'الشائع', '最佳': 'الأفضل', '最新推荐': 'جديد وموصى به', '最高评价': 'الأعلى تقييماً', '隐藏佳作': 'جواهر مخفية', '最近更新': 'مُحدّث مؤخراً', '最新': 'الأحدث', '排序': 'الترتيب', '标签': 'الوسوم',
        '排除标签': 'استبعاد الوسوم', '最少令牌': 'الحد الأدنى للرموز', '最多令牌': 'الحد الأقصى للرموز',
        '包含世界书': 'يتضمن كتاب عالم', '原创内容': 'محتوى أصلي',
      },
    },
    key: 'character_tavern', name: 'Character Tavern', version: '0.0.4', minAppVersion: '0.14.0',
    type: 'tavern', category: 'tavern', color: '#805F9A', description: '角色卡',
    homepage: SITE, domains: ['character-tavern.com'], network: {vpnHint: true},
    defaultFeed: 'popular', feeds: [{key: 'popular', label: '热门'}],
    searchFilters: [
      {key: 'sort', label: '排序', default: 'best', values: [
        {value: 'best', label: '最佳'},
        {value: 'new_noteworthy', label: '最新推荐'},
        {value: 'popular', label: '热门'},
        {value: 'most_liked', label: '最高评价'},
        {value: 'hidden_gems', label: '隐藏佳作'},
        {value: 'newest', label: '最新'},
        {value: 'recently_updated', label: '最近更新'},
      ]},
      {key: 'tags', label: '标签', type: 'text'},
      {key: 'exclude_tags', label: '排除标签', type: 'text'},
      {key: 'minimum_tokens', label: '最少令牌', type: 'number', default: 0},
      {key: 'maximum_tokens', label: '最多令牌', type: 'number', default: 0},
      {key: 'hasLorebook', label: '包含世界书', type: 'switch', default: false},
      {key: 'isOC', label: '原创内容', type: 'switch', default: false},
    ],
    async feed(key, {page = 1} = {}) {
      return this.search({keyword: '', page, filters: {sort: 'popular'}});
    },
    async search({keyword = '', page = 1, filters = {}} = {}) {
      if (!Number.isInteger(page) || page < 1 || page > 1000 || String(keyword).length > 200) throw Park.error('CONFIG', '访问受限');
      const url = new URL('/search/cards', SITE);
      if (keyword) url.searchParams.set('query', keyword);
      if (page > 1) url.searchParams.set('page', String(page));
      applyFilters(url, filters);
      return list(await html(this, url.href), url.href, page);
    },
    async detail(id) {
      const url = detailUrl(id), doc = await html(this, url);
      const title = Park.html.text(doc.querySelector('h1'));
      if (!title) throw Park.error('PARSE', '站点返回了无效结果');
      return {id: path(id), title, url, mediaKind: 'tavern', tavernKind: 'character',
        cover: safeImage(doc.querySelector('meta[property="og:image"]')?.getAttribute('content'), url),
        description: doc.querySelector('meta[property="og:description"]')?.getAttribute('content') || '', authors: [id.split('/')[0]]};
    },
    async tavernAsset(id) {
      const url = detailUrl(id), doc = await html(this, url);
      for (const a of doc.querySelectorAll('a[href]')) {
        const candidate = safeImage(a.getAttribute('href'), url);
        if (candidate && new URL(candidate).searchParams.get('action') === 'download') {
          return {kind: 'character', format: 'png', url: candidate};
        }
      }
      throw Park.error('UNSUPPORTED', '此作品不提供下载');
    },
  });
})();


/* ==== source: catalog-toranoana (虎之穴) ==== */

Park.register({
  key: 'catalog-toranoana', name: '虎之穴', version: '0.0.6', minAppVersion: '0.10.8',
  type: 'comic', category: 'doujin', metadataOnly: true,
  description: '排行榜与作品资料', homepage: 'https://ec.toranoana.jp/',
  domains: ['toranoana.jp'], network: { vpnHint: true },
  imageHeaders: { Referer: 'https://ec.toranoana.jp/' },
  defaultFeed: 'catalog',
  feeds: [{key: 'catalog', label: '全部', options: [
    {key: 'category', label: '分类', dynamic: true, default: ''},
    {key: 'sort', label: '排序', dynamic: true, default: '1'},
  ]}],
  searchFilters: [
    {key: 'category', label: '分类', dynamic: true, default: ''},
    {key: 'sort', label: '排序', dynamic: true, default: '1'},
  ],
  async filterOptions(req) {
    const doc = Park.html.parse(await this.http.text(`${this.homepage}tora_r/ec/app/catalog/list`));
    if (req.filter === 'sort') {
      const values = [...doc.querySelectorAll('#catalogListSortTypePc option[value]')]
        .map(el => ({value: el.getAttribute('value'), label: Park.html.text(el)}));
      if (!values.length) throw Park.error('PARSE', '动态筛选选项无效');
      return values;
    }
    if (req.filter !== 'category') throw Park.error('CONFIG', '筛选参数无效');
    const values = new Map([['', {value: '', label: '全部'}]]);
    for (const option of doc.querySelectorAll('select option[value^="searchDisplay="]')) {
      const value = option.getAttribute('value'), label = Park.html.text(option);
      const params = new URLSearchParams(value);
      if ([...params.keys()].some(key => !['searchDisplay', 'searchCategoryCode', 'searchChildrenCategoryCode'].includes(key))) continue;
      if (value !== 'searchDisplay=0' && label) values.set(value, {value, label});
    }
    if (values.size < 2) throw Park.error('PARSE', '动态筛选选项无效');
    return [...values.values()];
  },
  async browse(keyword, req = {}) {
    const page = Math.max(1, Number(req.page) || 1), filters = req.filters || req.options || {};
    const url = new URL('tora_r/ec/app/catalog/list', this.homepage);
    url.searchParams.set('currentPage', page);
    url.searchParams.set('catalogListSortType', filters.sort || '1');
    if (keyword) url.searchParams.set('searchWord', keyword);
    for (const [key, value] of new URLSearchParams(filters.category || '')) {
      if (!['searchDisplay', 'searchCategoryCode', 'searchChildrenCategoryCode'].includes(key)) throw Park.error('CONFIG', '筛选参数无效');
      url.searchParams.set(key, value);
    }
    const response = await this.http.get(url.href), doc = Park.html.parse(response.body);
    if (response.status === 404 && Park.html.text(doc.querySelector('.errorMessage')) === '条件に一致する商品は見つかりませんでした。') return {items: [], page, hasNext: false};
    this.http.ensureOk(response);
    const seen = new Set();
    const items = [...doc.querySelectorAll('.product-list-title a[href]')].map(a => {
      const link = Park.url.parse(a.getAttribute('href'), this.homepage, this.domains);
      const id = link?.pathname.match(/^\/tora_r\/ec\/item\/(\d{12})\/$/)?.[1];
      if (!id || seen.has(id)) return null;
      seen.add(id);
      const row = a.closest('.product-list-item'), image = row?.querySelector('.product-list-img img');
      return {id, code: id, workCode: id, title: Park.html.text(a), url: link.href,
        cover: image?.getAttribute('data-src') || image?.getAttribute('src') || ''};
    }).filter(Boolean);
    if (!items.length) throw Park.error('PARSE', '作品资料无效');
    const maxPage=Number(doc.querySelector('#pager')?.getAttribute('data-maxPage') || doc.querySelector('#pager')?.getAttribute('data-maxpage'));
    const hasNext = page < maxPage || [...doc.querySelectorAll('link[rel="next"][href], a[href]')].some(a => {
      const link = Park.url.parse(a.getAttribute('href'), this.homepage, this.domains);
      return link?.pathname === url.pathname && Number(link.searchParams.get('currentPage')) === page + 1;
    });
    return {items, page, hasNext};
  },
  async feed(_, req) { return this.browse('', req); },
  async search(req) { return this.browse(req.keyword, req); },
  rankings: [{ key: 'doujin', label: '同人漫画', category: 'doujin', section: 'market', metric: '官方销量榜',
    options: [{ key: 'period', label: '周期', default: 'weekly', values: [
      { value: 'daily', label: '日榜' }, { value: 'weekly', label: '周榜' }, { value: 'monthly', label: '月榜' },
    ] }],
  }],

  async metadataSearch(keyword) {
    if (!String(keyword || '').trim()) throw Park.error('CONFIG', '请输入关键词');
    return (await this.browse(keyword, {page: 1})).items;
  },
  async metadataDetail(value, context = {}) {
    const id = String(value);
    if (!/^\d{12}$/.test(id)) throw Park.error('NOT_FOUND', '作品编号无效');
    let url = `${this.homepage}tora_r/ec/item/${id}/`;
    if (context.url) {
      const supplied = Park.url.parse(context.url, this.homepage, this.domains);
      const expected = new URL(url);
      if (!supplied || !supplied.pathname.includes(id) ||
          supplied.pathname !== expected.pathname) throw Park.error('CONFIG', '作品编号无效');
      url = supplied.href;
    }
    const response = await this.http.get(url, {});
    this.http.ensureOk(response);
    const doc = Park.html.parse(response.body);
    const meta = key => doc.querySelector(`meta[property="${key}"]`)?.getAttribute('content') || '';
    const text = selector => selector ? Park.html.text(doc.querySelector(selector)) : '';
    const title = text(".product-detail-desc-title");
    if (!title) {
      if (/age[_-]?(?:check|verify)|年齢認証|年齢確認/i.test(response.url + response.body.slice(0, 20000))) {
        throw Park.error('CONFIRM_REQUIRED', '站点验证暂未完成', { url });
      }
      throw Park.error('PARSE', '作品资料无效');
    }
    const image = value => {
      if (!value) return '';
      try { const u = new URL(value, url); return u.protocol === 'https:' && !u.username && !u.password && !u.port ? u.href : ''; }
      catch (_) { return ''; }
    };
    const fields = {};
    for (const row of doc.querySelectorAll(".product-detail-spec-table tr")) {
      const label = Park.html.text(row.querySelector('th')).replace(/[:：\s]/g, '');
      const value = Park.html.text(row.querySelector('td'));
      if (label && value) fields[label] = value;
    }
    const field = pattern => Object.entries(fields).find(([key]) => pattern.test(key))?.[1] || '';
    return { id, code: id, title, url, cover: image(doc.querySelector('.product-detail-image-thumb-item')?.getAttribute('data-src')),
      description: text(".product-detail-comment") || meta('og:description'),
      studio: field(/サークル名/), releaseDate: field(/発行日/),
      authors: field(/作者|作家|著者/) ? [field(/作者|作家|著者/)] : [],
      duration: field(/収録時間|再生時間|長度|时长/),
      series: field(/シリーズ|系列/),
      actors: [...new Set([...doc.querySelectorAll(".detail_data a[href*=\"actor\"], main a[href*=\"/actor/\"]")].map(Park.html.text).filter(Boolean))],
      tags: [...new Set([...doc.querySelectorAll(".product-detail-spec-table a[href*=\"/genre/\"]")].map(Park.html.text).filter(Boolean))],
      images: [...new Set(([...doc.querySelectorAll('.product-detail-image-thumb-item[data-src]')].map(e => e.getAttribute('data-src'))).map(image).filter(Boolean))].slice(0, 100) };
  },
  async ranking(_, req) {
    if (Number(req.page) > 1) return { items: [], page: Number(req.page), hasNext: false };
    const doc = Park.html.parse(await this.http.text(`${this.homepage}tora_r/ec/cot/ranking/${req.options?.period || 'weekly'}/all/`));
    const items = [...doc.querySelectorAll('.product-list-item')].map((row) => {
      const a = row.querySelector('.product-list-title a[href]'), href = a?.getAttribute('href') || '';
      const id = /^\/tora_r\/ec\/item\/(\d{12})\/$/.exec(href)?.[1];
      const rank = Number(Park.html.text(row.querySelector('.ranking-no')).match(/\d+/)?.[0]);
      if (!id || !rank) return null;
      const image = row.querySelector('.product-list-img img');
      return { id, rank, title: Park.html.text(a), keyword: Park.html.text(a),
        subtitle: Park.html.text(row.querySelector('.product-list-name')),
        cover: image?.getAttribute('data-src') || image?.getAttribute('src') || '',
        url: new URL(href, this.homepage).href };
    }).filter(Boolean);
    if (!items.length) throw Park.error('PARSE', '排行榜解析失败');
    return { items, page: 1, hasNext: false };
  },
});


/* ==== source: xhamster (xHamster) ==== */

/* xHamster 的页面数据同时覆盖桌面和移动端；播放器地址只做静态解码。 */
const xhamsterVideoId = '(?:[A-Za-z0-9][A-Za-z0-9_%.-]*-[A-Za-z0-9]{1,32}|xh[A-Za-z0-9]{5,8}|[0-9]{6,10})';
const xhamsterIdPattern = new RegExp('^' + xhamsterVideoId + '$');
Park.register({
  i18n: {
    'zh-Hant': {'综合成人视频，支持推荐、搜索和多清晰度播放': '綜合成人影片，支援推薦、搜尋和多畫質播放'},
    ja: {'综合成人视频，支持推荐、搜索和多清晰度播放': 'おすすめ・検索・複数画質再生に対応した成人向け動画'},
    ko: {'综合成人视频，支持推荐、搜索和多清晰度播放': '추천, 검색 및 다양한 화질 재생을 지원하는 성인 동영상'},
    en: {'综合成人视频，支持推荐、搜索和多清晰度播放': 'Adult videos with recommendations, search and multiple playback qualities'},
    es: {'综合成人视频，支持推荐、搜索和多清晰度播放': 'Vídeos para adultos con recomendaciones, búsqueda y varias calidades'},
    ru: {'综合成人视频，支持推荐、搜索和多清晰度播放': 'Видео для взрослых с рекомендациями, поиском и выбором качества'},
    ar: {'综合成人视频，支持推荐、搜索和多清晰度播放': 'فيديوهات للبالغين مع توصيات وبحث وخيارات جودة متعددة'},
  },
  key: 'xhamster', name: 'xHamster', version: '0.0.3', minAppVersion: '0.13.6',
  type: 'video', category: 'adult', language: 'en', color: '#F15B2A',
  homepage: 'https://xhamster.com', description: '综合成人视频，支持推荐、搜索和多清晰度播放',
  domains: ['xhamster.com'], network: {mode: 'auto', vpnHint: true},
  imageHeaders: {Referer: 'https://xhamster.com/'},
  media: {mode: 'native', scope: 'session', origin: 'https://xhamster.com'},
  linkPatterns: ['\\b(?:[a-z0-9-]+\\.)*xhamster\\.com/videos/(' + xhamsterVideoId + ')(?:/)?(?:[?#]|$)'],
  idPattern: xhamsterIdPattern.source,
  defaultFeed: 'recommended', feeds: [{key: 'recommended', label: '推荐'}, {key: 'latest', label: '最新'}],
  searchHint: '搜索作品名或标签', BASE: 'https://xhamster.com',

  validId(value) {
    const id = String(value || '');
    if (id.length > 500 || !xhamsterIdPattern.test(id)) {
      throw Park.error('NOT_FOUND', '影片编号无效');
    }
    let decoded;
    try { decoded = decodeURIComponent(id); } catch (_) { throw Park.error('NOT_FOUND', '影片编号无效'); }
    if (/[\\/\x00-\x1f\x7f]/.test(decoded)) throw Park.error('NOT_FOUND', '影片编号无效');
    return id;
  },
  itemId(value) {
    const url = Park.url.site(this, value);
    if (!url) return '';
    const path = url.pathname.replace(/\/$/, '');
    if (!path.startsWith('/videos/')) return '';
    try { return this.validId(path.slice('/videos/'.length)); } catch (_) { return ''; }
  },
  publicUrl(value) {
    if (typeof value !== 'string' || !value.trim()) return '';
    try {
      const url = new URL(value, this.BASE);
      return Park.url.parse(url.href, this.BASE, [url.hostname])?.href || '';
    } catch (_) { return ''; }
  },
  duration(value) {
    const seconds = Math.floor(Number(value));
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    const pad = n => String(n).padStart(2, '0');
    return seconds >= 3600 ? Math.floor(seconds / 3600) + ':' + pad(Math.floor(seconds / 60) % 60) + ':' + pad(seconds % 60)
      : Math.floor(seconds / 60) + ':' + pad(seconds % 60);
  },
  async page(url) {
    if (!Park.url.site(this, url)) throw Park.error('CONFIG', '视频列表地址无效');
    const response = await this.http.get(url, {timeout: 10000});
    if (response.status === 404) throw Park.error('NOT_FOUND', '影片不存在');
    if (!response.ok) throw Park.error('HTTP', '成人视频请求失败', {status: response.status});
    const finalUrl = Park.url.response(this, response, url);
    if (response.body.length > 4 * 1024 * 1024) throw Park.error('PARSE', '成人视频详情解析失败');
    const doc = Park.html.parse(response.body);
    const script = doc.querySelector('#initials-script')?.textContent || '';
    const match = /^\s*window\.initials\s*=\s*([\s\S]+?)\s*;\s*$/.exec(script);
    let data;
    try { data = JSON.parse(match?.[1] || ''); } catch (_) { throw Park.error('PARSE', '成人视频详情解析失败'); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Park.error('PARSE', '成人视频详情解析失败');
    return {data, url: finalUrl.href};
  },
  items(rows) {
    const items = [], seen = new Set();
    for (const row of rows) {
      if (!row || row.videoType !== 'video') continue;
      const id = this.itemId(row.pageURL), title = typeof row.title === 'string' ? row.title.trim() : '';
      if (!id || !title || seen.has(id)) continue;
      seen.add(id);
      items.push({id, title, cover: this.publicUrl(row.thumbURL || row.imageURL), coverAspect: 16 / 9,
        url: this.BASE + '/videos/' + id, duration: this.duration(row.duration),
        views: Number.isFinite(row.views) && row.views >= 0 ? row.views : undefined});
    }
    if (rows.length && !items.length) throw Park.error('PARSE', '成人视频详情解析失败');
    return items;
  },
  pageNumber(value) {
    const page = value == null ? 1 : Number(value);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1000000) throw Park.error('CONFIG', '筛选参数无效');
    return page;
  },
  async listing(url, page, search) {
    const {data} = await this.page(url);
    const rows = search ? data.searchResult?.videoThumbProps : data.layoutPage?.videoListProps?.videoThumbProps;
    if (!Array.isArray(rows)) throw Park.error('PARSE', '成人视频详情解析失败');
    let current, last, hasNext;
    if (search) {
      const pagination = data.pagination;
      if (!pagination && !rows.length && typeof data.searchResult?.emptyMessageProp === 'string') {
        return {items: [], page, hasNext: false};
      }
      current = Number(pagination?.active);
      last = Number(pagination?.maxPages);
      const next = Number(pagination?.next || 0);
      if (!Number.isSafeInteger(next) || (next && next !== page + 1)) throw Park.error('PARSE', '成人视频详情解析失败');
      hasNext = next === page + 1;
    } else {
      const pagination = data.layoutPage?.paginationProps || data.layout?.layoutBottomMobileProps?.paginationProps;
      current = Number(pagination?.currentPageNumber);
      last = Number(pagination?.lastPageNumber);
      hasNext = page < last;
    }
    if (!Number.isSafeInteger(current) || current !== page || !Number.isSafeInteger(last) || last < page) {
      throw Park.error('PARSE', '成人视频详情解析失败');
    }
    return {items: this.items(rows), page, hasNext};
  },
  async feed(key, req = {}) {
    if (key !== 'recommended' && key !== 'latest') throw Park.error('CONFIG', '未知列表');
    const page = this.pageNumber(req.page), path = key === 'recommended' ? '' : '/newest';
    return this.listing(this.BASE + path + (page > 1 ? '/' + page : '/'), page, false);
  },
  async search(req = {}) {
    const keyword = String(req.keyword || '').trim();
    if (!keyword) return {items: [], page: 1, hasNext: false};
    const page = this.pageNumber(req.page), query = new URLSearchParams({q: keyword, page: String(page)});
    return this.listing(this.BASE + '/search?' + query, page, true);
  },
  resolveContentLink(value) {
    try { if (new URL(value, this.BASE).hash) return null; } catch (_) { return null; }
    const url = Park.url.site(this, value);
    if (!url) return null;
    const id = this.itemId(url.href);
    return id ? {type: 'work', id} : null;
  },
  async detail(value) {
    const id = this.validId(value), url = this.BASE + '/videos/' + id, {data} = await this.page(url);
    const video = data.videoModel || {}, info = data.xplayerSettings?.videoInfo || {};
    const canonicalId = this.itemId(info.url || video.pageURL);
    if (!canonicalId || canonicalId.split('-').pop() !== id.split('-').pop()) throw Park.error('PARSE', '成人视频详情解析失败');
    const title = typeof info.title === 'string' ? info.title.trim() : String(video.title || '').trim();
    if (!title) throw Park.error('PARSE', '成人视频详情解析失败');
    const tags = [], seen = new Set();
    const tagRows = data.videoTagsComponent?.tags;
    for (const tag of Array.isArray(tagRows) ? tagRows : []) {
      const name = typeof tag?.name === 'string' ? tag.name.trim() : '';
      if ((!tag?.isTag && !tag?.isCategory) || !name || seen.has(name)) continue;
      seen.add(name); tags.push({name, keyword: name});
    }
    const author = typeof video.author?.name === 'string' ? video.author.name.trim() : '';
    const relatedRows = data.relatedVideosComponent?.videoTabInitialData?.videoListProps?.videoThumbProps;
    const related = Array.isArray(relatedRows) ? this.items(relatedRows).filter(item => item.id !== id) : [];
    return {id, title, cover: this.publicUrl(info.thumbUrl || video.thumbURL), coverAspect: 16 / 9, url,
      duration: this.duration(info.duration || video.duration), views: Number.isFinite(info.views) ? info.views : undefined,
      authors: author ? [author] : [], uploader: author,
      description: typeof video.description === 'string' ? video.description : '',
      tags: tags.length ? [{namespace: 'tag', label: '标签', tags}] : [], chapters: null, related};
  },

  // 首字节选择站点的字节流算法，随后四字节是小端种子。
  decodeHex(value) {
    if (typeof value !== 'string' || value.length < 12 || value.length > 10000 || value.length % 2 || !/^[0-9a-f]+$/i.test(value)) return '';
    const byte = index => parseInt(value.slice(index * 2, index * 2 + 2), 16);
    const algorithm = byte(0);
    let state = (byte(1) | byte(2) << 8 | byte(3) << 16 | byte(4) << 24) | 0;
    if (algorithm < 1 || algorithm > 7) return '';
    let output = '';
    for (let i = 5; i < value.length / 2; i++) {
      let n;
      if (algorithm === 1) n = state = (Math.imul(state, 1664525) + 1013904223) | 0;
      else if (algorithm === 2) {
        n = state ^ state << 13; n ^= n >>> 17; n ^= n << 5; state = n;
      } else if (algorithm === 3) {
        state = (state + 0x9e3779b9) | 0;
        n = state ^ state >>> 16; n = Math.imul(n, 0x85ebca77);
        n ^= n >>> 13; n = Math.imul(n, 0xc2b2ae3d); n ^= n >>> 16;
      } else if (algorithm === 4) {
        state = (state + 0x6d2b79f5) | 0;
        n = ((state << 7 | state >>> 25) + 0x9e3779b9) | 0;
        n ^= n >>> 11; n = Math.imul(n, 0x27d4eb2d);
      } else if (algorithm === 5) {
        n = state ^ state << 7; n ^= n >>> 9; n ^= n << 8; n = state = (n + 0xa5a5a5a5) | 0;
      } else if (algorithm === 6) {
        state = (Math.imul(state, 0x2c9277b5) + 0xac564b05) | 0;
        n = (state ^ state >>> 18) >>> (state >>> 27 & 31);
      } else {
        state = (state + 0x9e3779b9) | 0;
        n = Math.imul(state ^ state << 5, 0x7feb352d);
        n = Math.imul(n ^ n >>> 15, 0x846ca68b);
      }
      output += String.fromCharCode(byte(i) ^ (n & 255));
    }
    return output;
  },
  mediaUrl(value) {
    if (typeof value !== 'string') return '';
    let text = value;
    if (/^[0-9a-f]+$/i.test(text)) text = this.decodeHex(text);
    else {
      let url;
      try { url = new URL(text); } catch (_) { return ''; }
      const match = /^\/([0-9a-f]{12,})([\/,].+)$/.exec(url.pathname);
      if (match) {
        const prefix = this.decodeHex(match[1]);
        if (!prefix) return '';
        url.pathname = '/' + prefix + match[2]; text = url.href;
      }
    }
    try { if (new URL(text).hash) return ''; } catch (_) { return ''; }
    const safe = this.publicUrl(text);
    if (!safe) return '';
    const url = new URL(safe);
    return !url.hash && /\.(?:m3u8|mp4)$/i.test(url.pathname) ? url.href : '';
  },
  async videos(value) {
    const id = this.validId(value), referer = this.BASE + '/videos/' + id, {data} = await this.page(referer);
    const infoId = this.itemId(data.xplayerSettings?.videoInfo?.url);
    if (!infoId || infoId.split('-').pop() !== id.split('-').pop()) throw Park.error('PARSE', '媒体数据无效');
    const sources = data.xplayerSettings?.sources, result = [], seen = new Set();
    const add = (raw, quality, format, preferred = false) => {
      const url = this.mediaUrl(raw);
      if (!url || seen.has(url) || (format === 'hls') !== /\.m3u8$/i.test(new URL(url).pathname)) return;
      seen.add(url);
      result.push({url, quality, label: quality ? quality + 'P' : '原画', format, preferred, headers: {Referer: referer}});
    };
    for (const codec of ['h264', 'av1']) {
      const hls = sources?.hls?.[codec];
      if (!hls || typeof hls !== 'object') continue;
      add(hls.url, 1080, 'hls', true);
      add(hls.fallback, 1080, 'hls');
      if (result.length) break;
    }
    if (!result.length) throw Park.error('PARSE', '媒体数据无效');
    if (!result.some(item => item.preferred)) result[0].preferred = true;
    return result;
  },
});

Park.enableUpdateSubscriptions(Park.__pending, {dimensions: [
  {key: 'search', label: '搜索关键词', hint: '输入作品、作者或话题关键词'},
]});


/* ==== 宿主 shim（Park.__native）+ XPTV 契约适配 ==== */
/* 这段跑在 XPTV 的 js 运行时里：只用 $fetch / jsonify / argsify / $print，不依赖任何本地服务 */

(function (global) {
  'use strict';

  const DEBUG = false;
  const log = function () { if (DEBUG) { try { $print(Array.prototype.join.call(arguments, ' ')); } catch (e) {} } };

  /* ---------- 极简 md5 / sha256（源里偶有用到） ---------- */
  function utf8Bytes(s) {
    const str = String(s == null ? '' : s);
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c >= 0xd800 && c <= 0xdbff) {
        const c2 = str.charCodeAt(++i);
        c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return out;
  }

  function md5Hex(s) {
    const bytes = utf8Bytes(s);
    const add = bytes.slice();
    const bitLen = bytes.length * 8;
    add.push(0x80);
    while (add.length % 64 !== 56) add.push(0);
    for (let i = 0; i < 8; i++) add.push((bitLen >>> (8 * i)) & 0xff);
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    const S = [7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,
      4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];
    const K = [];
    for (let i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0;
    const rotl = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;
    for (let off = 0; off < add.length; off += 64) {
      const M = [];
      for (let j = 0; j < 16; j++) M[j] = (add[off + j*4] | (add[off + j*4+1] << 8) | (add[off + j*4+2] << 16) | (add[off + j*4+3] << 24)) | 0;
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5*i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3*i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7*i) % 16; }
        F = (F + A + K[i] + M[g]) | 0;
        A = D; D = C; C = B;
        B = (B + rotl(F >>> 0, S[i])) | 0;
      }
      a0 = (a0 + A) | 0; b0 = (b0 + B) | 0; c0 = (c0 + C) | 0; d0 = (d0 + D) | 0;
    }
    const hex = (n) => { let s = ''; for (let i = 0; i < 4; i++) s += ((n >>> (8*i)) & 0xff).toString(16).padStart(2, '0'); return s; };
    return hex(a0) + hex(b0) + hex(c0) + hex(d0);
  }

  function sha256Hex(s) {
    // 只在少数源里用到，简单实现：调用宿主没有原生能力时抛错交给源自己兜底
    const bytes = utf8Bytes(s);
    const K = [
      0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
      0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
      0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
      0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
      0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
      0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
      0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
      0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    let H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
    const add = bytes.slice();
    const bitLen = bytes.length * 8;
    add.push(0x80);
    while (add.length % 64 !== 56) add.push(0);
    const hi = Math.floor(bitLen / 4294967296), lo = bitLen >>> 0;
    for (let i = 3; i >= 0; i--) add.push((hi >>> (8*i)) & 0xff);
    for (let i = 3; i >= 0; i--) add.push((lo >>> (8*i)) & 0xff);
    for (let off = 0; off < add.length; off += 64) {
      const w = [];
      for (let i = 0; i < 16; i++) w[i] = ((add[off+i*4] << 24) | (add[off+i*4+1] << 16) | (add[off+i*4+2] << 8) | add[off+i*4+3]) | 0;
      for (let i = 16; i < 64; i++) {
        const s0 = rotr(w[i-15],7) ^ rotr(w[i-15],18) ^ (w[i-15] >>> 3);
        const s1 = rotr(w[i-2],17) ^ rotr(w[i-2],19) ^ (w[i-2] >>> 10);
        w[i] = (w[i-16] + s0 + w[i-7] + s1) | 0;
      }
      let [a,b,c,d,e,f,g,h] = H;
      for (let i = 0; i < 64; i++) {
        const S1 = rotr(e,6) ^ rotr(e,11) ^ rotr(e,25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[i] + w[i]) | 0;
        const S0 = rotr(a,2) ^ rotr(a,13) ^ rotr(a,22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) | 0;
        h = g; g = f; f = e; e = (d + t1) | 0;
        d = c; c = b; b = a; a = (t1 + t2) | 0;
      }
      H[0] = (H[0]+a)|0; H[1] = (H[1]+b)|0; H[2] = (H[2]+c)|0; H[3] = (H[3]+d)|0;
      H[4] = (H[4]+e)|0; H[5] = (H[5]+f)|0; H[6] = (H[6]+g)|0; H[7] = (H[7]+h)|0;
    }
    return H.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
  }

  /* ---------- 网络：Park.request 走 $fetch ---------- */
  function absUrl(url) { return String(url || ''); }

  const COOKIE = new Map();

  async function nativeRequest(opts) {
    const o = opts || {};
    const url = String(o.url || '');
    const method = String(o.method || 'GET').toUpperCase();
    const headers = Object.assign({}, o.headers || {});
    if (!headers['User-Agent'] && !headers['user-agent']) headers['User-Agent'] = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36';
    const cookie = COOKIE.get(hostOf(url));
    if (cookie && !headers.Cookie) headers.Cookie = cookie;
    const body = o.body == null ? undefined : (typeof o.body === 'string' ? o.body : JSON.stringify(o.body));
    let res;
    if (method === 'GET' || method === 'HEAD') {
      res = await $fetch.get(url, { headers });
    } else {
      res = await $fetch.post(url, { headers, body: body || '' }, body || '');
    }
    const status = res && (res.status || res.statusCode) || 200;
    const text = res && (typeof res.data === 'string' ? res.data : JSON.stringify(res.data));
    return { status: status, headers: (res && res.headers) || {}, body: text || '', url: url };
  }

  function hostOf(url) { try { return String(new URL(url).hostname).toLowerCase(); } catch (e) { return ''; } }

  const NATIVE = {
    request: function (opts) { return nativeRequest(opts); },
    crypto: function (op, args) {
      const a = args || {};
      try {
        switch (op) {
          case 'md5Hex': {
            const t = a.text;
            if (Array.isArray(t)) return Promise.resolve(t.map(md5Hex));
            return Promise.resolve(md5Hex(t));
          }
          case 'sha256Hex': {
            const t = a.text;
            if (Array.isArray(t)) return Promise.resolve(t.map(sha256Hex));
            return Promise.resolve(sha256Hex(t));
          }
          case 'uuid': {
            const r = () => Math.floor(Math.random() * 16).toString(16);
            return Promise.resolve('xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => (c === 'x' ? r() : ((Math.random() * 4 | 8)).toString(16))));
          }
          case 'randomBytes': {
            const n = Number(a.length) || 16; const out = [];
            for (let i = 0; i < n; i++) out.push(Math.floor(Math.random() * 256));
            return Promise.resolve(out);
          }
          default:
            return Promise.reject(new Error('crypto 不支持: ' + op));
        }
      } catch (e) { return Promise.reject(e); }
    },
    cookies: function (op, args) {
      const a = args || {};
      const h = hostOf(a.url);
      if (op === 'get') return Promise.resolve(COOKIE.get(h) || '');
      if (op === 'set') { COOKIE.set(h, String(a.cookies || '')); return Promise.resolve(true); }
      if (op === 'clear') { COOKIE.delete(h); return Promise.resolve(true); }
      return Promise.resolve(null);
    },
    persist: function () { return Promise.resolve(); },
    log: function (key, level, msg) { log('[' + key + ']', level, msg); },
  };

  /* ---------- 初始化 Park 宿主 ---------- */
  if (!global.Park) throw new Error('Park 运行时有没被加载');
  global.Park.__native = NATIVE;

  /* ---------- 源清单 ---------- */
  const SOURCES = [
    ['cam4', 'CAM4'], ['soop', 'SOOP'], ['soop_recording', 'SOOP 录播'],
    ['soop_shortvideo', 'SOOP 短视频'], ['asmrhoney', 'ASMRHoney'], ['sinparty', 'SinParty'],
    ['nudecosplay', 'NudeCosplay'], ['danbooru', 'Danbooru'], ['yandere', 'yande.re'],
    ['risu_realm', 'RisuRealm'], ['character_tavern', 'Character Tavern'],
    ['catalog-toranoana', '虎之穴'], ['xhamster', 'xHamster'],
  ];

  const READY = {};
  const TAB_CACHE = {};
  const LIST_CACHE = {};
  const DETAIL_CACHE = {};
  const MEDIA_CACHE = {};

  function setup(key) {
    if (!READY[key]) {
      const settings = {};
      try {
        const def = global.Park.__pending;
        void def;
      } catch (e) {}
      READY[key] = global.Park.setup(key, { settings: {}, data: {} }, { waitForInit: true })
        .catch(function (e) { READY[key] = null; throw e; });
    }
    return READY[key];
  }

  async function invoke(key, path, args) {
    await setup(key);
    const res = await global.Park.invoke(key, path, args);
    if (res && res.ok === false) {
      const err = res.error || {};
      throw new Error(String(err.message || err.code || 'source error'));
    }
    return (res && res.value) || {};
  }

  function feedsOf(key) {
    try {
      const def = global.Park.__pending;
      void def;
    } catch (e) {}
    return TAB_CACHE[key] || [];
  }

  /* Park.register 之后 def 在 Park 内部；用一次 feed 探测拿 feeds 不可行，
     所以这里直接调用 def 上的 feeds：Park.invoke 支持取子对象，路径 'feeds' 不是函数取不到，
     改为在 getConfig 里用 def 的静态声明——通过 Park.__sourcesDefs 暴露。 */
  async function listFeeds(key) {
    if (TAB_CACHE[key]) return TAB_CACHE[key];
    await setup(key);
    const defs = global.Park.__defs || {};
    const def = defs[key];
    const feeds = (def && def.feeds) || [];
    const fallback = String((def && (def.anonymousDefaultFeed || def.defaultFeed)) || 'default');
    const rows = feeds.length
      ? feeds.map(function (f) { return { key: f.key, label: String(f.label || f.key) }; })
      : [{ key: fallback, label: '全部' }];
    TAB_CACHE[key] = rows;
    return rows;
  }

  /* ---------- XPTV 契约 ---------- */
  async function getConfig() {
    const tabs = [];
    for (const [key, name] of SOURCES) {
      let feeds = [];
      try { feeds = await listFeeds(key); } catch (e) { feeds = []; }
      if (!feeds.length) tabs.push({ name: name, ext: { src: key, feed: 'default' } });
      for (const f of feeds) tabs.push({ name: name + '·' + f.label, ext: { src: key, feed: f.key } });
    }
    return jsonify({ ver: 20261217, title: 'HentaiPark', site: 'https://hentaipark.local', tabs: tabs });
  }

  function itemToCard(it, key) {
    const id = String((it && (it.id || it.sourceId)) || '');
    if (!id) return null;
    return {
      vod_id: key + ':' + id,
      vod_name: String((it.title || it.name || id)),
      vod_pic: String(it.cover || it.coverUrl || (it.images && it.images[0]) || ''),
      vod_remarks: String(it.badge || it.durationText || it.subtitle || ''),
      ext: { src: key, id: id, title: String(it.title || it.name || '') },
    };
  }

  async function getCards(ext) {
    try {
      ext = argsify(ext);
      const key = String(ext.src || '');
      const feed = String(ext.feed || 'default');
      const page = Number(ext.page) || 1;
      const ck = key + '|' + feed + '|' + page;
      if (LIST_CACHE[ck]) return jsonify({ list: LIST_CACHE[ck] });
      const value = await invoke(key, 'feed', [feed, { page: page }]);
      let items = value.items || [];
      if ((!items || !items.length) && value.sections) {
        items = [];
        for (const s of value.sections) items = items.concat(s.items || []);
      }
      const cards = [];
      for (const it of items) { const c = itemToCard(it, key); if (c) cards.push(c); }
      LIST_CACHE[ck] = cards;
      return jsonify({ list: cards });
    } catch (e) {
      log('getCards error', e);
      return jsonify({ list: [] });
    }
  }

  async function getTracks(ext) {
    try {
      ext = argsify(ext);
      const key = String(ext.src || '');
      const id = String(ext.id || '');
      const dk = key + '|' + id;
      let d = DETAIL_CACHE[dk];
      if (!d) {
        d = await invoke(key, 'detail', [id]);
        DETAIL_CACHE[dk] = d;
      }
      const chapters = (d && d.chapters) || [];
      const tracks = chapters.map(function (c, i) {
        return {
          name: String(c.title || ('第' + (i + 1) + '集')),
          pan: '',
          ext: { src: key, id: id, did: String((d && d.id) || id), ep: String(c.id || c.url || ''), title: String((d && d.title) || id) },
        };
      });
      if (!tracks.length) {
        tracks.push({ name: '正片', pan: '', ext: { src: key, id: id, did: String((d && d.id) || id), ep: '', title: String((d && d.title) || id) } });
      }
      return jsonify({ list: [{ title: String((d && d.channelName) || 'Default'), tracks: tracks }] });
    } catch (e) {
      log('getTracks error', e);
      return jsonify({ list: [] });
    }
  }

  async function getPlayinfo(ext) {
    try {
      ext = argsify(ext);
      const key = String(ext.src || '');
      const id = String(ext.id || '');
      const did = String(ext.did || id);
      const ep = String(ext.ep || '');
      const mk = key + '|' + did + '|' + ep;
      if (MEDIA_CACHE[mk]) return jsonify({ urls: MEDIA_CACHE[mk] });

      function collect(list) {
        const urls = [];
        for (const m of (list || [])) {
          const u = typeof m === 'string' ? m : (m && (m.url || m.src));
          if (u) urls.push(String(u));
        }
        return urls;
      }

      let urls = [];
      // 1) 章节级：videos(did, ep) / chapter(did, ep)
      if (ep) {
        try { urls = collect(await invoke(key, 'videos', [did, ep])); } catch (e1) { urls = []; }
        if (!urls.length) {
          try { urls = collect(await invoke(key, 'chapter', [did, ep])); } catch (e2) {}
        }
      }
      // 2) 整片：videos(did) / media(did)
      if (!urls.length) {
        try { urls = collect(await invoke(key, 'videos', [did])); } catch (e3) {}
      }
      if (!urls.length) {
        try { urls = collect(await invoke(key, 'media', [did])); } catch (e4) {}
      }
      // 3) 详情里自带的直链（很多直播/录播源把地址塞在 detail 里）
      if (!urls.length) {
        let d = DETAIL_CACHE[key + '|' + id];
        if (!d) { try { d = await invoke(key, 'detail', [id]); DETAIL_CACHE[key + '|' + id] = d; } catch (e5) { d = null; } }
        if (d) {
          urls = collect([d.videos, d.media, d.sources].flat().filter(Boolean));
          if (!urls.length && d.url) urls = [String(d.url)];
          if (!urls.length && d.chapters) {
            for (const c of d.chapters) {
              if ((!ep || String(c.id) === ep) && (c.url || c.videoUrl)) { urls.push(String(c.url || c.videoUrl)); break; }
            }
          }
        }
      }
      MEDIA_CACHE[mk] = urls;
      return jsonify({ urls: urls });
    } catch (e) {
      log('getPlayinfo error', e);
      return jsonify({ urls: [] });
    }
  }

  async function search(ext) {
    try {
      ext = argsify(ext);
      const text = String(ext.text || '').trim();
      if (!text) return jsonify({ list: [] });
      const page = Number(ext.page) || 1;
      const cards = [];
      const seen = {};
      for (const [key] of SOURCES) {
        let value;
        try { value = await invoke(key, 'search', [{ keyword: text, page: page }]); }
        catch (e) { continue; }
        const items = (value && value.items) || [];
        for (const it of items) {
          const c = itemToCard(it, key);
          if (c && !seen[c.vod_id]) { seen[c.vod_id] = 1; cards.push(c); }
          if (cards.length >= 60) break;
        }
        if (cards.length >= 60) break;
      }
      return jsonify({ list: cards });
    } catch (e) {
      log('search error', e);
      return jsonify({ list: [] });
    }
  }

  global.getConfig = getConfig;
  global.getCards = getCards;
  global.getTracks = getTracks;
  global.getPlayinfo = getPlayinfo;
  global.search = search;
})(typeof globalThis !== 'undefined' ? globalThis : this);
