import assert from "node:assert/strict";
import test from "node:test";
import { campaignSchema } from "../server/domain.mjs";
import { parseStoredCampaign } from "../server/campaign-content-contract.mjs";

test("static persisted campaign parser preserves legacy normalization and validation", () => {
	const base = { name:" Campaign ", subject:"Subject", senderName:"Owner",senderEmail:"owner@example.invalid",replyTo:"reply@example.invalid",blocks:[{id:"b",type:"text",content:"Text"}] };
	const valid = [base,{name:"Minimal"},{...base,audienceMode:"fixed",audienceName:" list ",audienceEmails:[" A@Example.com ","a@example.com","b@example.com"],ignored:"stripped"},{...base,scheduledAt:"historical",blocks:[{id:"",type:"divider"},{id:"image",type:"image",url:"https://example.invalid/a",color:"#AA00ff"}]}];
	for(const value of valid) assert.deepEqual(parseStoredCampaign(value),campaignSchema.parse(value));
	const invalid = [null,{},[],{...base,name:" "},{...base,name:"x".repeat(161)},{...base,senderEmail:" owner@example.invalid"},{...base,replyTo:null},{...base,audienceMode:"fixed",audienceName:"list",audienceEmails:[]},{...base,audienceMode:"fixed",audienceName:"list",audienceEmails:["a@example.com"],segment:"other"},{...base,blocks:[{id:"a",type:"script"}]},{...base,blocks:[{id:"a",type:"text",color:"red"}]},{...base,blocks:Array(81).fill({id:"a",type:"text"})},{...base,audienceEmails:["a..b@example.com"]},{...base,scheduledAt:0}];
	for(const value of invalid) { assert.equal(campaignSchema.safeParse(value).success,false);assert.throws(()=>parseStoredCampaign(value)); }
});
