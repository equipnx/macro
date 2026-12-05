// Macro on one EC2 instance, in its own AWS account and VPC.
//
// Trial first: the instance has no open inbound ports. Reach the app through
// SSM port forwarding (see aws/onebox/README.md), so nothing is exposed while
// the stack still runs with the local stack's test secrets. Set
// `publicCidrs` and `hostName` later, once it is hardened.
//
// Standalone on purpose: no imports from infra/packages, so upstream changes
// to Macro's own Pulumi stacks never conflict with this one.
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as aws from '@pulumi/aws';
import * as pulumi from '@pulumi/pulumi';

const cfg = new pulumi.Config();
const name = cfg.get('name') ?? `macro-onebox-${pulumi.getStack()}`;

/** Address range for the new VPC; must not overlap Equip's. */
const vpcCidr = cfg.get('vpcCidr') ?? '10.60.0.0/16';
/** 16 GB arm64 by default. Size from the trial's `docker stats` before going live. */
const instanceType = cfg.get('instanceType') ?? 't4g.xlarge';
/** Docker images and volumes, the checkout and Rust build cache, and swap. */
const dataVolumeGb = cfg.getNumber('dataVolumeGb') ?? 150;
const swapGb = cfg.getNumber('swapGb') ?? 8;
const snapshotRetainDays = cfg.getNumber('snapshotRetainDays') ?? 14;
const kmsKeyArn = cfg.get('kmsKeyArn');
/** Opens 80/443 to these ranges (needed for HTTPS certificates). Empty = no inbound at all. */
const publicCidrs = cfg.getObject<string[]>('publicCidrs') ?? [];
/** Optional DNS name and the Route 53 zone (in this account) it lives in. */
const hostName = cfg.get('hostName');
const hostedZoneId = cfg.get('hostedZoneId');

const tags = { project: 'macro-onebox', 'macro-onebox:stack': pulumi.getStack() };
const azs = aws.getAvailabilityZonesOutput({ state: 'available' });
const az = azs.names[0];

// --- Network: one public subnet, no NAT gateway ---------------------------------
const vpc = new aws.ec2.Vpc(`${name}-vpc`, {
  cidrBlock: vpcCidr,
  enableDnsHostnames: true,
  enableDnsSupport: true,
  tags: { ...tags, Name: name },
});
const igw = new aws.ec2.InternetGateway(`${name}-igw`, { vpcId: vpc.id, tags });
const subnet = new aws.ec2.Subnet(`${name}-public`, {
  vpcId: vpc.id,
  availabilityZone: az,
  cidrBlock: vpc.cidrBlock.apply((cidr) => cidr.replace(/\.\d+\.\d+\/\d+$/, '.0.0/24')),
  tags: { ...tags, Name: `${name}-public` },
});
const routes = new aws.ec2.RouteTable(`${name}-rt`, {
  vpcId: vpc.id,
  routes: [{ cidrBlock: '0.0.0.0/0', gatewayId: igw.id }],
  tags,
});
new aws.ec2.RouteTableAssociation(`${name}-rta`, { subnetId: subnet.id, routeTableId: routes.id });
// Free gateway endpoint: S3 traffic skips the internet path.
new aws.ec2.VpcEndpoint(`${name}-s3`, {
  vpcId: vpc.id,
  serviceName: pulumi.interpolate`com.amazonaws.${aws.getRegionOutput().name}.s3`,
  vpcEndpointType: 'Gateway',
  routeTableIds: [routes.id],
  tags,
});

const sg = new aws.ec2.SecurityGroup(`${name}-sg`, {
  vpcId: vpc.id,
  description: 'Macro one-box host',
  ingress: publicCidrs.length
    ? [
        { protocol: 'tcp', fromPort: 443, toPort: 443, cidrBlocks: publicCidrs, description: 'HTTPS' },
        { protocol: 'tcp', fromPort: 80, toPort: 80, cidrBlocks: publicCidrs, description: 'HTTP (certificate challenges, redirect)' },
      ]
    : [],
  egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'], description: 'package installs, AWS APIs, Bedrock' }],
  tags,
});

// --- IAM: SSM access, and Bedrock for Claude later ---------------------------
const role = new aws.iam.Role(`${name}-role`, {
  assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: 'ec2.amazonaws.com' }),
  tags,
});
new aws.iam.RolePolicyAttachment(`${name}-ssm`, {
  role: role.name,
  policyArn: 'arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore',
});
const account = aws.getCallerIdentityOutput().accountId;
new aws.iam.RolePolicy(`${name}-bedrock`, {
  role: role.id,
  policy: account.apply((acct) =>
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Effect: 'Allow',
          Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream', 'bedrock:CountTokens'],
          Resource: ['arn:aws:bedrock:*::foundation-model/anthropic.*', `arn:aws:bedrock:*:${acct}:inference-profile/*anthropic.*`],
        },
        { Effect: 'Allow', Action: ['bedrock:GetInferenceProfile'], Resource: `arn:aws:bedrock:*:${acct}:inference-profile/*` },
      ],
    }),
  ),
});
const profile = new aws.iam.InstanceProfile(`${name}-profile`, { role: role.name, tags });

// --- Data volume ----------------------------------------------------------------
// Retained if the stack is destroyed: it holds every database volume.
const volume = new aws.ebs.Volume(
  `${name}-data`,
  {
    availabilityZone: az,
    size: dataVolumeGb,
    type: 'gp3',
    encrypted: true,
    kmsKeyId: kmsKeyArn,
    tags: { ...tags, Name: `${name}-data`, 'macro-onebox:snapshot': 'daily' },
  },
  { retainOnDelete: true },
);

// --- Instance -------------------------------------------------------------------
const ami = aws.ssm.getParameterOutput({
  name: instanceType.match(/^[a-z]+\d+g/)
    ? '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64'
    : '/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64',
}).value;

const bootstrap = fs.readFileSync(path.join(__dirname, 'bootstrap.sh'), 'utf8');
const userData = volume.id.apply((volumeId) =>
  bootstrap.replaceAll('__VOLUME_ID__', volumeId).replaceAll('__SWAP_GB__', String(swapGb)),
);

const instance = new aws.ec2.Instance(
  `${name}-host`,
  {
    ami,
    instanceType,
    subnetId: subnet.id,
    vpcSecurityGroupIds: [sg.id],
    iamInstanceProfile: profile.name,
    associatePublicIpAddress: true,
    userData,
    // Hop limit 2 lets containers use the instance role (they sit one hop away).
    metadataOptions: { httpTokens: 'required', httpEndpoint: 'enabled', httpPutResponseHopLimit: 2 },
    rootBlockDevice: { volumeSize: 60, volumeType: 'gp3', encrypted: true, kmsKeyId: kmsKeyArn },
    tags: { ...tags, Name: name },
  },
  // Release the volume before a replacement host attaches it.
  { deleteBeforeReplace: true, ignoreChanges: ['ami'] },
);
new aws.ec2.VolumeAttachment(`${name}-data-attach`, {
  instanceId: instance.id,
  volumeId: volume.id,
  deviceName: '/dev/sdf',
  stopInstanceBeforeDetaching: true,
});

// A fixed address for DNS and allowlists.
const eip = new aws.ec2.Eip(`${name}-ip`, { domain: 'vpc', instance: instance.id, tags });
if (hostName) {
  if (!hostedZoneId) throw new Error('set hostedZoneId together with hostName');
  new aws.route53.Record(`${name}-dns`, { zoneId: hostedZoneId, name: hostName, type: 'A', ttl: 300, records: [eip.publicIp] });
}

// --- Recovery and snapshots ------------------------------------------------------
const region = aws.getRegionOutput().name;
new aws.cloudwatch.MetricAlarm(`${name}-recover`, {
  alarmDescription: 'Recover the host onto healthy hardware (same volumes, same IP)',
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

const dlmRole = new aws.iam.Role(`${name}-dlm-role`, {
  assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: 'dlm.amazonaws.com' }),
  tags,
});
new aws.iam.RolePolicyAttachment(`${name}-dlm-policy`, {
  role: dlmRole.name,
  policyArn: 'arn:aws:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole',
});
new aws.dlm.LifecyclePolicy(`${name}-snapshots`, {
  description: `${name} daily data volume snapshots`,
  executionRoleArn: dlmRole.arn,
  state: 'ENABLED',
  policyDetails: {
    resourceTypes: ['VOLUME'],
    targetTags: { 'macro-onebox:snapshot': 'daily' },
    schedules: [
      {
        name: 'daily',
        createRule: { interval: 24, intervalUnit: 'HOURS', times: '08:00' },
        retainRule: { count: snapshotRetainDays },
        copyTags: true,
      },
    ],
  },
  tags,
});

const awsProfile = new pulumi.Config('aws').get('profile');
const profileFlag = awsProfile ? ` --profile ${awsProfile}` : '';

export const instanceId = instance.id;
export const publicIp = eip.publicIp;
export const dataVolumeId = volume.id;
export const url = hostName ? `https://${hostName}` : undefined;
/** Run on your laptop, then open https://localhost:8090/app/ */
export const portForward = pulumi.interpolate`aws ssm start-session${profileFlag} --target ${instance.id} --document-name AWS-StartPortForwardingSession --parameters portNumber=8090,localPortNumber=8090`;
export const shell = pulumi.interpolate`aws ssm start-session${profileFlag} --target ${instance.id}`;
