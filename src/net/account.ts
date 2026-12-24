import { loadProfile, saveProfile, xpForLevel, type Profile } from '../game/progression';
import { loadSettings, saveSettings, type GameSettings } from '../game/settings';
import { exportBotFriends, importBotFriends, setBotFriendsSavedHook } from '../game/botFriends';
import { onLocalSave } from '../game/saveHook';
import { ADMIN_ITEMS } from '../game/cosmetics';
import { WEAPONS } from '../sim/weapons';
import { apiUrl } from './endpoint';

/**
 * Your account: sign-up and sign-in, keeping progress in the cloud (so it
 * follows you between computers), a heartbeat that tells friends where you
 * are, news from the admin, and gifts or warnings waiting in your inbox.
 * Everything works signed out too; the account only adds to it.
 */

export interface AccountUser {
  id: number;
  name: string;
  email: string | null;
  role: 'player' | 'mod' | 'admin';
  title: string | null;
  created: number;
  mutedUntil: number;
}

export interface NewsItem {
  id: number;
  text: string;
  kind: 'info' | 'event' | 'warning' | 'celebrate';
  at: number;
  until: number;
}

export interface InboxItem {
  id: number;
  kind: 'reward' | 'warning' | 'renamed' | 'reset' | 'shout';
  body: { text?: string; name?: string; from?: string; xp?: number; levels?: number; unlocks?: string[]; weaponKills?: Record<string, number>; note?: string };
  at: number;
}

export interface EventTime {
  from: number;
  until: number;
}

export interface AccountState {
  user: AccountUser | null;
  /** Friends online, unread messages and friend requests (real accounts). */
  online: number;
  unread: number;
  requests: number;
  news: NewsItem[];
  /** Running and scheduled events (start and end, ms). */
  events: Record<string, EventTime>;
  maintenance: string | null;
  /** Messages to show the player once (warnings, gifts, renames). */
  notices: string[];
  /** When the cloud save was last written. */
  savedAt: number;
}

/** Where you are, for friends and the open-rooms list. */
export interface PresenceStatus {
  state: 'menu' | 'match' | 'lobby';
  mode?: string;
  room?: { code: string; mode: string; players: number; max: number; open: boolean };
}

const TOKEN_KEY = 'fps-account-v1';
const BACKUP_KEY = 'fps-local-backup-v1';
/** Which cloud copy this computer last matched, and whether it has changes not uploaded yet. */
const SYNC_KEY = 'fps-sync-v1';
const HEARTBEAT_MS = 90_000;

let token: string | null = null;
let state: AccountState = { user: null, online: 0, unread: 0, requests: 0, news: [], events: {}, maintenance: null, notices: [], savedAt: 0 };
const listeners = new Set<(s: AccountState) => void>();
let statusOf: () => PresenceStatus = () => ({ state: 'menu' });
let pushTimer: ReturnType<typeof setTimeout> | null = null;
let beatTimer: ReturnType<typeof setInterval> | null = null;
/** Set while a cloud save is being applied, so it doesn't immediately upload itself again. */
let applying = false;

try {
  const raw = JSON.parse(localStorage.getItem(TOKEN_KEY) ?? 'null');
  if (raw?.token) {
    token = raw.token;
    state = { ...state, user: raw.user ?? null };
  }
} catch {
  /* nothing saved */
}

const set = (patch: Partial<AccountState>) => {
  state = { ...state, ...patch };
  for (const l of listeners) l(state);
};
export const account = (): AccountState => state;
export const subscribeAccount = (fn: (s: AccountState) => void): (() => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
export const setPresenceSource = (fn: () => PresenceStatus) => (statusOf = fn);
export const isStaff = () => state.user?.role === 'admin' || state.user?.role === 'mod';
export const isAdmin = () => state.user?.role === 'admin';
export const dismissNotice = () => set({ notices: state.notices.slice(1) });

export interface ApiResult<T> {
  ok: boolean;
  status: number;
  data: T & { error?: string; banned?: boolean };
}

/** Calls the game's API (same site). Network failures come back as status 0. */
export const api = async <T = Record<string, unknown>>(path: string, init: { method?: string; body?: unknown } = {}): Promise<ApiResult<T>> => {
  try {
    const res = await fetch(apiUrl(path), {
      method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body)
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string; banned?: boolean };
    // Signed out elsewhere (password reset, ban, expired): drop the stale session.
    if ((res.status === 401 && token && !path.startsWith('account/sign')) || data.banned) forget(data.error);
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: "Can't reach the server" } as T & { error: string } };
  }
};

const remember = (t: string, user: AccountUser) => {
  token = t;
  try {
    localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: t, user }));
  } catch {
    /* storage unavailable: signed in for this visit only */
  }
};

function forget(reason?: string): void {
  token = null;
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
  stopHeartbeat();
  set({ user: null, online: 0, unread: 0, requests: 0, notices: reason ? [...state.notices, reason] : state.notices });
}

// ------------------------------------------------------------- cloud save

/** Settings that belong to this device (graphics, touch), not to you. */
const DEVICE_KEYS: (keyof GameSettings)[] = ['graphics', 'quality', 'autoQuality', 'vsync', 'fpsLimit', 'touchControls'];

interface CloudSave {
  v: 1;
  profile: Profile;
  settings: Partial<GameSettings>;
  botFriends: unknown;
}

const collect = (): CloudSave => {
  const settings = { ...loadSettings('Player', 0xffffff) } as Partial<GameSettings>;
  for (const k of DEVICE_KEYS) delete settings[k];
  return { v: 1, profile: loadProfile(), settings, botFriends: exportBotFriends() };
};

/** Replaces this browser's progress with the cloud copy (device settings stay). */
const applyCloud = (save: CloudSave) => {
  applying = true;
  try {
    if (save.profile) saveProfile({ ...loadProfile(), ...save.profile });
    if (save.settings) {
      const local = loadSettings('Player', 0xffffff);
      const merged = { ...local, ...save.settings } as GameSettings;
      for (const k of DEVICE_KEYS) (merged as unknown as Record<string, unknown>)[k] = local[k];
      saveSettings(merged);
    }
    if (save.botFriends) importBotFriends(save.botFriends);
  } finally {
    applying = false;
  }
  window.dispatchEvent(new Event('fps-save-replaced'));
};

// Sync state survives reloads, so changes made offline or just before closing
// the tab are merged in next time instead of being overwritten by the cloud.
interface SyncState {
  uid: number;
  /** save_at of the cloud copy this computer last downloaded or uploaded. */
  at: number;
  /** Local changes since then. */
  dirty: boolean;
}
const readSync = (): SyncState => {
  const uid = state.user?.id ?? 0;
  try {
    const s = JSON.parse(localStorage.getItem(SYNC_KEY) ?? 'null') as SyncState | null;
    if (s && s.uid === uid) return s;
    // Saved before sync existed (or another account): treat local as changed so it's merged, not lost.
    return { uid, at: 0, dirty: !!s || uid !== 0 };
  } catch {
    return { uid, at: 0, dirty: true };
  }
};
const writeSync = (patch: Partial<SyncState>) => {
  try {
    localStorage.setItem(SYNC_KEY, JSON.stringify({ ...readSync(), ...patch, uid: state.user?.id ?? 0 }));
  } catch {
    /* ignore */
  }
};

const maxMap = (a: Record<string, number> = {}, b: Record<string, number> = {}) => {
  const out: Record<string, number> = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = Math.max(out[k] ?? 0, v ?? 0);
  return out;
};
const union = (a?: string[], b?: string[]) => (a || b ? [...new Set([...(a ?? []), ...(b ?? [])])] : undefined);

/**
 * Two computers both played since they last synced: keep the best of both.
 * Counts and unlocks only go up, so they take the higher value; ratings come
 * from whichever side played more of that mode; choices (showcase) stay local.
 */
const mergeProfile = (local: Profile, cloud: Profile): Profile => {
  const lp = local.prestige ?? 0;
  const cp = cloud.prestige ?? 0;
  const xpSide = lp !== cp ? (lp > cp ? local : cloud) : local.xp >= cloud.xp ? local : cloud;
  const ranked = (local.rankedMatches ?? 0) >= (cloud.rankedMatches ?? 0) ? local : cloud;
  const duel = (local.duelMatches ?? 0) >= (cloud.duelMatches ?? 0) ? local : cloud;
  const modes: Record<string, { played: number; won: number }> = { ...(cloud.modes ?? {}) };
  for (const [k, v] of Object.entries(local.modes ?? {})) {
    const c = modes[k];
    modes[k] = c ? { played: Math.max(c.played, v.played), won: Math.max(c.won, v.won) } : v;
  }
  return {
    ...cloud,
    ...local,
    xp: xpSide.xp,
    prestige: xpSide.prestige ?? 0,
    matches: Math.max(local.matches, cloud.matches),
    wins: Math.max(local.wins, cloud.wins),
    kills: Math.max(local.kills, cloud.kills),
    deaths: Math.max(local.deaths, cloud.deaths),
    tourneyWins: Math.max(local.tourneyWins ?? 0, cloud.tourneyWins ?? 0),
    weaponKills: maxMap(local.weaponKills, cloud.weaponKills),
    stats: maxMap(local.stats as Record<string, number>, cloud.stats as Record<string, number>),
    medals: maxMap(local.medals, cloud.medals),
    campaign: maxMap(local.campaign, cloud.campaign),
    modes,
    granted: union(local.granted, cloud.granted),
    eventsPlayed: union(local.eventsPlayed, cloud.eventsPlayed),
    sr: ranked.sr,
    rankedMatches: ranked.rankedMatches,
    rankedWins: ranked.rankedWins,
    bestSr: Math.max(local.bestSr, cloud.bestSr),
    duelSr: duel.duelSr,
    duelMatches: duel.duelMatches,
    duelWins: duel.duelWins,
    duelBestSr: Math.max(local.duelBestSr ?? 1000, cloud.duelBestSr ?? 1000)
  };
};

/** Merges a newer cloud copy into this computer's (which also changed). */
const mergeCloud = (cloud: CloudSave): CloudSave => {
  const local = collect();
  return {
    v: 1,
    profile: cloud.profile ? mergeProfile(local.profile, { ...loadProfile(), ...cloud.profile }) : local.profile,
    // Settings and loadouts: this computer was the one just used, so its choices win.
    settings: { ...(cloud.settings ?? {}), ...local.settings },
    botFriends: Array.isArray(local.botFriends) && local.botFriends.length ? local.botFriends : cloud.botFriends
  };
};

/** Something saved locally changed: upload it shortly (batched). */
export const markDirty = (): void => {
  if (!token || applying) return;
  writeSync({ dirty: true });
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => void pushNow(), 4000);
};

let syncing: Promise<void> | null = null;
/** Serialises uploads and downloads so two can't race each other. */
const exclusive = (fn: () => Promise<void>): Promise<void> => {
  const run = (syncing ?? Promise.resolve()).then(fn, fn);
  syncing = run.finally(() => {
    if (syncing === run) syncing = null;
  });
  return run;
};

export const pushNow = (): Promise<void> =>
  exclusive(async () => {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = null;
    if (!token) return;
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await api<{ saveAt: number; conflict?: boolean; save?: CloudSave | null }>('account/save', { method: 'PUT', body: { save: collect(), base: readSync().at } });
      if (r.ok) {
        writeSync({ at: r.data.saveAt, dirty: false });
        set({ savedAt: r.data.saveAt });
        return;
      }
      if (r.status !== 409) return; // offline or failed: still dirty, retried on the next change or heartbeat
      // Another computer saved first: fold its progress in, then upload the result.
      if (r.data.save) applyCloud(mergeCloud(r.data.save));
      writeSync({ at: r.data.saveAt, dirty: true });
    }
  });

/** Downloads the cloud copy if another computer changed it since we last synced. */
const pullIfNewer = (cloudAt: number): Promise<void> =>
  exclusive(async () => {
    const sync = readSync();
    if (!token || cloudAt <= sync.at) {
      if (token && sync.dirty && !pushTimer) pushTimer = setTimeout(() => void pushNow(), 0);
      return;
    }
    const r = await api<{ save: CloudSave | null; saveAt: number }>('account/me');
    if (!r.ok) return;
    const { save, saveAt } = r.data;
    if (save?.profile) applyCloud(sync.dirty ? mergeCloud(save) : save);
    writeSync({ at: saveAt });
    if (sync.dirty) {
      if (pushTimer) clearTimeout(pushTimer);
      pushTimer = setTimeout(() => void pushNow(), 0);
    }
  });

// ------------------------------------------------------------- sign-up / sign-in

const afterSignIn = async (t: string, user: AccountUser, cloud: CloudSave | null, saveAt = 0) => {
  remember(t, user);
  set({ user, notices: state.notices });
  writeSync({ at: saveAt, dirty: false });
  if (cloud && cloud.profile) {
    // Keep what was on this computer, in case it was the one that mattered.
    try {
      localStorage.setItem(BACKUP_KEY, JSON.stringify({ at: Date.now(), save: collect() }));
    } catch {
      /* ignore */
    }
    applyCloud(cloud);
  } else await pushNow();
  startHeartbeat();
};

export const signUp = async (name: string, password: string, email: string): Promise<string | null> => {
  const r = await api<{ token: string; user: AccountUser }>('account/signup', { body: { name, password, email } });
  if (!r.ok) return r.data.error ?? 'Sign-up failed';
  await afterSignIn(r.data.token, r.data.user, null);
  return null;
};

export const signIn = async (login: string, password: string): Promise<string | null> => {
  const r = await api<{ token: string; user: AccountUser; save: CloudSave | null; saveAt: number }>('account/signin', { body: { login, password } });
  if (!r.ok) return r.data.error ?? 'Sign-in failed';
  await afterSignIn(r.data.token, r.data.user, r.data.save, r.data.saveAt ?? 0);
  return null;
};

export const signOut = async (): Promise<void> => {
  if (pushTimer || readSync().dirty) await pushNow();
  await api('account/signout', { body: {} });
  forget();
  try {
    localStorage.removeItem(SYNC_KEY);
  } catch {
    /* ignore */
  }
};

/** The progress this computer had before the last sign-in replaced it. */
export const localBackup = (): { at: number } | null => {
  try {
    const b = JSON.parse(localStorage.getItem(BACKUP_KEY) ?? 'null');
    return b?.at ? { at: b.at } : null;
  } catch {
    return null;
  }
};
export const restoreLocalBackup = (): void => {
  try {
    const b = JSON.parse(localStorage.getItem(BACKUP_KEY) ?? 'null');
    if (b?.save) {
      applyCloud(b.save);
      markDirty();
    }
  } catch {
    /* ignore */
  }
};

// ------------------------------------------------------------- heartbeat and inbox

/** Applies a gift from the admin or a code to your progress. */
export const applyReward = (body: InboxItem['body']): void => {
  const p = loadProfile();
  if (body.xp) p.xp = Math.max(0, p.xp + body.xp);
  if (body.levels) {
    const lvl = Math.max(1, Math.min(55, levelFromXp(p.xp) + body.levels));
    p.xp = xpForLevel(lvl);
  }
  if (body.unlocks?.length) p.granted = [...new Set([...(p.granted ?? []), ...body.unlocks])];
  if (body.weaponKills) for (const [w, k] of Object.entries(body.weaponKills)) {
    if (w === '*') for (const id of Object.keys(WEAPONS)) p.weaponKills[id] = Math.max(p.weaponKills[id] ?? 0, k);
    else p.weaponKills[w] = (p.weaponKills[w] ?? 0) + k;
  }
  saveProfile(p);
  window.dispatchEvent(new Event('fps-save-replaced'));
};
const levelFromXp = (xp: number) => {
  let l = 1;
  while (l < 55 && xp >= xpForLevel(l + 1)) l++;
  return l;
};

const handleInbox = async (items: InboxItem[]) => {
  if (!items.length) return;
  const notices: string[] = [];
  for (const it of items) {
    if (it.kind === 'reward') {
      applyReward(it.body);
      notices.push(`Gift from the admin${it.body.note ? `: ${it.body.note}` : ''}`);
    } else if (it.kind === 'warning') notices.push(`Warning from a moderator: ${it.body.text}`);
    else if (it.kind === 'renamed') notices.push(`A moderator changed your username to ${it.body.name}.`);
    else if (it.kind === 'shout') notices.push(`Message from ${it.body.from ?? 'the admin'}: ${it.body.text}`);
    else if (it.kind === 'reset') {
      try {
        localStorage.removeItem('fps-profile-v1');
      } catch {
        /* ignore */
      }
      window.dispatchEvent(new Event('fps-save-replaced'));
      notices.push('Your progress was reset by the admin.');
    }
  }
  set({ notices: [...state.notices, ...notices] });
  await api('inbox/ack', { body: { ids: items.map((i) => i.id) } });
  markDirty();
};

export const heartbeat = async (): Promise<void> => {
  if (!token) return;
  const r = await api<{ user: AccountUser; online: number; unread: number; requests: number; inbox: InboxItem[]; news: NewsItem[]; events: Record<string, EventTime>; maintenance: string | null; saveAt?: number }>('account/heartbeat', { body: { status: statusOf() } });
  if (!r.ok) return;
  const d = r.data;
  if (token) remember(token, d.user);
  set({ user: d.user, online: d.online, unread: d.unread, requests: d.requests, news: d.news, events: d.events, maintenance: d.maintenance });
  // Staff get their title to wear; the admin gets every admin-only item.
  const staff = d.user.role === 'admin' ? ADMIN_ITEMS : d.user.role === 'mod' ? ['staff_mod'] : null;
  if (staff) {
    const p = loadProfile();
    if (staff.some((id) => !(p.granted ?? []).includes(id))) {
      p.granted = [...new Set([...(p.granted ?? []), ...staff])];
      saveProfile(p);
      window.dispatchEvent(new Event('fps-save-replaced'));
    }
  }
  // Another computer saved progress: bring it in (merged if this one changed too).
  if (typeof d.saveAt === 'number') await pullIfNewer(d.saveAt);
  await handleInbox(d.inbox);
};

const startHeartbeat = () => {
  stopHeartbeat();
  void heartbeat();
  beatTimer = setInterval(() => void heartbeat(), HEARTBEAT_MS);
};
function stopHeartbeat() {
  if (beatTimer) clearInterval(beatTimer);
  beatTimer = null;
}

/** Signed out, news still shows (events, maintenance notices). */
export const refreshNews = async (): Promise<void> => {
  const r = await api<{ news: NewsItem[]; events: Record<string, EventTime>; maintenance: string | null }>('news');
  if (r.ok) set({ news: r.data.news, events: r.data.events, maintenance: r.data.maintenance });
};

/** A one-time ticket proving to a room's host that you're the admin (null if you aren't). */
export const adminTicket = async (): Promise<string | null> => {
  if (state.user?.role !== 'admin') return null;
  const r = await api<{ ticket: string }>('account/admin-ticket', { body: {} });
  return r.ok ? r.data.ticket : null;
};

/** Host side: does this ticket really belong to the admin account `name`? */
export const checkAdminTicket = async (ticket: string, name: string): Promise<boolean> => {
  const r = await api<{ admin: boolean }>('account/admin-check', { body: { ticket, name } });
  return r.ok && r.data.admin === true;
};

/** Is a global event (double XP...) running right now? */
export const eventOn = (key: string): boolean => {
  const e = state.events[key];
  const now = Date.now();
  return !!e && e.from <= now && now < e.until;
};

/** The events running right now. */
export const liveEvents = (): string[] => Object.keys(state.events).filter(eventOn);

/** Change your account's username (once a week for players). */
export const renameAccount = async (name: string): Promise<string | null> => {
  const r = await api<{ user: AccountUser }>('account/rename', { body: { name } });
  if (!r.ok) return r.data.error ?? 'Could not change it';
  if (token) remember(token, r.data.user);
  set({ user: r.data.user });
  return null;
};

export const redeemCode = async (code: string): Promise<string> => {
  const r = await api<{ reward: InboxItem['body'] }>('redeem', { body: { code } });
  if (!r.ok) return r.data.error ?? 'That code did not work';
  applyReward(r.data.reward);
  markDirty();
  return 'Code redeemed!';
};

/** Starts things up on page load: resumes a saved session, or just fetches the news. */
export const startAccount = (): void => {
  onLocalSave(markDirty);
  setBotFriendsSavedHook(markDirty);
  if (token) startHeartbeat();
  else void refreshNews();
  // Coming back to the tab (maybe after playing on another computer): check for newer progress.
  let lastFocusBeat = 0;
  const refresh = () => {
    if (!token || document.visibilityState !== 'visible' || Date.now() - lastFocusBeat < 15_000) return;
    lastFocusBeat = Date.now();
    void heartbeat();
  };
  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('focus', refresh);
  // Leaving: send the last changes. If another computer saved first the server refuses,
  // and the change stays marked unsynced so the next visit merges it.
  window.addEventListener('pagehide', () => {
    if (pushTimer && token) {
      clearTimeout(pushTimer);
      try {
        void fetch(apiUrl('account/save'), { method: 'PUT', keepalive: true, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ save: collect(), base: readSync().at }) });
      } catch {
        /* ignore */
      }
    }
  });
};
