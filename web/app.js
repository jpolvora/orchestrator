'use strict';
/* Minimal orchestrator dashboard SPA (no build step, no dependencies).
 * Routes (hash-based): `#/` dashboard, `#/projects/:id` detail,
 * `#/runs/:dispatchId` run view. Live tail via `/ws`, 5s polling fallback.
 */
(function () {
  var app = document.getElementById('app');
  var banner = document.getElementById('ws-banner');
  var ws = null;
  var wsReconnects = 0;
  var wsWanted = false;
  var lastEventAt = 0;
  var timers = [];
  var viewState = { name: '', runId: null, dispatchId: null, status: '' };

  function clearTimers() {
    timers.forEach(clearInterval);
    timers.forEach(clearTimeout);
    timers = [];
  }

  function closeWs() {
    wsWanted = false;
    if (ws) {
      try { ws.close(); } catch (e) { /* already closed */ }
      ws = null;
    }
  }

  function showBanner(text) {
    banner.textContent = text;
    banner.classList.remove('hidden');
  }

  function hideBanner() {
    banner.classList.add('hidden');
    banner.textContent = '';
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function renderInline(text) {
    var out = escapeHtml(text);
    out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return out;
  }

  /* Tiny markdown preview: fences, headings, bullets, paragraphs + inline. */
  function renderMarkdown(src) {
    var lines = String(src || '').split('\n');
    var html = '';
    var inFence = false;
    var fenceBuf = [];
    var para = [];
    function flushPara() {
      if (para.length) {
        html += '<p>' + renderInline(para.join('\n')) + '</p>';
        para = [];
      }
    }
    lines.forEach(function (line) {
      if (/^```/.test(line)) {
        if (inFence) {
          html += '<pre><code>' + escapeHtml(fenceBuf.join('\n')) + '</code></pre>';
          fenceBuf = [];
          inFence = false;
        } else {
          flushPara();
          inFence = true;
        }
        return;
      }
      if (inFence) {
        fenceBuf.push(line);
        return;
      }
      var heading = /^(#{1,3})\s+(.*)$/.exec(line);
      if (heading) {
        flushPara();
        var level = heading[1].length;
        html += '<h' + level + '>' + renderInline(heading[2]) + '</h' + level + '>';
        return;
      }
      var bullet = /^\s*[-*]\s+(.*)$/.exec(line);
      if (bullet) {
        flushPara();
        html += '<ul><li>' + renderInline(bullet[1]) + '</li></ul>';
        return;
      }
      if (!line.trim()) {
        flushPara();
        return;
      }
      para.push(line);
    });
    flushPara();
    if (inFence) {
      html += '<pre><code>' + escapeHtml(fenceBuf.join('\n')) + '</code></pre>';
    }
    return html || '<p class="muted">Nothing to preview.</p>';
  }

  function api(method, path, body) {
    var options = { method: method, credentials: 'same-origin', headers: {} };
    if (body !== undefined) {
      options.headers['content-type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    return fetch(path, options).then(function (response) {
      if (response.status === 204) return { status: 204, body: null };
      return response.text().then(function (text) {
        var parsed = null;
        try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = null; }
        return { status: response.status, body: parsed };
      });
    });
  }

  function onlineCount(workers) {
    var cutoff = Date.now() - 60000;
    return workers.filter(function (w) {
      return w.status === 'approved' && w.lastHeartbeat && Date.parse(w.lastHeartbeat) >= cutoff;
    }).length;
  }

  function go(hash) {
    if (location.hash === hash) {
      route();
    } else {
      location.hash = hash;
    }
  }

  /* ---------- login ---------- */

  function renderLogin(next) {
    closeWs();
    clearTimers();
    viewState.name = 'login';
    app.innerHTML =
      '<h1>Sign in</h1>' +
      '<form id="login-form"><label>Maintainer password ' +
      '<input id="login-password" type="password" autocomplete="current-password" /></label> ' +
      '<button type="submit">Sign in</button></form>' +
      '<p id="login-error" class="error" role="alert"></p>';
    document.getElementById('login-form').addEventListener('submit', function (event) {
      event.preventDefault();
      var password = document.getElementById('login-password').value;
      api('POST', '/api/v1/auth/login', { password }).then(function (result) {
        if (result.status === 200) {
          go(next || '#/');
        } else {
          document.getElementById('login-error').textContent =
            (result.body && result.body.message) || 'Sign in failed.';
        }
      }).catch(function (err) {
        document.getElementById('login-error').textContent = String(err && err.message || err);
      });
    });
  }

  function ensureSession() {
    return api('GET', '/api/v1/auth/session').then(function (result) {
      return result.status === 200;
    }).catch(function () { return true; });
  }

  /* ---------- dashboard (AC1, AC2) ---------- */

  function renderDashboard() {
    closeWs();
    clearTimers();
    viewState.name = 'dashboard';
    app.innerHTML = '<h1>Dashboard</h1><p class="muted">Loading…</p>';
    Promise.all([
      api('GET', '/api/v1/projects'),
      api('GET', '/api/v1/workers'),
      api('GET', '/api/v1/runs?limit=10')
    ]).then(function (results) {
      if (viewState.name !== 'dashboard') return;
      var projectsRes = results[0];
      var workersRes = results[1];
      var runsRes = results[2];
      if (projectsRes.status === 401 || workersRes.status === 401) {
        renderLogin('#/');
        return;
      }
      var projects = projectsRes.body || [];
      var workers = workersRes.body || [];
      var runs = runsRes.body || [];
      var online = onlineCount(workers);
      var html = '<h1>Dashboard</h1>';
      html += '<section class="card"><h2>Workers online: ' + online +
        ' <span class="muted">(' + workers.length + ' total)</span></h2></section>';
      html += '<section class="card"><h2>Projects</h2>' +
        '<form id="project-form" class="row"><input id="project-name" type="text" ' +
        'placeholder="New project name" required /> <button type="submit">Create</button></form>' +
        '<p id="project-error" class="error" role="alert"></p>' +
        '<ul id="project-list" class="list">' +
        projects.map(function (p) {
          return '<li><a href="#/projects/' + encodeURIComponent(p.id) + '">' +
            escapeHtml(p.name) + '</a></li>';
        }).join('') + '</ul></section>';
      html += '<section class="card"><h2>Recent runs</h2>';
      if (!runs.length) {
        html += '<p class="muted">No runs yet.</p>';
      } else {
        html += '<ul class="list">' + runs.map(function (r) {
          return '<li><a href="#/runs/' + encodeURIComponent(r.dispatchId) + '">' +
            escapeHtml(r.id.slice(0, 8)) + '</a> ' +
            '<span class="muted">' + escapeHtml(r.status) + ' · ' +
            escapeHtml(r.taskId.slice(0, 8)) + '</span></li>';
        }).join('') + '</ul>';
      }
      html += '</section>';
      app.innerHTML = html;
      var list = document.getElementById('project-list');
      document.getElementById('project-form').addEventListener('submit', function (event) {
        event.preventDefault();
        var input = document.getElementById('project-name');
        var name = input.value.trim();
        if (!name) return;
        api('POST', '/api/v1/projects', { name: name }).then(function (result) {
          if (result.status === 201 && result.body) {
            // AC2: show the new project without a reload.
            var li = document.createElement('li');
            var link = document.createElement('a');
            link.href = '#/projects/' + encodeURIComponent(result.body.id);
            link.textContent = result.body.name;
            li.appendChild(link);
            list.appendChild(li);
            input.value = '';
            document.getElementById('project-error').textContent = '';
          } else {
            document.getElementById('project-error').textContent =
              (result.body && result.body.message) || 'Could not create project.';
          }
        });
      });
    });
  }

  /* ---------- project detail (AC3, AC4) ---------- */

  function taskItemHtml(task) {
    return '<li data-task-id="' + escapeHtml(task.id) + '">' +
      '<div class="row"><strong>' + escapeHtml(task.title) + '</strong> ' +
      '<span class="muted">' + escapeHtml(task.status) + '</span> ' +
      '<button data-action="edit">Edit</button> ' +
      '<button data-action="dispatch">Dispatch</button> ' +
      '<button data-action="delete">Delete</button></div>' +
      '<div class="task-form"></div>' +
      '<div class="preview">' + renderMarkdown(task.specMarkdown) + '</div>' +
      '<p class="error task-error" role="alert"></p></li>';
  }

  function editFormHtml(task) {
    return '<div class="grid2"><div><label>Title ' +
      '<input class="edit-title" type="text" value="' + escapeHtml(task.title) + '" /></label>' +
      '<label>Spec markdown <textarea class="edit-spec">' + escapeHtml(task.specMarkdown) +
      '</textarea></label><div class="row"><button data-action="save">Save</button> ' +
      '<button data-action="cancel-edit">Cancel</button></div></div>' +
      '<div><span class="muted">Preview</span><div class="preview edit-preview">' +
      renderMarkdown(task.specMarkdown) + '</div></div></div>';
  }

  function renderProject(projectId) {
    closeWs();
    clearTimers();
    viewState.name = 'project';
    app.innerHTML = '<p class="muted">Loading…</p>';
    Promise.all([
      api('GET', '/api/v1/projects/' + encodeURIComponent(projectId)),
      api('GET', '/api/v1/projects/' + encodeURIComponent(projectId) + '/tasks')
    ]).then(function (results) {
      if (viewState.name !== 'project') return;
      var projectRes = results[0];
      var tasksRes = results[1];
      if (projectRes.status === 401 || tasksRes.status === 401) {
        renderLogin('#/projects/' + encodeURIComponent(projectId));
        return;
      }
      if (projectRes.status !== 200) {
        app.innerHTML = '<p class="error">Project not found.</p><p><a href="#/">Back</a></p>';
        return;
      }
      var project = projectRes.body;
      var tasks = tasksRes.body || [];
      var html = '<p><a href="#/">← Dashboard</a></p><h1>' + escapeHtml(project.name) + '</h1>';
      html += '<section class="card"><h2>New task</h2>' +
        '<form id="task-form"><label>Title <input id="task-title" type="text" required /></label>' +
        '<label>Spec markdown <textarea id="task-spec"></textarea></label>' +
        '<div class="preview" id="task-preview"></div>' +
        '<p><button type="submit">Create task</button></p></form>' +
        '<p id="task-error" class="error" role="alert"></p></section>';
      html += '<section class="card"><h2>Backlog</h2><ul id="task-list" class="list">' +
        tasks.map(taskItemHtml).join('') + '</ul></section>';
      app.innerHTML = html;

      var specInput = document.getElementById('task-spec');
      var preview = document.getElementById('task-preview');
      preview.innerHTML = renderMarkdown('');
      specInput.addEventListener('input', function () {
        preview.innerHTML = renderMarkdown(specInput.value);
      });

      document.getElementById('task-form').addEventListener('submit', function (event) {
        event.preventDefault();
        var title = document.getElementById('task-title').value.trim();
        if (!title) return;
        api('POST', '/api/v1/projects/' + encodeURIComponent(projectId) + '/tasks', {
          title: title, specMarkdown: specInput.value
        }).then(function (result) {
          if (result.status === 201 && result.body) {
            var li = document.createElement('li');
            li.setAttribute('data-task-id', result.body.id);
            li.innerHTML = taskItemHtml(result.body).replace(/^<li[^>]*>|<\/li>$/g, '');
            document.getElementById('task-list').appendChild(li);
            document.getElementById('task-title').value = '';
            specInput.value = '';
            preview.innerHTML = renderMarkdown('');
            document.getElementById('task-error').textContent = '';
          } else {
            document.getElementById('task-error').textContent =
              (result.body && result.body.message) || 'Could not create task.';
          }
        });
      });

      document.getElementById('task-list').addEventListener('click', function (event) {
        var button = event.target.closest('button[data-action]');
        if (!button) return;
        var li = event.target.closest('li[data-task-id]');
        if (!li) return;
        var taskId = li.getAttribute('data-task-id');
        var action = button.getAttribute('data-action');
        var errorEl = li.querySelector('.task-error');
        if (action === 'delete') {
          if (!window.confirm('Delete this task?')) return;
          api('DELETE', '/api/v1/tasks/' + encodeURIComponent(taskId)).then(function (result) {
            if (result.status === 200) {
              li.remove();
            } else {
              errorEl.textContent = (result.body && result.body.message) || 'Delete failed.';
            }
          });
        } else if (action === 'edit') {
          api('GET', '/api/v1/tasks/' + encodeURIComponent(taskId)).then(function (result) {
            if (result.status !== 200) {
              errorEl.textContent = 'Could not load task.';
              return;
            }
            var form = li.querySelector('.task-form');
            form.innerHTML = editFormHtml(result.body);
            var spec = form.querySelector('.edit-spec');
            var prev = form.querySelector('.edit-preview');
            spec.addEventListener('input', function () {
              prev.innerHTML = renderMarkdown(spec.value);
            });
          });
        } else if (action === 'cancel-edit') {
          li.querySelector('.task-form').innerHTML = '';
          errorEl.textContent = '';
        } else if (action === 'save') {
          var form = li.querySelector('.task-form');
          var title = form.querySelector('.edit-title').value.trim();
          var specMarkdown = form.querySelector('.edit-spec').value;
          if (!title) {
            errorEl.textContent = 'Title must be a non-empty string.';
            return;
          }
          api('PATCH', '/api/v1/tasks/' + encodeURIComponent(taskId), {
            title: title, specMarkdown: specMarkdown
          }).then(function (result) {
            if (result.status === 200 && result.body) {
              li.innerHTML = taskItemHtml(result.body).replace(/^<li[^>]*>|<\/li>$/g, '');
            } else {
              errorEl.textContent = (result.body && result.body.message) || 'Save failed.';
            }
          });
        } else if (action === 'dispatch') {
          api('GET', '/api/v1/tasks/' + encodeURIComponent(taskId)).then(function (result) {
            if (result.status !== 200) {
              errorEl.textContent = 'Could not load task.';
              return;
            }
            if (!result.body.specMarkdown || !result.body.specMarkdown.trim()) {
              errorEl.textContent = 'Dispatch blocked: spec markdown is empty.';
              return;
            }
            // AC4: call the dispatch endpoint, then navigate to the run view.
            api('POST', '/api/v1/tasks/' + encodeURIComponent(taskId) + '/dispatch', {})
              .then(function (dispatchRes) {
                if (dispatchRes.status === 201 && dispatchRes.body) {
                  go('#/runs/' + encodeURIComponent(dispatchRes.body.id));
                } else {
                  errorEl.textContent =
                    (dispatchRes.body && dispatchRes.body.message) || 'Dispatch failed.';
                }
              });
          });
        }
      });
    });
  }

  /* ---------- run view (AC4, AC5) ---------- */

  function appendLogChunk(text) {
    var tail = document.getElementById('log-tail');
    if (!tail) return;
    if (tail.getAttribute('data-placeholder') === '1') {
      tail.textContent = '';
      tail.removeAttribute('data-placeholder');
    }
    tail.textContent += text;
    tail.scrollTop = tail.scrollHeight;
  }

  function setRunStatus(status) {
    viewState.status = status;
    var el = document.getElementById('run-status');
    if (el) el.textContent = status;
  }

  function refreshRun(dispatchId) {
    api('GET', '/api/v1/runs/by-dispatch/' + encodeURIComponent(dispatchId))
      .then(function (result) {
        if (viewState.name !== 'run' || viewState.dispatchId !== dispatchId) return;
        if (result.status === 200 && result.body) {
          if (!viewState.runId) {
            viewState.runId = result.body.id;
            return api('GET', '/api/v1/runs/' + encodeURIComponent(result.body.id) + '/logs');
          }
          setRunStatus(result.body.status);
        }
      })
      .then(function (logsRes) {
        if (!logsRes || viewState.name !== 'run') return;
        if (logsRes.status === 200 && logsRes.body) {
          setRunStatus(logsRes.body.run.status);
          var tail = document.getElementById('log-tail');
          if (tail && viewState.runId) {
            tail.textContent = (logsRes.body.logs || []).map(function (l) { return l.chunk; }).join('');
            if (tail.textContent) tail.removeAttribute('data-placeholder');
            tail.scrollTop = tail.scrollHeight;
          }
        } else if (logsRes.status === 401) {
          renderLogin('#/runs/' + encodeURIComponent(dispatchId));
        }
      })
      .catch(function () { /* polling fallback stays quiet on errors */ });
  }

  function connectRunWs(dispatchId) {
    closeWs();
    wsWanted = true;
    var protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    var socket;
    try {
      socket = new WebSocket(protocol + '//' + location.host + '/ws');
    } catch (e) {
      showBanner('Live logs unavailable; retrying every 5s.');
      return;
    }
    ws = socket;
    socket.addEventListener('open', function () {
      hideBanner();
      lastEventAt = Date.now();
    });
    socket.addEventListener('message', function (event) {
      var msg;
      try { msg = JSON.parse(event.data); } catch (e) { return; }
      lastEventAt = Date.now();
      if (msg.type === 'run:log' && msg.payload &&
          (msg.payload.runId === viewState.runId ||
           msg.payload.dispatchId === viewState.dispatchId)) {
        if (!viewState.runId && msg.payload.runId) viewState.runId = msg.payload.runId;
        // AC5: WS chunks arrive in order on one connection; append as received.
        appendLogChunk(msg.payload.chunk);
      } else if (msg.type === 'run:status' && msg.payload && msg.payload.run &&
          (msg.payload.run.id === viewState.runId ||
           (msg.payload.dispatch && msg.payload.dispatch.id === viewState.dispatchId))) {
        if (!viewState.runId) viewState.runId = msg.payload.run.id;
        setRunStatus(msg.payload.run.status);
      }
    });
    function scheduleReconnect(reason) {
      if (!wsWanted || viewState.name !== 'run' || viewState.dispatchId !== dispatchId) return;
      wsReconnects += 1;
      console.log('[ws] reconnect #' + wsReconnects + ': ' + reason);
      showBanner('Live log connection lost (' + reason + '); retrying… Latest updates may lag.');
      timers.push(setTimeout(function () {
        if (wsWanted && viewState.name === 'run') connectRunWs(dispatchId);
      }, 2000));
    }
    socket.addEventListener('close', function () { scheduleReconnect('closed'); });
    socket.addEventListener('error', function () { scheduleReconnect('error'); });
  }

  function renderRun(dispatchId) {
    closeWs();
    clearTimers();
    viewState = { name: 'run', runId: null, dispatchId: dispatchId, status: 'loading' };
    app.innerHTML = '<p class="muted">Loading run…</p>';
    api('GET', '/api/v1/dispatches/' + encodeURIComponent(dispatchId)).then(function (result) {
      if (viewState.name !== 'run' || viewState.dispatchId !== dispatchId) return;
      if (result.status === 401) {
        renderLogin('#/runs/' + encodeURIComponent(dispatchId));
        return;
      }
      if (result.status !== 200) {
        app.innerHTML = '<p class="error">Dispatch not found.</p><p><a href="#/">Back</a></p>';
        return;
      }
      var dispatch = result.body;
      var task = dispatch.task || {};
      app.innerHTML =
        '<p><a href="#/">← Dashboard</a> <a href="#/projects/' +
        encodeURIComponent(task.projectId || '') + '">← Project</a></p>' +
        '<h1>Run</h1>' +
        '<section class="card"><div class="row"><span>Dispatch: <code>' +
        escapeHtml(dispatch.id) + '</code></span>' +
        '<span>Task: <strong>' + escapeHtml(task.title || dispatch.taskId) + '</strong></span>' +
        '<span>Status: <strong id="run-status">' + escapeHtml(dispatch.status) +
        '</strong></span></div>' +
        '<p class="muted" id="run-latency">live · waiting for first event</p></section>' +
        '<section class="card"><h2>Log tail</h2>' +
        '<div class="log-tail" id="log-tail" data-placeholder="1">Waiting for the worker to claim this dispatch…</div></section>';
      // Resolve the run once the worker claims, then load existing logs.
      refreshRun(dispatchId);
      connectRunWs(dispatchId);
      // 5s polling fallback while WS is unavailable + status refresh.
      timers.push(setInterval(function () {
        if (!ws || ws.readyState !== WebSocket.OPEN) refreshRun(dispatchId);
      }, 5000));
      timers.push(setInterval(function () {
        var el = document.getElementById('run-latency');
        if (!el) return;
        if (!lastEventAt) {
          el.textContent = 'polling · no live events yet';
        } else {
          var ageMs = Date.now() - lastEventAt;
          el.textContent = 'live · last event ' + (ageMs / 1000).toFixed(1) + 's ago';
        }
      }, 1000));
    });
  }

  /* ---------- router ---------- */

  function route() {
    var hash = location.hash || '#/';
    var projectMatch = /^#\/projects\/([^/]+)$/.exec(hash);
    var runMatch = /^#\/runs\/([^/]+)$/.exec(hash);
    ensureSession().then(function (ok) {
      if (!ok) {
        renderLogin(hash === '#/login' ? '#/' : hash);
        return;
      }
      if (projectMatch) {
        renderProject(decodeURIComponent(projectMatch[1]));
      } else if (runMatch) {
        renderRun(decodeURIComponent(runMatch[1]));
      } else {
        renderDashboard();
      }
    });
  }

  window.addEventListener('hashchange', route);
  route();
})();
