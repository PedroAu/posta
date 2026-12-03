import { campaignSchema } from "./domain.mjs";
import { createCampaignApprovalOperations } from "./campaign-approvals-engine.mjs";
export const { createCampaignRevision,approveCampaignRevision,inspectCampaignApproval,inspectCampaignAudience,requireCampaignApproval,requireApprovedJob } = createCampaignApprovalOperations(value => campaignSchema.parse(value));
