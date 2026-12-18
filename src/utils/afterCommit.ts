import { logger } from "./logger";

/**
 * Work that follows a committed change, such as a notification. A failure is logged and dropped:
 * the change already happened and must not be reported as failed. There is no retry.
 */
export async function afterCommit(label: string, work: () => Promise<unknown>) {
    try {
        await work();
    } catch {
        logger.error("after_commit_failed", { label });
    }
}
