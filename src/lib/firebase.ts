import { initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
void testConnection();

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
  return cleaned || 'default';
}

const FIRESTORE_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Cloud sync timed out (${label}) after ${Math.round(ms / 1000)}s. Check your connection and retry.`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function formatCloudSyncError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Cloud sync error');
  let detail = raw;
  let op = '';
  try {
    const parsed = JSON.parse(raw) as Partial<FirestoreErrorInfo>;
    if (parsed && typeof parsed.error === 'string') {
      detail = parsed.error;
      if (parsed.operationType) op = String(parsed.operationType);
    }
  } catch {
    // not JSON
  }
  const lower = detail.toLowerCase();
  if (lower.includes('permission-denied') || lower.includes('insufficient permissions')) {
    return 'Permission denied by Firestore rules. Try signing out and back in.';
  }
  if (lower.includes('unavailable') || lower.includes('offline')) {
    return 'Cloud database is unreachable right now. Local storage is still active.';
  }
  if (lower.includes('deadline-exceeded') || lower.includes('timed out')) {
    return 'Cloud sync timed out. Click Retry Sync to try again.';
  }
  if (lower.includes('quota') || lower.includes('resource-exhausted')) {
    return 'Firestore quota temporarily reached. Changes remain saved locally.';
  }
  if (lower.includes('popup-closed-by-user')) {
    return 'Sign-in window was closed before finishing.';
  }
  if (lower.includes('popup-blocked')) {
    return 'Browser blocked the Google sign-in popup. Allow popups and try again.';
  }
  if (lower.includes('unauthorized-domain')) {
    const host = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
    return `Domain "${host}" is not authorized in Firebase Auth. Add "${host}" in Firebase Console -> Authentication -> Settings -> Authorized domains (project ${firebaseConfig.projectId}).`;
  }
  if (detail.length > 160) {
    return `${op ? `Sync ${op} failed: ` : ''}${detail.slice(0, 157)}...`;
  }
  return detail;
}

const ensuredProfileUids = new Set<string>();
const ensuringProfilePromises = new Map<string, Promise<void>>();

function sanitizeFirestoreValue<T>(val: T): T {
  if (Array.isArray(val)) {
    return val.map((item) => sanitizeFirestoreValue(item)) as unknown as T;
  }
  if (val && typeof val === 'object' && Object.getPrototypeOf(val) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = sanitizeFirestoreValue(v);
      }
    }
    return out as T;
  }
  return val;
}

export async function ensureUserProfileDoc(user: User, verifyServer: boolean = false): Promise<void> {
  if (!user.uid) return;
  const inflight = ensuringProfilePromises.get(user.uid);
  if (inflight) return inflight;

  const task = (async () => {
    const userPath = `users/${user.uid}`;
    const ref = doc(db, 'users', user.uid);
    try {
      let existingSnap;
      try {
        existingSnap = await withTimeout(
          verifyServer ? getDocFromServer(ref) : getDoc(ref),
          7_000,
          'profile check',
        );
      } catch {
        existingSnap = await withTimeout(getDoc(ref), 7_000, 'profile cache check');
      }
      const email = (user.email || `${user.uid}@local.user`).slice(0, 320);
      const displayName = (user.displayName || email.split('@')[0] || 'Trader').slice(0, 120);
      if (existingSnap.exists()) {
        const prev = existingSnap.data();
        if (prev?.email !== email || prev?.displayName !== displayName) {
          await withTimeout(
            updateDoc(ref, {
              email,
              displayName,
              updatedAt: serverTimestamp(),
            }),
            FIRESTORE_TIMEOUT_MS,
            'profile update',
          );
        }
      } else {
        await withTimeout(
          setDoc(ref, {
            ownerId: user.uid,
            email,
            displayName,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          }),
          FIRESTORE_TIMEOUT_MS,
          'profile create',
        );
      }
      ensuredProfileUids.add(user.uid);
    } catch (error) {
      ensuredProfileUids.delete(user.uid);
      handleFirestoreError(error, OperationType.WRITE, userPath);
    } finally {
      ensuringProfilePromises.delete(user.uid);
    }
  })();

  ensuringProfilePromises.set(user.uid, task);
  return task;
}

async function ensureParentReady(uid: string): Promise<void> {
  if (ensuredProfileUids.has(uid)) return;
  if (auth.currentUser && auth.currentUser.uid === uid) {
    await ensureUserProfileDoc(auth.currentUser, false);
  }
}

export async function signInWithGoogleCloud(): Promise<User | null> {
  const provider = new GoogleAuthProvider();
  const res = await signInWithPopup(auth, provider);
  if (res.user) {
    void ensureUserProfileDoc(res.user, false).catch((e) => {
      console.warn('[CloudSync] Profile ensure deferred after sign-in:', e);
    });
  }
  return res.user;
}

export async function signOutCloud(): Promise<void> {
  ensuredProfileUids.clear();
  ensuringProfilePromises.clear();
  await signOut(auth);
}

export function subscribeAuthUser(cb: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, async (u) => {
    if (u) {
      void ensureUserProfileDoc(u, false).catch((e) => {
        console.warn('[CloudSync] Failed ensuring profile doc on auth change:', e);
      });
    } else {
      ensuredProfileUids.clear();
      ensuringProfilePromises.clear();
    }
    cb(u);
  });
}

export type SupportedCloudSymbol = 'NQ' | 'ES' | 'GC' | 'BTC';

export interface CloudChartState {
  symbol: SupportedCloudSymbol;
  drawings: Record<string, unknown>[];
  fixedVpRange: { startTs: number; endTs: number } | null;
}

export type MultiTemplateLayout = 'auto' | '1x1' | '2x1' | '1x2' | '2x2' | '3x2';
export type MultiTemplateHeightPreset = 'compact' | 'standard' | 'tall';

export async function saveChartStateToCloud(
  uid: string,
  symbol: SupportedCloudSymbol,
  drawings: Record<string, unknown>[],
  fixedVpRange: { startTs: number; endTs: number } | null
): Promise<{ drawingsTruncated: boolean }> {
  const path = `users/${uid}/chartStates/${symbol}`;
  const ref = doc(db, 'users', uid, 'chartStates', symbol);
  const drawingsTruncated = drawings.length > 80;
  const boundedDrawings = sanitizeFirestoreValue(drawings.slice(0, 80));
  const cleanVp =
    fixedVpRange && Number.isFinite(fixedVpRange.startTs) && Number.isFinite(fixedVpRange.endTs)
      ? { startTs: fixedVpRange.startTs, endTs: fixedVpRange.endTs }
      : null;

  try {
    await ensureParentReady(uid);
    const snap = await withTimeout(getDoc(ref), 8_000, 'chart read');
    if (snap.exists()) {
      await withTimeout(
        updateDoc(ref, {
          drawings: boundedDrawings,
          fixedVpRange: cleanVp,
          updatedAt: serverTimestamp(),
        }),
        FIRESTORE_TIMEOUT_MS,
        'chart update',
      );
    } else {
      await withTimeout(
        setDoc(ref, {
          ownerId: uid,
          symbol,
          drawings: boundedDrawings,
          fixedVpRange: cleanVp,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }),
        FIRESTORE_TIMEOUT_MS,
        'chart save',
      );
    }
    return { drawingsTruncated };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function saveUserSettingsToCloud(
  uid: string,
  prefs: Record<string, unknown>
): Promise<{ prefsTruncated: boolean }> {
  const path = `users/${uid}/settings/prefs`;
  const ref = doc(db, 'users', uid, 'settings', 'prefs');
  const validEntries = Object.entries(prefs).filter(([, v]) => v !== undefined);
  const prefsTruncated = validEntries.length > 64;
  const boundedPrefs = sanitizeFirestoreValue(Object.fromEntries(validEntries.slice(0, 64)));
  try {
    await ensureParentReady(uid);
    const snap = await withTimeout(getDoc(ref), 8_000, 'settings read');
    if (snap.exists()) {
      await withTimeout(
        updateDoc(ref, {
          prefs: boundedPrefs,
          updatedAt: serverTimestamp(),
        }),
        FIRESTORE_TIMEOUT_MS,
        'settings update',
      );
    } else {
      await withTimeout(
        setDoc(ref, {
          ownerId: uid,
          prefs: boundedPrefs,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }),
        FIRESTORE_TIMEOUT_MS,
        'settings save',
      );
    }
    return { prefsTruncated };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function savePaperSessionToCloud(
  uid: string,
  sessionId: string,
  sessionData: Record<string, unknown>
): Promise<void> {
  const cleanId = sanitizeId(sessionId);
  const path = `users/${uid}/paperSessions/${cleanId}`;
  const ref = doc(db, 'users', uid, 'paperSessions', cleanId);
  const boundedData = sanitizeFirestoreValue(
    Object.fromEntries(Object.entries(sessionData).filter(([, v]) => v !== undefined).slice(0, 36))
  );
  try {
    await ensureParentReady(uid);
    const snap = await withTimeout(getDoc(ref), 8_000, 'paper session read');
    if (snap.exists()) {
      await withTimeout(
        updateDoc(ref, {
          sessionData: boundedData,
          updatedAt: serverTimestamp(),
        }),
        FIRESTORE_TIMEOUT_MS,
        'paper session update',
      );
    } else {
      await withTimeout(
        setDoc(ref, {
          ownerId: uid,
          sessionId: cleanId,
          sessionData: boundedData,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }),
        FIRESTORE_TIMEOUT_MS,
        'paper session save',
      );
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deletePaperSessionFromCloud(uid: string, sessionId: string): Promise<void> {
  const cleanId = sanitizeId(sessionId);
  const path = `users/${uid}/paperSessions/${cleanId}`;
  try {
    await ensureParentReady(uid);
    await withTimeout(deleteDoc(doc(db, 'users', uid, 'paperSessions', cleanId)), FIRESTORE_TIMEOUT_MS, 'paper session delete');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function saveMultiTemplateToCloud(
  uid: string,
  templateId: string,
  name: string,
  layout: MultiTemplateLayout,
  panes: Record<string, unknown>[],
  heightPreset: MultiTemplateHeightPreset = 'standard'
): Promise<void> {
  const cleanId = sanitizeId(templateId);
  const path = `users/${uid}/multiTemplates/${cleanId}`;
  const ref = doc(db, 'users', uid, 'multiTemplates', cleanId);
  const cleanName = (name || 'Workspace Layout').slice(0, 64);
  const cleanPanes = sanitizeFirestoreValue(panes.slice(0, 6));
  const cleanLayout: MultiTemplateLayout =
    layout === 'auto' || layout === '1x1' || layout === '2x1' || layout === '1x2' || layout === '2x2' || layout === '3x2'
      ? layout
      : '2x2';
  const cleanHeight: MultiTemplateHeightPreset =
    heightPreset === 'compact' || heightPreset === 'tall' ? heightPreset : 'standard';
  try {
    await ensureParentReady(uid);
    const snap = await withTimeout(getDoc(ref), 8_000, 'template read');
    if (snap.exists()) {
      await withTimeout(
        updateDoc(ref, {
          name: cleanName,
          layout: cleanLayout,
          heightPreset: cleanHeight,
          panes: cleanPanes,
          updatedAt: serverTimestamp(),
        }),
        FIRESTORE_TIMEOUT_MS,
        'template update',
      );
    } else {
      await withTimeout(
        setDoc(ref, {
          ownerId: uid,
          templateId: cleanId,
          name: cleanName,
          layout: cleanLayout,
          heightPreset: cleanHeight,
          panes: cleanPanes,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }),
        FIRESTORE_TIMEOUT_MS,
        'template save',
      );
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteMultiTemplateFromCloud(uid: string, templateId: string): Promise<void> {
  const cleanId = sanitizeId(templateId);
  const path = `users/${uid}/multiTemplates/${cleanId}`;
  try {
    await ensureParentReady(uid);
    await withTimeout(deleteDoc(doc(db, 'users', uid, 'multiTemplates', cleanId)), FIRESTORE_TIMEOUT_MS, 'template delete');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function saveBacktestRunToCloud(
  uid: string,
  runId: string,
  summary: Record<string, unknown>,
  trades: Record<string, unknown>[]
): Promise<{ tradesTruncated: boolean }> {
  const cleanId = sanitizeId(runId);
  const path = `users/${uid}/backtestRuns/${cleanId}`;
  const ref = doc(db, 'users', uid, 'backtestRuns', cleanId);
  const cleanSummary = sanitizeFirestoreValue(
    Object.fromEntries(Object.entries(summary).filter(([, v]) => v !== undefined).slice(0, 56))
  );
  const tradesTruncated = trades.length > 250;
  const cleanTrades = sanitizeFirestoreValue(trades.slice(0, 250));
  try {
    await ensureParentReady(uid);
    const snap = await withTimeout(getDoc(ref), 8_000, 'backtest read');
    if (snap.exists()) {
      await withTimeout(
        updateDoc(ref, {
          summary: cleanSummary,
          trades: cleanTrades,
          updatedAt: serverTimestamp(),
        }),
        FIRESTORE_TIMEOUT_MS,
        'backtest update',
      );
    } else {
      await withTimeout(
        setDoc(ref, {
          ownerId: uid,
          runId: cleanId,
          summary: cleanSummary,
          trades: cleanTrades,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        }),
        FIRESTORE_TIMEOUT_MS,
        'backtest save',
      );
    }
    return { tradesTruncated };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, path);
  }
}

export async function deleteBacktestRunFromCloud(uid: string, runId: string): Promise<void> {
  const cleanId = sanitizeId(runId);
  const path = `users/${uid}/backtestRuns/${cleanId}`;
  try {
    await ensureParentReady(uid);
    await withTimeout(deleteDoc(doc(db, 'users', uid, 'backtestRuns', cleanId)), FIRESTORE_TIMEOUT_MS, 'backtest delete');
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, path);
  }
}

export interface CloudSyncBundle {
  chartStates: Record<string, CloudChartState>;
  settings: Record<string, unknown> | null;
  paperSessions: Record<string, Record<string, unknown>>;
  multiTemplates: Array<{
    id: string;
    name: string;
    layout: MultiTemplateLayout;
    heightPreset?: MultiTemplateHeightPreset;
    panes: Record<string, unknown>[];
  }>;
  backtestRuns: Array<{ runId: string; summary: Record<string, unknown>; trades: Record<string, unknown>[] }>;
}

export async function loadAllCloudSyncData(uid: string): Promise<CloudSyncBundle> {
  const bundle: CloudSyncBundle = {
    chartStates: {},
    settings: null,
    paperSessions: {},
    multiTemplates: [],
    backtestRuns: [],
  };

  await ensureParentReady(uid).catch((e) => {
    console.warn('[CloudSync] ensureParentReady failed before load, continuing:', e);
  });

  const [chartRes, settingsRes, paperRes, tplRes, btRes] = await Promise.allSettled([
    withTimeout(
      getDocs(query(collection(db, `users/${uid}/chartStates`), where('ownerId', '==', uid), limit(10))),
      FIRESTORE_TIMEOUT_MS,
      'chartStates',
    ),
    withTimeout(
      getDoc(doc(db, 'users', uid, 'settings', 'prefs')),
      FIRESTORE_TIMEOUT_MS,
      'settings',
    ),
    withTimeout(
      getDocs(query(collection(db, `users/${uid}/paperSessions`), where('ownerId', '==', uid), limit(20))),
      FIRESTORE_TIMEOUT_MS,
      'paperSessions',
    ),
    withTimeout(
      getDocs(query(collection(db, `users/${uid}/multiTemplates`), where('ownerId', '==', uid), limit(20))),
      FIRESTORE_TIMEOUT_MS,
      'multiTemplates',
    ),
    withTimeout(
      getDocs(query(collection(db, `users/${uid}/backtestRuns`), where('ownerId', '==', uid), limit(25))),
      FIRESTORE_TIMEOUT_MS,
      'backtestRuns',
    ),
  ]);

  let failures = 0;
  let firstError: unknown = null;

  if (chartRes.status === 'fulfilled') {
    chartRes.value.forEach((d) => {
      const data = d.data();
      if (data?.symbol) {
        bundle.chartStates[data.symbol] = {
          symbol: data.symbol,
          drawings: Array.isArray(data.drawings) ? data.drawings : [],
          fixedVpRange: data.fixedVpRange ?? null,
        };
      }
    });
  } else {
    failures++;
    firstError = firstError ?? chartRes.reason;
    console.warn('[CloudSync] chartStates load failed:', chartRes.reason);
  }

  if (settingsRes.status === 'fulfilled') {
    if (settingsRes.value.exists()) {
      bundle.settings = settingsRes.value.data()?.prefs ?? null;
    }
  } else {
    failures++;
    firstError = firstError ?? settingsRes.reason;
    console.warn('[CloudSync] settings load failed:', settingsRes.reason);
  }

  if (paperRes.status === 'fulfilled') {
    paperRes.value.forEach((d) => {
      const data = d.data();
      if (data?.sessionId && data?.sessionData) {
        bundle.paperSessions[data.sessionId] = data.sessionData;
      }
    });
  } else {
    failures++;
    firstError = firstError ?? paperRes.reason;
    console.warn('[CloudSync] paperSessions load failed:', paperRes.reason);
  }

  if (tplRes.status === 'fulfilled') {
    tplRes.value.forEach((d) => {
      const data = d.data();
      if (data?.templateId) {
        bundle.multiTemplates.push({
          id: data.templateId,
          name: data.name || 'Saved Layout',
          layout: data.layout || '2x2',
          heightPreset:
            data.heightPreset === 'compact' || data.heightPreset === 'tall' ? data.heightPreset : 'standard',
          panes: Array.isArray(data.panes) ? data.panes : [],
        });
      }
    });
  } else {
    failures++;
    firstError = firstError ?? tplRes.reason;
    console.warn('[CloudSync] multiTemplates load failed:', tplRes.reason);
  }

  if (btRes.status === 'fulfilled') {
    btRes.value.forEach((d) => {
      const data = d.data();
      if (data?.runId && data?.summary) {
        bundle.backtestRuns.push({
          runId: data.runId,
          summary: data.summary,
          trades: Array.isArray(data.trades) ? data.trades : [],
        });
      }
    });
  } else {
    failures++;
    firstError = firstError ?? btRes.reason;
    console.warn('[CloudSync] backtestRuns load failed:', btRes.reason);
  }

  if (failures === 5) {
    handleFirestoreError(firstError, OperationType.LIST, `users/${uid}`);
  }

  return bundle;
}
