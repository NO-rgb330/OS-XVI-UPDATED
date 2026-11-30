/* Demo-page self test. Everything here runs inside the proxied document,
   so it exercises the injected runtime rather than the relay itself. */
(function () {
  'use strict';

  var logEl = document.getElementById('log');
  var summaryEl = document.getElementById('summary');
  var dynamicEl = document.getElementById('dynamic');
  var results = [];
  var started = 0;

  function record(name, ok, detail) {
    results.push({ name: name, ok: !!ok, detail: detail || '' });
    logEl.textContent += (ok ? 'PASS  ' : 'FAIL  ') + name +
      (detail ? '  — ' + detail : '') + '\n';
    logEl.scrollTop = logEl.scrollHeight;
  }

  function finish() {
    var passed = results.filter(function (r) { return r.ok; }).length;
    var failed = results.length - passed;
    summaryEl.textContent = passed + ' passed, ' + failed + ' failed, ' +
      (Date.now() - started) + 'ms';
    summaryEl.className = failed ? 'fail' : 'pass';
  }

  function later(fn, ms) {
    return new Promise(function (resolve) {
      setTimeout(function () { resolve(fn()); }, ms || 0);
    });
  }

  function waitFor(fn, ms) {
    var end = Date.now() + (ms || 3000);
    return new Promise(function (resolve) {
      (function poll() {
        var value = false;
        try { value = fn(); } catch (e) { value = false; }
        if (value || Date.now() >= end) { resolve(!!value); return; }
        setTimeout(poll, 50);
      })();
    });
  }

  async function checkStatic() {
    var img = document.getElementById('static-img');
    await waitFor(function () {
      return img && img.complete && img.naturalWidth === 64 &&
        !!img.getAttribute('srcset') &&
        String(img.getAttribute('srcset')).indexOf('blob:') === 0;
    }, 6000);
    record('static img', !!(img && img.complete && img.naturalWidth === 64),
      img ? (img.currentSrc || img.src).slice(0, 80) : 'missing');
    record('static srcset', !!(img && img.getAttribute('srcset') &&
      String(img.getAttribute('srcset')).indexOf('blob:') === 0),
      img ? String(img.getAttribute('srcset')).slice(0, 100) : 'missing');

    await waitFor(function () {
      var heading = document.querySelector('h1');
      return heading && /Georgia/i.test(getComputedStyle(heading).fontFamily);
    }, 4000);
    var h1 = document.querySelector('h1');
    var family = h1 ? getComputedStyle(h1).fontFamily : '';
    record('CSS @import', /Georgia/i.test(family), family);

    var inline = document.querySelector('.inline-bg');
    var bg = inline ? getComputedStyle(inline).backgroundImage : '';
    record('inline style url()', /^url\(/.test(bg), bg.slice(0, 80));

    var firstLink = document.querySelector('.links a');
    record('base href resolution', !!firstLink &&
      firstLink.href === 'http://127.0.0.1:8787/demo/frame.html',
      firstLink ? firstLink.href : 'missing');

    // window.top is unforgeable in a same-origin iframe, so the shell
    // cancels scripted top-level navigation through the Navigation API
    // instead. parent and frameElement are spoofed successfully.
    record('parent === self', window.parent === window.self);
    record('frameElement hidden', window.frameElement === null);
  }

  function testStorage() {
    try {
      localStorage.setItem('demo-key', 'demo-value');
      record('localStorage', localStorage.getItem('demo-key') === 'demo-value');
      localStorage.removeItem('demo-key');
    } catch (err) {
      record('localStorage', false, String(err.message || err));
    }
    try {
      sessionStorage.setItem('demo-session', 'yes');
      record('sessionStorage', sessionStorage.getItem('demo-session') === 'yes');
    } catch (err) {
      record('sessionStorage', false, String(err.message || err));
    }
    try {
      document.cookie = 'demo=chocolate; path=/';
      record('cookies', document.cookie.indexOf('demo=chocolate') >= 0,
        document.cookie.slice(0, 60));
    } catch (err) {
      record('cookies', false, String(err.message || err));
    }
  }

  function testIndexedDb() {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        record('indexedDB', false, 'timeout');
        resolve();
      }, 4000);

      try {
        var request = indexedDB.open('demo-db', 1);
        request.onupgradeneeded = function () {
          if (!request.result.objectStoreNames.contains('kv')) {
            request.result.createObjectStore('kv');
          }
        };
        request.onerror = function () {
          if (done) return;
          done = true;
          clearTimeout(timer);
          record('indexedDB', false, 'open failed');
          resolve();
        };
        request.onsuccess = function () {
          var db = request.result;
          var tx = db.transaction('kv', 'readwrite');
          tx.objectStore('kv').put('value', 'key');
          tx.oncomplete = function () {
            var read = db.transaction('kv', 'readonly').objectStore('kv').get('key');
            read.onsuccess = function () {
              if (done) return;
              done = true;
              clearTimeout(timer);
              record('indexedDB', read.result === 'value', String(read.result));
              db.close();
              resolve();
            };
          };
        };
      } catch (err) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        record('indexedDB', false, String(err.message || err));
        resolve();
      }
    });
  }

  function testFetch() {
    return fetch('api', { headers: { accept: 'application/json' } })
      .then(function (response) {
        record('fetch GET status', response.ok, String(response.status));
        return response.json();
      })
      .then(function (json) {
        record('fetch GET body', !!(json && json.ok && json.items && json.items.length === 3),
          JSON.stringify(json).slice(0, 80));
      })
      .catch(function (err) {
        record('fetch GET', false, String(err.message || err));
      });
  }

  function testFetchPost() {
    var body = new URLSearchParams();
    body.set('q', 'hello post');
    return fetch('echo', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    })
      .then(function (response) { return response.text(); })
      .then(function (text) {
        record('fetch POST', text.indexOf('hello post') >= 0 || text.indexOf('hello+post') >= 0,
          text.slice(0, 60));
      })
      .catch(function (err) {
        record('fetch POST', false, String(err.message || err));
      });
  }

  function testXhr() {
    return new Promise(function (resolve) {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', 'api');
      xhr.onload = function () {
        var ok = false;
        try { ok = JSON.parse(xhr.responseText).ok === true; } catch (e) { ok = false; }
        record('XMLHttpRequest', ok, 'status ' + xhr.status);
        resolve();
      };
      xhr.onerror = function () {
        record('XMLHttpRequest', false, 'network error');
        resolve();
      };
      xhr.timeout = 5000;
      xhr.ontimeout = function () {
        record('XMLHttpRequest', false, 'timeout');
        resolve();
      };
      xhr.send();
    });
  }

  function testDynamicImage() {
    return new Promise(function (resolve) {
      var img = document.createElement('img');
      img.width = 48;
      img.height = 48;
      img.alt = 'dynamic';
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        record('dynamic img', false, 'timeout');
        resolve();
      }, 6000);
      function check() {
        if (done) return;
        var src = img.currentSrc || img.src || '';
        if (src.indexOf('blob:') === 0 && img.naturalWidth === 64) {
          done = true;
          clearTimeout(timer);
          clearInterval(poll);
          record('dynamic img', true, src.slice(0, 80));
          resolve();
        }
      }
      var poll = setInterval(check, 100);
      img.onload = check;
      img.onerror = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearInterval(poll);
        record('dynamic img', false, 'error');
        resolve();
      };
      img.src = 'pixel2.png';
      dynamicEl.appendChild(img);
    });
  }

  function testDynamicFrame() {
    return new Promise(function (resolve) {
      var frame = document.createElement('iframe');
      frame.width = 260;
      frame.height = 80;
      frame.title = 'dynamic frame';
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        record('dynamic iframe', false, 'timeout');
        resolve();
      }, 6000);
      frame.onload = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        record('dynamic iframe', true, frame.src.slice(0, 48));
        resolve();
      };
      frame.src = 'frame.html';
      dynamicEl.appendChild(frame);
    });
  }

  function testDynamicSheet() {
    return new Promise(function (resolve) {
      var link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = 'theme.css';
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        record('dynamic stylesheet', false, 'timeout');
        resolve();
      }, 5000);
      link.onload = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        record('dynamic stylesheet', true, link.href.slice(0, 48));
        resolve();
      };
      link.onerror = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        record('dynamic stylesheet', false, 'error');
        resolve();
      };
      document.head.appendChild(link);
    });
  }

  function testWebSocket() {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        record('WebSocket', false, 'timeout');
        resolve();
      }, 6000);
      var socket;
      try {
        socket = new WebSocket('ws://127.0.0.1:8787/ws-echo');
      } catch (err) {
        clearTimeout(timer);
        record('WebSocket', false, String(err.message || err));
        resolve();
        return;
      }
      socket.onopen = function () { socket.send('ping'); };
      socket.onmessage = function (event) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        record('WebSocket', event.data === 'ping', String(event.data).slice(0, 40));
        try { socket.close(); } catch (e) { /* ignore */ }
        resolve();
      };
      socket.onerror = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        record('WebSocket', false, 'error');
        resolve();
      };
    });
  }

  function testHistory() {
    try {
      history.pushState({ step: 1 }, '', '?history=1');
      record('history.pushState', history.state && history.state.step === 1,
        JSON.stringify(history.state));
      history.replaceState({ step: 2 }, '', '?history=2');
      record('history.replaceState', history.state && history.state.step === 2,
        JSON.stringify(history.state));
    } catch (err) {
      record('history', false, String(err.message || err));
    }
  }

  function testSendBeacon() {
    try {
      var ok = navigator.sendBeacon('api', 'beacon=1');
      record('sendBeacon', ok === true);
    } catch (err) {
      record('sendBeacon', false, String(err.message || err));
    }
  }

  async function run() {
    logEl.textContent = '';
    results = [];
    started = Date.now();
    summaryEl.textContent = 'Running…';
    summaryEl.className = '';
    dynamicEl.textContent = '';

    await checkStatic();
    testStorage();
    testHistory();
    testSendBeacon();
    await testFetch();
    await testFetchPost();
    await testXhr();
    await testIndexedDb();
    await testDynamicImage();
    await testDynamicFrame();
    await testDynamicSheet();
    await testWebSocket();
    finish();
  }

  document.getElementById('run-tests').addEventListener('click', function () {
    run();
  });
  document.getElementById('clear-log').addEventListener('click', function () {
    logEl.textContent = '';
  });

  run();
})();
