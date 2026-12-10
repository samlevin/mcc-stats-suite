import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Match } from 'aws-cdk-lib/assertions';
import { QUERIES, query } from '../cdk/lib/queries';
import { buildStack, synthesize } from './support/app';

test('stable stacks have termination protection', () => {
  assert.equal(buildStack({ environment: 'dev' }).terminationProtection, true);
  assert.equal(buildStack({ environment: 'prod' }).terminationProtection, true);
});

test('ephemeral stacks have no termination protection', () => {
  const stack = buildStack({ environment: 'dev', ephemeral: 'test' });
  assert.equal(stack.terminationProtection, false);
});

test('the git SHA prefers the checked-out commit', () => {
  const cases: [NodeJS.ProcessEnv, string][] = [
    [{ GIT_SHA: 'checked-out', GITHUB_SHA: 'trigger' }, 'checked-out'],
    [{ GITHUB_SHA: 'trigger' }, 'trigger'],
    [{}, 'local'],
  ];
  for (const [environmentVariables, expected] of cases) {
    synthesize(
      { environment: 'dev' },
      environmentVariables,
    ).hasResourceProperties('AWS::Lambda::Function', {
      Environment: { Variables: Match.objectLike({ GIT_SHA: expected }) },
    });
  }
});

test('process email reads only its environment sender allowlist parameter', () => {
  for (const [environment, ephemeral] of [
    ['dev', undefined],
    ['prod', undefined],
    ['dev', 'test'],
  ] as const) {
    const template = synthesize({
      environment,
      ...(ephemeral ? { ephemeral } : {}),
    });
    const parameterName = `/mcc/${environment}/match-to-csv/sender-allowlist`;
    template.hasResourceProperties('AWS::Lambda::Function', {
      FunctionName: Match.stringLikeRegexp('-ProcessEmail$'),
      Environment: {
        Variables: Match.objectLike({
          SENDER_ALLOWLIST_PARAMETER: parameterName,
        }),
      },
    });
    const statements = Object.values(
      template.findResources('AWS::IAM::Policy'),
    ).flatMap(
      (policy) =>
        policy.Properties.PolicyDocument.Statement as Array<{
          Action: string | string[];
          Resource: unknown;
        }>,
    );
    const ssmStatements = statements.filter((statement) =>
      [statement.Action].flat().some((action) => action.startsWith('ssm:')),
    );
    assert.equal(ssmStatements.length, 1, `${environment} ${ephemeral ?? ''}`);
    assert.equal(ssmStatements[0].Action, 'ssm:GetParameter');
    assert.ok(
      JSON.stringify(ssmStatements[0].Resource).includes(
        `:parameter${parameterName}"`,
      ),
    );
  }
});

test('process email may send only from noreply at its environment email domain', () => {
  for (const [environment, ephemeral] of [
    ['dev', undefined],
    ['prod', undefined],
    ['dev', 'test'],
  ] as const) {
    const label = `${environment} ${ephemeral ?? 'stable'}`;
    const template = synthesize({
      environment,
      ...(ephemeral ? { ephemeral } : {}),
    });
    const json = template.toJSON() as {
      Parameters: Record<string, { Type: string; Default?: string }>;
    };
    const [fn] = Object.values(
      template.findResources('AWS::Lambda::Function', {
        Properties: { FunctionName: Match.stringLikeRegexp('-ProcessEmail$') },
      }),
    );
    // The domain resolves from the foundation's parameter at deploy time, so
    // the template holds only the parameter name.
    const domain = fn.Properties.Environment.Variables.REPLY_FROM_DOMAIN as {
      Ref: string;
    };
    assert.deepEqual(json.Parameters[domain.Ref], {
      Type: 'AWS::SSM::Parameter::Value<String>',
      Default: `/mcc/${environment}/match-to-csv/email-domain`,
    });

    const statements = Object.values(
      template.findResources('AWS::IAM::Policy'),
    ).flatMap((policy) =>
      (
        policy.Properties.PolicyDocument.Statement as Array<{
          Action: string | string[];
          Resource: unknown;
          Condition?: unknown;
        }>
      ).map((statement) => ({
        ...statement,
        roles: JSON.stringify(policy.Properties.Roles),
      })),
    );
    const sesStatements = statements.filter((statement) =>
      [statement.Action].flat().some((action) => action.startsWith('ses:')),
    );
    // One grant each for the match date reply and the results email.
    assert.equal(sesStatements.length, 2, label);
    assert.deepEqual(
      sesStatements.map((statement) =>
        statement.roles.includes('ProcessEmail')
          ? 'ProcessEmail'
          : statement.roles.includes('EmailGamertagCsvs')
            ? 'EmailGamertagCsvs'
            : statement.roles,
      ),
      ['ProcessEmail', 'EmailGamertagCsvs'],
      label,
    );
    // The match date reply sends Content.Simple; the results email sends
    // Content.Raw for its attachments, which SES authorizes separately.
    assert.deepEqual(
      sesStatements.map((statement) => statement.Action),
      ['ses:SendEmail', 'ses:SendRawEmail'],
      label,
    );
    const senders = Object.values(
      template.findResources('AWS::Lambda::Function'),
    ).filter((resource) =>
      /-(ProcessEmail|EmailGamertagCsvs)$/.test(
        resource.Properties.FunctionName as string,
      ),
    );
    const configurationSet = senders[0].Properties.Environment.Variables
      .EMAIL_CONFIGURATION_SET as { Ref: string };
    assert.deepEqual(json.Parameters[configurationSet.Ref], {
      Type: 'AWS::SSM::Parameter::Value<String>',
      Default: `/mcc/${environment}/match-to-csv/email-configuration-set-name`,
    });
    for (const sender of senders) {
      assert.deepEqual(
        sender.Properties.Environment.Variables.EMAIL_CONFIGURATION_SET,
        configurationSet,
      );
    }
    for (const statement of sesStatements) {
      assert.deepEqual(
        statement.Resource,
        [
          {
            'Fn::Join': [
              '',
              [
                'arn:',
                { Ref: 'AWS::Partition' },
                ':ses:',
                { Ref: 'AWS::Region' },
                ':',
                { Ref: 'AWS::AccountId' },
                ':identity/*',
              ],
            ],
          },
          {
            'Fn::Join': [
              '',
              [
                'arn:',
                { Ref: 'AWS::Partition' },
                ':ses:',
                { Ref: 'AWS::Region' },
                ':',
                { Ref: 'AWS::AccountId' },
                ':configuration-set/',
                configurationSet,
              ],
            ],
          },
        ],
        label,
      );
      assert.deepEqual(
        statement.Condition,
        {
          StringEquals: {
            'ses:FromAddress': {
              'Fn::Join': ['', ['noreply@', { Ref: domain.Ref }]],
            },
          },
        },
        label,
      );
    }
  }
});

for (const [environment, ephemeral, retention] of [
  ['dev', undefined, 14],
  ['prod', undefined, 90],
  ['dev', 'test', 14],
] as const) {
  test(`${environment} ${ephemeral ?? 'stable'} log groups have bounded retention and the correct lifecycle`, () => {
    const template = synthesize({
      environment,
      ...(ephemeral ? { ephemeral } : {}),
    });
    const resources = template.toJSON().Resources as Record<
      string,
      {
        Type: string;
        DeletionPolicy?: string;
        UpdateReplacePolicy?: string;
        Properties: { LogGroupName?: string };
      }
    >;
    const logGroups = template.findResources('AWS::Logs::LogGroup');
    assert.equal(Object.keys(logGroups).length, 8);
    for (const group of Object.values(logGroups)) {
      assert.equal(group.Properties.RetentionInDays, retention);
      assert.equal(
        group.DeletionPolicy,
        ephemeral ? 'Delete' : 'RetainExceptOnCreate',
      );
      assert.equal(group.UpdateReplacePolicy, ephemeral ? 'Delete' : 'Retain');
    }
    const functions = template.findResources('AWS::Lambda::Function');
    assert.equal(Object.keys(functions).length, 7);
    const prefix = `match-to-csv-${ephemeral ? `e-${ephemeral}` : environment}-`;
    const functionNames = new Set<string>();
    for (const fn of Object.values(functions)) {
      const functionName = fn.Properties.FunctionName as string;
      assert.ok(functionName.startsWith(prefix), functionName);
      functionNames.add(functionName);
      const logGroupId = fn.Properties.LoggingConfig.LogGroup.Ref as string;
      assert.equal(resources[logGroupId].Type, 'AWS::Logs::LogGroup');
      assert.equal(
        resources[logGroupId].Properties.LogGroupName,
        `/aws/lambda/${functionName}`,
      );
    }
    assert.equal(functionNames.size, 7);
    if (ephemeral) {
      for (const resource of Object.values(resources)) {
        assert.notEqual(resource.DeletionPolicy, 'Retain');
        assert.notEqual(resource.UpdateReplacePolicy, 'Retain');
      }
    }
  });
}

for (const [environment, ephemeral] of [
  ['dev', undefined],
  ['prod', undefined],
  ['dev', 'test'],
] as const) {
  test(`${environment} ${ephemeral ?? 'stable'} lambdas log JSON at INFO with build details and the metrics switch`, () => {
    const template = synthesize(
      { environment, ...(ephemeral ? { ephemeral } : {}) },
      { GIT_SHA: 'abc123' },
    );
    const functions = Object.values(
      template.findResources('AWS::Lambda::Function'),
    );
    assert.equal(functions.length, 7);
    for (const fn of functions) {
      const name = fn.Properties.FunctionName as string;
      const loggingConfig = fn.Properties.LoggingConfig as Record<
        string,
        unknown
      >;
      assert.equal(loggingConfig.LogFormat, 'JSON', name);
      assert.equal(loggingConfig.ApplicationLogLevel, 'INFO', name);
      assert.equal(loggingConfig.SystemLogLevel, 'INFO', name);
      const variables = fn.Properties.Environment.Variables as Record<
        string,
        unknown
      >;
      assert.equal(variables.GIT_SHA, 'abc123', name);
      assert.equal(
        variables.DEPLOYMENT_ENVIRONMENT,
        environment.toUpperCase(),
        name,
      );
      if (ephemeral) {
        assert.equal(variables.EMF_METRICS_ENABLED, 'false', name);
      } else {
        assert.ok(!('EMF_METRICS_ENABLED' in variables), name);
      }
    }
  });
}

test('the ingest workflow logs only errors and no execution data', () => {
  for (const ephemeral of [undefined, 'test']) {
    const template = synthesize({
      environment: 'dev',
      ...(ephemeral ? { ephemeral } : {}),
    });
    template.hasResourceProperties('AWS::StepFunctions::StateMachine', {
      StateMachineName: ephemeral
        ? `match-to-csv-e-${ephemeral}`
        : 'match-to-csv-dev',
      LoggingConfiguration: Match.objectLike({
        Level: 'ERROR',
        IncludeExecutionData: false,
      }),
    });
  }
});

type AlarmResource = {
  Properties: {
    AlarmName: string;
    Namespace: string;
    MetricName: string;
    Statistic: string;
    Threshold: number;
    ComparisonOperator: string;
    TreatMissingData: string;
    Dimensions: { Name: string; Value: unknown }[];
    AlarmActions: unknown[];
  };
};

// The spec 1.3 §9.1 alarms, which set their own period and threshold.
const OBSERVABILITY_ALARMS = [
  'EndToEndLatency',
  'OcrMeanConfidence',
  'TextractThrottled',
  'UnmatchedPlayerRate',
  'MatchDateReplyFailed',
] as const;

// Only prod has alarms.
for (const environment of ['prod'] as const) {
  test(`${environment} alarms publish failures to the stack topic`, () => {
    const template = synthesize({ environment });
    const prefix = `match-to-csv-${environment}`;
    const topics = template.findResources('AWS::SNS::Topic');
    assert.equal(Object.keys(topics).length, 1);
    const [topicId] = Object.keys(topics);
    assert.equal(topics[topicId].Properties.TopicName, `${prefix}-alarms`);
    template.resourceCountIs('AWS::SNS::Subscription', 0);

    const alarms = Object.values(
      template.findResources('AWS::CloudWatch::Alarm'),
    ) as AlarmResource[];
    const byName = new Map(
      alarms.map((alarm) => [alarm.Properties.AlarmName, alarm.Properties]),
    );
    const expected: [string, string, string][] = [
      ['WorkflowExecutionsFailed', 'AWS/States', 'ExecutionsFailed'],
      ['WorkflowExecutionsTimedOut', 'AWS/States', 'ExecutionsTimedOut'],
      ['ReplayWorkflowExecutionsFailed', 'AWS/States', 'ExecutionsFailed'],
      ['ReplayWorkflowExecutionsTimedOut', 'AWS/States', 'ExecutionsTimedOut'],
      ['EventsDeadLetters', 'AWS/SQS', 'ApproximateNumberOfMessagesVisible'],
      ['ProcessEmailErrors', 'AWS/Lambda', 'Errors'],
      ['ExtractTextErrors', 'AWS/Lambda', 'Errors'],
      ['WriteExtractedCsvErrors', 'AWS/Lambda', 'Errors'],
      ['WriteGamertagCsvsErrors', 'AWS/Lambda', 'Errors'],
      ['EmailGamertagCsvsErrors', 'AWS/Lambda', 'Errors'],
      ['CompareRunsErrors', 'AWS/Lambda', 'Errors'],
      ['MaterializeTrainingDataErrors', 'AWS/Lambda', 'Errors'],
      ['ZeroRowExtractions', 'MCC/MatchToCsv', 'ZeroRowExtractions'],
    ];
    assert.equal(alarms.length, expected.length + OBSERVABILITY_ALARMS.length);
    for (const [id, namespace, metricName] of expected) {
      const alarm = byName.get(`${prefix}-${id}`);
      if (!alarm) {
        assert.fail(`missing alarm ${prefix}-${id}`);
        continue;
      }
      assert.equal(alarm.Namespace, namespace, id);
      assert.equal(alarm.MetricName, metricName, id);
      assert.equal(alarm.Threshold, 1, id);
      assert.equal(
        alarm.ComparisonOperator,
        'GreaterThanOrEqualToThreshold',
        id,
      );
      assert.equal(alarm.TreatMissingData, 'notBreaching', id);
      assert.deepEqual(alarm.AlarmActions, [{ Ref: topicId }], id);
    }

    const resources = template.toJSON().Resources as Record<
      string,
      { Properties: Record<string, unknown> }
    >;
    const dimensionTarget = (id: string) => {
      const [dimension] = byName.get(`${prefix}-${id}`)!.Dimensions;
      const value = dimension.Value as {
        Ref?: string;
        'Fn::GetAtt'?: [string, string];
      };
      return resources[value.Ref ?? value['Fn::GetAtt']![0]].Properties;
    };
    assert.equal(
      dimensionTarget('WorkflowExecutionsFailed').StateMachineName,
      prefix,
    );
    assert.equal(
      dimensionTarget('ReplayWorkflowExecutionsTimedOut').StateMachineName,
      `${prefix}-replay`,
    );
    assert.equal(
      dimensionTarget('EventsDeadLetters').QueueName,
      `${prefix}-events-dlq`,
    );
    for (const id of ['ExtractTextErrors', 'ZeroRowExtractions']) {
      assert.equal(
        dimensionTarget(id).FunctionName,
        `${prefix}-ExtractText`,
        id,
      );
    }
    assert.equal(byName.get(`${prefix}-ZeroRowExtractions`)!.Statistic, 'Sum');
    assert.equal(
      byName.get(`${prefix}-EventsDeadLetters`)!.Statistic,
      'Maximum',
    );
  });

  test(`${environment} subscribes the alarm email from its SSM parameter`, () => {
    const parameterName = `/mcc/${environment}/match-to-csv/alarm-email`;
    const template = synthesize(
      { environment },
      { MCC_ALARM_EMAIL_PARAMETER: parameterName },
    );
    const subscriptions = Object.values(
      template.findResources('AWS::SNS::Subscription'),
    );
    assert.equal(subscriptions.length, 1);
    const [subscription] = subscriptions;
    assert.equal(subscription.Properties.Protocol, 'email');
    const parameter = template.toJSON().Parameters[
      subscription.Properties.Endpoint.Ref
    ] as { Type: string; Default: string };
    assert.equal(parameter.Type, 'AWS::SSM::Parameter::Value<String>');
    assert.equal(parameter.Default, parameterName);
  });
}

for (const ephemeral of [undefined, 'test'] as const) {
  test(`dev ${ephemeral ? 'ephemeral' : 'stable'} stacks create no alarms, topic, or subscription`, () => {
    const template = synthesize(
      { environment: 'dev', ...(ephemeral ? { ephemeral } : {}) },
      { MCC_ALARM_EMAIL_PARAMETER: '/mcc/dev/match-to-csv/alarm-email' },
    );
    template.resourceCountIs('AWS::CloudWatch::Alarm', 0);
    template.resourceCountIs('AWS::SNS::Topic', 0);
    template.resourceCountIs('AWS::SNS::Subscription', 0);
  });
}

test('prod observability alarms read their metrics at the spec thresholds', () => {
  const template = synthesize({ environment: 'prod' });
  const prefix = 'match-to-csv-prod';
  const [topicId] = Object.keys(template.findResources('AWS::SNS::Topic'));
  const byName = new Map(
    (
      Object.values(template.findResources('AWS::CloudWatch::Alarm')) as {
        Properties: Record<string, unknown>;
      }[]
    ).map((alarm) => [alarm.Properties.AlarmName, alarm.Properties]),
  );
  const single: [
    string,
    string,
    string,
    Record<string, string>,
    string,
    number,
    string,
    number,
  ][] = [
    [
      'EndToEndLatency',
      'MCC/MatchToCsv',
      'EndToEndLatency',
      { Stage: 'write-gamertag-csvs' },
      'p95',
      3600,
      'GreaterThanThreshold',
      300_000,
    ],
    [
      'OcrMeanConfidence',
      'MCC/MatchToCsv',
      'OcrMeanConfidence',
      { Stage: 'extract' },
      'Average',
      21_600,
      'LessThanThreshold',
      90,
    ],
    [
      'TextractThrottled',
      'AWS/Textract',
      'ThrottledCount',
      { Operation: 'AnalyzeDocument' },
      'Sum',
      3600,
      'GreaterThanThreshold',
      0,
    ],
    [
      'MatchDateReplyFailed',
      'MCC/MatchToCsv',
      'MatchDateReplyFailed',
      { Stage: 'process-email' },
      'Sum',
      3600,
      'GreaterThanThreshold',
      0,
    ],
  ];
  for (const [
    id,
    namespace,
    metricName,
    dimensions,
    statistic,
    period,
    comparison,
    threshold,
  ] of single) {
    const alarm = byName.get(`${prefix}-${id}`);
    assert.ok(alarm, `missing alarm ${prefix}-${id}`);
    assert.equal(alarm.Namespace, namespace, id);
    assert.equal(alarm.MetricName, metricName, id);
    assert.deepEqual(
      Object.fromEntries(
        (alarm.Dimensions as { Name: string; Value: string }[]).map(
          ({ Name, Value }) => [Name, Value],
        ),
      ),
      dimensions,
      id,
    );
    assert.equal(alarm.ExtendedStatistic ?? alarm.Statistic, statistic, id);
    assert.equal(alarm.Period, period, id);
    assert.equal(alarm.EvaluationPeriods, 1, id);
    assert.equal(alarm.ComparisonOperator, comparison, id);
    assert.equal(alarm.Threshold, threshold, id);
    assert.equal(alarm.TreatMissingData, 'notBreaching', id);
    assert.deepEqual(alarm.AlarmActions, [{ Ref: topicId }], id);
  }

  const rate = byName.get(`${prefix}-UnmatchedPlayerRate`);
  assert.ok(rate, 'missing alarm UnmatchedPlayerRate');
  assert.equal(rate.ComparisonOperator, 'GreaterThanThreshold');
  assert.equal(rate.Threshold, 0.2);
  assert.equal(rate.EvaluationPeriods, 1);
  assert.equal(rate.TreatMissingData, 'notBreaching');
  assert.deepEqual(rate.AlarmActions, [{ Ref: topicId }]);
  const metrics = rate.Metrics as {
    Id: string;
    Expression?: string;
    MetricStat?: {
      Metric: {
        Namespace: string;
        MetricName: string;
        Dimensions: { Name: string; Value: string }[];
      };
      Period: number;
      Stat: string;
    };
  }[];
  const [expression] = metrics.filter((metric) => metric.Expression);
  // Every term is zero-filled, so a status with no rows still yields a rate.
  assert.equal(
    expression.Expression,
    'FILL(unmatched, 0) / (FILL(exact, 0) + FILL(resolved, 0) + FILL(unmatched, 0))',
  );
  for (const term of ['exact', 'resolved', 'unmatched']) {
    const metric = metrics.find((candidate) => candidate.Id === term);
    assert.ok(metric?.MetricStat, term);
    assert.equal(metric.MetricStat.Metric.Namespace, 'MCC/MatchToCsv');
    assert.equal(metric.MetricStat.Metric.MetricName, 'PlayerRows');
    assert.deepEqual(
      Object.fromEntries(
        metric.MetricStat.Metric.Dimensions.map(({ Name, Value }) => [
          Name,
          Value,
        ]),
      ),
      { Stage: 'extract', MatchStatus: term.toUpperCase() },
    );
    assert.equal(metric.MetricStat.Period, 21_600);
    assert.equal(metric.MetricStat.Stat, 'Sum');
  }
  for (const id of OBSERVABILITY_ALARMS) {
    assert.ok(byName.has(`${prefix}-${id}`), id);
  }
});

for (const environment of ['dev', 'prod'] as const) {
  test(`${environment} saves the seven queries over the log groups each reads`, () => {
    const template = synthesize({ environment });
    const prefix = `match-to-csv-${environment}`;
    const definitions = (
      Object.values(template.findResources('AWS::Logs::QueryDefinition')) as {
        Properties: {
          Name: string;
          QueryString: string;
          LogGroupNames: { Ref: string }[];
        };
      }[]
    ).map((resource) => resource.Properties);
    assert.deepEqual(
      definitions.map(({ Name }) => Name).sort(),
      QUERIES.map(({ id }) => `${prefix}/${id}`).sort(),
    );
    const resources = template.toJSON().Resources as Record<
      string,
      { Properties: { LogGroupName: string } }
    >;
    const names = (refs: { Ref: string }[]) =>
      refs.map(({ Ref }) => resources[Ref].Properties.LogGroupName).sort();
    const stages = [
      'ProcessEmail',
      'ExtractText',
      'WriteExtractedCsv',
      'WriteGamertagCsvs',
    ].map((id) => `/aws/lambda/${prefix}-${id}`);
    const expected = {
      stages,
      stagesAndWorkflow: [...stages, `/aws/vendedlogs/states/${prefix}`],
      functions: [
        ...stages,
        `/aws/lambda/${prefix}-EmailGamertagCsvs`,
        `/aws/lambda/${prefix}-CompareRuns`,
        `/aws/lambda/${prefix}-MaterializeTrainingData`,
      ],
    };
    for (const { id, logGroups, queryString } of QUERIES) {
      const definition = definitions.find(
        ({ Name }) => Name === `${prefix}/${id}`,
      )!;
      assert.equal(definition.QueryString, queryString, id);
      assert.deepEqual(
        names(definition.LogGroupNames),
        [...expected[logGroups]].sort(),
        id,
      );
    }
    assert.equal(query('Q2').logGroups, 'stagesAndWorkflow');
    assert.equal(query('Q6').logGroups, 'functions');
  });

  test(`${environment} dashboard has every spec row, SEARCH breakdowns, and the Q2 and Q7 tables`, () => {
    const template = synthesize({ environment });
    const prefix = `match-to-csv-${environment}`;
    const dashboards = Object.values(
      template.findResources('AWS::CloudWatch::Dashboard'),
    );
    assert.equal(dashboards.length, 1);
    const [{ Properties }] = dashboards;
    assert.equal(Properties.DashboardName, prefix);
    // The body joins JSON text with references; references become strings.
    const body = JSON.parse(
      (Properties.DashboardBody['Fn::Join'][1] as (string | object)[])
        .map((part) => (typeof part === 'string' ? part : 'REF'))
        .join(''),
    ) as {
      start: string;
      widgets: {
        type: string;
        properties: {
          title?: string;
          view?: string;
          stacked?: boolean;
          query?: string;
          markdown?: string;
          period?: number;
          metrics?: unknown[][];
        };
      }[];
    };
    assert.equal(body.start, '-P7D');
    const titled = new Map(
      body.widgets
        .filter((widget) => widget.properties.title)
        .map((widget) => [widget.properties.title!, widget]),
    );
    const metricNames = (title: string) =>
      (titled.get(title)?.properties.metrics ?? []).map((metric) =>
        metric
          .filter((part): part is string => typeof part === 'string')
          .join(' '),
      );
    assert.deepEqual(metricNames('Intake'), [
      'AWS/States ExecutionsStarted StateMachineArn REF',
      'MCC/MatchToCsv SubmissionsAccepted Stage process-email',
      'MCC/MatchToCsv SubmissionsRejected Stage process-email',
      'MCC/MatchToCsv SubmissionsCompleted Stage write-gamertag-csvs',
    ]);
    assert.deepEqual(metricNames('Work'), [
      'MCC/MatchToCsv ScreenshotsAccepted Stage process-email',
      'MCC/MatchToCsv CsvWritten Stage write-csv',
      'MCC/MatchToCsv GamertagCsvsWritten Stage write-gamertag-csvs',
    ]);
    assert.deepEqual(metricNames('Textract calls'), [
      'AWS/Textract SuccessfulRequestCount Operation AnalyzeDocument',
    ]);
    assert.deepEqual(metricNames('Textract errors'), [
      'AWS/Textract ThrottledCount Operation AnalyzeDocument',
      'AWS/Textract UserErrorCount Operation AnalyzeDocument',
      'AWS/Textract ServerErrorCount Operation AnalyzeDocument',
    ]);
    assert.deepEqual(metricNames('OCR mean confidence'), [
      'MCC/MatchToCsv OcrMeanConfidence Stage extract',
    ]);
    assert.deepEqual(metricNames('Cells to review and zero-row extractions'), [
      'MCC/MatchToCsv ReviewRequiredCells Stage extract',
      'MCC/MatchToCsv ZeroRowExtractions FunctionName REF',
    ]);
    assert.deepEqual(metricNames('End-to-end latency'), [
      'MCC/MatchToCsv EndToEndLatency Stage write-gamertag-csvs',
      'MCC/MatchToCsv EndToEndLatency Stage write-gamertag-csvs',
    ]);
    assert.deepEqual(metricNames('Textract latency'), [
      'MCC/MatchToCsv TextractLatency Stage extract',
    ]);
    assert.deepEqual(metricNames('Workflow failures'), [
      'AWS/States ExecutionsFailed StateMachineArn REF',
      'AWS/States ExecutionsTimedOut StateMachineArn REF',
      'AWS/States ExecutionsFailed StateMachineArn REF',
      'AWS/States ExecutionsTimedOut StateMachineArn REF',
    ]);
    assert.deepEqual(metricNames('Workflow dead letters'), [
      'AWS/SQS ApproximateNumberOfMessagesVisible QueueName REF',
    ]);

    for (const [title, metricName, dimension] of [
      ['Submissions rejected by reason', 'SubmissionsRejected', 'Reason'],
      ['Attachments rejected by reason', 'AttachmentsRejected', 'Reason'],
      ['Player rows by match status', 'PlayerRows', 'MatchStatus'],
      ['Stage errors by class', 'StageErrors', 'ErrorClass'],
    ] as const) {
      const widget = titled.get(title);
      assert.ok(widget, title);
      assert.equal(widget.properties.stacked, true, title);
      assert.deepEqual(
        widget.properties.metrics,
        [
          [
            {
              expression: `SEARCH('{MCC/MatchToCsv,Stage,${dimension}} MetricName="${metricName}"', 'Sum', 3600)`,
              period: 3600,
            },
          ],
        ],
        title,
      );
    }
    for (const widget of body.widgets.filter(({ type }) => type === 'metric')) {
      assert.equal(widget.properties.period, 3600, widget.properties.title);
    }

    const logWidgets = body.widgets.filter(({ type }) => type === 'log');
    assert.equal(logWidgets.length, 2);
    for (const [index, id] of (['Q2', 'Q7'] as const).entries()) {
      const { properties } = logWidgets[index];
      assert.equal(properties.view, 'table', id);
      // SOURCE names each log group as a reference, then the query follows.
      assert.ok(properties.query?.endsWith(` | ${query(id).queryString}`), id);
    }
    const [text] = body.widgets.filter(({ type }) => type === 'text');
    for (const { id } of QUERIES) {
      assert.ok(text.properties.markdown?.includes(`${prefix}/${id}`), id);
    }
  });
}

test('ephemeral stacks save no queries and create no dashboard', () => {
  const template = synthesize({ environment: 'dev', ephemeral: 'test' });
  template.resourceCountIs('AWS::Logs::QueryDefinition', 0);
  template.resourceCountIs('AWS::CloudWatch::Dashboard', 0);
});

for (const table of [
  {
    reader: 'ExtractText',
    tableVariable: 'ROSTER_TABLE',
    namespaceVariable: 'ROSTER_NAMESPACE',
    parameter: 'roster/table-name',
    partition: 'ROSTER#',
  },
  {
    reader: 'EmailGamertagCsvs',
    tableVariable: 'RECIPIENTS_TABLE',
    namespaceVariable: 'RECIPIENTS_NAMESPACE',
    parameter: 'recipients/table-name',
    partition: 'RECIPIENTS#',
  },
] as const) {
  test(`${table.reader} reads only its own partition of the ${table.parameter} table`, () => {
    for (const [environment, ephemeral, namespace] of [
      ['dev', undefined, 'stable'],
      ['prod', undefined, 'stable'],
      ['dev', 'test', 'ephemeral/test'],
    ] as const) {
      const label = `${environment} ${ephemeral ?? 'stable'}`;
      const template = synthesize({
        environment,
        ...(ephemeral ? { ephemeral } : {}),
      });
      const parameters = template.toJSON().Parameters as Record<
        string,
        { Type: string; Default?: string }
      >;
      const [fn] = Object.values(
        template.findResources('AWS::Lambda::Function', {
          Properties: {
            FunctionName: Match.stringLikeRegexp(`-${table.reader}$`),
          },
        }),
      );
      const variables = fn.Properties.Environment.Variables as Record<
        string,
        unknown
      >;
      assert.equal(variables[table.namespaceVariable], namespace, label);
      // The table name resolves from the foundation's parameter at deploy time.
      const tableName = variables[table.tableVariable] as { Ref: string };
      assert.deepEqual(
        parameters[tableName.Ref],
        {
          Type: 'AWS::SSM::Parameter::Value<String>',
          Default: `/mcc/${environment}/${table.parameter}`,
        },
        label,
      );

      const statements = Object.values(
        template.findResources('AWS::IAM::Policy'),
      ).flatMap((policy) =>
        (
          policy.Properties.PolicyDocument.Statement as Array<{
            Action: string | string[];
            Resource: unknown;
            Condition?: unknown;
          }>
        ).map((statement) => ({
          ...statement,
          roles: JSON.stringify(policy.Properties.Roles),
        })),
      );
      // One read-only statement per table, each on its reader only.
      const dynamoStatements = statements.filter((statement) =>
        [statement.Action]
          .flat()
          .some((action) => action.startsWith('dynamodb:')),
      );
      assert.equal(dynamoStatements.length, 2, label);
      const own = dynamoStatements.filter((statement) =>
        statement.roles.includes(table.reader),
      );
      assert.equal(own.length, 1, label);
      const [statement] = own;
      assert.deepEqual(
        statement.Action,
        ['dynamodb:GetItem', 'dynamodb:Query'],
        label,
      );
      assert.deepEqual(
        statement.Resource,
        {
          'Fn::Join': [
            '',
            [
              'arn:',
              { Ref: 'AWS::Partition' },
              ':dynamodb:',
              { Ref: 'AWS::Region' },
              ':',
              { Ref: 'AWS::AccountId' },
              ':table/',
              { Ref: tableName.Ref },
            ],
          ],
        },
        label,
      );
      assert.deepEqual(
        statement.Condition,
        {
          'ForAllValues:StringEquals': {
            'dynamodb:LeadingKeys': `${table.partition}${namespace}`,
          },
          Null: { 'dynamodb:LeadingKeys': 'false' },
        },
        label,
      );
    }
  });
}

test('write extracted CSV reads only run normalized observations from the evidence bucket', () => {
  for (const [environment, ephemeral, namespace] of [
    ['dev', undefined, ''],
    ['prod', undefined, ''],
    ['dev', 'test', 'ephemeral/test/'],
  ] as const) {
    const label = `${environment} ${ephemeral ?? 'stable'}`;
    const template = synthesize({
      environment,
      ...(ephemeral ? { ephemeral } : {}),
    });
    const s3Statements = Object.values(
      template.findResources('AWS::IAM::Policy'),
    )
      .filter((policy) =>
        JSON.stringify(policy.Properties.Roles).includes('WriteExtractedCsv'),
      )
      .flatMap(
        (policy) =>
          policy.Properties.PolicyDocument.Statement as Array<{
            Action: string | string[];
            Resource: unknown;
          }>,
      )
      .filter((statement) =>
        [statement.Action].flat().some((action) => action.startsWith('s3:')),
      );
    assert.deepEqual(
      s3Statements.map((statement) => statement.Action).sort(),
      ['s3:GetObject', 's3:PutObject'],
      label,
    );
    const resource = (action: string) =>
      s3Statements.find((statement) => statement.Action === action)?.Resource;
    // Both statements name the evidence bucket from the foundation parameter.
    const bucketArn = (suffix: string) => ({
      'Fn::Join': [
        '',
        [
          'arn:',
          { Ref: 'AWS::Partition' },
          ':s3:::',
          (resource('s3:PutObject') as { 'Fn::Join': [string, unknown[]] })[
            'Fn::Join'
          ][1][3],
          suffix,
        ],
      ],
    });
    assert.deepEqual(resource('s3:PutObject'), bucketArn('/*'), label);
    assert.deepEqual(
      resource('s3:GetObject'),
      bucketArn(
        `/${namespace}submissions/*/runs/*/normalized/observations.json`,
      ),
      label,
    );
  }
});

type StateDefinition = {
  StartAt: string;
  States: Record<string, Record<string, unknown>>;
};

/** Parses a state machine definition, with each token as a placeholder. */
function stateMachineDefinition(
  template: ReturnType<typeof synthesize>,
  stateMachineName: string,
): StateDefinition {
  const [stateMachine] = Object.values(
    template.findResources('AWS::StepFunctions::StateMachine', {
      Properties: { StateMachineName: stateMachineName },
    }),
  );
  const parts = stateMachine.Properties.DefinitionString['Fn::Join'][1] as (
    string | { 'Fn::GetAtt'?: [string, string] }
  )[];
  return JSON.parse(
    parts
      .map((part) =>
        typeof part === 'string'
          ? part
          : `token:${part['Fn::GetAtt']?.[0] ?? 'other'}`,
      )
      .join(''),
  ) as StateDefinition;
}

/** The `trace` payload member every Lambda task of the workflow sets. */
function trace(workflow: 'INGEST' | 'REPLAY') {
  return {
    'executionId.$': '$$.Execution.Id',
    'retryCount.$': '$$.State.RetryCount',
    workflow,
  };
}

const writeExtractedCsvParameters = (workflow: 'INGEST' | 'REPLAY') => ({
  'runId.$': '$.runId',
  'source.$': '$.source',
  'rows.$': '$.rows',
  'normalizedArtifact.$': '$.normalizedArtifact',
  'roster.$': '$.roster',
  trace: trace(workflow),
});

test('every main workflow task payload carries INGEST trace context', () => {
  const definition = stateMachineDefinition(
    synthesize({ environment: 'dev' }),
    'match-to-csv-dev',
  );
  const processEmail = definition.States['Process email and attachments'];
  assert.deepEqual(processEmail.Parameters, {
    'bucket.$': '$.bucket',
    'key.$': '$.key',
    'receivedAt.$': '$.receivedAt',
    trace: trace('INGEST'),
  });
  assert.equal(processEmail.ResultPath, undefined);
  const processEmailWithout =
    definition.States['Process email and attachments without receivedAt'];
  assert.deepEqual(processEmailWithout.Parameters, {
    'bucket.$': '$.bucket',
    'key.$': '$.key',
    trace: trace('INGEST'),
  });
  assert.equal(processEmailWithout.ResultPath, undefined);

  const map = definition.States['Process attachments'];
  assert.deepEqual(map.ItemSelector, { 'source.$': '$$.Map.Item.Value' });
  const item = (map.ItemProcessor as StateDefinition).States;
  assert.deepEqual(Object.keys(item).sort(), [
    'Extract text',
    'Write extracted CSV',
  ]);
  assert.deepEqual(item['Extract text'].Parameters, {
    'source.$': '$.source',
    trace: trace('INGEST'),
  });
  assert.equal(item['Extract text'].ResultPath, undefined);
  assert.deepEqual(
    item['Write extracted CSV'].Parameters,
    writeExtractedCsvParameters('INGEST'),
  );
  assert.equal(item['Write extracted CSV'].ResultPath, '$.summary');

  // Every Lambda task in the workflow sets its own trace context.
  const tasks = [
    ...Object.values(definition.States),
    ...Object.values(item),
  ].filter((state) => state.Type === 'Task');
  assert.equal(tasks.length, 7);
  for (const task of tasks) {
    assert.deepEqual(
      (task.Parameters as { trace: unknown }).trace,
      trace('INGEST'),
    );
  }
});

test('every replay workflow task payload carries REPLAY trace context', () => {
  const replay = stateMachineDefinition(
    synthesize({ environment: 'dev' }),
    'match-to-csv-dev-replay',
  );
  assert.equal(replay.StartAt, 'Replay extract text');
  const extract = replay.States['Replay extract text'];
  assert.deepEqual(extract.Parameters, {
    'source.$': '$.source',
    trace: trace('REPLAY'),
  });
  assert.equal(extract.ResultPath, undefined);
  assert.equal(extract.Next, 'Replay write extracted CSV');
  const write = replay.States['Replay write extracted CSV'];
  assert.deepEqual(write.Parameters, writeExtractedCsvParameters('REPLAY'));
  assert.equal(write.ResultPath, undefined);
  assert.equal(write.End, true);
});

test('the stored-email rule starts the workflow with the object and its receive time', () => {
  const template = synthesize({ environment: 'dev' });
  const [rule] = Object.values(template.findResources('AWS::Events::Rule'));
  const targets = rule.Properties.Targets as {
    InputTransformer: {
      InputPathsMap: Record<string, string>;
      InputTemplate: string;
    };
  }[];
  assert.equal(targets.length, 1);
  const { InputPathsMap, InputTemplate } = targets[0].InputTransformer;
  // Rebuild the input from a sample event the way EventBridge does, by
  // replacing each <name> with the JSON value at its path.
  const event = {
    time: '2026-10-19T12:34:56Z',
    detail: {
      bucket: { name: 'raw-email-bucket' },
      object: { key: 'incoming/dev/message-id' },
    },
  };
  const input = InputTemplate.replace(/<([^>]+)>/g, (_, name: string) => {
    const pathExpression = InputPathsMap[name];
    assert.ok(pathExpression, name);
    const value = pathExpression
      .replace(/^\$\./, '')
      .split('.')
      .reduce<unknown>(
        (node, key) => (node as Record<string, unknown>)[key],
        event,
      );
    return JSON.stringify(value);
  });
  assert.deepEqual(JSON.parse(input), {
    bucket: 'raw-email-bucket',
    key: 'incoming/dev/message-id',
    receivedAt: '2026-10-19T12:34:56Z',
  });
});

/**
 * Walks a Choice on `$.receivedAt` and returns the states it runs with and
 * without the field.
 */
function receivedAtBranches(definition: StateDefinition, choiceName: string) {
  const choice = definition.States[choiceName];
  assert.equal(choice.Type, 'Choice', choiceName);
  const choices = choice.Choices as Record<string, unknown>[];
  assert.equal(choices.length, 1, choiceName);
  assert.equal(choices[0].Variable, '$.receivedAt', choiceName);
  assert.equal(choices[0].IsPresent, true, choiceName);
  return {
    present: choices[0].Next as string,
    absent: choice.Default as string,
  };
}

test('a main workflow start without receivedAt runs steps that never read it', () => {
  const definition = stateMachineDefinition(
    synthesize({ environment: 'dev' }),
    'match-to-csv-dev',
  );
  // EventBridge sets receivedAt, a manual start may send only bucket and key.
  assert.equal(definition.StartAt, 'Input has receivedAt');
  assert.deepEqual(receivedAtBranches(definition, 'Input has receivedAt'), {
    present: 'Process email and attachments',
    absent: 'Process email and attachments without receivedAt',
  });
  for (const name of [
    'Process email and attachments',
    'Process email and attachments without receivedAt',
  ]) {
    assert.match(
      definition.States[name].Resource as string,
      /^token:ProcessEmail/,
      name,
    );
    assert.equal(definition.States[name].Next, 'Rejected?', name);
  }
  assert.equal(definition.States['Rejected?'].Default, 'Process attachments');
  // process-email omits receivedAt from its output when the input had none
  // or a malformed one, so the gamertag step checks again.
  assert.equal(
    definition.States['Process attachments'].Next,
    'Email output has receivedAt',
  );
  assert.deepEqual(
    receivedAtBranches(definition, 'Email output has receivedAt'),
    {
      present: 'Write gamertag CSVs',
      absent: 'Write gamertag CSVs without receivedAt',
    },
  );

  // Only the branches taken when receivedAt is present read it, because a
  // JSONPath field with a missing path fails the execution.
  const item = (
    definition.States['Process attachments'].ItemProcessor as StateDefinition
  ).States;
  const readers = Object.entries({ ...definition.States, ...item })
    .filter(([, state]) => JSON.stringify(state).includes('$.receivedAt'))
    .filter(([, state]) => state.Type !== 'Choice')
    .map(([name]) => name)
    .sort();
  assert.deepEqual(readers, [
    'Process email and attachments',
    'Write gamertag CSVs',
  ]);
});

test('the main workflow writes gamertag CSVs only after the attachments Map', () => {
  const template = synthesize({ environment: 'dev' });
  const definition = stateMachineDefinition(template, 'match-to-csv-dev');
  const map = definition.States['Process attachments'];
  assert.equal(map.Type, 'Map');
  // No Catch: a failed item fails the Map and the execution before the step.
  assert.equal(map.Catch, undefined);
  assert.equal(map.Next, 'Email output has receivedAt');

  // Only the keys, the match date, trace context and receivedAt when present
  // enter the step, never a row.
  const parameters = {
    'submissionId.$': '$.submissionId',
    'matchDate.$': '$.matchDate',
    'exports.$': '$.results[*].summary',
    trace: trace('INGEST'),
  };
  for (const [name, expected] of [
    ['Write gamertag CSVs', { ...parameters, 'receivedAt.$': '$.receivedAt' }],
    ['Write gamertag CSVs without receivedAt', parameters],
  ] as const) {
    const step = definition.States[name];
    assert.equal(step.Type, 'Task', name);
    assert.equal(step.Next, 'Email gamertag CSVs', name);
    assert.equal(step.Catch, undefined, name);
    assert.match(step.Resource as string, /^token:WriteGamertagCsvs/, name);
    assert.deepEqual(step.Parameters, expected, name);
    assert.equal(step.ResultPath, '$.gamertagCsvs', name);
  }

  // The results email runs last, after every gamertag file exists. Only the
  // gamertag step's output, the match date, the screenshot count and trace
  // context enter it, never an address or a gamertag.
  const email = definition.States['Email gamertag CSVs'];
  assert.equal(email.Type, 'Task');
  assert.equal(email.End, true);
  assert.equal(email.Catch, undefined);
  assert.match(email.Resource as string, /^token:EmailGamertagCsvs/);
  assert.deepEqual(email.Parameters, {
    'submissionId.$': '$.submissionId',
    'matchDate.$': '$.matchDate',
    'screenshotCount.$': 'States.ArrayLength($.screenshots)',
    'gamertagCsvs.$': '$.gamertagCsvs',
    trace: trace('INGEST'),
  });
  assert.equal(email.ResultPath, '$.csvEmail');

  const step = definition.States['Write gamertag CSVs'];
  for (const name of [
    'Process email and attachments',
    'Process email and attachments without receivedAt',
    'Write gamertag CSVs without receivedAt',
    'Email gamertag CSVs',
  ]) {
    assert.deepEqual(definition.States[name].Retry, step.Retry, name);
  }
  assert.deepEqual(step.Retry, [
    {
      ErrorEquals: [
        'Lambda.ClientExecutionTimeoutException',
        'Lambda.ServiceException',
        'Lambda.AWSLambdaException',
        'Lambda.SdkClientException',
        'Lambda.TooManyRequestsException',
        'Textract.InternalServerError',
        'Textract.ProvisionedThroughputExceededException',
        'Textract.ThrottlingException',
        'InternalServerError',
        'ProvisionedThroughputExceededException',
        'ThrottlingException',
      ],
      IntervalSeconds: 2,
      MaxAttempts: 3,
      BackoffRate: 2,
    },
  ]);

  // The replay workflow writes no per-gamertag files.
  const replay = stateMachineDefinition(template, 'match-to-csv-dev-replay');
  assert.deepEqual(Object.keys(replay.States).sort(), [
    'Replay extract text',
    'Replay write extracted CSV',
  ]);
  assert.ok(!JSON.stringify(replay).includes('WriteGamertagCsvs'));
  assert.ok(!JSON.stringify(replay).includes('EmailGamertagCsvs'));
});

test('the main workflow ends a rejected submission as succeeded and sends an accepted one to the Map', () => {
  for (const ephemeral of [undefined, 'test']) {
    const template = synthesize({
      environment: 'dev',
      ...(ephemeral ? { ephemeral } : {}),
    });
    const definition = stateMachineDefinition(
      template,
      ephemeral ? `match-to-csv-e-${ephemeral}` : 'match-to-csv-dev',
    );
    assert.equal(definition.StartAt, 'Input has receivedAt');
    for (const name of [
      'Process email and attachments',
      'Process email and attachments without receivedAt',
    ]) {
      const processEmail = definition.States[name];
      assert.equal(processEmail.Next, 'Rejected?', name);
      // No Catch: an error that is not a rejection still fails the execution.
      assert.equal(processEmail.Catch, undefined, name);
    }
    assert.deepEqual(definition.States['Rejected?'], {
      Type: 'Choice',
      Choices: [
        {
          Variable: '$.status',
          StringEquals: 'REJECTED',
          Next: 'Submission rejected',
        },
      ],
      Default: 'Process attachments',
    });
    assert.deepEqual(definition.States['Submission rejected'], {
      Type: 'Succeed',
    });
  }
});

test('write gamertag CSVs reads run tables and writes only submission gamertag exports', () => {
  for (const [environment, ephemeral, namespace] of [
    ['dev', undefined, ''],
    ['prod', undefined, ''],
    ['dev', 'test', 'ephemeral/test/'],
  ] as const) {
    const label = `${environment} ${ephemeral ?? 'stable'}`;
    const template = synthesize({
      environment,
      ...(ephemeral ? { ephemeral } : {}),
    });
    const statements = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((policy) =>
        JSON.stringify(policy.Properties.Roles).includes('WriteGamertagCsvs'),
      )
      .flatMap(
        (policy) =>
          policy.Properties.PolicyDocument.Statement as Array<{
            Action: string | string[];
            Resource: unknown;
          }>,
      );
    const s3Statements = statements.filter((statement) =>
      [statement.Action].flat().some((action) => action.startsWith('s3:')),
    );
    assert.deepEqual(
      s3Statements.map((statement) => statement.Action).sort(),
      ['s3:GetObject', 's3:PutObject'],
      label,
    );
    const suffix = (action: string) => {
      const resource = s3Statements.find(
        (statement) => statement.Action === action,
      )?.Resource as { 'Fn::Join': [string, unknown[]] };
      const parts = resource['Fn::Join'][1];
      assert.deepEqual(parts.slice(0, 3), [
        'arn:',
        { Ref: 'AWS::Partition' },
        ':s3:::',
      ]);
      // The bucket name resolves from the foundation's evidence parameter.
      assert.deepEqual(
        Object.keys(parts[3] as object),
        ['Ref'],
        `${label} ${action}`,
      );
      return parts.slice(4).join('');
    };
    assert.equal(
      suffix('s3:GetObject'),
      `/${namespace}submissions/*/runs/*/export/extracted-table.json`,
      label,
    );
    assert.equal(
      suffix('s3:PutObject'),
      `/${namespace}submissions/*/export/gamertags/*`,
      label,
    );
    // The data key encrypts the files and decrypts the run tables.
    assert.ok(
      statements.some(
        (statement) =>
          [statement.Action].flat().includes('kms:Decrypt') &&
          [statement.Action].flat().includes('kms:GenerateDataKey*'),
      ),
      label,
    );
    assert.ok(
      !statements.some((statement) =>
        [statement.Action]
          .flat()
          .some((action) =>
            /^(s3:Delete|s3:\*|dynamodb:|ses:|textract:)/.test(action),
          ),
      ),
      label,
    );
  }
});

test('email gamertag CSVs reads, lists and records only its submission exports', () => {
  for (const [environment, ephemeral, namespace] of [
    ['dev', undefined, ''],
    ['prod', undefined, ''],
    ['dev', 'test', 'ephemeral/test/'],
  ] as const) {
    const label = `${environment} ${ephemeral ?? 'stable'}`;
    const template = synthesize({
      environment,
      ...(ephemeral ? { ephemeral } : {}),
    });
    const [fn] = Object.values(
      template.findResources('AWS::Lambda::Function', {
        Properties: {
          FunctionName: Match.stringLikeRegexp('-EmailGamertagCsvs$'),
        },
      }),
    );
    const variables = fn.Properties.Environment.Variables as Record<
      string,
      unknown
    >;
    // The domain and bucket resolve from foundation parameters at deploy time.
    assert.deepEqual(Object.keys(variables.EMAIL_FROM_DOMAIN as object), [
      'Ref',
    ]);
    assert.deepEqual(Object.keys(variables.EVIDENCE_BUCKET as object), ['Ref']);

    const statements = Object.values(template.findResources('AWS::IAM::Policy'))
      .filter((policy) =>
        JSON.stringify(policy.Properties.Roles).includes('EmailGamertagCsvs'),
      )
      .flatMap(
        (policy) =>
          policy.Properties.PolicyDocument.Statement as Array<{
            Action: string | string[];
            Resource: unknown;
            Condition?: unknown;
          }>,
      );
    const s3Statements = statements.filter((statement) =>
      [statement.Action].flat().some((action) => action.startsWith('s3:')),
    );
    assert.deepEqual(
      s3Statements.map((statement) => statement.Action).sort(),
      ['s3:GetObject', 's3:ListBucket', 's3:PutObject'],
      label,
    );
    const find = (action: string) =>
      s3Statements.find((statement) => statement.Action === action);
    const suffixes = (action: string) =>
      [find(action)?.Resource]
        .flat()
        .map((resource) =>
          (resource as { 'Fn::Join': [string, unknown[]] })['Fn::Join'][1]
            .slice(4)
            .join(''),
        );
    const record = `${namespace}submissions/*/export/csv-email.json`;
    assert.deepEqual(
      suffixes('s3:GetObject'),
      [`/${namespace}submissions/*/export/gamertags/*`, `/${record}`],
      label,
    );
    assert.deepEqual(suffixes('s3:PutObject'), [`/${record}`], label);
    assert.deepEqual(suffixes('s3:ListBucket'), [''], label);
    assert.deepEqual(
      find('s3:ListBucket')?.Condition,
      {
        StringLike: {
          's3:prefix': [`${namespace}submissions/*/export/gamertags/`, record],
        },
      },
      label,
    );
    assert.ok(
      !statements.some((statement) =>
        [statement.Action]
          .flat()
          .some((action) => /^(s3:Delete|s3:\*|textract:|ssm:)/.test(action)),
      ),
      label,
    );
  }
});
