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

// ── State ────────────────────────────────────────
let fbUserId = null;
let fbReady = false;
let fbConnected = false;
let _suppressFirebaseWrite = false; // prevent write loops
let _syncDebounceTimers = {};
let _lastLocalJSON = {}; // Cache to avoid redundant stringify/parse
let _lastCloudJSON = {}; // Cache raw cloud data to prevent redundant merging & re-renders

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
function smartMerge(local, remote) {
    if (!remote) return local;
    if (!local) return remote;

    // For non-array objects (supplier, permissions), just take the newest if available
    if (!Array.isArray(local) || !Array.isArray(remote)) {
        const localTime = (local && typeof local === 'object' && local.updatedAt) ? local.updatedAt : 0;
        const remoteTime = (remote && typeof remote === 'object' && remote.updatedAt) ? remote.updatedAt : 0;
        if (localTime > remoteTime) return local;
        if (remoteTime > localTime) return remote;
        return (remote && typeof remote === 'object' && Object.keys(remote).length > 0) ? remote : local;
    }

    const map = new Map();
    // Add local items
    local.forEach(item => {
        if (item && item.id) map.set(item.id, item);
    });
    // Merge remote items
    remote.forEach(remoteItem => {
        if (!remoteItem || !remoteItem.id) return;
        const localItem = map.get(remoteItem.id);
        if (!localItem || (remoteItem.updatedAt || 0) >= (localItem.updatedAt || 0)) {
            map.set(remoteItem.id, remoteItem);
        }
    });

    return Array.from(map.values());
}

// ── Anonymous Auth ───────────────────────────────
function firebaseInit() {
    // Monitor connection
    fbDB.ref(".info/connected").on("value", (snap) => {
        fbConnected = (snap.val() === true);
        if (fbConnected) {
            console.log('🌐 Firebase Connected');
            updateSyncStatus('online');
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

const ARRAY_SYNC_KEYS = new Set([
    'vastra_challans',
    'vastra_packs',
    'vastra_customers',
    'vastra_agents',
    'vastra_invoices',
    'vastra_salesReturns',
    'vastra_categoryTypes'
]);

function normalizeKeyData(key, raw) {
    if (!ARRAY_SYNC_KEYS.has(key)) return raw;
    if (!raw) return [];
    const arr = Array.isArray(raw) ? raw : (typeof raw === 'object' ? Object.values(raw) : []);
    return arr.filter(Boolean);
}

function safeFirebaseKey(id) {
    return String(id).replace(/[.#$\[\]\/]/g, '_');
}

function normalizeDesignsArray(raw) {
    if (!raw) return [];
    const arr = Array.isArray(raw) ? raw : (typeof raw === 'object' ? Object.values(raw) : []);
    return arr.filter(Boolean);
}

function hasUnsyncedLocalData(merged, fbData) {
    if (!Array.isArray(merged) || !Array.isArray(fbData)) {
        if (merged && fbData && typeof merged === 'object' && typeof fbData === 'object') {
            if (merged.updatedAt && fbData.updatedAt && merged.updatedAt === fbData.updatedAt) {
                return false;
            }
        }
        return JSON.stringify(merged) !== JSON.stringify(fbData);
    }
    if (merged.length !== fbData.length) return true;
    const fbMap = new Map();
    for (let i = 0; i < fbData.length; i++) {
        const it = fbData[i];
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
        fbDB.ref(`vastra_shared_data/${key}`).on('value', (snapshot) => {
            if (_suppressFirebaseWrite) return;
            const rawFbData = snapshot.val();
            if (!rawFbData) return;

            const fbData = normalizeKeyData(key, rawFbData);
            const fbDataStr = JSON.stringify(fbData);

            // Optimization: If the string matches our last known local state, skip merge check
            if (fbDataStr === _lastLocalJSON[key] || fbDataStr === _lastCloudJSON[key]) return;
            _lastCloudJSON[key] = fbDataStr;

            const fallback = ARRAY_SYNC_KEYS.has(key) ? '[]' : '{}';
            const localDataStr = localStorage.getItem(key) || fallback;
            const localData = normalizeKeyData(key, JSON.parse(localDataStr));
            const merged = smartMerge(localData, fbData);
            const mergedStr = JSON.stringify(merged);

            if (mergedStr !== localDataStr) {
                _suppressFirebaseWrite = true;
                localStorage.setItem(key, mergedStr);
                _suppressFirebaseWrite = false;
                _lastLocalJSON[key] = mergedStr;
                console.log(`✨ Synced ${key} from Cloud`);
                if (typeof refreshUIForKey === 'function') refreshUIForKey(key);
            } else {
                _lastLocalJSON[key] = mergedStr;
            }

            // Only push back if local actually had newer/missing data that cloud doesn't have
            if (hasUnsyncedLocalData(merged, fbData)) {
                syncToFirebase(key);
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
function syncToFirebase(key) {
    if (!fbReady || _suppressFirebaseWrite) return;

    clearTimeout(_syncDebounceTimers[key]);
    _syncDebounceTimers[key] = setTimeout(() => {
        const localDataRaw = localStorage.getItem(key);
        if (!localDataRaw || localDataRaw === _lastLocalJSON[key]) return;

        const localData = normalizeKeyData(key, JSON.parse(localDataRaw));
        updateSyncStatus('syncing');

        fbDB.ref(`vastra_shared_data/${key}`).transaction((currentCloudData) => {
            // Transactional Merge: merge local intent with current cloud state
            const normalizedCloud = currentCloudData ? normalizeKeyData(key, currentCloudData) : currentCloudData;
            return smartMerge(localData, normalizedCloud);
        }, (error, committed, snapshot) => {
            if (error) {
                console.error(`Sync transaction failed for ${key}:`, error);
                // Retry once after 3s on transient disconnect
                setTimeout(() => {
                    if (fbReady && fbConnected && !_suppressFirebaseWrite) {
                        _lastLocalJSON[key] = '';
                        syncToFirebase(key);
                    }
                }, 3000);
            } else if (committed) {
                const finalData = snapshot.val();
                const finalJSON = JSON.stringify(finalData);
                _lastLocalJSON[key] = finalJSON;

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

            // Read current cloud snapshot once and push ONLY changed items individually
            // This prevents giant multi-MB RTDB transactions that cause Error: disconnect
            const snap = await fbDB.ref(`vastra_shared_data/vastra_designs`).once('value');
            const rawCloud = snap.val();
            const cloudById = new Map();
            const staleKeysToRemove = [];

            if (rawCloud && typeof rawCloud === 'object') {
                Object.entries(rawCloud).forEach(([k, val]) => {
                    if (!val || val.id == null) return;
                    const existing = cloudById.get(val.id);
                    if (!existing) {
                        cloudById.set(val.id, { key: k, item: val });
                    } else {
                        const valTime = val.updatedAt || 0;
                        const extTime = existing.item.updatedAt || 0;
                        const valIsIdKey = String(k) === String(val.id);
                        const extIsIdKey = String(existing.key) === String(existing.item.id);
                        if (valTime > extTime || (valTime === extTime && valIsIdKey && !extIsIdKey)) {
                            staleKeysToRemove.push(existing.key);
                            cloudById.set(val.id, { key: k, item: val });
                        } else {
                            staleKeysToRemove.push(k);
                        }
                    }
                });
            }

            const itemsToPush = [];
            for (const localItem of localDesigns) {
                if (!localItem || localItem.id == null) continue;
                const cloudEntry = cloudById.get(localItem.id);
                if (!cloudEntry) {
                    itemsToPush.push(localItem);
                } else {
                    const localTime = localItem.updatedAt || 0;
                    const cloudTime = cloudEntry.item.updatedAt || 0;
                    const markDiff = (localItem.markAs || 'vendor') !== (cloudEntry.item.markAs || 'vendor');
                    const delDiff = !!localItem.deleted !== !!cloudEntry.item.deleted;
                    if (localTime > cloudTime || (localTime === cloudTime && (markDiff || delDiff))) {
                        itemsToPush.push(localItem);
                        if (String(cloudEntry.key) !== String(localItem.id)) {
                            staleKeysToRemove.push(cloudEntry.key);
                        }
                    }
                }
            }

            // Push changed items in small chunks to avoid WebSocket saturation
            const CHUNK_SIZE = 5;
            const pushedIds = new Set();
            for (let i = 0; i < itemsToPush.length; i += CHUNK_SIZE) {
                const chunk = itemsToPush.slice(i, i + CHUNK_SIZE);
                await Promise.all(chunk.map(async item => {
                    const keyPath = safeFirebaseKey(item.id);
                    await fbDB.ref(`vastra_shared_data/vastra_designs/${keyPath}`).set(item);
                    pushedIds.add(keyPath);
                }));
            }

            if (staleKeysToRemove.length > 0) {
                const safeRemovals = staleKeysToRemove.filter(k => !pushedIds.has(String(k)));
                await Promise.all(safeRemovals.map(k =>
                    fbDB.ref(`vastra_shared_data/vastra_designs/${k}`).remove().catch(() => { })
                ));
            }

            _lastLocalJSON['vastra_designs'] = localDataStr;
            console.log(`✅ designs synced safely (${itemsToPush.length} item(s) pushed)`);
        } catch (e) {
            console.error("Manual sync designs error:", e);
        } finally {
            updateSyncStatus(fbConnected ? 'online' : 'offline');
        }
    }, 200);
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
                const cloudData = cloudBatch[key];
                if (cloudData) {
                    const cloudJSON = JSON.stringify(cloudData);
                    if (cloudJSON === _lastCloudJSON[key]) return;
                    _lastCloudJSON[key] = cloudJSON;

                    const localData = JSON.parse(localStorage.getItem(key) || (key.includes('supplier') ? '{}' : '[]'));
                    const merged = smartMerge(localData, cloudData);
                    const mergedJSON = JSON.stringify(merged);

                    if (mergedJSON !== JSON.stringify(localData)) {
                        _suppressFirebaseWrite = true;
                        localStorage.setItem(key, mergedJSON);
                        _suppressFirebaseWrite = false;
                        _lastLocalJSON[key] = mergedJSON;
                        console.log(`⬇️ Batch update applied for ${key}`);
                        if (typeof refreshUIForKey === 'function') refreshUIForKey(key);
                    } else {
                        _lastLocalJSON[key] = mergedJSON;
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
                // Refresh stock views only if currently visible, preserving scroll
                if (isSectionVisible('liveStockSection') && typeof renderLiveStock === 'function') renderLiveStock(true);
                if (isSectionVisible('lowStockSection') && typeof renderLowStockAlert === 'function') renderLowStockAlert();
                if (isSectionVisible('minLowStockSection') && typeof renderMinLowStock === 'function') renderMinLowStock();
                break;
            case 'vastra_packs':
                if (typeof invalidateStockCache === 'function') invalidateStockCache();
                if (isSectionVisible('packSection') && typeof renderPackList === 'function') renderPackList();
                if (isSectionVisible('liveStockSection') && typeof renderLiveStock === 'function') renderLiveStock(true);
                if (isSectionVisible('lowStockSection') && typeof renderLowStockAlert === 'function') renderLowStockAlert();
                if (isSectionVisible('minLowStockSection') && typeof renderMinLowStock === 'function') renderMinLowStock();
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
                if (!_suppressFirebaseWrite && fbReady && item && item.id) {
                    updateSyncStatus('syncing');
                    const keyPath = safeFirebaseKey(item.id);
                    // Push only the single updated item instead of re-uploading all designs
                    fbDB.ref(`vastra_shared_data/vastra_designs/${keyPath}`).set(item)
                        .then(() => updateSyncStatus('online'))
                        .catch(e => {
                            console.error("Fast sync error:", e);
                            updateSyncStatus('online');
                        });
                }
                return result;
            };
        }
    }
});
