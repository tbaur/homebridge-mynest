export type SignalSeverity = 'info' | 'warning' | 'error' | 'critical';
export interface SignalState {
    active: boolean;
    severity: SignalSeverity;
    summary: string;
}
export interface PagerDutySignalsOptions {
    /** This plugin's npm package name, exactly as in package.json. */
    plugin: string;
    /** `api.user.storagePath()` */
    storagePath: string;
    log: {
        warn(message: string): void;
    };
}
/**
 * Writes this plugin's conditions to the homebridge-pagerduty signal store.
 * Never throws. A write that fails is logged once and tried again on its own.
 */
export declare class PagerDutySignals {
    private readonly options;
    private db;
    private opened;
    /** The state each signal should have in the store. */
    private readonly wanted;
    /** What is in the store for each signal, as far as this process knows. */
    private readonly written;
    private readonly warned;
    private retry;
    private retryMs;
    private isDisabled;
    /** The signals to keep, from a clearExcept that has not finished yet. */
    private keep;
    constructor(options: PagerDutySignalsOptions);
    /** Record a signal's current state. Skipped when nothing changed since the last write. */
    write(signal: string, state: SignalState): void;
    /**
     * Resolve this plugin's active signals that are not listed. Call it once the
     * plugin knows every signal it owns, for example after its first full device
     * list, so a signal for a device removed while Homebridge was down resolves.
     * Never creates the store.
     */
    clearExcept(signals: Iterable<string>): void;
    /** Close the connection. Call on Homebridge `shutdown`. Never clears a signal. */
    close(): void;
    /** Write every signal whose state the store does not have yet. A failure is retried on its own. */
    private flush;
    /** Mark this plugin's active signals that are not in `keep` as cleared, in memory and from the store. */
    private markCleared;
    /** The table accepts only a lowercase package name. Anything else would fail every write, so turn off once. */
    private pluginNameIsUsable;
    /** True while the open connection is still on the file at the store's path. */
    private isCurrent;
    private retryLater;
    /** The open connection, reopened when the file was deleted or replaced, which rewrites every signal. */
    private connection;
    private open;
    private closeConnection;
    private path;
    private warnOnce;
}
