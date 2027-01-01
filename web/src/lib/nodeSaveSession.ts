import type { NodeConfig } from '../../../shared/types.ts';

export interface NodeSaveFetchInit {
  method: 'POST' | 'PATCH';
  headers: Record<string, string>;
  credentials?: 'same-origin';
  body: string;
  signal?: AbortSignal;
}

export interface NodeSaveFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type NodeSaveFetcher = (
  input: string,
  init: NodeSaveFetchInit,
) => Promise<NodeSaveFetchResponse>;

export interface NodeSaveParams {
  url: string;
  method: 'POST' | 'PATCH';
  headers: Record<string, string>;
  body: string;
  refreshNow: () => Promise<void>;
  onSaved?: () => void;
  onClose: () => void;
  onHttpError?: (status: number, serverError: string | undefined) => string;
  fallbackError?: string;
}

export type NodeSaveResult =
  | { status: 'saved' }
  | { status: 'error'; error: string }
  | { status: 'stale' };

export interface NodeSaveControllerOptions {
  fetcher?: NodeSaveFetcher;
  onSubmittingChange?: (submitting: boolean) => void;
  onError?: (error: string | null) => void;
}

export interface NodeSaveController {
  getGeneration(): number;
  isInFlight(): boolean;
  isMounted(): boolean;
  mount(): void;
  invalidate(): void;
  unmount(): void;
  save(params: NodeSaveParams): Promise<NodeSaveResult>;
}

export function createNodeSaveController(
  options: NodeSaveControllerOptions = {},
): NodeSaveController {
  const fetcher: NodeSaveFetcher =
    options.fetcher ?? ((input, init) => fetch(input, init));

  let generation = 0;
  let mounted = true;
  let abortController: AbortController | null = null;

  const mount = () => {
    if (mounted) return;
    mounted = true;
    generation += 1;
  };

  const invalidate = () => {
    generation += 1;
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
    if (mounted) {
      options.onSubmittingChange?.(false);
    }
  };

  const unmount = () => {
    mounted = false;
    generation += 1;
    if (abortController) {
      abortController.abort();
      abortController = null;
    }
  };

  const save = async (params: NodeSaveParams): Promise<NodeSaveResult> => {
    if (!mounted) return { status: 'stale' };

    if (abortController) {
      abortController.abort();
      abortController = null;
    }

    const controller = new AbortController();
    abortController = controller;
    const gen = ++generation;

    const isStale = () => !mounted || gen !== generation || controller.signal.aborted;

    options.onSubmittingChange?.(true);

    try {
      const res = await fetcher(params.url, {
        method: params.method,
        headers: params.headers,
        credentials: 'same-origin',
        body: params.body,
        signal: controller.signal,
      });
      if (isStale()) return { status: 'stale' };

      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        if (isStale()) return { status: 'stale' };
        const msg = params.onHttpError
          ? params.onHttpError(res.status, body.error)
          : body.error || `HTTP ${res.status}`;
        if (isStale()) return { status: 'stale' };
        throw new Error(msg);
      }

      await params.refreshNow();
      if (isStale()) return { status: 'stale' };

      if (abortController === controller) {
        abortController = null;
      }

      params.onSaved?.();
      if (isStale()) return { status: 'stale' };

      options.onError?.(null);
      params.onClose();
      return { status: 'saved' };
    } catch (err) {
      if (isStale()) return { status: 'stale' };
      if (abortController === controller) {
        abortController = null;
      }
      const message =
        err instanceof Error && err.message
          ? err.message
          : params.fallbackError || 'Failed to save node';
      options.onError?.(message);
      return { status: 'error', error: message };
    } finally {
      if (!isStale()) {
        if (abortController === controller) {
          abortController = null;
        }
        options.onSubmittingChange?.(false);
      }
    }
  };

  return {
    getGeneration: () => generation,
    isInFlight: () => abortController !== null,
    isMounted: () => mounted,
    mount,
    invalidate,
    unmount,
    save,
  };
}

export interface EditModalSessionState<TNode = NodeConfig> {
  open: boolean;
  sessionKey: number;
  editingNode: TNode | null;
  editNodeId: string | null;
  editNodeName: string | null;
  configLoadRequired: boolean;
  configLoadError: string | null;
}

export function createInitialEditModalSessionState<
  TNode = NodeConfig,
>(): EditModalSessionState<TNode> {
  return {
    open: false,
    sessionKey: 0,
    editingNode: null,
    editNodeId: null,
    editNodeName: null,
    configLoadRequired: false,
    configLoadError: null,
  };
}

export function openEditModalSession<TNode = NodeConfig>(
  prev: EditModalSessionState<TNode>,
  next: Omit<EditModalSessionState<TNode>, 'open' | 'sessionKey'>,
): EditModalSessionState<TNode> {
  return {
    ...next,
    open: true,
    sessionKey: prev.sessionKey + 1,
  };
}

export function closeEditModalSession<TNode = NodeConfig>(
  prev: EditModalSessionState<TNode>,
  sessionKey: number,
): EditModalSessionState<TNode> {
  if (!prev.open || prev.sessionKey !== sessionKey) {
    return prev;
  }
  return {
    open: false,
    sessionKey: prev.sessionKey,
    editingNode: null,
    editNodeId: null,
    editNodeName: null,
    configLoadRequired: false,
    configLoadError: null,
  };
}
