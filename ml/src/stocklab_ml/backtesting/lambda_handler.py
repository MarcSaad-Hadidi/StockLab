"""Execute backtests or dispatch retraining from the StockLab SQS queue."""

import logging
import os
from pathlib import Path
from tempfile import TemporaryDirectory

import boto3
from botocore.config import Config

from stocklab_ml.artifacts import S3ArtifactConfig
from stocklab_ml.aws_jobs import BACKTEST, RETRAINING, parse_job
from stocklab_ml.data.s3_storage import S3DatasetStore

from .contracts import SavedBacktest
from .s3_storage import BACKTEST_FILES, S3BacktestStore
from .s3_workflow import run_storage_workflow


LOGGER = logging.getLogger(__name__)
LOGGER.setLevel(logging.INFO)

def _run_backtest(job):
    config = S3ArtifactConfig.from_environment(trusted_private_source=True)
    store = S3BacktestStore(config)
    job_id = job["job_id"]
    metadata = {"job_type": job["job_type"]}
    with TemporaryDirectory(prefix="stocklab-backtest-") as work:
        directory = Path(work)
        run = directory / "run"
        options = {}
        if job["job_type"] == BACKTEST:
            dataset = S3DatasetStore(config, client=store.client).download_dataset(
                **job["dataset"], output_dir=directory / "dataset",
            )
            files = list(dataset.files.values())
            if len(files) != 1 or files[0].suffix.lower() != ".csv":
                raise ValueError("The source dataset must contain one CSV file.")
            options.update(csv_path=files[0], as_of_date=job["as_of_date"])
            metadata.update(dataset=job["dataset"], as_of_date=job["as_of_date"])
            if isinstance(dataset.metadata.get("synthetic"), bool):
                metadata["synthetic"] = dataset.metadata["synthetic"]
        else:
            metadata["synthetic"] = True
        result = run_storage_workflow(run, registry_path=directory / "registry.json", backtest_id=job_id, **options)
        if job["job_type"] == BACKTEST and result["symbol"] != job["dataset"]["symbol"]:
            raise ValueError("The CSV symbol does not match the source dataset identity.")
        saved = SavedBacktest(*(run / "backtest" / name for name in BACKTEST_FILES))
        reference = store.upload_backtest(saved, backtest_id=job_id, metadata=metadata)
    return result["report"]["executed_trades"], reference.manifest_key


def _dispatch_retraining(job_id):
    client = boto3.client("ecs", config=Config(connect_timeout=5, read_timeout=8,
                                               retries={"mode": "standard", "total_max_attempts": 3}))
    response = client.run_task(
        cluster=os.environ["STOCKLAB_ML_ECS_CLUSTER_ARN"],
        taskDefinition=os.environ["STOCKLAB_ML_ECS_TASK_DEFINITION_ARN"],
        launchType="FARGATE", platformVersion="1.4.0", count=1,
        clientToken=job_id, startedBy=job_id,
        networkConfiguration={"awsvpcConfiguration": {
            "subnets": [os.environ["STOCKLAB_ML_ECS_SUBNET_ID"]],
            "securityGroups": [os.environ["STOCKLAB_ML_ECS_SECURITY_GROUP_ID"]],
            "assignPublicIp": os.environ["STOCKLAB_ML_ECS_ASSIGN_PUBLIC_IP"],
        }},
        overrides={"containerOverrides": [{"name": "retraining", "command": [
            "--once", "--config", "/mnt/stocklab/retraining/config.json",
            "--trigger-source", "manual", "--approve-private-s3",
        ]}]},
    )
    tasks = response.get("tasks", [])
    if response.get("failures") or len(tasks) != 1 or not tasks[0].get("taskArn"):
        raise RuntimeError("ECS did not accept one retraining task.")
    return tasks[0]["taskArn"]


def handle(event, _context):
    """Acknowledge jobs after S3 publication or successful ECS placement."""
    failures = []
    for record in event["Records"]:
        message_id = record["messageId"]
        job_id = None
        try:
            job = parse_job(record["body"])
            job_id = job["job_id"]
            if job["job_type"] == RETRAINING:
                task_arn = _dispatch_retraining(job_id)
                LOGGER.info("retraining_dispatched job_id=%s message_id=%s task_arn=%s", job_id, message_id, task_arn)
            else:
                LOGGER.info("backtest_started job_id=%s message_id=%s", job_id, message_id)
                trades, manifest = _run_backtest(job)
                LOGGER.info("backtest_published job_id=%s message_id=%s executed_trades=%s manifest_key=%s",
                            job_id, message_id, trades, manifest)
        except Exception as error:
            # Provider exceptions can contain private response bodies. Keep correlation IDs only.
            LOGGER.error("ml_job_failed job_id=%s message_id=%s error_type=%s",
                         job_id, message_id, type(error).__name__)
            failures.append({"itemIdentifier": message_id})
    return {"batchItemFailures": failures}
