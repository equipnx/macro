// Self-hosted Macro workers (sync, and optionally AI editing) on one EC2
// instance with an EBS data volume.
//
// Why one instance: the sync worker's Durable Object state lives in SQLite
// files, and exactly one process may own them. An EBS volume attaches to one
// instance at a time, which enforces that; the runner's lock is a second
// guard. EC2 auto-recovery restarts the instance on host failure with the
// same volume, and AWS Backup snapshots the volume daily. The AI editing worker
// is stateless apart from debug traces and rides along on the same host, where
// it reaches sync over the local Docker network.
//
// Standalone on purpose: no imports from infra/packages, so upstream changes
// to Macro's own Pulumi stacks never conflict with this one.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as aws from '@pulumi/aws';
import * as pulumi from '@pulumi/pulumi';

/** One worker container, as configured in the stack. */
interface WorkerConfig {
  /** Image URI, e.g. 123456789012.dkr.ecr.us-east-1.amazonaws.com/macro-sync:v2026.12.1 */
  image: string;
  /** Secrets Manager secret holding a JSON object of the worker's secret bindings. */
  secretArn: string;
  /** Worker vars to override (become WORKER_VAR_<NAME>). */
  vars?: Record<string, string>;
  /** Hosts the worker may call (runner EGRESS_ALLOW). Unset allows all; set it. */
  egressAllow?: string[];
  /** Host rewrites (runner EGRESS_REWRITE), e.g. api.anthropic.com -> the Bedrock gateway. */
  egressRewrite?: Record<string, string>;
}

const cfg = new pulumi.Config();
const name = cfg.get('name') ?? `macro-workers-${pulumi.getStack()}`;

/** VPC and the one private subnet (and so one AZ) the instance and volume live in. */
const vpcId = cfg.require('vpcId');
const subnetId = cfg.require('subnetId');
const sync = cfg.requireObject<WorkerConfig>('sync');
const aiEditing = cfg.getObject<WorkerConfig>('aiEditing');
/** Security groups allowed to reach the workers (your ALB, document storage, agent services). */
const allowedSecurityGroupIds = cfg.getObject<string[]>('allowedSecurityGroupIds') ?? [];
/** CIDRs allowed to reach the workers, if you prefer ranges. */
const allowedCidrs = cfg.getObject<string[]>('allowedCidrs') ?? [];

const instanceType = cfg.get('instanceType') ?? 't4g.large';
const volumeSizeGb = cfg.getNumber('volumeSizeGb') ?? 50;
const kmsKeyArn = cfg.get('kmsKeyArn');
const logRetentionDays = cfg.getNumber('logRetentionDays') ?? 365;
const backupRetentionDays = cfg.getNumber('backupRetentionDays') ?? 35;

/** Optional: serve sync to browsers through an existing HTTPS ALB listener by host name. */
const albListenerArn = cfg.get('albListenerArn');
const hostName = cfg.get('hostName');
const albListenerPriority = cfg.getNumber('albListenerPriority') ?? 100;

const SYNC_PORT = 8787;
const AI_EDITING_PORT = 8933;

const tags = { project: 'macro-workers', 'macro-workers:stack': pulumi.getStack() };
const region = aws.getRegionOutput().name;
const subnet = aws.ec2.getSubnetOutput({ id: subnetId });

// --- Host config (read by the instance from SSM) -------------------------------
function runnerEnv(worker: WorkerConfig): Record<string, string> {
  const env: Record<string, string> = {};
  if (worker.egressAllow?.length) env.EGRESS_ALLOW = worker.egressAllow.join(',');
  if (worker.egressRewrite && Object.keys(worker.egressRewrite).length) {
    env.EGRESS_REWRITE = JSON.stringify(worker.egressRewrite);
  }
  return env;
}

const hostConfig = {
  services: {
    sync: { image: sync.image, port: SYNC_PORT, secretArn: sync.secretArn, vars: sync.vars ?? {}, env: runnerEnv(sync) },
    ...(aiEditing
      ? {
          'ai-editing': {
            image: aiEditing.image,
            port: AI_EDITING_PORT,
            secretArn: aiEditing.secretArn,
            // Sync is on the same host: reach it over the Docker network.
            vars: { SYNC_WS_BASE: 'ws://macro-sync:8787', ...(aiEditing.vars ?? {}) },
            env: runnerEnv(aiEditing),
          },
        }
      : {}),
  },
};
const secretArns = [sync.secretArn, ...(aiEditing ? [aiEditing.secretArn] : [])];
const ports = [SYNC_PORT, ...(aiEditing ? [AI_EDITING_PORT] : [])];

const configParam = new aws.ssm.Parameter(`${name}-config`, {
  name: `/${name}/config`,
  type: 'String',
  value: JSON.stringify(hostConfig),
  tags,
});

// --- Network -------------------------------------------------------------------
const sg = new aws.ec2.SecurityGroup(`${name}-sg`, {
  vpcId,
  description: 'Macro workers (sync, AI editing)',
  ingress: ports.flatMap((port) => [
    ...allowedSecurityGroupIds.map((id) => ({
      protocol: 'tcp',
      fromPort: port,
      toPort: port,
      securityGroups: [id],
      description: `worker clients :${port}`,
    })),
    ...(allowedCidrs.length
      ? [{ protocol: 'tcp', fromPort: port, toPort: port, cidrBlocks: allowedCidrs, description: `worker clients :${port}` }]
      : []),
  ]),
  egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'], description: 'internal services, ECR, AWS APIs' }],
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
        { Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: secretArns },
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
    tags: { ...tags, Name: `${name}-data`, 'macro-workers:backup': 'daily' },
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
    rootBlockDevice: { volumeSize: 30, volumeType: 'gp3', encrypted: true, kmsKeyId: kmsKeyArn },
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
  alarmDescription: 'Recover the workers host onto healthy hardware (same volume, same IP)',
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
  alarmDescription: 'Reboot the workers host when its OS stops responding',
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

// --- Optional ALB routing for sync (browsers connect to it directly) -----------
let targetGroupArn: pulumi.Output<string> | undefined;
if (albListenerArn) {
  if (!hostName) throw new Error('set hostName together with albListenerArn');
  const tg = new aws.lb.TargetGroup(`${name}-sync-tg`, {
    vpcId,
    port: SYNC_PORT,
    protocol: 'HTTP',
    targetType: 'instance',
    deregistrationDelay: 30,
    healthCheck: { path: '/health', matcher: '200', interval: 15, healthyThreshold: 2, unhealthyThreshold: 3 },
    tags,
  });
  new aws.lb.TargetGroupAttachment(`${name}-sync-tg-attach`, {
    targetGroupArn: tg.arn,
    targetId: instance.id,
    port: SYNC_PORT,
  });
  new aws.lb.ListenerRule(`${name}-sync-rule`, {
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
/** Set as OVERRIDE_SYNC_SERVICE_URL on backend services. */
export const syncInternalUrl = pulumi.interpolate`http://${instance.privateIp}:${SYNC_PORT}`;
/** Set as OVERRIDE_AI_EDITING_WORKER_URL on backend services. */
export const aiEditingInternalUrl = aiEditing ? pulumi.interpolate`http://${instance.privateIp}:${AI_EDITING_PORT}` : undefined;
export const syncPublicUrl = hostName ? `https://${hostName}` : undefined;
export const dataVolumeId = volume.id;
export const securityGroupId = sg.id;
export const configParameter = configParam.name;
export const logGroupName = logGroup.name;
export const syncTargetGroup = targetGroupArn;
