/*
 * The Executor `job-main.js` built before Service and embedded in its bundle as text.
 * Only agent-profile-connection-tester.ts imports this module, and only dynamically: running
 * from source before Executor is built falls back to local dist directories or the image copy.
 */
// @ts-ignore Build output without type declarations; absent until the Executor is built.
import jobMain from "../../apps/executor/dist/job-main.js" with { type: "text" };

export const connectionTestJobMain = String(jobMain);
