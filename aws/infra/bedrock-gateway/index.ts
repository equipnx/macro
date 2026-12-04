// Bedrock gateway for self-hosted Macro: Macro services (and the AI editing
// worker) call it as if it were api.anthropic.com; it forwards to Claude on
// Amazon Bedrock under its task role. Stateless, so it runs as two or more
// Fargate tasks across AZs behind an internal ALB.
//
// Standalone on purpose: no imports from infra/packages, so upstream changes
// to Macro's own Pulumi stacks never conflict with this one.
import * as aws from '@pulumi/aws';
import * as pulumi from '@pulumi/pulumi';

const cfg = new pulumi.Config();
const name = cfg.get('name') ?? `macro-bedrock-gw-${pulumi.getStack()}`;

const vpcId = cfg.require('vpcId');
/** Private subnets in at least two AZs. */
const subnetIds = cfg.requireObject<string[]>('subnetIds');
/** Image URI for aws/bedrock-gateway, e.g. <registry>/macro-bedrock-gateway:v2026.12.1 */
const image = cfg.require('image');
/** Secrets Manager secret whose value is the comma-separated GATEWAY_KEYS. */
const gatewayKeysSecretArn = cfg.require('gatewayKeysSecretArn');
/** Existing ECS cluster; one is created when unset. */
const clusterArn = cfg.get('clusterArn');
/** Security groups allowed to call the gateway (backend services, the workers host). */
const allowedSecurityGroupIds = cfg.getObject<string[]>('allowedSecurityGroupIds') ?? [];
const allowedCidrs = cfg.getObject<string[]>('allowedCidrs') ?? [];

/** Bedrock region; defaults to the stack's region. */
const bedrockRegion = cfg.get('bedrockRegion');
/** Prefix for claude-* model ids: "us." (default), "global." or "" for in-region ids. */
const modelPrefix = cfg.get('modelPrefix') ?? 'us.';
const modelMap = cfg.getObject<Record<string, string>>('modelMap') ?? {};
const desiredCount = cfg.getNumber('desiredCount') ?? 2;
const kmsKeyArn = cfg.get('kmsKeyArn');
const logRetentionDays = cfg.getNumber('logRetentionDays') ?? 365;
/** Optional ACM certificate: serve HTTPS on 443 instead of HTTP on 80 inside the VPC. */
const certificateArn = cfg.get('certificateArn');
/** Create a PrivateLink endpoint for bedrock-runtime so calls never leave the AWS network. */
const createVpcEndpoint = cfg.getBoolean('createVpcEndpoint') ?? false;

const tags = { project: 'macro-bedrock-gateway', 'macro-bedrock-gateway:stack': pulumi.getStack() };
const region = aws.getRegionOutput().name;
const account = aws.getCallerIdentityOutput().accountId;
const vpc = aws.ec2.getVpcOutput({ id: vpcId });

// --- Network -------------------------------------------------------------------
const listenerPort = certificateArn ? 443 : 80;
const albSg = new aws.ec2.SecurityGroup(`${name}-alb-sg`, {
  vpcId,
  description: 'Bedrock gateway internal ALB',
  ingress: [
    ...allowedSecurityGroupIds.map((id) => ({
      protocol: 'tcp',
      fromPort: listenerPort,
      toPort: listenerPort,
      securityGroups: [id],
      description: 'gateway callers',
    })),
    ...(allowedCidrs.length
      ? [{ protocol: 'tcp', fromPort: listenerPort, toPort: listenerPort, cidrBlocks: allowedCidrs, description: 'gateway callers' }]
      : []),
  ],
  egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: [vpc.cidrBlock] }],
  tags,
});
const taskSg = new aws.ec2.SecurityGroup(`${name}-task-sg`, {
  vpcId,
  description: 'Bedrock gateway tasks',
  ingress: [{ protocol: 'tcp', fromPort: 8080, toPort: 8080, securityGroups: [albSg.id], description: 'from ALB' }],
  egress: [{ protocol: '-1', fromPort: 0, toPort: 0, cidrBlocks: ['0.0.0.0/0'], description: 'Bedrock, ECR, logs' }],
  tags,
});

if (createVpcEndpoint) {
  const endpointSg = new aws.ec2.SecurityGroup(`${name}-vpce-sg`, {
    vpcId,
    description: 'bedrock-runtime VPC endpoint',
    ingress: [{ protocol: 'tcp', fromPort: 443, toPort: 443, securityGroups: [taskSg.id], description: 'gateway tasks' }],
    tags,
  });
  new aws.ec2.VpcEndpoint(`${name}-bedrock-runtime`, {
    vpcId,
    serviceName: pulumi.interpolate`com.amazonaws.${bedrockRegion ?? region}.bedrock-runtime`,
    vpcEndpointType: 'Interface',
    subnetIds,
    securityGroupIds: [endpointSg.id],
    privateDnsEnabled: true,
    tags,
  });
}

const alb = new aws.lb.LoadBalancer(`${name}-alb`, {
  internal: true,
  loadBalancerType: 'application',
  subnets: subnetIds,
  securityGroups: [albSg.id],
  // Long thinking pauses inside a streamed response must not drop it.
  idleTimeout: 900,
  dropInvalidHeaderFields: true,
  tags,
});
const targetGroup = new aws.lb.TargetGroup(`${name}-tg`, {
  vpcId,
  port: 8080,
  protocol: 'HTTP',
  targetType: 'ip',
  deregistrationDelay: 120,
  healthCheck: { path: '/health', matcher: '200', interval: 15, healthyThreshold: 2, unhealthyThreshold: 3 },
  tags,
});
new aws.lb.Listener(`${name}-listener`, {
  loadBalancerArn: alb.arn,
  port: listenerPort,
  protocol: certificateArn ? 'HTTPS' : 'HTTP',
  certificateArn,
  sslPolicy: certificateArn ? 'ELBSecurityPolicy-TLS13-1-2-2021-06' : undefined,
  defaultActions: [{ type: 'forward', targetGroupArn: targetGroup.arn }],
  tags,
});

// --- IAM -----------------------------------------------------------------------
const logGroup = new aws.cloudwatch.LogGroup(`${name}-logs`, {
  name: `/${name}`,
  retentionInDays: logRetentionDays,
  kmsKeyId: kmsKeyArn,
  tags,
});

const executionRole = new aws.iam.Role(`${name}-exec`, {
  assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: 'ecs-tasks.amazonaws.com' }),
  tags,
});
new aws.iam.RolePolicyAttachment(`${name}-exec-policy`, {
  role: executionRole.name,
  policyArn: 'arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy',
});
new aws.iam.RolePolicy(`${name}-exec-secrets`, {
  role: executionRole.id,
  policy: JSON.stringify({
    Version: '2012-10-17',
    Statement: [
      { Effect: 'Allow', Action: ['secretsmanager:GetSecretValue'], Resource: gatewayKeysSecretArn },
      ...(kmsKeyArn ? [{ Effect: 'Allow', Action: ['kms:Decrypt'], Resource: kmsKeyArn }] : []),
    ],
  }),
});

// The task role is what Bedrock sees. Claude models only.
const taskRole = new aws.iam.Role(`${name}-task`, {
  assumeRolePolicy: aws.iam.assumeRolePolicyForPrincipal({ Service: 'ecs-tasks.amazonaws.com' }),
  tags,
});
new aws.iam.RolePolicy(`${name}-bedrock`, {
  role: taskRole.id,
  policy: account.apply((acct) =>
    JSON.stringify({
      Version: '2012-10-17',
      Statement: [
        {
          Sid: 'InvokeClaude',
          Effect: 'Allow',
          // CountTokens backs /v1/messages/count_tokens on bedrock-mantle.
          Action: ['bedrock:InvokeModel', 'bedrock:InvokeModelWithResponseStream', 'bedrock:CountTokens'],
          Resource: [
            'arn:aws:bedrock:*::foundation-model/anthropic.*',
            `arn:aws:bedrock:*:${acct}:inference-profile/*anthropic.*`,
          ],
        },
        {
          Sid: 'ResolveInferenceProfiles',
          Effect: 'Allow',
          Action: ['bedrock:GetInferenceProfile'],
          Resource: `arn:aws:bedrock:*:${acct}:inference-profile/*`,
        },
      ],
    }),
  ),
});

// --- Service -------------------------------------------------------------------
const cluster = clusterArn ?? new aws.ecs.Cluster(`${name}-cluster`, {
  settings: [{ name: 'containerInsights', value: 'enabled' }],
  tags,
}).arn;

const environment = pulumi.all([region]).apply(([r]) => [
  { name: 'AWS_REGION', value: bedrockRegion ?? r },
  { name: 'MODEL_PREFIX', value: modelPrefix },
  { name: 'MODEL_MAP', value: JSON.stringify(modelMap) },
  { name: 'PORT', value: '8080' },
]);

const taskDefinition = new aws.ecs.TaskDefinition(`${name}-task`, {
  family: name,
  requiresCompatibilities: ['FARGATE'],
  networkMode: 'awsvpc',
  cpu: '256',
  memory: '512',
  runtimePlatform: { operatingSystemFamily: 'LINUX', cpuArchitecture: 'ARM64' },
  executionRoleArn: executionRole.arn,
  taskRoleArn: taskRole.arn,
  containerDefinitions: pulumi.all([environment, logGroup.name, region]).apply(([env, logGroupName, r]) =>
    JSON.stringify([
      {
        name: 'gateway',
        image,
        essential: true,
        portMappings: [{ containerPort: 8080, protocol: 'tcp' }],
        environment: env,
        secrets: [{ name: 'GATEWAY_KEYS', valueFrom: gatewayKeysSecretArn }],
        readonlyRootFilesystem: true,
        stopTimeout: 120,
        logConfiguration: {
          logDriver: 'awslogs',
          options: { 'awslogs-group': logGroupName, 'awslogs-region': r, 'awslogs-stream-prefix': 'gateway' },
        },
      },
    ]),
  ),
  tags,
});

new aws.ecs.Service(`${name}-service`, {
  cluster,
  launchType: 'FARGATE',
  desiredCount,
  taskDefinition: taskDefinition.arn,
  deploymentMinimumHealthyPercent: 100,
  deploymentMaximumPercent: 200,
  deploymentCircuitBreaker: { enable: true, rollback: true },
  networkConfiguration: { subnets: subnetIds, securityGroups: [taskSg.id], assignPublicIp: false },
  loadBalancers: [{ targetGroupArn: targetGroup.arn, containerName: 'gateway', containerPort: 8080 }],
  healthCheckGracePeriodSeconds: 30,
  tags,
});

/** Use as OVERRIDE_ANTHROPIC_API_URL on Macro services and as the AI editing worker's api.anthropic.com rewrite. */
export const gatewayUrl = pulumi.interpolate`${certificateArn ? 'https' : 'http'}://${alb.dnsName}`;
export const gatewaySecurityGroupId = albSg.id;
export const logGroupName = logGroup.name;
