import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildTimeseriesSearchParams, type DashboardTimeRange } from "@/lib/metrics/timeseries-range";
import { getTimeseriesMetricGroup, groupTimeseriesMetrics } from "@/lib/metrics/timeseries-groups";
import type { TimeRange } from "@/components/cluster-detail/shared/lib/chartConverters";

export interface ChartMetricState<T = Record<string, unknown>> {
  data: T[];
  loading: boolean;
  error: string | null;
  retry?: () => void;
}

interface UseGroupedChartMetricsOptions {
  enabled?: boolean;
  timezone?: string;
  refreshNonce?: number;
  preserveStateWhenDisabled?: boolean;
}

type RawMetricState = ChartMetricState<Record<string, unknown>>;
type TimeseriesResponse = {
  metrics?: Record<string, Record<string, unknown>[]>;
  errors?: Record<string, string>;
};

function createMetricState(loading: boolean, error: string | null = null): RawMetricState {
  return { data: [], loading, error };
}

function buildInitialStates(metrics: readonly string[], enabled: boolean): Record<string, RawMetricState> {
  return Object.fromEntries(
    metrics.map((metric) => [metric, createMetricState(enabled)])
  );
}

export function getChartMetricState<T = Record<string, unknown>>(
  states: Record<string, RawMetricState>,
  metric: string,
  retry?: () => void
): ChartMetricState<T> {
  const state = states[metric] ?? createMetricState(false, `Unsupported metric: ${metric}`);

  return {
    ...(state as ChartMetricState<T>),
    retry: retry ?? state.retry,
  };
}

export function useChartMetricStates(
  clusterId: string,
  metrics: readonly string[],
  timeRange: TimeRange | DashboardTimeRange,
  options?: UseGroupedChartMetricsOptions
): Record<string, RawMetricState> {
  const enabled = options?.enabled ?? true;
  const timezone = options?.timezone ?? "UTC";
  const requestedMetrics = useMemo(
    () => metrics.map((metric) => metric.trim()).filter(Boolean),
    [metrics]
  );
  const supportedMetrics = useMemo(
    () => new Set(requestedMetrics.filter((metric) => !!getTimeseriesMetricGroup(metric))),
    [requestedMetrics]
  );
  const preserveStateWhenDisabled = options?.preserveStateWhenDisabled ?? false;

  const [states, setStates] = useState<Record<string, RawMetricState>>(
    buildInitialStates(requestedMetrics, enabled)
  );
  const consumedRefreshNonceRef = useRef<number | null>(options?.refreshNonce ?? null);
  const requestIdRef = useRef(0);
  const metricControllersRef = useRef<Record<string, AbortController>>({});

  const abortMetricFetches = useCallback(() => {
    Object.values(metricControllersRef.current).forEach((controller) => controller.abort());
    metricControllersRef.current = {};
  }, []);

  const fetchMetrics = useCallback((metricsToFetch: readonly string[], requestId: number, refreshToken?: string) => {
    const controller = new AbortController();
    const replacedControllers = metricsToFetch.map((metric) => metricControllersRef.current[metric]);
    metricControllersRef.current = {
      ...metricControllersRef.current,
      ...Object.fromEntries(metricsToFetch.map((metric) => [metric, controller])),
    };

    // Other metrics may still be waiting for the same grouped request.
    const activeControllers = new Set(Object.values(metricControllersRef.current));
    replacedControllers.forEach((replaced) => {
      if (replaced && !activeControllers.has(replaced)) {
        replaced.abort();
      }
    });

    // A retry takes a metric over, so an older grouped response must not overwrite it.
    const getOwnedMetrics = () =>
      metricsToFetch.filter((metric) => metricControllersRef.current[metric] === controller);

    const updateOwnedMetrics = (getNextState: (metric: string, previousData: RawMetricState["data"]) => RawMetricState) => {
      const ownedMetrics = getOwnedMetrics();

      setStates((current) => ({
        ...current,
        ...Object.fromEntries(
          ownedMetrics.map((metric) => [metric, getNextState(metric, current[metric]?.data ?? [])])
        ),
      }));
    };

    const params = buildTimeseriesSearchParams(timeRange, timezone);
    params.set("metrics", metricsToFetch.join(","));
    if (refreshToken) {
      params.set("refresh", refreshToken);
    }

    fetch(`/api/clusters/${clusterId}/metrics/timeseries?${params.toString()}`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) {
          const body = await response.json().catch(() => ({})) as Record<string, string>;
          throw new Error(body.error ?? body.details ?? `HTTP ${response.status}`);
        }

        return await response.json() as TimeseriesResponse;
      })
      .then((json) => {
        if (controller.signal.aborted || requestId !== requestIdRef.current) {
          return;
        }

        updateOwnedMetrics((metric, previousData) => {
          const metricError = json.errors?.[metric] ?? null;

          return metricError
            ? { data: previousData, loading: false, error: metricError }
            : { data: json.metrics?.[metric] ?? [], loading: false, error: null };
        });
      })
      .catch((error: unknown) => {
        if (error instanceof Error && error.name === "AbortError") {
          return;
        }

        if (requestId !== requestIdRef.current) {
          return;
        }

        const message = error instanceof Error ? error.message : String(error);
        updateOwnedMetrics((_metric, previousData) => ({ data: previousData, loading: false, error: message }));
      })
      .finally(() => {
        const ownedMetrics = new Set(getOwnedMetrics());
        metricControllersRef.current = Object.fromEntries(
          Object.entries(metricControllersRef.current).filter(([metric]) => !ownedMetrics.has(metric))
        );
      });
  }, [clusterId, timeRange, timezone]);

  const retryMetric = useCallback((metric: string) => {
    if (!enabled || !clusterId || !requestedMetrics.includes(metric)) {
      return;
    }

    if (!supportedMetrics.has(metric)) {
      return;
    }

    setStates((current) => ({
      ...current,
      [metric]: {
        data: current[metric]?.data ?? [],
        loading: true,
        error: null,
      },
    }));

    fetchMetrics([metric], requestIdRef.current, `retry-${metric}-${Date.now()}`);
  }, [clusterId, enabled, fetchMetrics, requestedMetrics, supportedMetrics]);

  useEffect(() => {
    if (!enabled || !clusterId || requestedMetrics.length === 0) {
      abortMetricFetches();
      setStates((current) => {
        if (preserveStateWhenDisabled) {
          return current;
        }

        return buildInitialStates(requestedMetrics, false);
      });
      return;
    }

    const requestId = ++requestIdRef.current;
    const shouldForceRefresh =
      options?.refreshNonce != null && consumedRefreshNonceRef.current !== options.refreshNonce;

    if (shouldForceRefresh) {
      consumedRefreshNonceRef.current = options.refreshNonce ?? null;
    }

    setStates((current) => {
      const nextStates = buildInitialStates(requestedMetrics, true);

      requestedMetrics.forEach((metric) => {
        if (!supportedMetrics.has(metric)) {
          nextStates[metric] = createMetricState(false, `Unsupported metric: ${metric}`);
          return;
        }

        const previous = current[metric];
        nextStates[metric] = previous
          ? { data: previous.data, loading: true, error: null }
          : createMetricState(true);
      });

      return nextStates;
    });

    groupTimeseriesMetrics(requestedMetrics).forEach((group) => {
      fetchMetrics(group, requestId, shouldForceRefresh ? String(options?.refreshNonce) : undefined);
    });

    return () => {
      abortMetricFetches();
    };
  }, [abortMetricFetches, clusterId, enabled, fetchMetrics, options?.refreshNonce, preserveStateWhenDisabled, requestedMetrics, supportedMetrics]);

  useEffect(() => {
    return () => {
      abortMetricFetches();
    };
  }, [abortMetricFetches]);

  return useMemo(() => {
    const statesWithRetry = { ...states };

    for (const [metric, state] of Object.entries(states)) {
      statesWithRetry[metric] = {
        ...state,
        retry: () => retryMetric(metric),
      };
    }

    return statesWithRetry;
  }, [retryMetric, states]);
}
