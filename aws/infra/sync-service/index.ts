// Self-hosted Macro sync service on one EC2 instance with an EBS data volume.
//
// Why one instance: the worker's Durable Object state lives in SQLite files,
// and exactly one process may own them. An EBS volume attaches to one
// instance at a time, which enforces that; the runner's lock is a second
// guard. EC2 auto-recovery restarts the instance on host failure with the
// same volume, and AWS Backup snapshots the volume daily.
//
// Standalone on purpose: no imports from infra/packages, so upstream changes
// to Macro's own Pulumi stacks never conflict with this one.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as aws from '@pulumi/aws';
import * as pulumi from '@pulumi/pulumi';

const cfg = new pulumi.Config();
const name = cfg.get('name') ?? `macro-sync-${pulumi.getStack()}`;

/** VPC and the one private subnet (and so one AZ) the instance and volume live in. */
const vpcId = cfg.require('vpcId');
const subnetId = cfg.require('subnetId');
/** Image to run, e.g. 123456789012.dkr.ecr.us-east-1.amazonaws.com/macro-sync:v2026.12.1 */
const imageUri = cfg.require('imageUri');
/** Secrets Manager secret holding a JSON object of worker secret bindings. */
const secretArn = cfg.require('secretArn');
/** Worker vars to override (DSS_URL, SPS_URL, LEXICAL_SERVICE_URL, ENVIRONMENT, ...). */
const vars = cfg.getObject<Record<string, string>>('vars') ?? {};
/** Security groups allowed to reach port 8787 (your ALB, document storage service). */
const allowedSecurityGroupIds = cfg.getObject<string[]>('allowedSecurityGroupIds') ?? [];
/** CIDRs allowed to reach port 8787, if you prefer ranges. */
const allowedCidrs = cfg.getObject<string[]>('allowedCidrs') ?? [];

const instanceType = cfg.get('instanceType') ?? 't4g.medium';
const volumeSizeGb = cfg.getNumber('volumeSizeGb') ?? 50;
const kmsKeyArn = cfg.get('kmsKeyArn');
const logRetentionDays = cfg.getNumber('logRetentionDays') ?? 365;
const backupRetentionDays = cfg.getNumber('backupRetentionDays') ?? 35;

/** Optional: put the service behind an existing HTTPS ALB listener by host name. */
const albListenerArn = cfg.get('albListenerArn');
const hostName = cfg.get('hostName');
const albListenerPriority = cfg.getNumber('albListenerPriority') ?? 100;

const tags = { project: 'macro-sync', 'macro-sync:stack': pulumi.getStack() };
const region = aws.getRegionOutput().name;
const subnet = aws.ec2.getSubnetOutput({ id: subnetId });

// --- Network -------------------------------------------------------------------
const sg = new aws.ec2.SecurityGroup(`${name}-sg`, {
  vpcId,
  description: 'Macro sync service',
  ingress: [
    ...allowedSecurityGroupIds.map((id) => ({
      protocol: 'tcp',
      fromPort: 8787,
      toPort: 8787,
      securityGroups: [id],
      description: 'sync clients',
    })),
    ...(allowedCidrs.length
      ? [{ protocol: 'tcp', fromPort: 8787, toPort: 8787, cidrBlocks: allowedCidrs, description: 'sync clients' }]
      : []),
  ],
  egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'], description: 'internal services, ECR, AWS APIs' }],
  tags,
});

// --- Config and logs -----------------------------------------------------------
const configParam = new aws.ssm.Parameter(`${name}-config`, {
  name: `/${name}/config`,
  type: 'String',
  value: JSON.stringify({ image: imageUri, vars }),
  tags,
});

const logGroup = new aws.cloudwatch.LogGroup(`${name}-logs`, {
  name: `/${name}`,
  retentionInDays: logRetentionDays,
  kmsKeyId: kmsKeyArn,
  tags,
});

// --- IAM -----------------------------------------------------------------------
const role = new aws.iam.Role(`${name}-role`, {
  assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: 'ec2.amazonaws.com' }),
  tags,
});
new aws.iam.RolePolicyAttachment(`${name}-ssm`, {
  role: role.name,
  policyArn: 'arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore',
});
new aws.iam.RolePolicyAttachment(`${name}-ecr`, {
  role: role.name,
  policyArn: 'arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly',
});
new aws.iam.RolePolicy(`${name}-runtime`, {
  role: role.id,
  policy: pulumi.all([configParam.arn, logGroup.arn]).apply(([paramArn, logArn]) =>
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        { Effect: 'Allow', Action: ['ssm:GetParameter'], Resource: paramArn },
        { Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: secretArn },
        { Effect: 'Allow', Action: ['logs:CreateLogStream', 'logs:PutLogEvents'], Resource: `${logArn}:*` },
        ...(kmsKeyArn ? [{ Effect: 'Allow', Action: ['kms:Decrypt'], Resource: kmsKeyArn }] : []),
      ],
    }),
  ),
});
const profile = new aws.iam.InstanceProfile(`${name}-profile`, { role: role.name, tags });

// --- Data volume ---------------------------------------------------------------
// Retained if the stack is destroyed: it holds every collaborative document.
const volume = new aws.ebs.Volume(
  `${name}-data`,
  {
    availabilityZone: subnet.availabilityZone,
    size: volumeSizeGb,
    type: 'gp3',
    encrypted: true,
    kmsKeyId: kmsKeyArn,
    tags: { ...tags, Name: `${name}-data`, 'macro-sync:backup': 'daily' },
  },
  { retainOnDelete: true },
);

// --- Instance ------------------------------------------------------------------
const ami = aws.ssm.getParameterOutput({
  name: instanceType.match(/^[a-z]+\d+g/)
    ? '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64'
    : '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64',
}).value;

const bootstrap = fs.readFileSync(path.join(__dirname, 'bootstrap.sh'), 'utf8');
const userData = pulumi
  .all([region, volume.id, configParam.name, logGroup.name])
  .apply(([r, volumeId, paramName, logGroupName]) =>
    bootstrap
      .replaceAll('__REGION__', r)
      .replaceAll('__VOLUME_ID__', volumeId)
      .replaceAll('__PARAM_NAME__', paramName)
      .replaceAll('__SECRET_ARN__', secretArn)
      .replaceAll('__LOG_GROUP__', logGroupName),
  );

const instance = new aws.ec2.Instance(
  `${name}-host`,
  {
    ami,
    instanceType,
    subnetId,
    vpcSecurityGroupIds: [sg.id],
    iamInstanceProfile: profile.name,
    associatePublicIpAddress: false,
    userData,
    metadataOptions: { httpTokens: 'required', httpEndpoint: 'enabled', httpPutResponseHopLimit: 2 },
    rootBlockDevice: { volumeSize: 20, volumeType: 'gp3', encrypted: true, kmsKeyId: kmsKeyArn },
    tags: { ...tags, Name: name },
  },
  // A replacement must release the volume before the new host attaches it.
  { deleteBeforeReplace: true },
);

new aws.ec2.VolumeAttachment(`${name}-data-attach`, {
  instanceId: instance.id,
  volumeId: volume.id,
  deviceName: '/dev/sdf',
  stopInstanceBeforeDetaching: true,
});

// --- Recovery ------------------------------------------------------------------
new aws.cloudwatch.MetricAlarm(`${name}-recover`, {
  alarmDescription: 'Recover the sync host onto healthy hardware (same volume, same IP)',
  namespace: 'AWS/EC2',
  metricName: 'StatusCheckFailed_System',
  dimensions: { InstanceId: instance.id },
  statistic: 'Maximum',
  period: 60,
  evaluationPeriods: 2,
  threshold: 1,
  comparisonOperator: 'GreaterThanOrEqualToThreshold',
  alarmActions: [pulumi.interpolate`arn:aws:automate:${region}:ec2:recover`],
  tags,
});
new aws.cloudwatch.MetricAlarm(`${name}-reboot`, {
  alarmDescription: 'Reboot the sync host when its OS stops responding',
  namespace: 'AWS/EC2',
  metricName: 'StatusCheckFailed_Instance',
  dimensions: { InstanceId: instance.id },
  statistic: 'Maximum',
  period: 60,
  evaluationPeriods: 3,
  threshold: 1,
  comparisonOperator: 'GreaterThanOrEqualToThreshold',
  alarmActions: [pulumi.interpolate`arn:aws:automate:${region}:ec2:reboot`],
  tags,
});

// --- Backups -------------------------------------------------------------------
const vault = new aws.backup.Vault(`${name}-vault`, { name: `${name}-vault`, kmsKeyArn, tags });
const plan = new aws.backup.Plan(`${name}-plan`, {
  name: `${name}-daily`,
  rules: [
    {
      ruleName: 'daily',
      targetVaultName: vault.name,
      schedule: 'cron(0 7 * * ? *)',
      startWindow: 60,
      completionWindow: 180,
      lifecycle: { deleteAfter: backupRetentionDays },
    },
  ],
  tags,
});
const backupRole = new aws.iam.Role(`${name}-backup-role`, {
  assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: 'backup.amazonaws.com' }),
  tags,
});
new aws.iam.RolePolicyAttachment(`${name}-backup-policy`, {
  role: backupRole.name,
  policyArn: 'arn:aws:iam::aws:policy/service-role/AWSBackupServiceRolePolicyForBackup',
});
new aws.backup.Selection(`${name}-selection`, {
  name: `${name}-data`,
  planId: plan.id,
  iamRoleArn: backupRole.arn,
  resources: [volume.arn],
});

// --- Optional ALB routing ------------------------------------------------------
let targetGroupArn: pulumi.Output<string> | undefined;
if (albListenerArn) {
  if (!hostName) throw new Error('set hostName together with albListenerArn');
  const tg = new aws.lb.TargetGroup(`${name}-tg`, {
    vpcId,
    port: 8787,
    protocol: 'HTTP',
    targetType: 'instance',
    deregistrationDelay: 30,
    healthCheck: { path: '/health', matcher: '200', interval: 15, healthyThreshold: 2, unhealthyThreshold: 3 },
    tags,
  });
  new aws.lb.TargetGroupAttachment(`${name}-tg-attach`, {
    targetGroupArn: tg.arn,
    targetId: instance.id,
    port: 8787,
  });
  new aws.lb.ListenerRule(`${name}-rule`, {
    listenerArn: albListenerArn,
    priority: albListenerPriority,
    conditions: [{ hostHeader: { values: [hostName] } }],
    actions: [{ type: 'forward', targetGroupArn: tg.arn }],
    tags,
  });
  targetGroupArn = tg.arn;
}

export const instanceId = instance.id;
export const privateIp = instance.privateIp;
export const internalUrl = pulumi.interpolate`http://${instance.privateIp}:8787`;
export const publicUrl = hostName ? `https://${hostName}` : undefined;
export const dataVolumeId = volume.id;
export const securityGroupId = sg.id;
export const configParameter = configParam.name;
export const logGroupName = logGroup.name;
export const targetGroup = targetGroupArn;
