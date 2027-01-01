import type { ConfigResponse, NodeConfig } from '../../../shared/types.ts';

export interface AdminConfigFetchInit {
  cache?: 'no-store';
  credentials?: 'same-origin';
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface AdminConfigFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type AdminConfigFetcher = (
  input: string,
  init?: AdminConfigFetchInit,
) => Promise<AdminConfigFetchResponse>;

export interface AdminUnlockState {
  gateToken: string;
  adminToken: string;
  loadedEditingNode: NodeConfig | null;
  unlocking: boolean;
  unlockError: string | null;
  needsAuth: boolean;
}

export const INITIAL_ADMIN_UNLOCK_STATE: Readonly<AdminUnlockState> = {
  gateToken: '',
  adminToken: '',
  loadedEditingNode: null,
  unlocking: false,
  unlockError: null,
  needsAuth: false,
};

export type AdminUnlockResult =
  | { status: 'unlocked'; node: NodeConfig }
  | { status: 'error'; error: string }
  | { status: 'stale' }
  | { status: 'ignored' };

export interface AdminUnlockInvalidateOptions {
  unlockError?: string | null;
  silent?: boolean;
}

export interface AdminUnlockControllerOptions {
  fetcher?: AdminConfigFetcher;
  onChange?: (state: AdminUnlockState) => void;
  initialUnlockError?: string | null;
}

export interface AdminUnlockController {
  getState(): AdminUnlockState;
  getGeneration(): number;
  isInFlight(): boolean;
  setGateToken(token: string): void;
  setAdminToken(token: string): void;
  setNeedsAuth(needsAuth: boolean): void;
  clearSecrets(): void;
  invalidate(options?: AdminUnlockInvalidateOptions): void;
  unlock(params: {
    editNodeId: string | null | undefined;
    hasAdminSession: boolean;
  }): Promise<AdminUnlockResult>;
}

export function createAdminUnlockController(
  options: AdminUnlockControllerOptions = {},
): AdminUnlockController {
  const fetcher: AdminConfigFetcher =
    options.fetcher ?? ((input, init) => fetch(input, init));
  const onChange = options.onChange;

  let generation = 0;
  let abortController: AbortController | null = null;
  let state: AdminUnlockState = {
    ...INITIAL_ADMIN_UNLOCK_STATE,
    unlockError: options.initialUnlockError ?? null,
  };

  const emit = (next: AdminUnlockState, silent = false) => {
    state = next;
    if (!silent && onChange) {
      onChange({ ...state });
    }
  };

  const invalidate = (invalidateOptions?: AdminUnlockInvalidateOptions) => {
    generation += 1;
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    emit(
      {
        gateToken: '',
        adminToken: '',
        loadedEditingNode: null,
        unlocking: false,
        unlockError: invalidateOptions?.unlockError ?? null,
        needsAuth: false,
      },
      invalidateOptions?.silent === true,
    );
  };

  const setGateToken = (token: string) => {
    emit({ ...state, gateToken: token });
  };

  const setAdminToken = (token: string) => {
    emit({ ...state, adminToken: token });
  };

  const setNeedsAuth = (needsAuth: boolean) => {
    if (state.needsAuth === needsAuth) return;
    emit({ ...state, needsAuth });
  };

  const clearSecrets = () => {
    if (state.gateToken === '' && state.adminToken === '') return;
    emit({ ...state, gateToken: '', adminToken: '' });
  };

  const unlock = async ({
    editNodeId,
    hasAdminSession,
  }: {
    editNodeId: string | null | undefined;
    hasAdminSession: boolean;
  }): Promise<AdminUnlockResult> => {
    if (!editNodeId || state.unlocking) {
      return { status: 'ignored' };
    }

    // Capture secret and immediately clear token inputs BEFORE awaiting fetch.
    const token = state.gateToken.trim();

    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    const controller = new AbortController();
    abortController = controller;
    const gen = ++generation;

    emit({
      ...state,
      gateToken: '',
      adminToken: '',
      unlocking: true,
      unlockError: null,
    });

    const isStale = () => gen !== generation || controller.signal.aborted;

    try {
      const headers: Record<string, string> = {};
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }

      const res = await fetcher('/api/config', {
        cache: 'no-store',
        credentials: 'same-origin',
        headers,
        signal: controller.signal,
      });
      if (isStale()) return { status: 'stale' };

      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (isStale()) return { status: 'stale' };

        if (res.status === 401) {
          throw new Error(
            body.error ||
              'Invalid or missing admin POLYDASH_TOKEN. Enter the admin bearer token to load node configuration.',
          );
        }
        if (res.status === 403) {
          throw new Error(
            body.error ||
              'Admin POLYDASH_TOKEN is required to read /api/config (current session is read-only or non-loopback without admin token).',
          );
        }
        throw new Error(body.error || `Failed to load /api/config (HTTP ${res.status}).`);
      }

      let cfg: ConfigResponse;
      try {
        cfg = (await res.json()) as ConfigResponse;
      } catch {
        if (isStale()) return { status: 'stale' };
        throw new Error('Failed to parse /api/config response (malformed JSON).');
      }
      if (isStale()) return { status: 'stale' };

      if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.nodes)) {
        throw new Error('Received invalid configuration payload from /api/config.');
      }

      const found = cfg.nodes.find((n) => n.id === editNodeId);
      if (!found) {
        throw new Error(
          `Node "${editNodeId}" was not found in server configuration. It may have been removed or renamed.`,
        );
      }

      if (isStale()) return { status: 'stale' };

      if (abortController === controller) {
        abortController = null;
      }

      // Real redacted config loaded — unlock edit form and pass one-time token for submit.
      const carryToken = Boolean(token && !hasAdminSession);
      emit({
        gateToken: '',
        adminToken: carryToken ? token : '',
        needsAuth: carryToken ? true : state.needsAuth,
        loadedEditingNode: found,
        unlocking: false,
        unlockError: null,
      });
      return { status: 'unlocked', node: found };
    } catch (err) {
      if (isStale()) return { status: 'stale' };
      if (abortController === controller) {
        abortController = null;
      }
      const message =
        err instanceof Error && err.message
          ? err.message
          : 'Failed to load saved node configuration.';
      // Keep gateToken & adminToken strictly cleared on network/JSON/HTTP errors.
      emit({
        ...state,
        gateToken: '',
        adminToken: '',
        loadedEditingNode: null,
        unlocking: false,
        unlockError: message,
      });
      return { status: 'error', error: message };
    } finally {
      if (gen === generation && !controller.signal.aborted) {
        if (abortController === controller) {
          abortController = null;
        }
        if (state.unlocking) {
          emit({ ...state, unlocking: false });
        }
      }
    }
  };

  return {
    getState: () => ({ ...state }),
    getGeneration: () => generation,
    isInFlight: () => abortController !== null,
    setGateToken,
    setAdminToken,
    setNeedsAuth,
    clearSecrets,
    invalidate,
    unlock,
  };
}
