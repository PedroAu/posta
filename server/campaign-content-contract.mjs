// Static counterpart of the persisted campaign schema. The restricted
// coordinator cannot import a schema runtime that emits dynamic code.
import { capturePlainData } from "./plain-data.mjs";

const email = /^(?:[A-Za-z0-9_\x27+-]+\.)*[A-Za-z0-9_\x27+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;
export const validCampaignEmail = value => typeof value === "string" && email.test(value);
const invalid = () => { throw Object.assign(new Error("Campanha inválida."), { status: 409 }); };
function text(value, maximum, { defaultValue, trim = false, minimum = 0 } = {}) {
	if (value === undefined && defaultValue !== undefined) value = defaultValue;
	if (typeof value !== "string") invalid();
	const result = trim ? value.trim() : value;
	const length = Array.from(result).length;
	if (length < minimum || length > maximum) invalid();
	return result;
}
function block(value) {
	const data = capturePlainData(value);
	if (!["heading", "text", "button", "image", "divider"].includes(data.type)) invalid();
	const color = data.color === undefined ? "#45354d" : data.color;
	if (typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color)) invalid();
	return {
		id: text(data.id,100), type:data.type,
		content:text(data.content,10000,{defaultValue:""}),
		url:text(data.url,2000,{defaultValue:""}), color,
	};
}
export function parseStoredCampaign(value) {
	const data = capturePlainData(value);
	const audienceMode = data.audienceMode === undefined ? "segment" : data.audienceMode;
	if (!["segment","fixed"].includes(audienceMode)) invalid();
	const sourceEmails = data.audienceEmails === undefined ? [] : data.audienceEmails;
	const sourceBlocks = data.blocks === undefined ? [] : data.blocks;
	if (!Array.isArray(sourceEmails) || sourceEmails.length > 15000 || !Array.isArray(sourceBlocks) || sourceBlocks.length > 80) invalid();
	const audienceEmails = [...new Set(sourceEmails.map(value => {
		if (typeof value !== "string") invalid();
		const normalized = value.trim().toLowerCase();
		if (!validCampaignEmail(normalized)) invalid();
		return normalized;
	}))];
	const senderEmail = data.senderEmail === undefined ? "" : data.senderEmail;
	const replyTo = data.replyTo === undefined ? "" : data.replyTo;
	if (![senderEmail,replyTo].every(value => value === "" || validCampaignEmail(value))) invalid();
	const scheduledAt = data.scheduledAt === undefined ? null : data.scheduledAt;
	if (scheduledAt !== null && typeof scheduledAt !== "string") invalid();
	const result = {
		name:text(data.name,160,{trim:true,minimum:1}),
		subject:text(data.subject,200,{defaultValue:""}),
		preheader:text(data.preheader,200,{defaultValue:""}),
		senderName:text(data.senderName,100,{defaultValue:""}),
		senderEmail,replyTo,audienceMode,
		audienceName:text(data.audienceName,120,{defaultValue:"",trim:true}),
		audienceEmails,
		segment:text(data.segment,100,{defaultValue:""}),
		blocks:sourceBlocks.map(block),scheduledAt,
	};
	if (audienceMode === "fixed" && (!result.audienceName || !audienceEmails.length || result.segment)) invalid();
	return result;
}
