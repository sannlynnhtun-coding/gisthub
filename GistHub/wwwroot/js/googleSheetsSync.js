import { canAppend, verifyRow, verifyRows } from "./googleSyncProtocol.mjs";

const spreadsheetMime = "application/vnd.google-apps.spreadsheet";
const driveScope = "https://www.googleapis.com/auth/drive.file";
const scripts = new Map();
let session;

function configured(options) {
    if (!options?.clientId?.endsWith(".apps.googleusercontent.com") ||
        !/^\d+$/.test(options.projectNumber ?? "") || !options.pickerApiKey?.trim()) {
        throw new Error("Google Sheets configuration is unavailable.");
    }
}

function loadScript(url) {
    if (!scripts.has(url)) {
        const pending = new Promise((resolve, reject) => {
            const script = document.createElement("script");
            script.src = url;
            script.onload = resolve;
            script.onerror = () => {
                script.remove();
                reject(new Error("Could not load Google browser services."));
            };
            document.head.append(script);
        });
        scripts.set(url, pending);
        pending.catch(() => scripts.delete(url));
    }
    return scripts.get(url);
}

export async function prepareAuthorization(options) {
    configured(options);
    if (!globalThis.google?.accounts?.oauth2)
        await loadScript("https://accounts.google.com/gsi/client");
}

export async function authorize(options) {
    configured(options);
    if (!globalThis.google?.accounts?.oauth2)
        throw new Error("Prepare Google authorization before using the connect button.");

    const current = {};
    session = current;
    try {
        const result = await new Promise((resolve, reject) => {
            const client = google.accounts.oauth2.initTokenClient({
                client_id: options.clientId,
                scope: driveScope,
                callback: response => response.access_token && !response.error
                    ? resolve(response) : reject(new Error("Google authorization was denied.")),
                error_callback: error => reject(new Error(error.type === "popup_closed"
                    ? "The Google authorization popup was closed." : "Could not open the Google authorization popup."))
            });
            client.requestAccessToken();
        });
        if (session !== current) throw new Error("Google authorization was superseded.");
        const expiresIn = Number(result.expires_in);
        if (!Number.isFinite(expiresIn) || expiresIn <= 0) throw new Error("Google token has no usable expiry.");
        current.token = result.access_token;
        current.expiresAt = Date.now() + expiresIn * 1000;
        const identity = await getGoogleJson("https://www.googleapis.com/drive/v3/about?fields=user(permissionId)", current);
        if (!identity.user?.permissionId) throw new Error("No stable Google identity was returned.");
        current.permissionId = identity.user.permissionId;
        return { permissionId: current.permissionId };
    } catch (error) {
        if (session === current) session = undefined;
        throw error;
    }
}

function requireSession(current) {
    if (current !== session || !current?.token || Date.now() >= current.expiresAt) {
        if (current === session) clearAuthorization();
        throw new Error("Google authorization expired or was cleared. Reconnect to continue.");
    }
}

async function getGoogleJson(url, current) {
    return googleJson(url, current);
}

async function googleJson(url, current, request = {}) {
    requireSession(current);
    const response = await fetch(url, {
        ...request,
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + current.token },
        signal: AbortSignal.timeout(30000)
    });
    if (response.status === 401 && current === session) clearAuthorization();
    if (!response.ok) throw new Error("Google request failed (HTTP " + response.status + ").");
    const result = await response.json();
    requireSession(current);
    return result;
}

async function readJournal(connection, current) {
    const spreadsheetUrl = "https://sheets.googleapis.com/v4/spreadsheets/" + connection.spreadsheetId;
    const endpoint = spreadsheetUrl + "/values/";
    const encoder = new TextEncoder();
    const scope = [connection.githubUserId, connection.workspaceId];
    const { sheets } = await getGoogleJson(spreadsheetUrl + "?fields=sheets(properties(title,gridProperties(rowCount)))", current);
    const rowCount = sheets?.find(sheet => sheet.properties.title === "Operations")?.properties.gridProperties?.rowCount;
    if (!Number.isInteger(rowCount) || rowCount < 1 || rowCount > 100001)
        throw new Error("Sync journal exceeds the read-back safety limit or is missing.");
    const physical = [];
    let emptyRowsSeen = false;
    for (let start = 2; start <= rowCount; start += 1000) {
        const end = Math.min(start + 999, rowCount);
        const range = encodeURIComponent("Operations!A" + start + ":C" + end);
        const { values = [] } = await getGoogleJson(endpoint + range + "?valueRenderOption=FORMULA", current);
        if (emptyRowsSeen && values.length > 0) throw new Error("Unexpected gap in the sync journal.");
        physical.push(...values);
        emptyRowsSeen ||= values.length < end - start + 1;
    }
    const operations = await verifyRows(physical, ...scope);
    const bodyBytes = [...operations.values()].reduce((bytes, row) => bytes + encoder.encode(row[2]).length, 0);
    return { operations, usage: { operations: operations.size, rows: physical.length, bodyBytes } };
}

export async function readSyncOperations(connection) {
    const current = session;
    requireSession(current);
    const verified = await inspectSyncSpreadsheet(connection.spreadsheetId, connection.githubUserId);
    if (verified.workspaceId !== connection.workspaceId || verified.googlePermissionId !== connection.googlePermissionId)
        throw new Error("Spreadsheet identity changed.");
    const journal = await readJournal(connection, current);
    return [...journal.operations.values()].map(([opId, payloadHash, payloadJson]) => ({ opId, payloadHash, payloadJson }));
}

export async function appendConfirmedImport(connection, rows) {
    const current = session;
    requireSession(current);
    if (current.permissionId !== connection.googlePermissionId || !/^[\w-]+$/.test(connection.spreadsheetId ?? ""))
        throw new Error("The selected spreadsheet does not match this authorization.");
    const verifiedConnection = await inspectSyncSpreadsheet(connection.spreadsheetId, connection.githubUserId);
    if (verifiedConnection.workspaceId !== connection.workspaceId)
        throw new Error("Spreadsheet workspace changed. Refresh the import preview.");

    const spreadsheetUrl = "https://sheets.googleapis.com/v4/spreadsheets/" + connection.spreadsheetId;
    const endpoint = spreadsheetUrl + "/values/";
    const encoder = new TextEncoder();
    const scope = [connection.githubUserId, connection.workspaceId];
    if (!Array.isArray(rows) || rows.length > 100) throw new Error("Confirmed import batch exceeds the row limit.");
    const before = await readJournal(connection, current);
    const available = new Map([...before.operations].map(([id, row]) => [id, JSON.parse(row[2])]));
    const missing = [];

    for (const row of rows) {
        const operation = await verifyRow(row, ...scope);
        const existing = before.operations.get(row[0]);
        if (existing) {
            if (existing[2] !== row[2]) throw new Error("Sync operation ID collision.");
            continue;
        }
        const hasInvalidParent = operation.parentIds.some(id => {
            const parent = available.get(id);
            return parent?.entityId !== operation.entityId || parent?.entityType !== operation.entityType;
        });
        if (available.has(row[0]) || hasInvalidParent)
            throw new Error("Confirmed batches require unique IDs and parent-first ordering.");
        available.set(row[0], operation);
        missing.push(row);

    }

    if (missing.length === 0) return rows.map(row => row[0]);
    if (!canAppend(before.usage, missing, before.operations)) {
        throw new Error("Sync capacity reached. Pending operations were retained.");
    }
    const body = JSON.stringify({ values: missing });
    if (encoder.encode(body).length > 256 * 1024) throw new Error("Confirmed import batch exceeds the encoded request limit.");

    let appendFailure;
    try {
        await googleJson(endpoint + encodeURIComponent("Operations!A:C") +
            ":append?valueInputOption=RAW&insertDataOption=INSERT_ROWS", current, { method: "POST", body });
    } catch (error) {
        appendFailure = error;
    }
    const after = await readJournal(connection, current);
    if (rows.some(row => after.operations.get(row[0])?.[2] !== row[2]))
        throw appendFailure ?? new Error("Import append has not been verified. Pending operations were retained.");
    return rows.map(row => row[0]);
}

export function clearAuthorization() {
    session = undefined;
}

export async function inspectSyncSpreadsheet(spreadsheetId, libraryId) {
    return inspectSpreadsheet(spreadsheetId, libraryId, false);
}

async function inspectSpreadsheet(spreadsheetId, libraryId, requirePrivate) {
    const current = session;
    requireSession(current);
    if (!/^[\w-]+$/.test(spreadsheetId ?? "") || !/^\d+$/.test(libraryId ?? ""))
        throw new Error("A spreadsheet and verified GitHub library are required.");

    const drive = "https://www.googleapis.com/drive/v3/files/" + spreadsheetId;
    const sheets = "https://sheets.googleapis.com/v4/spreadsheets/" + spreadsheetId;
    const file = await getGoogleJson(drive + "?fields=id,mimeType,ownedByMe,owners(permissionId),trashed,shared", current);
    if (file.id !== spreadsheetId || file.trashed) throw new Error("The selected spreadsheet is unavailable.");
    if (requirePrivate && file.shared !== false) throw new Error("The new spreadsheet could not be verified as private.");
    const { valueRanges } = await getGoogleJson(sheets +
        "/values:batchGet?ranges=Manifest!A1:B5&ranges=Operations!A1:C1&valueRenderOption=FORMULA", current);
    return validateSpreadsheet(file, valueRanges?.[0]?.values, valueRanges?.[1]?.values?.[0], current.permissionId, libraryId);
}

export async function createSyncSpreadsheet(libraryId) {
    const current = session;
    requireSession(current);
    if (!current.permissionId || !/^\d+$/.test(libraryId ?? ""))
        throw new Error("Verified Google and GitHub identities are required.");

    const workspaceId = crypto.randomUUID();
    const request = {
        properties: { title: "GistHub Sync" },
        sheets: ["Manifest", "Operations"].map(title => ({ properties: { title } }))
    };
    const created = await googleJson("https://sheets.googleapis.com/v4/spreadsheets?fields=spreadsheetId", current,
        { method: "POST", body: JSON.stringify(request) });
    if (!/^[\w-]+$/.test(created.spreadsheetId ?? "")) throw new Error("No valid new spreadsheet ID was returned.");
    await googleJson("https://sheets.googleapis.com/v4/spreadsheets/" + created.spreadsheetId + "/values:batchUpdate", current, {
        method: "POST",
        body: JSON.stringify({ valueInputOption: "RAW", data: [
            { range: "Manifest!A1:B5", values: [
                ["format", "gisthub-sync"], ["schemaVersion", "1"], ["workspaceId", workspaceId],
                ["githubUserId", libraryId], ["creatorGooglePermissionId", current.permissionId]
            ] },
            { range: "Operations!A1:C1", values: [["opId", "payloadHash", "payloadJson"]] }
        ] })
    });
    const verified = await inspectSpreadsheet(created.spreadsheetId, libraryId, true);
    if (verified.workspaceId !== workspaceId) throw new Error("New spreadsheet initialization could not be verified.");
    return verified;
}

export async function pickSpreadsheet(options) {
    configured(options);
    const current = session;
    requireSession(current);
    if (!globalThis.google?.picker) {
        await loadScript("https://apis.google.com/js/api.js");
        await new Promise((resolve, reject) => gapi.load("picker", {
            callback: resolve, onerror: () => reject(new Error("Could not load Google Picker.")),
            timeout: 15000, ontimeout: () => reject(new Error("Google Picker timed out."))
        }));
    }
    requireSession(current);
    const picker = google.picker;
    const selected = await new Promise((resolve, reject) => {
        const view = new picker.DocsView(picker.ViewId.SPREADSHEETS).setMimeTypes(spreadsheetMime);
        new picker.PickerBuilder()
            .addView(view)
            .setAppId(options.projectNumber)
            .setDeveloperKey(options.pickerApiKey)
            .setOAuthToken(current.token)
            .setOrigin(location.origin)
            .setCallback(data => {
                const action = data[picker.Response.ACTION];
                if (action === picker.Action.CANCEL) resolve(null);
                if (action === picker.Action.PICKED) {
                    const documents = data[picker.Response.DOCUMENTS];
                    const id = documents?.length === 1 && documents[0][picker.Document.ID];
                    if (id) resolve(id);
                    else reject(new Error("Select exactly one Google spreadsheet."));
                }
            }).build().setVisible(true);
    });
    requireSession(current);
    return selected;
}

export function validateSpreadsheet(file, manifestRows, operationsHeader, permissionId, libraryId) {
    if (!permissionId || file?.mimeType !== spreadsheetMime || !file.ownedByMe ||
        !file.owners?.some(owner => owner.permissionId === permissionId)) {
        throw new Error("Select a spreadsheet personally owned by this Google account.");
    }

    const required = ["format", "schemaVersion", "workspaceId", "githubUserId", "creatorGooglePermissionId"];
    const header = ["opId", "payloadHash", "payloadJson"];
    if (!Array.isArray(manifestRows) || manifestRows.length !== required.length ||
        manifestRows.some(row => !Array.isArray(row) || row.length !== 2 || typeof row[1] !== "string") ||
        !Array.isArray(operationsHeader) || operationsHeader.length !== header.length ||
        header.some((name, index) => operationsHeader[index] !== name)) {
        throw new Error("Spreadsheet initialization is incomplete.");
    }
    const manifest = Object.fromEntries(manifestRows);
    if (required.some(key => !Object.hasOwn(manifest, key)))
        throw new Error("Spreadsheet initialization is incomplete.");
    if (manifest.format !== "gisthub-sync" || manifest.schemaVersion !== "1")
        throw new Error("Unsupported sync spreadsheet schema.");
    if (manifest.githubUserId !== libraryId || manifest.creatorGooglePermissionId !== permissionId ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(manifest.workspaceId) ||
        !/^[\w-]+$/.test(file.id ?? "")) {
        throw new Error("Spreadsheet scope does not match this library.");
    }
    return { googlePermissionId: permissionId, spreadsheetId: file.id, workspaceId: manifest.workspaceId, githubUserId: libraryId };
}
