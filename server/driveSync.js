// Google Drive photo sync — zero-dependency (JWT signed with node:crypto).
// Env vars:
//   GOOGLE_SERVICE_ACCOUNT_JSON — the full service-account JSON (or a path to it locally)
//   DRIVE_FOLDER_ID             — optional; auto-discovers the folder shared with the
//                                 service account if not set
// Syncs every 10 minutes: downloads new images (HEIC → JPEG converted), removes
// photos deleted from the folder. Photos uploaded via /upload (drive_id NULL) are
// never touched by this sync.

import crypto from 'node:crypto';
import fs from 'node:fs';
import photosDb from './photos.js';

const SYNC_INTERVAL_MS = 10 * 60 * 1000;
const IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

let cachedToken = null; // { token, expiry }
let cachedFolderId = null;

// ---------- Service-account JWT auth ----------
function loadSa() {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    // Full JSON pasted as an env var
    return JSON.parse(raw);
  } catch {
    // A file path (local dev convenience)
    return JSON.parse(fs.readFileSync(raw, 'utf8'));
  }
}

const SA = loadSa();

async function getAccessToken() {
  if (cachedToken && cachedToken.expiry > Date.now() + 60_000) return cachedToken.token;
  if (!SA) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON not set/valid');

  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const claims = {
    iss: SA.client_email,
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  };
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const unsigned = `${b64(header)}.${b64(claims)}`;
  const signature = crypto.createSign('RSA-SHA256').update(unsigned).sign(SA.private_key, 'base64url');
  const jwt = `${unsigned}.${signature}`;

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt
    })
  });
  if (!res.ok) throw new Error(`token fetch ${res.status}: ${await res.text()}`);
  const json = await res.json();
  cachedToken = { token: json.access_token, expiry: Date.now() + json.expires_in * 1000 };
  return cachedToken.token;
}

async function driveApi(path, binary = false) {
  const token = await getAccessToken();
  const res = await fetch(`https://www.googleapis.com/${path}`, {
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) throw new Error(`drive api ${path} -> ${res.status}: ${await res.text()}`);
  return binary ? Buffer.from(await res.arrayBuffer()) : res.json();
}

// ---------- Folder discovery ----------
async function findFolderId() {
  if (process.env.DRIVE_FOLDER_ID) return process.env.DRIVE_FOLDER_ID;
  if (cachedFolderId) return cachedFolderId;

  // "sharedWithMe" finds folders shared with the service account (skip items whose
  // parents are also in the result, so we list only top-level shared folders)
  const json = await driveApi(
    'drive/v3/files?q=' +
      encodeURIComponent("sharedWithMe and mimeType='application/vnd.google-apps.folder' and trashed=false")
  );
  const folders = json.files || [];
  if (folders.length === 0) throw new Error('No Drive folder shared with the service account');
  if (folders.length > 1) {
    const names = folders.map((f) => f.name).join(', ');
    throw new Error(`Multiple shared folders found (${names}) — set DRIVE_FOLDER_ID to pick one`);
  }
  cachedFolderId = folders[0].id;
  console.log(`driveSync: using shared folder "${folders[0].name}" (${cachedFolderId})`);
  return cachedFolderId;
}

// ---------- HEIC conversion ----------
async function convertHeic(buffer, quality = 0.8) {
  const heicConvert = (await import('heic-convert')).default;
  const out = await heicConvert({ buffer, format: 'JPEG', quality });
  return Buffer.from(out);
}

// ---------- Sync ----------
export async function syncOnce(log = console.log) {
  const folderId = await findFolderId();

  let pageToken = null;
  const remote = []; // { id, name, mime }
  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed=false`,
      fields: 'nextPageToken, files(id,name,mimeType,size)',
      pageSize: 200
    });
    if (pageToken) params.set('pageToken', pageToken);
    const json = await driveApi(`drive/v3/files?${params}`);
    for (const f of json.files || []) {
      if (IMAGE_MIMES.has(f.mimeType)) remote.push(f);
    }
    pageToken = json.nextPageToken;
  } while (pageToken);

  let added = 0;
  const driveIds = [];
  for (const f of remote) {
    driveIds.push(f.id);
    if (await photosDb.getByDriveId(f.id)) continue; // already synced
    try {
      let buf = await driveApi(`drive/v3/files/${f.id}?alt=media`, true);
      let mime = f.mimeType;
      let name = f.name.replace(/\.[^.]+$/, '');

      if (mime === 'image/heic' || mime === 'image/heif') {
        buf = await convertHeic(buf);
        mime = 'image/jpeg';
      }
      const existing = await photosDb.getByDriveId(f.id);
      if (existing) continue;
      const id = await photosDb.insertWithDriveId(`${name}.jpg`, mime, buf.length, buf, f.id);
      if (id) added++;
    } catch (e) {
      log(`driveSync: failed on "${f.name}": ${e.message}`);
    }
  }

  const removed = await photosDb.removeDriveOrphans(driveIds);
  return { added, removed, total: remote.length };
}

export function startDriveSync() {
  if (!SA) {
    console.log('driveSync: GOOGLE_SERVICE_ACCOUNT_JSON not set — Drive sync disabled (use /upload)');
    return;
  }
  const run = async () => {
    try {
      const { added, removed, total } = await syncOnce();
      if (added || removed) console.log(`driveSync: +${added} -${removed} (${total} in folder)`);
    } catch (e) {
      console.error('driveSync:', e.message); // never crash the server; retry next cycle
    }
  };
  run(); // sync immediately on boot
  setInterval(run, SYNC_INTERVAL_MS);
}
