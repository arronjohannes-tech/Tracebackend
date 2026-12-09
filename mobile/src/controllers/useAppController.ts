import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo from "@react-native-community/netinfo";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform } from "react-native";
import { getApiBaseUrl, getAssignedShipments, getOrganizationGeofences } from "../api";
import {
  createUuid,
  type PersistedState,
  type Plot,
  type Supplier,
  type SyncConflict,
} from "../domain";
import { isLanguage, translations, type Language } from "../i18n";
import {
  getStateStorageKey,
  LANGUAGE_STORAGE_KEY,
  loadState,
  saveState,
  type StateScope,
} from "../storage";
import { replaySyncUpdates, synchronize } from "../sync";
import { useAuthController } from "./useAuthController";

export type Tab = "home" | "suppliers" | "plots" | "operations" | "help";

export function useAppController() {
  const auth = useAuthController();
  const [activeTab, setActiveTab] = useState<Tab>("home");
  const [language, setLanguageState] = useState<Language>("de");
  const [state, setState] = useState<PersistedState | null>(null);
  const [online, setOnline] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [geofenceError, setGeofenceError] = useState<string | null>(null);
  const [assignmentError, setAssignmentError] = useState<string | null>(null);
  const [assignmentRefresh, setAssignmentRefresh] = useState(0);
  const persistReady = useRef(false);
  const activeScopeKey = useRef<string | null>(null);
  const scopeGeneration = useRef(0);
  const syncUpdates = useRef<Array<(current: PersistedState) => PersistedState> | null>(null);
  const t = translations[language];
  const configured = getApiBaseUrl() !== null;
  const userId = auth.session?.user.id;
  const organizationId = auth.session?.selectedOrganizationId;
  const scope = useMemo<StateScope | null>(
    () => userId && organizationId ? { userId, organizationId } : null,
    [userId, organizationId],
  );
  const scopeKey = scope ? getStateStorageKey(scope) : null;

  useEffect(() => {
    let active = true;
    void AsyncStorage.getItem(LANGUAGE_STORAGE_KEY)
      .then((storedLanguage) => {
        if (!active) return;
        if (isLanguage(storedLanguage)) setLanguageState(storedLanguage);
        setStorageError(null);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setStorageError(error instanceof Error ? error.message : String(error));
      });
    const unsubscribe = NetInfo.addEventListener((network) => {
      setOnline(Boolean(network.isConnected && network.isInternetReachable !== false));
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const generation = ++scopeGeneration.current;
    persistReady.current = false;
    activeScopeKey.current = null;
    setState(null);
    setSyncing(false);
    setSyncError(null);
    setGeofenceError(null);
    setAssignmentError(null);
    syncUpdates.current = null;
    if (!scope || !scopeKey) return;
    let active = true;
    void loadState(scope)
      .then((storedState) => {
        if (!active || scopeGeneration.current !== generation) return;
        activeScopeKey.current = scopeKey;
        persistReady.current = true;
        setState(storedState);
        setStorageError(null);
      })
      .catch((error: unknown) => {
        if (!active || scopeGeneration.current !== generation) return;
        setStorageError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
    };
  }, [scope, scopeKey]);

  useEffect(() => {
    if (
      !state ||
      !scope ||
      !scopeKey ||
      !persistReady.current ||
      activeScopeKey.current !== scopeKey
    ) return;
    void saveState(scope, state)
      .then(() => setStorageError(null))
      .catch((error: unknown) => {
        setStorageError(error instanceof Error ? error.message : String(error));
      });
  }, [scope, scopeKey, state]);

  useEffect(() => {
    if (!organizationId || !online) return;
    let active = true;
    void getOrganizationGeofences()
      .then((geofences) => {
        if (!active) return;
        update((current) => ({
          ...current,
          geofences: [
            ...current.geofences.filter((item) => item.organizationId !== organizationId),
            ...geofences.map((item) => ({ ...item, organizationId })),
          ],
        }));
        setGeofenceError(null);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setGeofenceError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      active = false;
    };
  }, [organizationId, online]);

  const stateLoaded = state !== null;
  useEffect(() => {
    if (Platform.OS !== "ios" || !scope || !scopeKey || !stateLoaded ||
        !online || !configured || syncing || activeScopeKey.current !== scopeKey) return;
    let active = true;
    void getAssignedShipments(scope)
      .then((shipments) => {
        if (!active || activeScopeKey.current !== scopeKey) return;
        update((current) => ({ ...current, assignedShipments: shipments }));
        setAssignmentError(null);
      })
      .catch((error: unknown) => {
        if (!active || activeScopeKey.current !== scopeKey) return;
        setAssignmentError(error instanceof Error ? error.message : String(error));
      });
    return () => { active = false; };
  }, [scope, scopeKey, stateLoaded, online, configured, syncing, assignmentRefresh]);

  function update(recipe: (current: PersistedState) => PersistedState) {
    syncUpdates.current?.push(recipe);
    setState((current) => current ? recipe(current) : current);
  }

  async function setLanguage(next: Language) {
    setLanguageState(next);
    try {
      await AsyncStorage.setItem(LANGUAGE_STORAGE_KEY, next);
      setStorageError(null);
    } catch (error) {
      setStorageError(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async function syncNow() {
    if (!state || !scope || !scopeKey || syncing || syncUpdates.current || activeScopeKey.current !== scopeKey) return;
    if (!configured) {
      setSyncError(t.sync.notConfiguredDetail);
      return;
    }
    setSyncing(true);
    syncUpdates.current = [];
    setSyncError(null);
    const syncingScopeKey = scopeKey;
    const syncingGeneration = scopeGeneration.current;
    const result = await synchronize(state, true, scope);
    if (activeScopeKey.current !== syncingScopeKey || scopeGeneration.current !== syncingGeneration) return;
    const queuedUpdates = syncUpdates.current ?? [];
    syncUpdates.current = null;
    setState(replaySyncUpdates(state, result.state, queuedUpdates));
    if (result.error) setSyncError(result.error.message);
    setSyncing(false);
  }

  function resolveConflict(conflict: SyncConflict, choice: "local" | "remote") {
    const now = new Date().toISOString();
    const operationId = createUuid();
    const idempotencyKey = createUuid();
    update((current) => {
      const selected = choice === "local" ? conflict.local : conflict.remote;
      const remainingOutbox = current.outbox.filter(
        (item) => item.entityType !== conflict.entityType || item.entityId !== conflict.entityId,
      );
      const base = {
        ...current,
        conflicts: current.conflicts.filter((item) => item.id !== conflict.id),
        outbox: remainingOutbox,
      };
      if (conflict.entityType === "supplier") {
        const supplier = {
          ...(selected as Supplier),
          revision: conflict.remote.revision,
          syncStatus: choice === "local" ? "pending" as const : "synced" as const,
        };
        return {
          ...base,
          suppliers: current.suppliers.map((item) => item.id === supplier.id ? supplier : item),
          outbox: choice === "local" ? [...remainingOutbox, {
            id: operationId,
            idempotencyKey,
            entityType: "supplier" as const,
            entityId: supplier.id,
            action: "upsert" as const,
            payload: supplier,
            createdAt: now,
            attempts: 0,
          }] : remainingOutbox,
        };
      }
      const plot = {
        ...(selected as Plot),
        revision: conflict.remote.revision,
        syncStatus: choice === "local" ? "pending" as const : "synced" as const,
      };
      return {
        ...base,
        plots: current.plots.map((item) => item.id === plot.id ? plot : item),
        outbox: choice === "local" ? [...remainingOutbox, {
          id: operationId,
          idempotencyKey,
          entityType: "plot" as const,
          entityId: plot.id,
          action: "upsert" as const,
          payload: plot,
          createdAt: now,
          attempts: 0,
        }] : remainingOutbox,
      };
    });
  }

  return useMemo(() => ({
    auth,
    activeTab,
    setActiveTab,
    language,
    setLanguage,
    state: activeScopeKey.current === scopeKey ? state : null,
    update,
    online,
    syncing,
    syncError,
    storageError,
    geofenceError,
    assignmentError,
    refreshAssignments: () => setAssignmentRefresh((value) => value + 1),
    syncNow,
    resolveConflict,
    t,
    configured,
    scopeKey,
  }), [
    auth,
    activeTab,
    language,
    state,
    online,
    syncing,
    syncError,
    storageError,
    geofenceError,
    assignmentError,
    t,
    configured,
    scopeKey,
  ]);
}

export type AppController = ReturnType<typeof useAppController>;
