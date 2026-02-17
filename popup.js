/**
 * Facebook Post Scraper Pro — Popup Script
 * 
 * Handles:
 * 1. Tab switching (Scraper / History)
 * 2. Start/Stop scraping via background service worker
 * 3. Live preview updates from storage changes
 * 4. History rendering with download/delete per session
 * 5. Download All / Clear All
 */

// ─── DOM References ──────────────────────────────────────────────
const actionBtn = document.getElementById('actionBtn');
const statusDot = document.getElementById('statusDot');
const statusText = document.getElementById('statusText');
const statusCount = document.getElementById('statusCount');
const previewArea = document.getElementById('previewArea');
const historyList = document.getElementById('historyList');
const historyBadge = document.getElementById('historyBadge');
const downloadAllBtn = document.getElementById('downloadAllBtn');
const clearAllBtn = document.getElementById('clearAllBtn');
const tabBtns = document.querySelectorAll('.tab-btn');

let isRunning = false;
let currentSessionId = null;
let previewCount = 0;

// ─── Tab Navigation ──────────────────────────────────────────────
tabBtns.forEach(btn => {
    btn.addEventListener('click', () => {
        tabBtns.forEach(b => b.classList.remove('active'));
        btn.classList.add('active');

        document.querySelectorAll('.tab-content').forEach(tc => tc.classList.remove('active'));
        document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');

        if (btn.dataset.tab === 'history') {
            loadHistory();
        }
    });
});

// ─── Initialize ──────────────────────────────────────────────────
(async function init() {
    // Check current state from background
    chrome.runtime.sendMessage({ action: 'getState' }, (state) => {
        if (chrome.runtime.lastError) return;
        if (state && state.isActive) {
            isRunning = true;
            currentSessionId = state.sessionId;
            updateBtnUI();
            loadCurrentPreview();
        }
    });

    // Load history count for badge
    const data = await chrome.storage.local.get('sessions');
    const sessions = data.sessions || [];
    if (sessions.length > 0) {
        historyBadge.textContent = sessions.length;
        historyBadge.style.display = 'inline-block';
    }
})();

// ─── Start / Stop ────────────────────────────────────────────────
actionBtn.addEventListener('click', () => {
    if (!isRunning) {
        startScraping();
    } else {
        stopScraping();
    }
});

function startScraping() {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
        if (!tabs[0]) return;

        // Check if we're on Facebook
        if (!tabs[0].url || !tabs[0].url.includes('facebook.com')) {
            statusText.textContent = '⚠ Open a Facebook page first!';
            statusText.style.color = '#fbbf24';
            return;
        }

        chrome.runtime.sendMessage({ action: 'startScraping', tabId: tabs[0].id }, (response) => {
            if (chrome.runtime.lastError) {
                console.error('[Popup] Message error:', chrome.runtime.lastError);
                statusText.textContent = '❌ Connection lost. Refresh the FB page.';
                return;
            }

            if (!response) {
                statusText.textContent = '❌ Background service not responding.';
                return;
            }

            if (response.status === 'error') {
                statusText.textContent = '❌ ' + response.message;
                return;
            }

            isRunning = true;
            currentSessionId = response.sessionId;
            previewCount = 0;
            previewArea.innerHTML = '<div class="preview-empty">Waiting for posts...</div>';
            statusCount.textContent = '0';
            updateBtnUI();
        });
    });
}

function stopScraping() {
    chrome.runtime.sendMessage({ action: 'stopScraping' }, (response) => {
        isRunning = false;
        updateBtnUI();

        if (response && response.postCount !== undefined) {
            statusText.textContent = `✅ Saved ${response.postCount} posts`;
            statusCount.textContent = String(response.postCount);
        } else {
            statusText.textContent = '✅ Stopped & saved.';
        }

        // Refresh history badge
        chrome.storage.local.get('sessions', (data) => {
            const sessions = data.sessions || [];
            historyBadge.textContent = sessions.length;
            historyBadge.style.display = 'inline-block';
        });
    });
}

function updateBtnUI() {
    if (isRunning) {
        actionBtn.textContent = '⏹ Stop & Save';
        actionBtn.className = 'action-btn btn-stop-style';
        statusDot.classList.add('active');
        statusText.textContent = 'Scraping in progress...';
    } else {
        actionBtn.textContent = '▶ Start Scraping';
        actionBtn.className = 'action-btn btn-start-style';
        statusDot.classList.remove('active');
    }
}

// ─── Live Preview (Poll Storage) ─────────────────────────────────
// Poll every 3s to update preview while scraping
let previewInterval = null;

function startPreviewPolling() {
    if (previewInterval) clearInterval(previewInterval);
    previewInterval = setInterval(() => {
        if (isRunning && currentSessionId) {
            loadCurrentPreview();
        } else {
            clearInterval(previewInterval);
        }
    }, 3000);
}

async function loadCurrentPreview() {
    if (!currentSessionId) return;
    const data = await chrome.storage.local.get(`posts_${currentSessionId}`);
    const posts = data[`posts_${currentSessionId}`] || [];

    statusCount.textContent = String(posts.length);

    if (posts.length === 0) {
        previewArea.innerHTML = '<div class="preview-empty">Waiting for posts...</div>';
        return;
    }

    // Show last 15 posts (newest first)
    const recent = posts.slice(-15).reverse();
    previewArea.innerHTML = recent.map((p, i) => {
        const num = posts.length - i;
        const text = p.text || "[No Text]";
        const preview = text.substring(0, 80) + (text.length > 80 ? '...' : '');
        return `<div class="preview-item"><span class="num">#${num}</span> ${escapeHtml(preview)}</div>`;
    }).join('');
}

// Start polling on init if active
setTimeout(() => {
    if (isRunning) startPreviewPolling();
}, 1000);

// ─── Storage Change Listener ─────────────────────────────────────
chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;

    if (currentSessionId && changes[`posts_${currentSessionId}`]) {
        const posts = changes[`posts_${currentSessionId}`].newValue || [];
        statusCount.textContent = String(posts.length);
    }

    if (changes.sessions) {
        const sessions = changes.sessions.newValue || [];
        historyBadge.textContent = sessions.length;
        historyBadge.style.display = sessions.length > 0 ? 'inline-block' : 'none';
    }
});

// ─── History Tab ─────────────────────────────────────────────────
async function loadHistory() {
    const data = await chrome.storage.local.get('sessions');
    const sessions = data.sessions || [];

    if (sessions.length === 0) {
        historyList.innerHTML = `
            <div class="history-empty">
                <div class="icon-big">📂</div>
                No scraping history yet.<br>Start scraping to see sessions here.
            </div>`;
        return;
    }

    historyList.innerHTML = sessions.map(s => {
        const startDate = new Date(s.startedAt);
        const dateStr = startDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
        const timeStr = startDate.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
        const status = s.stoppedAt ? '✅ Completed' : '🔄 In Progress';

        return `
            <div class="session-card" data-id="${s.id}">
                <div class="session-header">
                    <div class="session-name">${escapeHtml(s.pageName || 'Unknown Page')}</div>
                    <div class="session-count">${s.postCount} posts</div>
                </div>
                <div class="session-meta">
                    <span>📅 ${dateStr} at ${timeStr}</span>
                    <span>${status}</span>
                </div>
                <div class="session-actions">
                    <button class="btn-download" data-action="download" data-id="${s.id}" data-name="${escapeHtml(s.pageName || 'posts')}">⬇ Download</button>
                    <button class="btn-delete" data-action="delete" data-id="${s.id}">🗑 Delete</button>
                </div>
            </div>`;
    }).join('');
}

// ─── History Event Delegation ────────────────────────────────────
historyList.addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;

    const action = btn.dataset.action;
    const id = btn.dataset.id;

    if (action === 'download') {
        const name = btn.dataset.name;
        downloadSession(id, name);
    } else if (action === 'delete') {
        deleteSession(id);
    }
});

// ─── Download Session ────────────────────────────────────────────
async function downloadSession(sessionId, pageName) {
    const data = await chrome.storage.local.get(`posts_${sessionId}`);
    const posts = data[`posts_${sessionId}`] || [];

    // Remove internal hash from output
    const cleanPosts = posts.map(({ hash, ...rest }) => rest);

    const jsonContent = JSON.stringify(cleanPosts, null, 2);
    const blob = new Blob([jsonContent], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const safeName = (pageName || 'facebook_data').replace(/[^a-z0-9\u00C0-\u00FF \-_]/gi, '_').replace(/_+/g, '_');
    const dateStr = new Date().toISOString().slice(0, 10);

    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName}_${dateStr}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// ─── Delete Session ──────────────────────────────────────────────
async function deleteSession(sessionId) {
    chrome.runtime.sendMessage({ action: 'deleteSession', sessionId: sessionId }, () => {
        loadHistory();
    });
}



// ─── Download All ────────────────────────────────────────────────
downloadAllBtn.addEventListener('click', async () => {
    const data = await chrome.storage.local.get(null); // Get everything
    const sessions = data.sessions || [];

    if (sessions.length === 0) {
        statusText.textContent = 'No history to download.';
        return;
    }

    const allData = sessions.map(s => {
        const posts = (data[`posts_${s.id}`] || []).map(({ hash, ...rest }) => rest);
        return {
            session: {
                pageName: s.pageName,
                pageUrl: s.pageUrl,
                startedAt: s.startedAt,
                stoppedAt: s.stoppedAt,
                postCount: s.postCount
            },
            posts: posts
        };
    });

    const jsonContent = JSON.stringify(allData, null, 2);
    const blob = new Blob([jsonContent], { type: 'application/json' });
    const url = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = `fb_all_sessions_${Date.now()}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
});

// ─── Clear All ───────────────────────────────────────────────────
clearAllBtn.addEventListener('click', () => {
    if (confirm('Are you sure you want to delete ALL scraping history? This cannot be undone.')) {
        chrome.runtime.sendMessage({ action: 'clearAllHistory' }, () => {
            loadHistory();
            historyBadge.style.display = 'none';
            statusText.textContent = 'History cleared.';
        });
    }
});

// ─── Utility ─────────────────────────────────────────────────────
function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}
