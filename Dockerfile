FROM python:3.12-slim

ENV HOST=0.0.0.0 \
    PORT=8000 \
    TWIGGY_DB=/var/lib/twiggy/twiggy.db \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app
COPY app.py README.md ./
COPY data ./data
COPY web ./web

RUN addgroup --system twiggy \
    && adduser --system --ingroup twiggy twiggy \
    && mkdir -p /var/lib/twiggy \
    && chown twiggy:twiggy /var/lib/twiggy

USER twiggy
EXPOSE 8000
CMD ["python", "app.py"]
