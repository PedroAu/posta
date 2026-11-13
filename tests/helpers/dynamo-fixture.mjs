import assert from "node:assert/strict";
import { DescribeTableCommand, TransactGetItemsCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { singleAttemptRetryStrategy } from "../../server/intake/freshness-dynamo-client.mjs";

// A deliberately small, in-memory interpreter for the candidate's exact
// DynamoDB expressions. It exercises the real client and protocol together;
// it does not simulate AWS durability, credentials, timing or host isolation.
export function dynamoFixture(genesis, store = "s") {
  let items = new Map([["STATE", { pk: { S: `INSTALL#i#STORE#${store}` }, sk: { S: "STATE" }, protocol: { N: "1" }, installation_id: { S: "i" }, store_id: { S: store }, generation_id: { S: "g" }, epoch_id: { S: "e" }, version: { N: genesis.version }, position: { N: genesis.position }, commitment: { S: genesis.commitment }, state: { S: "CONFIRMED" } }]]);
  let loseAfter = null;
  return {
    config: { retryStrategy: async () => singleAttemptRetryStrategy },
    setBinding({ installationId = 'i', storeId = store, generationId = 'g', epochId = 'e', rootVersion, bindingDigest, phase = 'ACTIVE' }) {
      items.set('MEDIATOR_BINDING', { pk: { S: `FRESHROOT#${installationId}#STORE#${storeId}` }, sk: { S: 'MEDIATOR_BINDING' }, protocol: { N: '1' }, installation_id: { S: installationId }, store_id: { S: storeId }, generation_id: { S: generationId }, epoch_id: { S: epochId }, root_version: { N: rootVersion }, binding_digest: { S: bindingDigest }, phase: { S: phase } });
    },
    loseResponseAfter(kind) { loseAfter = kind; },
    async send(command) {
      if (command instanceof DescribeTableCommand) return { $metadata: { httpStatusCode: 200 }, Table: { TableName: 'posta-fixture', TableId: '01234567-89ab-cdef-0123-456789abcdef', TableArn: 'arn:aws:dynamodb:us-east-2:620444453976:table/posta-fixture', TableStatus: 'ACTIVE', DeletionProtectionEnabled: true, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'S' }] } };
      if (command instanceof TransactGetItemsCommand) return { $metadata: { httpStatusCode: 200 }, Responses: command.input.TransactItems.map(({ Get }) => { const Item = items.get(Get.Key.sk.S); return Item ? { Item: structuredClone(Item) } : {}; }) };
      assert.ok(command instanceof TransactWriteItemsCommand);
      const copy = structuredClone(items);
      for (const action of command.input.TransactItems) {
        const op = action.Update || action.Put || action.ConditionCheck;
        const original = copy.get((op.Key || op.Item).sk.S);
        const attr = name => op.ExpressionAttributeNames?.[name] || name;
        for (const condition of op.ConditionExpression.split(" AND ")) {
          const absent = /^attribute_not_exists\((\w+)\)$/.exec(condition);
          if (absent) { if (original && Object.hasOwn(original, absent[1])) throw new Error("conditional failure"); continue; }
          const match = /^([#\w]+) = (:\w+)$/.exec(condition);
          assert.ok(match, condition);
          if (!original || JSON.stringify(original[attr(match[1])]) !== JSON.stringify(op.ExpressionAttributeValues[match[2]])) throw new Error("conditional failure");
        }
        if (action.Put) copy.set(op.Item.sk.S, structuredClone(op.Item));
        else if (action.Update) {
          const target = structuredClone(original);
          const [sets, remove] = op.UpdateExpression.replace(/^SET /, "").split(" REMOVE ");
          for (const assignment of sets.split(", ")) { const [name, value] = assignment.split(" = "); target[attr(name)] = structuredClone(op.ExpressionAttributeValues[value]); }
          if (remove) delete target[attr(remove)];
          copy.set(op.Key.sk.S, target);
        }
      }
      items = copy;
      const kind = command.input.TransactItems[1].Put ? "reserve" : "confirm";
      if (loseAfter === kind) { loseAfter = null; throw new Error("simulated lost response"); }
      return { $metadata: { httpStatusCode: 200 } };
    },
    read(name) { return structuredClone(items.get(name)); },
  };
}
