// Sign-in with Keycloak (OpenID Connect), reached through the gateway at /auth (same origin).
// The form posts the credentials to the token endpoint of the public client "homeward-web"
// (direct grant, as in the reference project); the access token then goes on every call as
// "Authorization: Bearer". Tokens live in sessionStorage, so closing the tab ends the session.
const TOKEN_URL = '/auth/realms/homeward/protocol/openid-connect/token';
const LOGOUT_URL = '/auth/realms/homeward/protocol/openid-connect/logout';
const CLIENT_ID = 'homeward-web';
const KEY = 'homeward-session';
let tokens = null;
let timer = null;
let onExpired = () => {};

const claimsOf = (jwt) => JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
const post = (url, form) => fetch(url, { method: 'POST', body: new URLSearchParams({ client_id: CLIENT_ID, ...form }) });

function store(r) {
  const now = Date.now();
  tokens = { access: r.access_token, refresh: r.refresh_token, expiresAt: now + r.expires_in * 1000,
    refreshExpiresAt: r.refresh_expires_in ? now + r.refresh_expires_in * 1000 : Number.MAX_SAFE_INTEGER };
  try { sessionStorage.setItem(KEY, JSON.stringify(tokens)); } catch { /* private mode: session lasts for this page */ }
  clearTimeout(timer); // refresh one minute before the access token expires
  timer = setTimeout(refresh, Math.max(5000, tokens.expiresAt - now - 60000));
}
function clear() {
  clearTimeout(timer); tokens = null;
  try { sessionStorage.removeItem(KEY); } catch { /* ignore */ }
}

export async function login(username, password) {
  const r = await post(TOKEN_URL, { grant_type: 'password', username, password, scope: 'openid' });
  if (!r.ok) {
    const e = await r.json().catch(() => ({}));
    throw new Error(e.error === 'invalid_grant' ? 'Identifiant ou mot de passe incorrect.' : `Connexion impossible (HTTP ${r.status}).`);
  }
  store(await r.json());
}
async function refresh() {
  if (!tokens) return;
  const r = await post(TOKEN_URL, { grant_type: 'refresh_token', refresh_token: tokens.refresh }).catch(() => null);
  if (r && r.ok) store(await r.json());
  else if (r) { clear(); onExpired(); } // refresh refused: the session is over
}
export async function logout() {
  const t = tokens; clear();
  if (t) await post(LOGOUT_URL, { refresh_token: t.refresh }).catch(() => {}); // ends the Keycloak session too
}
/** Restores a session from this tab; false when the user must sign in. */
export function restore(expired) {
  onExpired = expired;
  try { tokens = JSON.parse(sessionStorage.getItem(KEY)); } catch { tokens = null; }
  if (!tokens || tokens.refreshExpiresAt < Date.now()) { clear(); return false; }
  if (tokens.expiresAt - Date.now() < 60000) refresh(); else timer = setTimeout(refresh, tokens.expiresAt - Date.now() - 60000);
  return true;
}
export const token = () => tokens && tokens.access;
export function user() {
  if (!tokens) return null;
  const c = claimsOf(tokens.access);
  const roles = (c.realm_access && c.realm_access.roles) || [];
  const role = ['ADMIN', 'PHYSICIAN', 'NURSE', 'PATIENT'].find((x) => roles.includes(x));
  return { username: c.preferred_username, firstName: c.given_name || c.preferred_username, name: c.name || c.preferred_username,
    role: role ? role.toLowerCase() : null, insuredId: c.insuredId, staffId: c.staffId };
}
/** Called by the API helpers when the gateway answers 401: back to the sign-in page. */
export function expired() { clear(); onExpired(); }
