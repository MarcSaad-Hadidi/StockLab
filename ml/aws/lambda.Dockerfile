FROM public.ecr.aws/lambda/python:3.12

COPY requirements.txt /tmp/requirements.txt
RUN python -c "print(''.join(line for line in open('/tmp/requirements.txt') if not line.startswith('pytest')))" > /tmp/runtime.txt \
    && python -m pip install --no-cache-dir --only-binary=:all: --target "${LAMBDA_TASK_ROOT}" -r /tmp/runtime.txt

COPY src/stocklab_ml ${LAMBDA_TASK_ROOT}/stocklab_ml
ENV PYTHONDONTWRITEBYTECODE=1 OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1
CMD ["stocklab_ml.backtesting.lambda_handler.handle"]
