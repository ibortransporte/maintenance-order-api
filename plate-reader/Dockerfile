FROM python:3.12-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1 LANG=C.UTF-8
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
# download the models at build time: the container must not depend on the
# internet (or on GitHub/HF being up) to start
RUN python -c "from fast_alpr import ALPR; ALPR(detector_model='yolo-v9-t-384-license-plate-end2end', ocr_model='cct-xs-v2-global-model', detector_providers=['CPUExecutionProvider'], ocr_device='cpu')"
COPY app.py .
EXPOSE 8000
CMD ["python", "app.py"]
