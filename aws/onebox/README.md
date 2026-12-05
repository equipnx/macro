# Macro On One Box

Runs all of Macro on a single EC2 instance in its own AWS account and VPC, using Macro's own single-machine mode (`just stack`). There's no rewrite and nothing upstream to maintain.

The work happens in two phases:

1. **Trial (this page):** stand the box up and run the stack as-is, with its test secrets and built-in AWS emulator. Reach it only through an SSM tunnel, use it, and measure memory.
2. **Production (after the trial):** close the gaps in [What The Trial Is Not](#what-the-trial-is-not), then open it to the team on a real address.

Expected cost: a `t4g.xlarge` with 150 GB of disk, snapshots and a fixed IP comes to about $115/month on demand. A 1-year Savings Plan brings it to about $80. You can stop the instance whenever you aren't using it.

## Before You Start

You need these on your Mac:

- **The `tools` AWS CLI profile** for the Tools account, set up with `aws configure sso --profile tools`.
- **The Session Manager plugin:** `brew install --cask session-manager-plugin`.
- **Pulumi:** `brew install pulumi`. Then run `pulumi login --local` to keep state on your machine, or log in to Pulumi Cloud.
- **Node 22 or later:** `brew install node`.

## 1. Create The Box

```sh
git clone https://github.com/equipnx/macro && cd macro && git checkout aws/self-host
cd aws/infra/onebox
npm ci
pulumi stack init trial
cp Pulumi.example.yaml Pulumi.trial.yaml   # set the Tools account id; check vpcCidr
pulumi up
```

`pulumi up` builds the VPC, instance, data volume, snapshot policy and recovery alarm in a few minutes. The instance then spends about 10 more minutes installing Docker and Nix on its own.

`aws:allowedAccountIds` makes Pulumi refuse to run against any other account, including Equip's production account.

## 2. Start Macro On It

```sh
$(pulumi stack output shell)                 # opens a shell on the box
sudo su - ec2-user
tail -n 3 /var/log/macro-bootstrap.log       # wait for "bootstrap complete"

tmux new -s macro                            # keeps running if your laptop disconnects
cd /srv/macro/src
git clone https://github.com/equipnx/macro && cd macro && git checkout aws/self-host
nix develop                                  # first run downloads the toolchain
just stack up --no-doppler                   # first run builds every Rust service
```

The first build takes a while. If your laptop disconnects, reattach with `tmux attach -t macro`.

Warning: `stack up` deletes the stack's data every time it runs. Use it for the first start only. After that, use `just stack update --no-doppler`, which keeps your data.

## 3. Open It On Your Mac

In two Terminal windows on your Mac:

```sh
cd macro/aws/infra/onebox
$(pulumi stack output portForward)           # app proxy on localhost:8090
```

```sh
aws ssm start-session --profile tools --target "$(pulumi stack output instanceId)" \
  --document-name AWS-StartPortForwardingSession --parameters portNumber=8025,localPortNumber=8025
```

The second window is Mailpit, where sign-in codes land.

1. Open https://localhost:8090/app/. To get rid of the certificate warning, trust `infra/local/certs/ca.pem` once (see that folder's README).
2. Sign in with any email address.
3. Read the code from Mailpit at http://localhost:8025.

For sample content, run `just seed-scenario apply --file seed/scenarios/team-perms.json` on the box.

## 4. Measure

After using it for a while, run this on the box:

```sh
free -g
docker stats --no-stream --format 'table {{.Name}}\t{{.MemUsage}}\t{{.CPUPerc}}'
```

That output decides the production instance size. If used memory stays under 12 GB, `t4g.xlarge` is right. If it's under 6 GB, a `t4g.large` (8 GB) halves the bill.

## Claude Through Bedrock (Optional)

Agents and chat call Anthropic's API. To send those calls to Bedrock in the Tools account instead, enable the Claude models in the Bedrock console first. Then, on the box:

```sh
aws/build.sh gateway
docker network ls                            # find the stack's services network
docker run -d --restart unless-stopped --name bedrock-gateway --network <services network> \
  -e GATEWAY_KEYS=trial-key -e AWS_REGION=us-east-1 macro-bedrock-gateway:<tag>
printf 'OVERRIDE_ANTHROPIC_API_URL=http://bedrock-gateway:8080\nANTHROPIC_API_KEY=trial-key\n' > ~/onebox.env
just stack update --no-doppler --env-file ~/onebox.env
```

The gateway signs its Bedrock calls with the instance's role, so there are no AWS keys anywhere. In this mode, AI edits to documents still call Anthropic directly. Production routes them through the gateway too.

## Pausing And Cleaning Up

- **Pause:** `aws ec2 stop-instances --profile tools --instance-ids "$(pulumi stack output instanceId)"`. Data stays on the volume. While stopped you pay about $18/month for the disks and fixed IP. To resume, run `start-instances`, then `just stack update --no-doppler` on the box.
- **Remove everything:** `pulumi destroy`. The data volume is kept on purpose. Delete it in the EC2 console once you're sure.

## What The Trial Is Not

The single-machine mode is built for development. Before the team relies on it:

1. **Durable AWS storage.** The stack's AWS emulator (LocalStack) keeps file storage, queues, tables and encryption keys in memory, so they're lost when it restarts. They move to real S3, SQS, DynamoDB and KMS in the Tools account. `catalog.json` lists exactly what to create; `cargo run --manifest-path aws/onebox/catalog/Cargo.toml > aws/onebox/catalog.json` regenerates it from upstream after a pull.
   - Because services treat any `LOCAL_AWS_URL` value, even an empty one, as "use the emulator", the switch needs a compose override that unsets it and the test AWS keys, not just an env file.
   - In local mode, document download URLs are built unsigned, so private S3 buckets also need signed URLs. Expect this part to take iteration.
2. **Real secrets.** The database, auth server and service keys all use fixed test values that need replacing.
3. **Real email.** Set an empty `SMTP_HOST` so mail goes through Amazon SES instead of Mailpit. Verify the domain in SES and request production access early, since approval takes about a day.
4. **Reminder ticks.** Reminders need a once-a-minute `{"operation":"sweep"}` message on the two reminder dispatch queues. Use EventBridge Scheduler; the local stack does this by hand.
5. **A real address.** Set `publicCidrs`, `hostName` and `hostedZoneId`, and put HTTPS with a public certificate in front of the stack's proxy.
6. **Safe updates.** Make it impossible to run `stack up` once there's data, and keep nightly database dumps alongside the snapshots.
