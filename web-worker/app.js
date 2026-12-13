(function () {
  'use strict';
  /* Read-only worker monitoring SPA (no build step, no dependencies).
   * Hash routes: `#/` overview, `#/jobs`, `#/history`, `#/schedules`,
   * `#/config`. Polls the snapshot APIs every 5s while visible. The UI
   * only reads: every request below is a plain GET of a status endpoint.
   */
  var TOKEN_KEY = 'workerUiToken';
  var POLL_MS = 5000;
  var app = document.getElementById('app');
  var connIndicator = document.getElementById('conn-indicator');
  var connIndicatorText = document.getElementById('conn-indicator-text');
  var navLinks = {
    overview: document.getElementById('nav-overview'),
    jobs: document.getElementById('nav-jobs'),
    history: document.getElementById('nav-history'),
    schedules: document.getElementById('nav-schedules'),
    config: document.getElementById('nav-config')
  };

  function authHeaders(token) {
    var headers = {};
    if (token) {
      headers.Authorization = 'Bearer ' + token;
    }
    return headers;
  }

  // Prompt for the UI token once per session; reuse the sessionStorage
  // copy on subsequent requests until the server rejects it.
  function promptForToken() {
    var entered = prompt('Enter the worker UI token');
    var token = entered ? entered.trim() : '';
    if (token) {
      sessionStorage.setItem(TOKEN_KEY, token);
    }
    return token;
  }

  async function apiGet(path) {
    var token = sessionStorage.getItem(TOKEN_KEY);
    var response = await fetch(path, { headers: authHeaders(token) });
    if (response.status === 401 && !token) {
      token = promptForToken();
      if (token) {
        response = await fetch(path, { headers: authHeaders(token) });
      }
    }
    return response;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function formatDuration(ms) {
    if (ms === null || ms === undefined || Number.isNaN(Number(ms)) || Number(ms) < 0) {
      return '—';
    }
    var totalSeconds = Math.floor(Number(ms) / 1000);
    var days = Math.floor(totalSeconds / 86400);
    var hours = Math.floor((totalSeconds % 86400) / 3600);
    var minutes = Math.floor((totalSeconds % 3600) / 60);
    var seconds = totalSeconds % 60;
    if (days > 0) return days + 'd ' + hours + 'h';
    if (hours > 0) return hours + 'h ' + minutes + 'm';
    if (minutes > 0) return minutes + 'm ' + seconds + 's';
    return seconds + 's';
  }

  function elapsedSince(iso) {
    if (!iso) return '—';
    var started = Date.parse(iso);
    if (Number.isNaN(started)) return '—';
    return formatDuration(Date.now() - started);
  }

  function textOrDash(value) {
    if (value === null || value === undefined || value === '') return '—';
    return escapeHtml(value);
  }

  function chip(text, statusClass) {
    return '<span class="status status-' + escapeHtml(statusClass) + '">' +
      escapeHtml(text) + '</span>';
  }

  function field(label, valueHtml) {
    return '<p><span class="muted">' + escapeHtml(label) + ':</span> ' + valueHtml + '</p>';
  }

  function renderMessage(text) {
    if (!app) return;
    app.innerHTML = '<h1>Worker monitoring</h1><p>' + escapeHtml(text) + '</p>';
  }

  async function loadJson(path) {
    try {
      var response = await apiGet(path);
      if (response.status === 401) {
        sessionStorage.removeItem(TOKEN_KEY);
        renderMessage('Unauthorized — reload to enter the UI token.');
        return null;
      }
      if (!response.ok) {
        renderMessage('Status unavailable (' + response.status + ').');
        return null;
      }
      return await response.json();
    } catch (error) {
      renderMessage('Status unavailable.');
      return null;
    }
  }

  function updateConnIndicator(snapshot) {
    if (!connIndicator || !connIndicatorText || !snapshot) return;
    if (snapshot.connected) {
      connIndicator.classList.remove('is-disconnected');
      connIndicatorText.textContent = 'Connected';
    } else {
      connIndicator.classList.add('is-disconnected');
      connIndicatorText.textContent = 'Disconnected';
    }
  }

  function renderOverview(snapshot) {
    var capabilities = Array.isArray(snapshot.capabilities) && snapshot.capabilities.length
      ? escapeHtml(snapshot.capabilities.join(', '))
      : '<span class="muted">None detected</span>';
    var connection = snapshot.connected
      ? chip('Connected', 'succeeded')
      : chip('Disconnected', 'failed');
    var approval = snapshot.awaitingApproval
      ? chip('Awaiting approval', 'pending')
      : chip('Approved', 'approved');
    var workerId = snapshot.workerId
      ? escapeHtml(snapshot.workerId)
      : '<span class="muted">Not subscribed yet</span>';
    app.innerHTML =
      '<h1>Overview</h1>' +
      '<div class="card">' +
      field('Worker name', textOrDash(snapshot.workerName)) +
      field('Worker id', workerId) +
      field('Orchestrator URL', '<span class="mono">' + textOrDash(snapshot.orchestratorUrl) + '</span>') +
      field('Connection', connection) +
      field('Approval', approval) +
      field('Capabilities', capabilities) +
      field('Slots', escapeHtml(String(snapshot.slotsBusy ?? '—')) + ' busy of ' +
        escapeHtml(String(snapshot.slotsTotal ?? '—')) + ' total (' +
        escapeHtml(String(snapshot.slotsAvailable ?? '—')) + ' available)') +
      field('Uptime', escapeHtml(formatDuration(snapshot.uptimeMs)) +
        ' <span class="muted">(started ' + textOrDash(snapshot.startedAt) + ')</span>') +
      field('Last poll', textOrDash(snapshot.lastPollAt)) +
      field('Last heartbeat', textOrDash(snapshot.lastHeartbeatAt)) +
      '</div>';
  }

  function renderJobs(jobs) {
    if (!jobs.length) {
      app.innerHTML =
        '<h1>Jobs</h1>' +
        '<div class="card"><p class="muted">No jobs running.</p></div>';
      return;
    }
    var cards = jobs.map(function (job) {
      var title = job.title ? escapeHtml(job.title) : escapeHtml(job.taskId || 'Untitled job');
      return '<div class="card">' +
        '<div class="row"><strong>' + title + '</strong> ' + chip('Running', 'running') + '</div>' +
        field('Task id', textOrDash(job.taskId)) +
        field('Agent type', textOrDash(job.agentType)) +
        field('Started at', textOrDash(job.startedAt)) +
        field('Elapsed', escapeHtml(elapsedSince(job.startedAt))) +
        '</div>';
    }).join('');
    app.innerHTML = '<h1>Jobs</h1>' + cards;
  }

  function renderConfig(config) {
    var capabilities = Array.isArray(config.capabilities) && config.capabilities.length
      ? escapeHtml(config.capabilities.join(', '))
      : '<span class="muted">None detected</span>';
    var workerKey = config.workerKeySet || config.workerKey === 'masked'
      ? 'Masked (set)'
      : 'Unset';
    app.innerHTML =
      '<h1>Config</h1>' +
      '<div class="card">' +
      field('Orchestrator URL', '<span class="mono">' + textOrDash(config.orchestratorUrl) + '</span>') +
      field('Data dir', '<span class="mono">' + textOrDash(config.dataDir) + '</span>') +
      field('Poll interval', escapeHtml(formatDuration(config.pollIntervalMs)) +
        ' <span class="muted">(' + escapeHtml(String(config.pollIntervalMs ?? '—')) + ' ms)</span>') +
      field('Heartbeat interval', escapeHtml(formatDuration(config.heartbeatIntervalMs)) +
        ' <span class="muted">(' + escapeHtml(String(config.heartbeatIntervalMs ?? '—')) + ' ms)</span>') +
      field('Slots total', escapeHtml(String(config.slotsTotal ?? '—'))) +
      field('Capabilities', capabilities) +
      field('UI host', '<span class="mono">' + textOrDash(config.uiHost) + '</span>') +
      field('UI port', escapeHtml(String(config.uiPort ?? '—'))) +
      field('Worker key', escapeHtml(workerKey)) +
      '</div>';
  }

  function normalizeRecords(body) {
    if (Array.isArray(body)) return body;
    if (body && Array.isArray(body.records)) return body.records;
    if (body && Array.isArray(body.history)) return body.history;
    if (body && Array.isArray(body.items)) return body.items;
    return [];
  }

  function statusChipFor(status) {
    var known = status === 'succeeded' || status === 'failed' || status === 'cancelled';
    return chip(textOrDash(status), known ? status : 'pending');
  }

  function renderHistory(records) {
    if (!records.length) {
      app.innerHTML =
        '<h1>History</h1>' +
        '<div class="card"><p class="muted">No finished jobs to show yet.</p></div>';
      return;
    }
    var cards = records.map(function (record) {
      var title = record.taskTitle || record.title || record.runId || 'Untitled job';
      var href = '#/history/' + encodeURIComponent(record.runId || '');
      return '<div class="card">' +
        '<div class="row"><strong><a href="' + escapeHtml(href) + '">' + escapeHtml(title) + '</a></strong> ' +
        statusChipFor(record.status) + '</div>' +
        field('Status', statusChipFor(record.status)) +
        field('Agent type', textOrDash(record.agentType)) +
        field('Task id', textOrDash(record.taskId)) +
        field('Finished at', textOrDash(record.finishedAt)) +
        field('Duration', escapeHtml(formatDuration(record.durationMs))) +
        field('Run id', textOrDash(record.runId)) +
        '</div>';
    }).join('');
    app.innerHTML = '<h1>History</h1>' + cards;
  }

  function renderHistoryDetail(record) {
    var title = record.taskTitle || record.title || record.runId || 'Job detail';
    var filesChanged = Array.isArray(record.filesChanged) && record.filesChanged.length
      ? escapeHtml(record.filesChanged.join(', '))
      : '<span class="muted">—</span>';
    var deliveryBranch = record.delivery && record.delivery.branch
      ? String(record.delivery.branch)
      : '—';
    var deliveryPushed = record.delivery && record.delivery.pushed ? 'Yes' : 'No';
    var delivery = escapeHtml(deliveryBranch) +
      ' <span class="muted">(pushed: ' + deliveryPushed + ')</span>';
    var promptText = record.prompt ? escapeHtml(record.prompt) : '—';
    var logText = record.logTail ? escapeHtml(record.logTail) : '—';
    var projectText = record.projectName || record.projectId || '';
    app.innerHTML =
      '<h1>Job detail</h1>' +
      '<p><a href="#/history">Back to history</a></p>' +
      '<div class="card">' +
      '<div class="row"><strong>' + escapeHtml(title) + '</strong> ' + statusChipFor(record.status) + '</div>' +
      field('Status', statusChipFor(record.status)) +
      field('Agent type', textOrDash(record.agentType)) +
      field('Task id', textOrDash(record.taskId)) +
      field('Project', projectText ? escapeHtml(projectText) : '—') +
      field('Dispatch id', textOrDash(record.dispatchId)) +
      field('Run id', textOrDash(record.runId)) +
      field('Started at', textOrDash(record.startedAt)) +
      field('Finished at', textOrDash(record.finishedAt)) +
      field('Duration', escapeHtml(formatDuration(record.durationMs))) +
      field('Exit code', escapeHtml(String(record.exitCode ?? '—'))) +
      field('Result summary', textOrDash(record.summary)) +
      field('Files changed', filesChanged) +
      field('Delivery', delivery) +
      (record.error ? field('Error', textOrDash(record.error)) : '') +
      '</div>' +
      '<div class="card"><h2>Prompt</h2><pre class="log-tail">' + promptText + '</pre></div>' +
      '<div class="card"><h2>Log tail</h2><pre class="log-tail">' + logText + '</pre></div>';
  }

  function renderSchedules(snapshot, records) {
    var durations = records.length
      ? records.map(function (record) {
          var label = record.taskTitle || record.title || record.runId || record.taskId || 'Job';
          return '<div class="card">' +
            '<div class="row"><strong>' + escapeHtml(label) + '</strong> ' + statusChipFor(record.status) + '</div>' +
            field('Finished at', textOrDash(record.finishedAt)) +
            field('Duration', escapeHtml(formatDuration(record.durationMs)) +
              ' <span class="muted">(' + escapeHtml(String(record.durationMs ?? '—')) + ' ms)</span>') +
            field('Run id', textOrDash(record.runId)) +
            '</div>';
        }).join('')
      : '<div class="card"><p class="muted">No recent job durations.</p></div>';
    app.innerHTML =
      '<h1>Schedules</h1>' +
      '<div class="card">' +
      field('Poll interval', escapeHtml(formatDuration(snapshot.pollIntervalMs)) +
        ' <span class="muted">(' + escapeHtml(String(snapshot.pollIntervalMs ?? '—')) + ' ms)</span>') +
      field('Heartbeat interval', escapeHtml(formatDuration(snapshot.heartbeatIntervalMs)) +
        ' <span class="muted">(' + escapeHtml(String(snapshot.heartbeatIntervalMs ?? '—')) + ' ms)</span>') +
      field('Slot capacity', escapeHtml(String(snapshot.slotsTotal ?? '—')) + ' total (' +
        escapeHtml(String(snapshot.slotsBusy ?? '—')) + ' busy, ' +
        escapeHtml(String(snapshot.slotsAvailable ?? '—')) + ' available)') +
      field('Last poll', textOrDash(snapshot.lastPollAt)) +
      field('Last heartbeat', textOrDash(snapshot.lastHeartbeatAt)) +
      '</div>' +
      '<h2>Recent job durations</h2>' +
      durations;
  }

  function currentRoute() {
    var hash = window.location.hash || '#/';
    if (hash.indexOf('#/jobs') === 0) return 'jobs';
    if (hash.indexOf('#/history/') === 0) return 'history-detail';
    if (hash.indexOf('#/history') === 0) return 'history';
    if (hash.indexOf('#/schedules') === 0) return 'schedules';
    if (hash.indexOf('#/config') === 0) return 'config';
    return 'overview';
  }

  function currentRunId() {
    var hash = window.location.hash || '';
    var prefix = '#/history/';
    if (hash.indexOf(prefix) !== 0) return '';
    var rest = hash.slice(prefix.length).split('/')[0] || '';
    try {
      return decodeURIComponent(rest);
    } catch {
      return rest;
    }
  }

  function setActiveNav(route) {
    var navName = route === 'history-detail' ? 'history' : route;
    Object.keys(navLinks).forEach(function (name) {
      var link = navLinks[name];
      if (!link) return;
      if (name === navName) {
        link.setAttribute('aria-current', 'page');
      } else {
        link.removeAttribute('aria-current');
      }
    });
  }

  async function render() {
    if (!app) return;
    var route = currentRoute();
    setActiveNav(route);
    if (route === 'overview') {
      var snapshot = await loadJson('/api/status');
      if (snapshot === null || currentRoute() !== 'overview') return;
      updateConnIndicator(snapshot);
      renderOverview(snapshot);
      return;
    }
    if (route === 'jobs') {
      var body = await loadJson('/api/jobs');
      if (body === null || currentRoute() !== 'jobs') return;
      var jobs = Array.isArray(body) ? body
        : (body && Array.isArray(body.activeJobs) ? body.activeJobs : []);
      renderJobs(jobs);
      return;
    }
    if (route === 'history') {
      var historyBody = await loadJson('/api/history');
      if (historyBody === null || currentRoute() !== 'history') return;
      renderHistory(normalizeRecords(historyBody));
      return;
    }
    if (route === 'history-detail') {
      var runId = currentRunId();
      try {
        var detailResponse = await apiGet('/api/history/' + encodeURIComponent(runId));
        if (currentRoute() !== 'history-detail') return;
        if (detailResponse.status === 401) {
          sessionStorage.removeItem(TOKEN_KEY);
          renderMessage('Unauthorized — reload to enter the UI token.');
          return;
        }
        if (detailResponse.status === 404) {
          app.innerHTML =
            '<h1>Job detail</h1>' +
            '<p><a href="#/history">Back to history</a></p>' +
            '<div class="card"><p class="muted">Job not found: no journal record for run ' +
            escapeHtml(runId || '—') + '.</p></div>';
          return;
        }
        if (!detailResponse.ok) {
          renderMessage('Status unavailable (' + detailResponse.status + ').');
          return;
        }
        var record = await detailResponse.json();
        if (currentRoute() !== 'history-detail') return;
        renderHistoryDetail(record);
      } catch (error) {
        if (currentRoute() === 'history-detail') {
          renderMessage('Status unavailable.');
        }
      }
      return;
    }
    if (route === 'schedules') {
      var schedulesSnapshot = await loadJson('/api/status');
      if (schedulesSnapshot === null || currentRoute() !== 'schedules') return;
      var recentRecords = [];
      try {
        var historyResponse = await apiGet('/api/history?limit=10');
        if (historyResponse.ok) {
          recentRecords = normalizeRecords(await historyResponse.json());
        }
      } catch (error) {
        recentRecords = [];
      }
      if (currentRoute() !== 'schedules') return;
      renderSchedules(schedulesSnapshot, recentRecords);
      return;
    }
    if (route === 'config') {
      var configBody = await loadJson('/api/config');
      if (configBody === null || currentRoute() !== 'config') return;
      renderConfig(configBody);
      return;
    }
    renderMessage('Not found.');
  }

  window.addEventListener('hashchange', function () {
    render();
  });
  setInterval(function () {
    if (document.hidden) return;
    render();
  }, POLL_MS);
  render();
})();
