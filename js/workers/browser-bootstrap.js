/* ============================================================
   OS-XVI BROWSER — injected page runtime
   ------------------------------------------------------------
   This file is never executed by the OS. proxy.worker.js fetches
   it as text and injects it as the first script inside <head>, so
   it installs its hooks before any page script runs.

   It owns:
     - URL resolution against the real page URL
     - fetch / XHR / WebSocket / EventSource / sendBeacon routing
     - lazy image, poster, frame and media hydration
     - link, form, history and location interception
     - localStorage / sessionStorage / cookie / indexedDB namespacing
     - frame-busting neutralisation and WebRTC leak protection
     - title and favicon reporting

   Keep this file dependency-free and free of the literal sequence
   that closes a script element.
   ============================================================ */
(function () {
  'use strict';

  var cfgEl = document.getElementById('__os_cfg');
  if (!cfgEl) return;
  var CFG;
  try { CFG = JSON.parse(cfgEl.textContent || '{}'); } catch (e) { return; }
  if (window.__os_runtime__) return;
  window.__os_runtime__ = true;

  var REAL_PARENT = window.parent;
  var PAGE = CFG.url || location.href;
  var BASE = CFG.base || PAGE;
  var SITE = CFG.site || location.origin;
  var DOC = CFG.doc || '';
  var TAB = CFG.tab || '';
  var DEPTH = CFG.depth || 0;
  var FLAGS = CFG.flags || {};
  var MARK = '__os_browser_storage__' + encodeURIComponent(SITE) + '__';
  var GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

  var pending = Object.create(null);
  var reqSeq = 0;
  var sockets = Object.create(null);
  var closed = false;

  /* ---------- messaging ---------- */

  function envelope(type, data, reqId) {
    var msg = { __os: 1, type: type, doc: DOC, tab: TAB };
    if (data) {
      for (var key in data) {
        if (Object.prototype.hasOwnProperty.call(data, key)) msg[key] = data[key];
      }
    }
    msg.__os = 1;
    msg.type = type;
    msg.doc = DOC;
    msg.tab = TAB;
    if (reqId) msg.reqId = reqId;
    return msg;
  }

  function post(type, data, transfer) {
    try { REAL_PARENT.postMessage(envelope(type, data), '*', transfer || []); } catch (e) { /* detached */ }
  }

  function call(type, data, transfer) {
    var id = 'r' + (++reqSeq);
    return new Promise(function (resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      try {
        REAL_PARENT.postMessage(envelope(type, data, id), '*', transfer || []);
      } catch (err) {
        delete pending[id];
        reject(err);
      }
    });
  }

  window.addEventListener('message', function (event) {
    var data = event.data;
    if (!data || data.__os !== 1) return;
    if (data.type === 'reply') {
      // Replies are stamped with the document that issued the request. A
      // reply for an earlier document must never resolve this document's
      // waiter, because request ids restart at r1 on every navigation.
      if (data.doc && data.doc !== DOC) return;
      var waiter = pending[data.reqId];
      if (!waiter) return;
      delete pending[data.reqId];
      if (data.ok === false) waiter.reject(new Error(data.error || 'Request failed'));
      else waiter.resolve(data);
      return;
    }
    if (data.type === 'ws-event') {
      var socket = sockets[data.wsId];
      if (socket) socket._event(data);
      return;
    }
    if (data.type === 'navigate') {
      navigate(data.url, !!data.replace);
      return;
    }
    if (data.type === 'flags') {
      FLAGS = data.flags || FLAGS;
    }
  });

  /* ---------- URLs ---------- */

  var NON_FETCH = /^(#|data:|blob:|javascript:|about:|mailto:|tel:|sms:|magnet:|intent:|os:)/i;

  function isNonFetchable(value) { return !value || NON_FETCH.test(String(value)); }

  function resolveUrl(raw) {
    if (raw == null) return '';
    var value = String(raw).trim();
    if (!value) return '';
    if (NON_FETCH.test(value)) return value;
    try { return new URL(value, BASE).href; } catch (e) { return value; }
  }

  function resolveSrcset(value) {
    return String(value == null ? '' : value).split(',').map(function (part) {
      var trimmed = part.trim();
      if (!trimmed) return '';
      if (trimmed.indexOf('data:') === 0) return trimmed;
      var space = trimmed.search(/\s/);
      var url = space < 0 ? trimmed : trimmed.slice(0, space);
      var descriptor = space < 0 ? '' : trimmed.slice(space);
      var absolute = resolveUrl(url);
      return isNonFetchable(absolute) ? trimmed : absolute + descriptor;
    }).filter(Boolean).join(', ');
  }

  function navigate(url, replace) {
    var absolute = resolveUrl(url);
    if (!absolute || absolute === PAGE) return;
    post('navigate', { url: absolute, replace: !!replace });
  }

  /* ---------- fetch ---------- */

  function headersToObject(headers) {
    var out = {};
    if (!headers) return out;
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
      headers.forEach(function (value, key) { out[key] = value; });
      return out;
    }
    if (Array.isArray(headers)) {
      headers.forEach(function (pair) {
        if (pair && pair.length >= 2) out[String(pair[0]).toLowerCase()] = String(pair[1]);
      });
      return out;
    }
    for (var key in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, key)) out[key.toLowerCase()] = String(headers[key]);
    }
    return out;
  }

  function bodyToTransferable(body) {
    if (body == null) return Promise.resolve({ body: null, transfer: [] });
    if (typeof body === 'string') return Promise.resolve({ body: body, transfer: [] });
    if (body instanceof ArrayBuffer) return Promise.resolve({ body: body, transfer: [body] });
    if (ArrayBuffer.isView(body)) {
      var copy = body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
      return Promise.resolve({ body: copy, transfer: [copy] });
    }
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
      return Promise.resolve({ body: body.toString(), transfer: [], contentType: 'application/x-www-form-urlencoded;charset=UTF-8' });
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      return body.arrayBuffer().then(function (buffer) { return { body: buffer, transfer: [buffer] }; });
    }
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      var probe = new Response(body);
      var type = probe.headers.get('content-type') || '';
      return probe.arrayBuffer().then(function (buffer) {
        return { body: buffer, transfer: [buffer], contentType: type };
      });
    }
    if (typeof Request !== 'undefined' && body instanceof Request) {
      return body.arrayBuffer().then(function (buffer) { return { body: buffer, transfer: [buffer] }; });
    }
    return Promise.resolve({ body: String(body), transfer: [] });
  }

  async function osFetch(input, init) {
    init = init || {};
    var isRequest = input && typeof input === 'object' && typeof input.url === 'string';
    var url = resolveUrl(isRequest ? input.url : input);
    var method = String(init.method || (isRequest ? input.method : 'GET') || 'GET').toUpperCase();
    var headers = headersToObject(init.headers || (isRequest ? input.headers : null));
    var body = init.body;
    if (body == null && isRequest && method !== 'GET' && method !== 'HEAD') {
      body = input.clone();
    }

    var packed = await bodyToTransferable(body);
    if (packed.contentType && !headers['content-type']) headers['content-type'] = packed.contentType;

    var payload = {
      url: url,
      method: method,
      headers: headers,
      mode: init.mode || 'cors',
      dest: init.dest || 'empty',
      credentials: init.credentials || 'same-origin'
    };
    if (packed.body != null) payload.body = packed.body;

    var reply = await call('fetch', payload, packed.transfer);
    var responseHeaders = new Headers();
    (reply.headers || []).forEach(function (pair) {
      try { responseHeaders.append(pair[0], pair[1]); } catch (e) { /* invalid header */ }
    });

    var responseBody = reply.body == null ? null : reply.body;
    if (method === 'HEAD' || reply.status === 204 || reply.status === 205 || reply.status === 304) {
      responseBody = null;
    }
    var response = new Response(responseBody, {
      status: reply.status,
      statusText: reply.statusText || '',
      headers: responseHeaders
    });
    try {
      Object.defineProperty(response, 'url', { value: reply.url || url });
      Object.defineProperty(response, 'redirected', { value: (reply.url || url) !== url });
    } catch (e) { /* non-extensible */ }
    return response;
  }

  try {
    Object.defineProperty(window, 'fetch', {
      value: function (input, init) { return osFetch(input, init); },
      writable: true,
      configurable: true
    });
  } catch (e) { /* ignore */ }

  /* ---------- XMLHttpRequest ---------- */

  function OsXHR() {
    this.readyState = 0;
    this.status = 0;
    this.statusText = '';
    this.responseType = '';
    this.response = null;
    this.responseText = '';
    this.responseURL = '';
    this.responseXML = null;
    this.timeout = 0;
    this.withCredentials = false;
    this.upload = new EventTarget();
    this._method = 'GET';
    this._url = '';
    this._headers = {};
    this._responseHeaders = {};
    this._listeners = {};
    this._aborted = false;
    this.onreadystatechange = null;
    this.onloadstart = null;
    this.onprogress = null;
    this.onload = null;
    this.onerror = null;
    this.onabort = null;
    this.ontimeout = null;
    this.onloadend = null;
  }

  OsXHR.UNSENT = 0;
  OsXHR.OPENED = 1;
  OsXHR.HEADERS_RECEIVED = 2;
  OsXHR.LOADING = 3;
  OsXHR.DONE = 4;

  OsXHR.prototype.addEventListener = function (type, fn) {
    (this._listeners[type] || (this._listeners[type] = [])).push(fn);
  };
  OsXHR.prototype.removeEventListener = function (type, fn) {
    var list = this._listeners[type];
    if (!list) return;
    var index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  };
  OsXHR.prototype.dispatchEvent = function (event) {
    var list = this._listeners[event.type];
    if (list) list.slice().forEach(function (fn) { try { fn.call(this, event); } catch (e) { console.error(e); } }, this);
    var handler = this['on' + event.type];
    if (typeof handler === 'function') { try { handler.call(this, event); } catch (e) { console.error(e); } }
    return true;
  };
  OsXHR.prototype._fire = function (type) {
    this.dispatchEvent(new Event(type));
  };

  OsXHR.prototype.open = function (method, url, async) {
    if (async === false) throw new DOMException('Synchronous XHR is not supported here', 'InvalidAccessError');
    this._method = String(method || 'GET').toUpperCase();
    this._url = resolveUrl(url);
    this.readyState = 1;
    this._fire('readystatechange');
  };

  OsXHR.prototype.setRequestHeader = function (name, value) {
    this._headers[String(name).toLowerCase()] = String(value);
  };

  OsXHR.prototype.overrideMimeType = function (type) { this._overrideMime = String(type); };

  OsXHR.prototype.send = function (body) {
    var self = this;
    if (this.readyState !== 1) throw new DOMException('XHR is not open', 'InvalidStateError');
    this._fire('loadstart');

    var timer = null;
    var controller = new AbortController();
    if (this.timeout > 0) {
      timer = setTimeout(function () { controller.abort(); }, this.timeout);
    }

    bodyToTransferable(body).then(function (packed) {
      var headers = self._headers;
      if (packed.contentType && !headers['content-type']) headers['content-type'] = packed.contentType;
      return call('fetch', {
        url: self._url,
        method: self._method,
        headers: headers,
        body: packed.body,
        mode: 'cors',
        dest: 'empty'
      }, packed.transfer);
    }).then(function (reply) {
      if (self._aborted) return;
      self.status = reply.status;
      self.statusText = reply.statusText || '';
      self.responseURL = reply.url || self._url;
      self._responseHeaders = {};
      (reply.headers || []).forEach(function (pair) { self._responseHeaders[pair[0].toLowerCase()] = pair[1]; });
      self.readyState = 2;
      self._fire('readystatechange');
      self.readyState = 3;
      self._fire('readystatechange');

      var buffer = reply.body;
      var type = self._overrideMime || self._responseHeaders['content-type'] || '';
      var text = '';
      if (buffer) {
        try { text = new TextDecoder().decode(buffer); } catch (e) { text = ''; }
      }

      self.readyState = 4;
      if (self.responseType === 'arraybuffer') {
        self.response = buffer || new ArrayBuffer(0);
      } else if (self.responseType === 'blob') {
        self.response = new Blob(buffer ? [buffer] : [], { type: type });
      } else if (self.responseType === 'json') {
        try { self.response = JSON.parse(text); } catch (e) { self.response = null; }
      } else if (self.responseType === 'document') {
        try { self.response = new DOMParser().parseFromString(text, 'text/html'); } catch (e) { self.response = null; }
      } else {
        self.responseText = text;
        self.response = text;
      }
      self._fire('readystatechange');
      self._fire('progress');
      self._fire('load');
      self._fire('loadend');
      if (timer) clearTimeout(timer);
    }).catch(function (err) {
      if (timer) clearTimeout(timer);
      if (self._aborted) return;
      self.readyState = 4;
      self.status = 0;
      self.statusText = '';
      self._fire('readystatechange');
      if (controller.signal.aborted) { self._fire('timeout'); }
      else { self._fire('error'); }
      self._fire('loadend');
    });
  };

  OsXHR.prototype.abort = function () {
    this._aborted = true;
    this.readyState = 0;
    this._fire('abort');
    this._fire('loadend');
  };

  OsXHR.prototype.getAllResponseHeaders = function () {
    var self = this;
    return Object.keys(this._responseHeaders).map(function (key) {
      return key + ': ' + self._responseHeaders[key];
    }).join('\r\n');
  };

  OsXHR.prototype.getResponseHeader = function (name) {
    var value = this._responseHeaders[String(name).toLowerCase()];
    return value == null ? null : value;
  };

  try {
    Object.defineProperty(window, 'XMLHttpRequest', { value: OsXHR, writable: true, configurable: true });
  } catch (e) { /* ignore */ }

  /* ---------- WebSocket ---------- */

  function OsWebSocket(url, protocols) {
    if (!(this instanceof OsWebSocket)) throw new TypeError("Failed to construct 'WebSocket'");
    var self = this;
    this.url = resolveUrl(url);
    this.readyState = OsWebSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.extensions = '';
    this.protocol = '';
    this.binaryType = 'blob';
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    this._listeners = {};
    this._id = null;
    this._queue = [];

    var list = protocols == null ? [] : Array.isArray(protocols) ? protocols.slice() : [String(protocols)];
    call('ws-open', { url: this.url, protocols: list }).then(function (reply) {
      self._id = reply.wsId;
      sockets[reply.wsId] = self;
      self.protocol = reply.protocol || '';
      self.readyState = OsWebSocket.OPEN;
      self._fire('open', new Event('open'));
      var queue = self._queue;
      self._queue = [];
      queue.forEach(function (item) { self.send(item); });
    }).catch(function (err) {
      self.readyState = OsWebSocket.CLOSED;
      self._fire('error', new Event('error'));
      self._fire('close', new CloseEvent('close', { code: 1006, reason: String(err.message || err), wasClean: false }));
    });
  }

  OsWebSocket.CONNECTING = 0;
  OsWebSocket.OPEN = 1;
  OsWebSocket.CLOSING = 2;
  OsWebSocket.CLOSED = 3;
  OsWebSocket.prototype.CONNECTING = 0;
  OsWebSocket.prototype.OPEN = 1;
  OsWebSocket.prototype.CLOSING = 2;
  OsWebSocket.prototype.CLOSED = 3;

  OsWebSocket.prototype.addEventListener = function (type, fn) {
    (this._listeners[type] || (this._listeners[type] = [])).push(fn);
  };
  OsWebSocket.prototype.removeEventListener = function (type, fn) {
    var list = this._listeners[type];
    if (!list) return;
    var index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  };
  OsWebSocket.prototype._fire = function (type, event) {
    var list = this._listeners[type];
    if (list) list.slice().forEach(function (fn) { try { fn.call(this, event); } catch (e) { console.error(e); } }, this);
    var handler = this['on' + type];
    if (typeof handler === 'function') { try { handler.call(this, event); } catch (e) { console.error(e); } }
  };

  OsWebSocket.prototype._event = function (data) {
    if (data.event === 'open') {
      if (this.readyState === OsWebSocket.OPEN) return;
      this.readyState = OsWebSocket.OPEN;
      this.protocol = data.protocol || this.protocol;
      this._fire('open', new Event('open'));
    } else if (data.event === 'message') {
      var payload = data.data;
      if (data.binary) {
        if (this.binaryType === 'arraybuffer') {
          this._fire('message', new MessageEvent('message', { data: payload }));
        } else {
          this._fire('message', new MessageEvent('message', { data: new Blob([payload]) }));
        }
      } else {
        this._fire('message', new MessageEvent('message', { data: payload }));
      }
    } else if (data.event === 'close') {
      this.readyState = OsWebSocket.CLOSED;
      this._fire('close', new CloseEvent('close', { code: data.code || 1000, reason: data.reason || '', wasClean: true }));
    } else if (data.event === 'error') {
      this._fire('error', new Event('error'));
    }
  };

  OsWebSocket.prototype.send = function (data) {
    if (this.readyState === OsWebSocket.CONNECTING) { this._queue.push(data); return; }
    if (this.readyState !== OsWebSocket.OPEN) throw new DOMException('WebSocket is not open', 'InvalidStateError');
    if (typeof data === 'string') {
      call('ws-send', { wsId: this._id, data: data }).catch(function () {});
      return;
    }
    var buffer;
    if (data instanceof ArrayBuffer) buffer = data;
    else if (ArrayBuffer.isView(data)) buffer = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    else if (data instanceof Blob) { var self = this; data.arrayBuffer().then(function (b) { call('ws-send', { wsId: self._id, data: b }, [b]).catch(function () {}); }); return; }
    else buffer = new TextEncoder().encode(String(data)).buffer;
    call('ws-send', { wsId: this._id, data: buffer }, [buffer]).catch(function () {});
  };

  OsWebSocket.prototype.close = function (code, reason) {
    if (this.readyState >= OsWebSocket.CLOSING) return;
    this.readyState = OsWebSocket.CLOSING;
    if (this._id) {
      call('ws-close', { wsId: this._id, code: code || 1000, reason: reason || '' }).catch(function () {});
      delete sockets[this._id];
    }
    this.readyState = OsWebSocket.CLOSED;
    this._fire('close', new CloseEvent('close', { code: code || 1000, reason: reason || '', wasClean: true }));
  };

  try {
    Object.defineProperty(window, 'WebSocket', { value: OsWebSocket, writable: true, configurable: true });
  } catch (e) { /* ignore */ }

  /* ---------- EventSource ---------- */

  function OsEventSource(url, options) {
    this.url = resolveUrl(url);
    this.withCredentials = !!(options && options.withCredentials);
    this.readyState = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this._listeners = {};
    this._retry = 2000;
    this._lastId = '';
    this._attempts = 0;
    var self = this;
    setTimeout(function () { self._connect(); }, 0);
  }

  OsEventSource.CONNECTING = 0;
  OsEventSource.OPEN = 1;
  OsEventSource.CLOSED = 2;

  OsEventSource.prototype.addEventListener = function (type, fn) {
    (this._listeners[type] || (this._listeners[type] = [])).push(fn);
  };
  OsEventSource.prototype.removeEventListener = function (type, fn) {
    var list = this._listeners[type];
    if (!list) return;
    var index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  };
  OsEventSource.prototype._fire = function (type, event) {
    var list = this._listeners[type];
    if (list) list.slice().forEach(function (fn) { try { fn.call(this, event); } catch (e) { console.error(e); } }, this);
    var handler = this['on' + type];
    if (typeof handler === 'function') { try { handler.call(this, event); } catch (e) { console.error(e); } }
  };

  OsEventSource.prototype._connect = async function () {
    var self = this;
    if (this.readyState === OsEventSource.CLOSED) return;
    this.readyState = OsEventSource.CONNECTING;
    try {
      var headers = { accept: 'text/event-stream', 'cache-control': 'no-cache' };
      if (this._lastId) headers['last-event-id'] = this._lastId;
      var response = await osFetch(this.url, { headers: headers, mode: 'cors' });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      this.readyState = OsEventSource.OPEN;
      this._attempts = 0;
      this._fire('open', new Event('open'));
      var text = await response.text();
      this._parse(text);
      this._reconnect();
    } catch (err) {
      this.readyState = OsEventSource.CONNECTING;
      this._fire('error', new Event('error'));
      this._reconnect();
    }
  };

  OsEventSource.prototype._reconnect = function () {
    var self = this;
    if (this.readyState === OsEventSource.CLOSED) return;
    if (this._attempts++ > 5) { this.readyState = OsEventSource.CLOSED; return; }
    setTimeout(function () { self._connect(); }, Math.min(this._retry * this._attempts, 30000));
  };

  OsEventSource.prototype._parse = function (text) {
    var blocks = String(text).replace(/\r\n/g, '\n').split('\n\n');
    for (var i = 0; i < blocks.length; i++) {
      var block = blocks[i];
      if (!block) continue;
      var eventName = 'message';
      var dataLines = [];
      var id = null;
      var retry = null;
      var lines = block.split('\n');
      for (var j = 0; j < lines.length; j++) {
        var line = lines[j];
        if (!line || line.charAt(0) === ':') continue;
        var colon = line.indexOf(':');
        var field = colon < 0 ? line : line.slice(0, colon);
        var value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.charAt(0) === ' ') value = value.slice(1);
        if (field === 'event') eventName = value;
        else if (field === 'data') dataLines.push(value);
        else if (field === 'id') id = value;
        else if (field === 'retry') retry = parseInt(value, 10);
      }
      if (retry && Number.isFinite(retry)) this._retry = retry;
      if (id != null) this._lastId = id;
      if (!dataLines.length) continue;
      this._fire(eventName, new MessageEvent(eventName, { data: dataLines.join('\n'), lastEventId: this._lastId }));
    }
  };

  OsEventSource.prototype.close = function () {
    this.readyState = OsEventSource.CLOSED;
  };

  try {
    Object.defineProperty(window, 'EventSource', { value: OsEventSource, writable: true, configurable: true });
  } catch (e) { /* ignore */ }

  /* ---------- beacons, popups, close ---------- */

  if (navigator.sendBeacon) {
    try {
      Object.defineProperty(navigator, 'sendBeacon', {
        value: function (url, data) {
          bodyToTransferable(data).then(function (packed) {
            post('beacon', { url: resolveUrl(url), body: packed.body }, packed.transfer);
          }).catch(function () {});
          return true;
        },
        writable: true,
        configurable: true
      });
    } catch (e) { /* ignore */ }
  }

  function stubWindow(url) {
    return {
      closed: false,
      url: url,
      location: { href: url, replace: function (u) { this.href = resolveUrl(u); } },
      focus: function () {},
      blur: function () {},
      postMessage: function () {},
      close: function () { this.closed = true; },
      document: { write: function () {}, writeln: function () {}, close: function () {} }
    };
  }

  try {
    Object.defineProperty(window, 'open', {
      value: function (url, target, features) {
        if (!url) return null;
        var absolute = resolveUrl(url);
        if (isNonFetchable(absolute)) return null;
        post('open', { url: absolute, target: target || '', features: features || '' });
        return stubWindow(absolute);
      },
      writable: true,
      configurable: true
    });
  } catch (e) { /* ignore */ }

  try {
    Object.defineProperty(window, 'close', {
      value: function () { post('close', {}); },
      writable: true,
      configurable: true
    });
  } catch (e) { /* ignore */ }

  /* ---------- frame busting ---------- */

  function spoofWindowProp(name, value) {
    try {
      Object.defineProperty(window, name, { get: function () { return value; }, configurable: true });
    } catch (e) { /* ignore */ }
  }
  spoofWindowProp('top', window);
  spoofWindowProp('parent', window);
  spoofWindowProp('frameElement', null);

  /* ---------- storage namespacing ---------- */

  var realLocal;
  var realSession;
  try { realLocal = window.localStorage; } catch (e) { realLocal = null; }
  try { realSession = window.sessionStorage; } catch (e) { realSession = null; }

  function makeStorage(real, label) {
    if (!real) {
      return {
        getItem: function () { return null; },
        setItem: function () {},
        removeItem: function () {},
        clear: function () {},
        key: function () { return null; },
        length: 0
      };
    }
    var prefix = MARK + label;
    var api = {
      getItem: function (key) { try { return real.getItem(prefix + key); } catch (e) { return null; } },
      setItem: function (key, value) { try { real.setItem(prefix + key, String(value)); } catch (e) { /* quota */ } },
      removeItem: function (key) { try { real.removeItem(prefix + key); } catch (e) { /* ignore */ } },
      clear: function () {
        try {
          var doomed = [];
          for (var i = 0; i < real.length; i++) {
            var key = real.key(i);
            if (key && key.indexOf(prefix) === 0) doomed.push(key);
          }
          doomed.forEach(function (key) { real.removeItem(key); });
        } catch (e) { /* ignore */ }
      },
      key: function (index) {
        try {
          var keys = [];
          for (var i = 0; i < real.length; i++) {
            var key = real.key(i);
            if (key && key.indexOf(prefix) === 0) keys.push(key.slice(prefix.length));
          }
          return keys[index] == null ? null : keys[index];
        } catch (e) { return null; }
      }
    };
    Object.defineProperty(api, 'length', {
      get: function () {
        try {
          var count = 0;
          for (var i = 0; i < real.length; i++) {
            var key = real.key(i);
            if (key && key.indexOf(prefix) === 0) count++;
          }
          return count;
        } catch (e) { return 0; }
      }
    });
    return new Proxy(api, {
      get: function (target, prop) {
        if (prop in target) return target[prop];
        if (typeof prop === 'string') return target.getItem(prop);
        return undefined;
      },
      set: function (target, prop, value) {
        if (prop in target) { target[prop] = value; return true; }
        target.setItem(prop, value);
        return true;
      },
      has: function (target, prop) {
        return (prop in target) || target.getItem(prop) != null;
      },
      deleteProperty: function (target, prop) {
        if (prop in target) return false;
        target.removeItem(prop);
        return true;
      },
      ownKeys: function (target) {
        var keys = [];
        for (var i = 0; i < target.length; i++) keys.push(target.key(i));
        return keys;
      },
      getOwnPropertyDescriptor: function (target, prop) {
        if (prop in target) return Object.getOwnPropertyDescriptor(target, prop);
        var value = target.getItem(prop);
        if (value == null) return undefined;
        return { value: value, writable: true, enumerable: true, configurable: true };
      }
    });
  }

  var localShim = makeStorage(realLocal, 'local:');
  var sessionShim = makeStorage(realSession, 'session:');

  try { Object.defineProperty(window, 'localStorage', { get: function () { return localShim; }, configurable: true }); } catch (e) { /* ignore */ }
  try { Object.defineProperty(window, 'sessionStorage', { get: function () { return sessionShim; }, configurable: true }); } catch (e) { /* ignore */ }

  /* ---------- cookies ---------- */

  var cookieJar = {};
  try { cookieJar = JSON.parse((realLocal && realLocal.getItem(MARK + 'cookies')) || '{}') || {}; } catch (e) { cookieJar = {}; }

  function persistCookies() {
    try { realLocal && realLocal.setItem(MARK + 'cookies', JSON.stringify(cookieJar)); } catch (e) { /* ignore */ }
  }

  function readCookies() {
    var now = Date.now();
    return Object.keys(cookieJar).filter(function (name) {
      var cookie = cookieJar[name];
      return cookie && (!cookie.expires || cookie.expires > now);
    }).map(function (name) {
      return name + '=' + cookieJar[name].value;
    }).join('; ');
  }

  function writeCookie(text) {
    var parts = String(text).split(';');
    var first = parts.shift() || '';
    var eq = first.indexOf('=');
    if (eq < 0) return;
    var name = first.slice(0, eq).trim();
    var value = first.slice(eq + 1).trim();
    if (!name) return;
    var cookie = { value: value };
    parts.forEach(function (part) {
      var index = part.indexOf('=');
      var key = (index < 0 ? part : part.slice(0, index)).trim().toLowerCase();
      var val = index < 0 ? '' : part.slice(index + 1).trim();
      if (key === 'max-age') {
        var seconds = parseInt(val, 10);
        if (seconds <= 0) { delete cookieJar[name]; return; }
        cookie.expires = Date.now() + seconds * 1000;
      } else if (key === 'expires') {
        var when = Date.parse(val);
        if (!Number.isNaN(when)) cookie.expires = when;
      }
    });
    if (cookie.expires && cookie.expires <= Date.now()) delete cookieJar[name];
    else if (!cookieJar[name] || cookieJar[name].value !== value) cookieJar[name] = cookie;
    persistCookies();
  }

  try {
    Object.defineProperty(document, 'cookie', {
      get: readCookies,
      set: writeCookie,
      configurable: true
    });
  } catch (e) { /* ignore */ }

  /* ---------- indexedDB namespacing ---------- */

  try {
    var realIDB = window.indexedDB;
    if (realIDB) {
      var idbProxy = new Proxy(realIDB, {
        get: function (target, prop) {
          if (prop === 'open') {
            return function (name, version) {
              return version === undefined ? target.open(MARK + name) : target.open(MARK + name, version);
            };
          }
          if (prop === 'deleteDatabase') {
            return function (name) { return target.deleteDatabase(MARK + name); };
          }
          var value = target[prop];
          return typeof value === 'function' ? value.bind(target) : value;
        }
      });
      Object.defineProperty(window, 'indexedDB', { get: function () { return idbProxy; }, configurable: true });
    }
  } catch (e) { /* ignore */ }

  /* ---------- WebRTC leak protection ---------- */

  if (FLAGS.blockWebRTC) {
    var deny = function () { throw new DOMException('WebRTC is disabled in this browser.', 'NotAllowedError'); };
    ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel'].forEach(function (name) {
      try { Object.defineProperty(window, name, { value: deny, writable: true, configurable: true }); } catch (e) { /* ignore */ }
    });
    var denyMedia = function () {
      return Promise.reject(new DOMException('Media capture is disabled in this browser.', 'NotAllowedError'));
    };
    if (navigator.mediaDevices) {
      try { Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: denyMedia, configurable: true }); } catch (e) { /* ignore */ }
      try { Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: denyMedia, configurable: true }); } catch (e) { /* ignore */ }
    }
    try { Object.defineProperty(navigator, 'getUserMedia', { value: denyMedia, configurable: true }); } catch (e) { /* ignore */ }
    try { Object.defineProperty(navigator, 'webkitGetUserMedia', { value: denyMedia, configurable: true }); } catch (e) { /* ignore */ }
  }

  /* ---------- history ---------- */

  var stateStack = [null];
  var stateIndex = 0;

  function pushHistory(kind, state, url) {
    if (kind === 'push') {
      stateStack = stateStack.slice(0, stateIndex + 1);
      stateStack.push(state);
      stateIndex++;
    } else {
      stateStack[stateIndex] = state;
    }
    if (url != null) {
      PAGE = resolveUrl(url);
      BASE = PAGE;
      post('nav', { url: PAGE, kind: 'history', replace: kind === 'replace' });
    }
    post('title', { title: document.title });
  }

  try {
    Object.defineProperty(History.prototype, 'pushState', {
      value: function (state, title, url) { pushHistory('push', state, url); },
      writable: true,
      configurable: true
    });
    Object.defineProperty(History.prototype, 'replaceState', {
      value: function (state, title, url) { pushHistory('replace', state, url); },
      writable: true,
      configurable: true
    });
    Object.defineProperty(History.prototype, 'state', {
      get: function () { return stateStack[stateIndex]; },
      configurable: true
    });
    Object.defineProperty(History.prototype, 'back', {
      value: function () { post('history', { dir: -1 }); },
      writable: true,
      configurable: true
    });
    Object.defineProperty(History.prototype, 'forward', {
      value: function () { post('history', { dir: 1 }); },
      writable: true,
      configurable: true
    });
    Object.defineProperty(History.prototype, 'go', {
      value: function (delta) { post('history', { dir: delta || 0 }); },
      writable: true,
      configurable: true
    });
  } catch (e) { /* ignore */ }

  /* ---------- location ---------- */

  function overrideLocation(method, handler) {
    try {
      Object.defineProperty(Location.prototype, method, {
        value: handler,
        writable: true,
        configurable: true
      });
    } catch (e) { /* ignore */ }
  }

  overrideLocation('assign', function (url) { navigate(url, false); });
  overrideLocation('replace', function (url) { navigate(url, true); });
  overrideLocation('reload', function () { post('reload', {}); });

  // href/hash are unforgeable own accessors, so they cannot be redefined.
  // Clicks and form submissions are intercepted instead; the UI also
  // watches for an escaped frame load and restores the proxied document.

  /* ---------- link clicks ---------- */

  function closestLink(node) {
    while (node && node !== document) {
      if (node.tagName === 'A' || node.tagName === 'AREA') return node;
      node = node.parentNode;
    }
    return null;
  }

  document.addEventListener('click', function (event) {
    if (event.defaultPrevented) return;
    var link = closestLink(event.target);
    if (!link) return;
    var raw = link.getAttribute('data-os-href');
    if (raw == null) raw = link.getAttribute('href');
    if (raw == null) return;
    if (/^javascript:/i.test(raw)) return;

    var absolute = resolveUrl(raw);
    if (!absolute) return;
    event.preventDefault();

    if (absolute.charAt(0) === '#') {
      try { location.hash = absolute; } catch (e) { /* ignore */ }
      PAGE = PAGE.split('#')[0] + absolute;
      post('nav', { url: PAGE, kind: 'hash' });
      return;
    }

    var target = String(link.getAttribute('target') || '').toLowerCase();
    if (link.hasAttribute('download')) {
      post('download', { url: absolute, filename: link.getAttribute('download') || '' });
      return;
    }
    var newTab = target === '_blank' || event.metaKey || event.ctrlKey || event.shiftKey || event.button === 1;
    if (target === '_top' || target === '_parent') newTab = false;
    if (newTab) post('open', { url: absolute, newTab: true });
    else navigate(absolute, false);
  }, true);

  /* ---------- forms ---------- */

  function submitForm(form, submitter) {
    var action = (submitter && submitter.getAttribute('data-os-formaction')) ||
      form.getAttribute('data-os-action') ||
      form.getAttribute('action') ||
      PAGE;
    var method = String((submitter && submitter.getAttribute('formmethod')) ||
      form.getAttribute('method') || 'GET').toUpperCase();
    var absolute = resolveUrl(action);
    var data;
    try { data = new FormData(form); } catch (e) { data = new FormData(); }
    if (submitter && submitter.name) data.append(submitter.name, submitter.value);

    if (method === 'GET' || method === 'HEAD') {
      var target;
      try { target = new URL(absolute); } catch (e) { target = new URL(PAGE); }
      target.search = '';
      data.forEach(function (value, key) { target.searchParams.append(key, value); });
      navigate(target.href, false);
      return;
    }

    var body = new URLSearchParams();
    data.forEach(function (value, key) {
      if (typeof value === 'string') body.append(key, value);
    });
    post('submit', {
      url: absolute,
      method: method,
      body: body.toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' }
    });
  }

  document.addEventListener('submit', function (event) {
    var form = event.target;
    if (!form || form.tagName !== 'FORM') return;
    event.preventDefault();
    submitForm(form, event.submitter || null);
  }, true);

  try {
    Object.defineProperty(HTMLFormElement.prototype, 'submit', {
      value: function () { submitForm(this, null); },
      writable: true,
      configurable: true
    });
  } catch (e) { /* ignore */ }

  /* ---------- attribute + property interception ---------- */

  function rewriteForElement(element, attr, value) {
    var tag = (element.tagName || '').toLowerCase();
    var absolute = resolveUrl(value);
    if (!absolute || isNonFetchable(absolute)) return false;

    if (attr === 'href' && (tag === 'a' || tag === 'area')) {
      element.setAttribute('data-os-href', absolute);
      element.setAttribute('href', absolute.charAt(0) === '#' ? absolute : '#');
      return true;
    }
    if (attr === 'href' && tag === 'link') {
      var rel = String(element.getAttribute('rel') || '').toLowerCase();
      if (rel.includes('stylesheet')) {
        call('sheet', { url: absolute }).then(function (reply) {
          element.setAttribute('href', reply.blobUrl || absolute);
        }).catch(function () { element.setAttribute('href', absolute); });
      } else {
        call('asset', { url: absolute, dest: 'image' }).then(function (reply) {
          element.setAttribute('href', reply.blobUrl || absolute);
        }).catch(function () { element.setAttribute('href', absolute); });
      }
      return true;
    }
    if (attr === 'src' && tag === 'img') {
      element.setAttribute('data-os-src', absolute);
      element.setAttribute('src', GIF);
      element.__os_hydrated = false;
      hydrateElement(element);
      return true;
    }
    if (attr === 'srcset' && (tag === 'img' || tag === 'source')) {
      element.setAttribute('data-os-srcset', resolveSrcset(value));
      element.__os_hydrated = false;
      hydrateElement(element);
      return true;
    }
    if (attr === 'src' && tag === 'script') {
      call('asset', { url: absolute, dest: 'script' }).then(function (reply) {
        element.setAttribute('src', reply.blobUrl || absolute);
      }).catch(function () { element.setAttribute('src', absolute); });
      return true;
    }
    if (attr === 'src' && tag === 'iframe') {
      call('frame', { url: absolute, depth: DEPTH }).then(function (reply) {
        element.setAttribute('src', reply.blobUrl || 'about:blank');
      }).catch(function () { element.setAttribute('src', 'about:blank'); });
      return true;
    }
    if (attr === 'src' && (tag === 'video' || tag === 'audio' || tag === 'source' || tag === 'track')) {
      element.setAttribute('data-os-media', absolute);
      element.setAttribute('src', absolute);
      return false;
    }
    if (attr === 'poster' && tag === 'video') {
      element.setAttribute('data-os-poster', absolute);
      element.setAttribute('poster', GIF);
      element.__os_hydrated = false;
      hydrateElement(element);
      return true;
    }
    if (attr === 'src' && tag === 'embed') {
      element.setAttribute('data-os-src', absolute);
      element.__os_hydrated = false;
      hydrateElement(element);
      return true;
    }
    if (attr === 'data' && tag === 'object') {
      element.setAttribute('data-os-src', absolute);
      element.__os_hydrated = false;
      hydrateElement(element);
      return true;
    }
    if (attr === 'action' && tag === 'form') {
      element.setAttribute('data-os-action', absolute);
      element.setAttribute('action', '#');
      return true;
    }
    return false;
  }

  var realSetAttribute = Element.prototype.setAttribute;

  try {
    Object.defineProperty(Element.prototype, 'setAttribute', {
      value: function (name, value) {
        var attr = String(name).toLowerCase();
        if (value != null && !attr.startsWith('data-os-') && !attr.startsWith('aria-')) {
          if (rewriteForElement(this, attr, value)) return undefined;
        }
        return realSetAttribute.call(this, name, value);
      },
      writable: true,
      configurable: true
    });
  } catch (e) { /* ignore */ }

  function overrideProperty(proto, prop, handler) {
    if (!proto) return;
    var descriptor = Object.getOwnPropertyDescriptor(proto, prop);
    if (!descriptor || !descriptor.set) return;
    try {
      Object.defineProperty(proto, prop, {
        get: function () { return descriptor.get.call(this); },
        set: function (value) { handler.call(this, value, descriptor.set); },
        configurable: true,
        enumerable: descriptor.enumerable
      });
    } catch (e) { /* ignore */ }
  }

  overrideProperty(HTMLImageElement.prototype, 'src', function (value, set) {
    var absolute = resolveUrl(value);
    if (isNonFetchable(absolute)) { set.call(this, value); return; }
    this.setAttribute('data-os-src', absolute);
    set.call(this, GIF);
    this.__os_hydrated = false;
    hydrateElement(this);
  });
  overrideProperty(HTMLImageElement.prototype, 'srcset', function (value, set) {
    if (value == null) { set.call(this, value); return; }
    this.setAttribute('data-os-srcset', resolveSrcset(value));
    this.__os_hydrated = false;
    hydrateElement(this);
  });
  overrideProperty(HTMLScriptElement.prototype, 'src', function (value, set) {
    var absolute = resolveUrl(value);
    if (isNonFetchable(absolute)) { set.call(this, value); return; }
    var self = this;
    call('asset', { url: absolute, dest: 'script' }).then(function (reply) {
      set.call(self, reply.blobUrl || absolute);
    }).catch(function () { set.call(self, absolute); });
  });
  overrideProperty(HTMLIFrameElement.prototype, 'src', function (value, set) {
    var absolute = resolveUrl(value);
    if (isNonFetchable(absolute)) { set.call(this, value); return; }
    var self = this;
    call('frame', { url: absolute, depth: DEPTH }).then(function (reply) {
      set.call(self, reply.blobUrl || 'about:blank');
    }).catch(function () { set.call(self, 'about:blank'); });
  });
  overrideProperty(HTMLLinkElement.prototype, 'href', function (value, set) {
    var absolute = resolveUrl(value);
    if (isNonFetchable(absolute)) { set.call(this, value); return; }
    var self = this;
    var rel = String(this.getAttribute('rel') || '').toLowerCase();
    var request = rel.includes('stylesheet') ? call('sheet', { url: absolute }) : call('asset', { url: absolute, dest: 'image' });
    request.then(function (reply) { set.call(self, reply.blobUrl || absolute); })
      .catch(function () { set.call(self, absolute); });
  });
  overrideProperty(HTMLSourceElement.prototype, 'src', function (value, set) {
    var absolute = resolveUrl(value);
    if (isNonFetchable(absolute)) { set.call(this, value); return; }
    this.setAttribute('data-os-media', absolute);
    set.call(this, absolute);
  });
  overrideProperty(HTMLMediaElement.prototype, 'src', function (value, set) {
    var absolute = resolveUrl(value);
    if (isNonFetchable(absolute)) { set.call(this, value); return; }
    this.setAttribute('data-os-media', absolute);
    set.call(this, absolute);
  });
  overrideProperty(HTMLVideoElement.prototype, 'poster', function (value, set) {
    var absolute = resolveUrl(value);
    if (isNonFetchable(absolute)) { set.call(this, value); return; }
    this.setAttribute('data-os-poster', absolute);
    set.call(this, GIF);
    this.__os_hydrated = false;
    hydrateElement(this);
  });
  overrideProperty(HTMLObjectElement.prototype, 'data', function (value, set) {
    var absolute = resolveUrl(value);
    if (isNonFetchable(absolute)) { set.call(this, value); return; }
    this.setAttribute('data-os-src', absolute);
    this.__os_hydrated = false;
    hydrateElement(this);
  });
  overrideProperty(HTMLEmbedElement.prototype, 'src', function (value, set) {
    var absolute = resolveUrl(value);
    if (isNonFetchable(absolute)) { set.call(this, value); return; }
    this.setAttribute('data-os-src', absolute);
    this.__os_hydrated = false;
    hydrateElement(this);
  });

  // Anchors expose the real destination through the href getter while the
  // DOM keeps a harmless fragment so a stray native navigation cannot fire.
  try {
    var anchorDescriptor = Object.getOwnPropertyDescriptor(HTMLAnchorElement.prototype, 'href');
    if (anchorDescriptor && anchorDescriptor.set) {
      Object.defineProperty(HTMLAnchorElement.prototype, 'href', {
        get: function () {
          var real = this.getAttribute('data-os-href');
          return real != null ? resolveUrl(real) : anchorDescriptor.get.call(this);
        },
        set: function (value) {
          var absolute = resolveUrl(value);
          if (isNonFetchable(absolute)) { anchorDescriptor.set.call(this, value); return; }
          this.setAttribute('data-os-href', absolute);
          anchorDescriptor.set.call(this, absolute.charAt(0) === '#' ? absolute : '#');
        },
        configurable: true,
        enumerable: anchorDescriptor.enumerable
      });
    }
  } catch (e) { /* ignore */ }

  /* ---------- lazy asset hydration ---------- */

  function hydrateElement(element) {
    if (!element || element.nodeType !== 1 || element.__os_hydrated) return;
    var frame = element.getAttribute('data-os-frame');
    var src = element.getAttribute('data-os-src');
    var srcset = element.getAttribute('data-os-srcset');
    var poster = element.getAttribute('data-os-poster');
    var media = element.getAttribute('data-os-media');
    if (!frame && !src && !srcset && !poster && !media) return;

    element.__os_hydrated = true;
    var tag = (element.tagName || '').toLowerCase();

    if (frame) {
      element.removeAttribute('data-os-frame');
      call('frame', { url: frame, depth: DEPTH }).then(function (reply) {
        element.setAttribute('src', reply.blobUrl || 'about:blank');
      }).catch(function () { element.setAttribute('src', 'about:blank'); });
      return;
    }

    if (srcset) {
      var candidates = String(srcset).split(',').map(function (part) {
        var trimmed = part.trim();
        if (!trimmed) return null;
        var space = trimmed.search(/\s/);
        return {
          url: space < 0 ? trimmed : trimmed.slice(0, space),
          descriptor: space < 0 ? '' : trimmed.slice(space)
        };
      }).filter(Boolean);

      Promise.all(candidates.map(function (candidate) {
        return call('asset', { url: candidate.url, dest: 'image' }).then(function (reply) {
          return { url: reply.blobUrl || candidate.url, descriptor: candidate.descriptor };
        }).catch(function () {
          return { url: candidate.url, descriptor: candidate.descriptor };
        });
      })).then(function (results) {
        // Bypass the attribute hook so the browser sees the hydrated blob
        // candidates; data-os-srcset keeps the original set for rehydration.
        realSetAttribute.call(element, 'srcset', results.map(function (item) {
          return item.url + item.descriptor;
        }).join(', '));
      });
    }

    if (src) {
      if (tag === 'img' || (tag === 'input' && String(element.type).toLowerCase() === 'image')) {
        element.setAttribute('src', GIF);
        call('asset', { url: src, dest: 'image' }).then(function (reply) {
          element.setAttribute('src', reply.blobUrl || src);
        }).catch(function () { element.setAttribute('src', src); });
      } else if (tag === 'object') {
        call('asset', { url: src, dest: 'empty' }).then(function (reply) {
          element.setAttribute('data', reply.blobUrl || src);
        }).catch(function () { element.setAttribute('data', src); });
      } else {
        call('asset', { url: src, dest: 'empty' }).then(function (reply) {
          element.setAttribute('src', reply.blobUrl || src);
        }).catch(function () { element.setAttribute('src', src); });
      }
    }

    if (poster) {
      call('asset', { url: poster, dest: 'image' }).then(function (reply) {
        element.setAttribute('poster', reply.blobUrl || poster);
      }).catch(function () { element.setAttribute('poster', poster); });
    }

    if (media && FLAGS.proxyMedia) {
      call('asset', { url: media, dest: 'media' }).then(function (reply) {
        element.setAttribute('src', reply.blobUrl || media);
      }).catch(function () { element.setAttribute('src', media); });
    }
  }

  function hydrateTree(root) {
    if (!root || root.nodeType !== 1) return;
    if (root.matches && root.matches('[data-os-src],[data-os-srcset],[data-os-poster],[data-os-frame],[data-os-media]')) {
      hydrateElement(root);
    }
    if (root.querySelectorAll) {
      var nodes = root.querySelectorAll('[data-os-src],[data-os-srcset],[data-os-poster],[data-os-frame],[data-os-media]');
      for (var i = 0; i < nodes.length; i++) hydrateElement(nodes[i]);
    }
  }

  var observer = null;
  if ('IntersectionObserver' in window) {
    observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        observer.unobserve(entry.target);
        hydrateElement(entry.target);
      });
    }, { rootMargin: '900px 0px' });
  }

  function watchImages(root) {
    if (!root) return;
    var images = root.querySelectorAll ? root.querySelectorAll('img[data-os-src]:not([data-os-hydrated])') : [];
    for (var i = 0; i < images.length; i++) {
      if (observer) observer.observe(images[i]);
      else hydrateElement(images[i]);
    }
  }

  var treeObserver = new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i++) {
      var added = records[i].addedNodes;
      for (var j = 0; j < added.length; j++) {
        if (added[j].nodeType !== 1) continue;
        hydrateTree(added[j]);
        watchImages(added[j]);
      }
    }
  });

  try {
    treeObserver.observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) { /* ignore */ }

  function hydrateAll() {
    hydrateTree(document.documentElement);
    var images = document.querySelectorAll('img[data-os-src]');
    for (var i = 0; i < images.length; i++) {
      if (observer) observer.observe(images[i]);
      else hydrateElement(images[i]);
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', hydrateAll, { once: true });
  } else {
    hydrateAll();
  }
  window.addEventListener('load', function () {
    hydrateTree(document.documentElement);
    // Anything still waiting (below the fold, no observer support) is loaded
    // now so the page never stays blank.
    var nodes = document.querySelectorAll('[data-os-src],[data-os-poster]');
    for (var i = 0; i < nodes.length; i++) hydrateElement(nodes[i]);
  }, { once: true });

  /* ---------- meta refresh ---------- */

  function armMetaRefresh() {
    var refresh = document.querySelector('meta[data-os-refresh]');
    if (!refresh || refresh.__os_armed) return;
    refresh.__os_armed = true;
    var spec = String(refresh.getAttribute('data-os-refresh') || '').split('|');
    var seconds = parseFloat(spec[0]);
    var target = spec.slice(1).join('|');
    if (target && Number.isFinite(seconds)) {
      setTimeout(function () { navigate(target, true); }, Math.max(0, seconds * 1000));
    }
  }
  armMetaRefresh();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', armMetaRefresh, { once: true });
  }

  /* ---------- title + favicon ---------- */

  var lastTitle = document.title;
  var lastIcon = '';

  function iconHref() {
    var link = document.querySelector('link[rel~="icon"]') || document.querySelector('link[rel="shortcut icon"]');
    return link ? link.getAttribute('href') : '';
  }

  try {
    var headObserver = new MutationObserver(function () {
      if (document.title !== lastTitle) {
        lastTitle = document.title;
        post('title', { title: lastTitle });
      }
      var icon = iconHref();
      if (icon && icon !== lastIcon) {
        lastIcon = icon;
        post('favicon', { href: icon });
      }
    });
    headObserver.observe(document.head || document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['href', 'rel']
    });
  } catch (e) { /* ignore */ }

  /* ---------- misc ---------- */

  try {
    Object.defineProperty(document, 'referrer', { get: function () { return ''; }, configurable: true });
  } catch (e) { /* ignore */ }

  window.__os = {
    url: PAGE,
    base: BASE,
    site: SITE,
    resolve: resolveUrl,
    navigate: navigate,
    fetch: osFetch,
    post: post
  };

  post('boot', { url: PAGE, title: document.title, depth: DEPTH });
})();
