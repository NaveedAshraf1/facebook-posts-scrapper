/**
 * Facebook Post Scraper Pro — Content Script
 * 
 * Runs on Facebook pages. Handles:
 * 1. Scrolling + scraping posts from the DOM
 * 2. Expanding "See more" buttons
 * 3. Saving posts to chrome.storage.local immediately (persistent)
 * 4. Reporting progress to background service worker
 * 5. Auto-resuming if extension was mid-scrape when page reloaded
 */

let isScraping = false;
let currentSessionId = null;
let posts = []; // In-memory mirror for dedup speed
let knownHashes = new Set();
let heartBeatInterval = null;
let noNewPostsConsecutive = 0;
let originalTitle = "";

// ─── Initialize ──────────────────────────────────────────────────
// Check connection immediately. If invalid, this script is an orphan.
try {
    if (!chrome.runtime?.id) throw new Error('Context invalid at startup');
    console.log('[FB Scraper Pro] Content script injected.');
    checkAutoResume();
} catch (e) {
    console.warn('[FB Scraper Pro] Orphaned content script detected. Stopping.');
}

// ─── Message Listener ────────────────────────────────────────────
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    // If we receive a message, we are connected.
    if (!chrome.runtime?.id) return;

    if (request.action === 'start') {
        if (!isScraping) {
            isScraping = true;
            currentSessionId = request.sessionId;
            posts = [];
            knownHashes.clear();
            noNewPostsConsecutive = 0;
            console.log('[FB Scraper Pro] Scraping started. Session:', currentSessionId);
            startHeartbeat();
            scrapeLoop();
        }
        sendResponse({ status: 'started' });
    } else if (request.action === 'stop') {
        stopScraping();
        sendResponse({ status: 'stopped' });
    } else if (request.action === 'getStatus') {
        sendResponse({
            isScraping: isScraping,
            postCount: posts.length,
            sessionId: currentSessionId
        });
    } else if (request.action === 'ping') {
        sendResponse({ status: 'pong' });
    }

    return true; // Keep channel open for async responses if needed
});

// ─── Control Logic ───────────────────────────────────────────────
function stopScraping() {
    isScraping = false;
    currentSessionId = null;
    if (heartBeatInterval) clearInterval(heartBeatInterval);
    if (originalTitle) document.title = originalTitle; // Restore title
    console.log('[FB Scraper Pro] Scraping stopped.');
}

function startHeartbeat() {
    if (heartBeatInterval) clearInterval(heartBeatInterval);
    heartBeatInterval = setInterval(() => {
        if (!chrome.runtime?.id) {
            console.warn('[FB Scraper Pro] Context invalidated during heartbeat. Stopping.');
            stopScraping();
            return;
        }
    }, 1000);
}

// ─── Auto-Resume on Page Load ────────────────────────────────────
async function checkAutoResume() {
    if (!chrome.runtime?.id) return;

    try {
        const data = await chrome.storage.local.get('scraperState');
        const state = data.scraperState;
        if (state && state.isActive) {
            console.log('[FB Scraper Pro] Detected active session. Auto-resuming...');
            isScraping = true;
            currentSessionId = state.sessionId;

            // Load existing posts for dedup
            const postData = await chrome.storage.local.get(`posts_${currentSessionId}`);
            const existingPosts = postData[`posts_${currentSessionId}`] || [];
            posts = existingPosts;
            existingPosts.forEach(p => {
                knownHashes.add(p.hash);
            });

            startHeartbeat();
            scrapeLoop();
        }
    } catch (e) {
        if (e.message.includes('context invalidated')) {
            console.warn('[FB Scraper Pro] Extension context invalidated. Stopping.');
            stopScraping();
        } else {
            console.warn('[FB Scraper Pro] Auto-resume check failed:', e);
        }
    }
}

// ─── Main Scrape Loop ────────────────────────────────────────────
async function scrapeLoop() {
    // 1. Critical Safety Check
    if (!isScraping || !chrome.runtime?.id) {
        stopScraping();
        return;
    }

    try {
        // 2. Perform Actions
        window.scrollBy(0, 800);
        await sleep(2000);

        if (!isScraping || !chrome.runtime?.id) return;

        // Try to update page name (once) if we haven't found a good one yet
        if (posts.length === 0 || posts.length % 5 === 0) {
            const pageName = getAccuratePageName();
            if (pageName && chrome.runtime?.id) {
                chrome.runtime.sendMessage({
                    action: 'updatePageName',
                    sessionId: currentSessionId,
                    name: pageName
                }).catch(() => { });
            }
        }

        await expandSeeMore();
        const newCount = await extractAndSavePosts();

        // ─── Auto-Stop / Network Resilience ──────────────────────────────
        if (newCount === 0) {
            noNewPostsConsecutive++;
            console.log(`[FB Scraper Pro] No new posts. Attempt ${noNewPostsConsecutive}/6`);

            // Check network status
            if (!navigator.onLine) {
                console.warn('[FB Scraper Pro] Network offline! Waiting...');
                noNewPostsConsecutive = 0; // Reset counter so we don't stop while offline
                await sleep(5000); // Wait longer
                if (isScraping) setTimeout(scrapeLoop, 1000);
                return;
            }

            if (noNewPostsConsecutive >= 6) {
                // Determine if we should reload (to fix stuck network/DOM) or stop (end of feed)
                // We use sessionStorage to track if we just reloaded for this reason
                const hasReloaded = sessionStorage.getItem('fb_scraper_reloaded');

                if (!hasReloaded) {
                    console.log('[FB Scraper Pro] Stuck? Attempting to reload page to resume...');
                    sessionStorage.setItem('fb_scraper_reloaded', 'true');
                    window.location.reload();
                    return;
                } else {
                    console.log('[FB Scraper Pro] End of feed reached (or stuck after reload). Stopping.');
                    sessionStorage.removeItem('fb_scraper_reloaded');

                    if (chrome.runtime?.id) {
                        chrome.runtime.sendMessage({ action: 'stopScraping' }).catch(() => { });
                    }
                    stopScraping();
                    return;
                }
            }
        } else {
            noNewPostsConsecutive = 0;
            sessionStorage.removeItem('fb_scraper_reloaded'); // Reset reload flag if we found posts
        }

        // 3. Report Progress (safely)
        if (newCount > 0 && chrome.runtime?.id) {
            // Update Tab Title
            const count = posts.length;
            if (!originalTitle) originalTitle = document.title;
            document.title = `(${count}) ${originalTitle.replace(/^\(\d+\)\s*/, '')}`;

            chrome.runtime.sendMessage({
                action: 'postUpdate',
                count: count
            }).catch(e => {
                // Background worker might be sleeping or context invalid
                if (e.message.includes('context invalidated')) stopScraping();
            });
        }

        // 4. Continue Loop
        if (isScraping) {
            setTimeout(scrapeLoop, 2000);
        }

    } catch (e) {
        console.warn('[FB Scraper Pro] Loop error:', e);
        if (e.message.includes('context invalidated')) stopScraping();
    }
}

// ─── Expand "See More" Buttons ───────────────────────────────────
async function expandSeeMore() {
    try {
        const buttons = document.querySelectorAll('div[role="button"]');
        let clickedCount = 0;
        buttons.forEach(btn => {
            if (btn.innerText && btn.innerText.includes("See more")) {
                btn.click();
                clickedCount++;
            }
        });

        if (clickedCount > 0) {
            // console.log(`[FB Scraper Pro] Expanded ${clickedCount} "See more" buttons.`);
            await sleep(1500);
        }
    } catch (e) {
        console.warn('[FB Scraper Pro] expandSeeMore error:', e);
    }
}

// ─── Extract Posts and Save to Storage ───────────────────────────
async function extractAndSavePosts() {
    const messageBlocks = document.querySelectorAll('div[data-ad-comet-preview="message"]');
    let newPostCount = 0;

    for (const block of messageBlocks) {
        let text = block.innerText;
        if (!text || text.trim().length < 5) continue;

        const hash = simpleHash(text);
        if (knownHashes.has(hash)) continue;

        // Find article container
        let article = block.closest('div[role="article"]');
        if (!article) {
            let parent = block.parentElement;
            for (let i = 0; i < 7; i++) {
                if (!parent) break;
                if (parent.querySelector('svg title')) {
                    article = parent;
                }
                parent = parent.parentElement;
            }
            if (!article && block.parentElement?.parentElement?.parentElement) {
                article = block.parentElement.parentElement.parentElement.parentElement;
            }
        }
        // this is a comment to see if the error is still on line 200 or not 
        let timestamp = "Unknown";
        let postUrl = "";

        if (article) {
            const result = extractTimestampAndUrl(article);
            timestamp = result.timestamp;
            postUrl = result.url;
        }

        const post = {
            hash: hash,
            text: text,
            date: timestamp,
            url: postUrl,
            scrapedAt: new Date().toISOString()
        };

        posts.push(post);
        knownHashes.add(hash);
        newPostCount++;

        console.log(`[FB Scraper Pro] New post #${posts.length}: ${text.substring(0, 40)}...`);
    }

    // Save with safety check
    if (newPostCount > 0 && currentSessionId && chrome.runtime?.id) {
        try {
            await chrome.storage.local.set({ [`posts_${currentSessionId}`]: posts });
        } catch (e) {
            if (e.message.includes('context invalidated')) {
                stopScraping();
            } else {
                console.error('[FB Scraper Pro] Failed to save posts:', e);
            }
        }
    }

    return newPostCount;
}

// ─── Extract Timestamp & URL from Article ────────────────────────
function extractTimestampAndUrl(article) {
    let bestLink = null;
    let bestTimestamp = "";

    let postUrl = "";

    try {
        const privacyTitles = ["Shared with Public", "Shared with Friends", "Custom", "Public", "Friends", "Only me"];
        const svgs = Array.from(article.querySelectorAll('svg'));
        const privacyIcon = svgs.find(svg => {
            const title = svg.querySelector('title');
            return title && privacyTitles.some(t => title.textContent.includes(t));
        });

        const links = Array.from(article.querySelectorAll('a'));
        const permalinkPatterns = [/\/posts\//, /\/videos\//, /\/photos\//, /\/permalink\//, /\/story\.php/, /\/watch\//, /\/reel\//];

        const candidates = links.filter(l => {
            const h = l.href;
            return h && permalinkPatterns.some(p => p.test(h)) && !h.includes("hashtag") && !h.includes("php?id=");
        });

        if (privacyIcon) {
            const predecessors = candidates.filter(c => (c.compareDocumentPosition(privacyIcon) & 4));
            if (predecessors.length > 0) {
                bestLink = predecessors[predecessors.length - 1];
            } else if (candidates.length > 0) {
                bestLink = candidates[0];
            }
        } else {
            if (candidates.length > 0) bestLink = candidates[0];
        }

        if (bestLink) {
            postUrl = bestLink.href;

            // 1. Aria-LabelledBy
            const labelledElement = bestLink.getAttribute('aria-labelledby') ? bestLink : bestLink.querySelector('[aria-labelledby]');
            if (labelledElement) {
                const id = labelledElement.getAttribute('aria-labelledby');
                const targetEl = document.getElementById(id);
                if (targetEl) {
                    bestTimestamp = targetEl.innerText;
                }
            }

            // 2. Aria-Label
            if (!bestTimestamp) {
                const label = bestLink.getAttribute('aria-label');
                if (label && /\d/.test(label) && (label.includes(" at ") || label.includes(","))) {
                    bestTimestamp = label;
                }
            }

            // 3. InnerText fallback
            if (!bestTimestamp) {
                const text = bestLink.innerText.trim();
                if (text.length > 1 && text.length < 30 && !text.includes("\n")) {
                    bestTimestamp = text;
                }
            }
        }

        // Refine URL
        if (postUrl) {
            const urlObj = new URL(postUrl);
            if (!postUrl.includes("story.php")) {
                postUrl = urlObj.origin + urlObj.pathname;
            }
        }
    } catch (e) {
        // Ignore extraction errors
    }

    return {
        timestamp: bestTimestamp || "Unknown",
        url: postUrl || ""
    };
}

// ─── Utilities ───────────────────────────────────────────────────
function getAccuratePageName() {
    try {
        const h1 = document.querySelector('h1');
        if (h1) return h1.innerText.trim();

        // Fallback to title but clean it
        return document.title.replace(/\s*[\|–-]\s*Facebook.*$/i, '').trim();
    } catch (e) {
        return null;
    }
}

function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

function simpleHash(str) {
    return str.substring(0, 150);
}
