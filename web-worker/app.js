(function () {
  var TOKEN_KEY = 'workerUiToken';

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

  async function loadStatus() {
    var statusEl = document.getElementById('status');
    var snapshotEl = document.getElementById('snapshot');
    try {
      var response = await apiGet('/api/status');
      if (response.status === 401) {
        sessionStorage.removeItem(TOKEN_KEY);
        if (statusEl) statusEl.textContent = 'Unauthorized — reload to enter the UI token.';
        return;
      }
      if (!response.ok) {
        if (statusEl) statusEl.textContent = 'Status unavailable (' + response.status + ').';
        return;
      }
      var snapshot = await response.json();
      if (statusEl) statusEl.textContent = 'Connected';
      if (snapshotEl) snapshotEl.textContent = JSON.stringify(snapshot, null, 2);
    } catch (error) {
      if (statusEl) statusEl.textContent = 'Status unavailable.';
    }
  }

  loadStatus();
})();
