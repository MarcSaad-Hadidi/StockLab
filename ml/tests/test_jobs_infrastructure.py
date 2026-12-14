"""Review the queue, Lambda and least-privilege contract without AWS credentials."""

import json
from pathlib import Path
import re

import pytest

AWS = Path(__file__).resolve().parents[1] / "aws"


@pytest.fixture
def stack():
    return json.loads((AWS / "ml-jobs.template.json").read_text(encoding="utf-8"))


def test_delivery_retries_and_dead_letter_handling(stack):
    resources = stack["Resources"]
    jobs = resources["Jobs"]["Properties"]
    dead = resources["DeadLetters"]["Properties"]
    mapping = resources["JobSource"]["Properties"]
    assert jobs["SqsManagedSseEnabled"] and dead["SqsManagedSseEnabled"]
    assert jobs["VisibilityTimeout"] >= 6 * resources["Worker"]["Properties"]["Timeout"]
    assert jobs["MessageRetentionPeriod"] < dead["MessageRetentionPeriod"]
    assert jobs["RedrivePolicy"] == {
        "deadLetterTargetArn": {"Fn::GetAtt": ["DeadLetters", "Arn"]}, "maxReceiveCount": 5,
    }
    assert mapping["EventSourceArn"] == {"Fn::GetAtt": ["Jobs", "Arn"]}
    assert mapping["FunctionResponseTypes"] == ["ReportBatchItemFailures"]
    assert mapping["BatchSize"] == 1
    assert stack["Parameters"]["EnableProcessing"]["Default"] == "false"
    assert mapping["Enabled"] == {"Fn::If": ["ProcessingEnabled", True, False]}


def test_worker_matches_handler_and_deploys_only_pinned_images(stack):
    worker = stack["Resources"]["Worker"]["Properties"]
    dockerfile = (AWS / "lambda.Dockerfile").read_text(encoding="utf-8")
    assert 'CMD ["stocklab_ml.backtesting.lambda_handler.handle"]' in dockerfile
    assert worker["PackageType"] == "Image"
    assert worker["Code"]["ImageUri"] == {"Ref": "ImageUri"}
    pattern = stack["Parameters"]["ImageUri"]["AllowedPattern"]
    repo = "123456789012.dkr.ecr.ca-central-1.amazonaws.com/stocklab-jobs"
    assert re.fullmatch(pattern, repo + "@sha256:" + "a" * 64)
    assert not re.fullmatch(pattern, repo + ":latest")
    variables = worker["Environment"]["Variables"]
    assert {key.removeprefix("STOCKLAB_ML_") for key in variables if key.startswith("STOCKLAB_ML_")} == {
        "S3_BUCKET", "AWS_REGION", "S3_PREFIX", "ECS_CLUSTER_ARN", "ECS_TASK_DEFINITION_ARN",
        "ECS_SUBNET_ID", "ECS_SECURITY_GROUP_ID", "ECS_ASSIGN_PUBLIC_IP",
    }
    assert variables["STOCKLAB_ML_ECS_ASSIGN_PUBLIC_IP"] == "DISABLED"


def test_worker_and_producer_permissions_are_separate_and_bounded(stack):
    resources = stack["Resources"]
    policy = resources["WorkerRole"]["Properties"]["Policies"][0]["PolicyDocument"]
    statements = {entry["Sid"]: entry for entry in policy["Statement"]}
    assert {action for entry in statements.values() for action in entry["Action"]} == {
        "logs:CreateLogStream", "logs:PutLogEvents", "sqs:ReceiveMessage", "sqs:DeleteMessage",
        "sqs:GetQueueAttributes", "s3:GetObject", "s3:PutObject", "ecs:RunTask", "iam:PassRole",
    }
    assert statements["WriteResults"]["Resource"]["Fn::Sub"].endswith("/${S3Prefix}/backtests/*")
    assert statements["WriteResults"]["Condition"]["StringEquals"]["s3:if-none-match"] == "*"
    assert statements["RunRetraining"]["Resource"] == {"Ref": "TaskDefinitionArn"}
    assert statements["RunRetraining"]["Condition"]["ArnEquals"]["ecs:cluster"] == {"Ref": "ClusterArn"}
    assert statements["PassRetrainingRoles"]["Resource"] == [{"Ref": "ExecutionRoleArn"}, {"Ref": "TaskRoleArn"}]
    assert statements["PassRetrainingRoles"]["Condition"]["StringEquals"]["iam:PassedToService"] == "ecs-tasks.amazonaws.com"
    for name in ("TaskRoleArn", "ExecutionRoleArn", "TaskDefinitionArn", "ClusterArn", "S3Prefix"):
        assert not re.fullmatch(stack["Parameters"][name]["AllowedPattern"], "*")

    producer = resources["SendJobs"]["Properties"]
    assert producer["PolicyDocument"]["Statement"] == [{
        "Effect": "Allow", "Action": ["sqs:SendMessage"], "Resource": {"Fn::GetAtt": ["Jobs", "Arn"]},
    }]
    assert not {"Users", "Roles", "Groups"}.intersection(producer)
