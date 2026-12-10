import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
} from '@aws-sdk/client-dynamodb';
import {
  S3Client,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { SESv2Client, type SendEmailCommand } from '@aws-sdk/client-sesv2';
import { SSMClient } from '@aws-sdk/client-ssm';
import { recipientsSha256 } from '@mcc/recipients';
import { handler as emailCsvs } from '../src/lambdas/email-gamertag-csvs';
import { handler as processEmail } from '../src/lambdas/process-email';
import { captureLogLines } from './support/log-lines';

for (const environment of ['dev', 'prod']) {
  test(`${environment} both SES adapters send through the configured set`, async (context) => {
    const previous = { ...process.env };
    const logs = captureLogLines();
    context.after(() => {
      process.env = previous;
      logs.restore();
    });
    Object.assign(process.env, {
      EVIDENCE_BUCKET: 'evidence',
      EMAIL_FROM_DOMAIN: 'mail.example.test',
      REPLY_FROM_DOMAIN: 'mail.example.test',
      EMAIL_CONFIGURATION_SET: `${environment}-replies`,
      RECIPIENTS_TABLE: 'recipients',
      RECIPIENTS_NAMESPACE: 'stable',
      SENDER_ALLOWLIST_PARAMETER: `/test/${environment}/senders`,
      EMF_METRICS_ENABLED: 'false',
    });
    delete process.env.OBJECT_PREFIX;
    delete process.env.EMAIL_ALIAS_PARAMETER;
    delete process.env.EMAIL_DOMAIN_PARAMETER;
    delete process.env.RECIPIENT_SUBADDRESS;
    const recipient = {
      recipientId: 'recipient-1',
      address: 'person@example.test',
    };
    context.mock.method(
      DynamoDBClient.prototype,
      'send',
      async (command: unknown) => {
        if (command instanceof GetItemCommand)
          return {
            Item: {
              recipientsVersion: { N: '1' },
              recipientsSha256: { S: recipientsSha256([recipient]) },
            },
          };
        assert.ok(command instanceof QueryCommand);
        return {
          Items: [
            {
              recipientsVersion: { N: '1' },
              action: { S: 'ADD' },
              recipientId: { S: recipient.recipientId },
              address: { S: recipient.address },
              reason: { NULL: true },
              actorArn: { S: 'test' },
              clientRequestId: { S: 'test' },
              changedAt: { S: '2026-12-10T12:00:00Z' },
            },
          ],
        };
      },
    );
    const prefix = 'submissions/test-submission/export/gamertags/';
    context.mock.method(
      S3Client.prototype,
      'send',
      async (command: unknown) => {
        if (command instanceof ListObjectsV2Command) {
          return {
            Contents:
              command.input.Prefix === prefix
                ? [{ Key: `${prefix}Player.csv` }]
                : [],
          };
        }
        if (command instanceof GetObjectCommand) {
          const body =
            command.input.Key === 'raw-message'
              ? 'From: person@example.test\r\nTo: submit@example.test\r\nSubject: Missing date\r\nContent-Type: text/plain\r\n\r\nNo match date here.'
              : 'CSV';
          return {
            Body: { transformToByteArray: async () => Buffer.from(body) },
          };
        }
        assert.ok(command instanceof PutObjectCommand);
        return {};
      },
    );
    context.mock.method(SSMClient.prototype, 'send', async () => ({
      Parameter: { Value: recipient.address },
    }));
    const sent: SendEmailCommand[] = [];
    context.mock.method(
      SESv2Client.prototype,
      'send',
      async (command: SendEmailCommand) => {
        sent.push(command);
        return { MessageId: 'ses-message-id' };
      },
    );
    const result = await emailCsvs({
      submissionId: 'test-submission',
      matchDate: '2026-12-10',
      screenshotCount: 1,
      gamertagCsvs: {
        submissionId: 'test-submission',
        prefix,
        fileCount: 1,
        rowCount: 1,
      },
    });
    assert.equal(result.sesMessageId, 'ses-message-id');
    const rejection = await processEmail({ bucket: 'raw', key: 'raw-message' });
    assert.equal(rejection.status, 'REJECTED');
    assert.equal(sent.length, 2);
    assert.ok(sent[0].input.Content?.Raw);
    assert.ok(sent[1].input.Content?.Simple);
    for (const command of sent) {
      assert.equal(
        command.input.ConfigurationSetName,
        `${environment}-replies`,
      );
      assert.equal(command.input.FromEmailAddress, 'noreply@mail.example.test');
    }
  });
}
