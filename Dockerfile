FROM python:3.12-slim

WORKDIR /app

# Install deps first for better layer caching
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# App code + frontend assets. (The .db files and .env are bind-mounted at
# runtime, see compose — they are not baked into the image.)
COPY annotate.py .
COPY ruleannotator/ ./ruleannotator/
COPY templates/ ./templates/
COPY static/ ./static/
COPY vendor/ ./vendor/

# Listen on all interfaces inside the container; published to the host by compose.
ENV HOST=0.0.0.0 \
    PORT=5002

EXPOSE 5002

CMD ["python", "annotate.py"]
