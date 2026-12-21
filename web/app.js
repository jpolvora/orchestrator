'use strict';
/* Minimal orchestrator dashboard SPA (no build step, no dependencies).
 * Routes (hash-based): `#/` dashboard, `#/projects/:id` detail,
 * `#/runs/:dispatchId` run view. Live tail via `/ws`, 5s polling fallback.
 */
(function () {
  var app = document.getElementById('app');
  var banner = document.getElementById('ws-banner');
  var sidebar = document.getElementById('sidebar');
  var sidebarProjectList = document.getElementById('sidebar-project-list');
  var sidebarWorkerList = document.getElementById('sidebar-worker-list');
  var navDashboard = document.getElementById('nav-dashboard');
  var wsIndicator = document.getElementById('ws-indicator');
  var wsIndicatorText = document.getElementById('ws-indicator-text');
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
    if (banner) {
      banner.textContent = text;
      banner.classList.remove('hidden');
    }
    if (wsIndicator) wsIndicator.classList.add('is-disconnected');
    if (wsIndicatorText) wsIndicatorText.textContent = 'Disconnected';
  }

  function hideBanner() {
    if (banner) {
      banner.classList.add('hidden');
      banner.textContent = '';
    }
    if (wsIndicator) wsIndicator.classList.remove('is-disconnected');
    if (wsIndicatorText) wsIndicatorText.textContent = 'Connected';
  }

  function setShell(viewName, currentProjectId) {
    var isLogin = viewName === 'login';
    if (document.body) {
      if (isLogin) document.body.classList.add('is-login');
      else document.body.classList.remove('is-login');
    }
    if (sidebar) {
      if (isLogin) sidebar.classList.add('hidden');
      else sidebar.classList.remove('hidden');
    }
    if (navDashboard) {
      if (viewName === 'dashboard') {
        navDashboard.setAttribute('aria-current', 'page');
      } else {
        navDashboard.removeAttribute('aria-current');
      }
    }
    if (sidebarProjectList) {
      var links = sidebarProjectList.querySelectorAll('a[data-project-id]');
      for (var i = 0; i < links.length; i++) {
        var link = links[i];
        if (viewName === 'project' &&
            link.getAttribute('data-project-id') === String(currentProjectId || '')) {
          link.setAttribute('aria-current', 'page');
        } else {
          link.removeAttribute('aria-current');
        }
      }
    }
  }

  function sidebarWorkerItemHtml(w) {
    var status = String(w.status || '');
    return '<li><a href="#/">' + escapeHtml(w.name) +
      ' <span class="status status-' + escapeHtml(status) + '">' + escapeHtml(status) + '</span>' +
      ' <span class="muted">slots total ' + escapeHtml(String(w.slotsTotal)) +
      ', busy ' + escapeHtml(String(w.slotsBusy)) +
      ', available ' + escapeHtml(String(w.slotsAvailable)) + '</span></a></li>';
  }

  function renderSidebar(projects, workers, viewName, currentProjectId) {
    if (sidebarProjectList) {
      var projectRows = Array.isArray(projects) ? projects : [];
      sidebarProjectList.innerHTML = projectRows.length
        ? projectRows.map(function (p) {
          var current = viewName === 'project' &&
            String(p.id) === String(currentProjectId || '');
          return '<li><a data-project-id="' + escapeHtml(p.id) +
            '" href="#/projects/' + encodeURIComponent(p.id) + '"' +
            (current ? ' aria-current="page"' : '') + '>' +
            escapeHtml(p.name) + '</a></li>';
        }).join('')
        : '<li><span class="muted">No projects</span></li>';
    }
    if (sidebarWorkerList) {
      var workerRows = Array.isArray(workers) ? workers : [];
      sidebarWorkerList.innerHTML = workerRows.length
        ? workerRows.map(sidebarWorkerItemHtml).join('')
        : '<li><span class="muted">No workers</span></li>';
    }
    setShell(viewName, currentProjectId);
  }

  function refreshSidebar(viewName, currentProjectId) {
    if (!sidebarProjectList && !sidebarWorkerList) return Promise.resolve(null);
    return Promise.all([
      api('GET', '/api/v1/projects'),
      api('GET', '/api/v1/workers')
    ]).then(function (results) {
      if (viewName === 'dashboard' && viewState.name !== 'dashboard') return null;
      if (viewName === 'project' && viewState.name !== 'project') return null;
      if (viewName === 'run' && viewState.name !== 'run') return null;
      var projects = results[0].status === 200 && Array.isArray(results[0].body)
        ? results[0].body : [];
      var workers = results[1].status === 200 && Array.isArray(results[1].body)
        ? results[1].body : [];
      renderSidebar(projects, workers, viewName, currentProjectId);
      return null;
    }).catch(function () { return null; });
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
    setShell('login');
    app.innerHTML =
      '<h1>Sign in</h1>' +
      '<form id="login-form"><label>Maintainer password ' +
      '<input id="login-password" type="password" autocomplete="current-password" aria-label="Maintainer password" /></label> ' +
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

  function workerItemHtml(w) {
    var actions = '';
    if (w.status === 'pending') {
      actions = ' <button type="button" data-action="approve" data-worker-id="' +
        escapeHtml(w.id) + '" aria-label="Approve worker ' + escapeHtml(w.name) + '">Approve</button>' +
        ' <button type="button" data-action="deny" data-worker-id="' +
        escapeHtml(w.id) + '" aria-label="Deny worker ' + escapeHtml(w.name) + '">Deny</button>';
    }
    return '<li class="worker-row">' + escapeHtml(w.name) +
      ' <span class="status status-' + escapeHtml(String(w.status || '')) + '">' +
      escapeHtml(String(w.status || '')) + '</span>' +
      ' <span class="muted">slots total ' + escapeHtml(String(w.slotsTotal)) +
      ', busy ' + escapeHtml(String(w.slotsBusy)) +
      ', available ' + escapeHtml(String(w.slotsAvailable)) + '</span>' +
      actions + '</li>';
  }

  function renderDashboard() {
    closeWs();
    clearTimers();
    viewState.name = 'dashboard';
    setShell('dashboard');
    app.innerHTML = '<h1>Dashboard</h1><p class="muted">Loading…</p>';
    Promise.all([
      api('GET', '/api/v1/projects'),
      api('GET', '/api/v1/workers'),
      api('GET', '/api/v1/runs?limit=10'),
      api('GET', '/api/v1/dispatches')
    ]).then(function (results) {
      if (viewState.name !== 'dashboard') return;
      var projectsRes = results[0];
      var workersRes = results[1];
      var runsRes = results[2];
      var dispatchesRes = results[3];
      if (projectsRes.status === 401 || workersRes.status === 401) {
        renderLogin('#/');
        return;
      }
      var projects = projectsRes.body || [];
      var workers = workersRes.body || [];
      var runs = runsRes.body || [];
      var dispatches = dispatchesRes.body || [];
      var online = onlineCount(workers);
      var queued = dispatches.filter(function (d) { return d.status === 'queued'; }).length;
      renderSidebar(projects, workers, 'dashboard', null);
      var html = '<h1>Dashboard</h1>';
      html += '<section class="card"><h2>Workers online: ' + online +
        ' <span class="muted">(' + workers.length + ' total)</span></h2>' +
        '<p id="queued-count">Queued dispatches: ' + queued + '</p>' +
        '<p id="worker-action-error" class="error" role="alert"></p>' +
        '<ul id="worker-list" class="list">' +
        workers.map(workerItemHtml).join('') + '</ul></section>';
      html += '<section class="card"><h2>Projects</h2>' +
        '<form id="project-form" class="row"><input id="project-name" type="text" ' +
        'aria-label="New project name" placeholder="New project name" required /> ' +
        '<input id="project-repo-url" type="text" aria-label="Repository URL" placeholder="Repository URL" required /> ' +
        '<input id="project-branch" type="text" aria-label="Branch (defaults to repo default branch)" ' +
        'placeholder="Branch (defaults to repo default branch)" /> ' +
        '<button type="submit">Create</button></form>' +
        '<p id="project-error" class="error" role="alert"></p>' +
        '<ul id="project-list" class="list">' +
        projects.map(function (p) {
          return '<li class="project-row"><a href="#/projects/' + encodeURIComponent(p.id) + '">' +
            escapeHtml(p.name) + '</a>' +
            (p.repoUrl
              ? ' <span class="mono muted repo-url">' + escapeHtml(p.repoUrl) + '</span>'
              : '') +
            (p.branch
              ? ' <span class="muted branch">' + escapeHtml(p.branch) + '</span>'
              : '') + '</li>';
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
      var workerList = document.getElementById('worker-list');
      function refreshWorkerList(onRefreshFailed) {
        return api('GET', '/api/v1/workers').then(function (result) {
          if (viewState.name !== 'dashboard') return;
          if (result.status === 200 && Array.isArray(result.body)) {
            workerList.innerHTML = result.body.map(workerItemHtml).join('');
            renderSidebar(projects, result.body, 'dashboard', null);
          } else if (onRefreshFailed) {
            onRefreshFailed(result);
          }
        });
      }
      workerList.addEventListener('click', function (event) {
        var button = event.target.closest('button[data-action]');
        if (!button) return;
        var workerId = button.getAttribute('data-worker-id');
        var action = button.getAttribute('data-action');
        var errorEl = document.getElementById('worker-action-error');
        var actionButtons = [];
        workerList.querySelectorAll('button[data-action]').forEach(function (candidate) {
          if (candidate.getAttribute('data-worker-id') === workerId) {
            actionButtons.push(candidate);
          }
        });
        function setActionButtonsDisabled(disabled) {
          actionButtons.forEach(function (candidate) {
            candidate.disabled = disabled;
          });
        }
        if (action === 'approve') {
          setActionButtonsDisabled(true);
          api('POST', '/api/v1/workers/' + encodeURIComponent(workerId) + '/approve', {})
            .then(function (result) {
              if (viewState.name !== 'dashboard') return;
              if (result.status === 200 && result.body && result.body.key) {
                var existing = document.getElementById('issued-worker-key');
                if (existing) existing.remove();
                var workerName = (result.body.worker && result.body.worker.name) || workerId;
                var panel = document.createElement('div');
                panel.id = 'issued-worker-key';
                panel.className = 'card';
                panel.innerHTML =
                  '<h3>Worker key for ' + escapeHtml(workerName) + '</h3>' +
                  '<p>Copy this key now — it will not be shown again.</p>' +
                  '<p><code>' + escapeHtml(result.body.key) + '</code></p>' +
                  '<p>Store it as <code>WORKER_KEY</code> in the worker env file ' +
                  '(<code>systemd/worker.env</code>) and restart the worker service.</p>';
                workerList.parentNode.insertBefore(panel, workerList.nextSibling);
                if (errorEl) errorEl.textContent = '';
              } else if (errorEl) {
                errorEl.textContent =
                  (result.body && result.body.message) || 'Approve failed.';
              }
              return refreshWorkerList(function () {
                setActionButtonsDisabled(false);
                if (errorEl && !errorEl.textContent) {
                  errorEl.textContent =
                    'Approve failed. Could not refresh the worker list.';
                }
              });
            })
            .catch(function () {
              if (errorEl) errorEl.textContent = 'Approve failed.';
              setActionButtonsDisabled(false);
            });
        } else if (action === 'deny') {
          setActionButtonsDisabled(true);
          api('POST', '/api/v1/workers/' + encodeURIComponent(workerId) + '/deny', {})
            .then(function (result) {
              if (viewState.name !== 'dashboard') return;
              if (result.status !== 200 && errorEl) {
                errorEl.textContent =
                  (result.body && result.body.message) || 'Deny failed.';
              } else if (errorEl) {
                errorEl.textContent = '';
              }
              return refreshWorkerList(function () {
                setActionButtonsDisabled(false);
                if (errorEl && !errorEl.textContent) {
                  errorEl.textContent =
                    'Deny failed. Could not refresh the worker list.';
                }
              });
            })
            .catch(function () {
              if (errorEl) errorEl.textContent = 'Deny failed.';
              setActionButtonsDisabled(false);
            });
        }
      });
      document.getElementById('project-form').addEventListener('submit', function (event) {
        event.preventDefault();
        var input = document.getElementById('project-name');
        var repoInput = document.getElementById('project-repo-url');
        var branchInput = document.getElementById('project-branch');
        var name = input.value.trim();
        var repoUrl = repoInput.value.trim();
        var branch = branchInput.value.trim();
        if (!name) return;
        api('POST', '/api/v1/projects', {
          name: name, repoUrl: repoUrl, branch: branch || undefined
        }).then(function (result) {
          if (result.status === 201 && result.body) {
            // AC2: show the new project without a reload.
            var li = document.createElement('li');
            li.className = 'project-row';
            var link = document.createElement('a');
            link.href = '#/projects/' + encodeURIComponent(result.body.id);
            link.textContent = result.body.name;
            li.appendChild(link);
            if (result.body.repoUrl) {
              var repoSpan = document.createElement('span');
              repoSpan.className = 'mono muted repo-url';
              repoSpan.textContent = result.body.repoUrl;
              li.appendChild(document.createTextNode(' '));
              li.appendChild(repoSpan);
            }
            if (result.body.branch) {
              var branchSpan = document.createElement('span');
              branchSpan.className = 'muted branch';
              branchSpan.textContent = result.body.branch;
              li.appendChild(document.createTextNode(' '));
              li.appendChild(branchSpan);
            }
            list.appendChild(li);
            projects.push(result.body);
            renderSidebar(projects, workers, 'dashboard', null);
            input.value = '';
            repoInput.value = '';
            branchInput.value = '';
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

  var BOARD_STATUSES = ['backlog', 'dispatched', 'running', 'done', 'failed', 'cancelled'];
  var BOARD_LABELS = {
    backlog: 'Backlog', dispatched: 'Dispatched', running: 'Running',
    done: 'Done', failed: 'Failed', cancelled: 'Cancelled'
  };

  function boardStatusFor(task) {
    var status = task && task.status ? String(task.status) : 'backlog';
    return BOARD_STATUSES.indexOf(status) >= 0 ? status : 'backlog';
  }

  function specExcerpt(task) {
    var text = String((task && task.specMarkdown) || '').replace(/\s+/g, ' ').trim();
    if (text.length > 160) text = text.slice(0, 157).trimEnd() + '...';
    return text;
  }

  function taskItemHtml(task, latestDispatchId) {
    var status = boardStatusFor(task);
    var runLink = latestDispatchId
      ? ' <a class="task-run-link run-link" href="#/runs/' +
        encodeURIComponent(latestDispatchId) + '" aria-label="View run for task ' +
        escapeHtml(task.title) + '">View run</a>'
      : '';
    return '<li data-task-id="' + escapeHtml(task.id) + '" class="task-card">' +
      '<div class="row"><strong class="task-title">' + escapeHtml(task.title) + '</strong> ' +
      '<span class="status status-' + status + '">' + status + '</span></div>' +
      '<p class="task-excerpt muted">' + escapeHtml(specExcerpt(task) || 'No spec excerpt.') + '</p>' +
      '<div class="row task-actions">' +
      '<button data-action="edit" aria-label="Edit task ' + escapeHtml(task.title) + '">Edit</button> ' +
      '<button data-action="dispatch" aria-label="Dispatch task ' + escapeHtml(task.title) + '">Dispatch</button> ' +
      '<button data-action="delete" aria-label="Delete task ' + escapeHtml(task.title) + '">Delete</button>' + runLink + '</div>' +
      '<div class="task-form"></div>' +
      '<p class="error task-error" role="alert"></p></li>';
  }

  function boardHtml(tasks, latestDispatchByTask) {
    var byStatus = {};
    BOARD_STATUSES.forEach(function (status) { byStatus[status] = []; });
    (tasks || []).forEach(function (task) {
      byStatus[boardStatusFor(task)].push(task);
    });
    return '<div id="task-board" class="board">' + BOARD_STATUSES.map(function (status) {
      var columnTasks = byStatus[status];
      var label = BOARD_LABELS[status];
      return '<section class="board-column" data-status="' + status + '">' +
        '<h3 class="board-column-header">' +
        '<span class="board-column-label status status-' + status + '">' + label + '</span> ' +
        '<span class="column-count">' + columnTasks.length + '</span></h3>' +
        '<ul class="task-list" data-status="' + status + '">' +
        columnTasks.map(function (task) {
          return taskItemHtml(task, latestDispatchByTask[task.id]);
        }).join('') + '</ul>' +
        (columnTasks.length
          ? ''
          : '<p class="muted board-empty">No ' + label.toLowerCase() + ' tasks yet.</p>') +
        '</section>';
    }).join('') + '</div>';
  }

  function refreshBoardColumn(column) {
    if (!column) return;
    var count = column.querySelectorAll('li[data-task-id]').length;
    var countEl = column.querySelector('.column-count');
    if (countEl) countEl.textContent = String(count);
    var status = column.getAttribute('data-status') || 'backlog';
    var label = BOARD_LABELS[status] || status;
    var empty = column.querySelector('.board-empty');
    if (count === 0 && !empty) {
      empty = document.createElement('p');
      empty.className = 'muted board-empty';
      empty.textContent = 'No ' + label.toLowerCase() + ' tasks yet.';
      column.appendChild(empty);
    } else if (count > 0 && empty) {
      empty.remove();
    }
  }

  function editFormHtml(task) {
    return '<div class="grid2"><div><label>Title ' +
      '<input class="edit-title" type="text" aria-label="Title" value="' + escapeHtml(task.title) + '" /></label>' +
      '<label>Spec markdown <textarea class="edit-spec" aria-label="Spec markdown">' + escapeHtml(task.specMarkdown) +
      '</textarea></label><div class="row"><button data-action="save" aria-label="Save task ' + escapeHtml(task.title) + '">Save</button> ' +
      '<button data-action="cancel-edit" aria-label="Cancel editing task ' + escapeHtml(task.title) + '">Cancel</button></div></div>' +
      '<div><span class="muted">Preview</span><div class="preview edit-preview">' +
      renderMarkdown(task.specMarkdown) + '</div></div></div>';
  }

  function shortSha(sha) {
    return sha ? escapeHtml(String(sha).slice(0, 7)) : '—';
  }

  function assignmentItemHtml(a) {
    return '<li><strong>' + escapeHtml(a.workerName || a.workerId || '') + '</strong> ' +
      '<span class="muted">' + escapeHtml(a.status || '') + '</span> ' +
      '<span class="muted">worker ' + escapeHtml(a.workerStatus || '—') + '</span> ' +
      '<span class="muted">head ' + shortSha(a.headSha) + '</span>' +
      (a.error
        ? ' <span class="error">' + escapeHtml(a.error) + '</span>'
        : '') + '</li>';
  }

  function assignmentsListHtml(list) {
    var rows = Array.isArray(list) ? list : [];
    if (!rows.length) return '<li class="muted">No assignments yet.</li>';
    return rows.map(assignmentItemHtml).join('');
  }

  function workspaceHtml(ws) {
    if (!ws) return '<p class="muted">No tracking workspace yet.</p>';
    var html = '<p>Status: <strong>' + escapeHtml(ws.status || 'absent') + '</strong></p>' +
      '<p>Head: ' + shortSha(ws.headSha) + '</p>' +
      '<p>Branch: ' + escapeHtml(ws.branch || '—') + '</p>' +
      '<p>Delivery branch: ' + escapeHtml(ws.deliveryBranch || '—') + '</p>';
    if (ws.error) {
      html += '<p class="error">' + escapeHtml(ws.error) + '</p>';
    }
    return html;
  }

  function renderProject(projectId) {
    closeWs();
    clearTimers();
    viewState.name = 'project';
    setShell('project', projectId);
    app.innerHTML = '<p class="muted">Loading…</p>';
    Promise.all([
      api('GET', '/api/v1/projects/' + encodeURIComponent(projectId)),
      api('GET', '/api/v1/projects/' + encodeURIComponent(projectId) + '/tasks'),
      api('GET', '/api/v1/projects/' + encodeURIComponent(projectId) + '/assignments'),
      api('GET', '/api/v1/projects/' + encodeURIComponent(projectId) + '/workspace'),
      api('GET', '/api/v1/workers'),
      api('GET', '/api/v1/projects'),
      api('GET', '/api/v1/dispatches'),
      api('GET', '/api/v1/projects/' + encodeURIComponent(projectId) + '/spec-drafts')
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
      var assignments = results[2].status === 200 && Array.isArray(results[2].body)
        ? results[2].body : [];
      var workspace = results[3].status === 200 ? results[3].body : null;
      var allWorkers = results[4].status === 200 && Array.isArray(results[4].body)
        ? results[4].body : [];
      var approvedWorkers = allWorkers.filter(function (w) { return w.status === 'approved'; });
      var sidebarProjects = results[5] && results[5].status === 200 && Array.isArray(results[5].body)
        ? results[5].body : [];
      var drafts = results[7] && results[7].status === 200 && Array.isArray(results[7].body)
        ? results[7].body : [];
      var openDraft = drafts.find(function (d) {
        return d.status === 'generating' || d.status === 'needs_answers' || d.status === 'ready';
      }) || null;
      renderSidebar(sidebarProjects, allWorkers, 'project', projectId);
      var latestDispatchRecordByTask = {};
      var allDispatches = results[6] && results[6].status === 200 && Array.isArray(results[6].body)
        ? results[6].body : [];
      allDispatches.forEach(function (d) {
        if (!d || !d.taskId || !d.id) return;
        var current = latestDispatchRecordByTask[d.taskId];
        if (!current || String(d.createdAt || '') >= String(current.createdAt || '')) {
          latestDispatchRecordByTask[d.taskId] = d;
        }
      });
      var latestDispatchByTask = {};
      Object.keys(latestDispatchRecordByTask).forEach(function (taskId) {
        latestDispatchByTask[taskId] = latestDispatchRecordByTask[taskId].id;
      });
      var html = '<p><a href="#/">← Dashboard</a></p><h1>' + escapeHtml(project.name) + '</h1>' +
        '<p class="muted">Repository: ' + escapeHtml(project.repoUrl || '—') +
        ' · Branch: ' + escapeHtml(project.branch || '—') + '</p>';
      html += '<div class="project-layout"><div class="project-main">';
      html += '<p class="board-toolbar"><button id="new-task-toggle" type="button" ' +
        'aria-expanded="false" aria-controls="new-task-panel">New task</button></p>';
      html += '<section class="card new-task-panel hidden" id="new-task-panel" aria-label="New task">' +
        '<form id="task-form"><label>Title <input id="task-title" type="text" aria-label="Title" required /></label>' +
        '<label>Spec markdown <textarea id="task-spec" aria-label="Spec markdown"></textarea></label>' +
        '<div class="preview" id="task-preview"></div>' +
        '<p><button type="submit">Create task</button></p></form>' +
        '<p id="task-error" class="error" role="alert"></p></section>';
      html += '<section class="card" aria-label="Spec draft"><h2>Draft spec from idea</h2><div id="spec-draft-body"></div></section>';
      html += '<section aria-label="Task board">' + boardHtml(tasks, latestDispatchByTask) + '</section>';
      html += '</div><aside class="project-rail" aria-label="Project setup">';
      html += '<section class="card"><h2>Prepare</h2>';
      if (approvedWorkers.length) {
        html += '<label>Worker <select id="prepare-worker" aria-label="Worker">' +
          approvedWorkers.map(function (w) {
            return '<option value="' + escapeHtml(w.id) + '">' +
              escapeHtml(w.name) + '</option>';
          }).join('') + '</select></label> ' +
          '<button id="prepare-project" type="button">Prepare</button>';
      } else {
        html += '<p class="muted">No approved workers available.</p>';
      }
      html += '<p id="prepare-error" class="error" role="alert"></p></section>';
      html += '<section class="card"><h2>Assignments</h2>' +
        '<ul id="project-assignments" class="list">' +
        assignmentsListHtml(assignments) + '</ul></section>';
      html += '<section class="card"><h2>Tracking workspace</h2>' +
        '<div id="project-workspace">' + workspaceHtml(workspace) + '</div>' +
        '<p><button id="pull-workspace" type="button">Pull tracking</button></p>' +
        '<p id="workspace-error" class="error" role="alert"></p></section>';
      html += '</aside></div>';
      app.innerHTML = html;

      var currentDraftId = openDraft ? openDraft.id : null;
      var lastRenderedUpdatedAt = openDraft ? openDraft.updatedAt : null;
      var draftStatus = openDraft ? openDraft.status : null;
      viewState.draftId = currentDraftId;

      function refreshDraft() {
        if (!currentDraftId) return Promise.resolve(null);
        return api('GET', '/api/v1/spec-drafts/' + encodeURIComponent(currentDraftId))
          .then(function (result) {
            if (viewState.name !== 'project' || viewState.draftId !== currentDraftId) return;
            if (result.status === 200 && result.body) {
              if (result.body.updatedAt !== lastRenderedUpdatedAt) {
                lastRenderedUpdatedAt = result.body.updatedAt;
                renderDraftPanel(projectId, result.body);
              }
            }
            return null;
          });
      }

      function renderDraftPanel(pid, draft) {
        var body = document.getElementById('spec-draft-body');
        if (!body) return;
        if (draft) {
          lastRenderedUpdatedAt = draft.updatedAt;
          draftStatus = draft.status;
        }
        if (!draft) {
          body.innerHTML =
            '<form id="spec-draft-form"><label>Raw idea <textarea id="spec-draft-idea" aria-label="Raw idea" required></textarea></label>' +
            '<label>Working title (optional) <input id="spec-draft-title" type="text" aria-label="Working title" /></label>' +
            '<p><button type="submit">Draft spec</button></p></form>' +
            '<p id="spec-draft-error" class="error" role="alert"></p>';
          var form = document.getElementById('spec-draft-form');
          if (form) {
            form.addEventListener('submit', function (event) {
              event.preventDefault();
              var idea = document.getElementById('spec-draft-idea').value.trim();
              var title = document.getElementById('spec-draft-title').value.trim();
              if (!idea) return;
              api('POST', '/api/v1/projects/' + encodeURIComponent(pid) + '/spec-drafts', {
                rawIdea: idea, title: title || undefined
              }).then(function (result) {
                if (viewState.name !== 'project') return;
                if (result.status === 201 && result.body) {
                  currentDraftId = result.body.id;
                  viewState.draftId = currentDraftId;
                  renderDraftPanel(pid, result.body);
                  refreshDraft();
                } else {
                  var err = document.getElementById('spec-draft-error');
                  if (err) err.textContent = (result.body && result.body.message) || 'Draft failed.';
                }
              });
            });
          }
          return;
        }
        // Render draft
        var status = draft.status;
        var rawIdea = draft.rawIdea || '';
        var spec = draft.generatedSpec || '';
        var titleVal = draft.title || '';
        var questions = Array.isArray(draft.questions) ? draft.questions : [];
        var html2 = '<p>Status: <strong id="spec-draft-status">' + escapeHtml(status) + '</strong></p>';
        html2 += '<div class="grid2">';
        html2 += '<div><h3>Original idea</h3><pre class="spec-draft-raw">' + escapeHtml(rawIdea) + '</pre></div>';
        html2 += '<div><h3>Generated spec</h3><textarea id="spec-draft-spec" aria-label="Generated spec">' + escapeHtml(spec) + '</textarea>' +
          '<div class="preview" id="spec-draft-preview">' + renderMarkdown(spec) + '</div></div>';
        html2 += '</div>';
        // questions answer fields
        if (status === 'needs_answers' && questions.length) {
          html2 += '<section aria-label="Grilling questions"><h3>Questions</h3><form id="spec-draft-answers-form">';
          questions.forEach(function (q) {
            html2 += '<label>' + escapeHtml(q.text) +
              '<textarea data-question-id="' + escapeHtml(q.id) + '" aria-label="Answer ' + escapeHtml(q.id) + '"></textarea></label>';
          });
          html2 += '<p><button type="submit">Submit answers</button></p></form>' +
            '<p id="spec-draft-answers-error" class="error" role="alert"></p></section>';
        }
        // accept
        if (status === 'needs_answers' || status === 'ready') {
          html2 += '<section aria-label="Accept draft"><h3>Accept</h3>' +
            '<form id="spec-draft-accept-form">' +
            '<label>Title <input id="spec-draft-accept-title" type="text" aria-label="Title" value="' + escapeHtml(titleVal) + '" required /></label>' +
            '<p><button type="submit">Accept as task</button></p></form>' +
            '<p id="spec-draft-accept-error" class="error" role="alert"></p></section>';
        }
        body.innerHTML = html2;

        // preview update
        var specTa = document.getElementById('spec-draft-spec');
        var preview = document.getElementById('spec-draft-preview');
        if (specTa && preview) {
          specTa.addEventListener('input', function () {
            preview.innerHTML = renderMarkdown(specTa.value);
          });
        }

        // answers submit
        var answersForm = document.getElementById('spec-draft-answers-form');
        if (answersForm) {
          answersForm.addEventListener('submit', function (event) {
            event.preventDefault();
            var ans = [];
            answersForm.querySelectorAll('textarea[data-question-id]').forEach(function (ta) {
              var qid = ta.getAttribute('data-question-id');
              var text = ta.value.trim();
              if (qid && text) ans.push({ questionId: qid, text: text });
            });
            api('POST', '/api/v1/spec-drafts/' + encodeURIComponent(draft.id) + '/answers', { answers: ans })
              .then(function (result) {
                if (viewState.name !== 'project') return;
                if (result.status === 202 && result.body) {
                  currentDraftId = result.body.id;
                  viewState.draftId = currentDraftId;
                  renderDraftPanel(pid, result.body);
                } else {
                  var err = document.getElementById('spec-draft-answers-error');
                  if (err) err.textContent = (result.body && result.body.message) || 'Answer failed.';
                }
              });
          });
        }

        // accept submit
        var acceptForm = document.getElementById('spec-draft-accept-form');
        if (acceptForm) {
          acceptForm.addEventListener('submit', function (event) {
            event.preventDefault();
            var title = document.getElementById('spec-draft-accept-title').value.trim();
            var specMarkdown = document.getElementById('spec-draft-spec').value;
            if (!title) return;
            api('POST', '/api/v1/spec-drafts/' + encodeURIComponent(draft.id) + '/accept', {
              title: title, specMarkdown: specMarkdown
            }).then(function (result) {
              if (viewState.name !== 'project') return;
              if (result.status === 201 && result.body) {
                // reset draft to allow new
                currentDraftId = null;
                viewState.draftId = null;
                // reload project to show new task
                renderProject(projectId);
              } else {
                var err = document.getElementById('spec-draft-accept-error');
                if (err) err.textContent = (result.body && result.body.message) || 'Accept failed.';
              }
            });
          });
        }
      }

      // initial render
      renderDraftPanel(projectId, openDraft);

      // polling while generating
      timers.push(setInterval(function () {
        if (viewState.name === 'project' && currentDraftId && draftStatus === 'generating') {
          refreshDraft().catch(function () {});
        }
      }, 5000));

      function refreshAssignments() {
        return api('GET', '/api/v1/projects/' + encodeURIComponent(projectId) + '/assignments')
          .then(function (result) {
            if (viewState.name !== 'project') return;
            var el = document.getElementById('project-assignments');
            if (el && result.status === 200) {
              el.innerHTML = assignmentsListHtml(result.body);
            }
          });
      }

      function refreshWorkspace() {
        return api('GET', '/api/v1/projects/' + encodeURIComponent(projectId) + '/workspace')
          .then(function (result) {
            if (viewState.name !== 'project') return;
            var el = document.getElementById('project-workspace');
            if (el && result.status === 200) {
              el.innerHTML = workspaceHtml(result.body);
            }
          });
      }

      timers.push(setInterval(function () {
        if (viewState.name === 'project') {
          refreshAssignments().catch(function () {});
          refreshWorkspace().catch(function () {});
        }
      }, 5000));

      var prepareBtn = document.getElementById('prepare-project');
      if (prepareBtn) {
        prepareBtn.addEventListener('click', function () {
          var select = document.getElementById('prepare-worker');
          var workerId = select ? select.value : '';
          if (!workerId) return;
          var prepareError = document.getElementById('prepare-error');
          api('POST', '/api/v1/projects/' + encodeURIComponent(projectId) + '/prepare', {
            workerId: workerId
          }).then(function (result) {
            if (viewState.name !== 'project') return;
            if (result.status === 200) {
              if (prepareError) prepareError.textContent = '';
              return Promise.all([refreshAssignments(), refreshWorkspace()]);
            }
            if (prepareError) {
              prepareError.textContent =
                (result.body && result.body.message) || 'Prepare failed.';
            }
            return null;
          });
        });
      }

      var pullBtn = document.getElementById('pull-workspace');
      if (pullBtn) {
        pullBtn.addEventListener('click', function () {
          var workspaceError = document.getElementById('workspace-error');
          api('POST', '/api/v1/projects/' + encodeURIComponent(projectId) + '/workspace/pull', {})
            .then(function (result) {
              if (viewState.name !== 'project') return null;
              if (workspaceError) {
                workspaceError.textContent = result.status === 200
                  ? ''
                  : ((result.body && result.body.message) || 'Pull tracking failed.');
              }
              return refreshWorkspace();
            });
        });
      }

      var newTaskToggle = document.getElementById('new-task-toggle');
      var newTaskPanel = document.getElementById('new-task-panel');
      function setNewTaskOpen(open) {
        if (newTaskPanel) newTaskPanel.classList.toggle('hidden', !open);
        if (newTaskToggle) newTaskToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
      }
      if (newTaskToggle) {
        newTaskToggle.addEventListener('click', function () {
          setNewTaskOpen(newTaskPanel.classList.contains('hidden'));
        });
      }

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
            li.className = 'task-card';
            li.innerHTML = taskItemHtml(result.body).replace(/^<li[^>]*>|<\/li>$/g, '');
            var backlogList = document.querySelector(
              '.board-column[data-status="backlog"] .task-list');
            if (backlogList) backlogList.appendChild(li);
            refreshBoardColumn(li.closest('.board-column'));
            document.getElementById('task-title').value = '';
            specInput.value = '';
            preview.innerHTML = renderMarkdown('');
            document.getElementById('task-error').textContent = '';
            setNewTaskOpen(false);
          } else {
            document.getElementById('task-error').textContent =
              (result.body && result.body.message) || 'Could not create task.';
          }
        });
      });

      document.getElementById('task-board').addEventListener('click', function (event) {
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
              var column = li.closest('.board-column');
              li.remove();
              refreshBoardColumn(column);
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
              li.innerHTML = taskItemHtml(result.body, latestDispatchByTask[taskId])
                .replace(/^<li[^>]*>|<\/li>$/g, '');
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

  function isTerminalDispatch(status) {
    return status === 'succeeded' || status === 'failed' || status === 'cancelled';
  }

  /* AC6: evidence summary with filesChanged plus exitCode. */
  function evidenceHtml(run) {
    if (!run) return '<p class="muted">Waiting for the run to finish…</p>';
    var ev = run.evidence;
    if (!ev) {
      if (run.status === 'running') return '<p class="muted">Run in progress…</p>';
      return '<p class="muted">No evidence yet.</p>';
    }
    var files = Array.isArray(ev.filesChanged) ? ev.filesChanged : [];
    var html = '<dl><dt>Exit code</dt><dd id="evidence-exit-code">' +
      escapeHtml(String(ev.exitCode)) + '</dd>' +
      '<dt>Files changed</dt><dd id="evidence-files">' +
      (files.length
        ? '<ul>' + files.map(function (f) {
          return '<li><code>' + escapeHtml(f) + '</code></li>';
        }).join('') + '</ul>'
        : '<span class="muted">none</span>') +
      '</dd></dl>';
    if (ev.summary) html += '<p id="evidence-summary">' + escapeHtml(ev.summary) + '</p>';
    return html;
  }

  function renderEvidence(run) {
    var el = document.getElementById('run-evidence');
    if (el && run) el.innerHTML = evidenceHtml(run);
    else if (el && !run) el.innerHTML = evidenceHtml(null);
  }

  /* AC7/AC9: retry only on failed, cancel only on non-terminal. */
  function updateRunActions() {
    var cancelBtn = document.getElementById('cancel-run');
    var retryBtn = document.getElementById('retry-run');
    if (!cancelBtn || !retryBtn) return;
    var dispatchStatus = viewState.dispatchStatus || viewState.status;
    var runStatus = viewState.runStatus || '';
    cancelBtn.style.display = isTerminalDispatch(dispatchStatus) ? 'none' : '';
    retryBtn.style.display =
      (runStatus === 'failed' || dispatchStatus === 'failed') ? '' : 'none';
  }

  function setRunState(dispatchStatus, run) {
    if (dispatchStatus) {
      viewState.dispatchStatus = dispatchStatus;
      setRunStatus(dispatchStatus === 'claimed' && run ? run.status : dispatchStatus);
    }
    if (run) {
      viewState.runStatus = run.status;
      if (run.status !== 'running') setRunStatus(run.status);
      renderEvidence(run);
    }
    updateRunActions();
  }

  function refreshRun(dispatchId) {
    Promise.all([
      api('GET', '/api/v1/dispatches/' + encodeURIComponent(dispatchId)),
      api('GET', '/api/v1/runs/by-dispatch/' + encodeURIComponent(dispatchId))
    ])
      .then(function (results) {
        if (viewState.name !== 'run' || viewState.dispatchId !== dispatchId) return null;
        var dispatchRes = results[0];
        var runRes = results[1];
        if (dispatchRes.status === 401 || runRes.status === 401) {
          renderLogin('#/runs/' + encodeURIComponent(dispatchId));
          return null;
        }
        var dispatchStatus = (dispatchRes.status === 200 && dispatchRes.body)
          ? dispatchRes.body.status : viewState.dispatchStatus;
        var run = runRes.status === 200 ? runRes.body : null;
        if (run) {
          if (!viewState.runId) {
            viewState.runId = run.id;
            viewState.runStatus = run.status;
            setRunState(dispatchStatus, run);
            return api('GET', '/api/v1/runs/' + encodeURIComponent(run.id) + '/logs');
          }
          setRunState(dispatchStatus, run);
          return null;
        }
        if (dispatchStatus) setRunState(dispatchStatus, null);
        return null;
      })
      .then(function (logsRes) {
        if (!logsRes || viewState.name !== 'run') return;
        if (logsRes.status === 200 && logsRes.body) {
          setRunState(viewState.dispatchStatus, logsRes.body.run);
          var tail = document.getElementById('log-tail');
          if (tail && viewState.runId) {
            tail.textContent = (logsRes.body.logs || []).map(function (l) { return l.chunk; }).join('');
            if (tail.textContent) tail.removeAttribute('data-placeholder');
            tail.scrollTop = tail.scrollHeight;
          }
        } else if (logsRes.status === 401) {
          renderLogin('#/runs/' + encodeURIComponent(viewState.dispatchId));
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
        setRunState(
          msg.payload.dispatch ? msg.payload.dispatch.status : viewState.dispatchStatus,
          msg.payload.run
        );
      } else if (msg.type === 'dispatch:cancel' && msg.payload &&
          (msg.payload.dispatchId === viewState.dispatchId ||
           (msg.payload.dispatch && msg.payload.dispatch.id === viewState.dispatchId))) {
        var cancelledStatus = (msg.payload.dispatch && msg.payload.dispatch.status) || 'cancelled';
        setRunState(cancelledStatus, null);
        setRunStatus('cancelled');
        updateRunActions();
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
    viewState = { name: 'run', runId: null, dispatchId: dispatchId, status: 'loading', dispatchStatus: 'loading', runStatus: '' };
    setShell('run');
    refreshSidebar('run', null);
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
      viewState.dispatchStatus = dispatch.status;
      viewState.taskId = dispatch.taskId;
      app.innerHTML =
        '<p><a href="#/">← Dashboard</a> <a href="#/projects/' +
        encodeURIComponent(task.projectId || '') + '">← Project</a></p>' +
        '<h1>Run</h1>' +
        '<div class="run-view">' +
        '<section class="card run-section"><div class="row"><span>Dispatch: <code>' +
        escapeHtml(dispatch.id) + '</code></span>' +
        '<span>Task: <strong>' + escapeHtml(task.title || dispatch.taskId) + '</strong></span>' +
        '<span>Status: <strong id="run-status">' + escapeHtml(dispatch.status) +
        '</strong></span></div>' +
        '<div class="row" id="run-actions"><button id="cancel-run" type="button" aria-label="Cancel run">Cancel</button> ' +
        '<button id="retry-run" type="button" aria-label="Retry run" style="display:none">Retry</button></div>' +
        '<p class="error" id="run-action-error" role="alert"></p>' +
        '<p class="muted" id="run-latency">live · waiting for first event</p></section>' +
        '<section class="card run-section"><h2>Evidence</h2>' +
        '<div id="run-evidence"><p class="muted">Waiting for the run to finish…</p></div></section>' +
        '<section class="card run-section"><h2>Log tail</h2>' +
        '<div class="log-tail" id="log-tail" data-placeholder="1">Waiting for the worker to claim this dispatch…</div></section>' +
        '</div>';
      updateRunActions();
      document.getElementById('cancel-run').addEventListener('click', function () {
        var errorEl = document.getElementById('run-action-error');
        errorEl.textContent = '';
        // AC9: cancel the queued/running dispatch, render cancelled without reload.
        api('POST', '/api/v1/dispatches/' + encodeURIComponent(dispatchId) + '/cancel')
          .then(function (cancelRes) {
            if (viewState.name !== 'run' || viewState.dispatchId !== dispatchId) return;
            if (cancelRes.status === 200) {
              setRunState('cancelled', cancelRes.body && cancelRes.body.run ? cancelRes.body.run : null);
              setRunStatus('cancelled');
              updateRunActions();
            } else {
              errorEl.textContent =
                (cancelRes.body && cancelRes.body.message) || 'Cancel failed.';
            }
          })
          .catch(function (err) {
            errorEl.textContent = String((err && err.message) || err);
          });
      });
      document.getElementById('retry-run').addEventListener('click', function () {
        var errorEl = document.getElementById('run-action-error');
        errorEl.textContent = '';
        var retryTaskId = viewState.taskId || (dispatch && dispatch.taskId);
        // AC7: retry a failed run by creating a new dispatch for the same task.
        api('POST', '/api/v1/tasks/' + encodeURIComponent(retryTaskId) + '/dispatch', {})
          .then(function (retryRes) {
            if (retryRes.status === 201 && retryRes.body) {
              go('#/runs/' + encodeURIComponent(retryRes.body.id));
            } else {
              errorEl.textContent =
                (retryRes.body && retryRes.body.message) || 'Retry failed.';
            }
          })
          .catch(function (err) {
            errorEl.textContent = String((err && err.message) || err);
          });
      });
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
