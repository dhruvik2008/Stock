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

const OBJECT_SYNC_KEYS = ['vastra_role_permissions', 'vastra_supplier'];

// ── State ────────────────────────────────────────
let fbUserId = null;
let fbReady = false;
let fbConnected = false;
let _suppressFirebaseWrite = false; // prevent write loops
let _syncDebounceTimers = {};
let _lastLocalJSON = {}; // Cache to avoid redundant stringify/parse
let _lastCloudJSON = {}; // Cache raw cloud data to prevent redundant merging & re-renders
const _pendingSyncKeys = new Set();
const _pendingDesignIds = new Set();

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
function normalizeArrayData(raw) {
    if (!raw) return [];
    if (Array.isArray(raw)) return raw.filter(Boolean);
    if (typeof raw === 'object') return Object.values(raw).filter(Boolean);
    return [];
}

function smartMerge(local, remote, isObjectKey = false) {
    if (!remote) return local;
    if (!local) return remote;

    // For non-array objects (supplier, permissions), just take the newest if available
    if (isObjectKey || (!Array.isArray(local) && !Array.isArray(remote))) {
        const localTime = (local && typeof local === 'object' && local.updatedAt) ? local.updatedAt : 0;
        const remoteTime = (remote && typeof remote === 'object' && remote.updatedAt) ? remote.updatedAt : 0;
        if (localTime > remoteTime) return local;
        if (remoteTime > localTime) return remote;
        return (remote && typeof remote === 'object' && Object.keys(remote).length > 0) ? remote : local;
    }

    const localArr = normalizeArrayData(local);
    const remoteArr = normalizeArrayData(remote);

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
    if (!fbReady || !fbConnected) return;
    if (_pendingSyncKeys.size > 0) {
        const keys = Array.from(_pendingSyncKeys);
        _pendingSyncKeys.clear();
        keys.forEach(k => syncToFirebase(k, true));
    }
    if (_pendingDesignIds.size > 0 && typeof VastraDB !== 'undefined') {
        const ids = Array.from(_pendingDesignIds);
        _pendingDesignIds.clear();
        VastraDB.getAll().then(all => {
            ids.forEach(id => {
                const found = all.find(d => d && d.id === id);
                if (found) pushSingleDesignToFirebase(found);
            });
        }).catch(e => console.warn('Flush pending designs error:', e));
    }
}

function pushSingleDesignToFirebase(item) {
    if (!item || item.id == null) return;
    if (!fbReady || !fbConnected) {
        _pendingDesignIds.add(item.id);
        return;
    }
    updateSyncStatus('syncing');
    let cleanItem = item;
    try {
        cleanItem = JSON.parse(JSON.stringify(item));
    } catch (_) { }
    fbDB.ref(`vastra_shared_data/vastra_designs/${item.id}`).set(cleanItem)
        .then(() => updateSyncStatus('online'))
        .catch(e => {
            console.error("Fast sync error, falling back to queue:", e);
            _pendingDesignIds.add(item.id);
            updateSyncStatus('online');
        });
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

function hasUnsyncedLocalData(merged, fbData, isObjectKey = false) {
    if (isObjectKey || !Array.isArray(merged)) {
        if (merged && fbData && typeof merged === 'object' && typeof fbData === 'object') {
            if (merged.updatedAt && fbData.updatedAt && merged.updatedAt === fbData.updatedAt) {
                return false;
            }
        }
        return JSON.stringify(merged) !== JSON.stringify(fbData);
    }
    const fbArr = normalizeArrayData(fbData);
    if (merged.length !== fbArr.length) return true;
    const fbMap = new Map();
    for (let i = 0; i < fbArr.length; i++) {
        const it = fbArr[i];
        if (it && it.id != null) fbMap.set(it.id, it);
    }
    for (let i = 0; i < merged.length; i++) {
        const m = merged[i];
        if (!m || m.id == null) return true;
        const f = fbMap.get(m.id);
        if (!f) return true;
        if ((m.updatedAt || 0) !== (f.updatedAt || 0)) return true;
    }
    return false;
}

// ── Real-time Listeners ──────────────────────────
function startFirebaseListeners() {
    if (!fbReady) return;

    SYNC_KEYS.forEach(key => {
        const isObj = OBJECT_SYNC_KEYS.includes(key);
        fbDB.ref(`vastra_shared_data/${key}`).on('value', (snapshot) => {
            if (_suppressFirebaseWrite) return;
            const rawFbData = snapshot.val();
            const defaultEmpty = isObj ? '{}' : '[]';
            const localDataStr = localStorage.getItem(key) || defaultEmpty;

            if (!rawFbData) {
                // Cloud is empty; if local has data, push it to cloud
                const localParsed = JSON.parse(localDataStr);
                const hasLocal = isObj ? Object.keys(localParsed).length > 0 : (Array.isArray(localParsed) && localParsed.length > 0);
                if (hasLocal) syncToFirebase(key, true);
                return;
            }

            const fbData = isObj ? rawFbData : normalizeArrayData(rawFbData);
            const fbDataStr = JSON.stringify(fbData);

            // Optimization: If the string matches our last known local or cloud state, skip merge check
            if (fbDataStr === _lastLocalJSON[key] || fbDataStr === _lastCloudJSON[key]) return;
            _lastCloudJSON[key] = fbDataStr;

            const localData = JSON.parse(localDataStr);
            const merged = smartMerge(localData, fbData, isObj);
            const mergedStr = JSON.stringify(merged);
            const needsPush = hasUnsyncedLocalData(merged, fbData, isObj);

            if (mergedStr !== localDataStr) {
                _suppressFirebaseWrite = true;
                localStorage.setItem(key, mergedStr);
                _suppressFirebaseWrite = false;
                if (!needsPush) _lastLocalJSON[key] = mergedStr;
                console.log(`✨ Synced ${key} from Cloud`);
                if (typeof refreshUIForKey === 'function') refreshUIForKey(key);
            } else if (!needsPush) {
                _lastLocalJSON[key] = mergedStr;
            }

            // Only push back if local actually had newer/missing data that cloud doesn't have
            if (needsPush) {
                syncToFirebase(key, true);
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
            const merged = smartMerge(localDesigns, fbData);
            const deduped = (typeof window.deduplicateActiveDesigns === 'function')
                ? window.deduplicateActiveDesigns(merged)
                : { list: merged, changed: false };
            merged.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' }));

            if (!areDesignListsEqual(localDesigns, merged) || deduped.changed) {
                _suppressFirebaseWrite = true;
                await VastraDB.saveAll(merged);
                _suppressFirebaseWrite = false;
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
function syncToFirebase(key, force = false) {
    if (_suppressFirebaseWrite) return;
    if (!fbReady || !fbConnected) {
        _pendingSyncKeys.add(key);
        return;
    }

    const isObj = OBJECT_SYNC_KEYS.includes(key);
    clearTimeout(_syncDebounceTimers[key]);
    _syncDebounceTimers[key] = setTimeout(() => {
        const localDataRaw = localStorage.getItem(key);
        if (!localDataRaw || (!force && localDataRaw === _lastLocalJSON[key])) return;

        const localData = JSON.parse(localDataRaw);
        updateSyncStatus('syncing');

        fbDB.ref(`vastra_shared_data/${key}`).transaction((currentCloudData) => {
            // Transactional Merge: merge local intent with current cloud state
            return smartMerge(localData, currentCloudData, isObj);
        }, (error, committed, snapshot) => {
            if (error) {
                console.error(`Sync transaction failed for ${key}:`, error);
                _pendingSyncKeys.add(key);
            } else if (committed) {
                const rawFinal = snapshot.val();
                const finalData = isObj ? rawFinal : normalizeArrayData(rawFinal);
                const finalJSON = JSON.stringify(finalData);
                _lastLocalJSON[key] = finalJSON;
                _lastCloudJSON[key] = finalJSON;

                // If cloud had newer/different items that were merged, update local storage
                if (finalJSON !== localDataRaw) {
                    _suppressFirebaseWrite = true;
                    localStorage.setItem(key, finalJSON);
                    _suppressFirebaseWrite = false;
                    console.log(`✅ ${key} synced & merged with cloud updates`);
                    if (typeof refreshUIForKey === 'function') refreshUIForKey(key);
                } else {
                    console.log(`✅ ${key} synced to cloud`);
                }
            } else {
                _pendingSyncKeys.add(key);
            }
            updateSyncStatus('online');
        });
    }, 100); // Super fast: 100ms debounce
}

window.syncDesignsToFirebaseManual = async function () {
    if (!fbReady || _suppressFirebaseWrite || typeof VastraDB === 'undefined') return;

    clearTimeout(_syncDebounceTimers['vastra_designs']);
    _syncDebounceTimers['vastra_designs'] = setTimeout(async () => {
        try {
            const localDesigns = await VastraDB.getAll();
            const localDataStr = JSON.stringify(localDesigns);

            if (localDataStr === _lastLocalJSON['vastra_designs']) return;

            updateSyncStatus('syncing');

            fbDB.ref(`vastra_shared_data/vastra_designs`).transaction((currentCloudData) => {
                if (!currentCloudData) return localDesigns;
                // Convert object form to array if necessary (Firebase RTDB quirk)
                let fbData = currentCloudData;
                if (!Array.isArray(fbData) && typeof fbData === 'object') fbData = Object.values(fbData);
                return smartMerge(localDesigns, fbData);
            }, async (error, committed, snapshot) => {
                if (error) {
                    console.error('Design sync transaction failed:', error);
                } else if (committed) {
                    const finalData = snapshot.val();
                    let fbData = finalData;
                    if (!Array.isArray(fbData) && typeof fbData === 'object') fbData = Object.values(fbData);

                    const finalJSON = JSON.stringify(fbData);
                    _lastLocalJSON['vastra_designs'] = finalJSON;

                    if (finalJSON !== localDataStr) {
                        _suppressFirebaseWrite = true;
                        await VastraDB.saveAll(fbData);
                        _suppressFirebaseWrite = false;
                        console.log('✅ designs synced & merged with cloud updates');
                        if (typeof refreshUIForKey === 'function') refreshUIForKey('vastra_designs');
                    } else {
                        console.log('✅ designs synced to cloud');
                    }
                }
                updateSyncStatus('online');
            });
        } catch (e) {
            console.error("Manual sync designs error:", e);
        }
    }, 150); // Super fast: 150ms debounce
}

// ── Background Deep Sync (Every 30s as safety net) ──────────
// Fetch the entire shared node in ONE request to save network/mobile data
function startDeepSyncPoller() {
    setInterval(async () => {
        if (!fbReady || !fbConnected || _suppressFirebaseWrite) return;

        console.log('🔄 Deep Sync: Batch verification...');
        updateSyncStatus('syncing');

        try {
            const snapshot = await fbDB.ref('vastra_shared_data').once('value');
            const cloudBatch = snapshot.val();
            if (!cloudBatch) return;

            // Handle standard keys
            SYNC_KEYS.forEach(key => {
                const isObj = OBJECT_SYNC_KEYS.includes(key);
                const rawCloudData = cloudBatch[key];
                const defaultEmpty = isObj ? '{}' : '[]';
                const localDataStr = localStorage.getItem(key) || defaultEmpty;
                const localData = JSON.parse(localDataStr);

                if (rawCloudData) {
                    const cloudData = isObj ? rawCloudData : normalizeArrayData(rawCloudData);
                    const cloudJSON = JSON.stringify(cloudData);
                    if (cloudJSON === _lastCloudJSON[key] && !hasUnsyncedLocalData(localData, cloudData, isObj)) return;
                    _lastCloudJSON[key] = cloudJSON;

                    const merged = smartMerge(localData, cloudData, isObj);
                    const mergedJSON = JSON.stringify(merged);
                    const needsPush = hasUnsyncedLocalData(merged, cloudData, isObj);

                    if (mergedJSON !== localDataStr) {
                        _suppressFirebaseWrite = true;
                        localStorage.setItem(key, mergedJSON);
                        _suppressFirebaseWrite = false;
                        if (!needsPush) _lastLocalJSON[key] = mergedJSON;
                        console.log(`⬇️ Batch update applied for ${key}`);
                        if (typeof refreshUIForKey === 'function') refreshUIForKey(key);
                    } else if (!needsPush) {
                        _lastLocalJSON[key] = mergedJSON;
                    }
                    if (needsPush) syncToFirebase(key, true);
                } else {
                    const hasLocal = isObj ? Object.keys(localData).length > 0 : (Array.isArray(localData) && localData.length > 0);
                    if (hasLocal) syncToFirebase(key, true);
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
                    const merged = smartMerge(localDesigns, fbData);
                    const deduped = (typeof window.deduplicateActiveDesigns === 'function')
                        ? window.deduplicateActiveDesigns(merged)
                        : { list: merged, changed: false };
                    // Sort numerically
                    merged.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' }));

                    if (!areDesignListsEqual(localDesigns, merged) || deduped.changed) {
                        _suppressFirebaseWrite = true;
                        await VastraDB.saveAll(merged);
                        _suppressFirebaseWrite = false;
                        console.log(`⬇️ Batch update applied for vastra_designs`);
                        if (typeof refreshUIForKey === 'function') refreshUIForKey('vastra_designs');
                        if (deduped.changed) window.syncDesignsToFirebaseManual();
                    }
                }
            }
        } catch (e) {
            console.error("Deep sync poller error:", e);
        } finally {
            updateSyncStatus('online');
        }
    }, 120000); // 2-minute safety-net poll; real-time listeners handle immediate sync
}

// ── UI Refresh ───────────────────────────────────
function isSectionVisible(id) {
    const el = document.getElementById(id);
    return el && el.style.display !== 'none';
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

                        // Only re-render table if section is visible and modal is NOT open
                        const modalOpen = document.getElementById('addDesignModal')?.style.display === 'flex';
                        if (isSectionVisible('designsSection') && typeof renderDesignsTable === 'function' && !modalOpen) {
                            renderDesignsTable(true); // Preserve scroll position
                        }
                        if (isSectionVisible('designPickerModal') && typeof renderDesignPickerGrid === 'function') {
                            renderDesignPickerGrid(designs);
                        }
                        if (isSectionVisible('liveStockSection') && typeof renderLiveStock === 'function') renderLiveStock(true);
                        if (isSectionVisible('lowStockSection') && typeof renderLowStockAlert === 'function') renderLowStockAlert();
                        if (isSectionVisible('minLowStockSection') && typeof renderMinLowStock === 'function') renderMinLowStock();
                        if (typeof updateStats === 'function') updateStats();
                    });
                }
                break;
            case 'vastra_challans':
                challans = JSON.parse(localStorage.getItem('vastra_challans') || '[]');
                if (typeof invalidateStockCache === 'function') invalidateStockCache();
                if (isSectionVisible('challansSection') && typeof renderChallanList === 'function') renderChallanList();
                if (typeof updateStats === 'function') updateStats();
                // Refresh detail if open
                if (typeof currentDetailChallan !== 'undefined' && currentDetailChallan && typeof renderChallanDetail === 'function') {
                    const fresh = challans.find(c => c.id === currentDetailChallan.id);
                    if (fresh) renderChallanDetail(fresh);
                }
                // Refresh stock/analysis views only if currently visible, preserving scroll
                if (isSectionVisible('liveStockSection') && typeof renderLiveStock === 'function') renderLiveStock(true);
                if (isSectionVisible('lowStockSection') && typeof renderLowStockAlert === 'function') renderLowStockAlert();
                if (isSectionVisible('minLowStockSection') && typeof renderMinLowStock === 'function') renderMinLowStock();
                if (isSectionVisible('analysisSection') && typeof changeAnalysisTab === 'function') changeAnalysisTab(typeof currentAnalysisTab !== 'undefined' ? currentAnalysisTab : 'top');
                if (isSectionVisible('totalSellReportSection') && typeof renderTotalSellReport === 'function') renderTotalSellReport();
                break;
            case 'vastra_packs':
                if (typeof invalidateStockCache === 'function') invalidateStockCache();
                if (isSectionVisible('packSection') && typeof renderPackList === 'function') renderPackList();
                if (isSectionVisible('liveStockSection') && typeof renderLiveStock === 'function') renderLiveStock(true);
                if (isSectionVisible('lowStockSection') && typeof renderLowStockAlert === 'function') renderLowStockAlert();
                if (isSectionVisible('minLowStockSection') && typeof renderMinLowStock === 'function') renderMinLowStock();
                if (isSectionVisible('analysisSection') && typeof changeAnalysisTab === 'function') changeAnalysisTab(typeof currentAnalysisTab !== 'undefined' ? currentAnalysisTab : 'top');
                if (typeof updateStats === 'function') updateStats();
                break;
            case 'vastra_customers':
                customers = JSON.parse(localStorage.getItem('vastra_customers') || '[]');
                if (typeof updateStats === 'function') updateStats();
                if (typeof renderCustomerSelectList === 'function') renderCustomerSelectList();
                break;
            case 'vastra_agents':
                agents = JSON.parse(localStorage.getItem('vastra_agents') || '[]');
                if (typeof renderAgentList === 'function') renderAgentList();
                break;
            case 'vastra_salesReturns':
                salesReturns = JSON.parse(localStorage.getItem('vastra_salesReturns') || '[]');
                if (typeof invalidateStockCache === 'function') invalidateStockCache();
                if (isSectionVisible('salesReturnSection') && typeof renderSRList === 'function') renderSRList();
                if (isSectionVisible('liveStockSection') && typeof renderLiveStock === 'function') renderLiveStock();
                if (isSectionVisible('lowStockSection') && typeof renderLowStockAlert === 'function') renderLowStockAlert();
                if (isSectionVisible('minLowStockSection') && typeof renderMinLowStock === 'function') renderMinLowStock();
                break;
            case 'vastra_invoices':
                if (typeof invoices !== 'undefined') invoices = JSON.parse(localStorage.getItem('vastra_invoices') || '[]');
                break;
            case 'vastra_categoryTypes':
                categoryTypes = JSON.parse(localStorage.getItem('vastra_categoryTypes') || '[]');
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

// ── Override localStorage.setItem ────────────────
const _originalSetItem = localStorage.setItem.bind(localStorage);
localStorage.setItem = function (key, value) {
    _originalSetItem(key, value);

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
