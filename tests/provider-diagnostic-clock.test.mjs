import assert from "node:assert/strict";
import test from "node:test";
import { createEmailProvider } from "../server/provider.mjs";

test("provider refuses cached readiness after a backwards clock jump and at TTL expiry", async () => {
	const provider = createEmailProvider({EMAIL_PROVIDER:"ses",SEND_ENABLED:"true",TEST_SEND_ENABLED:"true",VERIFIED_SENDER_EMAIL:"owner@example.com",SES_OWNER_EMAIL:"owner@example.com",APP_URL:"https://posta.example.com",SES_IDENTITY:"example.com",SES_CONFIGURATION_SET:"events",SES_SNS_TOPIC_ARN:"topic",SES_SNS_SUBSCRIPTION_ARN:"subscription"}, {
		sesClient:{async send(command) {
			if(command.constructor.name === "GetAccountCommand") return {SendingEnabled:true,ProductionAccessEnabled:true,SendQuota:{Max24HourSend:100,SentLast24Hours:0,MaxSendRate:10}};
			if(command.constructor.name === "GetEmailIdentityCommand") return {VerifiedForSendingStatus:true,DkimAttributes:{Status:"SUCCESS",SigningEnabled:true}};
			if(command.constructor.name === "GetConfigurationSetEventDestinationsCommand") return {EventDestinations:[{Enabled:true,SnsDestination:{TopicArn:"topic"},MatchingEventTypes:["DELIVERY","BOUNCE","COMPLAINT"]}]};
			throw new Error("unexpected provider request");
		}},
		snsClient:{async send(){return {Attributes:{PendingConfirmation:"false",TopicArn:"topic",Protocol:"https",Endpoint:"https://posta.example.com/webhooks/ses",RawMessageDelivery:"false"}};}},
	});
	await provider.refresh();
	const user={email:"owner@example.com",demo:false};
	const status=provider.status(user);
	assert.equal(status.testReady,true);
	const checked=Date.parse(status.diagnostics.checkedAt);
	assert.ok(Number.isFinite(checked));
	const realNow=Date.now;
	try {
		Date.now=()=>checked-1;
		assert.equal(provider.status(user).testReady,false);
		Date.now=()=>checked;
		assert.equal(provider.status(user).testReady,true);
		Date.now=()=>checked+60000;
		assert.equal(provider.status(user).testReady,false);
	} finally {Date.now=realNow;}
});
