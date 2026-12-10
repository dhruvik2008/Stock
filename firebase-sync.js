/* ================================================
   VASTRA – Firebase Realtime Sync Layer (Smart Merge)
   Anonymous Auth + Realtime Database
================================================ */

// ── Firebase Config ──────────────────────────────
const firebaseConfig = {
    apiKey: "AIzaSyDwEizmM_UjbRSdAulHt7xSKbCpBTGOIkI",
    authDomain: "vastra-786d6.firebaseapp.com",
    databaseURL: "https://vastra-786d6-default-rtdb.firebaseio.com",
    projectId: "vastra-786d6",
    storageBucket: "vastra-786d6.firebasestorage.app",
    messagingSenderId: "604552274531",
    appId: "1:604552274531:web:643a307dc44d0c9c7c0e56",
    measurementId: "G-N9H2ZVRWHB"
};

// Initialize Firebase
if (!firebase.apps.length) {
    firebase.initializeApp(firebaseConfig);
}
const fbAuth = firebase.auth();
const fbDB = firebase.database();

// ── Data keys to sync ────────────────────────────
// Note: vastra_designs is handled specially via VastraDB
const SYNC_KEYS = [
    'vastra_challans',
    'vastra_packs',
    'vastra_customers',
    'vastra_agents',
    'vastra_invoices',
    'vastra_salesReturns',
    'vastra_categoryTypes',
    'vastra_role_permissions',
    'vastra_supplier'
];

const OBJECT_SYNC_KEYS = new Set(['vastra_role_permissions', 'vastra_supplier']);

function isCollectionSyncKey(key) {
    return key === 'vastra_designs' || (SYNC_KEYS.includes(key) && !OBJECT_SYNC_KEYS.has(key));
}

function safeParseJSON(raw, fallback) {
    if (!raw || typeof raw !== 'string') return fallback;
    try {
        return JSON.parse(raw);
    } catch (e) {
        return fallback;
    }
}

function normalizeCollection(data) {
    if (!data) return [];
    const arr = Array.isArray(data) ? data : (typeof data === 'object' ? Object.values(data) : []);
    return arr.filter(Boolean);
}

function safeWriteLocalStorage(key, valueStr) {
    _suppressFirebaseWrite = true;
    try {
        _originalSetItem(key, valueStr);
        return true;
    } catch (e) {
        console.warn(`LocalStorage write warning for ${key}:`, e);
        return false;
    } finally {
        _suppressFirebaseWrite = false;
    }
}

window._vastraMemStore = window._vastraMemStore || {};

function safeWriteMemoryGlobal(key, parsed) {
    if (key) window._vastraMemStore[key] = parsed;
    switch (key) {
        case 'vastra_challans': if (typeof challans !== 'undefined') challans = parsed; break;
        case 'vastra_salesReturns': if (typeof salesReturns !== 'undefined') salesReturns = parsed; break;
        case 'vastra_customers': if (typeof customers !== 'undefined') customers = parsed; break;
        case 'vastra_agents': if (typeof agents !== 'undefined') agents = parsed; break;
        case 'vastra_invoices': if (typeof invoices !== 'undefined') invoices = parsed; break;
        case 'vastra_categoryTypes': if (typeof categoryTypes !== 'undefined') categoryTypes = parsed; break;
    }
}

// ── State ────────────────────────────────────────
let fbUserId = null;
let fbReady = false;
let fbConnected = false;
let _suppressFirebaseWrite = false; // prevent write loops
let _syncDebounceTimers = {};
let _syncRetryCounters = {};
let _pendingSyncKeys = new Set();
let _pendingDesignSync = false;
let _pendingDesignItems = new Map();
let _listenersStarted = false;
let _pollerStarted = false;
let _lastLocalJSON = {}; // Cache to avoid redundant stringify/parse
let _lastCloudJSON = {}; // Cache raw cloud data to prevent redundant merging & re-renders
let _lastPushedCloudJSON = {}; // Cache last cloud payload pushed by this client

// ── Check if two design arrays have identical data ──
function areDesignListsEqual(listA, listB) {
    if (!listA || !listB) return listA === listB;
    if (listA.length !== listB.length) return false;
    const mapA = new Map();
    for (let i = 0; i < listA.length; i++) {
        const it = listA[i];
        if (it && it.id != null) mapA.set(it.id, it);
    }
    for (let i = 0; i < listB.length; i++) {
        const b = listB[i];
        if (!b || b.id == null) return false;
        const a = mapA.get(b.id);
        if (!a) return false;
        if ((a.updatedAt || 0) !== (b.updatedAt || 0)) return false;
        if (a.name !== b.name || a.price !== b.price || a.deleted !== b.deleted || a.imgSrc !== b.imgSrc || a.size !== b.size || a.hsn !== b.hsn || a.desc !== b.desc || (a.markAs || 'vendor') !== (b.markAs || 'vendor')) return false;
        const catA = (a.categories || []).join(',');
        const catB = (b.categories || []).join(',');
        if (catA !== catB) return false;
    }
    return true;
}

// ── Status UI ────────────────────────────────────
function updateSyncStatus(status) {
    const el = document.getElementById('syncStatusIndicator');
    if (!el) return;

    switch (status) {
        case 'online':
            el.innerHTML = '<i class="fa fa-cloud" style="color:#4caf50"></i>';
            el.title = 'Connected to Cloud';
            break;
        case 'offline':
            el.innerHTML = '<i class="fa fa-cloud" style="color:#9e9e9e"></i>';
            el.title = 'Offline';
            break;
        case 'syncing':
            el.innerHTML = '<i class="fa fa-sync fa-spin" style="color:#0088cc"></i>';
            el.title = 'Syncing...';
            break;
    }
}

// ── Helpers ──────────────────────────────────────
function smartMerge(local, remote, key = '') {
    if (!remote) return isCollectionSyncKey(key) ? normalizeCollection(local) : local;
    if (!local) return isCollectionSyncKey(key) ? normalizeCollection(remote) : remote;

    const treatAsArray = isCollectionSyncKey(key) || Array.isArray(local) || Array.isArray(remote);

    // For non-array objects (supplier, permissions), just take the newest if available
    if (!treatAsArray) {
        const localTime = (local && typeof local === 'object' && local.updatedAt) ? local.updatedAt : 0;
        const remoteTime = (remote && typeof remote === 'object' && remote.updatedAt) ? remote.updatedAt : 0;
        if (localTime > remoteTime) return local;
        if (remoteTime > localTime) return remote;
        return (remote && typeof remote === 'object' && Object.keys(remote).length > 0) ? remote : local;
    }

    const localArr = normalizeCollection(local);
    const remoteArr = normalizeCollection(remote);

    const map = new Map();
    // Add local items
    localArr.forEach(item => {
        if (item && item.id != null) map.set(item.id, item);
    });
    // Merge remote items
    remoteArr.forEach(remoteItem => {
        if (!remoteItem || remoteItem.id == null) return;
        const localItem = map.get(remoteItem.id);
        if (!localItem || (remoteItem.updatedAt || 0) >= (localItem.updatedAt || 0)) {
            map.set(remoteItem.id, remoteItem);
        }
    });

    return Array.from(map.values());
}

function flushPendingSyncs() {
    if (!fbReady || !fbConnected || _suppressFirebaseWrite) return;
    if (_pendingSyncKeys.size > 0) {
        const keys = Array.from(_pendingSyncKeys);
        _pendingSyncKeys.clear();
        keys.forEach(k => syncToFirebase(k));
    }
    if (_pendingDesignItems.size > 0) {
        const items = Array.from(_pendingDesignItems.values());
        _pendingDesignItems.clear();
        items.forEach(item => pushSingleDesignToFirebase(item));
    }
    if (_pendingDesignSync) {
        _pendingDesignSync = false;
        if (typeof window.syncDesignsToFirebaseManual === 'function') {
            window.syncDesignsToFirebaseManual();
        }
    }
}

// ── Anonymous Auth ───────────────────────────────
function firebaseInit() {
    // Monitor connection
    fbDB.ref(".info/connected").on("value", (snap) => {
        fbConnected = (snap.val() === true);
        if (fbConnected) {
            console.log('🌐 Firebase Connected');
            updateSyncStatus('online');
            flushPendingSyncs();
        } else {
            console.log('🌐 Firebase Disconnected');
            updateSyncStatus('offline');
        }
    });

    fbAuth.signInAnonymously()
        .then(() => console.log('✅ Firebase Auth successful'))
        .catch(err => console.error('❌ Firebase Auth failed:', err));

    fbAuth.onAuthStateChanged((user) => {
        if (user) {
            fbUserId = user.uid;
            fbReady = true;
            console.log('🔑 Firebase Ready:', fbUserId);
            startFirebaseListeners();
            startDeepSyncPoller();
            flushPendingSyncs();
        } else {
            fbUserId = null;
            fbReady = false;
        }
    });
}

// ── Pull and Merge ───────────────────────────────
async function pullAndMerge(key) {
    if (!fbReady) return;
    updateSyncStatus('syncing');
    const ref = fbDB.ref(`vastra_shared_data/${key}`);
    ref.once('value').then(snapshot => {
        const fbData = snapshot.val();
        if (!fbData) {
            updateSyncStatus('online');
            return;
        }

        const localData = JSON.parse(localStorage.getItem(key) || (key.includes('supplier') || key.includes('permission') ? '{}' : '[]'));
        const merged = smartMerge(localData, fbData);

        const mergedJSON = JSON.stringify(merged);
        const localJSON = JSON.stringify(localData);
        _lastLocalJSON[key] = mergedJSON;

        if (mergedJSON !== localJSON) {
            _suppressFirebaseWrite = true;
            localStorage.setItem(key, mergedJSON);
            _suppressFirebaseWrite = false;
            console.log(`⬇️ Merged ${key} from Cloud`);
            if (typeof refreshUIForKey === 'function') refreshUIForKey(key);

            // Note: We don't need to push back here because the listener/transaction logic will handle it if needed
        }
        updateSyncStatus('online');
    });
}

async function pullAndMergeDesigns() {
    if (!fbReady || typeof VastraDB === 'undefined') return;
    updateSyncStatus('syncing');
    const ref = fbDB.ref(`vastra_shared_data/vastra_designs`);
    ref.once('value').then(async (snapshot) => {
        let fbData = snapshot.val();
        if (!fbData) {
            updateSyncStatus('online');
            return;
        }
        if (!Array.isArray(fbData) && typeof fbData === 'object') fbData = Object.values(fbData);

        const fbDataStr = JSON.stringify(fbData);
        _lastCloudJSON['vastra_designs'] = fbDataStr;

        const localDesigns = await VastraDB.getAll();
        const merged = smartMerge(localDesigns, fbData);
        const deduped = (typeof window.deduplicateActiveDesigns === 'function')
            ? window.deduplicateActiveDesigns(merged)
            : { list: merged, changed: false };
        // Sort merged designs numerically
        merged.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' }));

        if (!areDesignListsEqual(localDesigns, merged) || deduped.changed) {
            _suppressFirebaseWrite = true;
            await VastraDB.saveAll(merged);
            _suppressFirebaseWrite = false;
            console.log(`⬇️ Merged vastra_designs from Cloud`);
            if (typeof refreshUIForKey === 'function') refreshUIForKey('vastra_designs');

            // Push back merged result
            window.syncDesignsToFirebaseManual();
        }
        updateSyncStatus('online');
    });
}

function normalizeDesignsArray(raw) {
    if (!raw) return [];
    const arr = Array.isArray(raw) ? raw : (typeof raw === 'object' ? Object.values(raw) : []);
    return arr.filter(Boolean);
}

function hasUnsyncedLocalData(merged, fbData, key = '') {
    const treatAsArray = isCollectionSyncKey(key) || Array.isArray(merged) || Array.isArray(fbData);
    if (!treatAsArray) {
        if (merged && fbData && typeof merged === 'object' && typeof fbData === 'object') {
            if (merged.updatedAt && fbData.updatedAt && merged.updatedAt === fbData.updatedAt) {
                return false;
            }
        }
        return JSON.stringify(merged) !== JSON.stringify(fbData);
    }
    const mergedArr = normalizeCollection(merged);
    const fbArr = normalizeCollection(fbData);
    if (mergedArr.length !== fbArr.length) return true;
    const fbMap = new Map();
    for (let i = 0; i < fbArr.length; i++) {
        const it = fbArr[i];
        if (it && it.id != null) fbMap.set(it.id, it);
    }
    for (let i = 0; i < mergedArr.length; i++) {
        const m = mergedArr[i];
        if (!m || m.id == null) return true;
        const f = fbMap.get(m.id);
        if (!f) return true;
        if ((m.updatedAt || 0) !== (f.updatedAt || 0)) return true;
    }
    return false;
}

// ── Real-time Listeners ──────────────────────────
function startFirebaseListeners() {
    if (!fbReady || _listenersStarted) return;
    _listenersStarted = true;

    SYNC_KEYS.forEach(key => {
        fbDB.ref(`vastra_shared_data/${key}`).on('value', (snapshot) => {
            if (_suppressFirebaseWrite) return;
            try {
                const rawVal = snapshot.val();
                const defaultVal = OBJECT_SYNC_KEYS.has(key) ? '{}' : '[]';
                const memVal = window._vastraMemStore && window._vastraMemStore[key];
                const localData = memVal !== undefined ? memVal : safeParseJSON(localStorage.getItem(key) || defaultVal, OBJECT_SYNC_KEYS.has(key) ? {} : []);
                const localDataStr = JSON.stringify(localData);

                if (!rawVal) {
                    const hasLocal = isCollectionSyncKey(key) ? (Array.isArray(localData) && localData.length > 0) : (localData && Object.keys(localData).length > 0);
                    if (hasLocal) syncToFirebase(key);
                    return;
                }

                const fbData = isCollectionSyncKey(key) ? normalizeCollection(rawVal) : rawVal;
                const fbDataStr = JSON.stringify(fbData);

                // Optimization: If the string matches our last known cloud state, skip merge check
                if (fbDataStr === _lastCloudJSON[key]) return;
                _lastCloudJSON[key] = fbDataStr;

                const merged = smartMerge(localData, fbData, key);
                const mergedStr = JSON.stringify(merged);

                if (mergedStr !== localDataStr) {
                    safeWriteLocalStorage(key, mergedStr);
                    safeWriteMemoryGlobal(key, merged);
                    _lastLocalJSON[key] = mergedStr;
                    console.log(`✨ Synced ${key} from Cloud`);
                    if (typeof refreshUIForKey === 'function') refreshUIForKey(key);
                } else {
                    safeWriteMemoryGlobal(key, merged);
                    _lastLocalJSON[key] = mergedStr;
                }

                // Only push back if local actually had newer/missing data that cloud doesn't have
                if (hasUnsyncedLocalData(merged, fbData, key)) {
                    syncToFirebase(key);
                } else {
                    _lastPushedCloudJSON[key] = fbDataStr;
                }
            } catch (e) {
                console.error(`Listener ${key} error:`, e);
            }
        });
    });

    fbDB.ref(`vastra_shared_data/vastra_designs`).on('value', async (snapshot) => {
        if (_suppressFirebaseWrite || typeof VastraDB === 'undefined') return;
        const fbData = normalizeDesignsArray(snapshot.val());

        try {
            const fbDataStr = JSON.stringify(fbData);
            if (fbDataStr === _lastCloudJSON['vastra_designs']) return;
            _lastCloudJSON['vastra_designs'] = fbDataStr;

            const localDesigns = await VastraDB.getAll();
            const merged = smartMerge(localDesigns, fbData, 'vastra_designs');
            const deduped = (typeof window.deduplicateActiveDesigns === 'function')
                ? window.deduplicateActiveDesigns(merged)
                : { list: merged, changed: false };
            merged.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' }));

            if (!areDesignListsEqual(localDesigns, merged) || deduped.changed) {
                _suppressFirebaseWrite = true;
                try {
                    await VastraDB.saveAll(merged);
                } finally {
                    _suppressFirebaseWrite = false;
                }
                console.log(`✨ Synced vastra_designs from Cloud`);
                if (typeof refreshUIForKey === 'function') refreshUIForKey('vastra_designs');
            }

            // Only push back if local had newer/unsynced designs or deduplication cleaned cloud data
            if (!areDesignListsEqual(fbData, merged) || deduped.changed) {
                window.syncDesignsToFirebaseManual();
            }
        } catch (e) {
            console.error("Listener vastra_designs error:", e);
        }
    });
}

// ── Debounced Sync ───────────────────────────────
// ── Transactional Sync ──────────────────────────
function syncToFirebase(key) {
    if (_suppressFirebaseWrite) return;
    if (!fbReady || !fbConnected) {
        _pendingSyncKeys.add(key);
        return;
    }

    clearTimeout(_syncDebounceTimers[key]);
    _syncDebounceTimers[key] = setTimeout(() => {
        const memVal = window._vastraMemStore && window._vastraMemStore[key];
        const fallbackRaw = localStorage.getItem(key);
        const localData = memVal !== undefined
            ? memVal
            : safeParseJSON(fallbackRaw, OBJECT_SYNC_KEYS.has(key) ? {} : []);
        const localDataRaw = memVal !== undefined ? JSON.stringify(memVal) : fallbackRaw;
        if (!localDataRaw || localDataRaw === _lastPushedCloudJSON[key]) return;

        updateSyncStatus('syncing');

        fbDB.ref(`vastra_shared_data/${key}`).transaction((currentCloudData) => {
            // Transactional Merge: merge local intent with current cloud state
            return smartMerge(localData, currentCloudData, key);
        }, (error, committed, snapshot) => {
            if (error) {
                console.error(`Sync transaction failed for ${key}:`, error);
                const attempt = (_syncRetryCounters[key] || 0) + 1;
                _syncRetryCounters[key] = attempt;
                if (attempt <= 3) {
                    setTimeout(() => {
                        delete _lastPushedCloudJSON[key];
                        syncToFirebase(key);
                    }, attempt * 1500);
                } else {
                    _pendingSyncKeys.add(key);
                }
            } else if (committed) {
                _syncRetryCounters[key] = 0;
                const rawFinal = snapshot.val();
                const finalData = isCollectionSyncKey(key) ? normalizeCollection(rawFinal) : rawFinal;
                const finalJSON = JSON.stringify(finalData);
                _lastLocalJSON[key] = finalJSON;
                _lastCloudJSON[key] = finalJSON;
                _lastPushedCloudJSON[key] = finalJSON;

                // If cloud had newer/different items that were merged, update local storage
                if (finalJSON !== localDataRaw) {
                    safeWriteLocalStorage(key, finalJSON);
                    safeWriteMemoryGlobal(key, finalData);
                    console.log(`✅ ${key} synced & merged with cloud updates`);
                    if (typeof refreshUIForKey === 'function') refreshUIForKey(key);
                } else {
                    console.log(`✅ ${key} synced to cloud`);
                }
            }
            updateSyncStatus(fbConnected ? 'online' : 'offline');
        });
    }, 100); // Super fast: 100ms debounce
}

function pushSingleDesignToFirebase(item) {
    if (!item || !item.id) return;
    if (!fbReady || !fbConnected) {
        _pendingDesignItems.set(item.id, item);
        return;
    }
    updateSyncStatus('syncing');
    fbDB.ref(`vastra_shared_data/vastra_designs/${item.id}`).set(item)
        .then(() => {
            delete _lastCloudJSON['vastra_designs'];
            updateSyncStatus(fbConnected ? 'online' : 'offline');
        })
        .catch(e => {
            console.error("Fast sync error:", e);
            _pendingDesignItems.set(item.id, item);
            updateSyncStatus(fbConnected ? 'online' : 'offline');
        });
}

window.syncDesignsToFirebaseManual = async function () {
    if (_suppressFirebaseWrite || typeof VastraDB === 'undefined') return;
    if (!fbReady || !fbConnected) {
        _pendingDesignSync = true;
        return;
    }

    clearTimeout(_syncDebounceTimers['vastra_designs']);
    _syncDebounceTimers['vastra_designs'] = setTimeout(async () => {
        try {
            const localDesigns = await VastraDB.getAll();
            const localDataStr = JSON.stringify(localDesigns);

            if (localDataStr === _lastLocalJSON['vastra_designs']) return;

            updateSyncStatus('syncing');

            fbDB.ref(`vastra_shared_data/vastra_designs`).transaction((currentCloudData) => {
                if (!currentCloudData) return localDesigns;
                let fbData = currentCloudData;
                if (!Array.isArray(fbData) && typeof fbData === 'object') fbData = Object.values(fbData);
                return smartMerge(localDesigns, fbData, 'vastra_designs');
            }, async (error, committed, snapshot) => {
                if (error) {
                    console.error('Design sync transaction failed:', error);
                    _pendingDesignSync = true;
                } else if (committed) {
                    const finalData = snapshot.val();
                    let fbData = finalData;
                    if (!Array.isArray(fbData) && typeof fbData === 'object') fbData = Object.values(fbData);

                    const finalJSON = JSON.stringify(fbData);
                    _lastLocalJSON['vastra_designs'] = finalJSON;
                    _lastCloudJSON['vastra_designs'] = finalJSON;

                    if (finalJSON !== localDataStr) {
                        _suppressFirebaseWrite = true;
                        try {
                            await VastraDB.saveAll(fbData);
                        } finally {
                            _suppressFirebaseWrite = false;
                        }
                        console.log('✅ designs synced & merged with cloud updates');
                        if (typeof refreshUIForKey === 'function') refreshUIForKey('vastra_designs');
                    } else {
                        console.log('✅ designs synced to cloud');
                    }
                }
                updateSyncStatus(fbConnected ? 'online' : 'offline');
            });
        } catch (e) {
            console.error("Manual sync designs error:", e);
        }
    }, 150); // Super fast: 150ms debounce
}

// ── Background Deep Sync (Every 5m as safety net) ──────────
function startDeepSyncPoller() {
    if (_pollerStarted) return;
    _pollerStarted = true;
    // Lightweight local pending queue check every 15s (zero network cost when idle)
    setInterval(() => {
        flushPendingSyncs();
    }, 15000);

    setInterval(async () => {
        if (!fbReady || !fbConnected || _suppressFirebaseWrite) return;

        flushPendingSyncs();
        console.log('🔄 Deep Sync: Batch verification...');
        updateSyncStatus('syncing');

        try {
            const snapshot = await fbDB.ref('vastra_shared_data').once('value');
            const cloudBatch = snapshot.val();
            if (!cloudBatch) return;

            // Handle standard keys
            SYNC_KEYS.forEach(key => {
                const rawCloud = cloudBatch[key];
                if (rawCloud) {
                    const cloudData = isCollectionSyncKey(key) ? normalizeCollection(rawCloud) : rawCloud;
                    const cloudJSON = JSON.stringify(cloudData);
                    if (cloudJSON === _lastCloudJSON[key]) return;
                    _lastCloudJSON[key] = cloudJSON;

                    const defaultVal = OBJECT_SYNC_KEYS.has(key) ? {} : [];
                    const localData = safeParseJSON(localStorage.getItem(key), defaultVal);
                    const merged = smartMerge(localData, cloudData, key);
                    const mergedJSON = JSON.stringify(merged);

                    if (mergedJSON !== JSON.stringify(localData)) {
                        safeWriteLocalStorage(key, mergedJSON);
                        safeWriteMemoryGlobal(key, merged);
                        _lastLocalJSON[key] = mergedJSON;
                        console.log(`⬇️ Batch update applied for ${key}`);
                        if (typeof refreshUIForKey === 'function') refreshUIForKey(key);
                    } else {
                        _lastLocalJSON[key] = mergedJSON;
                    }

                    if (hasUnsyncedLocalData(merged, cloudData, key)) {
                        syncToFirebase(key);
                    }
                }
            });

            // Handle designs specially
            const cloudDesigns = cloudBatch['vastra_designs'];
            if (cloudDesigns && typeof VastraDB !== 'undefined') {
                let fbData = cloudDesigns;
                if (!Array.isArray(fbData) && typeof fbData === 'object') fbData = Object.values(fbData);
                const fbDataStr = JSON.stringify(fbData);

                if (fbDataStr !== _lastCloudJSON['vastra_designs']) {
                    _lastCloudJSON['vastra_designs'] = fbDataStr;
                    const localDesigns = await VastraDB.getAll();
                    const merged = smartMerge(localDesigns, fbData, 'vastra_designs');
                    const deduped = (typeof window.deduplicateActiveDesigns === 'function')
                        ? window.deduplicateActiveDesigns(merged)
                        : { list: merged, changed: false };
                    // Sort numerically
                    merged.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' }));

                    if (!areDesignListsEqual(localDesigns, merged) || deduped.changed) {
                        _suppressFirebaseWrite = true;
                        try {
                            await VastraDB.saveAll(merged);
                        } finally {
                            _suppressFirebaseWrite = false;
                        }
                        console.log(`⬇️ Batch update applied for vastra_designs`);
                        if (typeof refreshUIForKey === 'function') refreshUIForKey('vastra_designs');
                        if (deduped.changed) window.syncDesignsToFirebaseManual();
                    }
                }
            }
        } catch (e) {
            console.error("Deep sync poller error:", e);
        } finally {
            updateSyncStatus(fbConnected ? 'online' : 'offline');
        }
    }, 300000); // 5-minute safety-net poll; real-time listeners handle immediate sync
}

// ── UI Refresh ───────────────────────────────────
function isSectionVisible(id) {
    const el = document.getElementById(id);
    return el && el.style.display !== 'none';
}

function refreshStockAndReportViews() {
    if (isSectionVisible('liveStockSection') && typeof renderLiveStock === 'function') renderLiveStock(true);
    if (isSectionVisible('liveStockDetailSection') && typeof currentLSDesign !== 'undefined' && currentLSDesign && typeof openLiveStockDetail === 'function') openLiveStockDetail(currentLSDesign);
    if (isSectionVisible('lowStockSection') && typeof renderLowStockAlert === 'function') renderLowStockAlert();
    if (isSectionVisible('minLowStockSection') && typeof renderMinLowStock === 'function') renderMinLowStock();
    if (isSectionVisible('analysisSection') && typeof refreshAnalysis === 'function') refreshAnalysis();
    if (isSectionVisible('returnAnalysisSection') && typeof refreshReturnAnalysis === 'function') refreshReturnAnalysis();
    if (isSectionVisible('totalSellReportSection') && typeof generateTotalSellReport === 'function') generateTotalSellReport();
}

function refreshUIForKey(key) {
    try {
        switch (key) {
            case 'vastra_designs':
                if (typeof VastraDB !== 'undefined') {
                    VastraDB.getAll().then(res => {
                        // Sort designs numerically
                        const newDesigns = res.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' }));

                        // Check if in-memory list changed
                        if (typeof areDesignListsEqual === 'function' && areDesignListsEqual(designs, newDesigns)) {
                            return; // Data has not changed, do not touch DOM or reset scroll!
                        }
                        designs = newDesigns;
                        if (typeof invalidateStockCache === 'function') invalidateStockCache();

                        // Only re-render table if section is visible and modal is NOT open
                        const modalOpen = document.getElementById('addDesignModal')?.style.display === 'flex';
                        if (isSectionVisible('designsSection') && typeof renderDesignsTable === 'function' && !modalOpen) {
                            if (window._dirtySections) window._dirtySections.designsSection = false;
                            renderDesignsTable(true); // Preserve scroll position
                        } else if (typeof markSectionDirty === 'function') {
                            markSectionDirty('designsSection');
                        }
                        refreshStockAndReportViews();
                        if (typeof updateStats === 'function') updateStats();
                    });
                }
                break;
            case 'vastra_challans':
                challans = safeParseJSON(localStorage.getItem('vastra_challans'), []);
                if (typeof invalidateStockCache === 'function') invalidateStockCache();
                if (isSectionVisible('challansSection') && typeof renderChallanList === 'function') {
                    if (window._dirtySections) window._dirtySections.challansSection = false;
                    renderChallanList();
                } else if (typeof markSectionDirty === 'function') {
                    markSectionDirty('challansSection');
                }
                if (typeof updateStats === 'function') updateStats();
                // Refresh detail if open
                if (typeof currentDetailChallan !== 'undefined' && currentDetailChallan && typeof renderChallanDetail === 'function') {
                    const fresh = challans.find(c => c.id === currentDetailChallan.id);
                    if (fresh) {
                        currentDetailChallan = fresh;
                        renderChallanDetail(fresh);
                    }
                }
                refreshStockAndReportViews();
                break;
            case 'vastra_packs':
                if (typeof invalidateStockCache === 'function') invalidateStockCache();
                if (isSectionVisible('packSection') && typeof renderPackList === 'function') {
                    if (window._dirtySections) window._dirtySections.packSection = false;
                    renderPackList();
                } else if (typeof markSectionDirty === 'function') {
                    markSectionDirty('packSection');
                }
                refreshStockAndReportViews();
                break;
            case 'vastra_customers':
                customers = safeParseJSON(localStorage.getItem('vastra_customers'), []);
                if (typeof updateStats === 'function') updateStats();
                if (typeof renderCustomerSelectList === 'function') renderCustomerSelectList();
                break;
            case 'vastra_agents':
                agents = safeParseJSON(localStorage.getItem('vastra_agents'), []);
                if (typeof renderAgentList === 'function') renderAgentList();
                break;
            case 'vastra_salesReturns':
                salesReturns = safeParseJSON(localStorage.getItem('vastra_salesReturns'), []);
                if (typeof invalidateStockCache === 'function') invalidateStockCache();
                if (isSectionVisible('salesReturnSection') && typeof renderSRList === 'function') {
                    if (window._dirtySections) window._dirtySections.salesReturnSection = false;
                    renderSRList();
                } else if (typeof markSectionDirty === 'function') {
                    markSectionDirty('salesReturnSection');
                }
                refreshStockAndReportViews();
                break;
            case 'vastra_invoices':
                if (typeof invoices !== 'undefined') invoices = safeParseJSON(localStorage.getItem('vastra_invoices'), []);
                break;
            case 'vastra_categoryTypes':
                categoryTypes = safeParseJSON(localStorage.getItem('vastra_categoryTypes'), []);
                if (typeof renderCategoryTypeList === 'function') renderCategoryTypeList();
                break;
            case 'vastra_role_permissions':
                if (typeof applyPermissions === 'function') applyPermissions();
                if (typeof renderPermissionsTable === 'function') renderPermissionsTable();
                break;
            case 'vastra_supplier':
                // Implicit refresh
                break;
        }
    } catch (e) {
        console.warn('UI refresh error for ' + key + ':', e);
    }
}

// ── Manual Force Full Sync (Click Cloud icon) ──────
window.forceFullCloudSync = async function () {
    if (!fbReady) {
        if (typeof showToast === 'function') showToast('Connecting to Cloud...');
        return;
    }
    updateSyncStatus('syncing');
    if (typeof showToast === 'function') showToast('Syncing latest data from Cloud... 🔄');
    try {
        _lastCloudJSON = {};
        _lastPushedCloudJSON = {};
        flushPendingSyncs();
        const snapshot = await fbDB.ref('vastra_shared_data').once('value');
        const cloudBatch = snapshot.val() || {};

        SYNC_KEYS.forEach(key => {
            const rawCloud = cloudBatch[key];
            const defaultVal = OBJECT_SYNC_KEYS.has(key) ? {} : [];
            const memVal = window._vastraMemStore && window._vastraMemStore[key];
            const localData = memVal !== undefined ? memVal : safeParseJSON(localStorage.getItem(key), defaultVal);
            if (rawCloud) {
                const cloudData = isCollectionSyncKey(key) ? normalizeCollection(rawCloud) : rawCloud;
                const merged = smartMerge(localData, cloudData, key);
                const mergedJSON = JSON.stringify(merged);
                _lastCloudJSON[key] = JSON.stringify(cloudData);
                safeWriteLocalStorage(key, mergedJSON);
                safeWriteMemoryGlobal(key, merged);
                _lastLocalJSON[key] = mergedJSON;
                if (typeof refreshUIForKey === 'function') refreshUIForKey(key);
                if (hasUnsyncedLocalData(merged, cloudData, key)) syncToFirebase(key);
            } else if ((Array.isArray(localData) && localData.length > 0) || (!Array.isArray(localData) && Object.keys(localData || {}).length > 0)) {
                syncToFirebase(key);
            }
        });

        if (cloudBatch['vastra_designs'] && typeof VastraDB !== 'undefined') {
            const fbData = normalizeDesignsArray(cloudBatch['vastra_designs']);
            const localDesigns = await VastraDB.getAll();
            const merged = smartMerge(localDesigns, fbData, 'vastra_designs');
            if (typeof window.deduplicateActiveDesigns === 'function') window.deduplicateActiveDesigns(merged);
            merged.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' }));
            _suppressFirebaseWrite = true;
            try { await VastraDB.saveAll(merged); } finally { _suppressFirebaseWrite = false; }
            if (typeof refreshUIForKey === 'function') refreshUIForKey('vastra_designs');
            if (!areDesignListsEqual(fbData, merged)) window.syncDesignsToFirebaseManual();
        }
        if (typeof invalidateStockCache === 'function') invalidateStockCache();
        refreshStockAndReportViews();
        if (typeof showToast === 'function') showToast('Cloud Sync Complete! ✅');
    } catch (e) {
        console.error('Force sync error:', e);
        if (typeof showToast === 'function') showToast('Sync error: ' + e.message);
    } finally {
        updateSyncStatus(fbConnected ? 'online' : 'offline');
    }
};

// ── Override localStorage.setItem ────────────────
const _originalSetItem = localStorage.setItem.bind(localStorage);
localStorage.setItem = function (key, value) {
    if (SYNC_KEYS.includes(key)) {
        const parsed = safeParseJSON(value, OBJECT_SYNC_KEYS.has(key) ? {} : []);
        window._vastraMemStore[key] = parsed;
    }
    try {
        _originalSetItem(key, value);
    } catch (e) {
        console.warn(`LocalStorage quota warning on setItem(${key}):`, e);
    }

    if (SYNC_KEYS.includes(key) && !_suppressFirebaseWrite) {
        syncToFirebase(key);
    }
};

document.addEventListener('DOMContentLoaded', () => {
    firebaseInit();

    // Hook into VastraDB to automatically push designs to Firebase after saveAll or saveItem
    if (typeof VastraDB !== 'undefined') {
        if (typeof VastraDB.saveAll === 'function') {
            const _origSaveAll = VastraDB.saveAll.bind(VastraDB);
            VastraDB.saveAll = async function (data) {
                const result = await _origSaveAll(data);
                if (!_suppressFirebaseWrite) window.syncDesignsToFirebaseManual();
                return result;
            };
        }
        if (typeof VastraDB.saveItem === 'function') {
            const _origSaveItem = VastraDB.saveItem.bind(VastraDB);
            VastraDB.saveItem = async function (item) {
                const result = await _origSaveItem(item);
                if (!_suppressFirebaseWrite && item && item.id) {
                    pushSingleDesignToFirebase(item);
                }
                return result;
            };
        }
    }
});
