/**
 * Copyright (c) 2026 tbaur
 *
 * Licensed under the Apache License, Version 2.0
 * See LICENSE file for full license text
 *
 * @fileoverview Opt-in diagnostics collector for health/activity metrics.
 *
 * One collector is owned per platform instance. It accumulates cumulative
 * counters and a bounded latency window, and turns them into:
 *   - `buildHeartbeat()` — per-interval counter deltas + absolute gauges
 *   - `snapshot()`       — session cumulative totals + redacted config echo
 *   - `rollup()`         — `{ health, reasons[] }` health classification
 *
 * It only ever reads in-memory state via the supplied `readers`; it never
 * performs any network I/O.
 */
import type { ResolvedConfig } from '../types/config';
import type { DeviceGauges, DiagnosticsSnapshot, TransportGauges } from './types';
/** Options for {@link DiagnosticsCollector.apiRequest}. */
export interface ApiRequestMetricOptions {
    /** False when no network fetch ran (e.g. open circuit). Defaults to true. */
    networked?: boolean;
    /**
     * Whether to include `latencyMs` in percentile samples. Defaults to
     * {@link networked}. REST `/v5/subscribe` long-polls always set this false
     * — wait time is not request latency (session/`app_launch` still sample).
     */
    sampleLatency?: boolean;
}
/** Accessors the collector calls to read live in-memory state. */
export interface DiagnosticsReaders {
    transport: () => TransportGauges;
    devices: () => DeviceGauges;
    /** Platform has stopped updates after HTTP 401 or a session it cannot use. */
    fatalActive: () => boolean;
    /** Wall-clock seconds since platform start (for Observe connecting grace). */
    uptimeSec: () => number;
}
interface CollectorOptions {
    pluginVersion: string;
    config: ResolvedConfig;
    /** Injectable clock for deterministic tests. Defaults to `Date.now`. */
    now?: () => number;
}
/** Health classification result. */
export interface HealthRollup {
    health: 'healthy' | 'degraded';
    reasons: string[];
}
/** Accumulates diagnostics counters and renders heartbeat/snapshot reports. */
export declare class DiagnosticsCollector {
    #private;
    constructor(options: CollectorOptions);
    /**
     * Record a single API request outcome and its wall-clock duration.
     *
     * Latency is only sampled when a network fetch was attempted and
     * {@link ApiRequestMetricOptions.sampleLatency} is not false, so open-breaker
     * skips and REST subscribe long-polls do not skew percentiles.
     *
     * The third argument accepts the legacy `networked` boolean or an options
     * object (`{ networked, sampleLatency }`).
     */
    apiRequest(latencyMs: number, ok: boolean, options?: boolean | ApiRequestMetricOptions): void;
    /** Record the result of a REST subscribe / app_launch cycle. */
    restCycle(ok: boolean, durationMs: number): void;
    /** Record an Observe reconnect (a new HTTP/2 session is opening). */
    observeReconnect(): void;
    /** Record a successful Nest session open / refresh. */
    sessionLogin(): void;
    /** Record a Nest-originated HomeKit state push. */
    externalChange(): void;
    /** Record a retry attempt. */
    retry(): void;
    /** Record a circuit-breaker trip (transition into the open state). */
    breakerTrip(): void;
    /**
     * Nearest-rank percentile (0..100) over the bounded recent-latency window.
     * Returns 0 when no samples are available.
     */
    percentile(p: number): number;
    /**
     * Classify current health from live readers.
     *
     * Degraded when Nest auth is fatal or refused for now, either transport has
     * given up on 403s, a circuit breaker is open or probing, Observe has gone
     * silent past the grace window, or the recent API error rate is high.
     * Observe-only Protects missing REST smoke are expected and are not a
     * degradation reason.
     */
    rollup(readers: DiagnosticsReaders): HealthRollup;
    /**
     * Build a heartbeat report: counters are deltas since the previous heartbeat
     * (the marker is then advanced) and everything else is an absolute gauge.
     */
    buildHeartbeat(readers: DiagnosticsReaders): DiagnosticsSnapshot;
    /**
     * Build a session-cumulative snapshot (no marker advance), including the
     * redacted config echo. Used for boot/shutdown reports.
     */
    snapshot(msg: string, readers: DiagnosticsReaders): DiagnosticsSnapshot;
}
export {};
