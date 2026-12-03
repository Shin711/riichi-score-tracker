FROM python:3.11-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY roster.py bot.py .

RUN mkdir -p /app/data
ENV PYTHONUNBUFFERED=1
ENV DATA_DIR=/app/data
ENV SIGNUP_CONFIG_URL=https://flushing-riichi-mahjong-club.vercel.app/api/discord/signup-channel
CMD ["python", "bot.py"]
