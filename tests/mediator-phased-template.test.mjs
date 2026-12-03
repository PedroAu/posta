import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const path = new URL(
	"../infra/aws/candidates/mediator-phased.json",
	import.meta.url,
);
const bytes = readFileSync(path);
const template = JSON.parse(bytes);

test("phased stack exposes a closed-first API id and only invokes a versioned alias", () => {
	assert.ok(bytes.length < 51200);
	assert.equal(
		template.Metadata.AWSToolsMetrics.AWSAgentToolkit,
		"aws-cloudformation@2",
	);
	assert.deepEqual(template.Parameters.Phase.AllowedValues, [
		"Closed",
		"Operational",
		"ObservedClosed",
		"AttestedClosed",
	]);
	assert.equal(template.Outputs.ApiId.Value.Ref, "MediatorApi");
	assert.equal(
		template.Resources.MediatorApi.Properties.DisableExecuteApiEndpoint,
		true,
	);
	assert.deepEqual(
		template.Resources.MediatorIntegration.Properties.IntegrationUri,
		{ Ref: "ActiveAlias" },
	);
	assert.deepEqual(
		template.Resources.InvocationPermission.Properties.FunctionName,
		{ Ref: "ActiveAlias" },
	);
	assert.equal(template.Resources.ActiveAlias.Properties.Name, "active");
	assert.equal(
		template.Resources.MediatorFunction.Properties.ReservedConcurrentExecutions,
		1,
	);
	assert.equal(
		template.Resources.MediatorFunction.Properties.Environment.Variables
			.NODE_ENV,
		"production",
	);
	assert.equal(JSON.stringify(template).includes("$LATEST"), true);
	assert.equal(
		JSON.stringify(template.Resources.MediatorIntegration.Properties).includes(
			"$LATEST",
		),
		false,
	);
});

test("operational phase requires two distinct witnesses and Secrets Manager references", () => {
	const rule = template.Rules.OperationalInputs;
	assert.deepEqual(rule.RuleCondition, {
		"Fn::Or": [
			{ "Fn::Equals": [{ Ref: "Phase" }, "Operational"] },
			{ "Fn::Equals": [{ Ref: "Phase" }, "ObservedClosed"] },
			{ "Fn::Equals": [{ Ref: "Phase" }, "AttestedClosed"] },
		],
	});
	assert.equal(rule.Assertions.length, 7);
	const serializedAssertions = JSON.stringify(rule.Assertions);
	for (const parameter of [
		"InstallationId",
		"MainWitnessEndpoint",
		"DlqWitnessEndpoint",
		"MainWitnessSecretArn",
		"DlqWitnessSecretArn",
	])
		assert.match(serializedAssertions, new RegExp(parameter));
	const environment =
		template.Resources.MediatorFunction.Properties.Environment.Variables;
	const dynamicValues = Object.values(environment).filter(
		(value) =>
			typeof value === "object" &&
			JSON.stringify(value).includes("resolve:secretsmanager"),
	);
	assert.equal(dynamicValues.length, 4);
	assert.equal(
		JSON.stringify(environment).includes("SecretString:clientId"),
		true,
	);
	assert.equal(
		JSON.stringify(environment).includes("SecretString:clientSecret"),
		true,
	);
	assert.equal(
		JSON.stringify(template.Parameters).includes("/v2/witness/observe"),
		true,
	);
	assert.equal(
		JSON.stringify(template).includes("/v1/witness/exchange"),
		false,
	);
	assert.equal(JSON.stringify(template).includes("/v2/witness/admin"), false);
	assert.equal(JSON.stringify(environment).includes("WITNESS_ID"), false);
	assert.equal(JSON.stringify(template.Parameters).includes("NoEcho"), false);
});

test("ObservedClosed adds only exact read observation while Closed keeps it absent", () => {
	const role = template.Resources.MediatorRole;
	const policies = role.Properties.Policies;
	assert.equal(policies.length, 2);
	assert.equal(policies[0].PolicyName, "posta-mediator-logs");
	assert.deepEqual(policies[1]["Fn::If"][0], "IsObservedClosed");
	assert.deepEqual(policies[1]["Fn::If"][2], { Ref: "AWS::NoValue" });
	const observed = policies[1]["Fn::If"][1].PolicyDocument.Statement;
	assert.deepEqual(
		observed.map((item) => item.Action),
		["dynamodb:DescribeTable", "dynamodb:GetItem"],
	);
	assert.deepEqual(
		observed.map((item) => item.Resource),
		[{ Ref: "AuthorityTableArn" }, { Ref: "AuthorityTableArn" }],
	);
	assert.equal(
		observed[1].Condition.StringEquals["dynamodb:EnclosingOperation"],
		"TransactGetItems",
	);
	const installationReference = "${" + "InstallationId}";
	assert.deepEqual(
		observed[1].Condition["ForAllValues:StringEquals"]["dynamodb:LeadingKeys"],
		[
			{ "Fn::Sub": `FRESHROOT#${installationReference}#STORE#main` },
			{ "Fn::Sub": `DLQROOT#${installationReference}` },
		],
	);
	assert.equal(observed[1].Condition.Null["dynamodb:LeadingKeys"], "false");
	const permissions = JSON.stringify(role.Properties.Policies);
	assert.doesNotMatch(
		permissions,
		/PutItem|UpdateItem|DeleteItem|TransactWrite|ses:|sqs:|sts:AssumeRole|secretsmanager:|"Action":"\*"/,
	);
	assert.equal(
		template.Parameters.AuthorityTableArn.AllowedPattern,
		"^$|^arn:aws:dynamodb:us-east-2:620444453976:table/[A-Za-z0-9_.-]{3,255}$",
	);
	assert.deepEqual(template.Conditions.IsWitnessed, {
		"Fn::Not": [{ "Fn::Equals": [{ Ref: "Phase" }, "Closed"] }],
	});
});

test("mTLS, logs and Lambda invocation are constrained in the template", () => {
	const domain = template.Resources.MediatorDomain.Properties;
	assert.deepEqual(domain.MutualTlsAuthentication, {
		TruststoreUri: { Ref: "TruststoreUri" },
		TruststoreVersion: { Ref: "TruststoreVersion" },
	});
	assert.equal(domain.DomainNameConfigurations[0].SecurityPolicy, "TLS_1_2");
	for (const name of ["MediatorLogGroup", "ApiAccessLogGroup"]) {
		const log = template.Resources[name];
		assert.equal(log.DeletionPolicy, "Retain");
		assert.equal(log.UpdateReplacePolicy, "Retain");
		assert.equal(log.Properties.RetentionInDays, 30);
	}
	const permission = template.Resources.InvocationPermission.Properties;
	assert.equal(
		template.Resources.MediatorRoute.Properties.RouteKey,
		"POST /v2/mediator/preflight",
	);
	assert.equal(permission.Principal, "apigateway.amazonaws.com");
	assert.deepEqual(permission.SourceAccount, { Ref: "AWS::AccountId" });
	assert.match(
		permission.SourceArn["Fn::Sub"],
		/^arn:\$\{AWS::Partition\}:execute-api:\$\{AWS::Region\}:\$\{AWS::AccountId\}:\$\{MediatorApi\}\/\$default\/POST\/v2\/mediator\/preflight$/,
	);
	assert.deepEqual(
		template.Resources.MediatorRoute.Condition,
		"IsNotAttestedClosed",
	);
	assert.deepEqual(
		template.Resources.InvocationPermission.Condition,
		"IsNotAttestedClosed",
	);
	const attestedRoute = template.Resources.MediatorAttestedClosedRoute;
	assert.equal(attestedRoute.Condition, "IsAttestedClosed");
	assert.equal(
		attestedRoute.Properties.RouteKey,
		"POST /v2/mediator/attested-closed",
	);
	const attestedPermission =
		template.Resources.AttestedClosedInvocationPermission;
	assert.equal(attestedPermission.Condition, "IsAttestedClosed");
	assert.equal(
		attestedPermission.Properties.Principal,
		"apigateway.amazonaws.com",
	);
	assert.deepEqual(attestedPermission.Properties.SourceAccount, {
		Ref: "AWS::AccountId",
	});
	assert.equal(
		attestedPermission.Properties.SourceArn["Fn::Sub"],
		"arn:$" +
			"{AWS::Partition}:execute-api:$" +
			"{AWS::Region}:$" +
			"{AWS::AccountId}:$" +
			"{MediatorApi}/$default/POST/v2/mediator/attested-closed",
	);
	assert.doesNotMatch(attestedPermission.Properties.SourceArn["Fn::Sub"], /\*/);
	assert.deepEqual(template.Conditions.IsAttestedClosed, {
		"Fn::Equals": [{ Ref: "Phase" }, "AttestedClosed"],
	});
	assert.deepEqual(template.Conditions.IsNotAttestedClosed, {
		"Fn::Not": [{ "Fn::Equals": [{ Ref: "Phase" }, "AttestedClosed"] }],
	});
	assert.doesNotMatch(
		template.Resources.MediatorStage.Properties.AccessLogSettings.Format,
		/header|body|certificate|principal|identity/i,
	);
});
