/**
 * Facebook Post Scraper Pro — Background Service Worker
 * 
 * Responsibilities:
 * 1. State management (which tab is scraping, session tracking)
 * 2. Badge updates (live post count on extension icon)
 * 3. Message routing between popup <-> content script
 * 4. Session lifecycle (create on start, finalize on stop)
 */

// ─── Utility: Generate unique session ID ─────────────────────────
function generateSessionId() {
    return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}

// ─── Badge Helpers ───────────────────────────────────────────────
function setBadgeActive(count) {
    chrome.action.setBadgeBackgroundColor({ color: '#22c55e' }); // green
    chrome.action.setBadgeText({ text: String(count) });
}

function setBadgeIdle() {
    chrome.action.setBadgeText({ text: '' });
}

// ─── Message Handler ─────────────────────────────────────────────
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'startScraping') {
        handleStart(request.tabId).then(sendResponse);
        return true; // async
    }

    if (request.action === 'stopScraping') {
        handleStop().then(sendResponse);
        return true;
    }

    if (request.action === 'getState') {
        chrome.storage.local.get('scraperState', (data) => {
            sendResponse(data.scraperState || { isActive: false });
        });
        return true;
    }

    if (request.action === 'postUpdate') {
        // Content script reports a new post count
        const count = request.count || 0;
        setBadgeActive(count);

        // Update session postCount
        chrome.storage.local.get('scraperState', (data) => {
            const state = data.scraperState;
            if (state && state.isActive) {
                updateSessionCount(state.sessionId, count);
            }
        });
    }

    if (request.action === 'updatePageName') {
        const { sessionId, name } = request;
        updateSessionName(sessionId, name);
    }

    if (request.action === 'deleteSession') {
        handleDeleteSession(request.sessionId).then(sendResponse);
        return true;
    }

    if (request.action === 'clearAllHistory') {
        handleClearAll().then(sendResponse);
        return true;
    }
});

// ─── Start Scraping ──────────────────────────────────────────────
async function handleStart(tabId) {
    const sessionId = generateSessionId();

    let tab;
    try {
        tab = await chrome.tabs.get(tabId);
    } catch (e) {
        return { status: 'error', message: 'Tab not found.' };
    }

    const pageUrl = tab.url || '';
    const pageName = extractPageName(tab.title || '', pageUrl);

    const session = {
        id: sessionId,
        pageUrl: pageUrl,
        pageName: pageName,
        startedAt: new Date().toISOString(),
        stoppedAt: null,
        postCount: 0
    };

    const scraperState = {
        isActive: true,
        tabId: tabId,
        sessionId: sessionId,
        startedAt: session.startedAt
    };

    // Get existing sessions
    const data = await chrome.storage.local.get('sessions');
    const sessions = data.sessions || [];
    sessions.unshift(session); // newest first

    // Save state, session list, and empty post array for this session
    await chrome.storage.local.set({
        scraperState: scraperState,
        sessions: sessions,
        [`posts_${sessionId}`]: []
    });

    // Tell content script to start
    try {
        await chrome.tabs.sendMessage(tabId, {
            action: 'start',
            sessionId: sessionId
        });
        setBadgeActive(0);
        return { status: 'started', sessionId: sessionId };
    } catch (e) {
        // If sending message fails, content script is likely not ready/injected.
        console.warn('[Background] Failed to start content script:', e);

        // Clean up the invalid state immediately
        await chrome.storage.local.set({ scraperState: { isActive: false } });

        return {
            status: 'error',
            message: 'Refresh the Facebook page first! (Content script not ready)'
        };
    }
}

// ─── Stop Scraping ───────────────────────────────────────────────
async function handleStop() {
    const data = await chrome.storage.local.get('scraperState');
    const state = data.scraperState;
    if (!state || !state.isActive) {
        return { status: 'already_stopped' };
    }

    // Tell content script to stop
    // We try/catch this because if the tab is closed, this throws an error.
    try {
        await chrome.tabs.sendMessage(state.tabId, { action: 'stop' });
    } catch (e) {
        // Expected if tab is closed or navigated away
        console.log('[Background] Content script unreachable during stop (normal).');
    }

    // Finalize session
    const sessData = await chrome.storage.local.get('sessions');
    const sessions = sessData.sessions || [];
    const session = sessions.find(s => s.id === state.sessionId);
    if (session) {
        session.stoppedAt = new Date().toISOString();
        // Get final count from stored posts
        const postData = await chrome.storage.local.get(`posts_${state.sessionId}`);
        session.postCount = (postData[`posts_${state.sessionId}`] || []).length;
    }

    // Clear active state
    await chrome.storage.local.set({
        scraperState: { isActive: false },
        sessions: sessions
    });

    setBadgeIdle();
    return { status: 'stopped', postCount: session ? session.postCount : 0 };
}

// ─── Update Session Post Count ───────────────────────────────────
async function updateSessionCount(sessionId, count) {
    const data = await chrome.storage.local.get('sessions');
    const sessions = data.sessions || [];
    const session = sessions.find(s => s.id === sessionId);
    if (session) {
        session.postCount = count;
        await chrome.storage.local.set({ sessions: sessions });
    }
}

// ─── Update Session Name ─────────────────────────────────────────
async function updateSessionName(sessionId, name) {
    const data = await chrome.storage.local.get('sessions');
    const sessions = data.sessions || [];
    const session = sessions.find(s => s.id === sessionId);
    if (session && name) {
        session.pageName = name; // Update with better name from content script
        await chrome.storage.local.set({ sessions: sessions });
    }
}

// ─── Delete Single Session ───────────────────────────────────────
async function handleDeleteSession(sessionId) {
    const data = await chrome.storage.local.get('sessions');
    let sessions = data.sessions || [];
    sessions = sessions.filter(s => s.id !== sessionId);
    await chrome.storage.local.set({ sessions: sessions });
    await chrome.storage.local.remove(`posts_${sessionId}`);
    return { status: 'deleted' };
}

// ─── Clear All History ───────────────────────────────────────────
async function handleClearAll() {
    const data = await chrome.storage.local.get('sessions');
    const sessions = data.sessions || [];

    // Remove all post keys
    const keysToRemove = sessions.map(s => `posts_${s.id}`);
    if (keysToRemove.length > 0) {
        await chrome.storage.local.remove(keysToRemove);
    }

    await chrome.storage.local.set({
        sessions: [],
        scraperState: { isActive: false }
    });

    setBadgeIdle();
    return { status: 'cleared' };
}

// ─── Helpers ─────────────────────────────────────────────────────
function extractPageName(title, url) {
    // Remove " | Facebook" or " - Facebook" suffix
    let name = title.replace(/\s*[\|–-]\s*Facebook.*$/i, '').trim();
    if (!name) {
        // Fallback: extract from URL
        try {
            const u = new URL(url);
            name = u.pathname.replace(/\//g, '') || u.hostname;
        } catch (e) {
            name = 'Unknown Page';
        }
    }
    return name;
}

// ─── Tab Close Detection ─────────────────────────────────────────
// If the tab being scraped is closed, auto-stop
chrome.tabs.onRemoved.addListener(async (tabId) => {
    const data = await chrome.storage.local.get('scraperState');
    const state = data.scraperState;
    if (state && state.isActive && state.tabId === tabId) {
        await handleStop();
        console.log('[Background] Scraping stopped: tab was closed.');
    }
});

// ─── Extension Install/Update ────────────────────────────────────
chrome.runtime.onInstalled.addListener(() => {
    console.log('[FB Scraper Pro] Extension installed/updated.');

    // Clear potentially stuck active state on update
    chrome.storage.local.get('scraperState', (data) => {
        if (data.scraperState && data.scraperState.isActive) {
            console.log('[Background] Resetting stuck active state on update.');
            chrome.storage.local.set({ scraperState: { isActive: false } });
        }
    });

    setBadgeIdle();
});
