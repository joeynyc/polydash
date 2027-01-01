import type { ConfigResponse, NodeConfig } from '../../../shared/types.ts';

export interface FleetActionFetchInit {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  cache?: 'no-store';
  credentials?: 'same-origin';
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}

export interface FleetActionFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type FleetActionFetcher = (
  input: string,
  init?: FleetActionFetchInit,
) => Promise<FleetActionFetchResponse>;

export type FleetActionErrorKind =
  | 'unauthorized'
  | 'forbidden-readonly'
  | 'forbidden-lan-disabled'
  | 'not-found'
  | 'validation'
  | 'http'
  | 'network';

export interface FleetActionError {
  kind: FleetActionErrorKind;
  status?: number;
  message: string;
  requiresAdminToken: boolean;
  lanMutationsDisabled: boolean;
}

export type FleetActionResult<T = void> =
  | { status: 'ok'; data: T }
  | { status: 'aborted' }
  | { status: 'error'; error: FleetActionError };

export interface FleetAuthContextHints {
  adminEnabled?: boolean;
  isReadOnlySession?: boolean;
}

export interface FleetNodeOrderUpdate {
  id: string;
  order: number;
}

export interface SwapFleetNodeOrderData {
  nodes: NodeConfig[];
  orderedIds: string[];
  updates: FleetNodeOrderUpdate[];
}

function defaultFetcher(
  input: string,
  init?: FleetActionFetchInit,
): Promise<FleetActionFetchResponse> {
  return fetch(input, init);
}

function isAbortLike(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') {
    return true;
  }
  if (err instanceof Error && err.name === 'AbortError') {
    return true;
  }
  return false;
}

function buildAuthHeaders(
  adminToken?: string | null,
  includeJsonContentType = false,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  const clean = typeof adminToken === 'string' ? adminToken.trim() : '';
  if (clean.length > 0) {
    headers.Authorization = `Bearer ${clean}`;
  }
  return headers;
}

export function classifyFleetActionHttpError(params: {
  status: number;
  serverError?: string;
  actionLabel: string;
  adminEnabled?: boolean;
  isReadOnlySession?: boolean;
}): FleetActionError {
  const { status, serverError, actionLabel, adminEnabled, isReadOnlySession } = params;
  const trimmedServer = serverError?.trim() || undefined;

  if (status === 401) {
    return {
      kind: 'unauthorized',
      status,
      message:
        trimmedServer ||
        `Invalid or missing admin POLYDASH_TOKEN. Enter the admin bearer token to ${actionLabel}.`,
      requiresAdminToken: true,
      lanMutationsDisabled: false,
    };
  }

  if (status === 403) {
    const serverSaysLanDisabled = Boolean(
      trimmedServer &&
        /non-loopback|without POLYDASH_TOKEN|unless POLYDASH_TOKEN|disabled on non-loopback/i.test(
          trimmedServer,
        ),
    );
    const serverSaysReadOnlyOrAdmin = Boolean(
      trimmedServer && /read-only|admin token|admin access|POLYDASH_TOKEN required/i.test(trimmedServer),
    );

    if (adminEnabled === false || (serverSaysLanDisabled && !serverSaysReadOnlyOrAdmin)) {
      return {
        kind: 'forbidden-lan-disabled',
        status,
        message:
          trimmedServer ||
          'Start polydash with POLYDASH_TOKEN=<secret> to manage fleet nodes over LAN, or edit config/nodes.json directly.',
        requiresAdminToken: false,
        lanMutationsDisabled: true,
      };
    }

    if (adminEnabled === true || isReadOnlySession || serverSaysReadOnlyOrAdmin) {
      return {
        kind: 'forbidden-readonly',
        status,
        message:
          trimmedServer ||
          `Admin POLYDASH_TOKEN is required to ${actionLabel} (current session is read-only).`,
        requiresAdminToken: true,
        lanMutationsDisabled: false,
      };
    }

    return {
      kind: 'forbidden-lan-disabled',
      status,
      message:
        trimmedServer ||
        'Fleet management is disabled on this connection without POLYDASH_TOKEN.',
      requiresAdminToken: false,
      lanMutationsDisabled: true,
    };
  }

  if (status === 404) {
    return {
      kind: 'not-found',
      status,
      message: trimmedServer || `Target node was not found (HTTP 404).`,
      requiresAdminToken: false,
      lanMutationsDisabled: false,
    };
  }

  if (status === 400 || status === 409) {
    return {
      kind: 'validation',
      status,
      message: trimmedServer || `Invalid request (HTTP ${status}).`,
      requiresAdminToken: false,
      lanMutationsDisabled: false,
    };
  }

  return {
    kind: 'http',
    status,
    message: trimmedServer || `Failed to ${actionLabel} (HTTP ${status}).`,
    requiresAdminToken: false,
    lanMutationsDisabled: false,
  };
}

export function sortFleetNodesByOrder(nodes: readonly NodeConfig[]): NodeConfig[] {
  return nodes
    .map((node, index) => ({ node, index }))
    .sort((a, b) => {
      const orderA =
        typeof a.node.order === 'number' && Number.isFinite(a.node.order)
          ? a.node.order
          : Number.MAX_SAFE_INTEGER;
      const orderB =
        typeof b.node.order === 'number' && Number.isFinite(b.node.order)
          ? b.node.order
          : Number.MAX_SAFE_INTEGER;
      if (orderA !== orderB) return orderA - orderB;
      return a.index - b.index;
    })
    .map((entry) => entry.node);
}

/**
 * Compute the new node ordering plan after swapping two positions in `nodes`.
 * Produces sequential `0..n-1` integer orders matching `POST /api/nodes/reorder`,
 * the complete `orderedIds` permutation, and the subset of changed `updates`.
 */
export function computeSwappedNodeOrders(
  nodes: readonly NodeConfig[],
  indexA: number,
  indexB: number,
): SwapFleetNodeOrderData | null {
  if (
    !Number.isInteger(indexA) ||
    !Number.isInteger(indexB) ||
    indexA < 0 ||
    indexB < 0 ||
    indexA >= nodes.length ||
    indexB >= nodes.length ||
    indexA === indexB
  ) {
    return null;
  }

  const reordered = nodes.map((n) => ({ ...n }));
  const temp = reordered[indexA];
  reordered[indexA] = reordered[indexB];
  reordered[indexB] = temp;

  const updates: FleetNodeOrderUpdate[] = [];
  for (let i = 0; i < reordered.length; i++) {
    const prevOrder = reordered[i].order;
    const isSameValidOrder =
      typeof prevOrder === 'number' && Number.isInteger(prevOrder) && prevOrder === i;
    reordered[i] = { ...reordered[i], order: i };
    if (!isSameValidOrder) {
      updates.push({ id: reordered[i].id, order: i });
    }
  }

  return {
    nodes: reordered,
    orderedIds: reordered.map((n) => n.id),
    updates,
  };
}

export async function fetchFleetConfig(
  params: {
    adminToken?: string | null;
    fetchImpl?: FleetActionFetcher;
    signal?: AbortSignal;
  } & FleetAuthContextHints = {},
): Promise<FleetActionResult<ConfigResponse>> {
  const { adminToken, fetchImpl = defaultFetcher, signal, adminEnabled, isReadOnlySession } = params;

  if (signal?.aborted) return { status: 'aborted' };

  try {
    const res = await fetchImpl('/api/config', {
      method: 'GET',
      cache: 'no-store',
      credentials: 'same-origin',
      headers: buildAuthHeaders(adminToken, false),
      signal,
    });
    if (signal?.aborted) return { status: 'aborted' };

    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (signal?.aborted) return { status: 'aborted' };
      return {
        status: 'error',
        error: classifyFleetActionHttpError({
          status: res.status,
          serverError: body.error,
          actionLabel: 'load fleet configuration',
          adminEnabled,
          isReadOnlySession,
        }),
      };
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch {
      if (signal?.aborted) return { status: 'aborted' };
      return {
        status: 'error',
        error: {
          kind: 'http',
          status: res.status,
          message: 'Failed to parse /api/config response (malformed JSON).',
          requiresAdminToken: false,
          lanMutationsDisabled: false,
        },
      };
    }
    if (signal?.aborted) return { status: 'aborted' };

    if (
      !payload ||
      typeof payload !== 'object' ||
      !Array.isArray((payload as ConfigResponse).nodes)
    ) {
      return {
        status: 'error',
        error: {
          kind: 'http',
          status: res.status,
          message: 'Received invalid configuration payload from /api/config.',
          requiresAdminToken: false,
          lanMutationsDisabled: false,
        },
      };
    }

    const cfg = payload as ConfigResponse;
    return {
      status: 'ok',
      data: {
        pollIntervalMs: cfg.pollIntervalMs,
        nodes: sortFleetNodesByOrder(cfg.nodes),
      },
    };
  } catch (err) {
    if (isAbortLike(err, signal)) return { status: 'aborted' };
    return {
      status: 'error',
      error: {
        kind: 'network',
        message:
          err instanceof Error && err.message
            ? err.message
            : 'Unable to reach /api/config.',
        requiresAdminToken: false,
        lanMutationsDisabled: false,
      },
    };
  }
}

export async function deleteFleetNode(
  params: {
    nodeId: string;
    adminToken?: string | null;
    fetchImpl?: FleetActionFetcher;
    signal?: AbortSignal;
  } & FleetAuthContextHints,
): Promise<FleetActionResult<{ id: string }>> {
  const {
    nodeId,
    adminToken,
    fetchImpl = defaultFetcher,
    signal,
    adminEnabled,
    isReadOnlySession,
  } = params;

  if (signal?.aborted) return { status: 'aborted' };

  const cleanId = nodeId.trim();
  if (!cleanId) {
    return {
      status: 'error',
      error: {
        kind: 'validation',
        message: 'Node ID is required to delete a node.',
        requiresAdminToken: false,
        lanMutationsDisabled: false,
      },
    };
  }

  try {
    const res = await fetchImpl(`/api/nodes/${encodeURIComponent(cleanId)}`, {
      method: 'DELETE',
      credentials: 'same-origin',
      headers: buildAuthHeaders(adminToken, false),
      signal,
    });
    if (signal?.aborted) return { status: 'aborted' };

    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (signal?.aborted) return { status: 'aborted' };
      return {
        status: 'error',
        error: classifyFleetActionHttpError({
          status: res.status,
          serverError: body.error,
          actionLabel: `delete node "${cleanId}"`,
          adminEnabled,
          isReadOnlySession,
        }),
      };
    }

    return { status: 'ok', data: { id: cleanId } };
  } catch (err) {
    if (isAbortLike(err, signal)) return { status: 'aborted' };
    return {
      status: 'error',
      error: {
        kind: 'network',
        message:
          err instanceof Error && err.message
            ? err.message
            : `Failed to delete node "${cleanId}".`,
        requiresAdminToken: false,
        lanMutationsDisabled: false,
      },
    };
  }
}

export async function toggleFleetNodeEnabled(
  params: {
    nodeId: string;
    enabled: boolean;
    adminToken?: string | null;
    fetchImpl?: FleetActionFetcher;
    signal?: AbortSignal;
  } & FleetAuthContextHints,
): Promise<FleetActionResult<NodeConfig>> {
  const {
    nodeId,
    enabled,
    adminToken,
    fetchImpl = defaultFetcher,
    signal,
    adminEnabled,
    isReadOnlySession,
  } = params;

  if (signal?.aborted) return { status: 'aborted' };

  const cleanId = nodeId.trim();
  if (!cleanId) {
    return {
      status: 'error',
      error: {
        kind: 'validation',
        message: 'Node ID is required.',
        requiresAdminToken: false,
        lanMutationsDisabled: false,
      },
    };
  }

  try {
    const res = await fetchImpl(`/api/nodes/${encodeURIComponent(cleanId)}`, {
      method: 'PATCH',
      credentials: 'same-origin',
      headers: buildAuthHeaders(adminToken, true),
      body: JSON.stringify({ enabled }),
      signal,
    });
    if (signal?.aborted) return { status: 'aborted' };

    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (signal?.aborted) return { status: 'aborted' };
      return {
        status: 'error',
        error: classifyFleetActionHttpError({
          status: res.status,
          serverError: body.error,
          actionLabel: `${enabled ? 'enable' : 'disable'} node "${cleanId}"`,
          adminEnabled,
          isReadOnlySession,
        }),
      };
    }

    const updated = (await res.json().catch(() => null)) as NodeConfig | null;
    if (signal?.aborted) return { status: 'aborted' };

    if (!updated || typeof updated !== 'object' || typeof updated.id !== 'string') {
      return {
        status: 'error',
        error: {
          kind: 'http',
          status: res.status,
          message: `Received invalid node payload when updating "${cleanId}".`,
          requiresAdminToken: false,
          lanMutationsDisabled: false,
        },
      };
    }

    return { status: 'ok', data: updated };
  } catch (err) {
    if (isAbortLike(err, signal)) return { status: 'aborted' };
    return {
      status: 'error',
      error: {
        kind: 'network',
        message:
          err instanceof Error && err.message
            ? err.message
            : `Failed to ${enabled ? 'enable' : 'disable'} node "${cleanId}".`,
        requiresAdminToken: false,
        lanMutationsDisabled: false,
      },
    };
  }
}

export async function reorderFleetNodes(
  params: {
    orderedIds: readonly string[];
    adminToken?: string | null;
    fetchImpl?: FleetActionFetcher;
    signal?: AbortSignal;
  } & FleetAuthContextHints,
): Promise<FleetActionResult<{ nodes: NodeConfig[] | null; orderedIds: string[] }>> {
  const {
    orderedIds,
    adminToken,
    fetchImpl = defaultFetcher,
    signal,
    adminEnabled,
    isReadOnlySession,
  } = params;

  if (signal?.aborted) return { status: 'aborted' };

  const ids = orderedIds.slice();
  const headers = buildAuthHeaders(adminToken, true);

  try {
    const res = await fetchImpl('/api/nodes/reorder', {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify({ orderedIds: ids }),
      signal,
    });
    if (signal?.aborted) return { status: 'aborted' };

    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (signal?.aborted) return { status: 'aborted' };
      return {
        status: 'error',
        error: classifyFleetActionHttpError({
          status: res.status,
          serverError: body.error,
          actionLabel: 'reorder fleet nodes',
          adminEnabled,
          isReadOnlySession,
        }),
      };
    }

    const body = (await res.json().catch(() => null)) as {
      ok?: boolean;
      config?: ConfigResponse;
    } | null;
    if (signal?.aborted) return { status: 'aborted' };

    const returnedNodes =
      body &&
      typeof body === 'object' &&
      body.config &&
      Array.isArray(body.config.nodes)
        ? sortFleetNodesByOrder(body.config.nodes)
        : null;

    return {
      status: 'ok',
      data: {
        nodes: returnedNodes,
        orderedIds: ids,
      },
    };
  } catch (err) {
    if (isAbortLike(err, signal)) return { status: 'aborted' };
    return {
      status: 'error',
      error: {
        kind: 'network',
        message:
          err instanceof Error && err.message
            ? err.message
            : 'Failed to reorder fleet nodes.',
        requiresAdminToken: false,
        lanMutationsDisabled: false,
      },
    };
  }
}

export async function swapFleetNodeOrder(
  params: {
    nodes: readonly NodeConfig[];
    indexA: number;
    indexB: number;
    adminToken?: string | null;
    fetchImpl?: FleetActionFetcher;
    signal?: AbortSignal;
  } & FleetAuthContextHints,
): Promise<FleetActionResult<SwapFleetNodeOrderData>> {
  const {
    nodes,
    indexA,
    indexB,
    adminToken,
    fetchImpl = defaultFetcher,
    signal,
    adminEnabled,
    isReadOnlySession,
  } = params;

  if (signal?.aborted) return { status: 'aborted' };

  const plan = computeSwappedNodeOrders(nodes, indexA, indexB);
  if (!plan) {
    return {
      status: 'error',
      error: {
        kind: 'validation',
        message: 'Cannot reorder node outside fleet bounds.',
        requiresAdminToken: false,
        lanMutationsDisabled: false,
      },
    };
  }

  const res = await reorderFleetNodes({
    orderedIds: plan.orderedIds,
    adminToken,
    fetchImpl,
    signal,
    adminEnabled,
    isReadOnlySession,
  });

  if (res.status !== 'ok') {
    return res;
  }

  return {
    status: 'ok',
    data: {
      ...plan,
      nodes: res.data.nodes ?? plan.nodes,
    },
  };
}

export interface FleetMutationGuardOptions {
  onInvalidate?: () => void;
}

export interface FleetMutationGuard {
  getGeneration(): number;
  isInFlight(): boolean;
  isMounted(): boolean;
  mount(): void;
  invalidate(): void;
  unmount(): void;
  run<T>(
    task: (signal: AbortSignal) => Promise<FleetActionResult<T>>,
  ): Promise<FleetActionResult<T> | { status: 'stale' }>;
}

export function createFleetMutationGuard(
  options: FleetMutationGuardOptions = {},
): FleetMutationGuard {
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
      options.onInvalidate?.();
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

  const run = async <T,>(
    task: (signal: AbortSignal) => Promise<FleetActionResult<T>>,
  ): Promise<FleetActionResult<T> | { status: 'stale' }> => {
    if (!mounted) return { status: 'stale' };

    if (abortController) {
      abortController.abort();
      abortController = null;
    }

    const controller = new AbortController();
    abortController = controller;
    const gen = ++generation;

    const isStale = () => !mounted || gen !== generation || controller.signal.aborted;

    try {
      const result = await task(controller.signal);
      if (isStale() || result.status === 'aborted') {
        return { status: 'stale' };
      }
      if (abortController === controller) {
        abortController = null;
      }
      return result;
    } finally {
      if (abortController === controller) {
        abortController = null;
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
    run,
  };
}
