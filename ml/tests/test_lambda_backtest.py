import json
from uuid import uuid4

import pytest

from stocklab_ml.artifacts import S3ArtifactConfig
from stocklab_ml.aws_jobs import send_job
from stocklab_ml.backtesting import lambda_handler
from stocklab_ml.backtesting.s3_storage import BACKTEST_FILES, S3BacktestStore
from stocklab_ml.backtesting.s3_workflow import synthetic_history
from stocklab_ml.data.s3_storage import S3DatasetStore
from test_s3_file_storage import FakeS3


def test_worker_correlates_failure_without_logging_exception_payload(monkeypatch, caplog):
    def fail(_job_id):
        raise RuntimeError("private provider response")

    monkeypatch.setattr(lambda_handler, "_dispatch_retraining", fail)
    job_id = str(uuid4())
    record = {"messageId": "retry", "body": json.dumps({"job_type": "retraining", "job_id": job_id})}
    assert lambda_handler.handle({"Records": [record]}, None) == {"batchItemFailures": [{"itemIdentifier": "retry"}]}
    assert job_id in caplog.text and "message_id=retry" in caplog.text
    assert "RuntimeError" in caplog.text
    assert "private provider response" not in caplog.text


def test_sqs_job_publishes_one_backtest_bundle_across_redeliveries(tmp_path, monkeypatch, caplog):
    config = S3ArtifactConfig("stocklab-dev", "ca-central-1", "ml", trusted_private_source=True)
    fake = FakeS3()
    fake.missing_is_denied = True
    monkeypatch.setenv("STOCKLAB_ML_S3_BUCKET", config.bucket)
    monkeypatch.setenv("STOCKLAB_ML_AWS_REGION", config.region)
    monkeypatch.setenv("STOCKLAB_ML_S3_PREFIX", config.prefix)
    monkeypatch.setattr("boto3.client", lambda *args, **kwargs: fake)
    job_id = str(uuid4())
    event = {"Records": [
        {"messageId": "invalid", "body": '{"job_type":"unknown"}'},
        {"messageId": "first", "body": json.dumps({"job_type": "synthetic_backtest", "job_id": job_id})},
    ]}

    assert lambda_handler.handle(event, None) == {"batchItemFailures": [{"itemIdentifier": "invalid"}]}
    original = fake.objects.copy()
    event["Records"][1]["messageId"] = "redelivery"
    assert lambda_handler.handle({"Records": [event["Records"][1]]}, None) == {"batchItemFailures": []}
    assert fake.objects == original
    assert len(fake.objects) == len(BACKTEST_FILES) + 1

    recovered = S3BacktestStore(config, client=fake).download_backtest(job_id, output_dir=tmp_path / "recovered")
    assert recovered.metadata == {"synthetic": True, "job_type": "synthetic_backtest"}
    assert set(recovered.files) == set(BACKTEST_FILES)
    assert json.loads(recovered.files["report.json"].read_bytes())["executed_trades"] > 0
    assert f"backtest_published job_id={job_id}" in caplog.text


def test_sqs_backtest_loads_named_dataset_and_records_its_provenance(tmp_path, monkeypatch):
    config = S3ArtifactConfig("stocklab-dev", "ca-central-1", "ml", trusted_private_source=True)
    fake = FakeS3()
    monkeypatch.setenv("STOCKLAB_ML_S3_BUCKET", config.bucket)
    monkeypatch.setenv("STOCKLAB_ML_AWS_REGION", config.region)
    monkeypatch.setenv("STOCKLAB_ML_S3_PREFIX", config.prefix)
    monkeypatch.setattr("boto3.client", lambda *args, **kwargs: fake)
    data = synthetic_history()
    source = tmp_path / "history.csv"
    data.to_csv(source, index=False)
    dataset = {"symbol": "SYNTH", "start_date": str(data.date.min().date()),
               "end_date": str(data.date.max().date()), "kind": "raw", "dataset_id": "fixture"}
    S3DatasetStore(config, client=fake).upload_dataset(source, metadata={"synthetic": True}, **dataset)
    job = {"job_type": "backtest", "job_id": str(uuid4()), "dataset": dataset,
           "as_of_date": dataset["end_date"]}

    response = lambda_handler.handle({"Records": [{"messageId": "dataset", "body": json.dumps(job)}]}, None)

    assert response == {"batchItemFailures": []}
    recovered = S3BacktestStore(config, client=fake).download_backtest(job["job_id"], output_dir=tmp_path / "out")
    assert recovered.metadata == {"job_type": "backtest", "dataset": dataset,
                                  "as_of_date": job["as_of_date"], "synthetic": True}
    assert set(recovered.files) == set(BACKTEST_FILES)


@pytest.mark.parametrize("placement_failed", [False, True])
def test_sqs_retraining_dispatch_is_idempotent_and_retries_failed_placement(monkeypatch, placement_failed, caplog):
    class Ecs:
        requests = []

        def run_task(self, **kwargs):
            self.requests.append(kwargs)
            if placement_failed:
                return {"tasks": [], "failures": [{"reason": "capacity"}]}
            return {"tasks": [{"taskArn": "arn:aws:ecs:ca-central-1:123456789012:task/dev/task-id"}], "failures": []}

    ecs = Ecs()
    monkeypatch.setattr("boto3.client", lambda service, **kwargs: ecs if service == "ecs" else pytest.fail(service))
    for key, value in {"CLUSTER_ARN": "dev-cluster", "TASK_DEFINITION_ARN": "worker:1", "SUBNET_ID": "subnet-dev",
                       "SECURITY_GROUP_ID": "sg-dev", "ASSIGN_PUBLIC_IP": "DISABLED"}.items():
        monkeypatch.setenv(f"STOCKLAB_ML_ECS_{key}", value)
    job_id = str(uuid4())
    body = json.dumps({"job_type": "retraining", "job_id": job_id})

    for message_id in ["first", "redelivery"]:
        response = lambda_handler.handle({"Records": [{"messageId": message_id, "body": body}]}, None)
        failures = [{"itemIdentifier": message_id}] if placement_failed else []
        assert response == {"batchItemFailures": failures}

    assert ecs.requests[0] == ecs.requests[1]
    assert ecs.requests[0]["clientToken"] == ecs.requests[0]["startedBy"] == job_id
    assert ecs.requests[0]["taskDefinition"] == "worker:1"
    assert (f"retraining_dispatched job_id={job_id}" in caplog.text) is not placement_failed


def test_sender_validates_job_before_contacting_sqs(monkeypatch):
    calls = []

    class Sqs:
        def send_message(self, **kwargs):
            calls.append(kwargs)
            return {"MessageId": "message-id"}

    monkeypatch.setattr("boto3.client", lambda service: Sqs() if service == "sqs" else pytest.fail(service))
    queue_url = "https://sqs.ca-central-1.amazonaws.com/123456789012/stocklab"
    job = {"job_type": "retraining", "job_id": str(uuid4())}
    with pytest.raises(ValueError, match="Unsupported ML job type"):
        send_job(queue_url, '{}')
    assert not calls
    assert send_job(queue_url, json.dumps(job)) == {"job_id": job["job_id"], "message_id": "message-id"}
    assert calls[0]["QueueUrl"] == queue_url
    assert json.loads(calls[0]["MessageBody"]) == job
