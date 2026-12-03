// Legacy application composition. The restricted coordinator supplies its
// own static approval parser to the same transactional schedule engine.
import { inspectCampaignApproval } from "./campaign-approvals.mjs";
import { createScheduleIntentOperations } from "./campaign-schedule-intents-engine.mjs";
export const { createRealScheduleIntent, cancelRealScheduleIntent, listRealScheduleIntents, executeScheduleOperation, inspectScheduleOperation, closeScheduleOperation, requireConsistentScheduleAudit, executeScheduleOperationInTransaction, closeScheduleOperationInTransaction, inspectBoundScheduleOperation } = createScheduleIntentOperations(inspectCampaignApproval);
