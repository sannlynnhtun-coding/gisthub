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

export async function appendConfirmedImport(connection, rows) {
    const current = session;
    requireSession(current);
    if (current.permissionId !== connection.googlePermissionId || !/^[\w-]+$/.test(connection.spreadsheetId ?? ""))
        throw new Error("The selected spreadsheet does not match this authorization.");

    const endpoint = "https://sheets.googleapis.com/v4/spreadsheets/" + connection.spreadsheetId + "/values/";
    const encoder = new TextEncoder();
    const byteLimit = 10 * 1024 * 1024;
    const hash = async json => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(json))),
        byte => byte.toString(16).padStart(2, "0")).join("");
    async function verify([id, digest, json]) {
        if (typeof json !== "string" || encoder.encode(json).length > 20 * 1024 || await hash(json) !== digest)
            throw new Error("Invalid sync operation hash or size.");
        const operation = JSON.parse(json);
        if (operation.opId !== id || operation.libraryId !== connection.githubUserId ||
            operation.workspaceId !== connection.workspaceId || !Array.isArray(operation.parentIds)) {
            throw new Error("Sync operation was outside the selected spreadsheet scope.");
        }
        return operation;
    }
    async function readJournal() {
        const operations = new Map();
        let physicalRows = 0;
        let bytes = 0;
        for (let start = 2; start <= 100002; start += 500) {
            const range = encodeURIComponent("Operations!A" + start + ":C" + (start + 499));
            const { values = [] } = await getGoogleJson(endpoint + range + "?valueRenderOption=UNFORMATTED_VALUE", current);
            physicalRows += values.length;
            for (const row of values) {
                const operation = await verify(row);
                const existing = operations.get(row[0]);
                if (existing && existing.row[2] !== row[2]) throw new Error("Sync operation ID collision.");
                if (!existing) {
                    bytes += encoder.encode(row[2]).length;
                    operations.set(row[0], { operation, row });
                }
            }
            if (values.length < 500) {
                for (const { operation } of operations.values()) {
                    if (operation.parentIds.some(id => !operations.has(id)))
                        throw new Error("Sync journal contains an unverified parent.");
                }
                return { operations, physicalRows, bytes };
            }
        }
        throw new Error("Sync journal exceeds the read-back safety limit.");
    }

    if (!Array.isArray(rows) || rows.length > 100) throw new Error("Confirmed import batch exceeds the row limit.");
    const before = await readJournal();
    const available = new Set(before.operations.keys());
    const missing = [];
    let extraBytes = 0;
    for (const row of rows) {
        const operation = await verify(row);
        const existing = before.operations.get(row[0]);
        if (existing) {
            if (existing.row[2] !== row[2]) throw new Error("Sync operation ID collision.");
            continue;
        }
        if (available.has(row[0]) || operation.parentIds.some(id => !available.has(id)))
            throw new Error("Confirmed batches require unique IDs and parent-first ordering.");
        available.add(row[0]);
        missing.push(row);
        extraBytes += encoder.encode(row[2]).length;
    }

    if (missing.length === 0) return rows.map(row => row[0]);
    if (before.operations.size >= 20000 || before.bytes >= byteLimit || before.physicalRows >= 25000 ||
        available.size > 20000 || before.bytes + extraBytes > byteLimit || before.physicalRows + missing.length > 25000) {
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
    const after = await readJournal();
    if (rows.some(row => after.operations.get(row[0])?.row[2] !== row[2]))
        throw appendFailure ?? new Error("Import append has not been verified. Pending operations were retained.");
    return rows.map(row => row[0]);
}

export function clearAuthorization() {
    session = undefined;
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
