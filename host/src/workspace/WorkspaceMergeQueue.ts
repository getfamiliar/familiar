import type { WorkspaceMergeCoordinator } from "./WorkspaceMergeCoordinator.js";
import type { SyncReport } from "./WorkspaceUpdater.js";

/**
 * Settles sync reports one after another: the one of the daemon start and
 * one per plugin added later. Reports are held until {@link start}, because
 * a plugin can be added while the daemon is still booting.
 */
export class WorkspaceMergeQueue {
    private readonly waiting: SyncReport[] = [];
    private createCoordinator: ((report: SyncReport) => WorkspaceMergeCoordinator) | undefined;
    private active: WorkspaceMergeCoordinator | undefined;
    private isStopped = false;

    /**
     * Queue a report; it is settled in the background.
     *
     * @param report Sync result.
     */
    enqueue(report: SyncReport): void {
        this.waiting.push(report);
        void this.drain();
    }

    /**
     * Begin settling, once events can be emitted.
     *
     * @param createCoordinator Builds the coordinator of one report.
     */
    start(createCoordinator: (report: SyncReport) => WorkspaceMergeCoordinator): void {
        this.createCoordinator = createCoordinator;
        void this.drain();
    }

    /** Stop before the next item (daemon shutdown); the rest follows on the next start. */
    stop(): void {
        this.isStopped = true;
        this.active?.stop();
    }

    /** Settle waiting reports unless a drain is already running. */
    private async drain(): Promise<void> {
        if (this.active !== undefined || this.createCoordinator === undefined) {
            return;
        }
        while (!this.isStopped) {
            const report = this.waiting.shift();
            if (report === undefined) {
                break;
            }
            this.active = this.createCoordinator(report);
            await this.active.run(); // never rejects
        }
        this.active = undefined;
    }
}
