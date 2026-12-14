# ML job queue and Lambda

[`ml-jobs.template.json`](ml-jobs.template.json) creates a **new** SQS job
queue, dead-letter queue, CloudWatch alarm and log group, worker role, unattached
sender policy, image-based Lambda and disabled event source mapping. It does
not adopt or update the existing DEV worker from [PR #380](https://github.com/MarcSaad-Hadidi/StockLab/pull/380).
Do not use the DEV queue name or connect two workers to the same queue.
An image-based function needs its own deployment. No push or deploy runs in CI.

## Prerequisites

- Choose an AWS account, region, fresh queue name (including its `-dlq` suffix)
  and a private ECR repository in that region. Check the account with
  `aws sts get-caller-identity`. Allow the Lambda service to retrieve this
  repository's image. Use the team's reviewed deployment role.
- Supply an approved private general-purpose S3 bucket and relative prefix in that
  region. The template assumes SSE-S3. Customer-managed keys require separate
  KMS policy review. The worker can read datasets and backtests, and create
  backtest objects with `If-None-Match: *`. It cannot list, delete or update
  model artifacts.
- Reuse the [retraining task](automatic-retraining.template.json) and its cluster
  in the same account and region. Check the exact task revision and its two role ARNs.
  Provide a private subnet and security group with EFS access and the endpoints or
  NAT necessary for the task. Fargate receives no public IP. The Lambda remains
  outside the VPC and only calls AWS APIs. It needs no market-data key.
- Verify the task container is named `retraining` and its EFS configuration and
  approved bucket match the [ML prerequisites](../README.md#aws-execution-and-persistent-prerequisites-not-deployed).
  The separate scheduler stays under its own configuration.

## Build and preview

From the repository root, use an authenticated shell with Docker Buildx, AWS CLI
and cfn-lint. Set `REGION`, `REGISTRY`, `REPOSITORY` and a fresh immutable `TAG`.
Review and scan the image before using the returned digest.

```sh
cfn-lint -r "$REGION" -t ml/aws/ml-jobs.template.json
aws ecr get-login-password --region "$REGION" | docker login --username AWS --password-stdin "$REGISTRY"
docker buildx build --platform linux/amd64 --provenance=false --push \
  -f ml/aws/lambda.Dockerfile -t "$REGISTRY/$REPOSITORY:$TAG" ml
aws ecr describe-images --region "$REGION" --repository-name "$REPOSITORY" \
  --image-ids imageTag="$TAG" --query 'imageDetails[0].imageDigest' --output text
```

Create a local parameters file **outside the repository** with the following
keys. Replace placeholders with the reviewed values. Use the full image URI
ending in `@sha256:<64 hex characters>`.

```json
[
  "QueueName=<new-name>",
  "ImageUri=<registry>/<repository>@sha256:<digest>",
  "S3Bucket=<approved-bucket>",
  "S3Prefix=<approved-prefix>",
  "ClusterArn=<cluster-arn>",
  "TaskDefinitionArn=<task-definition-arn-including-revision>",
  "ExecutionRoleArn=<task-execution-role-arn>",
  "TaskRoleArn=<task-role-arn>",
  "SubnetId=<private-subnet-id>",
  "SecurityGroupId=<task-security-group-id>",
  "EnableProcessing=false"
]
```

Set `PARAMETERS` to the file path and `STACK` to a new stack name. Preview the
change set before authorizing any billable infrastructure.

```sh
aws cloudformation deploy --region "$REGION" --stack-name "$STACK" \
  --template-file ml/aws/ml-jobs.template.json --capabilities CAPABILITY_IAM \
  --parameter-overrides "file://$PARAMETERS" --no-execute-changeset
```

Review the generated change set, especially IAM, ECR and the queue names.
Execute the reviewed change set through the normal deployment process. Use
`aws cloudformation describe-stacks --stack-name "$STACK" --region "$REGION" --query 'Stacks[0].Outputs'`
to retrieve the queue URLs, worker, log group, mapping, alarm and producer policy.
Attach the output policy only to approved producers. It permits sending all
three job types, including retraining. The DLQ alarm has no notification action
by default. Connect it to the environment's monitoring route before rollout.

## Test and recover

1. In an isolated stack, review an update with `EnableProcessing` set to
   `true`. After applying it, send a `synthetic_backtest` with a fresh job
   UUID to the **output QueueUrl** using the [job CLI](../README.md#asynchronous-ml-jobs-on-aws-50-52).
   Check the worker log for `backtest_published` and verify the four files and
   manifest under `<prefix>/backtests/<job_id>/`. Redelivery with the same UUID
   and inputs must preserve the same bundle.
2. The mapping takes one job per invocation with up to two concurrent invocations.
   The 90-minute visibility timeout allows six times the 15-minute function
   timeout. Failed items return to the queue. After five failed receives they
   move to the DLQ. Watch queue age, Lambda errors and the DLQ alarm.
3. Investigate by job and message ID. Check the Fargate task logs separately
   after `retraining_dispatched`. Lambda acknowledges placement. The ECS logs
   show training completion. Correct the cause before redriving a valid job. Quarantine
   malformed messages. Keep job IDs stable on uncertain retries.
4. To pause, update `EnableProcessing` to `false` and stop producers. In-flight
   work may still finish. Revert to the previous image digest if needed. The
   source queue retains jobs for four days and the DLQ retention is 14 days
   from original enqueue. Drain or preserve both queues before deleting a stack.
