const databaseName = "GistHubDB";
const databaseVersion = 5;

function openDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName, databaseVersion);
        let upgradeWasBlocked = false;

        request.onupgradeneeded = (event) => {
            const db = event.target.result;
            const transaction = event.target.transaction;

            if (!db.objectStoreNames.contains("profiles")) {
                db.createObjectStore("profiles", { keyPath: "id" });
            }

            if (event.oldVersion < 3 && db.objectStoreNames.contains("gists")) {
                // Version 2 used the gist ID alone as its key. Rebuild the store
                // with an account-qualified key while retaining all existing data.
                const legacyGists = transaction.objectStore("gists");
                const getLegacyGists = legacyGists.getAll();
                getLegacyGists.onsuccess = () => {
                    const records = getLegacyGists.result;
                    db.deleteObjectStore("gists");
                    const scopedGists = db.createObjectStore("gists", { keyPath: "storageKey" });

                    for (const gist of records) {
                        const username = (gist.cacheOwnerUsername || gist.owner?.login || "").trim().toLowerCase();
                        gist.cacheOwnerUsername = username;
                        gist.storageKey = `${username}:${gist.id}`;
                        scopedGists.put(gist);
                    }
                };
            } else if (!db.objectStoreNames.contains("gists")) {
                db.createObjectStore("gists", { keyPath: "storageKey" });
            }

            if (!db.objectStoreNames.contains("groups")) {
                db.createObjectStore("groups", { keyPath: "id" });
            }

            if (event.oldVersion < 5) {
                db.createObjectStore("scopedMetadata", { keyPath: ["libraryId", "entityType", "entityId", "field"] });
                db.createObjectStore("syncConnections", { keyPath: "connectionId" });
                const outbox = db.createObjectStore("syncOutbox", { keyPath: ["connectionId", "opId"] });
                outbox.createIndex("byConnection", ["connectionId", "status"]);
                const journal = db.createObjectStore("syncJournal", { keyPath: ["workspaceId", "libraryId", "opId"] });
                journal.createIndex("byField", ["workspaceId", "libraryId", "entityType", "entityId", "field"]);
                const conflicts = db.createObjectStore("syncConflicts", { keyPath: ["workspaceId", "libraryId", "entityType", "entityId", "field"] });
                conflicts.createIndex("byWorkspaceLibrary", ["workspaceId", "libraryId"]);
                db.createObjectStore("syncImports", { keyPath: ["connectionId", "previewDigest"] });
            }
        };

        request.onsuccess = () => {
            const db = request.result;
            if (upgradeWasBlocked) {
                db.close();
                return;
            }
            db.onversionchange = () => db.close();
            resolve(db);
        };
        request.onerror = () => reject(request.error);
        request.onblocked = () => {
            upgradeWasBlocked = true;
            reject(new Error("The local database upgrade is blocked by another open GistHub tab."));
        };
    });
}

function runTransaction(storeName, mode, operation) {
    return openDb().then((db) => new Promise((resolve, reject) => {
        let transaction;
        let request;

        try {
            transaction = db.transaction(storeName, mode);
            request = operation(transaction.objectStore(storeName));
        } catch (error) {
            db.close();
            reject(error);
            return;
        }

        transaction.oncomplete = () => {
            const result = request.result;
            db.close();
            resolve(result);
        };
        transaction.onabort = () => {
            const error = transaction.error || request.error || new Error("IndexedDB transaction was aborted.");
            db.close();
            reject(error);
        };
        transaction.onerror = () => {
            // The abort handler reports the underlying request/transaction error.
        };
    })).catch(error => {
        if (mode === "readwrite") globalThis.gistHubNotify?.('error', 'Could not save local changes');
        throw error;
    });
}

export async function initDb() {
    const db = await openDb();
    db.close();
    return true;
}

async function syncTransaction(stores, work) {
    const db = await openDb();
    try {
        await new Promise((resolve, reject) => {
            const transaction = db.transaction(stores, "readwrite");
            let failure;
            const step = action => {
                try {
                    action();
                } catch (error) {
                    failure = error;
                    transaction.abort();
                }
            };
            transaction.oncomplete = resolve;
            transaction.onabort = () => reject(failure ?? transaction.error ?? new Error("Sync transaction aborted."));
            step(() => work(transaction, step));
        });
    } finally {
        db.close();
    }
}

function preserveOperation(journal, row, step, onNew = () => {}) {
    const request = journal.get([row.workspaceId, row.libraryId, row.opId]);
    request.onsuccess = () => step(() => {
        if (!request.result) {
            journal.add(row);
            onNew();
        } else if (request.result.payloadHash !== row.payloadHash || request.result.payloadJson !== row.payloadJson) {
            throw new Error("A sync operation ID already has different content.");
        }
    });
}

function requireConnection(transaction, connectionId, scope, step, action) {
    const request = transaction.objectStore("syncConnections").get(connectionId);
    request.onsuccess = () => step(() => {
        const connection = request.result;
        if (!connection || connection.identity.githubUserId !== scope.libraryId ||
            connection.identity.workspaceId !== scope.workspaceId) {
            throw new Error("The original sync connection does not match the operation scope.");
        }
        action(connection);
    });
}

const identityFields = ["googlePermissionId", "spreadsheetId", "workspaceId", "githubUserId"];

export async function activateSyncConnection(connectionId, identity, expectedActiveId) {
    if (!connectionId || identityFields.some(field => typeof identity?.[field] !== "string" || !identity[field]) ||
        !/^\d+$/.test(identity.githubUserId)) throw new Error("A verified sync connection identity is required.");

    let active;
    await syncTransaction(["syncConnections"], (transaction, step) => {
        const store = transaction.objectStore("syncConnections");
        const request = store.getAll();
        request.onsuccess = () => step(() => {
            const selected = request.result.find(item => item.connectionId === connectionId);
            const previous = request.result.find(item => item.identity.githubUserId === identity.githubUserId &&
                item.status === "connected");
            if (selected && identityFields.some(field => selected.identity[field] !== identity[field]))
                throw new Error("An existing sync connection identity cannot change.");
            if (previous?.connectionId !== connectionId &&
                (previous?.connectionId ?? null) !== (expectedActiveId ?? null))
                throw new Error("The active sync connection changed. Refresh before switching.");
            if (previous && previous.connectionId !== connectionId)
                store.put({ ...previous, status: "disconnected", generation: previous.generation + 1 });
            active = {
                connectionId, identity, status: "connected",
                generation: (selected?.generation ?? 0) + 1,
                lastSuccessfulSyncAt: selected?.lastSuccessfulSyncAt ?? null
            };
            store.put(active);
        });
    });
    globalThis.dispatchEvent?.(new Event("gisthub-sync-committed"));
    return active;
}

export async function getActiveSyncConnection(libraryId) {
    const connections = await getAllItems("syncConnections");
    return connections.find(connection => connection.identity.githubUserId === libraryId &&
        connection.status === "connected") ?? null;
}

export async function stageSyncConnection(connectionId, identity) {
    let staged;
    await syncTransaction(["syncConnections"], (transaction, step) => {
        const store = transaction.objectStore("syncConnections");
        const request = store.get(connectionId);
        request.onsuccess = () => step(() => {
            const current = request.result;
            if (current && identityFields.some(field => current.identity[field] !== identity[field]))
                throw new Error("An existing sync connection identity cannot change.");
            staged = current ?? { connectionId, identity, status: "disconnected", generation: 0, lastSuccessfulSyncAt: null };
            if (!current) store.add(staged);
        });
    });
    return staged;
}

export async function getSyncImportReceipt(connectionId, previewDigest) {
    return await runTransaction("syncImports", "readonly", store => store.get([connectionId, previewDigest])) ?? null;
}

export async function saveSyncImportReceipt(receipt) {
    let stored;
    await syncTransaction(["syncConnections", "syncImports"], (transaction, step) => {
        const { destinationConnectionId: connectionId, previewDigest } = receipt;
        if (!connectionId || !previewDigest || !receipt.receiptId ||
            !receipt.sourceCandidateMap || Object.keys(receipt.sourceCandidateMap).length === 0)
            throw new Error("A confirmed import receipt with candidate mappings is required.");
        const connection = transaction.objectStore("syncConnections").get(connectionId);
        connection.onsuccess = () => step(() => {
            if (!connection.result) throw new Error("The import destination connection is unavailable.");
            const imports = transaction.objectStore("syncImports");
            const request = imports.get([connectionId, previewDigest]);
            request.onsuccess = () => step(() => {
                const previous = request.result;
                const candidates = Object.entries(receipt.sourceCandidateMap);
                if (previous && (previous.receiptId !== receipt.receiptId ||
                    Object.keys(previous.sourceCandidateMap).length !== candidates.length ||
                    candidates.some(([source, destination]) => previous.sourceCandidateMap[source] !== destination)))
                    throw new Error("This preview already has a different import receipt.");
                const allowed = new Set(candidates.map(([, destination]) => destination));
                const acknowledged = [...new Set([
                    ...(previous?.acknowledgedOperationIds ?? []), ...receipt.acknowledgedOperationIds
                ])].sort();
                if (acknowledged.some(id => !allowed.has(id)))
                    throw new Error("Import acknowledgement was outside the confirmed receipt.");
                stored = { ...receipt, connectionId, acknowledgedOperationIds: acknowledged };
                imports.put(stored);
            });
        });
    });
    return stored;
}

export async function commitSyncEdit(metadata, connectionId, row) {
    await syncTransaction(["scopedMetadata", "syncConnections", "syncJournal", "syncOutbox"], (transaction, step) => {
        const projection = transaction.objectStore("scopedMetadata");
        if (!connectionId) {
            if (row) throw new Error("A transport operation requires a connection.");
            projection.put(metadata);
            return;
        }
        if (!row || ["libraryId", "entityType", "entityId", "field"].some(key => row[key] !== metadata[key])) {
            throw new Error("The local edit does not match the operation.");
        }
        requireConnection(transaction, connectionId, row, step, connection => {
            preserveOperation(transaction.objectStore("syncJournal"), row, step, () => {
                projection.put(metadata);
                transaction.objectStore("syncOutbox").add({
                    connectionId, opId: row.opId, origin: connection.identity,
                    operation: { opId: row.opId, payloadHash: row.payloadHash, payloadJson: row.payloadJson },
                    status: "pending", attempts: 0
                });
            });
        });
    });
    globalThis.dispatchEvent?.(new Event("gisthub-sync-committed"));
}

export async function commitSyncReplay(connectionId, scope, generation, rows, fields, activate = false, expectedActiveId = null) {
    await syncTransaction(["scopedMetadata", "syncConnections", "syncJournal", "syncConflicts", "syncOutbox"], (transaction, step) => {
        requireConnection(transaction, connectionId, scope, step, connection => {
            const apply = connection => {
                const journal = transaction.objectStore("syncJournal");
                const outbox = transaction.objectStore("syncOutbox");
                for (const row of rows) {
                    if (row.libraryId !== scope.libraryId || row.workspaceId !== scope.workspaceId) throw new Error("Wrong replay scope.");
                    preserveOperation(journal, row, step);
                    const request = outbox.get([connectionId, row.opId]);
                    request.onsuccess = () => step(() => {
                        const pending = request.result;
                        if (pending && pending.operation.payloadHash === row.payloadHash &&
                            pending.operation.payloadJson === row.payloadJson) outbox.put({ ...pending, status: "acknowledged" });
                    });
                }
                const conflicts = transaction.objectStore("syncConflicts");
                const projection = transaction.objectStore("scopedMetadata");
                const observed = new Set(rows.map(row => row.opId));
                for (const field of fields) {
                    if (field.libraryId !== scope.libraryId || field.workspaceId !== scope.workspaceId) throw new Error("Wrong replay field scope.");
                    const key = [field.workspaceId, field.libraryId, field.entityType, field.entityId, field.field];
                    const request = journal.index("byField").getAll(key);
                    request.onsuccess = () => step(() => {
                        if (request.result.some(row => !observed.has(row.opId))) return;
                        if (field.isConflict) conflicts.put(field);
                        else conflicts.delete(key);
                        if ((field.isSuppressed || !field.isConflict) && field.candidates.length > 0 &&
                            connection.status === "connected" && (activate || connection.generation === generation)) {
                            const { libraryId, entityType, entityId, field: name } = field;
                            projection.put({ libraryId, entityType, entityId, field: name,
                                value: field.isSuppressed ? false : field.candidates[0].value });
                        }
                    });
                }
            };
            if (!activate) {
                apply(connection);
                return;
            }

            const connections = transaction.objectStore("syncConnections");
            const request = connections.getAll();
            request.onsuccess = () => step(() => {
                const active = request.result.find(item => item.identity.githubUserId === scope.libraryId && item.status === "connected");
                if ((active?.connectionId ?? null) !== expectedActiveId || connection.generation !== generation)
                    throw new Error("The active sync connection changed during the merge.");
                if (active && active.connectionId !== connectionId)
                    connections.put({ ...active, status: "disconnected", generation: active.generation + 1 });
                const next = { ...connection, status: "connected", generation: generation + 1 };
                connections.put(next);
                apply(next);
            });
        });
    });
    globalThis.dispatchEvent?.(new Event("gisthub-sync-committed"));
}

export async function saveItem(storeName, item) {
    let changed = false;
    await runTransaction(storeName, "readwrite", store => {
        if (!['gists', 'groups'].includes(storeName)) return store.put(item);
        const request = store.get(storeName === 'gists' ? item.storageKey : item.id);
        request.onsuccess = () => {
            changed = backupMetadata(storeName, request.result) !== backupMetadata(storeName, item);
            store.put(item);
        };
        return request;
    });
    if (changed) globalThis.gistHubBackup?.changed();
    if (changed || storeName === 'profiles') globalThis.gistHubNotify?.('success', 'Saved');
    return true;
}

function backupMetadata(storeName, item) {
    if (storeName === 'groups') return item?.name ?? null;
    if (!item || !(item.isBookmarked || item.collectionNames?.length || item.collectionName || item.tags?.length)) return null;
    return JSON.stringify({ bookmarked: !!item.isBookmarked, order: item.isBookmarked ? item.bookmarkOrder || 0 : 0,
        updatedAt: item.isBookmarked && !(item.bookmarkOrder > 0) ? item.updated_at : null,
        collections: [...new Set([...(item.collectionNames || []), item.collectionName].filter(Boolean))], tags: item.tags || [] });
}

export function mergeSyncedGist(incoming, existing) {
    // Never replace complete cached notes with a partial/failed GitHub response.
    const files = Object.values(incoming.files ?? {});
    if (!files.length || files.some(file => !file || file.truncated || typeof file.content !== "string")) {
        return existing;
    }
    if (existing?.isSynced === false ||
        (existing && Date.parse(existing.updated_at) > Date.parse(incoming.updated_at))) {
        return existing;
    }
    return existing ? {
        ...incoming,
        isBookmarked: existing.isBookmarked ?? false,
        bookmarkOrder: existing.bookmarkOrder ?? 0,
        collectionNames: existing.collectionNames ?? [],
        collectionName: existing.collectionName ?? null
    } : incoming;
}

export async function saveSyncedGist(incoming) {
    if (!incoming.id || !incoming.cacheOwnerUsername ||
        incoming.storageKey !== `${incoming.cacheOwnerUsername}:${incoming.id}`) {
        throw new Error("Invalid account-scoped gist key.");
    }
    let changed = false;
    await runTransaction("gists", "readwrite", store => {
        const request = store.get(incoming.storageKey);
        request.onsuccess = () => {
            // Read and merge in one transaction so another tab's bookmark wins over stale UI state.
            const merged = mergeSyncedGist(incoming, request.result);
            changed = backupMetadata('gists', merged) !== backupMetadata('gists', request.result);
            if (merged && merged !== request.result) store.put(merged);
        };
        return request;
    });
    if (changed) globalThis.gistHubBackup?.changed();
}

export function getAllItems(storeName) {
    return runTransaction(storeName, "readonly", (store) => store.getAll());
}

export async function deleteItem(storeName, id) {
    let changed = false;
    await runTransaction(storeName, "readwrite", store => {
        if (!['gists', 'groups'].includes(storeName)) return store.delete(id);
        const request = store.get(id);
        request.onsuccess = () => {
            changed = backupMetadata(storeName, request.result) !== null;
            store.delete(id);
        };
        return request;
    });
    if (changed) globalThis.gistHubBackup?.changed();
    globalThis.gistHubNotify?.('success', 'Deleted');
    return true;
}

// The backup parser validates input before this transaction merges local metadata.
export async function restoreLocalMetadata(items, groups, replaceBookmarks = false) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(['gists', 'groups'], 'readwrite');
        const gistStore = transaction.objectStore('gists'), groupStore = transaction.objectStore('groups');
        let restored = 0, missing = 0, changed = false;
        const gistsRequest = gistStore.getAll();
        gistsRequest.onsuccess = () => {
            const gists = gistsRequest.result, byKey = new Map(gists.map(gist => [gist.storageKey, gist]));
            if (replaceBookmarks) {
                const owners = new Set(items.map(item => item.username));
                for (const gist of gists) {
                    if (!owners.has(gist.cacheOwnerUsername) || !gist.isBookmarked) continue;
                    gist.isBookmarked = false; gist.bookmarkOrder = 0; gistStore.put(gist); changed = true;
                }
            }
            const ranks = new Map();
            for (const gist of gists.filter(gist => gist.isBookmarked).sort((a, b) =>
                (a.bookmarkOrder > 0 ? a.bookmarkOrder : Infinity) - (b.bookmarkOrder > 0 ? b.bookmarkOrder : Infinity) ||
                Date.parse(b.updated_at) - Date.parse(a.updated_at))) {
                const rank = (ranks.get(gist.cacheOwnerUsername) || 0) + 1;
                ranks.set(gist.cacheOwnerUsername, rank);
                if (gist.bookmarkOrder !== rank) changed = true;
                gist.bookmarkOrder = rank;
                gistStore.put(gist);
            }
            for (const item of [...items].sort((a, b) => (a.bookmarkOrder || Infinity) - (b.bookmarkOrder || Infinity))) {
                const gist = byKey.get(`${item.username}:${item.id}`);
                if (!gist) { missing++; continue; }
                const previous = backupMetadata('gists', gist);
                if (item.isBookmarked && !gist.isBookmarked) {
                    gist.isBookmarked = true;
                    gist.bookmarkOrder = (ranks.get(item.username) || 0) + 1;
                    ranks.set(item.username, gist.bookmarkOrder);
                }
                gist.collectionNames = [...new Set([...(gist.collectionNames || []), gist.collectionName, ...item.collectionNames].filter(Boolean))];
                gist.collectionName = gist.collectionNames[0] || null;
                gist.tags = [...new Set([...(gist.tags || []), ...item.tags])];
                if (previous !== backupMetadata('gists', gist)) changed = true;
                gistStore.put(gist);
                restored++;
            }
        };
        const groupsRequest = groupStore.getAll();
        groupsRequest.onsuccess = () => {
            const names = new Set(groupsRequest.result.map(group => group.name.toLowerCase()));
            for (const group of groups) {
                if (names.has(group.name.toLowerCase())) continue;
                groupStore.put({ id: crypto.randomUUID(), name: group.name, createdAt: new Date().toISOString() });
                changed = true;
                names.add(group.name.toLowerCase());
            }
        };
        transaction.oncomplete = () => { if (changed) globalThis.gistHubBackup?.changed(); resolve({ restored, missing }); };
        transaction.onabort = () => reject(transaction.error || new Error('Local settings restore was aborted.'));
        transaction.onerror = () => {};
    }).finally(() => db.close());
}
