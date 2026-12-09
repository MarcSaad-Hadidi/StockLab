"""Validate and send asynchronous StockLab ML jobs to an existing SQS queue."""

import argparse
import json
from pathlib import Path
import re
from uuid import UUID

import boto3

from stocklab_ml.artifacts.s3_files import safe_segment
from stocklab_ml.data.validation import SYMBOL_PATTERN, calendar_date


SYNTHETIC_BACKTEST = "synthetic_backtest"
BACKTEST = "backtest"
RETRAINING = "retraining"
DATASET_FIELDS = {"symbol", "start_date", "end_date", "kind", "dataset_id"}


def parse_job(body):
    job = json.loads(body)
    if not isinstance(job, dict) or job.get("job_type") not in (SYNTHETIC_BACKTEST, BACKTEST, RETRAINING):
        raise ValueError("Unsupported ML job type.")
    expected = {"job_type", "job_id"}
    if job["job_type"] == BACKTEST:
        expected.update({"dataset", "as_of_date"})
    if job.keys() != expected:
        raise ValueError("Unexpected fields in the ML job.")
    job_id = job["job_id"]
    if not isinstance(job_id, str) or str(UUID(job_id)) != job_id:
        raise ValueError("Expected a canonical job UUID.")
    if job["job_type"] == BACKTEST:
        dataset = job["dataset"]
        if not isinstance(dataset, dict) or dataset.keys() != DATASET_FIELDS:
            raise ValueError("A complete S3 dataset identity is required.")
        if not isinstance(dataset["symbol"], str) or not re.fullmatch(SYMBOL_PATTERN, dataset["symbol"]):
            raise ValueError("Expected a canonical dataset symbol.")
        if dataset["kind"] not in ("raw", "cleaned"):
            raise ValueError("Expected a raw or cleaned dataset.")
        safe_segment(dataset["dataset_id"])
        start, end = calendar_date(dataset["start_date"]), calendar_date(dataset["end_date"])
        if end < start or calendar_date(job["as_of_date"]) < start:
            raise ValueError("The dataset period and backtest cutoff must be ordered.")
    return job


def send_job(queue_url, body):
    job = parse_job(body)
    response = boto3.client("sqs").send_message(QueueUrl=queue_url, MessageBody=json.dumps(job))
    return {"job_id": job["job_id"], "message_id": response["MessageId"]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--queue-url", required=True)
    parser.add_argument("job", type=Path, help="JSON file containing an ML job and a stable job UUID")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(send_job(args.queue_url, args.job.read_text(encoding="utf-8-sig"))))
    except (ValueError, OSError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
